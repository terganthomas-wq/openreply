/**
 * B6 (Meta submission plan, part B): unsent messages, the pure parts and the
 * marker. What a stored notification keeps of an unsent message, how the
 * deletion is read, which jobs could still answer it, and which clean-up
 * errors make Meta deliver the deletion again. The route and the worker are
 * covered in process-webhook.test.ts and dm-worker.test.ts, the queries in
 * unsent.db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { state, db, queue } = vi.hoisted(() => ({
  state: { redis: null as unknown },
  db: {
    dmLog: { updateMany: vi.fn() },
    webhookEvent: { findMany: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn() },
    contact: { findUnique: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  queue: { getJob: vi.fn(), remove: vi.fn() },
}));

vi.mock("@/lib/db/client", () => ({ prisma: db }));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => state.redis,
  getDMQueue: () => queue,
}));

import {
  errorClassAndCode,
  isMarkedUnsent,
  isTransientCleanupError,
  markedUnsentMids,
  messageJobId,
  redactMessageInPayload,
  removeUnsentCopies,
  unsentJobIds,
  unsentMarkerKey,
  unsentMidsIn,
  UnsentRedisTimeoutError,
} from "../lib/conversation/unsent";
import {
  inboundMessagingAccountIds,
  parseMessageEvents,
  parseMessageSenderEvents,
  parseUnsentMessages,
} from "../lib/meta/webhook";
import { FakeRedis } from "./helpers/fake-redis";

type Payload = Parameters<typeof parseUnsentMessages>[0];

const ACCOUNT = "ig_456";
const PERSON = "person_1";
const MID = "aWdfZAG1faWQ6MTIzNDU2Nzg5";

function payloadOf(
  messaging: unknown[] = [],
  standby: unknown[] = []
): Payload {
  return {
    object: "instagram",
    entry: [
      {
        id: ACCOUNT,
        time: 1_770_000_000_000,
        ...(messaging.length ? { messaging } : {}),
        ...(standby.length ? { standby } : {}),
      },
    ],
  } as Payload;
}

const fromPerson = (message: Record<string, unknown>, sender = PERSON) => ({
  sender: { id: sender },
  recipient: { id: ACCOUNT },
  timestamp: 1_770_000_000_000,
  message,
});

beforeEach(() => {
  state.redis = new FakeRedis();
  db.dmLog.updateMany.mockReset().mockResolvedValue({ count: 0 });
  db.webhookEvent.findMany.mockReset().mockResolvedValue([]);
  db.webhookEvent.updateMany.mockReset().mockResolvedValue({ count: 1 });
  db.webhookEvent.findUnique.mockReset().mockResolvedValue(null);
  db.contact.findUnique.mockReset().mockResolvedValue(null);
  db.operationalEvent.create.mockReset().mockResolvedValue({});
  queue.getJob.mockReset().mockResolvedValue(undefined);
  queue.remove.mockReset().mockResolvedValue(1);
});

/** An error reply of Redis as ioredis reports it: a ReplyError without a code. */
function replyError(message: string): Error {
  return Object.assign(new Error(message), { name: "ReplyError" });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("redactMessageInPayload", () => {
  it("keeps only the id of an unsent DM in messaging, and the item itself", () => {
    const payload = payloadOf([fromPerson({ mid: MID, text: "Mein Geheimnis" })]);

    expect(redactMessageInPayload(payload, new Set([MID]))).toEqual(
      payloadOf([
        { ...fromPerson({ mid: MID }), message: { mid: MID, redacted: true } },
      ])
    );
  });

  it("does the same in standby, where another app receives the conversation", () => {
    const payload = payloadOf([], [fromPerson({ mid: MID, text: "stop" })]);

    const redacted = redactMessageInPayload(payload, new Set([MID]));

    expect(redacted?.entry[0].standby?.[0].message).toEqual({ mid: MID, redacted: true });
  });

  it("changes only the unsent message: other DMs, taps, reads and reactions stay", () => {
    const tap = {
      sender: { id: PERSON },
      recipient: { id: ACCOUNT },
      postback: { mid: "tap_1", title: "Ja, schick ihn mir", payload: "reveal:campaign_1:open" },
    };
    const read = { sender: { id: PERSON }, recipient: { id: ACCOUNT }, read: { mid: MID } };
    const reaction = {
      sender: { id: PERSON },
      recipient: { id: ACCOUNT },
      reaction: { mid: MID, action: "react", emoji: "❤️" },
    };
    const other = fromPerson({ mid: "mid_other", text: "LINK" });
    const payload = payloadOf(
      [tap, fromPerson({ mid: MID, text: "weg damit" }), other, read, reaction],
      [fromPerson({ mid: "mid_standby", text: "hallo" })]
    );
    const before = structuredClone(payload);

    const redacted = redactMessageInPayload(payload, new Set([MID]));

    expect(redacted?.entry[0].messaging).toEqual([
      tap,
      { ...fromPerson({ mid: MID }), message: { mid: MID, redacted: true } },
      other,
      read,
      reaction,
    ]);
    expect(redacted?.entry[0].standby).toEqual(before.entry[0].standby);
    // The stored payload it came from is not changed in place.
    expect(payload).toEqual(before);
  });

  it("keeps Meta's flags and removes every kind of content", () => {
    const payload = payloadOf([
      {
        sender: { id: ACCOUNT },
        recipient: { id: PERSON },
        message: { mid: "mid_echo", text: "Hier ist dein Link", is_echo: true },
      },
      fromPerson({ mid: "mid_unsupported", text: "?", is_unsupported: true }),
      fromPerson({
        mid: "mid_story",
        text: "Wow",
        reply_to: { story: { id: "story_1", url: "https://example.com/story.jpg" } },
      }),
      fromPerson({ mid: "mid_photo", attachments: [{ type: "image", payload: { url: "https://example.com/a.jpg" } }] }),
      fromPerson({ mid: "mid_quick", text: "Ja", quick_reply: { payload: "YES" } }),
    ]);

    const redacted = redactMessageInPayload(
      payload,
      new Set(["mid_echo", "mid_unsupported", "mid_story", "mid_photo", "mid_quick"])
    );

    expect(redacted?.entry[0].messaging?.map((item) => item.message)).toEqual([
      { mid: "mid_echo", is_echo: true, redacted: true },
      { mid: "mid_unsupported", is_unsupported: true, redacted: true },
      { mid: "mid_story", redacted: true },
      { mid: "mid_photo", redacted: true },
      { mid: "mid_quick", redacted: true },
    ]);
  });

  it("is null when nothing changes", () => {
    const deletion = payloadOf([fromPerson({ mid: MID, is_deleted: true })]);
    const done = redactMessageInPayload(payloadOf([fromPerson({ mid: MID, text: "x" })]), new Set([MID]));

    // The deletion itself holds nothing but the id and the flag.
    expect(redactMessageInPayload(deletion, new Set([MID]))).toBeNull();
    // Redacted before: a second clean-up writes nothing.
    expect(redactMessageInPayload(done, new Set([MID]))).toBeNull();
    // Another mid, no mid at all, an emptied payload, nothing to look for.
    expect(redactMessageInPayload(payloadOf([fromPerson({ mid: "other", text: "x" })]), new Set([MID]))).toBeNull();
    expect(redactMessageInPayload({}, new Set([MID]))).toBeNull();
    expect(redactMessageInPayload(payloadOf([fromPerson({ mid: MID, text: "x" })]), new Set())).toBeNull();
  });

  it("leaves a redacted message counted for the messaging silence, but answered and recorded by nothing", () => {
    const redacted = redactMessageInPayload(
      payloadOf([fromPerson({ mid: MID, text: "LINK" })]),
      new Set([MID])
    )!;

    expect(inboundMessagingAccountIds(redacted)).toEqual([ACCOUNT]);
    expect(parseMessageEvents(redacted)).toEqual([]);
    expect(parseMessageSenderEvents(redacted)).toEqual([]);
  });
});

describe("parseUnsentMessages", () => {
  it("reads every unsent message in messaging and standby, whoever sent it, once", () => {
    const payload = payloadOf(
      [
        fromPerson({ mid: MID, is_deleted: true }),
        fromPerson({ mid: MID, is_deleted: true }),
        { sender: { id: ACCOUNT }, recipient: { id: PERSON }, message: { mid: "mid_own", is_deleted: true, is_echo: true } },
        fromPerson({ mid: "mid_text", text: "hallo" }),
        fromPerson({ mid: "mid_not", is_deleted: false }),
        fromPerson({ is_deleted: true }),
        { recipient: { id: ACCOUNT }, message: { mid: "mid_no_sender", is_deleted: true } },
      ],
      [fromPerson({ mid: "mid_standby", is_deleted: true })]
    );

    expect(parseUnsentMessages(payload)).toEqual([
      { instagramAccountId: ACCOUNT, senderId: PERSON, mid: MID },
      { instagramAccountId: ACCOUNT, senderId: ACCOUNT, mid: "mid_own" },
      { instagramAccountId: ACCOUNT, senderId: "", mid: "mid_no_sender" },
      { instagramAccountId: ACCOUNT, senderId: PERSON, mid: "mid_standby" },
    ]);
  });

  it("reads nothing from another object, a comment or a payload without entries", () => {
    expect(
      parseUnsentMessages({ ...payloadOf([fromPerson({ mid: MID, is_deleted: true })]), object: "page" })
    ).toEqual([]);
    expect(
      parseUnsentMessages({
        object: "instagram",
        entry: [{ id: ACCOUNT, time: 1, changes: [{ field: "comments", value: { id: "c_1", text: "LINK" } }] }],
      } as Payload)
    ).toEqual([]);
    expect(parseUnsentMessages({ object: "instagram" } as Payload)).toEqual([]);
  });
});

describe("the jobs that could still answer an unsent DM", () => {
  it("are its own, its 12 copies for an account pause, 3 held for the person's pause and a reply-word job, in BullMQ's alphabet", () => {
    const mid = "mid:with/odd+chars==";
    const encoded = Buffer.from(mid).toString("base64url");

    const ids = unsentJobIds(ACCOUNT, mid);

    expect(ids.base).toBe(`message_${ACCOUNT}_${encoded}`);
    expect(messageJobId(ACCOUNT, mid)).toBe(ids.base);
    expect(ids.copies).toEqual(
      Array.from({ length: 12 }, (_, i) => `message_${ACCOUNT}_${encoded}_pause_${i + 1}`)
    );
    expect(ids.replyWord).toBe(`replyword_${ACCOUNT}_${encoded}`);
    // B5: its copies held for the person's pause.
    expect(ids.held).toEqual([1, 2, 3].map((n) => `message_${ACCOUNT}_${encoded}_held_${n}`));
    for (const id of [ids.base, ...ids.copies, ...ids.held, ids.replyWord]) expect(id).not.toContain(":");
  });
});

describe("the unsent marker", () => {
  it("is keyed by a hash of the mid, never the mid itself", () => {
    const key = unsentMarkerKey(MID);

    expect(key).toMatch(/^own:unsent:[0-9a-f]{32}$/);
    expect(key).not.toContain(MID);
    expect(unsentMarkerKey(MID)).toBe(key);
    expect(unsentMarkerKey("mid_other")).not.toBe(key);
  });

  it("tells marked messages apart with one MGET", async () => {
    const redis = state.redis as FakeRedis;
    await redis.set(unsentMarkerKey(MID), "1", "PX", 1000);

    expect(await isMarkedUnsent(MID)).toBe(true);
    expect(await isMarkedUnsent("mid_other")).toBe(false);
    expect(await isMarkedUnsent(undefined)).toBe(false);
    redis.commands.length = 0;
    expect(await markedUnsentMids([MID, "mid_other", MID])).toEqual(new Set([MID]));
    expect(redis.commands).toEqual([
      `MGET ${unsentMarkerKey(MID)} ${unsentMarkerKey("mid_other")}`,
    ]);
    expect(await markedUnsentMids([])).toEqual(new Set());
  });

  it("counts as not set when Redis fails or does not answer within 3 seconds", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    state.redis = {
      get: () => Promise.reject(new Error("connect ECONNREFUSED")),
      mget: () => Promise.reject(new Error("connect ECONNREFUSED")),
    };
    expect(await isMarkedUnsent(MID)).toBe(false);
    expect(await markedUnsentMids([MID])).toEqual(new Set());

    vi.useFakeTimers();
    state.redis = { get: () => new Promise(() => {}), mget: () => new Promise(() => {}) };
    const marked = isMarkedUnsent(MID);
    const many = markedUnsentMids([MID]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await marked).toBe(false);
    expect(await many).toEqual(new Set());
  });

  it("makes the route store a late original without its content, and a deletion in the same delivery too", async () => {
    const redis = state.redis as FakeRedis;
    await redis.set(unsentMarkerKey("mid_late"), "1", "PX", 1000);
    const payload = payloadOf([
      fromPerson({ mid: "mid_late", text: "LINK" }),
      fromPerson({ mid: "mid_same", text: "LINK" }),
      fromPerson({ mid: "mid_same", is_deleted: true }),
      fromPerson({ mid: "mid_kept", text: "LINK" }),
    ]);
    redis.commands.length = 0;

    expect(await unsentMidsIn(payload)).toEqual(new Set(["mid_late", "mid_same"]));
    // One MGET, only for the messages no deletion in the payload names.
    expect(redis.commands).toEqual([
      `MGET ${unsentMarkerKey("mid_late")} ${unsentMarkerKey("mid_kept")}`,
    ]);
  });

  it("costs no Redis command for a payload without a message that holds content", async () => {
    const redis = state.redis as FakeRedis;
    for (const payload of [
      payloadOf([{ sender: { id: PERSON }, recipient: { id: ACCOUNT }, read: { watermark: 1 } }]),
      payloadOf([fromPerson({ mid: MID, is_deleted: true })]),
      payloadOf([{ sender: { id: PERSON }, recipient: { id: ACCOUNT }, postback: { payload: "reveal:c:open" } }]),
    ]) {
      expect(await unsentMidsIn(payload)).toEqual(new Set());
    }
    expect(redis.commands).toEqual([]);
  });
});

