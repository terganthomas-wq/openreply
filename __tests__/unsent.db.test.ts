/**
 * B6 (Meta submission plan, part B) against a real Postgres: the migration
 * only adds DmLog.textRemovedAt (NULL for every existing row); the clean-up
 * of an unsent DM finds the account's stored notifications with that mid in
 * `messaging` and in `standby` through jsonb containment, within 30 days,
 * and changes nothing else in them or in other rows; the DM log rows of that
 * DM lose their text and a waiting reply is logged FAILED; a second run
 * changes nothing; two messages of one stored notification unsent at the
 * same time both lose their content; the route's look after its insert
 * writes the row with the same guard (S9-C3); and a marker that Redis
 * refuses still lets the database steps run (S9-C4).
 *
 * Redis (the marker) is an in-memory stand-in and the queue a map. Skipped
 * without TEST_DATABASE_URL; each run builds its own throwaway schema from
 * prisma/migrations and drops it at the end.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient, type Prisma } from "../app/generated/prisma/client";
import { FakeRedis } from "./helpers/fake-redis";

const state = vi.hoisted(() => ({
  db: undefined as unknown as import("../app/generated/prisma/client").PrismaClient,
  redis: null as unknown,
  jobs: new Map<string, { id: string; data: Record<string, unknown> }>(),
}));

vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => state.redis,
  getDMQueue: () => ({
    getJob: async (id: string) => state.jobs.get(id),
    remove: async (id: string) => {
      state.jobs.delete(id);
      return 1;
    },
  }),
}));

import {
  redactMessageInPayload,
  removeUnsentCopies,
  scrubWebhookEvent,
  UNSENT_EVENT_MESSAGE,
  UNSENT_NOT_SENT,
  unsentJobIds,
} from "../lib/conversation/unsent";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `unsent_${randomBytes(4).toString("hex")}`;
const MIGRATION = "20261127200000_b6_unsent_messages";
const NOW = new Date("2026-11-27T12:00:00.000Z");
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const ACCOUNT = { id: "account_db", instagramId: "ig_db", workspaceId: "workspace_db" };
const PERSON = "person_db";
const MID = "mid:unsent/db";
const migrationsDir = path.join(__dirname, "..", "prisma", "migrations");
let sql: Client;
let before: Record<string, Record<string, unknown>>;
let after: Record<string, Record<string, unknown>>;

const fromPerson = (message: Record<string, unknown>, sender = PERSON, recipient = ACCOUNT.instagramId) => ({
  sender: { id: sender },
  recipient: { id: recipient },
  timestamp: 1_764_244_800_000,
  message,
});
const entryOf = (id: string, fields: Record<string, unknown>) => ({ id, time: 1_764_244_800_000, ...fields });
const payloadOf = (...entry: unknown[]) => ({ object: "instagram", entry });

const TAP = {
  sender: { id: PERSON },
  recipient: { id: ACCOUNT.instagramId },
  postback: { mid: "tap_db", title: "Ja, schick ihn mir", payload: "reveal:campaign_a:open" },
};
// The stored notifications, by id, as the webhook route stored them.
const STORED = {
  original: payloadOf(
    entryOf(ACCOUNT.instagramId, {
      messaging: [
        TAP,
        fromPerson({ mid: MID, text: "LINK bitte, das ist privat" }),
        fromPerson({ mid: "mid_other", text: "noch eine Frage" }),
      ],
    })
  ),
  standby: payloadOf(
    entryOf(ACCOUNT.instagramId, { standby: [fromPerson({ mid: MID, text: "LINK bitte, das ist privat" })] })
  ),
  photo: payloadOf(
    entryOf(ACCOUNT.instagramId, {
      messaging: [fromPerson({ mid: MID, attachments: [{ type: "image", payload: { url: "https://example.com/p.jpg" } }] })],
    })
  ),
  tooOld: payloadOf(entryOf(ACCOUNT.instagramId, { messaging: [fromPerson({ mid: MID, text: "alt" })] })),
  otherAccount: payloadOf(
    entryOf("ig_other", { messaging: [fromPerson({ mid: MID, text: "anderes Konto" }, PERSON, "ig_other")] })
  ),
  otherMid: payloadOf(entryOf(ACCOUNT.instagramId, { messaging: [fromPerson({ mid: "mid_other", text: "bleibt" })] })),
  emptied: {},
  deletion: payloadOf(entryOf(ACCOUNT.instagramId, { messaging: [fromPerson({ mid: MID, is_deleted: true })] })),
};
const CREATED = {
  original: new Date(NOW.getTime() - HOUR),
  standby: new Date(NOW.getTime() - 2 * HOUR),
  photo: new Date(NOW.getTime() - 3 * HOUR),
  tooOld: new Date(NOW.getTime() - 31 * DAY),
  otherAccount: new Date(NOW.getTime() - HOUR),
  otherMid: new Date(NOW.getTime() - HOUR),
  emptied: new Date(NOW.getTime() - HOUR),
  deletion: new Date(NOW.getTime() - 60_000),
};

async function storedPayload(id: string) {
  return (await state.db.webhookEvent.findUniqueOrThrow({ where: { id } })).payload;
}

describe.skipIf(!databaseUrl)("the clean-up of an unsent DM on Postgres", () => {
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

    // DM log rows written before the migration, as the previous worker wrote them.
    await sql.query(`
      INSERT INTO "User" (id, email, "updatedAt") VALUES ('u_owner', 'owner@example.test', now());
      INSERT INTO "Workspace" (id, name, "ownerId", "updatedAt") VALUES ('workspace_db', 'Studio', 'u_owner', now());
      INSERT INTO "InstagramAccount" (id, "workspaceId", "instagramId", username, "accessToken", "updatedAt")
        VALUES ('account_db', 'workspace_db', 'ig_db', 'studio', 'local-test-only', now()),
               ('account_other', 'workspace_db', 'ig_other', 'studio_two', 'local-test-only', now());
      INSERT INTO "Automation" (id, "workspaceId", "instagramAccountId", name, keywords, "dmMessage", "updatedAt")
        VALUES ('campaign_a', 'workspace_db', 'account_db', 'A', '{LINK}', 'Hier ist er', now()),
               ('campaign_b', 'workspace_db', 'account_db', 'B', '{LINK}', 'Hier ist er', now()),
               ('campaign_d', 'workspace_db', 'account_db', 'D', '{LINK}', 'Hier ist er', now()),
               ('campaign_c', 'workspace_db', 'account_other', 'C', '{LINK}', 'Hier ist er', now());
      INSERT INTO "DmLog" (id, "workspaceId", "automationId", "instagramAccountId", "commenterId", "commentText", "commentId", status, "errorMessage", "updatedAt")
        VALUES
          ('log_waiting', 'workspace_db', 'campaign_a', 'account_db', '${PERSON}', 'LINK bitte, das ist privat', 'dm:${MID}', 'PENDING', 'Instagram request limit; next try at 12:20 UTC', now()),
          ('log_sent', 'workspace_db', 'campaign_b', 'account_db', '${PERSON}', 'LINK bitte, das ist privat', 'dm:${MID}', 'SENT', NULL, now()),
          ('log_other_mid', 'workspace_db', 'campaign_a', 'account_db', '${PERSON}', 'noch eine Frage', 'dm:mid_other', 'PENDING', NULL, now()),
          ('log_comment', 'workspace_db', 'campaign_a', 'account_db', '${PERSON}', 'LINK', '18000000000000001', 'SENT', NULL, now()),
          ('log_other_person', 'workspace_db', 'campaign_d', 'account_db', 'person_two', 'LINK', 'dm:${MID}', 'SENT', NULL, now()),
          ('log_other_account', 'workspace_db', 'campaign_c', 'account_other', '${PERSON}', 'anderes Konto', 'dm:${MID}', 'PENDING', NULL, now());
    `);
    const rows = async () =>
      Object.fromEntries(
        (await sql.query(`SELECT * FROM "DmLog" ORDER BY id`)).rows.map((row) => [row.id, row])
      );
    before = await rows();
    for (const name of dirs.filter((name) => name >= MIGRATION)) await migrate(name);
    after = await rows();

    // One connection: the local test server runs every connection in one
    // backend session, where two statements at once garble each other.
    state.db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl, max: 1 }, { schema }),
    });
    for (const [id, payload] of Object.entries(STORED)) {
      await state.db.webhookEvent.create({
        data: {
          id,
          object: "instagram",
          payload: payload as Prisma.InputJsonValue,
          status: "PROCESSED",
          createdAt: CREATED[id as keyof typeof CREATED],
        },
      });
    }
    state.redis = new FakeRedis();
  }, 60_000);

  afterAll(async () => {
    await state.db?.$disconnect();
    if (sql) {
      await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await sql.query("SET search_path TO DEFAULT");
      await sql.end();
    }
  });

  it("adds textRemovedAt, NULL, without touching an existing DM log row", () => {
    for (const [id, row] of Object.entries(before)) {
      expect(row, id).not.toHaveProperty("textRemovedAt");
      expect(after[id].textRemovedAt, id).toBeNull();
      expect(after[id], id).toMatchObject(row);
    }
  });

  it("removes the DM's copies once, and a second run changes nothing", async () => {
    const ids = unsentJobIds(ACCOUNT.instagramId, MID);
    state.jobs.set(ids.base, { id: ids.base, data: { messageId: MID, messageText: "LINK bitte, das ist privat" } });

    const first = await removeUnsentCopies({ account: ACCOUNT, senderId: PERSON, mid: MID, now: NOW });

    expect(first).toEqual({
      repeat: false,
      jobs: 1,
      activeJobScrubbed: false,
      dmLogs: 2,
      repliesStopped: 1,
      webhookEvents: 3,
      webhookEventsComplete: true,
    });
    expect(state.jobs.size).toBe(0);

    // Only the unsent message lost its content, in messaging and standby;
    // the tap and the other message of the same notification stay.
    expect(await storedPayload("original")).toEqual(
      payloadOf(
        entryOf(ACCOUNT.instagramId, {
          messaging: [
            TAP,
            { ...fromPerson({}), message: { mid: MID, redacted: true } },
            fromPerson({ mid: "mid_other", text: "noch eine Frage" }),
          ],
        })
      )
    );
    expect(await storedPayload("standby")).toEqual(
      payloadOf(entryOf(ACCOUNT.instagramId, { standby: [{ ...fromPerson({}), message: { mid: MID, redacted: true } }] }))
    );
    expect(await storedPayload("photo")).toEqual(
      payloadOf(entryOf(ACCOUNT.instagramId, { messaging: [{ ...fromPerson({}), message: { mid: MID, redacted: true } }] }))
    );
    // Older than 30 days, another account, another mid, an emptied payload
    // and the deletion itself: as they were.
    for (const id of ["tooOld", "otherAccount", "otherMid", "emptied", "deletion"] as const) {
      expect(await storedPayload(id), id).toEqual(STORED[id]);
    }

    const logs = Object.fromEntries(
      (await state.db.dmLog.findMany({ orderBy: { id: "asc" } })).map((row) => [row.id, row])
    );
    expect(logs.log_waiting).toMatchObject({
      status: "FAILED",
      errorMessage: UNSENT_NOT_SENT,
      commentText: "",
      textRemovedAt: NOW,
    });
    expect(logs.log_sent).toMatchObject({ status: "SENT", commentText: "", textRemovedAt: NOW });
    expect(logs.log_other_mid).toMatchObject({ status: "PENDING", commentText: "noch eine Frage", textRemovedAt: null });
    expect(logs.log_comment).toMatchObject({ commentText: "LINK", textRemovedAt: null });
    expect(logs.log_other_person).toMatchObject({ commentText: "LINK", textRemovedAt: null });
    expect(logs.log_other_account).toMatchObject({ status: "PENDING", commentText: "anderes Konto", textRemovedAt: null });

    const events = await state.db.operationalEvent.findMany();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      workspaceId: ACCOUNT.workspaceId,
      source: "SYSTEM",
      level: "INFO",
      message: UNSENT_EVENT_MESSAGE,
      payload: { dmLogs: 2, repliesStopped: 1, webhookEvents: 3, jobs: 1, contactId: null },
    });
    expect(JSON.stringify(events[0])).not.toContain(PERSON);

    // Meta delivers the deletion again, an hour later.
    const second = await removeUnsentCopies({
      account: ACCOUNT,
      senderId: PERSON,
      mid: MID,
      now: new Date(NOW.getTime() + HOUR),
    });
    expect(second).toEqual({
      repeat: true,
      jobs: 0,
      activeJobScrubbed: false,
      dmLogs: 0,
      repliesStopped: 0,
      webhookEvents: 0,
      webhookEventsComplete: true,
    });
    expect((await state.db.dmLog.findUniqueOrThrow({ where: { id: "log_sent" } })).textRemovedAt).toEqual(NOW);
    expect(await state.db.operationalEvent.count()).toBe(1);
  });

  it("removes both of two messages of one stored notification unsent at the same time", async () => {
    const pair = payloadOf(
      entryOf(ACCOUNT.instagramId, {
        messaging: [fromPerson({ mid: "mid_pair_1", text: "eins" }), fromPerson({ mid: "mid_pair_2", text: "zwei" })],
      })
    );
    await state.db.webhookEvent.create({
      data: {
        id: "pair",
        object: "instagram",
        createdAt: new Date(NOW.getTime() - HOUR),
        payload: pair as Prisma.InputJsonValue,
      },
    });

    const results = await Promise.all(
      ["mid_pair_1", "mid_pair_2"].map((mid) =>
        removeUnsentCopies({ account: ACCOUNT, senderId: PERSON, mid, now: NOW })
      )
    );

    expect(results.map((result) => result.webhookEvents)).toEqual([1, 1]);
    const both = payloadOf(
      entryOf(ACCOUNT.instagramId, {
        messaging: [
          { ...fromPerson({}), message: { mid: "mid_pair_1", redacted: true } },
          { ...fromPerson({}), message: { mid: "mid_pair_2", redacted: true } },
        ],
      })
    );
    expect(await storedPayload("pair")).toEqual(both);
    // The write's condition: a row read before another clean-up changed it
    // no longer matches, the row as it is now does.
    const write = (payload: object) =>
      state.db.webhookEvent.updateMany({
        where: { id: "pair", payload: { equals: payload as Prisma.InputJsonValue } },
        data: { status: "PROCESSED" },
      });
    expect((await write(pair)).count).toBe(0);
    expect((await write(both)).count).toBe(1);
  });

  // S9-C3 (R5K3, R5L2): the webhook route's look right after its insert
  // writes the row it stored with the same guard.
  it("writes the row a route just stored only while it is as stored, and reads it again after a parallel writer", async () => {
    const stored = payloadOf(
      entryOf(ACCOUNT.instagramId, {
        messaging: [fromPerson({ mid: "mid_race_1", text: "eins" }), fromPerson({ mid: "mid_race_2", text: "zwei" })],
      })
    );
    await state.db.webhookEvent.create({
      data: { id: "race", object: "instagram", createdAt: NOW, payload: stored as Prisma.InputJsonValue },
    });
    // Another writer (a clean-up of the second message) changes the row
    // after the route stored it and before its write.
    const byOther = redactMessageInPayload(stored, new Set(["mid_race_2"]))!;
    await state.db.webhookEvent.update({ where: { id: "race" }, data: { payload: byOther as Prisma.InputJsonValue } });
    const asStored = { id: "race", payload: stored as Prisma.JsonValue };

    expect(await scrubWebhookEvent(asStored, new Set(["mid_race_1"]))).toBe(true);

    const both = payloadOf(
      entryOf(ACCOUNT.instagramId, {
        messaging: [
          { ...fromPerson({}), message: { mid: "mid_race_1", redacted: true } },
          { ...fromPerson({}), message: { mid: "mid_race_2", redacted: true } },
        ],
      })
    );
    expect(await storedPayload("race")).toEqual(both);
    // The deletion's own clean-up got there first: nothing left to write.
    expect(await scrubWebhookEvent(asStored, new Set(["mid_race_1"]))).toBe(false);
    expect(await storedPayload("race")).toEqual(both);
  });

  // S9-C4 (R5L1): a full Redis refuses the marker; the database steps run anyway.
  it("removes the content when the marker cannot be set, and throws that Redis error", async () => {
    const mid = "mid_full_db";
    const full = Object.assign(new Error("OOM command not allowed when used memory > 'maxmemory'."), {
      name: "ReplyError",
    });
    await state.db.webhookEvent.create({
      data: {
        id: "full",
        object: "instagram",
        createdAt: new Date(NOW.getTime() - HOUR),
        payload: payloadOf(
          entryOf(ACCOUNT.instagramId, { messaging: [fromPerson({ mid, text: "LINK, das ist privat" })] })
        ) as Prisma.InputJsonValue,
      },
    });
    await state.db.dmLog.create({
      data: {
        id: "log_full",
        workspaceId: ACCOUNT.workspaceId,
        automationId: "campaign_a",
        instagramAccountId: ACCOUNT.id,
        commenterId: PERSON,
        commentText: "LINK, das ist privat",
        commentId: `dm:${mid}`,
        status: "SENT",
      },
    });
    const events = await state.db.operationalEvent.count();
    const redis = state.redis;
    state.redis = Object.assign(new FakeRedis(), { set: () => Promise.reject(full) });
    try {
      await expect(removeUnsentCopies({ account: ACCOUNT, senderId: PERSON, mid, now: NOW })).rejects.toBe(full);
    } finally {
      state.redis = redis;
    }

    expect(await storedPayload("full")).toEqual(
      payloadOf(entryOf(ACCOUNT.instagramId, { messaging: [{ ...fromPerson({}), message: { mid, redacted: true } }] }))
    );
    expect(await state.db.dmLog.findUniqueOrThrow({ where: { id: "log_full" } })).toMatchObject({
      commentText: "",
      textRemovedAt: NOW,
    });
    // The event comes with the redelivery that sets the marker.
    expect(await state.db.operationalEvent.count()).toBe(events);
  });
});
