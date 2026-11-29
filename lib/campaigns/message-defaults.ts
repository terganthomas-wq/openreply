/**
 * Workspace message defaults (R14, R18): the texts and switches a new
 * campaign opens with in the editor, and those a new offer starts from.
 *
 * Each workspace keeps its own in Workspace.messageDefaults, which its owners
 * and admins edit (app/api/workspace/message-defaults). A workspace without
 * them is seeded once with the built-in set for the interface language, when
 * there is one: German and English (B2, the set the app review's demo
 * workspace starts with). In the other languages the editor opens as it did
 * before, until someone saves defaults.
 *
 * Client-safe (no database import), so the editors check what they save with
 * the schema the API uses.
 *
 * These are outgoing messages, the workspace's own content, and never
 * translation keys (docs/localization.md). The built-in set is generic: every
 * customer's workspace starts from it, so it names no brand, niche or product.
 */

import { z } from "zod";
import {
  REPLY_WORD_HINT_MAX,
  REPLY_WORD_MAX_LENGTH,
  REPLY_WORDS_MAX,
} from "@/lib/conversation/reply-word";
import type { Locale } from "@/lib/i18n";
import type { ImportRow } from "@/lib/import-queue";
import {
  LAST_OFFER_MESSAGE_RULE,
  OFFER_DELAY_MAX_SECONDS,
  OFFER_MESSAGES_MAX,
  REMINDER_DELAY_MAX_HOURS,
} from "@/lib/offers/schema";
import {
  BUTTON_LABEL_MAX,
  BUTTON_TEXT_MAX,
  utf16Max,
} from "@/lib/validation/text";

/** The shape of the stored JSON. Anything else reads as "no defaults". */
export const MESSAGE_DEFAULTS_VERSION = 1;

/** Texts sent on their own (public replies, offer messages): as campaigns. */
const MESSAGE_MAX = 1000;
/** A campaign takes up to ten public replies. */
const PUBLIC_REPLIES_MAX = 10;
/** Tag names, as on offers and campaigns. */
const TAG_MAX = 100;

// A text that may stay empty. Instagram cuts it after `max` UTF-16 units, so
// it is counted the way the senders cut (lib/validation/text.ts). The opening
// DM, both follow requests and the link DM go out with buttons and are held
// to the 640 units of a button message, even where a campaign still takes
// 1000 characters: a default should never go out cut.
const text = (max: number) => z.string().trim().pipe(utf16Max(max));

// One message of a list: trimmed and not empty.
const listItem = z.string().trim().min(1).max(MESSAGE_MAX);

// Seconds before each message of a list, one entry per message.
const delays = z
  .array(z.number().int().min(0).max(OFFER_DELAY_MAX_SECONDS))
  .max(OFFER_MESSAGES_MAX);

// An offer's tag name with {name} where the offer's name goes.
const tagTemplate = z.string().trim().min(1).max(TAG_MAX);

// The funnel tags of a new offer (R2), rendered by renderTagTemplate. signedUp
// is the tag for a sign-up the landing page reported.
const tagTemplatesSchema = z.object({
  offered: tagTemplate,
  interested: tagTemplate,
  sent: tagTemplate,
  clicked: tagTemplate,
  signedUp: tagTemplate,
});

/**
 * What a new campaign opens with. Only texts and switches: keywords, post and
 * links belong to each campaign. Combinations the campaign API refuses (an
 * opening DM switched on without its text, offers without the opening DM) are
 * not refused here, so saving the texts never fails on a switch. Whoever
 * applies the defaults switches offers on only where the rule holds (R11):
 * the editor (applyCampaignFields) and the service API (campaignDefaultsFor
 * in lib/campaigns/create.ts).
 */
