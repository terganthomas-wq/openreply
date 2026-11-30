/**
 * B5 (Meta submission plan, part B): the owner's own reply by hand pauses
 * automated messages to that person (decision 7), so the app does not talk
 * over a conversation a person took over. A reply by hand is an echo the app
 * did not send itself. In this order:
 *
 * 1. The app's own sends are in a register (lib/instagram/own-sends.ts). The
 *    webhook route drops an echo that is registered, or that names this
 *    app's id, and queues any other as a process-echo job, 90 seconds late:
 *    a send whose register write came after its echo is known by then.
 * 2. The job looks again: registered by now, or a send with an unknown
 *    outcome to the same person that started between 3 minutes before and
 *    5 seconds after the echo: not counted.
 * 3. The account, a Meta account of a workspace whose setting is not "off",
 *    and the person's contact, read only (plan S7 amendment F): an echo to
 *    someone without a contact ends there, with no row and no event.
 * 4. An echo from 5 seconds before to 10 seconds after the person's own
 *    last tap or DM is taken for an automatic answer of Instagram itself
 *    (instant reply, FAQ) or of another tool: an INFO event, nothing paused.
 *    The 5 seconds before (S9-C2, R6K3): the echo carries Meta's time, the
 *    person's message the time the app queued it, a little later.
 * 5. Otherwise it is a reply by hand. In mode "pause" the person is paused
 *    with OWNER_REPLIED until the echo's time plus the workspace's hours
 *    (built in: 6); a running pause is only ever extended and a hand-off
 *    stays a hand-off (pauseContact). In mode "observe", the built-in one
 *    while nothing is saved, only the INFO event "would pause". A pause
 *    starts no clean-up: each send decides when it runs (plan S7 amendment A).
 *
 * The Inbox's own send (POST /api/instagram/conversations) applies the same
 * rule at once after Meta accepted the message (recordOwnerReply), without
 * steps 1 to 4: the owner pressed "Send". Nothing here calls Meta.
 */

import { prisma } from "@/lib/db/client";
import { findContact } from "@/lib/contacts/store";
import { isOwnSend, unsureSendNear } from "@/lib/instagram/own-sends";
import type { ProcessEchoJob } from "@/lib/queue/client";
import { automationView, type AutomationView } from "./automation-block";
import {
  eventTime,
  logConversationEvent,
  pauseContact,
  pauseEnd,
  workspaceControls,
} from "./automation-state";

/** An echo this soon after the person's own message is no reply by hand. */
export const AUTOMATIC_ANSWER_WINDOW_MS = 10_000;
/**
 * Nor is one this much before it: the person's message carries the time the
 * webhook route queued it, which comes after Meta's time on the echo of a
 * fast automatic answer. Not more: a person who answers a reply by hand this
 * fast would hide it.
 */
export const AUTOMATIC_ANSWER_LEAD_MS = 5_000;
/** The route queues an unknown echo this late (process-echo). */
export const ECHO_DELAY_MS = 90_000;

/** The job id of an echo's job: one per message, however often Meta sends it. */
export function echoJobId(instagramAccountId: string, mid: string): string {
  return `echo_${instagramAccountId}_${Buffer.from(mid).toString("base64url")}`;
}

/** This app's ids as Meta may name them on an echo (`message.app_id`). */
export function ownAppIds(env: Record<string, string | undefined> = process.env): string[] {
  return [env.META_APP_ID, env.INSTAGRAM_APP_ID]
    .map((id) => id?.trim() ?? "")
    .filter(Boolean);
}

export type OwnerReplyOutcome =
  /** The app sent it, or may have: a registered id, or an unknown outcome near it. */
  | "own-send"
  /** Not a Meta account of a workspace, or the workspace switched it off. */
  | "off"
  /** Nobody the app knows: no contact, nothing recorded. */
  | "no-contact"
  /** Close to the person's own message (5 s before to 10 s after): an automatic answer. */
  | "automatic"
  /** Logged only: the workspace has not switched pausing on. */
  | "observed"
  | "paused";

/**
 * Whether an echo came this close to the person's own last tap or DM (from
 * 5 seconds before to 10 seconds after, as the app recorded it) that it is
 * an automatic answer (Instagram's instant reply, a FAQ, another tool), not
 * a person typing.
 */
