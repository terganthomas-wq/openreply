import { describe, expect, it } from "vitest";
import {
  BUILT_IN_MESSAGE_DEFAULTS,
  builtInMessageDefaults,
  EMPTY_MESSAGE_DEFAULTS,
  isMessageDefaultsSection,
  lacksLaterDefaults,
  mergeMessageDefaults,
  messageDefaultsSchema,
  messageDefaultsUpdateSchema,
  parseMessageDefaults,
  renderTagTemplate,
  resetMessageDefaultsSection,
  withImportRow,
  type MessageDefaults,
} from "../lib/campaigns/message-defaults";
import { openingWithHintLength, replyWordIssue } from "../lib/conversation/reply-word";

// 11 units of text plus five emoji of two units each: 21 UTF-16 units but
// only 16 code points, so zod's own .max(20) would let it through.
const LABEL_21_UNITS = "Ja, gerne! 🙌🙌🙌🙌🙌";
const LABEL_20_UNITS = "Ja, gerne!! 🙌🙌🙌🙌";
// A button message's text is cut after 640 units. 641 units are 640 code
// points here.
const TEXT_641_UNITS = `${"a".repeat(639)}🙌`;
const TEXT_640_UNITS = `${"a".repeat(638)}🙌`;

const german = BUILT_IN_MESSAGE_DEFAULTS.de as MessageDefaults;
const english = BUILT_IN_MESSAGE_DEFAULTS.en as MessageDefaults;

// Every button title in a set of defaults.
function labels(defaults: MessageDefaults) {
  const { campaign, offer } = defaults;
  return {
    openingDmButtonLabel: campaign.openingDmButtonLabel,
    followPromptButtonLabel: campaign.followPromptButtonLabel,
    followPromptRetryButtonLabel: campaign.followPromptRetryButtonLabel,
    linkButtonLabel: campaign.linkButtonLabel,
    offerButtonLabel: offer.offerButtonLabel,
    cardButtonLabel: offer.cardButtonLabel,
  };
}

// Every text that goes out as the text of a message with buttons.
function buttonTexts(defaults: MessageDefaults) {
  const { campaign, offer } = defaults;
  return {
    openingDmMessage: campaign.openingDmMessage,
    followPromptMessage: campaign.followPromptMessage,
    followPromptRetryMessage: campaign.followPromptRetryMessage,
    dmMessage: campaign.dmMessage,
    lastOfferMessage: offer.offerMessages[offer.offerMessages.length - 1],
    reminderMessage: offer.reminderMessage,
  };
}

// Every string value, however deep.
function textsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textsOf);
  if (value && typeof value === "object") return Object.values(value).flatMap(textsOf);
  return [];
}

function withCampaign(campaign: Partial<MessageDefaults["campaign"]>) {
  return { ...german, campaign: { ...german.campaign, ...campaign } };
}

function withOffer(offer: Partial<MessageDefaults["offer"]>) {
  return { ...german, offer: { ...german.offer, ...offer } };
}

