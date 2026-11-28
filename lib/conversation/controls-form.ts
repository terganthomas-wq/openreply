/**
 * B5 (Meta submission plan, part B): the settings card's form for the
 * conversation controls (components/conversation-controls-settings.tsx), as
 * plain values: the words one per line, the pauses as typed. Pure and
 * client-safe, so the rules are tested without a browser.
 *
 * The form opens with what is in effect: the saved controls, or, while
 * nothing is saved, the built-in words and pauses with the proposed texts and
 * tags in the reader's language and "only log" for a reply by hand (plan S7
 * amendment E: pausing needs an explicit choice). Saving the form stores what
 * it shows.
 */

import type { ConversationControls, OwnerReplyMode } from "./controls";

export interface ControlsForm {
  handoffPhrases: string;
  handoffConfirmation: string;
  handoffTag: string;
  /** Typed hours; ignored while `handoffUntilResumed`. */
  handoffPauseHours: string;
  handoffUntilResumed: boolean;
  stopPhrases: string;
  stopConfirmation: string;
  stopTag: string;
  startPhrases: string;
  startConfirmation: string;
  ownerReplyMode: OwnerReplyMode;
  ownerReplyPauseHours: string;
}

export function toForm(controls: ConversationControls): ControlsForm {
  return {
    handoffPhrases: controls.handoff.phrases.join("\n"),
    handoffConfirmation: controls.handoff.confirmation,
    handoffTag: controls.handoff.tag,
    handoffPauseHours: String(controls.handoff.pauseHours ?? 72),
    handoffUntilResumed: controls.handoff.pauseHours === null,
    stopPhrases: controls.stop.phrases.join("\n"),
    stopConfirmation: controls.stop.confirmation,
    stopTag: controls.stop.tag,
    startPhrases: controls.start.phrases.join("\n"),
    startConfirmation: controls.start.confirmation,
    ownerReplyMode: controls.ownerReply.mode,
    ownerReplyPauseHours: String(controls.ownerReply.pauseHours),
  };
}

function lines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

// A whole number as typed; anything else is -1, which the route refuses
// (NaN would travel as null in JSON, which means "until resumed").
function hours(value: string): number {
  const trimmed = value.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : -1;
}

/** What the form saves (PUT /api/workspace/conversation-controls validates it). */
export function fromForm(form: ControlsForm): ConversationControls {
  return {
    version: 1,
    handoff: {
      phrases: lines(form.handoffPhrases),
      confirmation: form.handoffConfirmation.trim(),
      tag: form.handoffTag.trim(),
      pauseHours: form.handoffUntilResumed ? null : hours(form.handoffPauseHours),
    },
    stop: {
      phrases: lines(form.stopPhrases),
      confirmation: form.stopConfirmation.trim(),
      tag: form.stopTag.trim(),
    },
    start: {
      phrases: lines(form.startPhrases),
      confirmation: form.startConfirmation.trim(),
    },
    ownerReply: { mode: form.ownerReplyMode, pauseHours: hours(form.ownerReplyPauseHours) },
  };
}

/** "Use the default texts": the proposed confirmations and tags, nothing else. */
export function withDefaultTexts(form: ControlsForm, defaults: ConversationControls): ControlsForm {
  return {
    ...form,
    handoffConfirmation: defaults.handoff.confirmation,
    handoffTag: defaults.handoff.tag,
    stopConfirmation: defaults.stop.confirmation,
    stopTag: defaults.stop.tag,
    startConfirmation: defaults.start.confirmation,
  };
}