export function isAutomaticAnswer(
  lastInteractionAt: Date | null | undefined,
  echoAt: number
): boolean {
  if (!lastInteractionAt) return false;
  const after = echoAt - lastInteractionAt.getTime();
  return -AUTOMATIC_ANSWER_LEAD_MS <= after && after < AUTOMATIC_ANSWER_WINDOW_MS;
}

/**
 * Apply the workspace's rule for a reply by hand to one person: pause them
 * (mode "pause") or log what would happen ("observe"); nothing in mode "off".
 * The contact is read, never created. Returns what happened and the person's
 * state afterwards.
 */
export async function recordOwnerReply({
  account,
  igsid,
  at,
  source,
  now = Date.now(),
}: {
  /** The account row with its workspace's stored controls. */
  account: {
    id: string;
    workspaceId: string;
    workspace: { conversationControls: unknown } | null;
  };
  igsid: string;
  /** When the owner's message went out. */
  at: number;
  /** Which way it was seen: an echo in the worker, or the Inbox's own send. */
  source: "echo" | "inbox";
  now?: number;
}): Promise<{ outcome: OwnerReplyOutcome; automation: AutomationView | null }> {
  const controls = workspaceControls(account.workspace?.conversationControls);
  const { mode, pauseHours } = controls.ownerReply;
  if (mode === "off") return { outcome: "off", automation: null };

  const contact = await findContact({
    workspaceId: account.workspaceId,
    instagramAccountId: account.id,
    igsid,
  });
  if (!contact) return { outcome: "no-contact", automation: null };

  const eventSource = source === "inbox" ? "web" : "worker";
  if (source === "echo" && isAutomaticAnswer(contact.lastInteractionAt, at)) {
    await logConversationEvent({
      workspaceId: account.workspaceId,
      kind: "owner-reply-automatic",
      message:
        "A message to this person came within 10 seconds of their own: taken for an automatic answer, not a reply by hand, nothing paused",
      userId: igsid,
      contactId: contact.id,
      source: eventSource,
    });
    return { outcome: "automatic", automation: automationView(contact, now) };
  }

  const until = pauseEnd(at, pauseHours);
  if (mode === "observe") {
    await logConversationEvent({
      workspaceId: account.workspaceId,
      kind: "owner-reply-observed",
      message: `You replied by hand: automated messages to this person would pause until ${eventTime(until)} (only logged, pausing is not switched on)`,
      userId: igsid,
      contactId: contact.id,
      source: eventSource,
      details: { until: until.toISOString(), via: source },
    });
    return { outcome: "observed", automation: automationView(contact, now) };
  }

  const pause = await pauseContact({ contactId: contact.id, until, reason: "OWNER_REPLIED", now });
  const ends = pause?.until ?? until;
  await logConversationEvent({
    workspaceId: account.workspaceId,
    kind: "owner-reply-pause",
    message: `You replied by hand: automated messages to this person paused until ${eventTime(ends)}`,
    userId: igsid,
    contactId: contact.id,
    source: eventSource,
    details: { until: ends.toISOString(), via: source, reason: pause?.reason ?? "OWNER_REPLIED" },
  });
  const state = await prisma.contact.findUnique({
    where: { id: contact.id },
    select: {
      automationPausedUntil: true,
      automationPauseReason: true,
      automationStoppedAt: true,
    },
  });
  return { outcome: "paused", automation: automationView(state, now) };
}

/**
 * The worker's process-echo job: steps 2 to 5 above. Throws on a Redis or
 * database error, so BullMQ tries again later: nobody is paused on a guess.
 */
export async function handleEcho(
  data: ProcessEchoJob,
  { now = Date.now() }: { now?: number } = {}
): Promise<OwnerReplyOutcome> {
  const { instagramAccountId, recipientId, mid, echoAt } = data;
  if (await isOwnSend(mid)) return "own-send";
  if (await unsureSendNear(instagramAccountId, recipientId, echoAt)) return "own-send";

  const account = await prisma.instagramAccount.findUnique({
    where: { instagramId: instagramAccountId },
    select: {
      id: true,
      workspaceId: true,
      provider: true,
      workspace: { select: { conversationControls: true } },
    },
  });
  if (!account || account.provider !== "META") return "off";

  const { outcome } = await recordOwnerReply({
    account,
    igsid: recipientId,
    at: echoAt,
    source: "echo",
    now,
  });
  return outcome;
}
