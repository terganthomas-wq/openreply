/**
 * Campaign input validation, shared by the dashboard API and anything else
 * that creates or edits campaigns. No database import, so it stays usable
 * from client code.
 */

import { z } from "zod";
import {
  LINK_AS_TEXT_LENGTH_RULE_MESSAGE,
  linkAsTextTooLong,
  REPLY_WORD_HINT_MAX,
  replyWordIssue,
  replyWordIssueMessage,
} from "@/lib/conversation/reply-word";
import {
  OFFER_DELAY_HOURS,
  OFFER_LATE_START_HOURS,
} from "@/lib/offers/schedule";
import { renderMessageWithoutLink } from "@/lib/tracking/message";
import {
  BUTTON_LABEL_MAX,
  BUTTON_TEXT_MAX,
  utf16Max,
} from "@/lib/validation/text";

export const OFFER_RULE_MESSAGE =
  "Offers need the opening DM: Instagram only allows them after the person taps a button";

/**
 * R11: Instagram allows messages beyond the comment's private reply only for
 * 24 hours after the person taps a button or sends a DM. A lead-magnet offer
 * follows the link, so a campaign with offers needs the opening DM, whose tap
 * opens that window. Takes a parsed body or a stored row merged with a
 * partial update.
 */
export function offerRuleViolated(campaign: {
  offersEnabled?: boolean | null;
  openingDmEnabled?: boolean | null;
  openingDmMessage?: string | null;
  openingDmButtonLabel?: string | null;
}): boolean {
  if (!campaign.offersEnabled) return false;
  return !(
    campaign.openingDmEnabled &&
    Boolean(campaign.openingDmMessage?.trim()) &&
    Boolean(campaign.openingDmButtonLabel?.trim())
  );
}

// B9: the English messages double as the editor's translation keys.
export const FOLLOW_PROMPT_RULE_MESSAGE =
  "A follow request needs a text and a button label.";
export const LINK_TEXT_RULE_MESSAGE =
  "The link message needs some text besides the link.";

/**
 * B9: a follow-gated campaign brings its own follow request, text and
 * button. The field it lacks first, or null when it has both or no follow
 * gate. The worker's built-in request (lib/campaigns/fallback-texts.ts) is
 * a last resort for campaigns stored before this rule. Takes a parsed body
 * or a stored row merged with a partial update.
 */
export function missingFollowRequestField(campaign: {
  requireFollow?: boolean | null;
  followPromptMessage?: string | null;
  followPromptButtonLabel?: string | null;
}): "followPromptMessage" | "followPromptButtonLabel" | null {
  if (!campaign.requireFollow) return null;
  if (!campaign.followPromptMessage?.trim()) return "followPromptMessage";
  if (!campaign.followPromptButtonLabel?.trim()) return "followPromptButtonLabel";
  return null;
}

/**
 * B9: a link DM without words besides {link}, as the worker renders it: its
 * button message would go out with nothing but the built-in "👇" above the
 * link. An empty text is the length check's to report.
 */
export function linkTextMissing(dmMessage: string | null | undefined): boolean {
  if (!dmMessage) return false;
  return renderMessageWithoutLink({ message: dmMessage }).trim() === "";
}

// Offer ids are cuids; the caps only bound the request.
const offerIdList = z.array(z.string().min(1).max(40)).max(20);

export const OFFER_DELAY_MESSAGE = `Must be 0 (the offer starts right after the link) or ${OFFER_LATE_START_HOURS} (${OFFER_LATE_START_HOURS} hours later, without a reminder)`;

/**
 * When the offer starts after the link (Automation.offerDelayHours): 0 right
 * away, or OFFER_LATE_START_HOURS later. No other value, whatever its type.
 */
const offerDelayHours = z.literal(OFFER_DELAY_HOURS, {
  error: OFFER_DELAY_MESSAGE,
});

export const WEB_LINK_MESSAGE =
  "Must be a full web address that starts with http:// or https://";

/**
 * A link a campaign sends or shows: where its DM buttons lead (behind the
 * tracked /r/ redirect) and its post's link on the campaigns page. http: and
 * https: only: z.url() alone also takes javascript:, data:, mailto: and every
 * other scheme the URL parser knows. With zod's own http(s) pattern the "//"
 * is needed too ("https:example.com" is refused). Unlike z.httpUrl() any host
 * name passes, so a link a campaign already has (an IDN domain such as .рф, a
 * host with an underscore) still saves.
 */
export const webLink = z.url({
  protocol: z.regexes.httpProtocol,
  error: WEB_LINK_MESSAGE,
});

/** Whether a typed link passes webLink, for the editor's own check. */
export function isWebLink(value: string): boolean {
  return webLink.safeParse(value).success;
}

