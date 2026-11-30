/**
 * Webhook intake — what a payload costs before any job runs.
 *
 * Every DM the account sends comes back as an echo, and every message a person
 * reads comes back as a read receipt. Both arrive far more often than the
 * comments, taps and DMs that need work, so they must neither wake the database
 * nor queue jobs that would only return without doing anything.
 */

import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, queueAdd, queueGetJob, queueRemove, state } = vi.hoisted(() => ({
  mockPrisma: {
    instagramAccount: { findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    webhookEvent: {
      create: vi.fn(),
      update: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    dmLog: { findMany: vi.fn(), updateMany: vi.fn() },
    contact: { findUnique: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  queueAdd: vi.fn(),
  queueGetJob: vi.fn(),
  queueRemove: vi.fn(),
  state: { redis: null as unknown },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: queueAdd, getJob: queueGetJob, remove: queueRemove }),
  getRedisConnection: () => state.redis,
  COMMENT_JOB_NAME: "process-comment",
  POSTBACK_JOB_NAME: "process-postback",
  MESSAGE_JOB_NAME: "process-message",
  DM_SENDER_JOB_NAME: "process-dm-sender",
  ECHO_JOB_NAME: "process-echo",
  STANDBY_MESSAGE_JOB_NAME: "process-standby-message",
  LOST_TAP_SEARCH_JOB_NAME: "process-lost-taps",
}));

import { POST as webhookRoute } from "../app/api/webhook/route";
import {
  UNSENT_EVENT_MESSAGE,
  UNSENT_NOT_SENT,
  unsentJobIds,
  unsentMarkerKey,
} from "../lib/conversation/unsent";
import { processInstagramWebhook } from "../lib/queue/process-webhook";
import { ownSendKey } from "../lib/instagram/own-sends";
import { FakeRedis } from "./helpers/fake-redis";

type Payload = Parameters<typeof processInstagramWebhook>[0]["payload"];
type Messaging = NonNullable<Payload["entry"][number]["messaging"]>[number];

const ACCOUNT = "ig_456";
const READER = "reader_1";

function messagingPayload(event: Messaging): Payload {
  return {
    object: "instagram",
    entry: [{ id: ACCOUNT, time: 1, messaging: [event] }],
  };
}

function prismaCallCount(): number {
  return Object.values(mockPrisma)
    .flatMap((model) => Object.values(model))
    .reduce((total, fn) => total + fn.mock.calls.length, 0);
}

beforeEach(() => {
  vi.clearAllMocks();
  state.redis = new FakeRedis();
  mockPrisma.instagramAccount.findMany.mockResolvedValue([
    { id: "account_row_1", instagramId: ACCOUNT, workspaceId: "workspace_1" },
  ]);
  mockPrisma.webhookEvent.create.mockResolvedValue({ id: "webhook_event_1" });
  mockPrisma.webhookEvent.update.mockResolvedValue({});
  mockPrisma.webhookEvent.findMany.mockReset().mockResolvedValue([]);
  mockPrisma.webhookEvent.findUnique.mockReset().mockResolvedValue(null);
  mockPrisma.webhookEvent.updateMany.mockReset().mockResolvedValue({ count: 1 });
  mockPrisma.dmLog.findMany.mockResolvedValue([]);
  mockPrisma.dmLog.updateMany.mockReset().mockResolvedValue({ count: 0 });
  mockPrisma.contact.findUnique.mockReset().mockResolvedValue(null);
  mockPrisma.operationalEvent.create.mockReset().mockResolvedValue({});
  queueAdd.mockResolvedValue({});
  queueGetJob.mockReset().mockResolvedValue(undefined);
  queueRemove.mockReset().mockResolvedValue(1);
});

/** B5: note a message id in the register of the app's own sends. */
async function registerOwnMessage(mid: string) {
  await (state.redis as FakeRedis).set(ownSendKey(mid), "1", "PX", 6 * 60 * 60_000);
}

describe("payloads with nothing to do", () => {
  it("returns on an echo of the app's own DM before any query, and queues nothing", async () => {
    await registerOwnMessage("echo_mid");

    await processInstagramWebhook({
      payload: messagingPayload({
        sender: { id: ACCOUNT },
        recipient: { id: READER },
        message: { mid: "echo_mid", text: "Here is your guide", is_echo: true },
      }),
      provider: "META",
    });

    expect(prismaCallCount()).toBe(0);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("still records and queues a payload that carries a comment", async () => {
    await processInstagramWebhook({
      payload: {
        object: "instagram",
        entry: [
          {
            id: ACCOUNT,
            time: 1,
            changes: [
              {
                field: "comments",
                value: {
                  id: "comment_1",
                  text: "LINK please",
                  from: { id: READER, username: "reader" },
                  media: { id: "media_1" },
                },
              },
            ],
          },
        ],
      },
      provider: "META",
    });

    expect(mockPrisma.webhookEvent.create).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith(
      "process-comment",
      expect.objectContaining({ commentId: "comment_1", commenterId: READER }),
      { jobId: `comment_${ACCOUNT}_comment_1` }
    );
  });
});

describe("read receipts", () => {
  const readReceipt = messagingPayload({
    sender: { id: READER },
    recipient: { id: ACCOUNT },
    read: { watermark: 1 },
  });

  it("queue no read fallback for a campaign whose link the reader already got by tapping", async () => {
    mockPrisma.dmLog.findMany.mockResolvedValue([
      { commentId: "comment_1", automation: { id: "campaign_1" } },
      { commentId: `reveal:${READER}`, automation: { id: "campaign_1" } },
    ]);

    await processInstagramWebhook({ payload: readReceipt, provider: "META" });

    expect(queueAdd).not.toHaveBeenCalled();
    // The tap rows come with the one query that finds the campaigns.
    expect(mockPrisma.dmLog.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.dmLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ commenterId: READER, status: "SENT" }),
        select: expect.objectContaining({ commentId: true }),
      })
    );
  });

  it("queue exactly one read fallback when only the opening DM went out", async () => {
    mockPrisma.dmLog.findMany.mockResolvedValue([
      { commentId: "comment_1", automation: { id: "campaign_1" } },
    ]);

    await processInstagramWebhook({ payload: readReceipt, provider: "META" });

    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith(
      "process-postback",
      {
        instagramAccountId: ACCOUNT,
        accountConnectionId: "account_row_1",
        userId: READER,
        payload: "reveal:campaign_1",
        fallback: true,
      },
      {
        delay: 5 * 60 * 1000,
        jobId: `read_fallback_${ACCOUNT}_${READER}_campaign_1`,
      }
    );
  });

  it("looks at a paused campaign only for a reader it was sent to by hand", async () => {
    await processInstagramWebhook({ payload: readReceipt, provider: "META" });
    expect(mockPrisma.dmLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          automation: expect.objectContaining({
            openingDmEnabled: true,
            OR: [
              { isActive: true },
              {
                dmLogs: {
                  some: { commenterId: READER, matchedKeyword: "(manuell)", status: "SENT" },
                },
              },
            ],
          }),
        }),
      })
    );
  });

  it("skips only the campaign whose link was already delivered", async () => {
    mockPrisma.dmLog.findMany.mockResolvedValue([
      { commentId: "comment_1", automation: { id: "campaign_1" } },
      { commentId: `reveal:${READER}`, automation: { id: "campaign_1" } },
      { commentId: "comment_2", automation: { id: "campaign_2" } },
    ]);

    await processInstagramWebhook({ payload: readReceipt, provider: "META" });

    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith(
      "process-postback",
      expect.objectContaining({ payload: "reveal:campaign_2" }),
      expect.anything()
    );
  });

  // The answer to a DM keyword is no opening DM: it carried the link, or a
  // follow prompt with its own button, so a fallback would send the link again.
  it("queues no read fallback for the answer to a DM keyword", async () => {
    mockPrisma.dmLog.findMany.mockResolvedValue([
      { commentId: "dm:mid_1", automation: { id: "campaign_1" } },
    ]);

    await processInstagramWebhook({ payload: readReceipt, provider: "META" });

    expect(queueAdd).not.toHaveBeenCalled();
  });

  // The reader answered the opening DM by typing the keyword, and the
  // campaign's DM trigger answered that: the fallback job would only return.
  it("queues no read fallback for a campaign whose DM trigger already answered the reader", async () => {
    mockPrisma.dmLog.findMany.mockResolvedValue([
      { commentId: "comment_1", automation: { id: "campaign_1" } },
      { commentId: "dm:mid_typed", automation: { id: "campaign_1" } },
      { commentId: "comment_2", automation: { id: "campaign_2" } },
    ]);

    await processInstagramWebhook({ payload: readReceipt, provider: "META" });

    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith(
      "process-postback",
      expect.objectContaining({ payload: "reveal:campaign_2", fallback: true }),
      expect.anything()
    );
    expect(mockPrisma.dmLog.findMany).toHaveBeenCalledTimes(1);
  });

  it("queues a read fallback only for the campaign whose opening DM went out", async () => {
    mockPrisma.dmLog.findMany.mockResolvedValue([
      { commentId: "dm:mid_1", automation: { id: "campaign_1" } },
      { commentId: "comment_2", automation: { id: "campaign_2" } },
    ]);

    await processInstagramWebhook({ payload: readReceipt, provider: "META" });

    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith(
      "process-postback",
      expect.objectContaining({ payload: "reveal:campaign_2", fallback: true }),
      {
        delay: 5 * 60 * 1000,
        jobId: `read_fallback_${ACCOUNT}_${READER}_campaign_2`,
      }
    );
  });
});

