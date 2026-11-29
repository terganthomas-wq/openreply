/**
 * B7 (Meta submission plan, part B) against a real Postgres: the migration
 * adds the four Automation columns with false, an empty list and NULL for
 * every campaign stored before it (nothing changes for the live campaigns);
 * findReplyWordTarget takes the person's newest opening DM on the account
 * across campaigns, and never a link ("reveal:"), a DM answer ("dm:"), a
 * deleted contact's row ("deleted:"), a DM that did not go out, one older
 * than 7 days, one of another account or one of a campaign without the
 * opening DM; linkSentSince reads real rows (a link sent later, one that
 * waits, one that may have gone out, a DM keyword's answer, none before);
 * and a reply word DM queues one postback job, none once the link went out.
 *
 * Redis is an in-memory stand-in and the queue a list. Skipped without
 * TEST_DATABASE_URL; each run builds its own throwaway schema from
 * prisma/migrations and drops it at the end.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../app/generated/prisma/client";
import { FakeRedis } from "./helpers/fake-redis";

const state = vi.hoisted(() => ({
  db: undefined as unknown as import("../app/generated/prisma/client").PrismaClient,
  redis: null as unknown,
  adds: [] as { name: string; data: Record<string, unknown>; opts: Record<string, unknown> }[],
}));

vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => state.redis,
  getDMQueue: () => ({
    add: async (name: string, data: Record<string, unknown>, opts: Record<string, unknown> = {}) => {
      state.adds.push({ name, data, opts });
      return { id: opts.jobId };
    },
  }),
  POSTBACK_JOB_NAME: "process-postback",
}));

import {
  findReplyWordTarget,
  handleReplyWord,
} from "../lib/conversation/reply-word-messages";
import { linkSentSince } from "../lib/instagram/lost-tap-records";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `reply_word_${randomBytes(4).toString("hex")}`;
const MIGRATION = "20261127220000_b7_reply_word";
const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PERSON = "person_db";
const migrationsDir = path.join(__dirname, "..", "prisma", "migrations");
let sql: Client;
let before: Record<string, Record<string, unknown>>;
let after: Record<string, Record<string, unknown>>;

const iso = (ms: number) => new Date(ms).toISOString();

// One DM log row, written as the worker writes them, with its times set.
async function row(
  id: string,
  {
    automationId,
    account = "account_db",
    person = PERSON,
    commentId = `comment_${id}`,
    status = "SENT",
    dmSentAt = null,
    unconfirmed = false,
    createdAt,
    updatedAt,
  }: {
    automationId: string;
    account?: string;
    person?: string;
    commentId?: string;
    status?: string;
    dmSentAt?: number | null;
    unconfirmed?: boolean;
    createdAt?: number;
    updatedAt: number;
  }
) {
  await sql.query(
    `INSERT INTO "DmLog" (id, "workspaceId", "automationId", "instagramAccountId", "commenterId", "commentText", "commentId", status, "dmSentAt", "dmDeliveryUnconfirmed", "createdAt", "updatedAt")
     VALUES ($1, 'workspace_db', $2, $3, $4, 'LINK', $5, $6, $7, $8, $9, $10)`,
    [
      id,
      automationId,
      account,
      person,
      commentId,
      status,
      dmSentAt === null ? null : iso(dmSentAt),
      unconfirmed,
      iso(createdAt ?? updatedAt),
      iso(updatedAt),
    ]
  );
}

async function clearRows() {
  await sql.query(`DELETE FROM "DmLog"`);
}

describe.skipIf(!databaseUrl)("the reply word on Postgres", () => {
  beforeAll(async () => {
    sql = new Client({ connectionString: databaseUrl });
    await sql.connect();
    await sql.query(`CREATE SCHEMA "${schema}"`);
    await sql.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    expect(dirs).toContain(MIGRATION);
    const migrate = (name: string) =>
      sql.query(readFileSync(path.join(migrationsDir, name, "migration.sql"), "utf8"));
    for (const name of dirs.filter((name) => name < MIGRATION)) await migrate(name);

    // Campaigns stored before the migration, as the previous web app wrote them.
    await sql.query(`
      INSERT INTO "User" (id, email, "updatedAt") VALUES ('u_owner', 'owner@example.test', now());
      INSERT INTO "Workspace" (id, name, "ownerId", "updatedAt") VALUES ('workspace_db', 'Studio', 'u_owner', now());
      INSERT INTO "InstagramAccount" (id, "workspaceId", "instagramId", username, "accessToken", "updatedAt")
        VALUES ('account_db', 'workspace_db', 'ig_db', 'studio', 'local-test-only', now()),
               ('account_other', 'workspace_db', 'ig_other', 'studio_two', 'local-test-only', now());
      INSERT INTO "Automation" (id, "workspaceId", "instagramAccountId", name, keywords, "dmMessage", "openingDmEnabled", "openingDmMessage", "openingDmButtonLabel", "requireFollow", "updatedAt")
        VALUES ('campaign_word', 'workspace_db', 'account_db', 'Word', '{LINK}', 'Hier {link}', true, 'Willst du ihn?', 'Ja', true, now()),
               ('campaign_plain', 'workspace_db', 'account_db', 'Plain', '{GUIDE}', 'Hier {link}', true, 'Willst du ihn?', 'Ja', false, now()),
               ('campaign_direct', 'workspace_db', 'account_db', 'Direct', '{TIPP}', 'Hier {link}', false, NULL, NULL, false, now()),
               ('campaign_other', 'workspace_db', 'account_other', 'Other', '{LINK}', 'Hier {link}', true, 'Willst du ihn?', 'Ja', false, now());
    `);
    const campaigns = async () =>
      Object.fromEntries(
        (await sql.query(`SELECT * FROM "Automation" ORDER BY id`)).rows.map((row) => [row.id, row])
      );
    before = await campaigns();
    for (const name of dirs.filter((name) => name >= MIGRATION)) await migrate(name);
    after = await campaigns();

    // The campaigns that have the reply word on, as the editor saves them.
    await sql.query(`
      UPDATE "Automation" SET "replyWordEnabled" = true, "replyWords" = '{ja,"ja bitte"}', "replyWordHint" = 'Schreib JA.'
        WHERE id IN ('campaign_word', 'campaign_other');
    `);

    // One connection: the local test server runs every connection in one
    // backend session, where two statements at once garble each other.
    state.db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl, max: 1 }, { schema }),
    });
  }, 60_000);

  afterAll(async () => {
    await state.db?.$disconnect();
    if (sql) {
      await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await sql.query("SET search_path TO DEFAULT");
      await sql.end();
    }
  });

  beforeEach(async () => {
    await clearRows();
    state.redis = new FakeRedis();
    state.adds.length = 0;
  });

  it("adds the four columns off, empty and NULL, without touching a stored campaign", () => {
    for (const [id, row] of Object.entries(before)) {
      for (const column of ["replyWordEnabled", "replyWords", "replyWordHint", "linkAsTextEnabled"]) {
        expect(row, id).not.toHaveProperty(column);
      }
      expect(after[id], id).toMatchObject({
        ...row,
        replyWordEnabled: false,
        replyWords: [],
        replyWordHint: null,
        linkAsTextEnabled: false,
      });
    }
  });

  describe("findReplyWordTarget", () => {
    it("takes the newest opening DM across the account's campaigns", async () => {
      await row("word", { automationId: "campaign_word", dmSentAt: NOW - 2 * HOUR, updatedAt: NOW - 2 * HOUR });
      await row("plain", { automationId: "campaign_plain", dmSentAt: NOW - HOUR, updatedAt: NOW - HOUR });

      expect(await findReplyWordTarget({ instagramAccountId: "account_db", userId: PERSON, now: NOW })).toEqual({
        automationId: "campaign_plain",
        replyWordEnabled: false,
        replyWords: [],
        requireFollow: false,
        openingSentAt: NOW - HOUR,
      });
    });

    it("ignores links, DM answers, deleted contacts' rows, DMs that did not go out, other people and other accounts", async () => {
      await row("word", { automationId: "campaign_word", dmSentAt: NOW - 3 * HOUR, updatedAt: NOW - 3 * HOUR });
      // Each of these is newer and would win if it counted.
      await row("reveal", { automationId: "campaign_plain", commentId: `reveal:${PERSON}`, dmSentAt: NOW - HOUR, updatedAt: NOW - HOUR });
      await row("dm", { automationId: "campaign_plain", commentId: "dm:mid_1", dmSentAt: NOW - HOUR, updatedAt: NOW - HOUR });
      await row("deleted", { automationId: "campaign_plain", commentId: "deleted:abc", dmSentAt: NOW - HOUR, updatedAt: NOW - HOUR });
      await row("failed", { automationId: "campaign_plain", status: "FAILED", updatedAt: NOW - HOUR });
      await row("pending", { automationId: "campaign_plain", status: "PENDING", updatedAt: NOW - HOUR });
      await row("direct", { automationId: "campaign_direct", dmSentAt: NOW - HOUR, updatedAt: NOW - HOUR });
      await row("someone", { automationId: "campaign_plain", person: "person_two", dmSentAt: NOW - HOUR, updatedAt: NOW - HOUR });
      await row("other", { automationId: "campaign_other", account: "account_other", dmSentAt: NOW - HOUR, updatedAt: NOW - HOUR });

      expect(await findReplyWordTarget({ instagramAccountId: "account_db", userId: PERSON, now: NOW })).toEqual({
        automationId: "campaign_word",
        replyWordEnabled: true,
        replyWords: ["ja", "ja bitte"],
        requireFollow: true,
        openingSentAt: NOW - 3 * HOUR,
      });
    });

    it("takes one that may have gone out by its last write, and none older than 7 days", async () => {
      await row("old", { automationId: "campaign_plain", dmSentAt: NOW - 8 * DAY, updatedAt: NOW - 8 * DAY });
      expect(await findReplyWordTarget({ instagramAccountId: "account_db", userId: PERSON, now: NOW })).toBeNull();

      await row("unsure", {
        automationId: "campaign_word",
        status: "FAILED",
        unconfirmed: true,
        updatedAt: NOW - 6 * DAY,
      });
      expect(await findReplyWordTarget({ instagramAccountId: "account_db", userId: PERSON, now: NOW })).toMatchObject({
        automationId: "campaign_word",
        openingSentAt: NOW - 6 * DAY,
      });
    });
  });

  describe("linkSentSince", () => {
    const since = NOW - HOUR;
    const reveal = (fields: Partial<Parameters<typeof row>[1]>) =>
      row("reveal", {
        automationId: "campaign_word",
        commentId: `reveal:${PERSON}`,
        updatedAt: NOW - 30 * MINUTE,
        ...fields,
      });

    it("counts a link sent after the opening DM, and none sent before it", async () => {
      await reveal({ dmSentAt: NOW - 30 * MINUTE });
      expect(await linkSentSince({ automationId: "campaign_word", userId: PERSON, since })).toBe("link");
      expect(await linkSentSince({ automationId: "campaign_word", userId: PERSON, since: NOW - 10 * MINUTE })).toBeNull();
      // Another campaign's link is not this one's.
      expect(await linkSentSince({ automationId: "campaign_plain", userId: PERSON, since })).toBeNull();
    });

    it("counts a link that may have gone out, and one that waits only when asked to", async () => {
      await reveal({ status: "FAILED", unconfirmed: true });
      expect(await linkSentSince({ automationId: "campaign_word", userId: PERSON, since })).toBe("link");

      await clearRows();
      await reveal({ status: "PENDING" });
      expect(await linkSentSince({ automationId: "campaign_word", userId: PERSON, since })).toBeNull();
      expect(await linkSentSince({ automationId: "campaign_word", userId: PERSON, since, waiting: true })).toBe("link");

      await clearRows();
      await reveal({ status: "FAILED" });
      expect(await linkSentSince({ automationId: "campaign_word", userId: PERSON, since, waiting: true })).toBeNull();
    });

    it("counts the campaign's answer to a DM keyword after the opening DM", async () => {
      await row("dm_after", {
        automationId: "campaign_word",
        commentId: "dm:mid_after",
        dmSentAt: NOW - 20 * MINUTE,
        createdAt: NOW - 20 * MINUTE,
        updatedAt: NOW - 20 * MINUTE,
      });
      expect(await linkSentSince({ automationId: "campaign_word", userId: PERSON, since })).toBe("dm");

      await clearRows();
      await row("dm_before", {
        automationId: "campaign_word",
        commentId: "dm:mid_before",
        dmSentAt: NOW - 2 * HOUR,
        createdAt: NOW - 2 * HOUR,
        updatedAt: NOW - 2 * HOUR,
      });
      expect(await linkSentSince({ automationId: "campaign_word", userId: PERSON, since })).toBeNull();
    });
  });

  describe("a reply word DM", () => {
    const job = (messageId: string, messageText = "Ja!") => ({
      id: `message_${messageId}`,
      data: {
        instagramAccountId: "ig_db",
        accountConnectionId: "account_db",
        messageId,
        messageText,
        senderId: PERSON,
      },
    });

    it("queues one postback job for the campaign of the latest opening DM", async () => {
      await row("word", { automationId: "campaign_word", dmSentAt: NOW - HOUR, updatedAt: NOW - HOUR });

      const outcome = await handleReplyWord({
        job: job("mid_word"),
        account: { id: "account_db" },
        messageTime: NOW - 1000,
        now: NOW,
      });

      expect(outcome).toBe("queued");
      expect(state.adds).toEqual([
        {
          name: "process-postback",
          data: {
            instagramAccountId: "ig_db",
            accountConnectionId: "account_db",
            userId: PERSON,
            payload: "followcheck:campaign_word:open",
            mid: "mid_word",
            tappedAt: NOW - 1000,
            replyWord: true,
            openingSentAt: NOW - HOUR,
          },
          opts: { jobId: `replyword_ig_db_${Buffer.from("mid_word").toString("base64url")}` },
        },
      ]);
    });

    it("queues nothing once the campaign's link reached the person after that opening DM", async () => {
      await row("word", { automationId: "campaign_word", dmSentAt: NOW - HOUR, updatedAt: NOW - HOUR });
      await row("reveal", {
        automationId: "campaign_word",
        commentId: `reveal:${PERSON}`,
        dmSentAt: NOW - 30 * MINUTE,
        updatedAt: NOW - 30 * MINUTE,
      });

      const outcome = await handleReplyWord({
        job: job("mid_word"),
        account: { id: "account_db" },
        messageTime: NOW - 1000,
        now: NOW,
      });

      expect(outcome).toBe("none");
      expect(state.adds).toEqual([]);
    });

    it("answers a word for the newer opening DM of the same campaign again", async () => {
      // The link of an earlier comment went out; a newer opening DM came since.
      await row("reveal", {
        automationId: "campaign_word",
        commentId: `reveal:${PERSON}`,
        dmSentAt: NOW - 3 * HOUR,
        updatedAt: NOW - 3 * HOUR,
      });
      await row("word", { automationId: "campaign_word", dmSentAt: NOW - HOUR, updatedAt: NOW - HOUR });

      expect(
        await handleReplyWord({
          job: job("mid_word"),
          account: { id: "account_db" },
          messageTime: NOW - 1000,
          now: NOW,
        })
      ).toBe("queued");
    });
  });
});