// B7: the reply words and the hint. The shape only bounds the request; the
// rules across fields (replyWordIssue, lib/conversation/reply-word.ts) say
// what is wrong. The hint goes out as part of the opening DM's text, which
// Instagram counts in UTF-16 units.
const replyWordList = z.array(z.string().trim().max(100)).max(20);
const replyWordHint = z.string().trim().pipe(utf16Max(REPLY_WORD_HINT_MAX));

/** How many tracked links a create body brings: the link, the second link. */
export function bodyLinkCount(body: {
  trackedDestinationUrl?: string | null;
  secondaryDestinationUrl?: string | null;
}): number {
  return (body.trackedDestinationUrl ? 1 : 0) + (body.secondaryDestinationUrl ? 1 : 0);
}

export const createAutomationSchema = z
  .object({
    name: z.string().min(1).max(100),
    goal: z.string().min(1).max(120).optional().nullable(),
    instagramAccountId: z.string().min(1).optional().nullable(),
    postId: z.string().min(1).optional().nullable(),
    postUrl: webLink.optional().nullable(),
    pendingNextReel: z.boolean().optional().default(false),
    matchAnyPost: z.boolean().optional().default(false),
    keywords: z.array(z.string().min(1).max(50)).max(10).optional().default([]),
    matchAnyWord: z.boolean().optional().default(false),
    dmTriggerEnabled: z.boolean().optional().default(false),
    dmMessage: z.string().min(1).max(1000),
    openingDmEnabled: z.boolean().optional().default(false),
    openingDmMessage: z.string().max(1000).optional().nullable(),
    openingDmButtonLabel: utf16Max(BUTTON_LABEL_MAX).optional().nullable(),
    linkButtonLabel: utf16Max(BUTTON_LABEL_MAX).optional().nullable(),
    requireFollow: z.boolean().optional().default(false),
    followPromptMessage: z.string().max(1000).optional().nullable(),
    followPromptButtonLabel: utf16Max(BUTTON_LABEL_MAX).optional().nullable(),
    followUpEnabled: z.boolean().optional().default(false),
    followUpMessage: z.string().max(1000).optional().nullable(),
    // Minutes to wait before the follow-up, at most 24h. It goes out only
    // while Instagram's messaging window is still open then (the worker
    // checks), so beyond about 23 hours it rarely does; the editor warns.
    followUpDelayMinutes: z.number().int().min(0).max(1440).optional().default(0),
    publicReplyEnabled: z.boolean().optional().default(false),
    publicReplyMessage: z.string().max(1000).optional().nullable(),
    publicReplyMessages: z
      .array(z.string().max(1000))
      .max(10)
      .optional()
      .default([]),
    // Empty string means "no tracked link"; a URL sets one.
    trackedDestinationUrl: z
      .union([webLink, z.literal("")])
      .optional()
      .nullable(),
    // Optional second tracked link, rendered as a second DM button.
    secondaryDestinationUrl: z
      .union([webLink, z.literal("")])
      .optional()
      .nullable(),
    secondaryButtonLabel: utf16Max(BUTTON_LABEL_MAX).optional().nullable(),
    isActive: z.boolean().optional().default(true),
    wholeWordMatch: z.boolean().optional().default(true),
    // New campaigns leave questions alone, like the ManyChat template
    // ("Was ist ein Prompt?" is not a request). The column defaults to false
    // so campaigns created before the option behave as they did.
    ignoreQuestionComments: z.boolean().optional().default(true),
    // The second follow request. Null or empty repeats the first one. It is
    // the text of a button message, which Instagram cuts after 640 units.
    followPromptRetryMessage: utf16Max(BUTTON_TEXT_MAX).optional().nullable(),
    followPromptRetryButtonLabel: utf16Max(BUTTON_LABEL_MAX).optional().nullable(),
    // Tag for the contact once the link is delivered. Empty means none.
    deliveryTag: z.string().trim().max(100).optional().nullable(),
    offersEnabled: z.boolean().optional().default(false),
    // Custom offer order; empty uses the workspace default order.
    offerIds: offerIdList.optional().default([]),
    // Right after the link unless the campaign asks for the late start.
    offerDelayHours: offerDelayHours.optional().default(0),
    // B7: a typed word in place of the opening DM's button, for Instagram on
    // the web, and the link DM's links in its text as well. Off unless the
    // body asks for them.
    replyWordEnabled: z.boolean().optional().default(false),
    replyWords: replyWordList.optional().default([]),
    replyWordHint: replyWordHint.optional().nullable(),
    linkAsTextEnabled: z.boolean().optional().default(false),
  })
  // A campaign must target a specific post, any post, or the next reel.
  .refine(
    (d) => d.matchAnyPost || d.pendingNextReel || Boolean(d.postId),
    { message: "Choose which post(s) trigger the campaign", path: ["postId"] }
  )
  // And it must match either specific words or any word.
  .refine((d) => d.matchAnyWord || d.keywords.length >= 1, {
    message: "Add at least one keyword, or match any word",
    path: ["keywords"],
  })
  // An opening DM needs both a message and a button label.
  .refine(
    (d) =>
      !d.openingDmEnabled ||
      (Boolean(d.openingDmMessage?.trim()) &&
        Boolean(d.openingDmButtonLabel?.trim())),
    { message: "Opening DM needs a message and a button label", path: ["openingDmMessage"] }
  )
  .refine((d) => !offerRuleViolated(d), {
    message: OFFER_RULE_MESSAGE,
    path: ["offersEnabled"],
  })
  // B9: no built-in DM text for a new campaign.
  .superRefine((d, ctx) => {
    const field = missingFollowRequestField(d);
    if (field) {
      ctx.addIssue({ code: "custom", message: FOLLOW_PROMPT_RULE_MESSAGE, path: [field] });
    }
    if (linkTextMissing(d.dmMessage)) {
      ctx.addIssue({ code: "custom", message: LINK_TEXT_RULE_MESSAGE, path: ["dmMessage"] });
    }
  })
  // B7: the reply word needs the opening DM, valid words and a hint that
  // fits; the links as text must leave every link whole.
  .superRefine((d, ctx) => {
    const issue = replyWordIssue(d);
    if (issue) {
      ctx.addIssue({ code: "custom", message: replyWordIssueMessage(issue), path: [issue.field] });
    }
    if (linkAsTextTooLong(d, bodyLinkCount(d))) {
      ctx.addIssue({
        code: "custom",
        message: LINK_AS_TEXT_LENGTH_RULE_MESSAGE,
        path: ["dmMessage"],
      });
    }
  });

