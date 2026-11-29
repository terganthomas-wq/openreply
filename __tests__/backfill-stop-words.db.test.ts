/**
 * B5 (Meta submission plan, part B, plan S7 amendment I): the stop-word
 * backfill against a real Postgres, as scripts/backfill-stop-words.ts runs
 * it (backfillStopWords).
 *
 * The dry run counts inside a READ ONLY transaction and writes nothing.
 * --apply writes, per person whose last word in the stored notifications of
 * the last 30 days is a stop, what the live worker writes for a stop (the
 * stop time, keeping an earlier one, the stop tag, the opt-out record), or
 * only the record without a contact; it never lifts a stop, never stops
 * again someone whose opt-out the owner lifted after that stop, and a second
 * run changes nothing. The notifications are read in batches of 200 by
 * createdAt and id, so rows of the same time are neither skipped nor read
 * twice. What this rests on is SQL no mock evaluates: the keyset pages, the
 * JSON filter on Diagnostics events, the conditional writes. The app's
 * shared database client, Redis and the queue are closed: the backfill uses
 * only the client it is given. Skipped without TEST_DATABASE_URL; each run
 * builds its own throwaway schema from prisma/migrations and drops it.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../app/generated/prisma/client";

vi.mock("@/lib/db/client", () => ({
  get prisma(): never {
    throw new Error("The backfill used the app's shared database client");
  },
}));
vi.mock("@/lib/queue/client", () => {
  const closed = (): never => {
    throw new Error("The backfill used Redis or the queue");
  };
  return {
    getDMQueue: closed,
    getRedisConnection: closed,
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
  };
});

import { backfillStopWords, type BackfillCounts } from "../lib/conversation/stop-word-backfill";
import { hashRecipientId } from "../lib/tracking/server";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `stop_word_backfill_${randomBytes(4).toString("hex")}`;
const migrationsDir = path.join(__dirname, "..", "prisma", "migrations");
const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const WS = "workspace_bf";
const IG = "ig_bf";
const ENV = { DEFAULT_LOCALE: "de" };
// The times of the stored notifications, all within the 30 days.
const T0 = NOW - 20 * DAY;
const T1 = NOW - 10 * DAY;
const T2 = NOW - 8 * DAY;
const T3 = NOW - 6 * DAY;
const T4 = NOW - 4 * DAY;
const T5 = NOW - 2 * DAY;
let db: PrismaClient;
let sql: Client;

function dm(sender: string, mid: string, text: string, at: number, extra: Record<string, unknown> = {}) {
  return { sender: { id: sender }, recipient: { id: IG }, timestamp: at, message: { mid, text, ...extra } };
}

function notification(entries: Record<string, unknown>[]) {
  return { object: "instagram", entry: entries };
}

async function snapshot() {
  const [contacts, optOuts, tags, events] = await Promise.all([
    db.contact.findMany({
      orderBy: { id: "asc" },
      select: { id: true, igsid: true, automationStoppedAt: true, updatedAt: true },
    }),
    db.conversationOptOut.findMany({
      orderBy: { recipientHash: "asc" },
      select: { workspaceId: true, businessInstagramId: true, recipientHash: true, stoppedAt: true },
    }),
    db.contactTag.findMany({ orderBy: [{ contactId: "asc" }, { tag: "asc" }], select: { contactId: true, tag: true } }),
    db.operationalEvent.count(),
  ]);
  return { contacts, optOuts, tags, events };
}

async function optOutAt(igsid: string): Promise<Date | null> {
  const row = await db.conversationOptOut.findUnique({
    where: {
      workspaceId_businessInstagramId_recipientHash: {
        workspaceId: WS,
        businessInstagramId: IG,
        recipientHash: hashRecipientId(igsid),
      },
    },
  });
  return row?.stoppedAt ?? null;
}

async function stoppedAt(contactId: string): Promise<Date | null> {
  return (await db.contact.findUniqueOrThrow({ where: { id: contactId } })).automationStoppedAt;
}

// What every run finds in the seeded notifications.
const FOUND = {
  // 450 rows without a DM, 3 with DMs, one of an account no longer
  // connected, one more after the 450 at the same moment; not the one of 31
  // days ago.
  notifications: 455,
  // Each DM once (one was delivered twice); no echo, no unsent message.
  dms: 10,
  stopWords: 7,
  startWords: 1,
  // p_cycle wrote START after its stop.
  people: 6,
  liftedByOwner: 1,
  unknownAccounts: 1,
};

describe.skipIf(!databaseUrl)("the stop-word backfill on Postgres", () => {
  beforeAll(async () => {
    vi.stubEnv("NEXTAUTH_SECRET", "backfill-test-secret");
    sql = new Client({ connectionString: databaseUrl });
    await sql.connect();
    await sql.query(`CREATE SCHEMA "${schema}"`);
    await sql.query(`SET search_path TO "${schema}"`);
    for (const name of readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b))) {
      await sql.query(readFileSync(path.join(migrationsDir, name, "migration.sql"), "utf8"));
    }
    // One connection: the local test server runs every connection in one
    // backend session. The script runs with one connection as well.
    db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl, max: 1 }, { schema }),
    });

    await db.user.create({ data: { id: "u_owner", email: "owner@example.test" } });
    await db.workspace.create({ data: { id: WS, name: "Studio", ownerId: "u_owner" } });
    await db.instagramAccount.create({
      data: { id: "account_bf", workspaceId: WS, instagramId: IG, username: "studio", accessToken: "local-test-only" },
    });
    const contact = (id: string, igsid: string, data: Record<string, unknown> = {}) =>
      db.contact.create({
        data: { id, workspaceId: WS, instagramAccountId: "account_bf", igsid, recipientHash: hashRecipientId(igsid), ...data },
      });
    await contact("c_new", "p_new");
    // Stopped before its stop word in the notifications, record and all.
    await contact("c_already", "p_already", { automationStoppedAt: new Date(T0) });
    // Stopped live later than its earlier stop word.
    await contact("c_later", "p_later", { automationStoppedAt: new Date(T5) });
    await contact("c_lifted", "p_lifted");
    await contact("c_cycle", "p_cycle");
    for (const [igsid, at] of [["p_already", T0], ["p_later", T5]] as const) {
      await db.conversationOptOut.create({
        data: { workspaceId: WS, businessInstagramId: IG, recipientHash: hashRecipientId(igsid), stoppedAt: new Date(at) },
      });
    }
    // The owner lifted p_lifted's opt-out after its stop word, and p_later's
    // once before its.
    const lift = (userId: string, contactId: string, at: number) =>
      db.operationalEvent.create({
        data: {
          workspaceId: WS,
          source: "SYSTEM",
          level: "INFO",
          message: "Opt-out lifted by the owner: automated messages to this person run again",
          payload: { kind: "stop-lifted", userId, contactId },
          createdAt: new Date(at),
        },
      });
    await lift("p_lifted", "c_lifted", T4);
    await lift("p_later", "c_later", T0);

    const store = (id: string, at: number, payload: unknown) =>
      db.webhookEvent.create({ data: { id, payload: payload as object, createdAt: new Date(at) } });
    await store(
      "w_1",
      T1,
      notification([
        {
          id: IG,
          messaging: [
            dm("p_new", "mid_new", "Stopp", T1),
            dm("p_later", "mid_later", "STOP!!!", T1),
            dm("p_cycle", "mid_cycle_stop", "stop", T1),
            // The account's own message, echoed.
            { sender: { id: IG }, recipient: { id: "p_new" }, timestamp: T1, message: { mid: "mid_echo", text: "stop", is_echo: true } },
            // A hand-off word is not applied afterwards.
            dm("p_hand", "mid_hand", "Mensch", T1),
          ],
        },
      ])
    );
    await store(
      "w_2",
      T2,
      notification([
        {
          id: IG,
          standby: [dm("p_nocontact", "mid_nocontact", "abmelden", T2)],
          messaging: [
            dm("p_already", "mid_already", "stopp", T2),
            dm("p_lifted", "mid_lifted", "Stopp", T2),
            // Unsent: B6 removed the content.
            { sender: { id: "p_unsent" }, recipient: { id: IG }, timestamp: T2, message: { mid: "mid_unsent", redacted: true } },
          ],
        },
      ])
    );
    await store(
      "w_3",
      T3,
      notification([
        {
          id: IG,
          messaging: [
            dm("p_cycle", "mid_cycle_start", "START", T3),
            // Meta delivered p_new's stop again.
            dm("p_new", "mid_new", "Stopp", T1),
          ],
        },
      ])
    );
    await store("w_gone", T2, notification([{ id: "ig_gone", messaging: [dm("p_gone", "mid_gone", "Stopp", T2)] }]));
    await store("w_old", NOW - 31 * DAY, notification([{ id: IG, messaging: [dm("p_old", "mid_old", "Stopp", NOW - 31 * DAY)] }]));
    // 450 notifications without a DM, all stored at the same moment, then one
    // more of that moment whose id sorts after them: the batches of 200 go by
    // createdAt and id, so it is read once.
    await sql.query(
      `INSERT INTO "WebhookEvent" (id, payload, status, "createdAt")
       SELECT 'f_' || lpad(i::text, 3, '0'), $1::jsonb, 'PENDING', $2
       FROM generate_series(0, 449) AS i`,
      [JSON.stringify(notification([{ id: IG, changes: [{ field: "comments", value: {} }] }])), new Date(T4)]
    );
    await store("z_batch", T4, notification([{ id: IG, messaging: [dm("p_batch", "mid_batch", "Stopp", T4)] }]));
  }, 120_000);

  afterAll(async () => {
    await db?.$disconnect();
    if (sql) {
      await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await sql.query("SET search_path TO DEFAULT");
      await sql.end();
    }
    vi.unstubAllEnvs();
  });

  it("counts in a dry run and writes nothing", async () => {
    const before = await snapshot();

    const counts: BackfillCounts = await backfillStopWords({ client: db, apply: false, now: NOW, env: ENV });

    expect(counts).toEqual({
      ...FOUND,
      // p_new, and p_later, whose stop moves to the earlier word.
      contacts: 2,
      // p_nocontact (in standby) and p_batch have no contact.
      recordsOnly: 2,
      alreadyStopped: 1,
    });
    expect(await snapshot()).toEqual(before);
  });

  it("writes with --apply the stop, its tag and the opt-out record, a record alone without a contact, and nothing else", async () => {
    const before = await snapshot();

    const counts = await backfillStopWords({ client: db, apply: true, now: NOW, env: ENV });

    expect(counts).toEqual({ ...FOUND, contacts: 2, recordsOnly: 2, alreadyStopped: 1 });
    expect(await stoppedAt("c_new")).toEqual(new Date(T1));
    expect(await optOutAt("p_new")).toEqual(new Date(T1));
    // A stop keeps the earliest time, the record too.
    expect(await stoppedAt("c_later")).toEqual(new Date(T1));
    expect(await optOutAt("p_later")).toEqual(new Date(T1));
    // No contact is created for someone the app has none of.
    expect(await optOutAt("p_nocontact")).toEqual(new Date(T2));
    expect(await optOutAt("p_batch")).toEqual(new Date(T4));
    expect(await db.contact.count({ where: { igsid: { in: ["p_nocontact", "p_batch", "p_hand", "p_gone", "p_old"] } } })).toBe(0);
    // Left as they were: an earlier stop, the owner's lift, a START after the
    // stop, a hand-off word, an unsent message, a notification of 31 days ago.
    expect(await stoppedAt("c_already")).toEqual(new Date(T0));
    expect(await optOutAt("p_already")).toEqual(new Date(T0));
    expect(await stoppedAt("c_lifted")).toBeNull();
    expect(await optOutAt("p_lifted")).toBeNull();
    expect(await stoppedAt("c_cycle")).toBeNull();
    expect(await optOutAt("p_cycle")).toBeNull();
    expect(await optOutAt("p_old")).toBeNull();

    const after = await snapshot();
    expect(after.tags).toEqual([
      ...before.tags,
      { contactId: "c_later", tag: "Abgemeldet" },
      { contactId: "c_new", tag: "Abgemeldet" },
    ].sort((a, b) => a.contactId.localeCompare(b.contactId)));
    // No confirmation, no e-mail, no event: nothing but the state.
    expect(after.events).toBe(before.events);
    expect(await db.dmLog.count()).toBe(0);
    expect(after.optOuts).toHaveLength(before.optOuts.length + 3);
  });

  it("changes nothing when it runs again", async () => {
    const before = await snapshot();

    const counts = await backfillStopWords({ client: db, apply: true, now: NOW, env: ENV });

    expect(counts).toEqual({ ...FOUND, contacts: 0, recordsOnly: 0, alreadyStopped: 5 });
    expect(await snapshot()).toEqual(before);
  });

  it("cannot write in the dry run's transaction", async () => {
    await expect(
      db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        await tx.contact.updateMany({ where: { id: "c_cycle" }, data: { automationStoppedAt: new Date(NOW) } });
      })
    ).rejects.toThrow();
    expect(await stoppedAt("c_cycle")).toBeNull();
  });
});
