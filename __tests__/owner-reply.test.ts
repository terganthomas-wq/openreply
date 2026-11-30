/**
 * B5 (Meta submission plan, part B): telling the owner's reply by hand from
 * the app's own messages (lib/conversation/owner-reply.ts), as the worker's
 * process-echo job does it, and what the workspace's setting makes of it.
 *
 * The database is a mock, Redis is in memory (FakeRedis). Nothing here calls
 * Meta: the mock of its client has no functions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, state } = vi.hoisted(() => ({
  mockPrisma: {
    instagramAccount: { findUnique: vi.fn() },
    contact: { findFirst: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  state: { redis: null as unknown },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => state.redis,
  getDMQueue: () => ({ add: vi.fn(), remove: vi.fn() }),
}));
vi.mock("@/lib/meta/client", () => ({
  MetaApiError: class MetaApiError extends Error {},
  RateLimitError: class RateLimitError extends Error {},
  TokenExpiredError: class TokenExpiredError extends Error {},
}));

import {
  AUTOMATIC_ANSWER_LEAD_MS,
  AUTOMATIC_ANSWER_WINDOW_MS,
  echoJobId,
  handleEcho,
  isAutomaticAnswer,
  ownAppIds,
} from "../lib/conversation/owner-reply";
import { controlsPrefill, type ConversationControls } from "../lib/conversation/controls";
import { ownSendKey, unsureSendKey } from "../lib/instagram/own-sends";
import type { ProcessEchoJob } from "../lib/queue/client";
import { FakeRedis } from "./helpers/fake-redis";

const NOW = Date.parse("2026-11-27T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ECHO_AT = NOW - 90_000;
let redis: FakeRedis;

const echo = (data: Partial<ProcessEchoJob> = {}): ProcessEchoJob => ({
  instagramAccountId: "ig_1",
  recipientId: "person_1",
  mid: "mid_by_hand",
  echoAt: ECHO_AT,
  appId: "absent",
  ...data,
});

const controls = (mode: ConversationControls["ownerReply"]["mode"], pauseHours = 6): ConversationControls => ({
  ...controlsPrefill("de"),
  ownerReply: { mode, pauseHours },
});

function account(conversationControls: unknown, provider = "META") {
  mockPrisma.instagramAccount.findUnique.mockResolvedValue({
    id: "account_1",
    workspaceId: "workspace_1",
    provider,
    workspace: { conversationControls },
  });
}

function contact(state: Record<string, unknown> = {}) {
  const row = {
    id: "contact_1",
    username: "reader",
    lastInteractionAt: new Date(ECHO_AT - HOUR),
    automationPausedUntil: null,
    automationPauseReason: null,
    automationStoppedAt: null,
    ...state,
  };
  mockPrisma.contact.findFirst.mockResolvedValue(row);
  mockPrisma.contact.findUnique.mockResolvedValue(row);
  return row;
}

function events() {
  return mockPrisma.operationalEvent.create.mock.calls.map(
    ([args]) => (args as { data: { level: string; message: string; payload: Record<string, unknown> } }).data
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("DEFAULT_LOCALE", "de");
  redis = new FakeRedis();
  state.redis = redis;
  mockPrisma.instagramAccount.findUnique.mockReset();
  mockPrisma.contact.findFirst.mockReset();
  mockPrisma.contact.findUnique.mockReset();
  mockPrisma.contact.updateMany.mockReset().mockResolvedValue({ count: 1 });
  mockPrisma.operationalEvent.create.mockReset().mockResolvedValue({});
  account(controls("pause"));
  contact();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("the app's own sends", () => {
  it("are not counted when the message's id is registered by now", async () => {
    await redis.set(ownSendKey("mid_by_hand"), "1", "PX", 6 * HOUR);

    expect(await handleEcho(echo(), { now: NOW })).toBe("own-send");
    expect(mockPrisma.instagramAccount.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.contact.updateMany).not.toHaveBeenCalled();
  });

  it("are not counted near a send with an unknown outcome to the same person", async () => {
    const marker = (at: number) =>
      redis.pipeline().zadd(unsureSendKey("ig_1", "person_1"), at, `m_${at}`).exec();

    // 3 minutes before the echo up to 5 seconds after it.
    await marker(ECHO_AT - 2 * MINUTE);
    expect(await handleEcho(echo(), { now: NOW })).toBe("own-send");

    redis.sortedSets.clear();
    await marker(ECHO_AT + 4_000);
    expect(await handleEcho(echo(), { now: NOW })).toBe("own-send");
    expect(mockPrisma.contact.updateMany).not.toHaveBeenCalled();
  });

  it("do not keep back a reply by hand well after such a send", async () => {
    await redis.pipeline().zadd(unsureSendKey("ig_1", "person_1"), ECHO_AT - 4 * MINUTE, "old").exec();
    await redis.pipeline().zadd(unsureSendKey("ig_1", "person_2"), ECHO_AT, "other person").exec();

    expect(await handleEcho(echo(), { now: NOW })).toBe("paused");
  });
});

describe("a reply by hand", () => {
  it("pauses the person with pausing switched on, for the workspace's hours from the echo", async () => {
    expect(await handleEcho(echo(), { now: NOW })).toBe("paused");

    expect(mockPrisma.contact.updateMany).toHaveBeenCalledWith({
      where: { id: "contact_1", automationPausedUntil: null, automationPauseReason: null },
      data: { automationPausedUntil: new Date(ECHO_AT + 6 * HOUR), automationPauseReason: "OWNER_REPLIED" },
    });
    const [event] = events();
    expect(event.level).toBe("INFO");
    expect(event.payload).toMatchObject({ kind: "owner-reply-pause", userId: "person_1", contactId: "contact_1" });
    expect(event.message).toContain("You replied by hand");
    expect(event.message).not.toContain("reader");
  });

  it("never shortens a longer pause, and keeps a hand-off a hand-off", async () => {
    const until = new Date(ECHO_AT + 72 * HOUR);
    contact({ automationPausedUntil: until, automationPauseReason: "HUMAN_REQUESTED" });

    expect(await handleEcho(echo(), { now: NOW })).toBe("paused");

    expect(mockPrisma.contact.updateMany).not.toHaveBeenCalled();
    expect(events()[0].payload).toMatchObject({ reason: "HUMAN_REQUESTED", until: until.toISOString() });
  });

  it("extends a shorter running pause and keeps its reason", async () => {
    contact({ automationPausedUntil: new Date(ECHO_AT + HOUR), automationPauseReason: "HUMAN_REQUESTED" });

    await handleEcho(echo(), { now: NOW });

    expect(mockPrisma.contact.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { automationPausedUntil: new Date(ECHO_AT + 6 * HOUR), automationPauseReason: "HUMAN_REQUESTED" },
      })
    );
  });

  it("is only logged while pausing is not switched on (nothing saved: observe)", async () => {
    account(null);

    expect(await handleEcho(echo(), { now: NOW })).toBe("observed");

    expect(mockPrisma.contact.updateMany).not.toHaveBeenCalled();
    expect(events().map((event) => event.payload.kind)).toEqual(["owner-reply-observed"]);
    // The built-in pause would be 6 hours (plan question Q3).
    expect(events()[0].payload.until).toBe(new Date(ECHO_AT + 6 * HOUR).toISOString());
  });

  it("does nothing when the workspace switched it off", async () => {
    account(controls("off"));

    expect(await handleEcho(echo(), { now: NOW })).toBe("off");
    expect(mockPrisma.contact.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.operationalEvent.create).not.toHaveBeenCalled();
  });

  it("is taken for an automatic answer within 10 seconds after the person's own message", async () => {
    contact({ lastInteractionAt: new Date(ECHO_AT - 4_000) });

    expect(await handleEcho(echo(), { now: NOW })).toBe("automatic");

    expect(mockPrisma.contact.updateMany).not.toHaveBeenCalled();
    expect(events().map((event) => event.payload.kind)).toEqual(["owner-reply-automatic"]);
    expect(isAutomaticAnswer(new Date(ECHO_AT - AUTOMATIC_ANSWER_WINDOW_MS), ECHO_AT)).toBe(false);
    expect(isAutomaticAnswer(null, ECHO_AT)).toBe(false);
  });

  // S9-C2 (R6K3): the echo carries Meta's time, the person's message the
  // time the webhook route queued it, which comes a little later.
  it("is taken for an automatic answer up to 5 seconds before the person's message as recorded", async () => {
    contact({ lastInteractionAt: new Date(ECHO_AT + 1_200) });

    expect(await handleEcho(echo(), { now: NOW })).toBe("automatic");

    expect(mockPrisma.contact.updateMany).not.toHaveBeenCalled();
    expect(events().map((event) => event.payload.kind)).toEqual(["owner-reply-automatic"]);
    expect(isAutomaticAnswer(new Date(ECHO_AT + 1_000), ECHO_AT)).toBe(true);
    expect(isAutomaticAnswer(new Date(ECHO_AT + AUTOMATIC_ANSWER_LEAD_MS), ECHO_AT)).toBe(true);
    expect(isAutomaticAnswer(new Date(ECHO_AT + AUTOMATIC_ANSWER_LEAD_MS + 1), ECHO_AT)).toBe(false);
  });

  it("is still a reply by hand 20 seconds before the person's next message", async () => {
    contact({ lastInteractionAt: new Date(ECHO_AT + 20_000) });

    expect(await handleEcho(echo(), { now: NOW })).toBe("paused");

    expect(mockPrisma.contact.updateMany).toHaveBeenCalledTimes(1);
    expect(events().map((event) => event.payload.kind)).toEqual(["owner-reply-pause"]);
  });

  it("ends for someone without a contact: nothing is created or logged (plan S7 amendment F)", async () => {
    mockPrisma.contact.findFirst.mockResolvedValue(null);

    expect(await handleEcho(echo(), { now: NOW })).toBe("no-contact");

    expect(mockPrisma.contact.findFirst).toHaveBeenCalledWith({
      where: { workspaceId: "workspace_1", instagramAccountId: "account_1", igsid: "person_1" },
      select: expect.anything(),
    });
    expect(mockPrisma.contact.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.operationalEvent.create).not.toHaveBeenCalled();
  });

  it("is not looked for on a Zernio account or an account the app does not know", async () => {
    account(controls("pause"), "ZERNIO");
    expect(await handleEcho(echo(), { now: NOW })).toBe("off");

    mockPrisma.instagramAccount.findUnique.mockResolvedValue(null);
    expect(await handleEcho(echo(), { now: NOW })).toBe("off");
    expect(mockPrisma.contact.findFirst).not.toHaveBeenCalled();
  });

  it("pauses nobody on a guess: a Redis error fails the job, which BullMQ tries again", async () => {
    state.redis = { get: () => Promise.reject(new Error("Redis is down")) };

    await expect(handleEcho(echo(), { now: NOW })).rejects.toThrow("Redis is down");
    expect(mockPrisma.contact.updateMany).not.toHaveBeenCalled();
  });
});

describe("the echo's job and this app's ids", () => {
  it("has one id per message, without a colon", () => {
    expect(echoJobId("ig_1", "aWdf:mid/1")).toBe(`echo_ig_1_${Buffer.from("aWdf:mid/1").toString("base64url")}`);
    expect(echoJobId("ig_1", "aWdf:mid/1")).not.toContain(":");
  });

  it("knows this app by its Meta and Instagram app ids", () => {
    expect(ownAppIds({ META_APP_ID: " 111 ", INSTAGRAM_APP_ID: "222" })).toEqual(["111", "222"]);
    expect(ownAppIds({})).toEqual([]);
  });
});
