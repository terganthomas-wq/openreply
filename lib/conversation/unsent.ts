/**
 * B6 (Meta submission plan, part B): unsent messages. When someone unsends a
 * DM, Meta reports it, asks the app to delete what it stored of that message,
 * and the app review tests it. Within the same webhook request
 * (lib/queue/process-webhook.ts) removeUnsentCopies:
 *
 * 1. sets a marker in Redis, own:unsent:<hash of the mid>, for 7 days: the
 *    worker answers no message that carries it (lib/queue/dm-worker.ts), and
 *    the webhook route stores an original that arrives after its deletion
 *    (a delivery Meta repeated, for example) without its content and queues
 *    no job for it (unsentMidsIn, redactMessageInPayload). The route looks
 *    again right after it stored a message with content (S9-C3): the marker
 *    comes before the search of step 4, so an original and its deletion
 *    handled at the same moment never leave the original's copy behind;
 * 2. removes the DM's jobs that could still answer it, in any state but
 *    active: message_<account>_<mid>, its copies for an account pause
 *    (…_pause_1 to …_pause_12) and a reply-word job (replyword_<account>_<mid>,
 *    from B7 on). A job the worker runs right now keeps going with what it
 *    read, loses its text in Redis, and the worker stops before it claims a
 *    reply and scrubs its own data when it ends;
 * 3. removes the text from the DM log rows of that DM ("dm:<mid>", the
 *    answer to a DM keyword) and stamps textRemovedAt; a reply that still
 *    waits (PENDING) is logged FAILED instead of going out;
 * 4. removes the message's content from the stored Meta notifications
 *    (WebhookEvent) of the last 30 days, found through the createdAt index.
 *    Its mid and flags stay, so the messaging silence check (A2) still counts
 *    the item; button taps and read receipts in the same payload stay as
 *    they are. An older notification is deleted whole by the retention
 *    (lib/ops/retention.ts: after 30 days, within about 90 minutes;
 *    RAW_EVENT_RETENTION_MS is never longer than UNSENT_LOOKBACK_MS);
 * 5. writes one INFO event for Diagnostics, with counts only: no text, no
 *    IGSID, no mid.
 *
 * Nothing here calls Meta. Every step is idempotent: a redelivered deletion
 * changes nothing and writes no second event. For a message the account sent
 * itself only steps 1, 4 and 5 run: it has no job and no DM log row.
 *
 * Nothing else on these paths holds a DM's content. The contact and its last
 * interaction hold none; the job that records the sender of a DM without
 * text (process-dm-sender) carries ids only, and so does a button tap
 * (recordUnansweredTap writes the contact and its time). A reply word's
 * postback job (B7) carries the DM's mid, never its text, and its link row
 * says "(reply word)"; the job and every copy of it check the marker before
 * anything leads to Meta, since only its first one has the id above, and
 * again after asking Instagram about the person and right before the link,
 * since step 2 cannot remove a job that runs (R7 review, R7K4).
 */

import { createHash } from "node:crypto";
import type { Job } from "bullmq";
import type { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { parseUnsentMessages } from "@/lib/meta/webhook";
import { forgetWaitingJobs, MAX_PAUSE_REQUEUES } from "@/lib/queue/account-pause";
import { getDMQueue, getRedisConnection, type ProcessMessageJob } from "@/lib/queue/client";
import { MAX_CONTACT_HOLDS } from "./automation-block";

/** How long the marker keeps a late original from being stored or answered. */
export const UNSENT_MARKER_TTL_MS = 7 * 24 * 60 * 60_000;
/** How far back the stored notifications are searched for the message. */
export const UNSENT_LOOKBACK_MS = 30 * 24 * 60 * 60_000;
/** What a reply that waited shows once the person unsent the DM it answers. */
export const UNSENT_NOT_SENT = "Not sent: the person unsent the message";
/** The Diagnostics event of a clean-up. */
export const UNSENT_EVENT_MESSAGE = "Unsent message: its stored text was removed";

const REDIS_TIMEOUT_MS = 3_000;
// The stored notifications holding one message: its original, Meta's repeats
// of it, and the deletion itself. Pages of 50, oldest first.
const WEBHOOK_PAGE_SIZE = 50;
const WEBHOOK_MAX_PAGES = 4;
// A row another writer changed between the read and the write is read again.
const WEBHOOK_WRITE_ATTEMPTS = 3;

// What stays of a message whose content goes: its id and Meta's flags, which
// tell an echo, a deletion and unsupported content apart.
const KEPT_MESSAGE_FIELDS: ReadonlySet<string> = new Set([
  "mid",
  "is_deleted",
  "is_echo",
  "is_unsupported",
  "redacted",
]);

/** A Redis call that did not answer within REDIS_TIMEOUT_MS. */
export class UnsentRedisTimeoutError extends Error {
  constructor() {
    super("Redis did not answer in time");
    this.name = "UnsentRedisTimeoutError";
  }
}

async function withRedisTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new UnsentRedisTimeoutError()), REDIS_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The marker's key: a hash of the mid, so the key never carries the id itself. */
export function unsentMarkerKey(mid: string): string {
  return `own:unsent:${createHash("sha256").update(mid).digest("hex").slice(0, 32)}`;
}