describe("the built-in German defaults", () => {
  it("pass the schema unchanged", () => {
    const parsed = messageDefaultsSchema.safeParse(german);
    expect(parsed.success).toBe(true);
    // Nothing for the schema to trim or fill in: the seed is stored as is.
    expect(parsed.data).toEqual(german);
  });

  it("keep every button label within the 20 UTF-16 units Instagram shows", () => {
    for (const [field, label] of Object.entries(labels(german))) {
      expect(label.length, field).toBeGreaterThan(0);
      expect(label.length, field).toBeLessThanOrEqual(20);
    }
  });

  it("keep every text that carries buttons within 640 UTF-16 units", () => {
    for (const [field, text] of Object.entries(buttonTexts(german))) {
      expect(text.length, field).toBeGreaterThan(0);
      expect(text.length, field).toBeLessThanOrEqual(640);
    }
  });

  it("name no brand, niche or product", () => {
    // Every customer's workspace starts from these (R18). The texts, not the
    // field names: followPromptMessage is a field, not copy.
    const texts = textsOf(german);
    expect(texts.length).toBeGreaterThan(20);
    for (const text of texts) {
      for (const word of ["Altbau", "sustainabim", "Prompt"]) {
        expect(text.toLowerCase(), text).not.toContain(word.toLowerCase());
      }
    }
  });

  it("open a new campaign with everything but keywords, post and link", () => {
    expect(german.campaign).toEqual({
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
      // B7 off (plan S8 amendment A), with the words and the hint of the
      // owner's answer to question Q12 for whoever switches it on.
      replyWordEnabled: false,
      replyWords: ["ja", "ja bitte"],
      replyWordHint: "Kein Button zu sehen? Antworte einfach mit „JA“.",
      linkAsTextEnabled: false,
    });
  });

  it("start a new offer with the template's texts and pauses", () => {
    expect(german.offer).toEqual({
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
      // The chat confirmation after a reported sign-up, naming no product.
      signupMessage:
        "Danke fürs Eintragen! Ich habe dir gerade alles per E-Mail geschickt 📩",
      tagTemplates: {
        offered: "{name} angeboten",
        interested: "{name} Interesse",
        sent: "[LM] {name} gesendet",
        clicked: "{name} geklickt",
        signedUp: "{name} eingetragen",
      },
    });
  });
});

// B2 (Meta submission plan, part B): the set the app review's demo
// workspace starts with, and any English workspace without saved defaults.
describe("the built-in English defaults", () => {
  it("pass the schema unchanged", () => {
    const parsed = messageDefaultsSchema.safeParse(english);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual(english);
  });

  it("keep every button label within the 20 UTF-16 units and every button text within 640", () => {
    for (const [field, label] of Object.entries(labels(english))) {
      expect(label.length, field).toBeGreaterThan(0);
      expect(label.length, field).toBeLessThanOrEqual(20);
    }
    for (const [field, text] of Object.entries(buttonTexts(english))) {
      expect(text.length, field).toBeGreaterThan(0);
      expect(text.length, field).toBeLessThanOrEqual(640);
    }
  });

  it("start without the follow request and the offers, with the question filter on", () => {
    expect(english.campaign.requireFollow).toBe(false);
    expect(english.campaign.offersEnabled).toBe(false);
    expect(english.campaign.ignoreQuestionComments).toBe(true);
    // The rest of a quick reviewer test: the opening DM, the link and the
    // public replies are on.
    expect(english.campaign.openingDmEnabled).toBe(true);
    expect(english.campaign.publicReplyEnabled).toBe(true);
  });

  it("name no brand and claim no link was sent, nor that it is automated", () => {
    const texts = textsOf(english);
    expect(texts.length).toBeGreaterThan(20);
    for (const text of texts) {
      expect(text, text).not.toMatch(/openreply|sustainabim|manychat|link (sent|per DM)/i);
      expect(text, text).not.toMatch(/automat|\bbot\b/i);
    }
    // S3's own check: no built-in link text of the worker's old kind.
    expect(texts.join("\n")).not.toContain("Here's your link");
  });

  it("are English throughout, with the tags of a new offer in English", () => {
    expect(english.offer.tagTemplates).toEqual({
      offered: "{name} offered",
      interested: "{name} interested",
      sent: "[LM] {name} sent",
      clicked: "{name} clicked",
      signedUp: "{name} signed up",
    });
    expect(english.campaign.dmMessage).toBe("Here is your link 👇");
  });
});

describe("builtInMessageDefaults", () => {
  it("has a set for German and English only", () => {
    expect(builtInMessageDefaults("de")).toEqual(german);
    expect(builtInMessageDefaults("en")).toEqual(english);
    for (const locale of ["zh-TW", "pt-BR", "ru"] as const) {
      expect(builtInMessageDefaults(locale), locale).toBeNull();
    }
  });

  it("hands out a copy, so a caller cannot change the built-in set", () => {
    const copy = builtInMessageDefaults("de") as MessageDefaults;
    copy.campaign.publicReplyMessages.push("changed");
    copy.offer.tagTemplates.sent = "changed";
    expect(german.campaign.publicReplyMessages).toHaveLength(5);
    expect(german.offer.tagTemplates.sent).toBe("[LM] {name} gesendet");
  });
});

