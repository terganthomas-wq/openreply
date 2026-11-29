/**
 * B5 (Meta submission plan, part B): the conversation controls of a
 * workspace (Workspace.conversationControls). A DM that consists only of a
 * hand-off word ("Mensch", "human") pauses automated messages to that person
 * and tells the owner; one that consists only of a stop word ends them until
 * a start word or the owner lifts it (Meta's Developer Policies 5.2.b); the
 * owner's own reply by hand can pause them too (lib/conversation/owner-reply.ts).
 *
 * The shape, its limits, the built-in values that apply while nothing is
 * saved, the proposals the settings form opens with, and the matching rule.
 * Pure and client-safe: the settings card validates with it before saving,
 * the route and the worker read the same rules.
 *
 * While nothing is saved: the built-in words (German and English together,
 * so an English demo and German followers both work), no confirmation at
 * all (Developer Policies 5.6.2.d: only texts the owner saved go out), the
 * tags in the installation's language (DEFAULT_LOCALE; the worker knows no
 * workspace language), a 72-hour hand-off pause, and a reply by hand only
 * logged (observe) with a 6-hour pause once switched on (plan question Q3: 24
 * hours would end most 22-hour offers of the people the owner talks to).
 */

import { z } from "zod";
import { normalizeShortReply, shortReplyOf } from "./normalize";

/**
 * The worker's name for this feature in its heartbeat (lib/ops/worker-health.ts).
 * No gate: an older worker ignores the new jobs and columns, so the words
 * have no effect until it is updated. The settings card says so meanwhile.
 */
export const CONVERSATION_CONTROLS_FEATURE = "conversation-controls";

/** The control words, in the order they win should a message match two lists. */
export const CONTROL_KINDS = ["stop", "handoff", "start"] as const;
export type ControlKind = (typeof CONTROL_KINDS)[number];

export const OWNER_REPLY_MODES = ["pause", "observe", "off"] as const;
export type OwnerReplyMode = (typeof OWNER_REPLY_MODES)[number];

/** Words per list. */
export const PHRASES_MIN = 1;
export const PHRASES_MAX = 20;
/** Characters per word (after trimming). */
export const PHRASE_MAX_LENGTH = 40;
/** UTF-16 units of a confirmation, as Meta counts a message's text. */
export const CONFIRMATION_MAX = 1000;
export const TAG_MAX = 100;
export const HANDOFF_PAUSE_HOURS_MAX = 720;
export const OWNER_REPLY_PAUSE_HOURS_MAX = 168;

export const BUILT_IN_HANDOFF_PAUSE_HOURS = 72;
export const BUILT_IN_OWNER_REPLY_PAUSE_HOURS = 6;

export interface ConversationControls {
  version: 1;
  handoff: {
    phrases: string[];
    /** Sent once to the person; empty: nothing is sent. */
    confirmation: string;
    /** Added to the contact; empty: no tag. */
    tag: string;
    /** Null: until the owner resumes it. */
    pauseHours: number | null;
  };
  stop: { phrases: string[]; confirmation: string; tag: string };
  start: { phrases: string[]; confirmation: string };
  ownerReply: { mode: OwnerReplyMode; pauseHours: number };
}

/** The language of the built-in tags and of the form's proposals. */
export type ControlsLocale = "de" | "en";

export function controlsLocaleOf(locale: string | null | undefined): ControlsLocale {
  return locale === "de" ? "de" : "en";
}

/**
 * The built-in words, German and English together. Only a whole message
 * counts (matchControlWord): "Bitte keine Werbung" stops, "Bitte keine
 * Werbung mehr für Fenster" does not.
 */
export const BUILT_IN_PHRASES: Readonly<Record<ControlKind, readonly string[]>> = {
  handoff: [
    "mensch",
    "mensch bitte",
    "bitte mensch",
    "mit einem menschen sprechen",
    "echter mensch",
    "human",
    "human please",
    "talk to a human",
    "real person",
  ],
  stop: [
    "stopp",
    "stop",
    "stopp bitte",
    "bitte stopp",
    "abmelden",
    "abbestellen",
    "unsubscribe",
    "stop please",
    "please stop",
    "stop messaging me",
    "no more messages",
    "opt out",
    "bitte keine werbung",
    "keine nachrichten mehr",
    "bitte nicht mehr schreiben",
  ],
  start: ["start", "starten"],
};