/**
 * The id of the job that answers the DM `mid` (lib/queue/process-webhook.ts).
 * Message ids can hold characters BullMQ refuses in a job id; base64url
 * encodes into its alphabet and keeps two mids apart.
 */
export function messageJobId(instagramAccountId: string, mid: string): string {
  return `message_${instagramAccountId}_${Buffer.from(mid).toString("base64url")}`;
}

/**
 * The id of the postback job that answers the DM `mid` as a reply word (B7,
 * lib/conversation/reply-word-messages.ts), in the same alphabet.
 */
export function replyWordJobId(instagramAccountId: string, mid: string): string {
  return `replyword_${instagramAccountId}_${Buffer.from(mid).toString("base64url")}`;
}

/**
 * Every job that may still answer the DM `mid`: its own, its copies for an
 * account pause (holdMessageForPause in lib/queue/dm-worker.ts; at most
 * MAX_PAUSE_REQUEUES), its copies for the person's pause (B5,
 * `<base>_held_<n>`) and a reply-word job (B7). A DM in `standby` has a job
 * of the same id (B5).
 */
export function unsentJobIds(
  instagramAccountId: string,
  mid: string
): { base: string; copies: string[]; held: string[]; replyWord: string } {
  const base = messageJobId(instagramAccountId, mid);
  return {
    base,
    copies: Array.from({ length: MAX_PAUSE_REQUEUES }, (_, i) => `${base}_pause_${i + 1}`),
    held: Array.from({ length: MAX_CONTACT_HOLDS }, (_, i) => `${base}_held_${i + 1}`),
    replyWord: replyWordJobId(instagramAccountId, mid),
  };
}

/** Whether a stored message item holds anything of the message besides its id and flags. */
function hasContent(message: Record<string, unknown>): boolean {
  return Object.keys(message).some((key) => !KEPT_MESSAGE_FIELDS.has(key));
}

function messagingItems(entry: Record<string, unknown>): unknown[] {
  return [
    ...(Array.isArray(entry.messaging) ? entry.messaging : []),
    ...(Array.isArray(entry.standby) ? entry.standby : []),
  ];
}

/**
 * The payload with the content of the messages `mids` removed, or null when
 * nothing changed. Every `messaging` and `standby` item whose message has
 * one of these mids keeps `message = { mid, is_deleted?, is_echo?,
 * is_unsupported?, redacted: true }`: the item stays, so the messaging
 * silence check still counts it. Everything else (other messages, button
 * taps, read receipts, reactions, comments) stays as it is. A message with
 * nothing but its id and flags (the deletion itself, or one redacted
 * before) is left alone. Pure.
 */
export function redactMessageInPayload<T>(payload: T, mids: ReadonlySet<string>): T | null {
  if (mids.size === 0 || !isRecord(payload) || !Array.isArray(payload.entry)) return null;
  let changed = false;
  const entry = payload.entry.map((current: unknown) => {
    if (!isRecord(current)) return current;
    let next: Record<string, unknown> | null = null;
    for (const field of ["messaging", "standby"] as const) {
      const items = current[field];
      if (!Array.isArray(items)) continue;
      let fieldChanged = false;
      const redacted = items.map((item: unknown) => {
        if (!isRecord(item) || !isRecord(item.message)) return item;
        const message = item.message;
        if (typeof message.mid !== "string" || !mids.has(message.mid) || !hasContent(message)) {
          return item;
        }
        fieldChanged = true;
        const kept: Record<string, unknown> = { mid: message.mid };
        for (const flag of ["is_deleted", "is_echo", "is_unsupported"]) {
          if (flag in message) kept[flag] = message[flag];
        }
        kept.redacted = true;
        return { ...item, message: kept };
      });
      if (fieldChanged) {
        next = { ...(next ?? current), [field]: redacted };
      }
    }
    if (!next) return current;
    changed = true;
    return next;
  });
  return changed ? ({ ...payload, entry } as T) : null;
}

