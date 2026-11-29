/**
 * B5 (Meta submission plan, part B): the state that keeps automated messages
 * from a person, written and read on the server. What it means for each send
 * is lib/conversation/automation-block.ts.
 *
 * - A pause (Contact.automationPausedUntil, automationPauseReason) never gets
 *   shorter: a new one only extends it (mergePause), and a hand-off keeps
 *   its reason while it runs. The owner's "Automatik fortsetzen" ends it.
 * - A stop (Contact.automationStoppedAt) keeps its earliest time. It is
 *   written together with a ConversationOptOut row, keyed by the workspace,
 *   the account's Instagram business id and a keyed hash of the person
 *   (hashRecipientId, keyed with NEXTAUTH_SECRET, which must never change).
 *   That row outlives "Trennen", a reconnect (a new account row with new
 *   contacts) and a contact deletion; personBlock finds it when the contact
 *   shows no stop and seeds the contact again. A start word or the owner's
 *   "Abmeldung aufheben" deletes both.
 * - A stop also stops the person's open offers and removes their queued
 *   reminder, follow-up and read-fallback jobs (cleanUpAfterStop). A pause
 *   removes nothing: each send decides when it runs (plan S7 amendment A).
 *
 * Nothing here calls Meta.
 */

import type { Prisma, PrismaClient } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { addContactTags } from "@/lib/contacts/store";
import { isLocale } from "@/lib/i18n/locale";
import { cancelOfferJob } from "@/lib/offers/jobs";
import { offerJobId } from "@/lib/offers/schedule";
import { pauseJitterMs } from "@/lib/queue/account-pause";
import { getDMQueue, type DmQueueJob } from "@/lib/queue/client";
import { formatError, logWorkerEvent } from "@/lib/queue/send-helpers";
import { hashRecipientId } from "@/lib/tracking/server";
import {
  automationBlock,
  BLOCKED_PAUSED_MESSAGE,
  BLOCKED_STOPPED_MESSAGE,
  blockedMessage,
  MAX_CONTACT_HOLDS,
  PAUSED_UNTIL_RESUMED_MS,
  type AutomationBlock,
  type AutomationStateFields,
  type PauseReason,
} from "./automation-block";
import {
  resolveControls,
  type ConversationControls,
  type ControlsLocale,
} from "./controls";

/** The state columns, for every select that hands a contact to a send. */
export const CONTACT_STATE_SELECT = {
  automationPausedUntil: true,
  automationPauseReason: true,
  automationStoppedAt: true,
} satisfies Prisma.ContactSelect;

export { BLOCKED_PAUSED_MESSAGE, BLOCKED_STOPPED_MESSAGE, blockedMessage };

/** The installation's language (DEFAULT_LOCALE): the built-in tags follow it. */
export function installationLocale(
  env: Record<string, string | undefined> = process.env
): ControlsLocale {
  const value = env.DEFAULT_LOCALE;
  return isLocale(value) && value === "de" ? "de" : "en";
}

/** A workspace's controls in effect, from its stored JSON. */
export function workspaceControls(
  stored: unknown,
  env: Record<string, string | undefined> = process.env
): ConversationControls {
  return resolveControls(stored, installationLocale(env));
}

/** Where an opt-out is recorded: the workspace, the business account, the hashed person. */
export interface OptOutKey {
  workspaceId: string;
  /** InstagramAccount.instagramId, the business id (stable across reconnects). */
  businessInstagramId: string;
  igsid: string;
}

function optOutWhere({ workspaceId, businessInstagramId, igsid }: OptOutKey) {
  return { workspaceId, businessInstagramId, recipientHash: hashRecipientId(igsid) };
}

/** The person's opt-out record, or null. One unique lookup. */
export async function findOptOut(key: OptOutKey): Promise<{ stoppedAt: Date } | null> {
  return prisma.conversationOptOut.findUnique({
    where: { workspaceId_businessInstagramId_recipientHash: optOutWhere(key) },
    select: { stoppedAt: true },
  });
}

