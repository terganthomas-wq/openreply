/**
 * B5 (Meta submission plan, part B): the control words and their rules,
 * pure: the normalizer and the matching rule with the spec's table (1.3.2),
 * the settings' limits and built-in values, the form the settings card
 * saves, the proposals' wording, and what a send does about a person's
 * state (plan S7 amendment A: a pause delays, a stop ends).
 */
import { describe, expect, it } from "vitest";
import {
  automationBlock,
  automationView,
  blocksDirectAnswers,
  MAX_CONTACT_HOLDS,
  PAUSED_UNTIL_RESUMED_MS,
  sendDecision,
  type AutomationBlock,
} from "../lib/conversation/automation-block";
import { mergePause, pauseEnd } from "../lib/conversation/automation-state";
import {
  BUILT_IN_PHRASES,
  builtInControls,
  controlsCollision,
  controlsPrefill,
  matchControlWord,
  PREFILL_CONFIRMATIONS,
  resolveControls,
  savedControls,
  validateControls,
  type ConversationControls,
} from "../lib/conversation/controls";
import { fromForm, toForm, withDefaultTexts } from "../lib/conversation/controls-form";
import { normalizeShortReply, SHORT_REPLY_MAX, shortReplyOf } from "../lib/conversation/normalize";

const HOUR = 60 * 60_000;
const NOW = Date.parse("2026-11-27T12:00:00.000Z");
const controls = builtInControls("de");

describe("the normalizer", () => {
  it("folds case, full-width letters, punctuation, symbols and emoji", () => {
    expect(normalizeShortReply("MENSCH!")).toBe("mensch");
    expect(normalizeShortReply("„Mensch“")).toBe("mensch");
    expect(normalizeShortReply("mensch 🙏")).toBe("mensch");
    expect(normalizeShortReply("ＳＴＯＰ")).toBe("stop");
    expect(normalizeShortReply("  Stop,   please!!! ")).toBe("stop please");
    expect(normalizeShortReply("opt-out")).toBe("opt out");
    expect(normalizeShortReply("👍🏽🇩🇪")).toBe("");
  });

  it("takes no text over 60 characters, and none that is empty once normalized", () => {
    expect(shortReplyOf("a".repeat(SHORT_REPLY_MAX))).toBe("a".repeat(SHORT_REPLY_MAX));
    expect(shortReplyOf("a".repeat(SHORT_REPLY_MAX + 1))).toBeNull();
    expect(shortReplyOf("")).toBeNull();
    expect(shortReplyOf("   ")).toBeNull();
    expect(shortReplyOf("🙏🙏")).toBeNull();
    expect(shortReplyOf("?!…")).toBeNull();
    expect(shortReplyOf(undefined)).toBeNull();
  });
});

describe("the matching rule (spec 1.3.2)", () => {
  it.each([
    ["Mensch", "handoff"],
    ["MENSCH!", "handoff"],
    ["mensch 🙏", "handoff"],
    ["Mensch?", "handoff"],
    ["„Mensch“", "handoff"],
    ["Mensch.", "handoff"],
    ["Mensch bitte", "handoff"],
    ["human", "handoff"],
    ["Human.", "handoff"],
    ["talk to a human", "handoff"],
    ["Stopp", "stop"],
    ["STOP!!!", "stop"],
    ["stopp bitte", "stop"],
    ["Abmelden", "stop"],
    ["ＳＴＯＰ", "stop"],
    // The stop list of plan S7 amendment C.
    ["Please stop", "stop"],
    ["stop messaging me", "stop"],
    ["No more messages!", "stop"],
    ["opt-out", "stop"],
    ["Bitte keine Werbung", "stop"],
    ["Keine Nachrichten mehr.", "stop"],
    ["bitte nicht mehr schreiben", "stop"],
    ["start", "start"],
    ["START", "start"],
  ])("%s is %s", (text, kind) => {
    expect(matchControlWord(text, controls)).toBe(kind);
  });

  it.each([
    "Mensch, ist das gut!",
    "Ein Mensch hat mir geschrieben",
    "Menschen",
    "menschlich",
    "Stop, das ist ja krass",
    "Aquastop",
    "stoppt",
    "Bitte keine Werbung mehr für Fenster",
    "LINK",
    "ANSPRECHPARTNER",
    "🙏",
    "",
  ])("%s is nothing", (text) => {
    expect(matchControlWord(text, controls)).toBeNull();
  });

  it("never matches a text over 60 characters, even one that would", () => {
    expect(matchControlWord(`stop${" ".repeat(60)}`, controls)).toBeNull();
  });

  it("lets stop win over a hand-off and a hand-off over start, should lists overlap", () => {
    const overlapping: ConversationControls = {
      ...controls,
      handoff: { ...controls.handoff, phrases: ["halt"] },
      stop: { ...controls.stop, phrases: ["halt"] },
      start: { ...controls.start, phrases: ["halt", "weiter"] },
    };
    expect(matchControlWord("halt", overlapping)).toBe("stop");
    expect(
      matchControlWord("weiter", {
        ...overlapping,
        handoff: { ...overlapping.handoff, phrases: ["weiter"] },
      })
    ).toBe("handoff");
  });
});