/** The mids of the payload's messages that hold content (text, attachments, a story reply …). */
export function contentMids(payload: unknown): string[] {
  if (!isRecord(payload) || !Array.isArray(payload.entry)) return [];
  const mids = new Set<string>();
  for (const entry of payload.entry) {
    if (!isRecord(entry)) continue;
    for (const item of messagingItems(entry)) {
      if (!isRecord(item) || !isRecord(item.message)) continue;
      const { mid } = item.message;
      if (typeof mid === "string" && mid && hasContent(item.message)) mids.add(mid);
    }
  }
  return [...mids];
}

/**
 * Whether the person unsent the message `mid` (the marker is set). When Redis
 * fails or does not answer within 3 seconds the message counts as not
 * unsent, and it is handled as usual.
 */
export async function isMarkedUnsent(mid: string | null | undefined): Promise<boolean> {
  if (!mid) return false;
  try {
    return (await withRedisTimeout(getRedisConnection().get(unsentMarkerKey(mid)))) !== null;
  } catch {
    // No detail: a Redis error can name the server.
    console.warn("[Unsent] Marker not checked (Redis failed or was slow); handled as usual");
    return false;
  }
}

/** The mids among these that carry the marker, with one MGET. Empty when Redis fails or is slow. */
export async function markedUnsentMids(mids: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(mids.filter((mid) => typeof mid === "string" && mid))];
  if (unique.length === 0) return new Set();
  try {
    const values = await withRedisTimeout(
      getRedisConnection().mget(...unique.map(unsentMarkerKey))
    );
    return new Set(unique.filter((_, i) => values[i] !== null && values[i] !== undefined));
  } catch {
    console.warn("[Unsent] Markers not checked (Redis failed or was slow); stored as usual");
    return new Set();
  }
}

/**
 * The messages with content in this payload that were unsent before it was
 * handled: unsent in the same delivery, or marked by an earlier deletion
 * (one MGET; none when the payload holds no message with content). The route
 * stores them without their content and queues no job for them. Should Redis
 * fail, only the deletions in the same delivery count, and a late original is
 * stored as it came (its copies then stay until the raw-payload retention).
 */
export async function unsentMidsIn(
  payload: Parameters<typeof parseUnsentMessages>[0]
): Promise<Set<string>> {
  const mids = contentMids(payload);
  if (mids.length === 0) return new Set();
  const deletedHere = new Set(parseUnsentMessages(payload).map((event) => event.mid));
  const unsent = new Set(mids.filter((mid) => deletedHere.has(mid)));
  for (const mid of await markedUnsentMids(mids.filter((mid) => !deletedHere.has(mid)))) {
    unsent.add(mid);
  }
  return unsent;
}

/** Which DM log rows belong to the account: by its row, or by its business id. */
export type UnsentAccountScope =
  | { instagramAccountId: string }
  | { instagramAccount: { instagramId: string } };

/**
 * The DM log rows of the DM `mid` from `senderId` ("dm:<mid>", one per
 * campaign that answered it) lose their text and get textRemovedAt; a reply
 * that still waits (PENDING) is logged FAILED with UNSENT_NOT_SENT. Rows that
 * were scrubbed already stay as they are. Runs on the webhook route and,
 * after a race, in the worker.
 */
export async function scrubUnsentDmLogs({
  scope,
  senderId,
  mid,
  now,
}: {
  scope: UnsentAccountScope;
  senderId: string;
  mid: string;
  now: Date;
}): Promise<{ textRemoved: number; repliesStopped: number }> {
  const where = { ...scope, commenterId: senderId, commentId: `dm:${mid}` };
  const stopped = await prisma.dmLog.updateMany({
    where: { ...where, status: "PENDING" },
    data: { status: "FAILED", errorMessage: UNSENT_NOT_SENT },
  });
  const removed = await prisma.dmLog.updateMany({
    where: { ...where, OR: [{ textRemovedAt: null }, { commentText: { not: "" } }] },
    data: { commentText: "", textRemovedAt: now },
  });
  return { textRemoved: removed.count, repliesStopped: stopped.count };
}