export const BUILT_IN_TAGS: Readonly<Record<ControlsLocale, { handoff: string; stop: string }>> = {
  de: { handoff: "Mensch gewünscht", stop: "Abgemeldet" },
  en: { handoff: "Human requested", stop: "Opted out" },
};

/**
 * What the settings form proposes as confirmations while nothing is saved,
 * in the reader's language (English for every language but German). They go
 * out only once the owner saved them. None names an automation.
 */
export const PREFILL_CONFIRMATIONS: Readonly<Record<ControlsLocale, Record<ControlKind, string>>> = {
  de: {
    handoff: "Alles klar, ich melde mich so bald wie möglich persönlich bei dir 🙂",
    stop: "Alles klar, ich schicke dir ab jetzt keine Links und Angebote mehr. Wenn du sie doch wieder möchtest, schreib mir einfach START.",
    start: "Super, dann bekommst du wieder Links und Angebote von mir 🙂",
  },
  en: {
    handoff: "Got it! Someone from our team will reply here soon.",
    stop: "Done. You won't get these messages from us anymore. Reply START if you want them again.",
    start: "Welcome back! You'll get our messages again.",
  },
};

/** What applies while the workspace has saved nothing. */
export function builtInControls(locale: ControlsLocale): ConversationControls {
  return {
    version: 1,
    handoff: {
      phrases: [...BUILT_IN_PHRASES.handoff],
      confirmation: "",
      tag: BUILT_IN_TAGS[locale].handoff,
      pauseHours: BUILT_IN_HANDOFF_PAUSE_HOURS,
    },
    stop: {
      phrases: [...BUILT_IN_PHRASES.stop],
      confirmation: "",
      tag: BUILT_IN_TAGS[locale].stop,
    },
    start: { phrases: [...BUILT_IN_PHRASES.start], confirmation: "" },
    ownerReply: { mode: "observe", pauseHours: BUILT_IN_OWNER_REPLY_PAUSE_HOURS },
  };
}

/**
 * What the settings form opens with while nothing is saved: the built-in
 * words and pauses, observe for a reply by hand, and the proposed texts and
 * tags in the reader's language. Saving adopts them.
 */
export function controlsPrefill(locale: ControlsLocale): ConversationControls {
  const base = builtInControls(locale);
  const texts = PREFILL_CONFIRMATIONS[locale];
  return {
    ...base,
    handoff: { ...base.handoff, confirmation: texts.handoff },
    stop: { ...base.stop, confirmation: texts.stop },
    start: { ...base.start, confirmation: texts.start },
  };
}

/** Why a set of controls cannot be saved; the settings card says it in the reader's language. */
export type ControlsIssue =
  | { code: "invalid" }
  | { code: "phrases_count"; kind: ControlKind }
  | { code: "phrase_length"; kind: ControlKind; phrase: string }
  | { code: "phrase_empty"; kind: ControlKind; phrase: string }
  | { code: "phrase_twice"; phrase: string }
  | { code: "confirmation_length"; kind: ControlKind }
  | { code: "tag_length"; kind: "handoff" | "stop" }
  | { code: "handoff_pause_hours" }
  | { code: "owner_reply_pause_hours" };

const SHAPE = z
  .object({
    version: z.literal(1),
    handoff: z
      .object({
        phrases: z.array(z.string()),
        confirmation: z.string(),
        tag: z.string(),
        pauseHours: z.number().nullable(),
      })
      .strict(),
    stop: z
      .object({ phrases: z.array(z.string()), confirmation: z.string(), tag: z.string() })
      .strict(),
    start: z.object({ phrases: z.array(z.string()), confirmation: z.string() }).strict(),
    ownerReply: z
      .object({ mode: z.enum(OWNER_REPLY_MODES), pauseHours: z.number() })
      .strict(),
  })
  .strict();

function cleanPhrases(phrases: string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of phrases) {
    const phrase = raw.trim();
    if (phrase === "") continue;
    const key = normalizeShortReply(phrase);
    // The same word twice in one list counts once; an entry of only emoji or
    // punctuation is kept so that validation can name it.
    if (key !== "" && seen.has(key)) continue;
    if (key !== "") seen.add(key);
    kept.push(phrase);
  }
  return kept;
}

function wholeHours(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= max;
}

/**
 * The controls as they are saved: trimmed, each word once per list, or why
 * they cannot be saved. Lists need 1 to 20 words of at most 40 characters
 * each, none empty once normalized, and no word in two lists; confirmations
 * at most 1,000 UTF-16 units, tags at most 100 characters, the hand-off pause
 * 1 to 720 hours or until resumed, the pause after a reply by hand 1 to 168.
 */