// A2: the messaging silence check reads the stored payloads, and one inbound
// messaging event ends an account's silence right here.
describe("DMs without text", () => {
  // What a person sends instead of typing, as Instagram delivers it.
  const textless = [
    { label: "a photo", message: { mid: "mid:photo/1", attachments: [{ type: "image" }] } },
    { label: "a voice note", message: { mid: "mid_audio", attachments: [{ type: "audio" }] } },
    { label: "the heart", message: { mid: "mid_heart", attachments: [{ type: "like_heart" }] } },
    { label: "a shared reel", message: { mid: "mid_reel", attachments: [{ type: "ig_reel" }] } },
    { label: "content the API does not support", message: { mid: "mid_unsupported", is_unsupported: true } },
  ];

  it.each(textless)(
    "queue a job that records the sender of $label for the messaging window, and nothing that answers",
    async ({ message }) => {
      await processInstagramWebhook({
        payload: messagingPayload({ sender: { id: READER }, recipient: { id: ACCOUNT }, message }),
        provider: "META",
      });

      expect(mockPrisma.webhookEvent.create).toHaveBeenCalledTimes(1);
      expect(queueAdd).toHaveBeenCalledTimes(1);
      expect(queueAdd).toHaveBeenCalledWith(
        "process-dm-sender",
        {
          instagramAccountId: ACCOUNT,
          accountConnectionId: "account_row_1",
          messageId: message.mid,
          senderId: READER,
        },
        { jobId: `dmsender_${ACCOUNT}_${Buffer.from(message.mid).toString("base64url")}` }
      );
    }
  );

  it("still queue a DM with text as a message job only", async () => {
    await processInstagramWebhook({
      payload: messagingPayload({
        sender: { id: READER },
        recipient: { id: ACCOUNT },
        message: { mid: "mid_text", text: "ja" },
      }),
      provider: "META",
    });

    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith(
      "process-message",
      expect.objectContaining({ messageText: "ja", senderId: READER }),
      expect.anything()
    );
  });

  it("record nothing for an echo, an unsent message or the account's own DM", async () => {
    await registerOwnMessage("mid_echo");
    for (const event of [
      { sender: { id: ACCOUNT }, recipient: { id: READER }, message: { mid: "mid_echo", attachments: [{ type: "image" }], is_echo: true } },
      { sender: { id: READER }, recipient: { id: ACCOUNT }, message: { mid: "mid_deleted", is_deleted: true } },
      { sender: { id: ACCOUNT }, recipient: { id: ACCOUNT }, message: { mid: "mid_self", attachments: [{ type: "image" }] } },
    ]) {
      queueAdd.mockClear();
      await processInstagramWebhook({ payload: messagingPayload(event), provider: "META" });
      expect(queueAdd, JSON.stringify(event)).not.toHaveBeenCalled();
    }
  });
});