describe("the settings", () => {
  it("are built in while nothing is saved: the words, no confirmation, tags in the installation's language, observe", () => {
    expect(resolveControls(null, "de")).toEqual({
      version: 1,
      handoff: {
        phrases: [...BUILT_IN_PHRASES.handoff],
        confirmation: "",
        tag: "Mensch gewünscht",
        pauseHours: 72,
      },
      stop: { phrases: [...BUILT_IN_PHRASES.stop], confirmation: "", tag: "Abgemeldet" },
      start: { phrases: ["start", "starten"], confirmation: "" },
      // Plan question Q3: 6 hours, so the 22-hour offer survives a reply.
      ownerReply: { mode: "observe", pauseHours: 6 },
    });
    expect(resolveControls(undefined, "en").handoff.tag).toBe("Human requested");
    expect(resolveControls(undefined, "en").stop.tag).toBe("Opted out");
    expect(savedControls(null)).toBeNull();
  });

  it("keep the saved set, and fall back to the built-in one for anything invalid", () => {
    const saved = { ...controls, handoff: { ...controls.handoff, pauseHours: null } };
    expect(resolveControls(saved, "de")).toEqual(saved);
    expect(resolveControls({ version: 2 }, "de")).toEqual(controls);
    expect(resolveControls("nonsense", "en")).toEqual(builtInControls("en"));
  });

  it("are trimmed, each word once per list", () => {
    const result = validateControls({
      ...controls,
      handoff: { ...controls.handoff, phrases: [" Mensch ", "mensch!", "", "Echter Mensch"], tag: " Mensch gewünscht " },
    });
    expect(result.ok && result.value.handoff).toEqual({
      ...controls.handoff,
      phrases: ["Mensch", "Echter Mensch"],
      tag: "Mensch gewünscht",
    });
  });

  it.each([
    ["an empty list", { stop: { ...controls.stop, phrases: [] } }, { code: "phrases_count", kind: "stop" }],
    ["21 words", { start: { ...controls.start, phrases: Array.from({ length: 21 }, (_, i) => `w${i}`) } }, { code: "phrases_count", kind: "start" }],
    ["a word of 41 characters", { start: { ...controls.start, phrases: ["x".repeat(41)] } }, { code: "phrase_length", kind: "start", phrase: "x".repeat(41) }],
    ["a word of emoji only", { start: { ...controls.start, phrases: ["🙏"] } }, { code: "phrase_empty", kind: "start", phrase: "🙏" }],
    ["a word in two lists", { start: { ...controls.start, phrases: ["STOP!"] } }, { code: "phrase_twice", phrase: "STOP!" }],
    ["a confirmation of 1,001 characters", { stop: { ...controls.stop, confirmation: "x".repeat(1001) } }, { code: "confirmation_length", kind: "stop" }],
    ["a tag of 101 characters", { handoff: { ...controls.handoff, tag: "x".repeat(101) } }, { code: "tag_length", kind: "handoff" }],
    ["a hand-off pause of 0 hours", { handoff: { ...controls.handoff, pauseHours: 0 } }, { code: "handoff_pause_hours" }],
    ["a hand-off pause of 721 hours", { handoff: { ...controls.handoff, pauseHours: 721 } }, { code: "handoff_pause_hours" }],
    ["a hand-off pause of 1.5 hours", { handoff: { ...controls.handoff, pauseHours: 1.5 } }, { code: "handoff_pause_hours" }],
    ["a pause after a reply of 169 hours", { ownerReply: { mode: "pause", pauseHours: 169 } }, { code: "owner_reply_pause_hours" }],
    ["an unknown mode", { ownerReply: { mode: "always", pauseHours: 6 } }, { code: "invalid" }],
    ["an unknown field", { extra: true }, { code: "invalid" }],
  ])("refuse %s", (_label, change, issue) => {
    expect(validateControls({ ...controls, ...change })).toEqual({ ok: false, issue });
  });

  it("allow 1 to 20 words, 40 characters, 1,000 for a confirmation, 720 and 168 hours", () => {
    const result = validateControls({
      ...controls,
      handoff: { ...controls.handoff, phrases: ["x".repeat(40)], pauseHours: 720, confirmation: "y".repeat(1000) },
      start: { ...controls.start, phrases: Array.from({ length: 20 }, (_, i) => `weiter ${i}`) },
      ownerReply: { mode: "pause", pauseHours: 168 },
    });
    expect(result.ok).toBe(true);
  });

  it("name a word that is also a whole keyword of a DM-trigger campaign", () => {
    expect(
      controlsCollision(controls, [
        { name: "Guide", keywords: ["GUIDE", "Ratgeber"] },
        { name: "Neustart", keywords: ["Start!"] },
      ])
    ).toEqual({ phrase: "start", campaign: "Neustart" });
    expect(controlsCollision(controls, [{ name: "Aquastop", keywords: ["AQUASTOP"] }])).toBeNull();
  });
});