describe("EMPTY_MESSAGE_DEFAULTS", () => {
  it("passes the schema: no texts, nothing on but the question-mark filter", () => {
    expect(messageDefaultsSchema.safeParse(EMPTY_MESSAGE_DEFAULTS).success).toBe(true);
    const { campaign, offer } = EMPTY_MESSAGE_DEFAULTS;
    expect(Object.values(labels(EMPTY_MESSAGE_DEFAULTS))).toEqual(["", "", "", "", "", ""]);
    expect([campaign.openingDmEnabled, campaign.requireFollow, campaign.publicReplyEnabled, campaign.offersEnabled, offer.reminderEnabled]).toEqual([false, false, false, false, false]);
    // New campaigns get the filter from the campaign API anyway.
    expect(campaign.ignoreQuestionComments).toBe(true);
    expect(offer.reminderDelayHours).toBe(23);
    expect(offer.signupMessage).toBe("");
    expect(offer.tagTemplates).toEqual({
      offered: "{name} offered",
      interested: "{name} interested",
      sent: "{name} sent",
      clicked: "{name} clicked",
      signedUp: "{name} signed up",
    });
  });
});

describe("messageDefaultsSchema", () => {
  it.each([
    ["openingDmButtonLabel"],
    ["followPromptButtonLabel"],
    ["followPromptRetryButtonLabel"],
    ["linkButtonLabel"],
  ] as const)("counts %s in UTF-16 units, as Instagram cuts it", (field) => {
    expect(messageDefaultsSchema.safeParse(withCampaign({ [field]: LABEL_20_UNITS })).success).toBe(true);
    const parsed = messageDefaultsSchema.safeParse(withCampaign({ [field]: LABEL_21_UNITS }));
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0].path).toEqual(["campaign", field]);
  });

  it.each([["offerButtonLabel"], ["cardButtonLabel"]] as const)(
    "counts the offer's %s in UTF-16 units",
    (field) => {
      expect(messageDefaultsSchema.safeParse(withOffer({ [field]: LABEL_20_UNITS })).success).toBe(true);
      expect(messageDefaultsSchema.safeParse(withOffer({ [field]: LABEL_21_UNITS })).success).toBe(false);
    }
  );

  it.each([
    ["openingDmMessage"],
    ["followPromptMessage"],
    ["followPromptRetryMessage"],
    ["dmMessage"],
  ] as const)("holds %s to the 640 units of a button message", (field) => {
    expect(messageDefaultsSchema.safeParse(withCampaign({ [field]: TEXT_640_UNITS })).success).toBe(true);
    expect(messageDefaultsSchema.safeParse(withCampaign({ [field]: TEXT_641_UNITS })).success).toBe(false);
  });

  it("holds the reminder and the last offer message to 640 units, the others to 1000", () => {
    expect(messageDefaultsSchema.safeParse(withOffer({ reminderMessage: TEXT_641_UNITS })).success).toBe(false);
    const last = messageDefaultsSchema.safeParse(
      withOffer({ offerMessages: ["a", "b", TEXT_641_UNITS] })
    );
    expect(last.success).toBe(false);
    expect(last.error?.issues[0].path).toEqual(["offer", "offerMessages", 2]);
    // Sent without buttons: only the 1000 of a campaign's messages.
    expect(
      messageDefaultsSchema.safeParse(withOffer({ offerMessages: [TEXT_641_UNITS, "b", "c"] })).success
    ).toBe(true);
    expect(
      messageDefaultsSchema.safeParse(withOffer({ offerMessages: ["a".repeat(1001), "b", "c"] })).success
    ).toBe(false);
  });

  it("wants one pause per offer and confirmation message", () => {
    const offer = messageDefaultsSchema.safeParse(withOffer({ offerDelaysSeconds: [5, 3] }));
    expect(offer.error?.issues.map((issue) => issue.path)).toEqual([["offer", "offerDelaysSeconds"]]);
    const confirmation = messageDefaultsSchema.safeParse(
      withOffer({ confirmationMessages: ["Alles klar!"] })
    );
    expect(confirmation.error?.issues.map((issue) => issue.path)).toEqual([
      ["offer", "confirmationDelaysSeconds"],
    ]);
  });

  it("keeps lists, pauses and hours to what offers and campaigns take", () => {
    expect(messageDefaultsSchema.safeParse(withCampaign({ publicReplyMessages: Array(11).fill("Hi") })).success).toBe(false);
    expect(messageDefaultsSchema.safeParse(withCampaign({ publicReplyMessages: ["Hi", "  "] })).success).toBe(false);
    expect(messageDefaultsSchema.safeParse(withOffer({ offerDelaysSeconds: [5, 3, 61] })).success).toBe(false);
    expect(messageDefaultsSchema.safeParse(withOffer({ reminderDelayHours: 24 })).success).toBe(false);
    expect(messageDefaultsSchema.safeParse(withOffer({ reminderDelayHours: 0 })).success).toBe(false);
    expect(
      messageDefaultsSchema.safeParse(withOffer({ tagTemplates: { ...german.offer.tagTemplates, sent: " " } })).success
    ).toBe(false);
  });

  it("trims texts", () => {
    const parsed = messageDefaultsSchema.parse(
      withCampaign({ dmMessage: "  Hier  ", publicReplyMessages: [" Check deine DMs 👍 "] })
    );
    expect(parsed.campaign.dmMessage).toBe("Hier");
    expect(parsed.campaign.publicReplyMessages).toEqual(["Check deine DMs 👍"]);
  });
});