describe("which clean-up errors make Meta deliver the deletion again", () => {
  function withCode(code: string, name = "PrismaClientKnownRequestError") {
    return Object.assign(new Error("Can't reach the server at db.internal:5432"), { name, code });
  }

  it("the database or Redis being briefly away", () => {
    for (const code of ["P1001", "P1002", "P1008", "P1017", "P2024", "P2037"]) {
      expect(isTransientCleanupError(withCode(code)), code).toBe(true);
    }
    expect(
      isTransientCleanupError(
        Object.assign(new Error("init"), { name: "PrismaClientInitializationError", errorCode: "P1001" })
      )
    ).toBe(true);
    for (const code of ["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EPIPE"]) {
      expect(isTransientCleanupError(withCode(code, "Error")), code).toBe(true);
    }
    expect(isTransientCleanupError(new Error("Connection is closed."))).toBe(true);
    expect(isTransientCleanupError(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isTransientCleanupError(Object.assign(new Error("x"), { name: "MaxRetriesPerRequestError" }))).toBe(true);
    expect(isTransientCleanupError(new UnsentRedisTimeoutError())).toBe(true);
    expect(isTransientCleanupError(new Error("wrapped", { cause: withCode("ECONNRESET", "Error") }))).toBe(true);
  });

  // S9-C4 (R5L1): Redis Free is 30 MB with noeviction, so a full Redis
  // answers every write with OOM until a key expires.
  it("a Redis error reply that passes: full, read-only, loading, busy, a failover", () => {
    for (const reply of [
      "OOM command not allowed when used memory > 'maxmemory'.",
      "READONLY You can't write against a read only replica.",
      "LOADING Redis is loading the dataset in memory",
      "BUSY Redis is busy running a script. You can only call SCRIPT KILL or SHUTDOWN NOSAVE.",
      "TRYAGAIN Multiple keys request during rehashing of slot",
      "MASTERDOWN Link with MASTER is down and replica-serve-stale-data is set to 'no'.",
      "CLUSTERDOWN The cluster is down",
      "MISCONF Redis is configured to save RDB snapshots, but it's currently unable to persist to disk.",
    ]) {
      expect(isTransientCleanupError(replyError(reply)), reply).toBe(true);
    }
    expect(isTransientCleanupError(new Error("wrapped", { cause: replyError("OOM command not allowed") }))).toBe(true);
    // Only as Redis's reply, and only as its first word.
    expect(isTransientCleanupError(new Error("OOM command not allowed"))).toBe(false);
    expect(isTransientCleanupError(replyError("ERR unknown command 'OOM'"))).toBe(false);
    expect(isTransientCleanupError(replyError("OOMPH"))).toBe(false);
  });

  it("not an error that would come back on every delivery", () => {
    expect(isTransientCleanupError(withCode("P2025"))).toBe(false);
    expect(isTransientCleanupError(withCode("P2002"))).toBe(false);
    expect(isTransientCleanupError(new TypeError("x is undefined"))).toBe(false);
    expect(
      isTransientCleanupError(Object.assign(new Error("WRONGTYPE Operation"), { name: "ReplyError" }))
    ).toBe(false);
    expect(isTransientCleanupError("boom")).toBe(false);
    expect(isTransientCleanupError(null)).toBe(false);
  });

  it("are named by class and code only, never by their message", () => {
    expect(errorClassAndCode(withCode("P2025"))).toBe("PrismaClientKnownRequestError P2025");
    expect(errorClassAndCode(new TypeError("the text of a DM"))).toBe("TypeError");
    expect(errorClassAndCode(Object.assign(new Error("x"), { code: "not a code!" }))).toBe("Error");
    expect(errorClassAndCode("boom")).toBe("string");
    expect(errorClassAndCode(withCode("P1001"))).not.toContain("db.internal");
  });
});

// S9-C4 (R5L1): the database steps need no Redis, so a failing Redis step no
// longer skips them; its error is thrown afterwards, and the route answers
// 500 for one that passes, so Meta delivers the deletion again.
describe("a clean-up whose Redis steps fail", () => {
  const account = { id: "account_row_1", instagramId: ACCOUNT, workspaceId: "workspace_1" };
  const NOW = new Date("2026-11-27T12:00:00.000Z");
  const stored = payloadOf([fromPerson({ mid: MID, text: "LINK, meine Nummer ist geheim" })]);

  it("still removes the text from the DM log and the stored notifications, then throws the Redis error", async () => {
    const full = replyError("OOM command not allowed when used memory > 'maxmemory'.");
    state.redis = Object.assign(new FakeRedis(), { set: () => Promise.reject(full) });
    db.dmLog.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 2 });
    db.webhookEvent.findMany.mockResolvedValueOnce([{ id: "row_original", payload: stored }]);

    await expect(removeUnsentCopies({ account, senderId: PERSON, mid: MID, now: NOW })).rejects.toBe(full);

    // The job step ran too, and both database steps.
    expect(queue.getJob).toHaveBeenCalledTimes(17);
    expect(db.dmLog.updateMany).toHaveBeenCalledTimes(2);
    expect(db.webhookEvent.updateMany).toHaveBeenCalledTimes(1);
    const [write] = db.webhookEvent.updateMany.mock.calls[0];
    expect(write.data.payload.entry[0].messaging[0].message).toEqual({ mid: MID, redacted: true });
    // The event of step 5 waits for the run that sets the marker.
    expect(db.operationalEvent.create).not.toHaveBeenCalled();
    expect(isTransientCleanupError(full)).toBe(true);
  });

  it("does the same when only the job step fails, and throws the first Redis error", async () => {
    const busy = replyError("BUSY Redis is busy running a script.");
    queue.getJob.mockRejectedValue(busy);

    await expect(removeUnsentCopies({ account, senderId: PERSON, mid: MID, now: NOW })).rejects.toBe(busy);

    expect((state.redis as FakeRedis).commands).toContain(`SET ${unsentMarkerKey(MID)} 1 PX ${7 * 24 * 60 * 60_000} NX`);
    expect(db.dmLog.updateMany).toHaveBeenCalledTimes(2);
    expect(db.webhookEvent.findMany).toHaveBeenCalledTimes(1);

    const full = replyError("OOM command not allowed when used memory > 'maxmemory'.");
    state.redis = Object.assign(new FakeRedis(), { set: () => Promise.reject(full) });
    await expect(removeUnsentCopies({ account, senderId: PERSON, mid: MID, now: NOW })).rejects.toBe(full);
  });

  it("throws the database's own error as before when a database step fails", async () => {
    const unreachable = Object.assign(new Error("Can't reach database server"), { code: "P1001" });
    state.redis = Object.assign(new FakeRedis(), {
      set: () => Promise.reject(replyError("OOM command not allowed")),
    });
    db.dmLog.updateMany.mockRejectedValueOnce(unreachable);

    await expect(removeUnsentCopies({ account, senderId: PERSON, mid: MID, now: NOW })).rejects.toBe(unreachable);
    expect(db.webhookEvent.findMany).not.toHaveBeenCalled();
  });
});
