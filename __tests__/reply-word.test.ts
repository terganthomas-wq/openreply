/**
 * B7 (Meta submission plan, part B): the reply word's matching, its rules,
 * the measures of the texts Instagram cuts, and the collision with B5's
 * control words (lib/conversation/reply-word.ts). Pure; the worker's use is
 * in dm-worker.test.ts, the lookups on real rows in reply-word.db.test.ts.
 */
import { describe, expect, it } from "vitest";
import { createI18n } from "../lib/i18n";
import {
  BUTTON_TAP_ROW_TEXT,
  LINK_AS_TEXT_LENGTH_RULE_MESSAGE,
  linkAsTextLength,
  linkAsTextTooLong,
  logRowText,
  matchesReplyWord,
  namesReplyWord,
  openingWithHintLength,
  REPLY_WORD_HINT_RULE_MESSAGE,
  REPLY_WORD_OPENING_RULE_MESSAGE,
  REPLY_WORD_MAX_LENGTH,
  REPLY_WORD_ROW_TEXT,
  REPLY_WORDS_MAX,
  REPLY_WORDS_RULE_MESSAGE,
  replyWordCandidate,
  replyWordControlCollision,
  replyWordControlMessage,
  replyWordIssue,
  replyWordIssueMessage,
  replyWordsValid,
  withReplyWordHint,
} from "../lib/conversation/reply-word";
import { builtInControls, BUILT_IN_PHRASES, controlsPrefill } from "../lib/conversation/controls";

const opening = {
  openingDmEnabled: true,
  openingDmMessage: "Möchtest du den Guide? Tipp auf den Button.",
  openingDmButtonLabel: "Ja, schick ihn mir",
};
const on = {
  ...opening,
  replyWordEnabled: true,
  replyWords: ["ja", "ja bitte"],
  replyWordHint: "Kein Button zu sehen? Antworte einfach mit „JA“.",
};

describe("matching a DM against the reply words", () => {
  it("takes the whole message, normalized as B5 does", () => {
    for (const text of ["JA!", "ja 🙂", "„Ja“", "Ja.", "  ja  ", "ＪＡ"]) {
      expect(matchesReplyWord(text, ["ja"]), text).toBe(true);
    }
  });

  it("takes a phrase only where it is a word of its own", () => {
    expect(matchesReplyWord("Ja bitte", ["ja"])).toBe(false);
    expect(matchesReplyWord("Ja bitte!", ["ja", "ja bitte"])).toBe(true);
    expect(matchesReplyWord("JA BITTE", ["JA BITTE"])).toBe(true);
  });

  it("never matches part of a word or of a sentence", () => {
    for (const text of ["Jacke", "Jaa", "Ja, aber erst morgen", "ich sag ja", "nein"]) {
      expect(matchesReplyWord(text, ["ja"]), text).toBe(false);
    }
  });

  it("never matches a DM over 40 characters, nor one of only emoji or punctuation", () => {
    expect(matchesReplyWord(`ja${" ".repeat(37)}!`, ["ja"])).toBe(true);
    expect(matchesReplyWord(`ja${" ".repeat(38)}!`, ["ja"])).toBe(false);
    expect(replyWordCandidate("🙂🙂")).toBe(false);
    expect(replyWordCandidate("?!")).toBe(false);
    expect(replyWordCandidate("")).toBe(false);
    expect(replyWordCandidate(undefined)).toBe(false);
    expect(matchesReplyWord("🙂", ["🙂"])).toBe(false);
  });
});

describe("the reply words a campaign saves", () => {
  it("are 1 to 5, each at most 30 characters, with letters or digits, none twice once normalized", () => {
    expect(replyWordsValid(["ja"])).toBe(true);
    expect(replyWordsValid(["ja", "yes", "oui", "si", "da"])).toBe(true);
    expect(replyWordsValid([])).toBe(false);
    expect(replyWordsValid(["a", "b", "c", "d", "e", "f"])).toBe(false);
    expect(replyWordsValid(["x".repeat(30)])).toBe(true);
    expect(replyWordsValid(["x".repeat(31)])).toBe(false);
    expect(replyWordsValid(["  "])).toBe(false);
    expect(replyWordsValid(["!!!"])).toBe(false);
    expect(replyWordsValid(["JA", "ja!"])).toBe(false);
    expect(replyWordsValid(null)).toBe(false);
  });
});

