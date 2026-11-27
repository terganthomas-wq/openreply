/**
 * B9: the built-in texts of a campaign's DMs, the only ones the app has.
 *
 * They go out only where a campaign has no text of its own, so a follower
 * never gets an empty message. The editor shows them as placeholders,
 * untranslated, because the worker knows no campaign's language. Neutral
 * on purpose: no upstream project, no request for a star, no notice about
 * automation.
 *
 * Client-safe: no imports.
 */

/** The follow request's text when the campaign has none. */
export const FOLLOW_PROMPT_FALLBACK =
  "Please follow me first, then tap the button below and I'll send it over.";

/** The follow request's button when the campaign names none. */
export const FOLLOW_BUTTON_FALLBACK = "i'm following";