describe("the proposals (plan S7 amendment H)", () => {
  it("never name an automation, in German or English", () => {
    for (const locale of ["de", "en"] as const) {
      for (const text of Object.values(PREFILL_CONFIRMATIONS[locale])) {
        expect(text).not.toMatch(/automat|\bbot\b/i);
      }
    }
  });

  it("are the approved texts", () => {
    expect(PREFILL_CONFIRMATIONS.en).toEqual({
      handoff: "Got it! Someone from our team will reply here soon.",
      stop: "Done. You won't get these messages from us anymore. Reply START if you want them again.",
      start: "Welcome back! You'll get our messages again.",
    });
    expect(PREFILL_CONFIRMATIONS.de.stop).toContain("START");
  });

  it("fill the form while nothing is saved, with observe for a reply by hand", () => {
    const prefill = controlsPrefill("de");
    expect(prefill.handoff.confirmation).toBe(PREFILL_CONFIRMATIONS.de.handoff);
    expect(prefill.stop.tag).toBe("Abgemeldet");
    expect(prefill.ownerReply.mode).toBe("observe");
    expect(controlsPrefill("en").handoff.tag).toBe("Human requested");
  });
});

describe("the settings card's form", () => {
  it("saves only the texts and keeps observe (plan S7 amendment E)", () => {
    const form = toForm(builtInControls("de"));
    const saved = fromForm(withDefaultTexts(form, controlsPrefill("de")));
    expect(saved.ownerReply).toEqual({ mode: "observe", pauseHours: 6 });
    expect(saved.stop.confirmation).toBe(PREFILL_CONFIRMATIONS.de.stop);
    expect(validateControls(saved).ok).toBe(true);
  });

  it("round-trips the words one per line and the pause until resumed", () => {
    const set: ConversationControls = {
      ...controls,
      handoff: { ...controls.handoff, phrases: ["Mensch", "Echter Mensch"], pauseHours: null },
    };
    expect(fromForm(toForm(set))).toEqual(set);
    expect(fromForm({ ...toForm(set), handoffPhrases: "Mensch\r\n\n  Echter Mensch  \n" }).handoff.phrases).toEqual([
      "Mensch",
      "Echter Mensch",
    ]);
  });

  it("sends hours that are not a whole number as -1, which is refused, never as null", () => {
    const form = { ...toForm(controls), handoffPauseHours: "abc", ownerReplyPauseHours: "6.5" };
    const saved = fromForm(form);
    expect(saved.handoff.pauseHours).toBe(-1);
    expect(JSON.parse(JSON.stringify(saved)).handoff.pauseHours).toBe(-1);
    expect(validateControls(saved)).toEqual({ ok: false, issue: { code: "handoff_pause_hours" } });
  });
});