export const campaignDefaultsSchema = z.object({
  openingDmEnabled: z.boolean(),
  openingDmMessage: text(BUTTON_TEXT_MAX),
  openingDmButtonLabel: text(BUTTON_LABEL_MAX),
  requireFollow: z.boolean(),
  followPromptMessage: text(BUTTON_TEXT_MAX),
  followPromptButtonLabel: text(BUTTON_LABEL_MAX),
  followPromptRetryMessage: text(BUTTON_TEXT_MAX),
  followPromptRetryButtonLabel: text(BUTTON_LABEL_MAX),
  dmMessage: text(BUTTON_TEXT_MAX),
  linkButtonLabel: text(BUTTON_LABEL_MAX),
  publicReplyEnabled: z.boolean(),
  publicReplyMessages: z.array(listItem).max(PUBLIC_REPLIES_MAX),
  ignoreQuestionComments: z.boolean(),
  // Weg 2: start the lead-magnet offers after the link.
  offersEnabled: z.boolean(),
  // B7: a typed word in place of the opening DM's button, and the link DM's
  // links in its text as well. The words and the hint are kept while the
  // switch is off, like every text here. A word may be at most 30
  // characters; the campaign's own rules (lib/conversation/reply-word.ts)
  // apply where a campaign is saved.
  replyWordEnabled: z.boolean(),
  replyWords: z
    .array(z.string().trim().min(1).pipe(utf16Max(REPLY_WORD_MAX_LENGTH)))
    .max(REPLY_WORDS_MAX),
  replyWordHint: text(REPLY_WORD_HINT_MAX),
  linkAsTextEnabled: z.boolean(),
});

// The campaign fields added after defaults were first saved (B7): a saved
// set without them takes the words and the hint from the fill and reads
// both switches as off (parseMessageDefaults).
const LATER_CAMPAIGN_FIELDS = [
  "replyWordEnabled",
  "replyWords",
  "replyWordHint",
  "linkAsTextEnabled",
] as const;

// The fields of an offer's defaults, before the rules across fields, so that
// an update can take any of them on its own.
const offerDefaultsFields = z.object({
  offerMessages: z.array(listItem).max(OFFER_MESSAGES_MAX),
  offerDelaysSeconds: delays,
  // The last offer message carries this button.
  offerButtonLabel: text(BUTTON_LABEL_MAX),
  confirmationMessages: z.array(listItem).max(OFFER_MESSAGES_MAX),
  confirmationDelaysSeconds: delays,
  cardButtonLabel: text(BUTTON_LABEL_MAX),
  reminderEnabled: z.boolean(),
  reminderDelayHours: z.number().int().min(1).max(REMINDER_DELAY_MAX_HOURS),
  // Goes out with the card's button.
  reminderMessage: text(BUTTON_TEXT_MAX),
  // The chat confirmation after a sign-up the landing page reported, sent on
  // its own. Empty: the tag alone.
  signupMessage: z.string().trim().max(MESSAGE_MAX),
  tagTemplates: tagTemplatesSchema,
});

// The rules across an offer's fields, for the defaults as saved and as read.
function checkOfferDefaults(
  offer: Pick<
    z.infer<typeof offerDefaultsFields>,
    | "offerMessages"
    | "offerDelaysSeconds"
    | "confirmationMessages"
    | "confirmationDelaysSeconds"
  >,
  ctx: z.RefinementCtx
) {
  // The offer editor shows each message with the pause before it.
  if (offer.offerDelaysSeconds.length !== offer.offerMessages.length) {
    ctx.addIssue({
      code: "custom",
      path: ["offerDelaysSeconds"],
      message: "Give one delay per offer message",
    });
  }
  if (
    offer.confirmationDelaysSeconds.length !== offer.confirmationMessages.length
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["confirmationDelaysSeconds"],
      message: "Give one delay per confirmation message",
    });
  }
  const last = offer.offerMessages.length - 1;
  if (last >= 0 && offer.offerMessages[last].length > BUTTON_TEXT_MAX) {
    ctx.addIssue({
      code: "custom",
      path: ["offerMessages", last],
      message: `The last offer message carries the button: at most ${BUTTON_TEXT_MAX} characters (emoji count as 2)`,
      params: { maximum: BUTTON_TEXT_MAX, rule: LAST_OFFER_MESSAGE_RULE },
    });
  }
}

/** What a new offer starts from; its name, card and link are its own. */
export const offerDefaultsSchema =
  offerDefaultsFields.superRefine(checkOfferDefaults);

export const messageDefaultsSchema = z.object({
  version: z.literal(MESSAGE_DEFAULTS_VERSION),
  campaign: campaignDefaultsSchema,
  offer: offerDefaultsSchema,
});

/**
 * Saved defaults as they may be stored: from before the sign-up message and
 * its tag template existed, they lack both, and from before the reply word
 * (B7) its four fields. Everything else is checked as strictly as before.
 */