/**
 * The person's state as every send reads it: the contact's own, and, when
 * the contact shows no stop, an opt-out recorded for an earlier contact of
 * this person (before "Trennen", a reconnect or a contact deletion). Such a
 * record seeds the contact (its stop time and the stop tag), so Contacts
 * shows "Abgemeldet" again. Throws on a database error: nothing may be sent
 * before the state is known.
 */
export async function personBlock({
  contact,
  now = Date.now(),
  ...key
}: OptOutKey & {
  contact: ({ id: string } & AutomationStateFields) | null | undefined;
  now?: number;
}): Promise<AutomationBlock | null> {
  const own = automationBlock(contact, now);
  if (own?.kind === "stopped") return own;
  const optOut = await findOptOut(key);
  if (!optOut) return own;
  if (contact) await seedStop(contact.id, key.workspaceId, optOut.stoppedAt);
  return { kind: "stopped", since: optOut.stoppedAt };
}

// Best effort: the stop holds through the record either way.
async function seedStop(contactId: string, workspaceId: string, at: Date): Promise<void> {
  try {
    const { count } = await prisma.contact.updateMany({
      where: { id: contactId, automationStoppedAt: null },
      data: { automationStoppedAt: at },
    });
    if (count === 0) return;
    const workspace = await prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { conversationControls: true },
    });
    const tag = workspaceControls(workspace?.conversationControls).stop.tag;
    if (tag) await addContactTags(workspaceId, contactId, [tag]);
  } catch (error) {
    console.error("[Conversation] Could not mark the contact opted out again:", formatError(error));
  }
}

// How strictly a reason holds automated messages back: a hand-off and the
// owner's own pause keep every answer back, a reply by hand only what the
// app starts by itself.
const STRICTNESS: Record<PauseReason, number> = {
  OWNER_REPLIED: 0,
  OWNER_PAUSED: 1,
  HUMAN_REQUESTED: 2,
};

function isReason(value: string | null): value is PauseReason {
  return value === "HUMAN_REQUESTED" || value === "OWNER_REPLIED" || value === "OWNER_PAUSED";
}

/**
 * A new pause on top of the current one: it ends at the later of both and
 * never earlier, and its reason is the stricter of both while the current
 * one runs, so a hand-off stays a hand-off when the owner replies by hand.
 * Null when nothing changes.
 */
export function mergePause(
  current: { until: Date | null; reason: string | null },
  wanted: { until: Date; reason: PauseReason },
  now: number
): { until: Date; reason: PauseReason } | null {
  const running = current.until !== null && current.until.getTime() > now;
  if (!running) return wanted;
  const currentReason: PauseReason = isReason(current.reason) ? current.reason : "OWNER_PAUSED";
  const until =
    current.until!.getTime() >= wanted.until.getTime() ? current.until! : wanted.until;
  const reason =
    STRICTNESS[currentReason] >= STRICTNESS[wanted.reason] ? currentReason : wanted.reason;
  if (until.getTime() === current.until!.getTime() && reason === currentReason) return null;
  return { until, reason };
}

/** The end of a pause of `hours` from `from`; null hours: until the owner resumes it. */
export function pauseEnd(from: number, hours: number | null): Date {
  return new Date(hours === null ? PAUSED_UNTIL_RESUMED_MS : from + hours * 60 * 60_000);
}

/**
 * Pause automated messages to the contact until `until` (mergePause). A
 * write that raced another (the row changed since it was read) is read and
 * merged again. The pause in effect afterwards, or null without a contact.
 */
export async function pauseContact({
  contactId,
  until,
  reason,
  now = Date.now(),
}: {
  contactId: string;
  until: Date;
  reason: PauseReason;
  now?: number;
}): Promise<{ until: Date; reason: PauseReason } | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await prisma.contact.findUnique({
      where: { id: contactId },
      select: { automationPausedUntil: true, automationPauseReason: true },
    });
    if (!current) return null;
    const next = mergePause(
      { until: current.automationPausedUntil, reason: current.automationPauseReason },
      { until, reason },
      now
    );
    if (!next) {
      return {
        until: current.automationPausedUntil!,
        reason: isReason(current.automationPauseReason)
          ? current.automationPauseReason
          : "OWNER_PAUSED",
      };
    }
    const { count } = await prisma.contact.updateMany({
      where: {
        id: contactId,
        automationPausedUntil: current.automationPausedUntil,
        automationPauseReason: current.automationPauseReason,
      },
      data: { automationPausedUntil: next.until, automationPauseReason: next.reason },
    });
    if (count === 1) return next;
  }
  throw new Error("The contact's pause changed three times while it was written");
}