export function validateControls(
  input: unknown
): { ok: true; value: ConversationControls } | { ok: false; issue: ControlsIssue } {
  const parsed = SHAPE.safeParse(input);
  if (!parsed.success) return { ok: false, issue: { code: "invalid" } };
  const raw = parsed.data;
  const value: ConversationControls = {
    version: 1,
    handoff: {
      phrases: cleanPhrases(raw.handoff.phrases),
      confirmation: raw.handoff.confirmation.trim(),
      tag: raw.handoff.tag.trim(),
      pauseHours: raw.handoff.pauseHours,
    },
    stop: {
      phrases: cleanPhrases(raw.stop.phrases),
      confirmation: raw.stop.confirmation.trim(),
      tag: raw.stop.tag.trim(),
    },
    start: {
      phrases: cleanPhrases(raw.start.phrases),
      confirmation: raw.start.confirmation.trim(),
    },
    ownerReply: { mode: raw.ownerReply.mode, pauseHours: raw.ownerReply.pauseHours },
  };

  const owner = new Map<string, ControlKind>();
  for (const kind of CONTROL_KINDS) {
    const phrases = value[kind].phrases;
    if (phrases.length < PHRASES_MIN || phrases.length > PHRASES_MAX) {
      return { ok: false, issue: { code: "phrases_count", kind } };
    }
    for (const phrase of phrases) {
      if (phrase.length > PHRASE_MAX_LENGTH) {
        return { ok: false, issue: { code: "phrase_length", kind, phrase } };
      }
      const key = normalizeShortReply(phrase);
      if (key === "") return { ok: false, issue: { code: "phrase_empty", kind, phrase } };
      if (owner.has(key)) return { ok: false, issue: { code: "phrase_twice", phrase } };
      owner.set(key, kind);
    }
    if (value[kind].confirmation.length > CONFIRMATION_MAX) {
      return { ok: false, issue: { code: "confirmation_length", kind } };
    }
  }
  for (const kind of ["handoff", "stop"] as const) {
    if (value[kind].tag.length > TAG_MAX) {
      return { ok: false, issue: { code: "tag_length", kind } };
    }
  }
  const pause = value.handoff.pauseHours;
  if (pause !== null && !wholeHours(pause, HANDOFF_PAUSE_HOURS_MAX)) {
    return { ok: false, issue: { code: "handoff_pause_hours" } };
  }
  if (!wholeHours(value.ownerReply.pauseHours, OWNER_REPLY_PAUSE_HOURS_MAX)) {
    return { ok: false, issue: { code: "owner_reply_pause_hours" } };
  }
  return { ok: true, value };
}

/** The saved controls, or null while nothing valid is saved. */
export function savedControls(saved: unknown): ConversationControls | null {
  if (saved === null || saved === undefined) return null;
  const result = validateControls(saved);
  return result.ok ? result.value : null;
}

/** The controls in effect: the saved ones, or the built-in values. */
export function resolveControls(saved: unknown, locale: ControlsLocale): ConversationControls {
  return savedControls(saved) ?? builtInControls(locale);
}

/**
 * Which control word a DM is: stop, hand-off or start, in that order, or
 * null. Only the whole message counts, normalized (lib/conversation/normalize.ts):
 * nothing over 60 characters, nothing empty, never part of a sentence.
 */
export function matchControlWord(
  text: string | null | undefined,
  controls: ConversationControls
): ControlKind | null {
  const message = shortReplyOf(text);
  if (message === null) return null;
  for (const kind of CONTROL_KINDS) {
    if (controls[kind].phrases.some((phrase) => normalizeShortReply(phrase) === message)) {
      return kind;
    }
  }
  return null;
}

/**
 * A word that is also a whole keyword of a campaign with the DM trigger on,
 * which the route refuses (the campaign would never get that DM): the first
 * such word and the campaign, or null. The route asks the same of the
 * campaigns' reply words (B7), passed as their keywords.
 */
export function controlsCollision(
  controls: ConversationControls,
  campaigns: readonly { name: string; keywords: readonly string[] }[]
): { phrase: string; campaign: string } | null {
  for (const kind of CONTROL_KINDS) {
    for (const phrase of controls[kind].phrases) {
      const key = normalizeShortReply(phrase);
      for (const campaign of campaigns) {
        if (campaign.keywords.some((keyword) => normalizeShortReply(keyword) === key)) {
          return { phrase, campaign: campaign.name };
        }
      }
    }
  }
  return null;
}
