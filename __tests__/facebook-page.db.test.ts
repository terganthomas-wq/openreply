/**
 * B4 (Meta submission plan, part B) against a real Postgres: the migration
 * only adds the four Page columns (NULL for every existing account), the
 * worker's due query takes exactly the accounts it should (10 at most, the
 * longest connected first), its conditional write loses against a reconnect
 * in between, and a found Page that is no longer shared keeps its name and
 * writes one WARNING.
 *
 * Meta is fetch answered here, Redis (the account pause) is an in-memory
 * stand-in. Skipped without TEST_DATABASE_URL; each run builds its own
 * throwaway schema from prisma/migrations and drops it at the end.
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
}));

vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => state.redis,
  getDMQueue: () => ({ add: vi.fn() }),
}));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: () => "local-test-token" }));

import { recheckFacebookPages } from "../lib/instagram/facebook-page-check";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `facebook_page_${randomBytes(4).toString("hex")}`;
const MIGRATION = "20261127190000_instagram_facebook_page";
const PAGE_COLUMNS = ["facebookPageId", "facebookPageName", "facebookPageStatus", "facebookPageReadAt"];
const NOW = new Date("2026-11-27T12:00:00.000Z").getTime();
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
let sql: Client;
let before: Record<string, unknown>;
let after: Record<string, unknown>;
let pagesAnswer: () => Response | Promise<Response>;
let metaCalls: number;

function sweep() {
  return recheckFacebookPages({ clock: () => NOW, sleep: async () => {} });
}

describe.skipIf(!databaseUrl)("the Facebook Page columns and the daily read on Postgres", () => {
  beforeAll(async () => {
    sql = new Client({ connectionString: databaseUrl });
    await sql.connect();
    await sql.query(`CREATE SCHEMA "${schema}"`);
    await sql.query(`SET search_path TO "${schema}"`);
    const root = path.join(__dirname, "..", "prisma", "migrations");
    const dirs = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    expect(dirs).toContain(MIGRATION);
    for (const name of dirs.filter((name) => name !== MIGRATION)) {
      await sql.query(readFileSync(path.join(root, name, "migration.sql"), "utf8"));
    }

    // An account connected before the migration, written as the previous
    // app wrote it.
    await sql.query(
      `INSERT INTO "User" (id, email, "updatedAt") VALUES ('u_owner', 'owner@example.test', now())`
    );
    await sql.query(
      `INSERT INTO "Workspace" (id, name, "ownerId", "updatedAt") VALUES ('workspace_db', 'Studio', 'u_owner', now())`
    );
    await sql.query(
      `INSERT INTO "InstagramAccount"
        (id, "workspaceId", "instagramId", username, provider, "metaLogin", "accessToken", "webhookSubscribed", "connectedAt", "updatedAt")
       VALUES ('account_db', 'workspace_db', 'ig_db', 'studio', 'META', 'UNIFIED', 'encrypted', true, '2026-11-01T00:00:00.000Z', '2026-11-20T10:00:00.000Z')`
    );
    before = (await sql.query(`SELECT * FROM "InstagramAccount" WHERE id = 'account_db'`)).rows[0];

    await sql.query(readFileSync(path.join(root, MIGRATION, "migration.sql"), "utf8"));
    after = (await sql.query(`SELECT * FROM "InstagramAccount" WHERE id = 'account_db'`)).rows[0];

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
    state.redis = new FakeRedis();
    metaCalls = 0;
    pagesAnswer = () =>
      Response.json({
        data: [{ id: "page_db", name: "Studio Page", instagram_business_account: { id: "ig_db" } }],
      });
    await state.db.instagramAccount.deleteMany({ where: { id: { not: "account_db" } } });
    await state.db.instagramAccount.update({
      where: { id: "account_db" },
      data: {
        facebookPageId: null,
        facebookPageName: null,
        facebookPageStatus: null,
        facebookPageReadAt: null,
      },
    });
    await state.db.operationalEvent.deleteMany({});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input));
        expect(`${url.origin}${url.pathname}`).toBe("https://graph.facebook.com/v25.0/me/accounts");
        metaCalls += 1;
        return pagesAnswer();
      })
    );
    vi.stubEnv("META_GRAPH_API_VERSION", "v25.0");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("adds the four columns, NULL, without touching an existing account", () => {
    for (const column of PAGE_COLUMNS) {
      expect(before, column).not.toHaveProperty(column);
      expect(after[column], column).toBeNull();
    }
    expect(after).toMatchObject(before);
  });

  it("reads only the accounts that are due, at most 10 a sweep, the longest connected first", async () => {
    const base = {
      workspaceId: "workspace_db",
      username: "x",
      provider: "META" as const,
      metaLogin: "UNIFIED" as const,
      accessToken: "encrypted",
    };
    await state.db.instagramAccount.createMany({
      data: [
        // Not due, for every reason the query knows.
        { ...base, id: "fresh", instagramId: "ig_fresh", facebookPageReadAt: new Date(NOW - HOUR), connectedAt: new Date(NOW - 99 * DAY) },
        { ...base, id: "ig_login", instagramId: "ig_login", metaLogin: "INSTAGRAM", connectedAt: new Date(NOW - 99 * DAY) },
        { ...base, id: "zernio", instagramId: "ig_zernio", provider: "ZERNIO", accessToken: "", zernioAccountId: "z_1", connectedAt: new Date(NOW - 99 * DAY) },
        { ...base, id: "no_token", instagramId: "ig_no_token", accessToken: "", connectedAt: new Date(NOW - 99 * DAY) },
        { ...base, id: "incident", instagramId: "ig_incident", connectionLostAt: new Date(NOW - HOUR), connectionCheckFailedAt: new Date(NOW - 2 * HOUR), connectedAt: new Date(NOW - 99 * DAY) },
        { ...base, id: "strike", instagramId: "ig_strike", connectionCheckFailedAt: new Date(NOW - HOUR), connectedAt: new Date(NOW - 99 * DAY) },
        // Due: read 25 hours ago, and eleven never read (with account_db, twelve).
        { ...base, id: "old", instagramId: "ig_old", facebookPageReadAt: new Date(NOW - 25 * HOUR), facebookPageStatus: "none", connectedAt: new Date(NOW - 50 * DAY) },
        ...Array.from({ length: 10 }, (_, i) => ({
          ...base,
          id: `new_${i}`,
          instagramId: `ig_new_${i}`,
          connectedAt: new Date(NOW - (40 - i) * DAY),
        })),
      ],
    });

    const first = await sweep();
    expect(first.accounts).toBe(10);
    expect(metaCalls).toBe(10);
    const readIds = (
      await state.db.instagramAccount.findMany({
        where: { facebookPageReadAt: new Date(NOW) },
        select: { id: true },
        orderBy: { id: "asc" },
      })
    ).map((row) => row.id);
    // account_db (connected 2026-11-01) is the newest of the twelve: it waits
    // with new_9 for the next sweep.
    expect(readIds).toEqual(["new_0", "new_1", "new_2", "new_3", "new_4", "new_5", "new_6", "new_7", "new_8", "old"]);

    const second = await sweep();
    expect(second.accounts).toBe(2);
    expect(metaCalls).toBe(12);
    expect((await state.db.instagramAccount.findUniqueOrThrow({ where: { id: "account_db" } })).facebookPageStatus).toBe("found");

    expect((await sweep()).accounts).toBe(0);
    expect(metaCalls).toBe(12);
    for (const id of ["fresh", "ig_login", "zernio", "no_token", "incident", "strike"]) {
      const row = await state.db.instagramAccount.findUniqueOrThrow({ where: { id } });
      expect(row.facebookPageReadAt?.getTime() ?? null, id).not.toBe(NOW);
    }
  });

  it("loses against a reconnect that wrote while the read waited for Meta", async () => {
    pagesAnswer = async () => {
      // As text: the column has no time zone, and Prisma reads it as UTC.
      await sql.query(
        `UPDATE "${schema}"."InstagramAccount" SET "facebookPageStatus" = 'granted', "facebookPageName" = 'From the reconnect', "facebookPageReadAt" = $1 WHERE id = 'account_db'`,
        [new Date(NOW - 60_000).toISOString()]
      );
      return Response.json({ data: [] });
    };

    const summary = await sweep();

    expect(summary.outcomes).toEqual({ superseded: 1 });
    expect(await state.db.instagramAccount.findUniqueOrThrow({ where: { id: "account_db" } })).toMatchObject({
      facebookPageStatus: "granted",
      facebookPageName: "From the reconnect",
      facebookPageReadAt: new Date(NOW - 60_000),
    });
    expect(await state.db.operationalEvent.count()).toBe(0);
  });

  it("keeps the name of a found Page that is no longer shared, and writes one WARNING", async () => {
    await state.db.instagramAccount.update({
      where: { id: "account_db" },
      data: {
        facebookPageId: "page_db",
        facebookPageName: "Studio Page",
        facebookPageStatus: "found",
        facebookPageReadAt: new Date(NOW - 25 * HOUR),
      },
    });
    pagesAnswer = () => Response.json({ data: [] });

    await sweep();

    expect(await state.db.instagramAccount.findUniqueOrThrow({ where: { id: "account_db" } })).toMatchObject({
      facebookPageId: "page_db",
      facebookPageName: "Studio Page",
      facebookPageStatus: "none",
      facebookPageReadAt: new Date(NOW),
    });
    const events = await state.db.operationalEvent.findMany();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      workspaceId: "workspace_db",
      source: "WORKER",
      level: "WARNING",
      payload: { kind: "facebook-page", via: "check", account: "studio", status: "none", page: "Studio Page" },
    });
  });
});
