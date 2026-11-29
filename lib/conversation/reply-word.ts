/**
 * B7 (Meta submission plan, part B): a reply word stands in for the opening
 * DM's button. Instagram shows no buttons in the browser (Meta: "The button
 * template is currently not available in the web version"), so someone who
 * reads the opening DM there can type the word instead. It then counts
 * exactly as a tap on the button of that person's latest opening DM, when
 * its campaign has the word and has not sent the link since
 * (lib/conversation/reply-word-messages.ts). Never through the campaign's
 * keywords: every campaign whose keyword matches answers a DM.
 *
 * Here: the limits, the rules a campaign's reply word and its links as text
 * are saved with (the editor, the API and the import check the same), the
 * matching rule (B5's normalizer, lib/conversation/normalize.ts) and the
 * measures of the texts Instagram cuts. Pure and client-safe.
 */

import type { I18n } from "@/lib/i18n";
import { renderMessageWithoutLink } from "@/lib/tracking/message";
import { matchKeywords } from "@/lib/utils/keyword-matcher";
import { BUTTON_TEXT_MAX } from "@/lib/validation/text";
import { CONTROL_KINDS, resolveControls } from "./controls";
import { normalizeShortReply } from "./normalize";

/** Words per campaign. */
export const REPLY_WORDS_MAX = 5;
/** Characters per word, after trimming. */
export const REPLY_WORD_MAX_LENGTH = 30;
/** UTF-16 units of the hint, as Instagram counts a message's text. */
export const REPLY_WORD_HINT_MAX = 300;
/** UTF-16 units of the raw DM; a longer message is never a reply word. */
export const REPLY_WORD_MESSAGE_MAX = 40;
/** What {username} may become in a measured text: an Instagram handle has at most 30 characters. */
export const USERNAME_BUDGET = 30;
/**
 * What one tracked link may take in a measured text: NEXTAUTH_URL, "/r/",
 * the 10-character slug, "?r=" and the 22-character recipient token.
 */
export const LINK_URL_BUDGET = 80;
/** How old the person's opening DM may be for a reply word to count. */
export const REPLY_WORD_OPENING_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** Two words of one person for one campaign within this time make one link. */
export const REPLY_WORD_LOCK_MS = 60_000;

/** The DM log row of a link (`reveal:<person>`) names what brought it. */
export const BUTTON_TAP_ROW_TEXT = "(button tap)";
export const REPLY_WORD_ROW_TEXT = "(reply word)";

/**
 * A DM log row's text as the dashboard shows it: the two markers above in
 * the interface language, anything else (the person's own words) as it is.
 */
export function logRowText(text: string, t: I18n["t"]): string {
  if (text === BUTTON_TAP_ROW_TEXT) return t("(button tap)");
  if (text === REPLY_WORD_ROW_TEXT) return t("(reply word)");
  return text;
}

// The rules' messages. The English text doubles as the editors' translation
// key (lib/i18n), so it is written out, numbers included.
export const REPLY_WORD_OPENING_RULE_MESSAGE = "A reply word needs the opening DM";
export const REPLY_WORDS_RULE_MESSAGE =
  "Add 1 to 5 reply words, each with letters or digits, at most 30 characters and none twice";
export const REPLY_WORD_HINT_RULE_MESSAGE = "The hint must name one of the reply words";
export const REPLY_WORD_LENGTH_RULE_KEY =
  "Opening DM and hint together are too long ({max} characters)";
export const REPLY_WORD_CONTROL_RULE_MESSAGE =
  "A reply word must not be a hand-off, stop or start word";
export const LINK_AS_TEXT_LENGTH_RULE_KEY =
  "The link DM with its links as text is too long ({max} characters)";

/** The fields of a campaign the reply word's rules read: a parsed body, or a stored row merged with an update. */
export interface ReplyWordFields {
  replyWordEnabled?: boolean | null;
  replyWords?: readonly string[] | null;
  replyWordHint?: string | null;
  openingDmEnabled?: boolean | null;
  openingDmMessage?: string | null;
  openingDmButtonLabel?: string | null;
}

/** Why a campaign's reply word cannot be saved, and the field it is about. */
export type ReplyWordIssue =
  | { field: "replyWordEnabled"; code: "opening" }
  | { field: "replyWords"; code: "words" }
  | { field: "replyWordHint"; code: "hint" }
  | { field: "replyWordHint"; code: "length"; max: number };

const BUDGET_NAME = "x".repeat(USERNAME_BUDGET);
const BUDGET_URL = "x".repeat(LINK_URL_BUDGET);

function withBudgetName(text: string): string {
  return text.replace(/\{username\}/gi, BUDGET_NAME);
}

/**
 * Whether a DM could be a reply word at all: at most 40 UTF-16 units, and
 * not empty once normalized (only emoji or punctuation).
 */
export function replyWordCandidate(text: string | null | undefined): boolean {
  return (
    typeof text === "string" &&
    text.length <= REPLY_WORD_MESSAGE_MAX &&
    normalizeShortReply(text) !== ""
  );
}

/**
 * Whether the DM is one of the words: the whole message, normalized as B5
 * does ("JA!" and "ja 🙂" are "ja", "Ja bitte" only where it is a word of
 * its own, "Jacke" never). Nothing over 40 units counts.
 */
export function matchesReplyWord(
  text: string | null | undefined,
  words: readonly string[]
): boolean {
  if (typeof text !== "string" || !replyWordCandidate(text)) return false;
  const message = normalizeShortReply(text);
  return words.some((word) => normalizeShortReply(word) === message);
}