/** Step 1: the marker. True on the first run, false for a deletion seen before. */
async function markUnsent(mid: string): Promise<boolean> {
  const reply = await withRedisTimeout(
    getRedisConnection().set(unsentMarkerKey(mid), "1", "PX", UNSENT_MARKER_TTL_MS, "NX")
  );
  return reply === "OK";
}

/** Step 2: the jobs that could still answer the DM. */
async function removeUnsentJobs(
  instagramId: string,
  mid: string
): Promise<{ removed: number; activeScrubbed: boolean }> {
  const queue = getDMQueue();
  const { base, copies, held, replyWord } = unsentJobIds(instagramId, mid);
  const jobs = await withRedisTimeout(
    Promise.all([base, ...copies, ...held, replyWord].map((id) => queue.getJob(id)))
  );
  let removed = 0;
  let activeScrubbed = false;
  const removedCopies: string[] = [];
  for (const job of jobs) {
    if (!job?.id) continue;
    // 1: gone, whatever state it was in. 0: the worker runs it right now.
    if ((await withRedisTimeout(queue.remove(job.id))) === 1) {
      removed += 1;
      if (copies.includes(job.id)) removedCopies.push(job.id);
      continue;
    }
    // Only a DM's own job and its pause copies carry its text.
    const message = job as unknown as Job<ProcessMessageJob>;
    if (typeof message.data?.messageText !== "string" || message.data.messageText === "") {
      continue;
    }
    try {
      await withRedisTimeout(message.updateData({ ...message.data, messageText: "" }));
      activeScrubbed = true;
    } catch (error) {
      // It ended meanwhile and took its data with it (a pause copy is removed
      // once done); the worker scrubs a job it keeps (processMessage).
      if (!(error instanceof Error && error.message.startsWith("Missing key for job"))) throw error;
    }
  }
  if (removedCopies.length > 0) {
    await withRedisTimeout(forgetWaitingJobs(instagramId, removedCopies)).catch(() => {
      console.warn("[Unsent] Removed pause copies not uncounted (Redis was slow)");
    });
  }
  return { removed, activeScrubbed };
}

/**
 * Step 4: the stored notifications of the last 30 days that hold the
 * message, oldest first. The database narrows the rows to the account's
 * payloads with that mid in `messaging` or `standby` (jsonb containment;
 * a payload emptied by a contact deletion holds none); what changes is
 * decided by redactMessageInPayload. A row is written only while it is as it
 * was read, so two clean-ups of one payload (two messages unsent at once) or
 * a contact deletion in between never undo each other.
 */