describe("the hint", () => {
  it("must name a word, as a whole word; the opening text may name it instead", () => {
    expect(replyWordIssue(on)).toBeNull();
    expect(replyWordIssue({ ...on, replyWordHint: "Antworte mit JACKE" })).toEqual({
      field: "replyWordHint",
      code: "hint",
    });
    expect(namesReplyWord("Kein Button? Schreib „ja bitte“!", ["ja bitte"])).toBe(true);
    expect(
      replyWordIssue({
        ...on,
        openingDmMessage: "Möchtest du ihn? Tipp auf den Button oder schreib JA.",
        replyWordHint: "",
      })
    ).toBeNull();
  });

  it("goes below the opening DM's text after a blank line, and nothing changes without it", () => {
    expect(withReplyWordHint("Hallo!  ", "Schreib JA.")).toBe("Hallo!\n\nSchreib JA.");
    expect(withReplyWordHint("Hallo!", "")).toBe("Hallo!");
  });

  it("fits with the opening DM into the 640 units of a button message, {username} counted as 30", () => {
    const hint = "Schreib JA."; // 11 units, plus the blank line: 13
    const fits = { ...on, openingDmMessage: "x".repeat(640 - 13), replyWordHint: hint };
    expect(openingWithHintLength(fits.openingDmMessage, hint)).toBe(640);
    expect(replyWordIssue(fits)).toBeNull();
    expect(replyWordIssue({ ...fits, openingDmMessage: `${fits.openingDmMessage}x` })).toEqual({
      field: "replyWordHint",
      code: "length",
      max: 640,
    });
    // "{username}" takes 10 units but may become a 30-character handle.
    const named = `{username}${"x".repeat(640 - 13 - 30)}`;
    expect(openingWithHintLength(named, hint)).toBe(640);
    expect(replyWordIssue({ ...fits, openingDmMessage: `${named}x` })?.code).toBe("length");
    // Emoji count as 2, as Instagram cuts.
    expect(openingWithHintLength("🙂", "")).toBe(2);
  });
});

describe("replyWordIssue", () => {
  it("is null while the reply word is off, whatever else is stored", () => {
    expect(replyWordIssue({ replyWordEnabled: false, replyWords: [] })).toBeNull();
    expect(replyWordIssue({})).toBeNull();
  });

  it.each([
    ["off", { openingDmEnabled: false }],
    ["without a text", { openingDmMessage: "  " }],
    ["without a button", { openingDmButtonLabel: "" }],
  ])("needs the opening DM it stands in for (opening DM %s)", (_case, change) => {
    expect(replyWordIssue({ ...on, ...change })).toEqual({ field: "replyWordEnabled", code: "opening" });
  });

  it("needs valid words before the hint is looked at", () => {
    expect(replyWordIssue({ ...on, replyWords: [] })).toEqual({ field: "replyWords", code: "words" });
  });

  it("names the limits the rules check in the message that doubles as the editors' key", () => {
    expect(REPLY_WORDS_RULE_MESSAGE).toContain(`1 to ${REPLY_WORDS_MAX} reply words`);
    expect(REPLY_WORDS_RULE_MESSAGE).toContain(`at most ${REPLY_WORD_MAX_LENGTH} characters`);
  });

  it("says each problem in English, numbers filled in", () => {
    expect(replyWordIssueMessage({ field: "replyWordEnabled", code: "opening" })).toBe(
      REPLY_WORD_OPENING_RULE_MESSAGE
    );
    expect(replyWordIssueMessage({ field: "replyWords", code: "words" })).toBe(REPLY_WORDS_RULE_MESSAGE);
    expect(replyWordIssueMessage({ field: "replyWordHint", code: "hint" })).toBe(
      REPLY_WORD_HINT_RULE_MESSAGE
    );
    expect(replyWordIssueMessage({ field: "replyWordHint", code: "length", max: 640 })).toBe(
      "Opening DM and hint together are too long (640 characters)"
    );
  });
});