// B5: a reply by hand is an echo the app did not send itself. The route
// decides in Redis only, never with a query: the app's own sends are in a
// register (lib/instagram/own-sends.ts), and any other echo becomes a
// process-echo job 90 seconds later (lib/conversation/owner-reply.ts).
describe("echoes and replies by hand", () => {
  const ECHO = {
    sender: { id: ACCOUNT },
    recipient: { id: READER },
    timestamp: 1_764_244_800_000,
    message: { mid: "mid_by_hand", text: "Klar, ich schick dir den Plan gleich", is_echo: true },
  };
  const echoJob = (mid = "mid_by_hand") => [
    "process-echo",
    {
      instagramAccountId: ACCOUNT,
      recipientId: READER,
      mid,
      echoAt: 1_764_244_800_000,
      appId: "absent",
    },
    {
      jobId: `echo_${ACCOUNT}_${Buffer.from(mid).toString("base64url")}`,
      delay: 90_000,
      removeOnComplete: true,
      removeOnFail: { age: 3600 },
    },
  ];

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("queues an echo the app did not send as one delayed process-echo job, without a query or its text", async () => {
    await processInstagramWebhook({ payload: messagingPayload(ECHO), provider: "META" });

    expect(queueAdd.mock.calls).toEqual([echoJob()]);
    expect(JSON.stringify(queueAdd.mock.calls)).not.toContain("Plan");
    expect(prismaCallCount()).toBe(0);
  });

  it("does the same for an echo in standby", async () => {
    await processInstagramWebhook({
      payload: { object: "instagram", entry: [{ id: ACCOUNT, time: 1, standby: [ECHO] }] },
      provider: "META",
    });

    expect(queueAdd.mock.calls).toEqual([echoJob()]);
  });

  it("drops an echo that names this app, and one the app registered as its own", async () => {
    vi.stubEnv("META_APP_ID", "1234567890");
    await processInstagramWebhook({
      payload: messagingPayload({ ...ECHO, message: { ...ECHO.message, app_id: 1234567890 } }),
      provider: "META",
    });
    await registerOwnMessage("mid_own");
    await processInstagramWebhook({
      payload: messagingPayload({ ...ECHO, message: { ...ECHO.message, mid: "mid_own" } }),
      provider: "META",
    });

    expect(queueAdd).not.toHaveBeenCalled();
    expect(prismaCallCount()).toBe(0);
  });

  it("names another app's echo as such", async () => {
    vi.stubEnv("META_APP_ID", "1234567890");
    await processInstagramWebhook({
      payload: messagingPayload({ ...ECHO, message: { ...ECHO.message, app_id: "555" } }),
      provider: "META",
    });

    expect(queueAdd.mock.calls[0][1]).toMatchObject({ appId: "other" });
  });

  it("looks at no echo of a Zernio account", async () => {
    await processInstagramWebhook({ payload: messagingPayload(ECHO), provider: "ZERNIO" });

    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("goes on with the rest of the payload when Redis fails", async () => {
    state.redis = { get: () => Promise.reject(new Error("Redis is down")), mget: () => Promise.resolve([]) };
    vi.spyOn(console, "error").mockImplementation(() => {});

    await processInstagramWebhook({
      payload: {
        object: "instagram",
        entry: [
          {
            id: ACCOUNT,
            time: 1,
            messaging: [ECHO],
            changes: [
              {
                field: "comments",
                value: { id: "comment_1", text: "LINK", from: { id: READER, username: "reader" }, media: { id: "media_1" } },
              },
            ],
          },
        ],
      },
      provider: "META",
    });

    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd.mock.calls[0][0]).toBe("process-comment");
  });
});

// B5: a stop, start or hand-off word counts wherever the person writes it,
// also while another app receives the conversation (standby).
describe("a DM in standby", () => {
  it("queues its own job under the message job's id, which only reads a control word", async () => {
    await processInstagramWebhook({
      payload: {
        object: "instagram",
        entry: [
          {
            id: ACCOUNT,
            time: 1,
            standby: [
              { sender: { id: READER }, recipient: { id: ACCOUNT }, message: { mid: "mid:standby", text: "Stopp" } },
            ],
          },
        ],
      } as Payload,
      provider: "META",
    });

    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith(
      "process-standby-message",
      {
        instagramAccountId: ACCOUNT,
        accountConnectionId: "account_row_1",
        messageId: "mid:standby",
        messageText: "Stopp",
        senderId: READER,
      },
      { jobId: `message_${ACCOUNT}_${Buffer.from("mid:standby").toString("base64url")}` }
    );
    // An older worker ignores this name; a message job's DM it would answer.
    expect(queueAdd.mock.calls.map(([name]) => name)).not.toContain("process-message");
  });

  it("queues nothing for a standby event that is no DM with text", async () => {
    await processInstagramWebhook({
      payload: {
        object: "instagram",
        entry: [
          {
            id: ACCOUNT,
            time: 1,
            standby: [
              { sender: { id: READER }, recipient: { id: ACCOUNT }, message: { mid: "mid_photo", attachments: [{ type: "image" }] } },
            ],
          },
        ],
      } as Payload,
      provider: "META",
    });

    expect(queueAdd).not.toHaveBeenCalled();
  });
});

describe("inbound messaging events and the messaging silence", () => {
  const SILENT_SINCE = new Date("2026-11-25T13:15:16.000Z");
  const ARRIVED = new Date("2026-11-26T10:30:57.000Z");

  beforeEach(() => {
    mockPrisma.webhookEvent.create.mockResolvedValue({ id: "webhook_event_1", createdAt: ARRIVED });
    mockPrisma.instagramAccount.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.operationalEvent.create.mockResolvedValue({});
  });

  it("keeps a payload that only has an event in standby or a reaction, and queues nothing for it", async () => {
    for (const entry of [
      { id: ACCOUNT, time: 1, standby: [{ sender: { id: READER }, recipient: { id: ACCOUNT }, read: { mid: "m" } }] },
      { id: ACCOUNT, time: 1, messaging: [{ sender: { id: READER }, recipient: { id: ACCOUNT }, reaction: { mid: "m", action: "react", emoji: "❤️" } }] },
    ]) {
      vi.clearAllMocks();
      mockPrisma.instagramAccount.findMany.mockResolvedValue([
        { id: "account_row_1", instagramId: ACCOUNT, workspaceId: "workspace_1" },
      ]);
      mockPrisma.webhookEvent.create.mockResolvedValue({ id: "webhook_event_1", createdAt: ARRIVED });
      await processInstagramWebhook({ payload: { object: "instagram", entry: [entry] } as Payload, provider: "META" });
      expect(mockPrisma.webhookEvent.create, JSON.stringify(entry)).toHaveBeenCalledTimes(1);
      expect(queueAdd).not.toHaveBeenCalled();
    }
  });

  it("looks the silence up with the accounts it already reads, and costs nothing more while none is open", async () => {
    await processInstagramWebhook({
      payload: messagingPayload({ sender: { id: READER }, recipient: { id: ACCOUNT }, read: { watermark: 1 } }),
      provider: "META",
    });
    expect(mockPrisma.instagramAccount.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ messagingSilentSince: true, messagingSilenceCheckAt: true }),
      })
    );
    expect(mockPrisma.instagramAccount.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.instagramAccount.updateMany).not.toHaveBeenCalled();
  });

  it("ends the account's open silence with a button tap, as soon as it is stored", async () => {
    mockPrisma.instagramAccount.findMany.mockResolvedValue([
      { id: "account_row_1", instagramId: ACCOUNT, workspaceId: "workspace_1", messagingSilentSince: SILENT_SINCE, messagingSilenceCheckAt: null },
    ]);
    mockPrisma.instagramAccount.findUnique.mockResolvedValue({
      id: "account_row_1",
      workspaceId: "workspace_1",
      instagramId: ACCOUNT,
      username: "thomas.tergan",
      messagingSilentSince: SILENT_SINCE,
      messagingSilenceCheckAt: new Date("2026-11-26T09:00:00.000Z"),
    });

    await processInstagramWebhook({
      payload: messagingPayload({
        sender: { id: READER },
        recipient: { id: ACCOUNT },
        postback: { mid: "tap_1", title: "Ja, schick ihn mir", payload: "reveal:campaign_1:open" },
      }),
      provider: "META",
    });

    expect(mockPrisma.webhookEvent.create.mock.invocationCallOrder[0]).toBeLessThan(
      mockPrisma.instagramAccount.updateMany.mock.invocationCallOrder[0]
    );
    expect(mockPrisma.instagramAccount.updateMany).toHaveBeenCalledWith({
      where: { id: "account_row_1", messagingSilentSince: SILENT_SINCE, messagingTapSearchFrom: null },
      data: {
        messagingSilentSince: null,
        messagingSilenceCheckAt: null,
        messagingAlertCount: 0,
        messagingSilenceResult: {
          v: 1,
          since: SILENT_SINCE.toISOString(),
          endedAt: ARRIVED.toISOString(),
          via: "webhook",
        },
        // The search for the taps lost in the silence is owed; the all-clear
        // waits for it.
        messagingTapSearchFrom: SILENT_SINCE,
        messagingTapSearchUntil: ARRIVED,
        messagingAllClearDueAt: null,
      },
    });
    // The worker is asked for that search right away.
    expect(queueAdd).toHaveBeenCalledWith(
      "process-lost-taps",
      { accountConnectionId: "account_row_1", instagramAccountId: ACCOUNT },
      expect.objectContaining({
        jobId: `losttaps_account_row_1_${SILENT_SINCE.getTime()}_${ARRIVED.getTime()}`,
        delay: 0,
      })
    );
    // The tap itself is handled as always.
    expect(queueAdd).toHaveBeenCalledWith("process-postback", expect.objectContaining({ userId: READER }), expect.anything());
  });

  it("never fails the webhook when the silence cannot be ended: the worker's next check ends it", async () => {
    mockPrisma.instagramAccount.findMany.mockResolvedValue([
      { id: "account_row_1", instagramId: ACCOUNT, workspaceId: "workspace_1", messagingSilentSince: SILENT_SINCE, messagingSilenceCheckAt: null },
    ]);
    mockPrisma.instagramAccount.findUnique.mockRejectedValue(new Error("connection reset"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      processInstagramWebhook({
        payload: messagingPayload({ sender: { id: READER }, recipient: { id: ACCOUNT }, read: { watermark: 1 } }),
        provider: "META",
      })
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it("leaves the silence alone for an echo, which still costs no query", async () => {
    await processInstagramWebhook({
      payload: messagingPayload({
        sender: { id: ACCOUNT },
        recipient: { id: READER },
        message: { mid: "echo_mid", text: "Here is your guide", is_echo: true },
      }),
      provider: "META",
    });
    expect(prismaCallCount()).toBe(0);
  });
});

// B6 (Meta submission plan, part B): when someone unsends a DM, its stored
// copies go within the same webhook request, without a Meta call.
describe("an unsent DM", () => {
  const MID = "mid:unsent/1";
  const NOW = new Date("2026-11-27T12:00:00.000Z");
  const DAY = 24 * 60 * 60_000;
  const ids = unsentJobIds(ACCOUNT, MID);
  const deletion = messagingPayload({
    sender: { id: READER },
    recipient: { id: ACCOUNT },
    timestamp: 2,
    message: { mid: MID, is_deleted: true },
  });
  const original = messagingPayload({
    sender: { id: READER },
    recipient: { id: ACCOUNT },
    timestamp: 1,
    message: { mid: MID, text: "LINK bitte, meine Nummer ist geheim" },
  });

  const redis = () => state.redis as FakeRedis;
  const unsentEvents = () =>
    mockPrisma.operationalEvent.create.mock.calls.filter(
      ([args]) => args?.data?.message === UNSENT_EVENT_MESSAGE
    );
  const storedPayload = (call = 0) =>
    mockPrisma.webhookEvent.create.mock.calls[call][0].data.payload as Payload;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("sets the marker for 7 days and removes the 17 jobs that could still answer it, in any state", async () => {
    queueGetJob.mockImplementation(async (id: string) => ({
      id,
      data: { instagramAccountId: ACCOUNT, messageId: MID, messageText: "LINK bitte", senderId: READER },
      updateData: vi.fn(),
    }));

    await processInstagramWebhook({ payload: deletion, provider: "META" });

    expect(redis().commands).toContain(`SET ${unsentMarkerKey(MID)} 1 PX ${7 * DAY} NX`);
    expect(redis().pttl(unsentMarkerKey(MID))).toBe(7 * DAY);
    // Its own, 12 copies for an account pause, 3 held for the person's pause (B5), a reply word's.
    const all = [ids.base, ...ids.copies, ...ids.held, ids.replyWord];
    expect(all).toHaveLength(17);
    expect(queueGetJob.mock.calls.map(([id]) => id)).toEqual(all);
    expect(queueRemove.mock.calls.map(([id]) => id)).toEqual(all);
    // The copies no longer count as waiting for the account's pause.
    expect(redis().commands).toContain(`ZREM meta:paused-jobs:${ACCOUNT} ${ids.copies.join(" ")}`);
    expect(unsentEvents()[0][0].data.payload).toMatchObject({ jobs: 17, activeJobScrubbed: false });
    // An unsent DM queues nothing and asks Meta nothing.
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("removes the text from the job the worker runs right now, which cannot be removed", async () => {
    const active = {
      id: ids.base,
      data: { instagramAccountId: ACCOUNT, messageId: MID, messageText: "LINK bitte", senderId: READER },
      updateData: vi.fn().mockResolvedValue(undefined),
    };
    queueGetJob.mockImplementation(async (id: string) => (id === ids.base ? active : undefined));
    queueRemove.mockResolvedValue(0);

    await processInstagramWebhook({ payload: deletion, provider: "META" });

    expect(active.updateData).toHaveBeenCalledWith({ ...active.data, messageText: "" });
    expect(unsentEvents()[0][0].data.payload).toMatchObject({ jobs: 0, activeJobScrubbed: true });
  });

  it("removes the text from its DM log rows and stops a reply that still waits", async () => {
    mockPrisma.dmLog.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 2 });

    await processInstagramWebhook({ payload: deletion, provider: "META" });

    const row = { instagramAccountId: "account_row_1", commenterId: READER, commentId: `dm:${MID}` };
    expect(mockPrisma.dmLog.updateMany).toHaveBeenNthCalledWith(1, {
      where: { ...row, status: "PENDING" },
      data: { status: "FAILED", errorMessage: UNSENT_NOT_SENT },
    });
    expect(mockPrisma.dmLog.updateMany).toHaveBeenNthCalledWith(2, {
      where: { ...row, OR: [{ textRemovedAt: null }, { commentText: { not: "" } }] },
      data: { commentText: "", textRemovedAt: NOW },
    });
    expect(unsentEvents()[0][0].data.payload).toMatchObject({ dmLogs: 2, repliesStopped: 1 });
  });

  it("removes its content from the account's stored notifications of the last 30 days, found by the mid", async () => {
    mockPrisma.webhookEvent.findMany.mockResolvedValueOnce([
      { id: "webhook_event_original", payload: original },
      // The deletion itself holds nothing more to remove.
      { id: "webhook_event_1", payload: deletion },
    ]);

    await processInstagramWebhook({ payload: deletion, provider: "META" });

    expect(mockPrisma.webhookEvent.findMany).toHaveBeenCalledWith({
      where: {
        createdAt: { gte: new Date(NOW.getTime() - 30 * DAY) },
        OR: [
          { payload: { path: ["entry"], array_contains: [{ id: ACCOUNT, messaging: [{ message: { mid: MID } }] }] } },
          { payload: { path: ["entry"], array_contains: [{ id: ACCOUNT, standby: [{ message: { mid: MID } }] }] } },
        ],
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      skip: 0,
      take: 50,
      select: { id: true, payload: true },
    });
    expect(mockPrisma.webhookEvent.updateMany).toHaveBeenCalledTimes(1);
    const [write] = mockPrisma.webhookEvent.updateMany.mock.calls[0];
    // Written only while the row is as it was read.
    expect(write.where).toEqual({ id: "webhook_event_original", payload: { equals: original } });
    expect(write.data.payload.entry[0].messaging[0]).toEqual({
      sender: { id: READER },
      recipient: { id: ACCOUNT },
      timestamp: 1,
      message: { mid: MID, redacted: true },
    });
    expect(JSON.stringify(write.data)).not.toContain("geheim");
    expect(unsentEvents()[0][0].data.payload).toMatchObject({ webhookEvents: 1, webhookEventsComplete: true });
  });

  it("reads a stored notification again that another writer changed between the read and the write", async () => {
    // Another clean-up removed a second message of the same notification.
    const changed = {
      ...original,
      entry: [{ ...original.entry[0], messaging: [...original.entry[0].messaging!, { sender: { id: READER }, message: { mid: "mid_2", redacted: true } }] }],
    };
    mockPrisma.webhookEvent.findMany.mockResolvedValueOnce([{ id: "webhook_event_original", payload: original }]);
    mockPrisma.webhookEvent.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    mockPrisma.webhookEvent.findUnique.mockResolvedValueOnce({ payload: changed });

    await processInstagramWebhook({ payload: deletion, provider: "META" });

    expect(mockPrisma.webhookEvent.findUnique).toHaveBeenCalledWith({
      where: { id: "webhook_event_original" },
      select: { payload: true },
    });
    const [, [second]] = mockPrisma.webhookEvent.updateMany.mock.calls;
    expect(second.where).toEqual({ id: "webhook_event_original", payload: { equals: changed } });
    expect(second.data.payload.entry[0].messaging.map((item: { message: unknown }) => item.message)).toEqual([
      { mid: MID, redacted: true },
      { mid: "mid_2", redacted: true },
    ]);
    expect(unsentEvents()[0][0].data.payload).toMatchObject({ webhookEvents: 1 });
  });

  it("writes one INFO event with counts only, and none when Meta delivers the deletion again", async () => {
    mockPrisma.contact.findUnique.mockResolvedValue({ id: "contact_1" });
    mockPrisma.dmLog.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

    await processInstagramWebhook({ payload: deletion, provider: "META" });
    await processInstagramWebhook({ payload: deletion, provider: "META" });

    expect(unsentEvents()).toHaveLength(1);
    const [{ data }] = unsentEvents()[0];
    expect(data).toEqual({
      workspaceId: "workspace_1",
      source: "SYSTEM",
      level: "INFO",
      message: "Unsent message: its stored text was removed",
      payload: {
        contactId: "contact_1",
        byAccount: false,
        dmLogs: 1,
        repliesStopped: 0,
        webhookEvents: 0,
        webhookEventsComplete: true,
        jobs: 0,
        activeJobScrubbed: false,
      },
    });
    expect(JSON.stringify(data)).not.toContain(READER);
    expect(JSON.stringify(data)).not.toContain(MID);
    // The redelivery ran every step again and found nothing left to change.
    expect(mockPrisma.dmLog.updateMany).toHaveBeenCalledTimes(4);
    expect(mockPrisma.webhookEvent.update).toHaveBeenLastCalledWith({
      where: { id: "webhook_event_1" },
      data: expect.objectContaining({ status: "PROCESSED" }),
    });
  });

  it("stores an original that arrives after its deletion without its content, and queues nothing for it", async () => {
    await processInstagramWebhook({ payload: deletion, provider: "META" });
    queueAdd.mockClear();
    mockPrisma.webhookEvent.create.mockClear();
    const photo = messagingPayload({
      sender: { id: READER },
      recipient: { id: ACCOUNT },
      message: { mid: MID, attachments: [{ type: "image" }] },
    });

    for (const late of [original, photo]) {
      await processInstagramWebhook({ payload: late, provider: "META" });
    }

    expect(storedPayload(0).entry[0].messaging?.[0].message).toEqual({ mid: MID, redacted: true });
    expect(storedPayload(1).entry[0].messaging?.[0].message).toEqual({ mid: MID, redacted: true });
    // Neither the answer nor the sender's record.
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("stores a DM and its deletion in one delivery without the DM's content", async () => {
    const both: Payload = {
      object: "instagram",
      entry: [
        {
          id: ACCOUNT,
          time: 1,
          messaging: [original.entry[0].messaging![0], deletion.entry[0].messaging![0]],
        },
      ],
    };

    await processInstagramWebhook({ payload: both, provider: "META" });

    expect(storedPayload().entry[0].messaging?.map((item) => item.message)).toEqual([
      { mid: MID, redacted: true },
      { mid: MID, is_deleted: true },
    ]);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("answers a DM no deletion names as before, after one MGET before its insert and one after", async () => {
    await processInstagramWebhook({ payload: original, provider: "META" });

    expect(redis().commands).toEqual([`MGET ${unsentMarkerKey(MID)}`, `MGET ${unsentMarkerKey(MID)}`]);
    expect(storedPayload()).toEqual(original);
    expect(mockPrisma.webhookEvent.updateMany).not.toHaveBeenCalled();
    expect(queueAdd).toHaveBeenCalledWith(
      "process-message",
      expect.objectContaining({ messageId: MID, messageText: original.entry[0].messaging![0].message!.text }),
      { jobId: ids.base }
    );
  });

  // S9-C3 (R5K3, R5L2): the original and its deletion at the same moment, on
  // two instances. The deletion runs whole between the original's check and
  // its insert: it sets its marker and finds no stored row yet.
  it("removes the content of an original whose deletion ran between its check and its insert, and queues nothing for it", async () => {
    mockPrisma.webhookEvent.create.mockImplementationOnce(async () => {
      await processInstagramWebhook({ payload: deletion, provider: "META" });
      return { id: "webhook_event_original" };
    });

    await processInstagramWebhook({ payload: original, provider: "META" });

    // The deletion's one search found nothing: the row did not exist yet.
    expect(mockPrisma.webhookEvent.findMany).toHaveBeenCalledTimes(1);
    expect(redis().commands).toEqual([
      `MGET ${unsentMarkerKey(MID)}`,
      `SET ${unsentMarkerKey(MID)} 1 PX ${7 * DAY} NX`,
      `MGET ${unsentMarkerKey(MID)}`,
    ]);
    expect(storedPayload(0)).toEqual(original);
    // The look after the insert: written only while the row is as stored.
    expect(mockPrisma.webhookEvent.updateMany).toHaveBeenCalledTimes(1);
    const [write] = mockPrisma.webhookEvent.updateMany.mock.calls[0];
    expect(write.where).toEqual({ id: "webhook_event_original", payload: { equals: original } });
    expect(write.data.payload.entry[0].messaging[0].message).toEqual({ mid: MID, redacted: true });
    expect(JSON.stringify(write.data)).not.toContain("geheim");
    // Neither the answer nor the sender's record.
    expect(queueAdd).not.toHaveBeenCalled();
    expect(mockPrisma.webhookEvent.update).toHaveBeenLastCalledWith({
      where: { id: "webhook_event_original" },
      data: expect.objectContaining({ status: "PROCESSED" }),
    });
  });

  it("queues nothing for such an original even when its row cannot be written, and never fails the webhook", async () => {
    mockPrisma.webhookEvent.create.mockImplementationOnce(async () => {
      await processInstagramWebhook({ payload: deletion, provider: "META" });
      return { id: "webhook_event_original" };
    });
    mockPrisma.webhookEvent.updateMany.mockRejectedValueOnce(new Error("Can't reach database server"));

    await expect(processInstagramWebhook({ payload: original, provider: "META" })).resolves.toBeUndefined();

    expect(queueAdd).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("geheim");
  });

  it("goes on as stored when Redis fails at the look after the insert", async () => {
    let mgets = 0;
    state.redis = Object.assign(new FakeRedis(), {
      mget: async (...keys: string[]) => {
        mgets += 1;
        if (mgets > 1) throw new Error("Connection is closed.");
        return keys.map(() => null);
      },
    });

    await processInstagramWebhook({ payload: original, provider: "META" });

    expect(mgets).toBe(2);
    expect(mockPrisma.webhookEvent.updateMany).not.toHaveBeenCalled();
    expect(queueAdd).toHaveBeenCalledWith("process-message", expect.objectContaining({ messageId: MID }), {
      jobId: ids.base,
    });
  });

  it("costs no Redis command for a payload without a message that holds content", async () => {
    await processInstagramWebhook({
      payload: messagingPayload({ sender: { id: READER }, recipient: { id: ACCOUNT }, read: { watermark: 1 } }),
      provider: "META",
    });

    expect(redis().commands).toEqual([]);
  });

  it("for a message the account unsent, removes only its content from the stored notifications", async () => {
    mockPrisma.webhookEvent.findMany.mockResolvedValueOnce([
      {
        id: "webhook_event_echo",
        payload: messagingPayload({
          sender: { id: ACCOUNT },
          recipient: { id: READER },
          message: { mid: MID, text: "Hier ist dein Link", is_echo: true },
        }),
      },
    ]);

    await processInstagramWebhook({
      payload: messagingPayload({
        sender: { id: ACCOUNT },
        recipient: { id: READER },
        message: { mid: MID, is_deleted: true, is_echo: true },
      }),
      provider: "META",
    });

    expect(queueGetJob).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.webhookEvent.updateMany.mock.calls[0][0].data.payload.entry[0].messaging[0].message).toEqual({
      mid: MID,
      is_echo: true,
      redacted: true,
    });
    expect(unsentEvents()[0][0].data.payload).toMatchObject({ contactId: null, byAccount: true, webhookEvents: 1 });
  });

  it("does nothing of this for a Zernio connection", async () => {
    await processInstagramWebhook({ payload: deletion, provider: "ZERNIO", workspaceId: "workspace_1" });
    await processInstagramWebhook({ payload: original, provider: "ZERNIO", workspaceId: "workspace_1" });

    expect(redis().commands).toEqual([]);
    expect(queueGetJob).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.webhookEvent.findMany).not.toHaveBeenCalled();
    expect(unsentEvents()).toEqual([]);
  });

  describe("when the clean-up fails", () => {
    const SECRET = "test_app_secret_b6";

    function signed(payload: unknown) {
      const body = JSON.stringify(payload);
      return new NextRequest("https://dm.example.test/api/webhook", {
        method: "POST",
        body,
        headers: {
          "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
        },
      });
    }

    beforeEach(() => {
      vi.stubEnv("FACEBOOK_APP_SECRET", SECRET);
    });

    it("fails the webhook while the database is briefly away, so Meta delivers it again", async () => {
      const unreachable = () =>
        Object.assign(new Error("Can't reach database server at db.internal:5432"), {
          name: "PrismaClientKnownRequestError",
          code: "P1001",
        });
      mockPrisma.dmLog.updateMany.mockRejectedValueOnce(unreachable());

      await expect(processInstagramWebhook({ payload: deletion, provider: "META" })).rejects.toThrow();
      expect(mockPrisma.webhookEvent.update).toHaveBeenLastCalledWith({
        where: { id: "webhook_event_1" },
        data: expect.objectContaining({ status: "FAILED" }),
      });

      mockPrisma.dmLog.updateMany.mockRejectedValueOnce(unreachable());
      expect((await webhookRoute(signed(deletion))).status).toBe(500);
      expect(
        mockPrisma.operationalEvent.create.mock.calls.filter(([args]) => args?.data?.level === "ERROR")
      ).toEqual([]);
    });

    it("fails it too while Redis does not answer", async () => {
      vi.useRealTimers();
      vi.useFakeTimers({ now: NOW });
      state.redis = Object.assign(new FakeRedis(), { set: () => new Promise(() => {}) });

      const run = processInstagramWebhook({ payload: deletion, provider: "META" });
      const settled = expect(run).rejects.toThrow("Redis did not answer in time");
      await vi.advanceTimersByTimeAsync(3_000);
      await settled;

      state.redis = Object.assign(new FakeRedis(), {
        set: () => Promise.reject(new Error("Connection is closed.")),
      });
      expect((await webhookRoute(signed(deletion))).status).toBe(500);
    });

    // S9-C4 (R5L1): Redis Free is 30 MB with noeviction; full, it answers
    // every write with an OOM error reply for a while.
    it("fails it too while Redis refuses its writes, after the database steps ran; once Redis has room the redelivery does the rest", async () => {
      const full = () =>
        Object.assign(new Error("OOM command not allowed when used memory > 'maxmemory'."), {
          name: "ReplyError",
        });
      state.redis = Object.assign(new FakeRedis(), { set: () => Promise.reject(full()) });
      mockPrisma.contact.findUnique.mockResolvedValue({ id: "contact_1" });
      mockPrisma.dmLog.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
      mockPrisma.webhookEvent.findMany.mockResolvedValueOnce([{ id: "webhook_event_original", payload: original }]);

      expect((await webhookRoute(signed(deletion))).status).toBe(500);

      // The database steps need no Redis: the texts are gone already.
      expect(mockPrisma.dmLog.updateMany).toHaveBeenCalledTimes(2);
      expect(mockPrisma.webhookEvent.updateMany).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mockPrisma.webhookEvent.updateMany.mock.calls[0][0].data)).not.toContain("geheim");
      expect(queueGetJob).toHaveBeenCalled();
      expect(mockPrisma.webhookEvent.update).toHaveBeenLastCalledWith({
        where: { id: "webhook_event_1" },
        data: expect.objectContaining({ status: "FAILED" }),
      });
      // No ERROR event, and the INFO event waits for the run that sets the marker.
      expect(mockPrisma.operationalEvent.create).not.toHaveBeenCalled();

      state.redis = new FakeRedis();
      expect((await webhookRoute(signed(deletion))).status).toBe(200);

      expect(redis().commands).toContain(`SET ${unsentMarkerKey(MID)} 1 PX ${7 * DAY} NX`);
      expect(unsentEvents()).toHaveLength(1);
      expect(
        mockPrisma.operationalEvent.create.mock.calls.filter(([args]) => args?.data?.level === "ERROR")
      ).toEqual([]);
      expect(mockPrisma.webhookEvent.update).toHaveBeenLastCalledWith({
        where: { id: "webhook_event_1" },
        data: expect.objectContaining({ status: "PROCESSED" }),
      });
    });

    it("answers 200 and writes one ERROR event, class and code only, for an error that would come back", async () => {
      const refused = () =>
        Object.assign(new Error("Invalid value 'LINK bitte' for field commentText"), {
          name: "PrismaClientKnownRequestError",
          code: "P2025",
        });
      mockPrisma.dmLog.updateMany.mockRejectedValueOnce(refused());

      await expect(processInstagramWebhook({ payload: deletion, provider: "META" })).resolves.toBeUndefined();

      expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith({
        data: {
          workspaceId: "workspace_1",
          source: "SYSTEM",
          level: "ERROR",
          message: "Unsent message clean-up failed: PrismaClientKnownRequestError P2025",
          payload: { error: "PrismaClientKnownRequestError P2025" },
        },
      });
      expect(JSON.stringify(mockPrisma.operationalEvent.create.mock.calls)).not.toContain("LINK bitte");
      expect(mockPrisma.webhookEvent.update).toHaveBeenLastCalledWith({
        where: { id: "webhook_event_1" },
        data: expect.objectContaining({ status: "PROCESSED" }),
      });

      mockPrisma.dmLog.updateMany.mockRejectedValueOnce(refused());
      expect((await webhookRoute(signed(deletion))).status).toBe(200);
    });
  });
});