async function scrubUnsentWebhookEvents({
  instagramId,
  mid,
  now,
}: {
  instagramId: string;
  mid: string;
  now: Date;
}): Promise<{ scrubbed: number; complete: boolean }> {
  const mids = new Set([mid]);
  const since = new Date(now.getTime() - UNSENT_LOOKBACK_MS);
  let scrubbed = 0;
  for (let page = 0; page < WEBHOOK_MAX_PAGES; page++) {
    const rows = await prisma.webhookEvent.findMany({
      where: {
        createdAt: { gte: since },
        OR: [
          {
            payload: {
              path: ["entry"],
              array_contains: [{ id: instagramId, messaging: [{ message: { mid } }] }],
            },
          },
          {
            payload: {
              path: ["entry"],
              array_contains: [{ id: instagramId, standby: [{ message: { mid } }] }],
            },
          },
        ],
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      skip: page * WEBHOOK_PAGE_SIZE,
      take: WEBHOOK_PAGE_SIZE,
      select: { id: true, payload: true },
    });
    for (const row of rows) {
      if (await scrubWebhookEvent(row, mids)) scrubbed += 1;
    }
    if (rows.length < WEBHOOK_PAGE_SIZE) return { scrubbed, complete: true };
  }
  return { scrubbed, complete: false };
}

/**
 * One stored notification without the content of the messages `mids`,
 * written only while the row is as it was read; a row another writer
 * changed in between is read again (at most WEBHOOK_WRITE_ATTEMPTS times).
 * True when this call removed something. Also used by the webhook route
 * for the row it just stored (S9-C3).
 */
export async function scrubWebhookEvent(
  row: { id: string; payload: Prisma.JsonValue },
  mids: ReadonlySet<string>
): Promise<boolean> {
  let current: Prisma.JsonValue | null = row.payload;
  for (let attempt = 0; attempt < WEBHOOK_WRITE_ATTEMPTS && current !== null; attempt++) {
    const redacted = redactMessageInPayload(current, mids);
    if (!redacted) return false;
    const { count } = await prisma.webhookEvent.updateMany({
      where: { id: row.id, payload: { equals: current as Prisma.InputJsonValue } },
      data: { payload: redacted as Prisma.InputJsonValue },
    });
    if (count > 0) return true;
    current =
      (await prisma.webhookEvent.findUnique({ where: { id: row.id }, select: { payload: true } }))
        ?.payload ?? null;
  }
  return false;
}

export interface UnsentCleanup {
  /** The marker was set before: Meta delivered this deletion again. */
  repeat: boolean;
  /** Jobs removed from the queue. */
  jobs: number;
  /** A job the worker ran at that moment lost its text. */
  activeJobScrubbed: boolean;
  /** DM log rows whose text was removed. */
  dmLogs: number;
  /** Replies that waited and now will not go out (FAILED). */
  repliesStopped: number;
  /** Stored notifications whose copy of the message lost its content. */
  webhookEvents: number;
  /** False when more stored notifications held the message than were read. */
  webhookEventsComplete: boolean;
}

/**
 * Removes what the app stored of the message `mid` that `senderId` unsent on
 * the account (steps 1 to 5 above). Throws what the database or Redis
 * throws; the caller decides whether Meta should deliver the deletion again
 * (isTransientCleanupError). When a Redis step fails (S9-C4, R5L1: a full
 * Redis answers OOM), the database steps, which need no Redis, still run
 * first; then that Redis error is thrown, before the event of step 5, which
 * the run that sets the marker writes.
 */
export async function removeUnsentCopies({
  account,
  senderId,
  mid,
  now = new Date(),
}: {
  /** The account row: its id, Instagram business id and workspace. */
  account: { id: string; instagramId: string; workspaceId: string };
  senderId: string;
  mid: string;
  now?: Date;
}): Promise<UnsentCleanup> {
  let redisFailure: { error: unknown } | null = null;
  let first = false;
  try {
    first = await markUnsent(mid);
  } catch (error) {
    redisFailure = { error };
  }
  // The account's own message has no job and no DM log row.
  const fromPerson = Boolean(senderId) && senderId !== account.instagramId;
  let jobs = { removed: 0, activeScrubbed: false };
  if (fromPerson) {
    try {
      jobs = await removeUnsentJobs(account.instagramId, mid);
    } catch (error) {
      redisFailure ??= { error };
    }
  }
  const logs = fromPerson
    ? await scrubUnsentDmLogs({ scope: { instagramAccountId: account.id }, senderId, mid, now })
    : { textRemoved: 0, repliesStopped: 0 };
  const events = await scrubUnsentWebhookEvents({ instagramId: account.instagramId, mid, now });
  if (redisFailure) throw redisFailure.error;

  const result: UnsentCleanup = {
    repeat: !first,
    jobs: jobs.removed,
    activeJobScrubbed: jobs.activeScrubbed,
    dmLogs: logs.textRemoved,
    repliesStopped: logs.repliesStopped,
    webhookEvents: events.scrubbed,
    webhookEventsComplete: events.complete,
  };
  const changed =
    result.jobs + result.dmLogs + result.repliesStopped + result.webhookEvents > 0 ||
    result.activeJobScrubbed;
  if (first || changed) await recordUnsentEvent(account, fromPerson ? senderId : null, result);
  if (!events.complete) {
    console.warn("[Unsent] More stored notifications hold the message than one clean-up reads");
  }
  return result;
}

/** Step 5. Never throws: the event only reports what was done. */
async function recordUnsentEvent(
  account: { id: string; workspaceId: string },
  senderId: string | null,
  result: UnsentCleanup
): Promise<void> {
  try {
    const contact = senderId
      ? await prisma.contact.findUnique({
          where: {
            instagramAccountId_igsid: { instagramAccountId: account.id, igsid: senderId },
          },
          select: { id: true },
        })
      : null;
    await prisma.operationalEvent.create({
      data: {
        workspaceId: account.workspaceId,
        source: "SYSTEM",
        level: "INFO",
        message: UNSENT_EVENT_MESSAGE,
        payload: {
          contactId: contact?.id ?? null,
          byAccount: senderId === null,
          dmLogs: result.dmLogs,
          repliesStopped: result.repliesStopped,
          webhookEvents: result.webhookEvents,
          webhookEventsComplete: result.webhookEventsComplete,
          jobs: result.jobs,
          activeJobScrubbed: result.activeJobScrubbed,
        },
      },
    });
  } catch {
    console.error("[Unsent] Could not record the clean-up in Diagnostics");
  }
}

// Errors that pass: the database or Redis is briefly away. Prisma's codes for
// a server not reached, timed out, a closed connection, an exhausted pool and,
// with the driver adapter, too many connections (P2037, Postgres 53300); the
// socket codes ioredis and pg report.
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "P1001",
  "P1002",
  "P1008",
  "P1017",
  "P2024",
  "P2037",
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
]);
// ioredis without a connection, and pg when the server ended it.
const CONNECTION_MESSAGE = /^(Connection is closed|Stream isn't writeable|Connection terminated)/;
// Redis error replies that pass (S9-C4, R5L1): full under noeviction, a
// replica, loading or busy, a failover. ioredis reports them as a
// ReplyError without a code; the reply's first word says which.
const PASSING_REDIS_REPLY = /^(OOM|READONLY|LOADING|BUSY|TRYAGAIN|MASTERDOWN|CLUSTERDOWN|MISCONF)\b/;
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
const SAFE_CODE = /^[A-Za-z0-9_]{1,40}$/;

function codeOf(error: unknown): string | null {
  if (!isRecord(error) && !(error instanceof Error)) return null;
  const { code, errorCode } = error as { code?: unknown; errorCode?: unknown };
  for (const value of [code, errorCode]) {
    const text = typeof value === "number" ? String(value) : value;
    if (typeof text === "string" && SAFE_CODE.test(text)) return text;
  }
  return null;
}

/**
 * Whether a clean-up error passes by itself (the database or Redis was
 * briefly unreachable or slow, or Redis refused for a while, for example
 * full): then the webhook fails and Meta delivers the deletion again, and
 * every step runs again. Any other error would fail the same way on every
 * delivery. Looks through `cause`.
 */
export function isTransientCleanupError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (current instanceof UnsentRedisTimeoutError) return true;
    const code = codeOf(current);
    if (code && TRANSIENT_CODES.has(code)) return true;
    if (isRecord(current) || current instanceof Error) {
      const { name, message, cause } = current as { name?: unknown; message?: unknown; cause?: unknown };
      if (name === "MaxRetriesPerRequestError") return true;
      if (typeof message === "string" && CONNECTION_MESSAGE.test(message)) return true;
      if (name === "ReplyError" && typeof message === "string" && PASSING_REDIS_REPLY.test(message)) {
        return true;
      }
      current = cause;
    } else {
      return false;
    }
  }
  return false;
}

/**
 * "<error class> <code>" of an error, never its message: that can name a
 * server or quote what was written.
 */
export function errorClassAndCode(error: unknown): string {
  const name =
    error instanceof Error
      ? [error.name, error.constructor?.name].find((value) => SAFE_NAME.test(value ?? "")) ?? "Error"
      : typeof error;
  const code = codeOf(error);
  return code ? `${name} ${code}` : name;
}

/**
 * The ERROR event of a clean-up that failed for good (not transient), once,
 * without text, IGSID or mid. The webhook still answers 200: a redelivery
 * would fail the same way. Never throws.
 */
export async function recordUnsentCleanupFailure(
  workspaceId: string,
  error: unknown
): Promise<void> {
  const what = errorClassAndCode(error);
  console.error("[Unsent] Clean-up failed:", what);
  try {
    await prisma.operationalEvent.create({
      data: {
        workspaceId,
        source: "SYSTEM",
        level: "ERROR",
        message: `Unsent message clean-up failed: ${what}`,
        payload: { error: what },
      },
    });
  } catch {
    console.error("[Unsent] Could not record the failed clean-up in Diagnostics");
  }
}
