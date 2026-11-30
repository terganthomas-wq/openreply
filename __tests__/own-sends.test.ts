/**
 * B5 (Meta submission plan, part B): the register of the app's own sends
 * (lib/instagram/own-sends.ts), written by lib/instagram/send-messages.ts, so
 * the echo of a message the app sent is never taken for a reply by hand.
 *
 * Meta is a mock, Redis is in memory (FakeRedis).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { meta, zernio, state } = vi.hoisted(() => {
  class MetaApiError extends Error {
    code: number;
    constructor(code: number, message: string) {
      super(message);
      this.code = code;
      this.name = "MetaApiError";
    }
  }
  class RateLimitError extends MetaApiError {
    constructor(message: string) {
      super(4, message);
      this.name = "RateLimitError";
    }
  }
  class TokenExpiredError extends MetaApiError {
    constructor(message: string) {
      super(190, message);
      this.name = "TokenExpiredError";
    }
  }
  return {
    meta: {
      MetaApiError,
      RateLimitError,
      TokenExpiredError,
      sendDirectMessage: vi.fn(),
      sendDirectMessageWithButton: vi.fn(),
      sendDirectMessageWithLinkButton: vi.fn(),
      sendDirectMessageWithCard: vi.fn(),
      sendPrivateReply: vi.fn(),
      sendPrivateReplyWithButton: vi.fn(),
      sendPrivateReplyWithLinkButton: vi.fn(),
      sendCommentReply: vi.fn(),
    },
    zernio: { zernioRequest: vi.fn() },
    state: { redis: null as unknown },
  };
});

vi.mock("@/lib/meta/client", () => meta);
vi.mock("@/lib/zernio/client", () => ({
  zernioRequest: zernio.zernioRequest,
  ZernioApiError: class ZernioApiError extends Error {
    code = 500;
  },
  ZernioDeliveryUnconfirmedError: class ZernioDeliveryUnconfirmedError extends Error {},
}));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => state.redis }));

import {
  sendDirectMessage,
  sendDirectMessageWithCard,
  sendPrivateReply,
  sendPrivateReplyWithButton,
} from "../lib/instagram/send-messages";
import {
  isOwnSend,
  OWN_SEND_TTL_MS,
  OWN_SEND_WRITE_TIMEOUT_MS,
  ownSendKey,
  unsureSendKey,
  unsureSendNear,
  UNSURE_SEND_TTL_MS,
} from "../lib/instagram/own-sends";
import { FakeRedis } from "./helpers/fake-redis";

const NOW = Date.parse("2026-11-27T12:00:00.000Z");
const META = { provider: "META" as const, accessToken: "token", instagramId: "ig_1", unifiedLogin: false };
const ZERNIO = { provider: "ZERNIO" as const, apiKey: "key", accountId: "acc", instagramId: "ig_1" };
let redis: FakeRedis;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("REDIS_URL", "redis://register.test:6379");
  redis = new FakeRedis();
  state.redis = redis;
  for (const fn of Object.values(meta)) if (typeof fn === "function" && "mockReset" in fn) fn.mockReset();
  meta.sendDirectMessage.mockResolvedValue({ recipient_id: "person_1", message_id: "mid_sent" });
  meta.sendPrivateReply.mockResolvedValue({ recipient_id: "person_1", message_id: "mid_reply" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("after a send Meta accepted", () => {
  it("notes the message's id for 6 hours, as a digest", async () => {
    const result = await sendDirectMessage({
      context: META,
      instagramAccountId: "ig_1",
      userId: "person_1",
      message: "Hier ist dein Link",
    });

    expect(result).toEqual({ recipient_id: "person_1", message_id: "mid_sent" });
    expect(redis.pttl(ownSendKey("mid_sent"))).toBe(OWN_SEND_TTL_MS);
    expect(ownSendKey("mid_sent")).toMatch(/^own:mid:[0-9a-f]{32}$/);
    expect(ownSendKey("mid_sent")).not.toContain("mid_sent");
    expect(await isOwnSend("mid_sent")).toBe(true);
    expect(await isOwnSend("mid_other")).toBe(false);
  });

  it("notes a private reply and a card the same way", async () => {
    meta.sendDirectMessageWithCard.mockResolvedValue({ recipient_id: "person_1", message_id: "mid_card" });

    await sendPrivateReply({ context: META, instagramAccountId: "ig_1", commentId: "c_1", message: "Hi" });
    await sendDirectMessageWithCard({
      context: META,
      instagramAccountId: "ig_1",
      userId: "person_1",
      card: { title: "Guide", button: { title: "Holen", url: "https://example.test" } },
    });

    expect(await isOwnSend("mid_reply")).toBe(true);
    expect(await isOwnSend("mid_card")).toBe(true);
  });
});

describe("after a send whose outcome is unknown", () => {
  it("notes the time of the send to the person for 10 minutes, and the send fails as before", async () => {
    const unknown = new Error("socket hang up");
    meta.sendDirectMessage.mockRejectedValue(unknown);

    await expect(
      sendDirectMessage({ context: META, instagramAccountId: "ig_1", userId: "person_1", message: "Hi" })
    ).rejects.toBe(unknown);

    const marker = redis.sortedSets.get(unsureSendKey("ig_1", "person_1"));
    expect([...(marker?.members.values() ?? [])]).toEqual([NOW]);
    expect(marker?.expiresAt).toBe(NOW + UNSURE_SEND_TTL_MS);
    expect(await unsureSendNear("ig_1", "person_1", NOW + 2 * 60_000)).toBe(true);
    // From 5 seconds before the send to 3 minutes after it.
    expect(await unsureSendNear("ig_1", "person_1", NOW - 6_000)).toBe(false);
    expect(await unsureSendNear("ig_1", "person_1", NOW + 4 * 60_000)).toBe(false);
    expect(await unsureSendNear("ig_1", "person_2", NOW)).toBe(false);
  });

  // S9-C1 (R6K2, R6L2): Meta may create the message and answer with an
  // error much later; the echo carries the time Meta created it.
  it.each([
    ["30 seconds after the send started", 30_000],
    ["20 seconds after the echo's time", 21_000],
  ])("notes the time the send started, also when its error surfaces %s", async (_case, lag) => {
    const echoAt = NOW + 1_000;
    meta.sendDirectMessage.mockImplementation(async () => {
      vi.setSystemTime(NOW + lag);
      throw new Error("socket hang up");
    });

    await expect(
      sendDirectMessage({ context: META, instagramAccountId: "ig_1", userId: "person_1", message: "Hi" })
    ).rejects.toThrow("socket hang up");

    const marker = redis.sortedSets.get(unsureSendKey("ig_1", "person_1"));
    expect([...(marker?.members.values() ?? [])]).toEqual([NOW]);
    expect(await unsureSendNear("ig_1", "person_1", echoAt)).toBe(true);
  });

  it("names the commenter of a private reply only when the caller passes them", async () => {
    meta.sendPrivateReplyWithButton.mockRejectedValue(new Error("timeout"));

    await expect(
      sendPrivateReplyWithButton({
        context: META,
        instagramAccountId: "ig_1",
        commentId: "c_1",
        text: "Hi",
        buttonTitle: "Ja",
        payload: "reveal:a",
      })
    ).rejects.toThrow("timeout");
    expect(redis.sortedSets.size).toBe(0);

    await expect(
      sendPrivateReplyWithButton({
        context: META,
        instagramAccountId: "ig_1",
        commentId: "c_1",
        text: "Hi",
        buttonTitle: "Ja",
        payload: "reveal:a",
        recipientId: "commenter_1",
      })
    ).rejects.toThrow("timeout");
    expect(await unsureSendNear("ig_1", "commenter_1", NOW)).toBe(true);
  });

  it("notes nothing for a refusal Meta confirmed: nothing went out", async () => {
    meta.sendDirectMessage.mockRejectedValueOnce(new meta.RateLimitError("limit"));
    meta.sendDirectMessage.mockRejectedValueOnce(new meta.MetaApiError(551, "not available"));

    for (let i = 0; i < 2; i++) {
      await expect(
        sendDirectMessage({ context: META, instagramAccountId: "ig_1", userId: "person_1", message: "Hi" })
      ).rejects.toBeInstanceOf(meta.MetaApiError);
    }
    expect(redis.sortedSets.size).toBe(0);
    expect(redis.strings.size).toBe(0);
  });
});

describe("the register never changes a send", () => {
  it("lets a send go through when Redis fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    state.redis = { set: () => Promise.reject(new Error("Redis is down")) };

    await expect(
      sendDirectMessage({ context: META, instagramAccountId: "ig_1", userId: "person_1", message: "Hi" })
    ).resolves.toEqual({ recipient_id: "person_1", message_id: "mid_sent" });
  });

  it("holds a send up at most 2 seconds when Redis does not answer", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(NOW);
    state.redis = { set: () => new Promise(() => {}) };

    const sent = sendDirectMessage({ context: META, instagramAccountId: "ig_1", userId: "person_1", message: "Hi" });
    await vi.advanceTimersByTimeAsync(OWN_SEND_WRITE_TIMEOUT_MS);

    await expect(sent).resolves.toEqual({ recipient_id: "person_1", message_id: "mid_sent" });
  });

  it("writes nothing for a Zernio account, nor without Redis", async () => {
    zernio.zernioRequest.mockResolvedValue({ messageId: "z_1" });
    await sendDirectMessage({ context: ZERNIO, instagramAccountId: "ig_1", userId: "person_1", message: "Hi" });
    expect(redis.commands).toEqual([]);

    vi.stubEnv("REDIS_URL", "");
    await sendDirectMessage({ context: META, instagramAccountId: "ig_1", userId: "person_1", message: "Hi" });
    expect(redis.commands).toEqual([]);
  });
});
