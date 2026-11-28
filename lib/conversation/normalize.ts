/**
 * B5 (Meta submission plan, part B): the one normalizer for short replies,
 * the control words (lib/conversation/controls.ts) and, from B7 on, the
 * reply words. A message matches a word only when the whole normalized
 * message equals the normalized word, so an ordinary sentence never does:
 * "Mensch!" is "mensch", "Mensch, ist das gut!" is "mensch ist das gut".
 *
 * Pure and client-safe: the settings card shows what counts with it.
 */

/** UTF-16 units of the raw text; a longer message never counts as a short reply. */
export const SHORT_REPLY_MAX = 60;

// Emoji, their skin tones, flags, and the joiners and selectors around them
// (zero width joiner, variation selector 16, the keycap mark).
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200D\uFE0F\u20E3]/gu;
// Punctuation and symbols: „“ « » ! ? . , … - and the like.
const PUNCTUATION = /[\p{P}\p{S}]/gu;

/**
 * Lower case, full-width letters folded (NFKC), emoji, punctuation and
 * symbols gone, white space collapsed. "ＳＴＯＰ!!! 🙏" is "stop".
 */
export function normalizeShortReply(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(EMOJI, " ")
    .replace(PUNCTUATION, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * The message as a short reply, or null: nothing over SHORT_REPLY_MAX, and
 * nothing that is empty once normalized (only emoji or punctuation).
 */
export function shortReplyOf(text: string | null | undefined): string | null {
  if (typeof text !== "string" || text.length > SHORT_REPLY_MAX) return null;
  const normalized = normalizeShortReply(text);
  return normalized === "" ? null : normalized;
}