describe("parseMessageDefaults", () => {
  it("reads stored defaults and treats anything else as none", () => {
    expect(parseMessageDefaults(german)).toEqual(german);
    expect(parseMessageDefaults(null)).toBeNull();
    expect(parseMessageDefaults({})).toBeNull();
    expect(parseMessageDefaults({ ...german, version: 2 })).toBeNull();
    expect(parseMessageDefaults({ ...german, campaign: { ...german.campaign, linkButtonLabel: LABEL_21_UNITS } })).toBeNull();
  });
});

// B7 (Meta submission plan, part B, plan S8 amendment A): the reply word and
// the links as text are among the defaults: off in the German set, on in the
// English one the app review's demo workspace starts with.
describe("the reply word and the links as text in the defaults", () => {
  const B7_FIELDS = ["replyWordEnabled", "replyWords", "replyWordHint", "linkAsTextEnabled"] as const;

  // Defaults a workspace saved before B7.
  function savedBeforeB7(): unknown {
    const saved = structuredClone(german) as unknown as { campaign: Record<string, unknown> };
    for (const field of B7_FIELDS) delete saved.campaign[field];
    saved.campaign.dmMessage = "Hier ist dein Link 👇";
    return saved;
  }

  it("are on in the English set, valid for its own opening DM, and within the 640 units", () => {
    expect(english.campaign).toMatchObject({
      replyWordEnabled: true,
      replyWords: ["yes"],
      replyWordHint: 'No button? Just reply "YES".',
      linkAsTextEnabled: true,
    });
    expect(replyWordIssue(english.campaign)).toBeNull();
    expect(openingWithHintLength(english.campaign.openingDmMessage, english.campaign.replyWordHint)).toBeLessThanOrEqual(640);
  });

  it("are off in the German set, with words and a hint that hold once switched on", () => {
    expect(german.campaign).toMatchObject({ replyWordEnabled: false, linkAsTextEnabled: false });
    expect(replyWordIssue({ ...german.campaign, replyWordEnabled: true })).toBeNull();
  });

  it("are off in the empty defaults", () => {
    expect(EMPTY_MESSAGE_DEFAULTS.campaign).toMatchObject({
      replyWordEnabled: false,
      replyWords: [],
      replyWordHint: "",
      linkAsTextEnabled: false,
    });
  });

  // R7 review (R7K2/R7L1): the words and the hint come from the fill, the
  // two switches never do. A set saved before B7 behaved as both off, and
  // the English fill would otherwise be stored on with the next save of any
  // section.
  it("come from the fill for defaults saved before them, and only those; the switches read off whatever the fill", () => {
    expect(lacksLaterDefaults(savedBeforeB7())).toBe(true);

    const filledGerman = parseMessageDefaults(savedBeforeB7(), german);
    expect(filledGerman!.campaign.dmMessage).toBe("Hier ist dein Link 👇");
    expect(filledGerman!.campaign).toMatchObject({
      replyWordEnabled: false,
      replyWords: ["ja", "ja bitte"],
      linkAsTextEnabled: false,
    });
    expect(messageDefaultsSchema.safeParse(filledGerman).success).toBe(true);
    // The fill's own list is not handed out.
    filledGerman!.campaign.replyWords.push("changed");
    expect(german.campaign.replyWords).toEqual(["ja", "ja bitte"]);

    const filledEnglish = parseMessageDefaults(savedBeforeB7(), english);
    expect(filledEnglish!.campaign).toMatchObject({
      replyWordEnabled: false,
      replyWords: ["yes"],
      replyWordHint: 'No button? Just reply "YES".',
      linkAsTextEnabled: false,
    });
    expect(messageDefaultsSchema.safeParse(filledEnglish).success).toBe(true);
    // A saved set that has the switches keeps them, whatever the fill.
    const savedOn = structuredClone(german);
    savedOn.campaign.replyWordEnabled = true;
    savedOn.campaign.linkAsTextEnabled = true;
    expect(parseMessageDefaults(savedOn, EMPTY_MESSAGE_DEFAULTS)!.campaign).toMatchObject({
      replyWordEnabled: true,
      linkAsTextEnabled: true,
    });
    // Without a fill, as lib/campaigns/create.ts reads them: off.
    expect(parseMessageDefaults(savedBeforeB7())!.campaign).toMatchObject({
      replyWordEnabled: false,
      replyWords: [],
      replyWordHint: "",
      linkAsTextEnabled: false,
    });
  });

  it("are saved field by field, each word at most 30 characters", () => {
    const update = messageDefaultsUpdateSchema.safeParse({
      campaign: { replyWordEnabled: true, replyWords: [" ja "], replyWordHint: " Schreib JA. ", linkAsTextEnabled: true },
    });
    expect(update.success).toBe(true);
    expect(update.data?.campaign).toEqual({
      replyWordEnabled: true,
      replyWords: ["ja"],
      replyWordHint: "Schreib JA.",
      linkAsTextEnabled: true,
    });
    for (const replyWords of [["x".repeat(31)], [" "], ["a", "b", "c", "d", "e", "f"]]) {
      expect(messageDefaultsUpdateSchema.safeParse({ campaign: { replyWords } }).success, String(replyWords)).toBe(false);
    }
    expect(
      messageDefaultsUpdateSchema.safeParse({ campaign: { replyWordHint: "x".repeat(301) } }).success
    ).toBe(false);
  });
});