/**
 * 1 to 5 words, each at most 30 characters once trimmed, not empty once
 * normalized and, normalized, no word twice.
 */
export function replyWordsValid(words: readonly string[] | null | undefined): boolean {
  if (!words || words.length < 1 || words.length > REPLY_WORDS_MAX) return false;
  const seen = new Set<string>();
  for (const word of words) {
    const trimmed = word.trim();
    if (trimmed.length === 0 || trimmed.length > REPLY_WORD_MAX_LENGTH) return false;
    const key = normalizeShortReply(trimmed);
    if (key === "" || seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

/** Whether a text names one of the words as a whole word (lib/utils/keyword-matcher.ts). */
export function namesReplyWord(
  text: string | null | undefined,
  words: readonly string[]
): boolean {
  if (!text?.trim() || words.length === 0) return false;
  return matchKeywords(text, [...words], true).matched;
}

/** The opening DM's text with the hint below it, as the worker sends it. */
export function withReplyWordHint(opening: string, hint: string): string {
  return hint ? `${opening.trimEnd()}\n\n${hint}` : opening;
}

/**
 * How long the opening DM gets with its hint, counted as Instagram cuts the
 * text of a button message (UTF-16 units), with {username} as 30
 * characters: the worker puts the person's handle there.
 */
export function openingWithHintLength(
  opening: string,
  hint: string | null | undefined
): number {
  const hintText = hint?.trim()
    ? renderMessageWithoutLink({ message: hint, commenterName: BUDGET_NAME })
    : "";
  return withReplyWordHint(withBudgetName(opening), hintText).length;
}

/**
 * Why the campaign's reply word cannot be saved, or null (also while it is
 * off). It needs a complete opening DM, whose button it stands in for; 1 to
 * 5 valid words (replyWordsValid); the hint or the opening text naming one
 * of them; and the opening DM with its hint within the 640 units of a
 * button message.
 */
export function replyWordIssue(campaign: ReplyWordFields): ReplyWordIssue | null {
  if (!campaign.replyWordEnabled) return null;
  if (
    !campaign.openingDmEnabled ||
    !campaign.openingDmMessage?.trim() ||
    !campaign.openingDmButtonLabel?.trim()
  ) {
    return { field: "replyWordEnabled", code: "opening" };
  }
  const words = campaign.replyWords ?? [];
  if (!replyWordsValid(words)) return { field: "replyWords", code: "words" };
  const hint = campaign.replyWordHint?.trim() ?? "";
  const opening = campaign.openingDmMessage;
  if (!namesReplyWord(hint, words) && !namesReplyWord(opening, words)) {
    return { field: "replyWordHint", code: "hint" };
  }
  if (openingWithHintLength(opening, hint) > BUTTON_TEXT_MAX) {
    return { field: "replyWordHint", code: "length", max: BUTTON_TEXT_MAX };
  }
  return null;
}

/** An issue as the API says it, in English. */
export function replyWordIssueMessage(issue: ReplyWordIssue): string {
  switch (issue.code) {
    case "opening":
      return REPLY_WORD_OPENING_RULE_MESSAGE;
    case "words":
      return REPLY_WORDS_RULE_MESSAGE;
    case "hint":
      return REPLY_WORD_HINT_RULE_MESSAGE;
    case "length":
      return REPLY_WORD_LENGTH_RULE_KEY.replace("{max}", String(issue.max));
  }
}

/**
 * The longest the link DM's text gets with its links as text: the text with
 * {username} as 30 characters and every {link} as one link, plus a line for
 * each link that is not in it, each link LINK_URL_BUDGET long.
 */
export function linkAsTextLength(dmMessage: string, linkCount: number): number {
  const named = withBudgetName(dmMessage);
  if (linkCount <= 0) return named.length;
  const inline = /\{link\}/i.test(named);
  const text = named.replace(/\{link\}/gi, BUDGET_URL);
  return text.length + (linkCount - (inline ? 1 : 0)) * (1 + LINK_URL_BUDGET);
}

/**
 * Whether the link DM with its links as text could pass the 640 units of a
 * button message, where Instagram would cut a link. Only while the switch is
 * on and the campaign has a link.
 */
export function linkAsTextTooLong(
  campaign: { linkAsTextEnabled?: boolean | null; dmMessage?: string | null },
  linkCount: number
): boolean {
  return (
    Boolean(campaign.linkAsTextEnabled) &&
    linkCount > 0 &&
    linkAsTextLength(campaign.dmMessage ?? "", linkCount) > BUTTON_TEXT_MAX
  );
}

/** That rule's message, in English. */
export const LINK_AS_TEXT_LENGTH_RULE_MESSAGE = LINK_AS_TEXT_LENGTH_RULE_KEY.replace(
  "{max}",
  String(BUTTON_TEXT_MAX)
);

/**
 * The first word that is also a hand-off, stop or start word of the
 * workspace (its saved lists, else the built-in ones, which are the same in
 * every language), or null. Such a word would never reach the campaign: the
 * control word wins (B5).
 */
export function replyWordControlCollision(
  words: readonly string[],
  savedControls: unknown
): string | null {
  const controls = resolveControls(savedControls, "en");
  const phrases = new Set(
    CONTROL_KINDS.flatMap((kind) => controls[kind].phrases.map(normalizeShortReply))
  );
  return words.find((word) => phrases.has(normalizeShortReply(word))) ?? null;
}

/** That collision as the API says it, naming the word. */
export function replyWordControlMessage(word: string): string {
  return `${REPLY_WORD_CONTROL_RULE_MESSAGE}: “${word}”`;
}
