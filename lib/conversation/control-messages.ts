/**
 * B5 (Meta submission plan, part B): a DM that is a control word, as the
 * worker's message job handles it (lib/queue/dm-worker.ts) before any
 * campaign could answer it.
 *
 * 1. State, only on the job's first run (a copy for an account pause sends
 *    the confirmation and nothing else, so a copy of an old "start" never
 *    undoes a later "stop"; nor does a start word on a BullMQ retry):
 *    - hand-off: humanRequestedAt, a pause (HUMAN_REQUESTED) for the
 *      workspace's hours or until resumed, the hand-off tag;
 *    - stop: the stop time (an earlier one stays) with its opt-out record
 *      and the stop tag, then the clean-up of the person's offers and queued
 *      follow-up and read-fallback jobs;
 *    - start: only while the person is stopped (otherwise the DM goes on
 *      like any DM): the stop, its record and the stop tag go.
 *    One INFO event each (handoff, opt-out, opt-in).
 * 2. The hand-off e-mail to the owners and admins (lib/ops/handoff-mail.ts),
 *    at most one per person a day.
 * 3. The confirmation, only if the workspace saved a text for this word and
 *    the state is still what the word made it: one plain DM, a direct answer
 *    inside the window the person's DM just opened (checked before anything
 *    leads to Meta, so a job that runs late asks nothing). At most one per
 *    person and word in 10 minutes (a Redis key, 10 minutes), counted in the
 *    monthly DMs and claimed per message (a retry or a redelivery sends
 *    none). While the account is paused for a Meta limit it waits for the
 *    pause, as a DM answer does. A refusal is logged and never tried again.
 *    No DM log row: those belong to campaigns.
 *
 * A DM in `standby` (another app receives the conversation) records the
 * state and sends the e-mail, never a confirmation.
 */