const savedMessageDefaultsSchema = z.object({
  version: z.literal(MESSAGE_DEFAULTS_VERSION),
  campaign: campaignDefaultsSchema.partial({
    replyWordEnabled: true,
    replyWords: true,
    replyWordHint: true,
    linkAsTextEnabled: true,
  }),
  offer: offerDefaultsFields
    .extend({
      signupMessage: offerDefaultsFields.shape.signupMessage.optional(),
      tagTemplates: tagTemplatesSchema.extend({
        signedUp: tagTemplate.optional(),
      }),
    })
    .superRefine(checkOfferDefaults),
});

export type MessageDefaults = z.infer<typeof messageDefaultsSchema>;
export type CampaignDefaults = MessageDefaults["campaign"];
export type OfferDefaults = MessageDefaults["offer"];

/**
 * PUT body: the fields to change, by section. Whatever it leaves out keeps
 * its saved value, so the campaign editor can save its texts without
 * touching the offer's, and the other way round. Unknown keys are refused
 * rather than dropped, so a misspelt field never reads as saved.
 */
export const messageDefaultsUpdateSchema = z
  .object({
    campaign: campaignDefaultsSchema.partial().strict().optional(),
    offer: offerDefaultsFields.partial().strict().optional(),
  })
  .strict();

export type MessageDefaultsUpdate = z.infer<typeof messageDefaultsUpdateSchema>;

/**
 * The defaults with an update applied field by field. Check the result with
 * messageDefaultsSchema: the rules across fields (one delay per message)
 * apply to the merged object.
 */
export function mergeMessageDefaults(
  base: MessageDefaults,
  update: MessageDefaultsUpdate
): MessageDefaults {
  return {
    version: MESSAGE_DEFAULTS_VERSION,
    campaign: { ...base.campaign, ...update.campaign },
    offer: { ...base.offer, ...update.offer },
  };
}

/**
 * Stored or received defaults, or null when they are missing or invalid.
 *
 * Defaults saved before the sign-up message and its tag template existed,
 * or before the reply word (B7), still read: what they lack comes from
 * `fill`, which the defaults route passes as the built-in set of the
 * reader's language (so a German workspace's new offers get the German
 * confirmation and "{name} eingetragen"), else the empty defaults. Read once
 * more, filled defaults are complete and need no fill.
 *
 * The two B7 switches are the exception: a set saved before B7 behaved as
 * both off, so they read as off whatever the fill, and only the words and
 * the hint, kept while a switch is off, come from it. Otherwise saving or
 * resetting one section in an English interface would store the English
 * set's switches (both on) for the whole workspace, and every new campaign
 * in any language, and through the service API, would start with them on
 * (R7 review, R7K2/R7L1).
 */
export function parseMessageDefaults(
  value: unknown,
  fill: MessageDefaults = EMPTY_MESSAGE_DEFAULTS
): MessageDefaults | null {
  const parsed = savedMessageDefaultsSchema.safeParse(value);
  if (!parsed.success) return null;
  const { campaign, offer } = parsed.data;
  return {
    ...parsed.data,
    campaign: {
      ...campaign,
      replyWordEnabled: campaign.replyWordEnabled ?? false,
      replyWords: campaign.replyWords ?? [...fill.campaign.replyWords],
      replyWordHint: campaign.replyWordHint ?? fill.campaign.replyWordHint,
      linkAsTextEnabled: campaign.linkAsTextEnabled ?? false,
    },
    offer: {
      ...offer,
      signupMessage: offer.signupMessage ?? fill.offer.signupMessage,
      tagTemplates: {
        ...offer.tagTemplates,
        signedUp:
          offer.tagTemplates.signedUp ?? fill.offer.tagTemplates.signedUp,
      },
    },
  };
}

/**
 * Whether stored defaults lack a field added since they were saved, so that
 * reading them needs the fill of parseMessageDefaults. False for anything
 * that is no saved defaults at all.
 */
export function lacksLaterDefaults(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const { campaign, offer } = value as { campaign?: unknown; offer?: unknown };
  if (typeof offer !== "object" || offer === null) return false;
  if (
    typeof campaign === "object" &&
    campaign !== null &&
    LATER_CAMPAIGN_FIELDS.some((field) => !(field in campaign))
  ) {
    return true;
  }
  const templates = (offer as { tagTemplates?: unknown }).tagTemplates;
  return (
    !("signupMessage" in offer) ||
    typeof templates !== "object" ||
    templates === null ||
    !("signedUp" in templates)
  );
}

