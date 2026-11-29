/**
 * A comment whose account has a token problem, against a real Postgres
 * (UEBERGABE 8.5, plan S7-K, question Q10).
 *
 * A comment whose DM went out but whose public reply is still owed comes
 * back to processComment (the sweep, a retry, a redelivered webhook). When
 * the account's token is missing or cannot be decrypted then, its row must
 * stay SENT: written FAILED, the next job would send the DM a second time.
 * What this rests on is the where clause of the row's write, which no mock
 * evaluates, so the comment jobs run here on the real tables. Instagram,
 * Redis, the queue, the usage counter and the hourly limiter are replaced.
 * Skipped without TEST_DATABASE_URL; each run builds its own throwaway schema
 * from prisma/migrations and drops it at the end.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../app/generated/prisma/client";
import { FakeRedis } from "./helpers/fake-redis";

const state = vi.hoisted(() => ({
  db: undefined as unknown as import("../app/generated/prisma/client").PrismaClient,
  redis: null as unknown,
  processor: null as null | ((job: unknown) => Promise<void>),
}));
const { mockQueueAdd, mockSendPrivateReply, mockSendCommentReply } = vi.hoisted(() => ({
  mockQueueAdd: vi.fn(),
  mockSendPrivateReply: vi.fn(),
  mockSendCommentReply: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: mockQueueAdd, remove: vi.fn() }),
  getRedisConnection: () => state.redis,
  COMMENT_JOB_NAME: "process-comment",
  POSTBACK_JOB_NAME: "process-postback",
  FOLLOWUP_JOB_NAME: "process-followup",
  MESSAGE_JOB_NAME: "process-message",
  DM_SENDER_JOB_NAME: "process-dm-sender",
  ECHO_JOB_NAME: "process-echo",
  STANDBY_MESSAGE_JOB_NAME: "process-standby-message",
  OFFER_JOB_NAME: "process-offer",
  CATCH_UP_JOB_NAME: "process-catch-up",
  LOST_TAP_SEARCH_JOB_NAME: "process-lost-taps",
}));
// Closed: a Meta function the comment path starts to use without a mock here
// fails the suite instead of calling Instagram.
vi.mock("@/lib/meta/client", () => {
  class MetaApiError extends Error {
    code: number;
    constructor(
      code: number,
      _subcode: number | undefined,
      _fbTraceId: string | undefined,
      message: string
    ) {
      super(message);
      this.code = code;
      this.name = "MetaApiError";
    }
  }
  class TokenExpiredError extends MetaApiError {
    constructor(message: string) {
      super(190, undefined, undefined, message);
      this.name = "TokenExpiredError";
    }
  }
  class RateLimitError extends MetaApiError {
    constructor(message: string, code = 368) {
      super(code, undefined, undefined, message);
      this.name = "RateLimitError";
    }
  }
  return {
    sendPrivateReply: mockSendPrivateReply,
    sendCommentReply: mockSendCommentReply,
    MetaApiError,
    TokenExpiredError,
    RateLimitError,
  };
});
// A stored token "undecryptable" cannot be decrypted (the key changed).
vi.mock("@/lib/meta/oauth", () => ({
  decryptToken: (token: string) => {
    if (token === "undecryptable") throw new Error("Unsupported state or unable to authenticate data");
    return "local-test-only";
  },
}));
vi.mock("@/lib/billing/usage", () => ({
  reserveWorkspaceDMSend: async () => ({
    allowed: true,
    reserved: true,
    remaining: 100,
    limit: 2000,
    periodStart: new Date("2026-11-01T00:00:00.000Z"),
  }),
  releaseWorkspaceDMReservation: async () => ({ count: 1 }),
}));
vi.mock("@/lib/utils/rate-limiter", () => ({
  reserveDMSlot: async () => ({
    allowed: true,
    currentCount: 1,
    remainingDMs: 749,
    shouldRequeue: false,
    requeueDelayMs: 0,
    shouldSkip: false,
    reserved: true,
  }),
  releaseDMSlot: async () => 0,
}));
vi.mock("@/lib/ops/worker-health", () => ({ recordWorkerAlert: vi.fn() }));
vi.mock("bullmq", () => ({
  Worker: function MockWorker(_name: string, processor: (job: unknown) => Promise<void>) {
    state.processor = processor;
    return { on: vi.fn(), close: vi.fn() };
  },
  UnrecoverableError: class UnrecoverableError extends Error {
    name = "UnrecoverableError";
  },
}));

import { createDMWorker } from "../lib/queue/dm-worker";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `comment_token_${randomBytes(4).toString("hex")}`;
const NOW = new Date("2026-11-28T13:00:00.000Z").getTime();
const MINUTE = 60_000;
const SENT_AT = new Date(NOW - 30 * MINUTE);
let sql: Client;

const NO_TOKEN = "No Instagram access token available";
const UNDECRYPTABLE = "Failed to decrypt Instagram access token";

function commentJob(account: "none" | "bad", commentId: string, id?: string) {
  return {
    name: "process-comment",
    id: id ?? `comment_ig_${account}_${commentId}`,
    attemptsMade: 0,
    opts: { attempts: 3 },
    timestamp: Date.now(),
    data: {
      instagramAccountId: `ig_${account}`,
      accountConnectionId: `account_${account}`,
      commentId,
      commentText: "LINK please",
      commenterId: `person_${commentId}`,
      commenterName: "reader",
      mediaId: `media_${account}`,
      source: "POLLING",
    },
  };
}

function row(account: "none" | "bad", commentId: string) {
  return state.db.dmLog.findUnique({
    where: { automationId_commentId: { automationId: `automation_${account}`, commentId } },
  });
}

// The row of a comment whose DM went out while its public reply did not.
async function seedRow(
  account: "none" | "bad",
  commentId: string,
  data: Record<string, unknown>
) {
  await state.db.dmLog.create({
    data: {
      workspaceId: "workspace",
      automationId: `automation_${account}`,
      instagramAccountId: `account_${account}`,
      commenterId: `person_${commentId}`,
      commenterName: "reader",
      commentText: "LINK please",
      commentId,
      matchedKeyword: "LINK",
      ...data,
    },
  });
}

describe.skipIf(!databaseUrl)("a comment whose account has a token problem, on Postgres", () => {
  beforeAll(async () => {
    sql = new Client({ connectionString: databaseUrl });
    await sql.connect();
    await sql.query(`CREATE SCHEMA "${schema}"`);
    await sql.query(`SET search_path TO "${schema}"`);
    const root = path.join(__dirname, "..", "prisma", "migrations");
    for (const entry of readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name))) {
      await sql.query(readFileSync(path.join(root, entry.name, "migration.sql"), "utf8"));
    }
    // One connection: the local test server runs every connection in one
    // backend session, where two statements at once garble each other.
    state.db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl, max: 1 }, { schema }),
    });
    await state.db.user.create({ data: { id: "user", email: "token@example.test" } });
    await state.db.workspace.create({ data: { id: "workspace", name: "Token", ownerId: "user" } });
    // "none": the token is gone; "bad": it cannot be decrypted.
    for (const [account, accessToken] of [["none", ""], ["bad", "undecryptable"]] as const) {
      await state.db.instagramAccount.create({
        data: {
          id: `account_${account}`,
          workspaceId: "workspace",
          instagramId: `ig_${account}`,
          username: `studio_${account}`,
          accessToken,
        },
      });
      await state.db.automation.create({
        data: {
          id: `automation_${account}`,
          workspaceId: "workspace",
          instagramAccountId: `account_${account}`,
          name: "Guide",
          postId: `media_${account}`,
          keywords: ["LINK"],
          dmMessage: "Here is your guide",
          publicReplyEnabled: true,
          publicReplyMessage: "Check your DMs!",
        },
      });
    }
    createDMWorker();
  }, 60_000);

  afterAll(async () => {
    await state.db?.$disconnect();
    if (sql) {
      await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await sql.query("SET search_path TO DEFAULT");
      await sql.end();
    }
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    state.redis = new FakeRedis();
    mockQueueAdd.mockReset().mockResolvedValue({});
    mockSendPrivateReply.mockReset().mockResolvedValue({ recipient_id: "p", message_id: "m" });
    mockSendCommentReply.mockReset().mockResolvedValue({ id: "reply" });
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const run = (job: unknown) => state.processor!(job);

  it.each([
    ["missing", "none"],
    ["undecryptable", "bad"],
  ] as const)(
    "keeps a sent DM's row SENT when the token is %s, so the next job sends no second DM",
    async (_label, account) => {
      const commentId = `sent_${account}`;
      await seedRow(account, commentId, { status: "SENT", attempts: 1, dmSentAt: SENT_AT });

      await run(commentJob(account, commentId));
      const afterTokenProblem = await row(account, commentId);

      // The token is back: the next job (the sweep's) posts the public reply
      // that was owed.
      await state.db.instagramAccount.update({
        where: { id: `account_${account}` },
        data: { accessToken: "local-test-only" },
      });
      try {
        await run(commentJob(account, commentId, `sweep_${commentId}`));
      } finally {
        await state.db.instagramAccount.update({
          where: { id: `account_${account}` },
          data: { accessToken: account === "none" ? "" : "undecryptable" },
        });
      }

      // No second DM: with the row written FAILED, the sweep's job sent it again.
      expect(mockSendPrivateReply).not.toHaveBeenCalled();
      expect(afterTokenProblem).toMatchObject({
        status: "SENT",
        attempts: 1,
        dmSentAt: SENT_AT,
        errorMessage: null,
        publicReplySentAt: null,
      });
      expect(mockSendCommentReply).toHaveBeenCalledTimes(1);
      expect(await row(account, commentId)).toMatchObject({
        status: "SENT",
        attempts: 1,
        publicReplySentAt: expect.any(Date),
      });
    }
  );

  it.each([
    ["missing", "none"],
    ["undecryptable", "bad"],
  ] as const)(
    "keeps a row whose DM may have gone out as it is when the token is %s",
    async (_label, account) => {
      const commentId = `unsure_${account}`;
      await seedRow(account, commentId, {
        status: "FAILED",
        attempts: 1,
        dmDeliveryUnconfirmed: true,
        errorMessage: "Delivery not confirmed",
      });

      await run(commentJob(account, commentId));

      expect(await row(account, commentId)).toMatchObject({
        status: "FAILED",
        attempts: 1,
        dmDeliveryUnconfirmed: true,
        errorMessage: "Delivery not confirmed",
      });
      expect(mockSendPrivateReply).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["missing", "none", NO_TOKEN],
    ["undecryptable", "bad", UNDECRYPTABLE],
  ] as const)(
    "still logs a DM not yet sent FAILED with the reason when the token is %s, without using an attempt",
    async (_label, account, reason) => {
      // A comment without a row, and one whose earlier attempt left PENDING.
      const fresh = `fresh_${account}`;
      const waiting = `waiting_${account}`;
      await seedRow(account, waiting, { status: "PENDING", attempts: 1 });

      await run(commentJob(account, fresh));
      await run(commentJob(account, waiting));

      expect(await row(account, fresh)).toMatchObject({ status: "FAILED", attempts: 0, errorMessage: reason });
      expect(await row(account, waiting)).toMatchObject({ status: "FAILED", attempts: 1, errorMessage: reason });
      expect(mockSendPrivateReply).not.toHaveBeenCalled();
    }
  );
});
