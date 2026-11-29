/**
 * B5 (Meta submission plan, part B, plan S7 amendment I): the stop-word
 * backfill's pure part. A stored Meta notification gives the DMs with text
 * people sent, in `messaging` and `standby`, in order, without echoes,
 * unsent (B6) or deleted messages; only whole stop and start words count,
 * and per person in time order a start lifts a stop and a stop keeps its
 * earliest time. The runs against real tables are in
 * __tests__/backfill-stop-words.db.test.ts.
 */
import { describe, expect, it } from "vitest";
import { builtInControls, controlsPrefill } from "../lib/conversation/controls";
import {
  BACKFILL_BATCH,
  BACKFILL_DAYS,
  backfillErrorText,
  controlWordOf,
  dmsInPayload,
  foldControlWords,
  formatBackfillCounts,
  missingBackfillEnv,
  parseBackfillArgs,
  type BackfillCounts,
  type ControlWordEvent,
} from "../lib/conversation/stop-word-backfill";

const STORED = Date.parse("2026-11-20T10:00:00.000Z");
const ACCOUNT = "ig_business";

// A messaging item as Meta sends it; `timestamp` null: Meta gave none.
function item(
  sender: string,
  message: Record<string, unknown>,
  timestamp: number | null = STORED - 1000
) {
  return {
    sender: { id: sender },
    recipient: { id: ACCOUNT },
    ...(timestamp === null ? {} : { timestamp }),
    message,
  };
}

describe("dmsInPayload", () => {
  it("gives the DMs with text in messaging and in standby, in the order they are stored", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: ACCOUNT,
          time: STORED,
          messaging: [
            item("person_a", { mid: "m1", text: "  Stopp  " }, STORED - 3000),
            item("person_b", { mid: "m2", text: "Hallo" }, STORED - 2000),
          ],
          standby: [item("person_c", { mid: "m3", text: "abmelden" }, STORED - 1000)],
        },
      ],
    };

    expect(dmsInPayload(payload, STORED)).toEqual([
      { instagramAccountId: ACCOUNT, senderId: "person_a", mid: "m1", text: "Stopp", at: STORED - 3000, standby: false },
      { instagramAccountId: ACCOUNT, senderId: "person_b", mid: "m2", text: "Hallo", at: STORED - 2000, standby: false },
      { instagramAccountId: ACCOUNT, senderId: "person_c", mid: "m3", text: "abmelden", at: STORED - 1000, standby: true },
    ]);
  });

  it("leaves out echoes, unsent and deleted messages, unsupported ones, those without text and the account's own", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: ACCOUNT,
          messaging: [
            // The account's own message, as Instagram echoes it.
            { sender: { id: ACCOUNT }, recipient: { id: "person_a" }, timestamp: STORED, message: { mid: "e1", text: "stop", is_echo: true } },
            // B6 removed the content of a message its sender unsent.
            item("person_a", { mid: "r1", redacted: true }),
            item("person_a", { mid: "r2", text: "stop", redacted: true }),
            item("person_a", { mid: "d1", is_deleted: true }),
            item("person_a", { mid: "u1", text: "stop", is_unsupported: true }),
            item("person_a", { mid: "p1", attachments: [{ type: "image" }] }),
            item("person_a", { mid: "w1", text: "   " }),
            item("person_a", { text: "stop" }),
            { recipient: { id: ACCOUNT }, timestamp: STORED, message: { mid: "n1", text: "stop" } },
            // Sent to itself.
            item(ACCOUNT, { mid: "s1", text: "stop" }),
            // Not a message at all: a tap, a read, a reaction.
            { sender: { id: "person_a" }, recipient: { id: ACCOUNT }, postback: { mid: "t1", payload: "reveal:x" } },
            { sender: { id: "person_a" }, recipient: { id: ACCOUNT }, read: { mid: "x1" } },
          ],
          standby: [
            { sender: { id: ACCOUNT }, recipient: { id: "person_b" }, message: { mid: "e2", text: "stop", is_echo: true } },
          ],
        },
      ],
    };

    expect(dmsInPayload(payload, STORED)).toEqual([]);
  });

  it("takes the time the notification was stored when Meta gives none, and the recipient when the entry has no id", () => {
    const payload = {
      object: "instagram",
      entry: [{ messaging: [item("person_a", { mid: "m1", text: "stop" }, null)] }],
    };

    expect(dmsInPayload(payload, STORED)).toEqual([
      { instagramAccountId: ACCOUNT, senderId: "person_a", mid: "m1", text: "stop", at: STORED, standby: false },
    ]);
  });

  it("reads nothing from a notification that is not Instagram's or has no entries", () => {
    expect(dmsInPayload({ object: "page", entry: [{ id: ACCOUNT, messaging: [item("p", { mid: "m", text: "stop" })] }] }, STORED)).toEqual([]);
    expect(dmsInPayload({ object: "instagram" }, STORED)).toEqual([]);
    expect(dmsInPayload(null, STORED)).toEqual([]);
    expect(dmsInPayload("stop", STORED)).toEqual([]);
    expect(dmsInPayload({ object: "instagram", entry: [null, { id: ACCOUNT, messaging: "x" }] }, STORED)).toEqual([]);
  });
});