describe("a person's state", () => {
  const until = new Date(NOW + 6 * HOUR);

  it("is stopped before it is paused, and a pause that ended is none", () => {
    expect(
      automationBlock(
        { automationStoppedAt: new Date(NOW - HOUR), automationPausedUntil: until, automationPauseReason: "HUMAN_REQUESTED" },
        NOW
      )
    ).toEqual({ kind: "stopped", since: new Date(NOW - HOUR) });
    expect(automationBlock({ automationPausedUntil: until, automationPauseReason: "OWNER_REPLIED" }, NOW)).toEqual({
      kind: "paused",
      until,
      reason: "OWNER_REPLIED",
    });
    expect(automationBlock({ automationPausedUntil: new Date(NOW - 1), automationPauseReason: "HUMAN_REQUESTED" }, NOW)).toBeNull();
    expect(automationBlock(null, NOW)).toBeNull();
    expect(automationView({ automationStoppedAt: new Date(NOW) }, NOW)).toEqual({
      state: "stopped",
      until: null,
      reason: null,
      since: new Date(NOW).toISOString(),
    });
  });

  it("keeps a direct answer back for a stop, a hand-off and the owner's pause, not for the owner's reply", () => {
    const paused = (reason: "HUMAN_REQUESTED" | "OWNER_REPLIED" | "OWNER_PAUSED"): AutomationBlock => ({
      kind: "paused",
      until,
      reason,
    });
    expect(blocksDirectAnswers({ kind: "stopped", since: new Date(NOW) })).toBe(true);
    expect(blocksDirectAnswers(paused("HUMAN_REQUESTED"))).toBe(true);
    expect(blocksDirectAnswers(paused("OWNER_PAUSED"))).toBe(true);
    expect(blocksDirectAnswers(paused("OWNER_REPLIED"))).toBe(false);
    expect(blocksDirectAnswers(null)).toBe(false);
  });
});