// Workspaces saved their defaults before the sign-up message and its tag
// template existed. Those defaults must keep reading, or every editor would
// fall back to the built-in set and hide what the workspace saved.
describe("defaults saved before the sign-up feedback", () => {
  function savedBefore(): unknown {
    const saved = structuredClone(german) as unknown as {
      campaign: { dmMessage: string };
      offer: { cardButtonLabel: string; signupMessage?: string; tagTemplates: { signedUp?: string } };
    };
    delete saved.offer.signupMessage;
    delete saved.offer.tagTemplates.signedUp;
    saved.campaign.dmMessage = "Hier ist dein Link 👇";
    saved.offer.cardButtonLabel = "Holen";
    return saved;
  }

  it("still read, with the sign-up fields from the fill", () => {
    const parsed = parseMessageDefaults(savedBefore(), german);

    expect(parsed).not.toBeNull();
    // What the workspace saved stays.
    expect(parsed!.campaign.dmMessage).toBe("Hier ist dein Link 👇");
    expect(parsed!.offer.cardButtonLabel).toBe("Holen");
    // What it could not have saved comes from the fill: the German set here.
    expect(parsed!.offer.signupMessage).toBe(german.offer.signupMessage);
    expect(parsed!.offer.tagTemplates).toEqual({ ...german.offer.tagTemplates });
    // Complete now: the strict schema takes the result.
    expect(messageDefaultsSchema.safeParse(parsed).success).toBe(true);
  });

  it("fill from the empty defaults when no set is given", () => {
    const parsed = parseMessageDefaults(savedBefore());

    expect(parsed!.offer.signupMessage).toBe("");
    expect(parsed!.offer.tagTemplates.signedUp).toBe("{name} signed up");
  });

  it("keep what they hold of the new fields", () => {
    const own = {
      ...german,
      offer: {
        ...german.offer,
        signupMessage: "",
        tagTemplates: { ...german.offer.tagTemplates, signedUp: "[LM] {name} Newsletter" },
      },
    };

    expect(parseMessageDefaults(own, EMPTY_MESSAGE_DEFAULTS)).toEqual(own);
  });

  it("are told apart from complete ones", () => {
    expect(lacksLaterDefaults(savedBefore())).toBe(true);
    expect(lacksLaterDefaults(german)).toBe(false);
    expect(lacksLaterDefaults(EMPTY_MESSAGE_DEFAULTS)).toBe(false);
    // Nothing saved at all needs no fill.
    expect(lacksLaterDefaults(null)).toBe(false);
    expect(lacksLaterDefaults({ version: 1 })).toBe(false);
  });

  it("are still checked as strictly as before otherwise", () => {
    const broken = savedBefore() as { offer: { offerDelaysSeconds: number[] } };
    broken.offer.offerDelaysSeconds = [1];
    expect(parseMessageDefaults(broken, german)).toBeNull();
    // An empty sign-up tag template is no template.
    const emptyTemplate = {
      ...german,
      offer: { ...german.offer, tagTemplates: { ...german.offer.tagTemplates, signedUp: " " } },
    };
    expect(parseMessageDefaults(emptyTemplate)).toBeNull();
  });

  it("hold the sign-up message to the 1000 characters of a message sent alone", () => {
    const withMessage = (signupMessage: string) => ({
      ...german,
      offer: { ...german.offer, signupMessage },
    });
    expect(messageDefaultsSchema.safeParse(withMessage("a".repeat(1000))).success).toBe(true);
    expect(messageDefaultsSchema.safeParse(withMessage("a".repeat(1001))).success).toBe(false);
    expect(messageDefaultsSchema.parse(withMessage("  Danke!  ")).offer.signupMessage).toBe("Danke!");
  });
});