/** End the contact's pause ("Automatik fortsetzen"). */
export async function resumeContact(contactId: string): Promise<void> {
  await prisma.contact.updateMany({
    where: { id: contactId },
    data: { automationPausedUntil: null, automationPauseReason: null },
  });
}

/** The person who opts out, as their contact and their account know them. */
export interface PersonRef extends OptOutKey {
  contactId: string;
}

/**
 * The opt-out record of a stop at `at`: created, or moved to `at` when it
 * holds a later time (an earlier one stays).
 */
export async function recordOptOut(
  key: OptOutKey,
  at: Date,
  db: Pick<Prisma.TransactionClient, "conversationOptOut"> = prisma
): Promise<void> {
  const where = optOutWhere(key);
  await db.conversationOptOut.createMany({
    data: [{ ...where, stoppedAt: at }],
    skipDuplicates: true,
  });
  await db.conversationOptOut.updateMany({
    where: { ...where, stoppedAt: { gt: at } },
    data: { stoppedAt: at },
  });
}

/**
 * Record a stop: the contact's stop time (an earlier one stays), the
 * opt-out record (likewise) and the stop tag, in one transaction. `db`: the
 * client to write with (the stop-word backfill passes its own).
 */
export async function stopContact(
  { at, tag, ...person }: PersonRef & { at: Date; tag: string },
  db: Pick<PrismaClient, "$transaction"> = prisma
): Promise<void> {
  await db.$transaction(async (tx) => {
    await tx.contact.updateMany({
      where: {
        id: person.contactId,
        OR: [{ automationStoppedAt: null }, { automationStoppedAt: { gt: at } }],
      },
      data: { automationStoppedAt: at },
    });
    await recordOptOut(person, at, tx);
    if (tag.trim()) await addContactTags(person.workspaceId, person.contactId, [tag], tx);
  });
}

/**
 * Lift a stop (a start word, or the owner's "Abmeldung aufheben"): the
 * contact's stop time, the opt-out record and the stop tag go, together.
 */
export async function liftStop({ tag, ...person }: PersonRef & { tag: string }): Promise<void> {
  const where = optOutWhere(person);
  await prisma.$transaction(async (tx) => {
    await tx.contact.updateMany({
      where: { id: person.contactId },
      data: { automationStoppedAt: null },
    });
    await tx.conversationOptOut.deleteMany({ where });
    if (tag.trim()) {
      await tx.contactTag.deleteMany({ where: { contactId: person.contactId, tag: tag.trim() } });
    }
  });
}

/** Remove a queued job by its id. Best effort: one that is gone or running is left alone. */
async function removeQueuedJob(jobId: string): Promise<void> {
  try {
    await getDMQueue().remove(jobId);
  } catch (error) {
    console.log("[Conversation] Could not remove job", jobId, formatError(error));
  }
}

/**
 * After a stop: the person's open offers (not delivered, not stopped) stop
 * with CONTACT_STOPPED and lose their reminder, and the follow-up and
 * read-fallback jobs of the account's campaigns for the person go. Best
 * effort: every send checks the state itself before it calls Meta.
 */
