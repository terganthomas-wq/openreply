/**
 * B5 (Meta submission plan, part B, plan S7 amendment I): the stop and start
 * words people wrote before the conversation controls were live (or while an
 * older worker ran), applied once from the stored Meta notifications
 * (WebhookEvent) of the last 30 days. scripts/backfill-stop-words.ts runs it.
 *
 * What counts: the DMs with text a person sent, in `messaging` and in
 * `standby` (another app had the conversation), each message once however
 * often Meta delivered it. A whole-message stop or start word of the
 * workspace's lists (matchControlWord, B5's normalizer) counts, per account
 * and person in time order: a start lifts an earlier stop, a stop keeps the
 * earliest time since the person's last start. A hand-off word is not applied
 * afterwards (its pause would start late). Left out: echoes, messages the
 * person unsent (B6 removed their content), deleted, unsupported and
 * text-less messages, and anything the account sent itself.
 *
 * What it writes, with --apply only: for each person whose last such word is
 * a stop, that stop as the live worker writes it (stopContact: the stop
 * time, keeping an earlier one, the opt-out record and the stop tag), or only
 * the opt-out record when the person has no contact on that account. Nothing
 * else: no confirmation, no e-mail, no event, no Meta call, no Redis. It
 * never lifts a stop (one the owner set stays) and never stops someone again
 * whose opt-out the owner lifted after that stop ("stop-lifted" in
 * Diagnostics). Run twice, the second run changes nothing.
 *
 * The dry run, the default, reads inside one READ ONLY transaction, so it
 * cannot write anything. Both print counts only: never a text, an Instagram
 * id or a handle.
 */

import type { Prisma, PrismaClient } from "@/app/generated/prisma/client";
import { hashRecipientId } from "@/lib/tracking/server";
import { recordOptOut, stopContact, workspaceControls } from "./automation-state";
import { matchControlWord, type ConversationControls } from "./controls";

/** How far back the stored notifications are read. */
export const BACKFILL_DAYS = 30;
/** Notifications per read (createdAt index). */
export const BACKFILL_BATCH = 200;
/** The longest the dry run's read-only transaction may take. */
export const BACKFILL_DRY_RUN_TIMEOUT_MS = 15 * 60_000;

const DAY_MS = 24 * 60 * 60_000;

/** A DM with text that a person sent, as one stored notification holds it. */
export interface StoredDm {
  /** The business account (the entry). */
  instagramAccountId: string;
  /** The person. */
  senderId: string;
  mid: string;
  text: string;
  /** When Meta says it was sent (epoch ms), else when it was stored. */
  at: number;
  /** It came in `standby`. */
  standby: boolean;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * The DMs with text people sent in one stored notification, in `messaging`
 * and `standby`, in the order they are stored. The same rules as the
 * webhook's own parsers (parseMessageEvents, parseStandbyMessageEvents).
 */
export function dmsInPayload(payload: unknown, storedAt: number): StoredDm[] {
  if (!isRecord(payload) || payload.object !== "instagram" || !Array.isArray(payload.entry)) {
    return [];
  }
  const dms: StoredDm[] = [];
  for (const entry of payload.entry) {
    if (!isRecord(entry)) continue;
    const lists: [unknown, boolean][] = [
      [entry.messaging, false],
      [entry.standby, true],
    ];
    for (const [items, standby] of lists) {
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (!isRecord(item) || !isRecord(item.message)) continue;
        const message = item.message;
        if (message.is_echo || message.is_deleted || message.is_unsupported || message.redacted) {
          continue;
        }
        const body = text(message.text).trim();
        const mid = text(message.mid);
        const senderId = isRecord(item.sender) ? text(item.sender.id) : "";
        const accountId =
          text(entry.id) || (isRecord(item.recipient) ? text(item.recipient.id) : "");
        if (!body || !mid || !senderId || !accountId || senderId === accountId) continue;
        const at =
          typeof item.timestamp === "number" && Number.isFinite(item.timestamp)
            ? item.timestamp
            : storedAt;
        dms.push({ instagramAccountId: accountId, senderId, mid, text: body, at, standby });
      }
    }
  }
  return dms;
}