describe("messageDefaultsUpdateSchema and mergeMessageDefaults", () => {
  it("changes the fields an update names and keeps the rest", () => {
    const update = messageDefaultsUpdateSchema.parse({
      campaign: { openingDmMessage: "Neu", publicReplyMessages: ["Eins"], requireFollow: false },
    });
    const merged = mergeMessageDefaults(german, update);
    expect(merged).toEqual({
      version: 1,
      campaign: { ...german.campaign, openingDmMessage: "Neu", publicReplyMessages: ["Eins"], requireFollow: false },
      offer: german.offer,
    });
    expect(messageDefaultsSchema.safeParse(merged).success).toBe(true);
  });

  it("changes an offer's fields without the campaign's", () => {
    const merged = mergeMessageDefaults(
      german,
      messageDefaultsUpdateSchema.parse({
        offer: { offerMessages: ["Eins", "Zwei"], offerDelaysSeconds: [1, 2] },
      })
    );
    expect(merged.campaign).toEqual(german.campaign);
    expect(merged.offer.offerMessages).toEqual(["Eins", "Zwei"]);
    expect(merged.offer.offerDelaysSeconds).toEqual([1, 2]);
  });

  it("refuses unknown fields instead of dropping them", () => {
    expect(messageDefaultsUpdateSchema.safeParse({ campaign: { openingDmMesage: "typo" } }).success).toBe(false);
    expect(messageDefaultsUpdateSchema.safeParse({ campaigns: {} }).success).toBe(false);
    expect(messageDefaultsUpdateSchema.safeParse({ version: 1 }).success).toBe(false);
    expect(messageDefaultsUpdateSchema.safeParse({}).success).toBe(true);
  });

  it("checks each field it is given", () => {
    const parsed = messageDefaultsUpdateSchema.safeParse({ campaign: { linkButtonLabel: LABEL_21_UNITS } });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0].path).toEqual(["campaign", "linkButtonLabel"]);
  });

  it("leaves rules across fields to the merged whole", () => {
    // Three messages over two pauses only fail once merged.
    const update = messageDefaultsUpdateSchema.parse({ offer: { offerDelaysSeconds: [1, 2] } });
    expect(messageDefaultsSchema.safeParse(mergeMessageDefaults(german, update)).success).toBe(false);
  });
});