export async function cleanUpAfterStop({
  contactId,
  accountRowId,
  instagramId,
  igsid,
}: {
  contactId: string;
  accountRowId: string;
  instagramId: string;
  igsid: string;
}): Promise<{ offers: number; jobs: number }> {
  let offers = 0;
  let jobs = 0;
  try {
    const open = await prisma.contactOffer.findMany({
      where: { contactId, sentAt: null, stoppedAt: null },
      select: { id: true },
    });
    if (open.length > 0) {
      const { count } = await prisma.contactOffer.updateMany({
        where: { id: { in: open.map((row) => row.id) }, sentAt: null, stoppedAt: null },
        data: { stoppedAt: new Date(), stopReason: "CONTACT_STOPPED" },
      });
      offers = count;
      for (const row of open) await cancelOfferJob(offerJobId.reminder(row.id));
    }
  } catch (error) {
    console.error("[Conversation] Could not stop the person's offers:", formatError(error));
  }
  try {
    const campaigns = await prisma.automation.findMany({
      where: {
        instagramAccountId: accountRowId,
        OR: [{ followUpEnabled: true }, { openingDmEnabled: true }],
      },
      select: { id: true, followUpEnabled: true, openingDmEnabled: true },
    });
    for (const campaign of campaigns) {
      if (campaign.followUpEnabled) {
        await removeQueuedJob(`followup_${campaign.id}_${igsid}`);
        jobs += 1;
      }
      if (campaign.openingDmEnabled) {
        await removeQueuedJob(`read_fallback_${instagramId}_${igsid}_${campaign.id}`);
        jobs += 1;
      }
    }
  } catch (error) {
    console.error("[Conversation] Could not remove the person's queued jobs:", formatError(error));
  }
  return { offers, jobs };
}

/** The id of a job's copy held back for a person's pause: `<base>_held_<n>`. */
export function heldJobId(baseJobId: string, held: number | undefined): {
  number: number;
  jobId: string;
} {
  const number = (held ?? 0) + 1;
  return { number, jobId: `${baseJobId}_held_${number}` };
}

/** When a copy held for a pause runs: the pause's end plus up to a minute, by its id. */
export function heldRunAt(until: number, jobId: string): number {
  return until + pauseJitterMs(jobId);
}

/**
 * Queue a job's copy for the end of the person's pause (sendDecision's
 * "hold"), as `<base>_held_<n>`, at most MAX_CONTACT_HOLDS times. The copy
 * decides again when it runs. Removed once it completes, as a copy for an
 * account pause is: a retained one would swallow the same id later.
 */
export async function queueHeldCopy({
  name,
  data,
  baseJobId,
  held,
  until,
  now = Date.now(),
}: {
  name: string;
  data: DmQueueJob;
  /** The job's usual id, without ":". */
  baseJobId: string;
  /** How often this job was held back already (its data's heldRequeue). */
  held: number | undefined;
  until: number;
  now?: number;
}): Promise<{ jobId: string; runAt: number } | null> {
  const copy = heldJobId(baseJobId, held);
  if (copy.number > MAX_CONTACT_HOLDS) return null;
  const runAt = heldRunAt(until, copy.jobId);
  await getDMQueue().add(
    name,
    { ...data, heldRequeue: copy.number } as DmQueueJob,
    { jobId: copy.jobId, delay: Math.max(0, runAt - now), removeOnComplete: true }
  );
  console.log(
    `[Conversation] ${baseJobId}: held for the person's pause until ${new Date(runAt).toISOString()} (hold ${copy.number})`
  );
  return { jobId: copy.jobId, runAt };
}

/** An entry in Diagnostics about a person's state: the IGSID and the contact, never a text. */
export async function logConversationEvent({
  workspaceId,
  kind,
  message,
  userId,
  contactId,
  source = "worker",
  details = {},
}: {
  workspaceId: string;
  kind: string;
  message: string;
  userId: string;
  contactId: string | null;
  source?: "worker" | "web";
  details?: Record<string, Prisma.InputJsonValue | null>;
}): Promise<void> {
  const payload = { kind, userId, contactId, ...details };
  if (source === "worker") {
    await logWorkerEvent({ workspaceId, level: "INFO", message, payload });
    return;
  }
  try {
    await prisma.operationalEvent.create({
      data: { workspaceId, source: "SYSTEM", level: "INFO", message, payload },
    });
  } catch {
    // Best effort, like every event.
  }
}

/** "2026-11-30 14:05 UTC", or "until resumed", for event messages. */
export function eventTime(until: Date): string {
  return until.getTime() >= PAUSED_UNTIL_RESUMED_MS
    ? "until resumed"
    : `${until.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