/**
 * The base for a workspace's first saved defaults in a language without a
 * built-in set: no texts, nothing switched on. The one exception is the
 * question-mark filter, which new campaigns get anyway (the campaign API
 * defaults it to on), so saving an offer's texts first never changes how new
 * campaigns treat questions. The tag templates keep tags apart per offer.
 */
export const EMPTY_MESSAGE_DEFAULTS: MessageDefaults = {
  version: MESSAGE_DEFAULTS_VERSION,
  campaign: {
    openingDmEnabled: false,
    openingDmMessage: "",
    openingDmButtonLabel: "",
    requireFollow: false,
    followPromptMessage: "",
    followPromptButtonLabel: "",
    followPromptRetryMessage: "",
    followPromptRetryButtonLabel: "",
    dmMessage: "",
    linkButtonLabel: "",
    publicReplyEnabled: false,
    publicReplyMessages: [],
    ignoreQuestionComments: true,
    offersEnabled: false,
    replyWordEnabled: false,
    replyWords: [],
    replyWordHint: "",
    linkAsTextEnabled: false,
  },
  offer: {
    offerMessages: [],
    offerDelaysSeconds: [],
    offerButtonLabel: "",
    confirmationMessages: [],
    confirmationDelaysSeconds: [],
    cardButtonLabel: "",
    reminderEnabled: false,
    reminderDelayHours: REMINDER_DELAY_MAX_HOURS,
    reminderMessage: "",
    signupMessage: "",
    tagTemplates: {
      offered: "{name} offered",
      interested: "{name} interested",
      sent: "{name} sent",
      clicked: "{name} clicked",
      signedUp: "{name} signed up",
    },
  },
};

/**
 * The built-in sets, by interface language. German follows the user's
 * ManyChat templates (spec, "German default texts"), with the informal "du".
 * The spec's second offer text named the user's own niche; here it is
 * neutral, as is everything else. The last offer message does not say the
 * guide is free because the person follows: after the second follow request
 * the link goes out without another check (R9b), so that may not be true.
 * Workspaces seeded before keep the texts they have; the sign-up message and
 * its tag template, which came later, they read from here
 * (parseMessageDefaults).
 *
 * English (B2, Meta submission plan part B) is the set the app review's demo
 * workspace is created with (lib/review-login/demo-workspace.ts), and the
 * one an English-language workspace without saved defaults gets. It has the
 * follow request and the offers switched off: a reviewer's own test campaign
 * then shows no follow-gating and answers within seconds, without the
 * follow re-checks. The texts stay in it for whoever switches them on. It
 * has the reply word "YES" and the links as text switched on (B7):
 * Instagram's website shows no buttons, so a reviewer testing there types
 * the word and gets the link as text. German keeps both off. Every
 * text is true as it stands: the DM goes out before the public reply, so
 * "I've sent you a message" holds, and no reply says a link was sent.
 */
export const BUILT_IN_MESSAGE_DEFAULTS: Partial<
  Record<Locale, MessageDefaults>