describe("resetMessageDefaultsSection", () => {
  // Saved by an admin: their own texts for campaigns and for offers.
  const ownCampaign = { ...german.campaign, openingDmMessage: "Willst du die Checkliste?" };
  const ownOffer = {
    ...german.offer,
    offerMessages: ["Mein eigenes Angebot"],
    offerDelaysSeconds: [1],
    offerButtonLabel: "Klar!",
  };
  const saved: MessageDefaults = { ...german, campaign: ownCampaign, offer: ownOffer };

  it("puts the campaign section back to the built-in set and keeps the offer's texts", () => {
    const reset = resetMessageDefaultsSection(saved, "campaign", german);
    expect(reset).toEqual({ ...german, campaign: german.campaign, offer: ownOffer });
    expect(messageDefaultsSchema.safeParse(reset).success).toBe(true);
    // A copy: changing it leaves the built-in set alone.
    reset!.campaign.publicReplyMessages.push("Noch eine");
    expect(german.campaign.publicReplyMessages).toHaveLength(5);
  });

  it("puts the offer section back and keeps the campaign's texts", () => {
    expect(resetMessageDefaultsSection(saved, "offer", german)).toEqual({
      ...german,
      campaign: ownCampaign,
      offer: german.offer,
    });
  });

  it("empties the section in a language without a built-in set", () => {
    expect(resetMessageDefaultsSection(saved, "campaign", null)).toEqual({
      ...EMPTY_MESSAGE_DEFAULTS,
      offer: ownOffer,
    });
  });

  it("gives null when nothing saved is left to keep, so the column goes back to NULL", () => {
    // Only the campaign texts were the admin's own.
    expect(resetMessageDefaultsSection({ ...german, campaign: ownCampaign }, "campaign", german)).toBeNull();
    expect(
      resetMessageDefaultsSection({ ...EMPTY_MESSAGE_DEFAULTS, campaign: ownCampaign }, "campaign", null)
    ).toBeNull();
    // Nothing readable was saved.
    expect(resetMessageDefaultsSection(null, "offer", german)).toBeNull();
  });

  it("knows the two sections and nothing else", () => {
    expect(isMessageDefaultsSection("campaign")).toBe(true);
    expect(isMessageDefaultsSection("offer")).toBe(true);
    for (const value of ["campaigns", "", "version", null, undefined, 1]) {
      expect(isMessageDefaultsSection(value)).toBe(false);
    }
  });
});