describe("what a send does about the state (plan S7 amendment A)", () => {
  const stopped: AutomationBlock = { kind: "stopped", since: new Date(NOW - HOUR) };
  const paused = (hours: number, reason: "HUMAN_REQUESTED" | "OWNER_REPLIED" | "OWNER_PAUSED"): AutomationBlock => ({
    kind: "paused",
    until: new Date(NOW + hours * HOUR),
    reason,
  });
  // The person tapped an hour ago: the window is open for 23 hours minus the margin.
  const windowFrom = NOW - HOUR;

  it("sends without a state", () => {
    expect(sendDecision({ block: null, kind: "app", windowFrom })).toEqual({ action: "send" });
  });

  it("ends every send for a stopped person", () => {
    expect(sendDecision({ block: stopped, kind: "direct", windowFrom }).action).toBe("stop");
    expect(sendDecision({ block: stopped, kind: "app", windowFrom }).action).toBe("stop");
  });

  it("answers the person's own action during a pause after the owner's reply", () => {
    expect(sendDecision({ block: paused(6, "OWNER_REPLIED"), kind: "direct", windowFrom })).toEqual({ action: "send" });
  });

  it("holds the app's own message during any pause that ends inside the window", () => {
    for (const reason of ["OWNER_REPLIED", "HUMAN_REQUESTED", "OWNER_PAUSED"] as const) {
      expect(sendDecision({ block: paused(6, reason), kind: "app", windowFrom })).toMatchObject({
        action: "hold",
        until: NOW + 6 * HOUR,
      });
    }
  });

  it("holds a direct answer during a short hand-off pause (the demo's hour)", () => {
    expect(sendDecision({ block: paused(1, "HUMAN_REQUESTED"), kind: "direct", windowFrom }).action).toBe("hold");
  });

  it("ends what cannot wait: a 72-hour pause outlasts the window", () => {
    expect(sendDecision({ block: paused(72, "HUMAN_REQUESTED"), kind: "direct", windowFrom }).action).toBe("stop");
    expect(sendDecision({ block: paused(72, "OWNER_REPLIED"), kind: "app", windowFrom }).action).toBe("window-closed");
  });

  it("counts the job's jitter, the window's margin and a pause until resumed", () => {
    // The window from an hour ago closes 22 h 55 min from now; 22.91 hours
    // is 24 seconds before that.
    expect(sendDecision({ block: paused(22.91, "OWNER_PAUSED"), kind: "app", windowFrom }).action).toBe("hold");
    expect(
      sendDecision({ block: paused(22.91, "OWNER_PAUSED"), kind: "app", windowFrom, jitterMs: 59_000 }).action
    ).toBe("window-closed");
    const resumed: AutomationBlock = { kind: "paused", until: new Date(PAUSED_UNTIL_RESUMED_MS), reason: "OWNER_PAUSED" };
    expect(sendDecision({ block: resumed, kind: "app", windowFrom }).action).toBe("window-closed");
    // No window at all: nothing to wait for.
    expect(sendDecision({ block: paused(1, "OWNER_PAUSED"), kind: "app", windowFrom: null }).action).toBe("window-closed");
  });

  it("holds one job at most three times", () => {
    expect(sendDecision({ block: paused(1, "OWNER_PAUSED"), kind: "app", windowFrom, held: MAX_CONTACT_HOLDS - 1 }).action).toBe("hold");
    expect(sendDecision({ block: paused(1, "OWNER_PAUSED"), kind: "app", windowFrom, held: MAX_CONTACT_HOLDS }).action).toBe(
      "window-closed"
    );
    expect(sendDecision({ block: paused(1, "OWNER_PAUSED"), kind: "direct", windowFrom, held: MAX_CONTACT_HOLDS }).action).toBe(
      "stop"
    );
  });
});

describe("a new pause on top of one that runs", () => {
  const at = (hours: number) => new Date(NOW + hours * HOUR);

  it("starts when none runs", () => {
    expect(mergePause({ until: null, reason: null }, { until: at(6), reason: "OWNER_REPLIED" }, NOW)).toEqual({
      until: at(6),
      reason: "OWNER_REPLIED",
    });
    expect(mergePause({ until: at(-1), reason: "HUMAN_REQUESTED" }, { until: at(6), reason: "OWNER_REPLIED" }, NOW)).toEqual({
      until: at(6),
      reason: "OWNER_REPLIED",
    });
  });

  it("never shortens it, and changes nothing when it already lasts as long", () => {
    expect(mergePause({ until: at(72), reason: "HUMAN_REQUESTED" }, { until: at(6), reason: "HUMAN_REQUESTED" }, NOW)).toBeNull();
  });

  it("keeps a hand-off a hand-off when the owner replies by hand, and extends it", () => {
    expect(mergePause({ until: at(1), reason: "HUMAN_REQUESTED" }, { until: at(6), reason: "OWNER_REPLIED" }, NOW)).toEqual({
      until: at(6),
      reason: "HUMAN_REQUESTED",
    });
  });

  it("takes the stricter reason: a hand-off during a pause after a reply", () => {
    expect(mergePause({ until: at(6), reason: "OWNER_REPLIED" }, { until: at(3), reason: "HUMAN_REQUESTED" }, NOW)).toEqual({
      until: at(6),
      reason: "HUMAN_REQUESTED",
    });
  });

  it("ends at the given hours, or on 9999-12-31 until resumed", () => {
    expect(pauseEnd(NOW, 72)).toEqual(at(72));
    expect(pauseEnd(NOW, null).getTime()).toBe(PAUSED_UNTIL_RESUMED_MS);
  });
});