/** A stop or start word, without its text. `order`: where it was read, for equal times. */
export interface ControlWordEvent {
  instagramAccountId: string;
  senderId: string;
  mid: string;
  kind: "stop" | "start";
  at: number;
  order: number;
}

/** Whether the DM is a stop or start word of these controls (a hand-off word is not applied afterwards). */
export function controlWordOf(
  dm: Pick<StoredDm, "text">,
  controls: ConversationControls
): "stop" | "start" | null {
  const kind = matchControlWord(dm.text, controls);
  return kind === "stop" || kind === "start" ? kind : null;
}

/** What a person's words leave, per account and person. */
export interface PersonOutcome {
  instagramAccountId: string;
  senderId: string;
  /** The earliest stop since their last start (epoch ms); null: their last word was a start. */
  stoppedAt: number | null;
}

/**
 * Per account and person, in time order: each message once, a start lifts a
 * stop (and is nothing without one), a stop keeps the earliest time since the
 * last start.
 */
export function foldControlWords(events: readonly ControlWordEvent[]): PersonOutcome[] {
  const seen = new Set<string>();
  const unique = events.filter((event) => {
    const key = JSON.stringify([event.instagramAccountId, event.mid]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  unique.sort((a, b) => a.at - b.at || a.order - b.order);

  const people = new Map<string, PersonOutcome>();
  for (const event of unique) {
    const key = JSON.stringify([event.instagramAccountId, event.senderId]);
    const person = people.get(key) ?? {
      instagramAccountId: event.instagramAccountId,
      senderId: event.senderId,
      stoppedAt: null,
    };
    person.stoppedAt = event.kind === "start" ? null : (person.stoppedAt ?? event.at);
    people.set(key, person);
  }
  return [...people.values()];
}

/** What a run found and did (or, in the dry run, would do). Counts only. */
export interface BackfillCounts {
  /** Stored notifications read. */
  notifications: number;
  /** DMs with text in them, each once. */
  dms: number;
  stopWords: number;
  startWords: number;
  /** People whose last such word is a stop. */
  people: number;
  /** Contacts that get the stop, or an earlier stop time. */
  contacts: number;
  /** People without a contact on the account: their opt-out record only. */
  recordsOnly: number;
  /** Already stopped since then or earlier, record included: nothing to write. */
  alreadyStopped: number;
  /** Left alone: the owner lifted their opt-out after that stop. */
  liftedByOwner: number;
  /** DMs to accounts that are no longer connected: left alone. */
  unknownAccounts: number;
}

/** The tables the backfill reads; a client or a transaction. */
export type BackfillReader = Pick<
  Prisma.TransactionClient,
  "webhookEvent" | "instagramAccount" | "operationalEvent" | "contact" | "conversationOptOut"
>;

interface Account {
  id: string;
  workspaceId: string;
  instagramId: string;
  controls: ConversationControls;
}

/**
 * Read, decide and, with `writer` (--apply), write. Without a writer it only
 * counts. Throws on a database error: a write is one person's stop at a time,
 * so a run that stops halfway is completed by the next one.
 */
export async function runStopWordBackfill({
  reader,
  writer,
  now = Date.now(),
  env = process.env,
}: {
  reader: BackfillReader;
  /** The client to write with; null for the dry run. */
  writer: Pick<PrismaClient, "$transaction" | "conversationOptOut"> | null;
  now?: number;
  env?: Record<string, string | undefined>;
}): Promise<BackfillCounts> {
  const counts: BackfillCounts = {
    notifications: 0,
    dms: 0,
    stopWords: 0,
    startWords: 0,
    people: 0,
    contacts: 0,
    recordsOnly: 0,
    alreadyStopped: 0,
    liftedByOwner: 0,
    unknownAccounts: 0,
  };
  const since = new Date(now - BACKFILL_DAYS * DAY_MS);

  // The accounts the DMs went to, each read once.
  const accounts = new Map<string, Account | null>();
  async function accountOf(instagramId: string): Promise<Account | null> {
    if (accounts.has(instagramId)) return accounts.get(instagramId) ?? null;
    const row = await reader.instagramAccount.findUnique({
      where: { instagramId },
      select: {
        id: true,
        workspaceId: true,
        instagramId: true,
        workspace: { select: { conversationControls: true } },
      },
    });
    const account = row
      ? {
          id: row.id,
          workspaceId: row.workspaceId,
          instagramId: row.instagramId,
          controls: workspaceControls(row.workspace?.conversationControls, env),
        }
      : null;
    accounts.set(instagramId, account);
    return account;
  }

  // Every stored notification of the last 30 days, oldest first, by the
  // createdAt index. Only the words are kept, never a text.
  const events: ControlWordEvent[] = [];
  const dmsSeen = new Set<string>();
  let cursor: { createdAt: Date; id: string } | null = null;
  for (;;) {
    const rows: { id: string; createdAt: Date; payload: Prisma.JsonValue }[] =
      await reader.webhookEvent.findMany({
        where: {
          createdAt: { gte: since },
          ...(cursor
            ? {
                OR: [
                  { createdAt: { gt: cursor.createdAt } },
                  { createdAt: cursor.createdAt, id: { gt: cursor.id } },
                ],
              }
            : {}),
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: BACKFILL_BATCH,
        select: { id: true, createdAt: true, payload: true },
      });
    for (const row of rows) {
      counts.notifications += 1;
      for (const dm of dmsInPayload(row.payload, row.createdAt.getTime())) {
        const once = JSON.stringify([dm.instagramAccountId, dm.mid]);
        if (dmsSeen.has(once)) continue;
        dmsSeen.add(once);
        counts.dms += 1;
        const account = await accountOf(dm.instagramAccountId);
        if (!account) {
          counts.unknownAccounts += 1;
          continue;
        }
        const kind = controlWordOf(dm, account.controls);
        if (!kind) continue;
        if (kind === "stop") counts.stopWords += 1;
        else counts.startWords += 1;
        events.push({
          instagramAccountId: dm.instagramAccountId,
          senderId: dm.senderId,
          mid: dm.mid,
          kind,
          at: dm.at,
          order: events.length,
        });
      }
    }
    if (rows.length < BACKFILL_BATCH) break;
    const last = rows[rows.length - 1];
    cursor = { createdAt: last.createdAt, id: last.id };
  }

  const stopped = foldControlWords(events).filter(
    (person): person is PersonOutcome & { stoppedAt: number } => person.stoppedAt !== null
  );
  counts.people = stopped.length;
  if (stopped.length === 0) return counts;

  // The owner's "Abmeldung aufheben" since then, by workspace and person: an
  // explicit decision the backfill never undoes.
  const workspaceIds = [
    ...new Set(
      stopped
        .map((person) => accounts.get(person.instagramAccountId)?.workspaceId)
        .filter((id): id is string => Boolean(id))
    ),
  ];
  const lifts = await reader.operationalEvent.findMany({
    where: {
      workspaceId: { in: workspaceIds },
      createdAt: { gte: since },
      payload: { path: ["kind"], equals: "stop-lifted" },
    },
    select: { workspaceId: true, payload: true, createdAt: true },
  });
  const liftedAt = new Map<string, number>();
  for (const lift of lifts) {
    const userId = isRecord(lift.payload) ? text(lift.payload.userId) : "";
    if (!lift.workspaceId || !userId) continue;
    const key = JSON.stringify([lift.workspaceId, userId]);
    liftedAt.set(key, Math.max(liftedAt.get(key) ?? 0, lift.createdAt.getTime()));
  }

  for (const person of stopped) {
    const account = accounts.get(person.instagramAccountId);
    if (!account) continue;
    const lifted = liftedAt.get(JSON.stringify([account.workspaceId, person.senderId]));
    if (lifted !== undefined && lifted >= person.stoppedAt) {
      counts.liftedByOwner += 1;
      continue;
    }

    const at = new Date(person.stoppedAt);
    const key = {
      workspaceId: account.workspaceId,
      businessInstagramId: account.instagramId,
      igsid: person.senderId,
    };
    const [contact, record] = await Promise.all([
      reader.contact.findUnique({
        where: {
          instagramAccountId_igsid: { instagramAccountId: account.id, igsid: person.senderId },
        },
        select: { id: true, workspaceId: true, automationStoppedAt: true },
      }),
      reader.conversationOptOut.findUnique({
        where: {
          workspaceId_businessInstagramId_recipientHash: {
            workspaceId: key.workspaceId,
            businessInstagramId: key.businessInstagramId,
            // Keyed with NEXTAUTH_SECRET, as automation-state.ts writes it.
            recipientHash: hashRecipientId(person.senderId),
          },
        },
        select: { stoppedAt: true },
      }),
    ]);
    const recordDone = Boolean(record && record.stoppedAt.getTime() <= at.getTime());
    const known = contact && contact.workspaceId === account.workspaceId ? contact : null;

    if (known) {
      const contactDone = Boolean(
        known.automationStoppedAt && known.automationStoppedAt.getTime() <= at.getTime()
      );
      if (contactDone && recordDone) {
        counts.alreadyStopped += 1;
        continue;
      }
      counts.contacts += 1;
      if (writer) {
        await stopContact(
          { ...key, contactId: known.id, at, tag: account.controls.stop.tag },
          writer
        );
      }
      continue;
    }

    if (recordDone) {
      counts.alreadyStopped += 1;
      continue;
    }
    counts.recordsOnly += 1;
    if (writer) await recordOptOut(key, at, writer);
  }
  return counts;
}

/**
 * The whole run as the script starts it: the dry run inside one READ ONLY
 * transaction (any write would fail), or with `apply` the writes through
 * the client.
 */
export async function backfillStopWords({
  client,
  apply,
  now = Date.now(),
  env = process.env,
}: {
  client: PrismaClient;
  apply: boolean;
  now?: number;
  env?: Record<string, string | undefined>;
}): Promise<BackfillCounts> {
  if (apply) return runStopWordBackfill({ reader: client, writer: client, now, env });
  return client.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      return runStopWordBackfill({ reader: tx, writer: null, now, env });
    },
    { timeout: BACKFILL_DRY_RUN_TIMEOUT_MS, maxWait: 30_000 }
  );
}

/** The counts as the script prints them: numbers only. */
export function formatBackfillCounts(counts: BackfillCounts, apply: boolean): string[] {
  return [
    apply
      ? `Stop and start words of the last ${BACKFILL_DAYS} days, applied:`
      : `Stop and start words of the last ${BACKFILL_DAYS} days (dry run, nothing written):`,
    `  stored notifications read: ${counts.notifications}`,
    `  DMs with text in them: ${counts.dms}`,
    `  stop words: ${counts.stopWords}, start words: ${counts.startWords}`,
    `  people whose last word is a stop: ${counts.people}`,
    `  contacts that ${apply ? "got" : "would get"} the stop: ${counts.contacts}`,
    `  people without a contact, opt-out record only: ${counts.recordsOnly}`,
    `  already stopped, nothing to write: ${counts.alreadyStopped}`,
    `  left alone, the owner lifted their opt-out since: ${counts.liftedByOwner}`,
    `  DMs to accounts no longer connected, left alone: ${counts.unknownAccounts}`,
  ];
}

/** The script's arguments: `--dry-run` (the default) or `--apply`, nothing else. */
export function parseBackfillArgs(argv: readonly string[]): { apply: boolean } | { error: string } {
  const unknown = argv.filter((arg) => arg !== "--dry-run" && arg !== "--apply");
  if (unknown.length > 0) return { error: `Unknown argument: ${unknown[0]}` };
  if (argv.includes("--dry-run") && argv.includes("--apply")) {
    return { error: "Either --dry-run or --apply, not both" };
  }
  return { apply: argv.includes("--apply") };
}

/**
 * The variables the run needs, by name only: DATABASE_URL, and
 * NEXTAUTH_SECRET, which keys the opt-out records (without it they would be
 * keyed with a fallback and never match the app's).
 */
export function missingBackfillEnv(env: Record<string, string | undefined>): string[] {
  return ["DATABASE_URL", "NEXTAUTH_SECRET"].filter((name) => !env[name]?.trim());
}

/**
 * An error as the script prints it: its kind and, for a database error,
 * Prisma's code (P1001: the database cannot be reached). Never its message,
 * which can name the database's address.
 */
export function backfillErrorText(error: unknown): string {
  const name = error instanceof Error && /^[A-Za-z]+$/.test(error.name) ? error.name : "Error";
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      ? error.code
      : "";
  return /^P\d{4}$/.test(code) ? `${name} (${code})` : name;
}