import { createHash } from "node:crypto";
import type { Job } from "bullmq";
import type { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import {
  addContactTags,
  ensureContact,
  type ContactSummary,
} from "@/lib/contacts/store";
import {
  isConfirmedSendRejection,
  isDeliveryUnconfirmed,
} from "@/lib/instagram/delivery-errors";
import {
  createInstagramContext,
  hasInstagramCredentials,
  sendDirectMessage,
  type ProviderAccount,
} from "@/lib/instagram/provider";
import {
  releaseWorkspaceDMReservation,
  reserveWorkspaceDMSend,
} from "@/lib/billing/usage";
import { withinWindow } from "@/lib/offers/schedule";
import { sendHandoffMail } from "@/lib/ops/handoff-mail";
import { checkAccountPause, metaLimitOf, pauseAccountForLimit } from "@/lib/queue/account-pause";
import { getRedisConnection, type ProcessMessageJob } from "@/lib/queue/client";
import {
  claimPostbackDelivery,
  formatError,
  logWorkerEvent,
  sendClaimedPostback,
} from "@/lib/queue/send-helpers";
import { renderMessageWithoutLink } from "@/lib/tracking/message";
import type { AutomationBlock } from "./automation-block";
import {
  cleanUpAfterStop,
  eventTime,
  liftStop,
  logConversationEvent,
  pauseContact,
  pauseEnd,
  personBlock,
  stopContact,
  workspaceControls,
} from "./automation-state";
import { matchControlWord, type ControlKind, type ConversationControls } from "./controls";

/** At most one confirmation per person and word in this time. */
export const CONTROL_ACK_COOLDOWN_MS = 10 * 60_000;

/** The Redis key of that cooldown (it expires with it). */
export function controlAckKey(accountRowId: string, igsid: string, kind: ControlKind): string {
  return `control_ack:${accountRowId}:${igsid}:${kind}`;
}

/** The account a DM arrived on: its row, as a send needs it, and its workspace's controls. */
export type ControlAccount = ProviderAccount & {
  id: string;
  username: string;
  connectionLostAt?: Date | null;
  workspace: { conversationControls: Prisma.JsonValue | null } | null;
};

/** What became of a confirmation that met the account's pause (holdConversation). */
export type ControlHold = "held" | "window-closed" | "capped";

/**
 * Handle the DM if it is a control word: "handled" (no campaign answers it),
 * or "none" (not one, or a start word from someone who is not stopped).
 * Throws on a database error before the state is written: nothing was sent,
 * and BullMQ's retry handles the DM again. A start word on such a retry is
 * not applied (R6X1): the person stays stopped.
 */
export async function handleControlMessage({
  job,
  account,
  contact,
  standby,
  messageTime,
  holdForPause,
  now = Date.now(),
}: {
  job: Pick<Job<ProcessMessageJob>, "id" | "data" | "attemptsMade">;
  account: ControlAccount;
  /** The sender's contact as the job recorded it; null in standby or after a failed write. */
  contact: ContactSummary | null;
  standby: boolean;
  /** When the DM arrived (epoch ms). */
  messageTime: number;
  /** Queue the job's copy for the end of the account's pause, carrying the word. */
  holdForPause: (resumeAt: number, kind: ControlKind) => Promise<ControlHold>;
  now?: number;
}): Promise<"handled" | "none"> {
  const { messageText, senderId } = job.data;
  const controls = workspaceControls(account.workspace?.conversationControls);
  // A copy queued for the account's pause carries the word it confirms.
  const copyOf = job.data.control;
  const kind = copyOf ?? matchControlWord(messageText, controls);
  if (!kind) return "none";

  const person =
    contact ??
    (await ensureContact({
      workspaceId: account.workspaceId,
      instagramAccountId: account.id,
      igsid: senderId,
      // A DM in standby is not recorded as a message to the app.
      interactionAt: standby ? null : new Date(messageTime),
    }));
  const key = {
    workspaceId: account.workspaceId,
    businessInstagramId: account.instagramId,
    igsid: senderId,
  };
  const block = await personBlock({ contact: person, ...key, now });
  // "start" is a word only for someone who is stopped.
  if (!copyOf && kind === "start" && block?.kind !== "stopped") return "none";

  const firstRun = !copyOf && !job.data.pauseRequeue && !job.data.heldRequeue;
  // R6X1: a start word that comes in again after an error (a BullMQ retry,
  // 5 and 15 minutes later) never lifts a stop. The person may have written a
  // stop word in between, and a stop keeps its earliest time, so nothing tells
  // which word is newer. Losing a start is the safe direction: the person
  // writes it once more. No confirmation, and no campaign answers the DM. A
  // stop or hand-off word on a retry is applied as before. A job that BullMQ
  // runs again after a worker crash keeps attemptsMade at 0 and lifts.
  if (firstRun && kind === "start" && (job.attemptsMade ?? 0) > 0) {
    console.log("[Conversation] Start word not applied: it came in again after an error", job.id);
    await logConversationEvent({
      workspaceId: account.workspaceId,
      kind: "start-not-applied",
      message: "Start word not applied: it came in again after an error, so the person stays opted out",
      userId: senderId,
      contactId: person.id,
      details: standby ? { standby: true } : {},
    });
    return "handled";
  }

  let state = block;
  let pausedUntil: Date | null = null;
  if (firstRun) {
    const applied = await applyControlWord({
      kind,
      contact: person,
      igsid: senderId,
      account,
      controls,
      messageTime,
      standby,
      now,
    });
    state = applied.state;
    pausedUntil = applied.pausedUntil;
  }

  if (firstRun && kind === "handoff" && pausedUntil) {
    try {
      await sendHandoffMail(
        {
          contactId: person.id,
          account: { id: account.id, workspaceId: account.workspaceId, username: account.username },
          person: person.username,
          requestedAt: new Date(messageTime),
          pausedUntil,
          tag: controls.handoff.tag,
          // Whether the person gets the saved text: not in standby, not
          // after an opt-out (which outranks the pause), not while the
          // connection is lost.
          confirmation:
            !standby &&
            !account.connectionLostAt &&
            stateMatches("handoff", state) &&
            controls.handoff.confirmation.trim() !== "",
        },
        { now }
      );
    } catch (error) {
      console.error("[Conversation] The hand-off e-mail could not be sent:", formatError(error));
    }
  }

  if (!standby) {
    await sendConfirmation({
      job,
      kind,
      text: controls[kind].confirmation,
      account,
      contact: person,
      state,
      messageTime,
      holdForPause,
      now,
    });
  }
  return "handled";
}

async function applyControlWord({
  kind,
  contact,
  igsid,
  account,
  controls,
  messageTime,
  standby,
  now,
}: {
  kind: ControlKind;
  contact: ContactSummary;
  /** The person (the DM's sender). */
  igsid: string;
  account: ControlAccount;
  controls: ConversationControls;
  messageTime: number;
  standby: boolean;
  now: number;
}): Promise<{ state: AutomationBlock | null; pausedUntil: Date | null }> {
  const person = {
    contactId: contact.id,
    workspaceId: account.workspaceId,
    businessInstagramId: account.instagramId,
    igsid,
  };
  const at = new Date(messageTime);
  const details: Record<string, boolean> = standby ? { standby: true } : {};

  if (kind === "handoff") {
    await prisma.contact.updateMany({
      where: { id: contact.id },
      data: { humanRequestedAt: at },
    });
    const pause = await pauseContact({
      contactId: contact.id,
      until: pauseEnd(messageTime, controls.handoff.pauseHours),
      reason: "HUMAN_REQUESTED",
      now,
    });
    if (controls.handoff.tag) {
      await addContactTags(account.workspaceId, contact.id, [controls.handoff.tag]);
    }
    const until = pause?.until ?? pauseEnd(messageTime, controls.handoff.pauseHours);
    await logConversationEvent({
      workspaceId: account.workspaceId,
      kind: "handoff",
      message: `Asked for a person: automated messages to this person paused until ${eventTime(until)}`,
      userId: person.igsid,
      contactId: contact.id,
      details: { ...details, until: until.toISOString() },
    });
    const stopped = contact.automationStoppedAt ?? null;
    return {
      state: stopped
        ? { kind: "stopped", since: stopped }
        : { kind: "paused", until, reason: pause?.reason ?? "HUMAN_REQUESTED" },
      pausedUntil: until,
    };
  }

  if (kind === "stop") {
    await stopContact({ ...person, at, tag: controls.stop.tag });
    const cleaned = await cleanUpAfterStop({
      contactId: contact.id,
      accountRowId: account.id,
      instagramId: account.instagramId,
      igsid: person.igsid,
    });
    await logConversationEvent({
      workspaceId: account.workspaceId,
      kind: "opt-out",
      message: "Opted out: no automated messages to this person any more",
      userId: person.igsid,
      contactId: contact.id,
      details: { ...details, offersStopped: cleaned.offers },
    });
    const since = contact.automationStoppedAt && contact.automationStoppedAt < at
      ? contact.automationStoppedAt
      : at;
    return { state: { kind: "stopped", since }, pausedUntil: null };
  }

  await liftStop({ ...person, tag: controls.stop.tag });
  await logConversationEvent({
    workspaceId: account.workspaceId,
    kind: "opt-in",
    message: "Opted in again: automated messages to this person run again",
    userId: person.igsid,
    contactId: contact.id,
    details,
  });
  return { state: null, pausedUntil: null };
}

/** Whether the state is still what the word made it. */
function stateMatches(kind: ControlKind, state: AutomationBlock | null): boolean {
  if (kind === "stop") return state?.kind === "stopped";
  if (kind === "start") return state?.kind !== "stopped";
  return state?.kind === "paused";
}

async function sendConfirmation({
  job,
  kind,
  text,
  account,
  contact,
  state,
  messageTime,
  holdForPause,
  now,
}: {
  job: Pick<Job<ProcessMessageJob>, "id" | "data">;
  kind: ControlKind;
  text: string;
  account: ControlAccount;
  contact: ContactSummary;
  state: AutomationBlock | null;
  /** When the person's DM arrived (epoch ms): it opened the window the confirmation answers in. */
  messageTime: number;
  holdForPause: (resumeAt: number, kind: ControlKind) => Promise<ControlHold>;
  now: number;
}): Promise<void> {
  const { senderId, messageId } = job.data;
  const message = renderMessageWithoutLink({
    message: text,
    commenterName: contact.username,
    fallbackName: "",
  });
  if (!message) return;
  const skip = (why: string) =>
    console.log(`[Conversation] ${kind} confirmation not sent (${why})`, job.id);
  if (!stateMatches(kind, state)) return skip("the state changed since");
  // Instagram's 24-hour window, counted from the person's DM or a later tap
  // or DM of theirs, before anything that leads to Meta: a job that runs
  // late (a worker outage, a copy queued for the account's pause that runs
  // behind its time) asks nothing once it has closed.
  const windowFrom = Math.max(messageTime, contact.lastInteractionAt?.getTime() ?? 0);
  if (!withinWindow(windowFrom, now)) return skip("the messaging window closed");
  if (account.connectionLostAt) return skip("the Instagram connection is lost");
  if (!hasInstagramCredentials(account)) return skip("no Instagram access token");

  let context;
  try {
    context = await createInstagramContext(account, `${job.id}:control:${kind}`);
  } catch {
    return skip("the access token could not be decrypted");
  }

  const resumeAt = await checkAccountPause(account.instagramId);
  if (resumeAt !== null) {
    const outcome = await holdForPause(resumeAt, kind);
    if (outcome !== "held") skip(`the account's pause outlasts the window (${outcome})`);
    return;
  }

  let first: string | null;
  try {
    first = await getRedisConnection().set(
      controlAckKey(account.id, senderId, kind),
      "1",
      "PX",
      CONTROL_ACK_COOLDOWN_MS,
      "NX"
    );
  } catch {
    // Without the cooldown at most the claim below would hold; one less
    // confirmation is the safer side.
    return skip("Redis did not answer");
  }
  if (first !== "OK") return skip("one went out in the last 10 minutes");

  const usage = await reserveWorkspaceDMSend(account.workspaceId);
  if (!usage.allowed) return skip(`monthly DM limit reached (${usage.limit})`);
  const release = () => releaseWorkspaceDMReservation(account.workspaceId, usage.periodStart);

  const operationId = createHash("sha256")
    .update(JSON.stringify([account.id, "control", kind, messageId]))
    .digest("hex");
  let claimed: boolean;
  try {
    claimed = await claimPostbackDelivery(operationId);
  } catch (error) {
    await release();
    throw error;
  }
  if (!claimed) {
    await release();
    return skip("this message was confirmed before");
  }

  try {
    await sendClaimedPostback({
      operationId,
      send: () =>
        sendDirectMessage({
          context,
          instagramAccountId: account.instagramId,
          userId: senderId,
          message,
        }),
    });
    console.log(`[Conversation] ${kind} confirmation sent`, job.id);
  } catch (error) {
    if (isConfirmedSendRejection(error)) await release();
    const limit = metaLimitOf(error);
    if (limit) {
      await pauseAccountForLimit({
        instagramAccountId: account.instagramId,
        workspaceId: account.workspaceId,
        account: account.username,
        error: limit,
      });
    }
    await logWorkerEvent({
      workspaceId: account.workspaceId,
      level: isDeliveryUnconfirmed(error) ? "WARNING" : "INFO",
      message: `Confirmation of a ${kind === "handoff" ? "hand-off" : kind} word not sent: ${formatError(error)}`,
      payload: { kind: `${kind}-confirmation`, userId: senderId, contactId: contact.id },
    });
  }
}