> = {
  de: {
    version: MESSAGE_DEFAULTS_VERSION,
    campaign: {
      openingDmEnabled: true,
      openingDmMessage:
        "Hey, ich hab gesehen, dass du mein Reel kommentiert hast 😊 Möchtest du die Unterlage haben? Dann tipp einfach auf den Button.",
      openingDmButtonLabel: "Ja, schick sie mir",
      requireFollow: true,
      followPromptMessage:
        "Bitte folge mir zuerst, dann bekommst du sie :)\n\nMach das kurz und tipp dann auf „Erledigt“.",
      followPromptButtonLabel: "Erledigt 👍",
      followPromptRetryMessage:
        "Ich sehe dein Folgen noch nicht. Manchmal braucht Instagram einen Moment. Folge mir kurz und tipp dann noch einmal auf „Erledigt“.",
      followPromptRetryButtonLabel: "Erledigt 👍",
      dmMessage: "Hier geht's direkt zu deiner Unterlage 👇",
      linkButtonLabel: "Jetzt öffnen",
      publicReplyEnabled: true,
      publicReplyMessages: [
        "Ich hab dir eine Nachricht geschickt 😄",
        "Hab dir den Link per DM geschickt 🤓",
        "Check deine DMs 👍",
        "Erledigt! Schau mal in dein Postfach 😄",
        "Schau mal in dein Instagram-Postfach 🤓",
      ],
      ignoreQuestionComments: true,
      offersEnabled: true,
      // B7 off; the words and the hint wait for whoever switches it on.
      replyWordEnabled: false,
      replyWords: ["ja", "ja bitte"],
      replyWordHint: "Kein Button zu sehen? Antworte einfach mit „JA“.",
      linkAsTextEnabled: false,
    },
    offer: {
      offerMessages: [
        "Ich hab übrigens noch einen ausführlichen Guide geschrieben.",
        "Er hilft dir, noch mehr aus dem Thema herauszuholen.",
        "Soll ich ihn dir schicken? Er ist für dich kostenlos :)",
      ],
      offerDelaysSeconds: [5, 3, 2],
      offerButtonLabel: "Ja, gerne! 🙌",
      confirmationMessages: ["Alles klar!", "Hier geht's zum Guide 👇"],
      confirmationDelaysSeconds: [3, 3],
      cardButtonLabel: "Jetzt holen",
      reminderEnabled: true,
      reminderDelayHours: 23,
      reminderMessage:
        "Hey, nur kurz zur Info: Der Guide ist nicht ewig kostenlos, aber du kannst ihn dir hier noch holen 👇",
      signupMessage:
        "Danke fürs Eintragen! Ich habe dir gerade alles per E-Mail geschickt 📩",
      tagTemplates: {
        offered: "{name} angeboten",
        interested: "{name} Interesse",
        sent: "[LM] {name} gesendet",
        clicked: "{name} geklickt",
        signedUp: "{name} eingetragen",
      },
    },
  },
  en: {
    version: MESSAGE_DEFAULTS_VERSION,
    campaign: {
      openingDmEnabled: true,
      openingDmMessage:
        "Hi! Thanks for your comment 😊 Would you like me to send you the link? Just tap the button below.",
      openingDmButtonLabel: "Yes, send it",
      requireFollow: false,
      followPromptMessage:
        "Please follow me first, then you'll get it 🙂 Once you follow, tap “Done”.",
      followPromptButtonLabel: "Done 👍",
      followPromptRetryMessage:
        "I can't see your follow yet. Sometimes Instagram needs a moment. Please follow me and tap “Done” again.",
      followPromptRetryButtonLabel: "Done 👍",
      dmMessage: "Here is your link 👇",
      linkButtonLabel: "Open link",
      publicReplyEnabled: true,
      publicReplyMessages: [
        "I've sent you a message 😊",
        "Check your DMs 👍",
        "Just sent you a DM 🙌",
      ],
      ignoreQuestionComments: true,
      offersEnabled: false,
      // B7 on: a reviewer on Instagram's website sees no buttons, so the
      // opening DM names "YES", and the link DM shows its link as text too.
      replyWordEnabled: true,
      replyWords: ["yes"],
      replyWordHint: 'No button? Just reply "YES".',
      linkAsTextEnabled: true,
    },
    offer: {
      offerMessages: [
        "By the way, I've also written a detailed guide.",
        "It helps you get even more out of the topic.",
        "Would you like me to send it to you?",
      ],
      offerDelaysSeconds: [5, 3, 2],
      offerButtonLabel: "Yes, please! 🙌",
      confirmationMessages: ["Great!", "Here's the guide 👇"],
      confirmationDelaysSeconds: [3, 3],
      cardButtonLabel: "Get it now",
      reminderEnabled: true,
      reminderDelayHours: 23,
      reminderMessage:
        "Hi, just a quick reminder: you can still get the guide here 👇",
      signupMessage:
        "Thanks for signing up! I've just sent you everything by e-mail 📩",
      tagTemplates: {
        offered: "{name} offered",
        interested: "{name} interested",
        sent: "[LM] {name} sent",
        clicked: "{name} clicked",
        signedUp: "{name} signed up",
      },
    },
  },
};

/**
 * The built-in set for an interface language, as a copy the caller may
 * change, or null when the language has none.
 */
export function builtInMessageDefaults(locale: Locale): MessageDefaults | null {
  const defaults = BUILT_IN_MESSAGE_DEFAULTS[locale];
  return defaults ? structuredClone(defaults) : null;
}

