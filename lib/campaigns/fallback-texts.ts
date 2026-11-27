/**
 * B9: the built-in texts of a campaign's DMs, the only ones the app has.
 *
 * A campaign brings its own texts: saving a follow-gated campaign without
 * its follow request, or a link DM that is only the link, is refused
 * (lib/campaigns/schema.ts). These go out only for a campaign stored before
 * that rule, so a follower never gets an empty message and never loses the
 * link; the worker then writes a WARNING each time. The editor shows them
 * as placeholders, untranslated, because the worker knows no campaign's
 * language. Neutral on purpose: no upstream project, no request for a star,
 * no notice about automation.
 *
 * Client-safe: no imports.
 */

/** The follow request's text when the campaign has none. */
export const FOLLOW_PROMPT_FALLBACK =
  "Please follow me first, then tap the button below and I'll send it over.";

/** The follow request's button when the campaign names none. */
export const FOLLOW_BUTTON_FALLBACK = "i'm following";

/** The text above the link button when the link DM is only the link. */
export const LINK_TEXT_FALLBACK = "👇";

/** What a campaign lacked when a built-in text went out (the worker's WARNING). */
export type BuiltInTextGap = "follow request" | "link text";

/** The follow request's fields of a campaign, as stored. */
export interface FollowRequestFields {
  followPromptMessage?: string | null;
  followPromptButtonLabel?: string | null;
  followPromptRetryMessage?: string | null;
  followPromptRetryButtonLabel?: string | null;
}

// A text that is there: not missing and not only spaces.
function filled(value: string | null | undefined): string | null {
  return value?.trim() ? value : null;
}

/**
 * The follow request a campaign sends: its own text and button; for the
 * second request its own second ones first, then the first ones; the
 * built-in ones only for what it lacks (`builtIn`). The text still goes
 * through renderMessageWithoutLink.
 */
export function followRequestTexts(
  campaign: FollowRequestFields,
  secondRequest = false
): { message: string; buttonLabel: string; builtIn: boolean } {
  const message =
    (secondRequest ? filled(campaign.followPromptRetryMessage) : null) ??
    filled(campaign.followPromptMessage);
  const buttonLabel =
    (secondRequest ? filled(campaign.followPromptRetryButtonLabel) : null) ??
    filled(campaign.followPromptButtonLabel);
  return {
    message: message ?? FOLLOW_PROMPT_FALLBACK,
    buttonLabel: buttonLabel ?? FOLLOW_BUTTON_FALLBACK,
    builtIn: message === null || buttonLabel === null,
  };
}