/** A create body after validation, with every default filled in. */
export type CreateAutomationInput = z.infer<typeof createAutomationSchema>;

// No defaults here: the list and detail pages PATCH only { isActive }, and a
// default would overwrite the stored value on every such toggle. Cross-field
// rules need the stored row, so the route checks them after merging.
export const updateAutomationSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  goal: z.string().min(1).max(120).optional().nullable(),
  instagramAccountId: z.string().min(1).optional(),
  postId: z.string().min(1).optional().nullable(),
  postUrl: webLink.optional().nullable(),
  pendingNextReel: z.boolean().optional(),
  matchAnyPost: z.boolean().optional(),
  keywords: z.array(z.string().min(1).max(50)).max(10).optional(),
  matchAnyWord: z.boolean().optional(),
  dmTriggerEnabled: z.boolean().optional(),
  dmMessage: z.string().min(1).max(1000).optional(),
  openingDmEnabled: z.boolean().optional(),
  openingDmMessage: z.string().max(1000).optional().nullable(),
  openingDmButtonLabel: utf16Max(BUTTON_LABEL_MAX).optional().nullable(),
  linkButtonLabel: utf16Max(BUTTON_LABEL_MAX).optional().nullable(),
  requireFollow: z.boolean().optional(),
  followPromptMessage: z.string().max(1000).optional().nullable(),
  followPromptButtonLabel: utf16Max(BUTTON_LABEL_MAX).optional().nullable(),
  followUpEnabled: z.boolean().optional(),
  followUpMessage: z.string().max(1000).optional().nullable(),
  followUpDelayMinutes: z.number().int().min(0).max(1440).optional(),
  publicReplyEnabled: z.boolean().optional(),
  publicReplyMessage: z.string().max(1000).optional().nullable(),
  publicReplyMessages: z.array(z.string().max(1000)).max(10).optional(),
  isActive: z.boolean().optional(),
  wholeWordMatch: z.boolean().optional(),
  reportShareEnabled: z.boolean().optional(),
  // Empty string clears the tracked link; a URL updates/creates it; undefined
  // leaves it unchanged.
  trackedDestinationUrl: z
    .union([webLink, z.literal("")])
    .optional()
    .nullable(),
  // Same semantics for the optional second tracked link / DM button.
  secondaryDestinationUrl: z
    .union([webLink, z.literal("")])
    .optional()
    .nullable(),
  secondaryButtonLabel: utf16Max(BUTTON_LABEL_MAX).optional().nullable(),
  ignoreQuestionComments: z.boolean().optional(),
  followPromptRetryMessage: utf16Max(BUTTON_TEXT_MAX).optional().nullable(),
  followPromptRetryButtonLabel: utf16Max(BUTTON_LABEL_MAX).optional().nullable(),
  deliveryTag: z.string().trim().max(100).optional().nullable(),
  offersEnabled: z.boolean().optional(),
  offerIds: offerIdList.optional(),
  // A change applies to links delivered from then on: late starts already
  // queued keep their time.
  offerDelayHours: offerDelayHours.optional(),
  // B7. The route checks the reply word's rules on the merged campaign.
  replyWordEnabled: z.boolean().optional(),
  replyWords: replyWordList.optional(),
  replyWordHint: replyWordHint.optional().nullable(),
  linkAsTextEnabled: z.boolean().optional(),
});