/** The two parts of the defaults; each one can be reset on its own. */
export type MessageDefaultsSection = "campaign" | "offer";

export function isMessageDefaultsSection(
  value: unknown
): value is MessageDefaultsSection {
  return value === "campaign" || value === "offer";
}

// Whether two sets of defaults hold the same texts and switches. Both are
// parsed, so the order of their keys does not matter.
function sameDefaults(a: MessageDefaults, b: MessageDefaults): boolean {
  const left = messageDefaultsSchema.safeParse(a);
  const right = messageDefaultsSchema.safeParse(b);
  return (
    left.success &&
    right.success &&
    JSON.stringify(left.data) === JSON.stringify(right.data)
  );
}

/**
 * The saved defaults after one section went back to the built-in set of the
 * reader's language (`builtIn`), or to empty defaults in a language without
 * one. The other section stays as saved: the campaign editor's reset must
 * not take the offers' texts with it, nor the other way round.
 *
 * Null when nothing of what was saved is left to keep: nothing readable was
 * saved, or what is left is that built-in (or empty) set itself. The column
 * then goes back to SQL NULL, as on a full reset, and the next read seeds the
 * reader's language again.
 */
export function resetMessageDefaultsSection(
  stored: MessageDefaults | null,
  section: MessageDefaultsSection,
  builtIn: MessageDefaults | null
): MessageDefaults | null {
  if (!stored) return null;
  const base = builtIn ?? EMPTY_MESSAGE_DEFAULTS;
  const next: MessageDefaults =
    section === "campaign"
      ? { ...stored, campaign: structuredClone(base.campaign) }
      : { ...stored, offer: structuredClone(base.offer) };
  return sameDefaults(next, base) ? null : next;
}

/**
 * A tag name for an offer from one of the tag templates: {name} becomes the
 * offer's name. Trimmed and cut to the 100 characters a tag may have,
 * counted like the API counts them (code points, so no emoji is split).
 */
export function renderTagTemplate(template: string, offerName: string): string {
  // A function, so "$&" and the like in a name stay as typed.
  const name = offerName.trim();
  const rendered = template.replace(/\{name\}/g, () => name).trim();
  return Array.from(rendered).slice(0, TAG_MAX).join("").trim();
}

// The campaign fields a CSV import row can set.
type ImportRowFields = Pick<
  CampaignDefaults,
  | "dmMessage"
  | "publicReplyEnabled"
  | "publicReplyMessages"
  | "openingDmEnabled"
  | "openingDmMessage"
  | "openingDmButtonLabel"
>;

// Without defaults, a row sets these fields alone, as the import always did:
// a cell it leaves empty switches its message off.
const ROW_FIELDS_WITHOUT_DEFAULTS: ImportRowFields = {
  dmMessage: "",
  publicReplyEnabled: false,
  publicReplyMessages: [],
  openingDmEnabled: false,
  openingDmMessage: "",
  openingDmButtonLabel: "",
};

/**
 * The texts and switches of a campaign made from a CSV import row: the cells
 * the row fills override the workspace's defaults, the rest keep them.
 * Without defaults the row's own fields start empty and switched off.
 */
export function withImportRow(
  defaults: CampaignDefaults | null,
  row: Partial<ImportRow>
): Partial<CampaignDefaults> {
  const fields: Partial<CampaignDefaults> = {
    ...(defaults ?? ROW_FIELDS_WITHOUT_DEFAULTS),
  };
  const dmMessage = row.dmMessage?.trim();
  if (dmMessage) fields.dmMessage = dmMessage;
  const publicReply = row.publicReply?.trim();
  if (publicReply) {
    fields.publicReplyEnabled = true;
    fields.publicReplyMessages = [publicReply];
  }
  const openingDm = row.openingDmMessage?.trim();
  const openingLabel = row.openingDmButtonLabel?.trim();
  if (openingDm) {
    fields.openingDmEnabled = true;
    fields.openingDmMessage = openingDm;
    // An opening DM needs a button; the import's own label when neither the
    // row nor the defaults have one.
    fields.openingDmButtonLabel =
      openingLabel || fields.openingDmButtonLabel || "Send link";
  } else if (openingLabel) {
    fields.openingDmButtonLabel = openingLabel;
  }
  return fields;
}