describe("the link as text", () => {
  it("measures the text with every link in it, {link} standing for the first", () => {
    // 19 units of words; {link} becomes the first link, the second its own line.
    expect(linkAsTextLength("Hier ist dein Guide {link}", 2)).toBe(20 + 80 + 81);
    // Without {link} each link takes a line of its own.
    expect(linkAsTextLength("Hier ist dein Guide", 1)).toBe(19 + 81);
    expect(linkAsTextLength("Hallo {username}", 1)).toBe(6 + 30 + 81);
    expect(linkAsTextLength("Hallo", 0)).toBe(5);
  });

  it("is too long only while on, with a link, past the 640 units of a button message", () => {
    const text = "x".repeat(640 - 81);
    expect(linkAsTextTooLong({ linkAsTextEnabled: true, dmMessage: text }, 1)).toBe(false);
    expect(linkAsTextTooLong({ linkAsTextEnabled: true, dmMessage: `${text}x` }, 1)).toBe(true);
    expect(linkAsTextTooLong({ linkAsTextEnabled: false, dmMessage: `${text}x` }, 1)).toBe(false);
    expect(linkAsTextTooLong({ linkAsTextEnabled: true, dmMessage: "x".repeat(900) }, 0)).toBe(false);
    expect(LINK_AS_TEXT_LENGTH_RULE_MESSAGE).toBe(
      "The link DM with its links as text is too long (640 characters)"
    );
  });
});

describe("a reply word that is a control word (B5)", () => {
  it("is the first word equal to a hand-off, stop or start word of the built-in lists", () => {
    expect(replyWordControlCollision(["ja", "STOP!"], null)).toBe("STOP!");
    expect(replyWordControlCollision(["Mensch"], null)).toBe("Mensch");
    expect(replyWordControlCollision(["start"], undefined)).toBe("start");
    // The extended stop list of plan S7 amendment C counts too.
    for (const phrase of BUILT_IN_PHRASES.stop) {
      expect(replyWordControlCollision([phrase.toUpperCase()], null), phrase).toBe(phrase.toUpperCase());
    }
    expect(replyWordControlCollision(["ja", "yes", "aquastop"], null)).toBeNull();
  });

  it("follows the lists the workspace saved", () => {
    const saved = {
      ...controlsPrefill("de"),
      start: { phrases: ["los geht's"], confirmation: "" },
    };
    expect(replyWordControlCollision(["start"], saved)).toBeNull();
    expect(replyWordControlCollision(["Los geht’s"], saved)).toBe("Los geht’s");
    // An unreadable saved set counts as the built-in one.
    expect(replyWordControlCollision(["stop"], { version: 2 })).toBe("stop");
    expect(builtInControls("en").stop.phrases).toContain("stop");
  });

  it("is named in the API's answer", () => {
    expect(replyWordControlMessage("stop")).toBe(
      "A reply word must not be a hand-off, stop or start word: “stop”"
    );
  });
});

describe("the DM log's row of a link", () => {
  it("names a tap or a reply word in the interface language, and leaves the person's words alone", () => {
    const { t } = createI18n("de");
    expect(logRowText(BUTTON_TAP_ROW_TEXT, t)).toBe("(Button-Tipp)");
    expect(logRowText(REPLY_WORD_ROW_TEXT, t)).toBe("(Antwortwort)");
    expect(logRowText("LINK bitte", t)).toBe("LINK bitte");
    expect(logRowText(REPLY_WORD_ROW_TEXT, createI18n("en").t)).toBe("(reply word)");
  });
});

describe("the built-in texts", () => {
  it("never name an automation", () => {
    const { t } = createI18n("en");
    for (const locale of ["en", "de", "pt-BR", "ru", "zh-TW"] as const) {
      const hint = createI18n(locale).t('No button? Just reply "{word}".', { word: "YES" });
      // The rule of the German and English texts (plan S7 amendment H); in
      // Portuguese "botão" is the button.
      if (locale === "en" || locale === "de") {
        expect(hint, locale).not.toMatch(/automat|\bbot\b/i);
      }
      expect(hint, locale).toContain("YES");
    }
    expect(t('No button? Just reply "{word}".', { word: "YES" })).toBe('No button? Just reply "YES".');
    expect(createI18n("de").t('No button? Just reply "{word}".', { word: "JA" })).toBe(
      "Kein Button zu sehen? Antworte einfach mit „JA“."
    );
  });
});