describe("renderTagTemplate", () => {
  it("puts the offer's name into the template", () => {
    expect(renderTagTemplate("[LM] {name} gesendet", "Guide")).toBe("[LM] Guide gesendet");
    expect(renderTagTemplate("{name} angeboten", "  Prompting Guide ")).toBe("Prompting Guide angeboten");
    expect(renderTagTemplate("{name} / {name}", "A")).toBe("A / A");
    expect(renderTagTemplate("Guide angeboten", "Anything")).toBe("Guide angeboten");
  });

  it("keeps a name as typed, replacement patterns included", () => {
    expect(renderTagTemplate("[LM] {name}", "$& $1 $$")).toBe("[LM] $& $1 $$");
  });

  it("trims and cuts to the 100 characters of a tag without splitting an emoji", () => {
    expect(renderTagTemplate("  {name} geklickt  ", "Guide")).toBe("Guide geklickt");
    const cut = renderTagTemplate("{name}", `${"a".repeat(99)}🙌🙌`);
    expect(Array.from(cut)).toHaveLength(100);
    expect(cut.endsWith("🙌")).toBe(true);
    // A cut that ends on a space leaves no trailing space.
    expect(renderTagTemplate("{name} gesendet", "a".repeat(99))).toBe("a".repeat(99));
  });
});

describe("withImportRow", () => {
  const row = {
    name: "Row",
    keywords: ["GUIDE"],
    dmMessage: "Hier ist dein Link {link}",
    publicReply: "",
    trackedUrl: "",
    openingDmMessage: "",
    openingDmButtonLabel: "",
  };

  it("keeps the defaults for every cell a row leaves empty", () => {
    expect(withImportRow(german.campaign, row)).toEqual({
      ...german.campaign,
      dmMessage: "Hier ist dein Link {link}",
    });
  });

  it("puts the cells a row fills over the defaults", () => {
    expect(
      withImportRow(german.campaign, {
        ...row,
        publicReply: "Schau in deine DMs",
        openingDmMessage: "Willst du den Link?",
        openingDmButtonLabel: "Klar",
      })
    ).toEqual({
      ...german.campaign,
      dmMessage: "Hier ist dein Link {link}",
      publicReplyEnabled: true,
      publicReplyMessages: ["Schau in deine DMs"],
      openingDmEnabled: true,
      openingDmMessage: "Willst du den Link?",
      openingDmButtonLabel: "Klar",
    });
  });

  it("gives a row's opening DM the default button, else the import's own", () => {
    const opening = { ...row, openingDmMessage: "Willst du den Link?" };
    expect(withImportRow(german.campaign, opening).openingDmButtonLabel).toBe("Ja, schick sie mir");
    expect(withImportRow(EMPTY_MESSAGE_DEFAULTS.campaign, opening).openingDmButtonLabel).toBe("Send link");
    expect(withImportRow(null, opening)).toMatchObject({ openingDmEnabled: true, openingDmButtonLabel: "Send link" });
  });

  it("sets only the row's own fields without defaults, as the import always did", () => {
    expect(withImportRow(null, row)).toEqual({
      dmMessage: "Hier ist dein Link {link}",
      publicReplyEnabled: false,
      publicReplyMessages: [],
      openingDmEnabled: false,
      openingDmMessage: "",
      openingDmButtonLabel: "",
    });
    // A button label without an opening DM is kept, the DM stays off.
    expect(withImportRow(null, { ...row, openingDmButtonLabel: "Send it" })).toMatchObject({
      openingDmEnabled: false,
      openingDmButtonLabel: "Send it",
    });
  });

  it("copes with rows staged by an older import", () => {
    expect(withImportRow(german.campaign, { keywords: ["GUIDE"] })).toEqual(german.campaign);
  });
});