describe("controlWordOf", () => {
  const controls = builtInControls("de");

  it.each([
    ["Stopp", "stop"],
    ["STOP!!!", "stop"],
    ["Bitte keine Werbung", "stop"],
    ["abmelden 🙏", "stop"],
    ["START", "start"],
    ["starten", "start"],
  ])("counts %s as %s", (text, kind) => {
    expect(controlWordOf({ text }, controls)).toBe(kind);
  });

  it.each(["Mensch", "human", "Stop, das ist ja krass", "Aquastop", "stoppt", "Hallo", "x".repeat(61)])(
    "applies nothing for %s (a hand-off word is not applied afterwards)",
    (text) => {
      expect(controlWordOf({ text }, controls)).toBeNull();
    }
  );

  it("uses the workspace's own lists", () => {
    const saved = controlsPrefill("de");
    saved.stop.phrases = ["Halt"];
    saved.start.phrases = ["weiter"];

    expect(controlWordOf({ text: "halt!" }, saved)).toBe("stop");
    expect(controlWordOf({ text: "Stopp" }, saved)).toBeNull();
    expect(controlWordOf({ text: "Weiter" }, saved)).toBe("start");
  });
});

describe("foldControlWords", () => {
  let order = 0;
  const word = (
    senderId: string,
    kind: "stop" | "start",
    at: number,
    extra: Partial<ControlWordEvent> = {}
  ): ControlWordEvent => ({
    instagramAccountId: ACCOUNT,
    senderId,
    mid: `mid_${order}`,
    kind,
    at,
    order: order++,
    ...extra,
  });

  it("goes by time, not by the order the notifications were read", () => {
    const people = foldControlWords([
      word("a", "start", 300),
      word("a", "stop", 100),
      word("b", "stop", 300),
      word("b", "start", 100),
    ]);

    expect(people).toEqual(
      expect.arrayContaining([
        { instagramAccountId: ACCOUNT, senderId: "a", stoppedAt: null },
        { instagramAccountId: ACCOUNT, senderId: "b", stoppedAt: 300 },
      ])
    );
    expect(people).toHaveLength(2);
  });

  it("keeps the earliest stop since the last start, and a start without a stop is nothing", () => {
    const [person] = foldControlWords([
      word("a", "start", 50),
      word("a", "stop", 100),
      word("a", "start", 200),
      word("a", "stop", 300),
      word("a", "stop", 400),
    ]);

    expect(person.stoppedAt).toBe(300);
  });

  it("counts a message Meta delivered twice once, and keeps accounts apart", () => {
    const people = foldControlWords([
      word("a", "stop", 100, { mid: "same" }),
      word("a", "start", 200, { mid: "lift" }),
      // The stop delivered again later does not undo the start.
      word("a", "stop", 300, { mid: "same" }),
      word("a", "stop", 150, { instagramAccountId: "ig_other", mid: "other" }),
    ]);

    expect(people).toEqual(
      expect.arrayContaining([
        { instagramAccountId: ACCOUNT, senderId: "a", stoppedAt: null },
        { instagramAccountId: "ig_other", senderId: "a", stoppedAt: 150 },
      ])
    );
  });

  it("orders words of the same time as they were read", () => {
    const [stopThenStart] = foldControlWords([word("a", "stop", 100), word("a", "start", 100)]);
    const [startThenStop] = foldControlWords([word("b", "start", 100), word("b", "stop", 100)]);

    expect(stopThenStart.stoppedAt).toBeNull();
    expect(startThenStop.stoppedAt).toBe(100);
  });
});

describe("the script's arguments, settings and output", () => {
  it("is a dry run unless --apply is given, and refuses anything else", () => {
    expect(parseBackfillArgs([])).toEqual({ apply: false });
    expect(parseBackfillArgs(["--dry-run"])).toEqual({ apply: false });
    expect(parseBackfillArgs(["--apply"])).toEqual({ apply: true });
    expect(parseBackfillArgs(["--apply", "--dry-run"])).toEqual({ error: expect.any(String) });
    expect(parseBackfillArgs(["--days=90"])).toEqual({ error: "Unknown argument: --days=90" });
  });

  it("names the variables it lacks, never their values", () => {
    expect(missingBackfillEnv({})).toEqual(["DATABASE_URL", "NEXTAUTH_SECRET"]);
    expect(missingBackfillEnv({ DATABASE_URL: "postgres://x", NEXTAUTH_SECRET: " " })).toEqual(["NEXTAUTH_SECRET"]);
    expect(missingBackfillEnv({ DATABASE_URL: "postgres://x", NEXTAUTH_SECRET: "s" })).toEqual([]);
  });

  it("prints an error as its kind and Prisma's code, never its message with the database's address", () => {
    const unreachable = Object.assign(
      new Error("Can't reach database server at `db.internal.example:5432`"),
      { name: "PrismaClientInitializationError", code: "P1001" }
    );

    expect(backfillErrorText(unreachable)).toBe("PrismaClientInitializationError (P1001)");
    expect(backfillErrorText(new Error("postgres://user:pass@db.internal.example/app"))).toBe("Error");
    expect(backfillErrorText(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toBe("Error");
    expect(backfillErrorText("db.internal.example")).toBe("Error");
  });

  it("prints counts only", () => {
    const counts: BackfillCounts = {
      notifications: 1200,
      dms: 340,
      stopWords: 3,
      startWords: 1,
      people: 2,
      contacts: 1,
      recordsOnly: 1,
      alreadyStopped: 0,
      liftedByOwner: 0,
      unknownAccounts: 4,
    };

    const dry = formatBackfillCounts(counts, false);
    expect(dry[0]).toContain(`last ${BACKFILL_DAYS} days (dry run, nothing written)`);
    expect(dry).toContain("  stop words: 3, start words: 1");
    expect(dry).toContain("  contacts that would get the stop: 1");
    expect(formatBackfillCounts(counts, true)).toContain("  contacts that got the stop: 1");
    for (const line of dry) expect(line).toMatch(/^[ A-Za-z0-9,:()-]+$/);
    expect(BACKFILL_DAYS).toBe(30);
    expect(BACKFILL_BATCH).toBe(200);
  });
});
