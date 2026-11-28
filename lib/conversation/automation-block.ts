/**
 * B5 (Meta submission plan, part B): whether automated messages may go to a
 * person right now, from the state on their contact
 * (lib/conversation/automation-state.ts writes it).
 *
 * - stopped: the person sent a stop word, or the owner marked them opted
 *   out. Nothing automated goes out, whatever they do, until a start word or
 *   the owner lifts it.
 * - paused: until a time, with why. HUMAN_REQUESTED (the person asked for a
 *   person) and OWNER_PAUSED (the owner's "Pausieren") hold back every
 *   automated message. OWNER_REPLIED (the owner answered by hand) holds back
 *   only what the app starts by itself: the offer and its reminder, a
 *   follow-up, a read fallback. A direct answer to the person's own comment,
 *   tap or DM still goes out (plan S7 amendment A).
 *
 * A pause delays, a stop ends (sendDecision): what the pause holds back runs
 * again when the pause ends, as long as Instagram's 24-hour window is still
 * open then; otherwise it ends as it would with a closed window, and an offer
 * that never started stays available for the next time.
 *
 * Pure and client-safe: the Contacts page, the Inbox and the Kommentare page
 * show the same state.
 */

import { withinWindow } from "@/lib/offers/schedule";

export const PAUSE_REASONS = ["HUMAN_REQUESTED", "OWNER_REPLIED", "OWNER_PAUSED"] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

/** "Until the owner resumes it": 9999-12-31T00:00:00Z. */
export const PAUSED_UNTIL_RESUMED_MS = Date.UTC(9999, 11, 31);

/** The longest pause the owner sets by hours (otherwise: until resumed). */
export const HANDOFF_PAUSE_HOURS_LIMIT = 720;

/** How often one job may be held back for a person's pause (its copies are `<id>_held_<n>`). */
export const MAX_CONTACT_HOLDS = 3;

/** What a send that a person's state keeps back shows on its DM log row. */
export const BLOCKED_PAUSED_MESSAGE = "Not sent: automated messages to this person are paused";
export const BLOCKED_STOPPED_MESSAGE = "Not sent: the person opted out of automated messages";

/** The state columns of a contact, as stored (Date) or sent to the page (ISO string). */
export interface AutomationStateFields {
  automationPausedUntil?: Date | string | null;
  automationPauseReason?: string | null;
  automationStoppedAt?: Date | string | null;
}

export type AutomationBlock =
  | { kind: "stopped"; since: Date }
  | { kind: "paused"; until: Date; reason: PauseReason };

function toDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function isPauseReason(value: unknown): value is PauseReason {
  return typeof value === "string" && (PAUSE_REASONS as readonly string[]).includes(value);
}

/** A stopped person wins over a paused one; a pause that ended is none. */
export function automationBlock(
  contact: AutomationStateFields | null | undefined,
  now: number = Date.now()
): AutomationBlock | null {
  if (!contact) return null;
  const stoppedAt = toDate(contact.automationStoppedAt);
  if (stoppedAt) return { kind: "stopped", since: stoppedAt };
  const until = toDate(contact.automationPausedUntil);
  if (!until || until.getTime() <= now) return null;
  const reason = isPauseReason(contact.automationPauseReason)
    ? contact.automationPauseReason
    : "OWNER_PAUSED";
  return { kind: "paused", until, reason };
}

/** The reason a kept-back send shows on its row. */
export function blockedMessage(block: AutomationBlock): string {
  return block.kind === "stopped" ? BLOCKED_STOPPED_MESSAGE : BLOCKED_PAUSED_MESSAGE;
}

/** Whether the pause runs until the owner resumes it. */
export function pausedUntilResumed(until: Date | number | string): boolean {
  const ms = typeof until === "number" ? until : new Date(until).getTime();
  return ms >= PAUSED_UNTIL_RESUMED_MS;
}

/**
 * Whether the block keeps even a direct answer back (a DM to a keyword
 * comment, the link after a tap, a manual send from the Kommentare page): a
 * stop, or a pause the person asked for or the owner set. A pause after the
 * owner's own reply does not.
 */
export function blocksDirectAnswers(block: AutomationBlock | null): boolean {
  return block !== null && (block.kind === "stopped" || block.reason !== "OWNER_REPLIED");
}

/**
 * - direct: an answer to the person's own action: a keyword comment, a tap
 *   (the opening DM, the follow check, its re-check, a lost tap the A2
 *   search found), a DM keyword, the offer's confirmations and card after
 *   its button, a sign-up confirmation.
 * - app: what the app starts by itself: an offer's start and messages, its
 *   reminder, a follow-up, a read fallback.
 */
export type SendKind = "direct" | "app";

export type SendDecision =
  /** No block, or one that lets this kind of message through. */
  | { action: "send" }
  /** Held back now, sent once the pause ends: a copy of the job runs then. */
  | { action: "hold"; until: number; block: AutomationBlock }
  /** Not sent: a stop, or a pause on a direct answer that cannot wait. */
  | { action: "stop"; block: AutomationBlock }
  /** Not sent: the app's own message, whose window closes before the pause ends. */
  | { action: "window-closed"; block: AutomationBlock };

/**
 * What a send does about the person's state (plan S7 amendment A). A stop
 * ends it. A pause after the owner's reply lets a direct answer through.
 * Any other pause holds the message back while Instagram's window, counted
 * from `windowFrom` (the person's last tap or DM, for a tap its own time),
 * is still open when the pause ends (`runAt`: the pause's end plus the
 * job's jitter) and the job was held fewer than MAX_CONTACT_HOLDS times.
 * Otherwise a direct answer stops and the app's own message ends as for a
 * closed window.
 */
export function sendDecision({
  block,
  kind,
  windowFrom,
  held = 0,
  jitterMs = 0,
}: {
  block: AutomationBlock | null;
  kind: SendKind;
  windowFrom: Date | number | null | undefined;
  /** How often this job was held back for the pause already. */
  held?: number;
  /** When after the pause's end its copy runs. */
  jitterMs?: number;
}): SendDecision {
  if (!block) return { action: "send" };
  if (block.kind === "stopped") return { action: "stop", block };
  if (kind === "direct" && block.reason === "OWNER_REPLIED") return { action: "send" };
  const until = block.until.getTime();
  if (
    !pausedUntilResumed(until) &&
    held < MAX_CONTACT_HOLDS &&
    withinWindow(windowFrom, until + jitterMs)
  ) {
    return { action: "hold", until, block };
  }
  return kind === "direct" ? { action: "stop", block } : { action: "window-closed", block };
}

/** The state as the dashboard shows it (GET /api/contacts, the Inbox, the Kommentare page). */
export interface AutomationView {
  state: "paused" | "stopped";
  /** ISO end of a pause; null for a stop. */
  until: string | null;
  /** Why a pause; null for a stop. */
  reason: PauseReason | null;
  /** ISO start of a stop; null for a pause. */
  since: string | null;
}

export function automationView(
  contact: AutomationStateFields | null | undefined,
  now: number = Date.now()
): AutomationView | null {
  const block = automationBlock(contact, now);
  if (!block) return null;
  return block.kind === "stopped"
    ? { state: "stopped", until: null, reason: null, since: block.since.toISOString() }
    : { state: "paused", until: block.until.toISOString(), reason: block.reason, since: null };
}
