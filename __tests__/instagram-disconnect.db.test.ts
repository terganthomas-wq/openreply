/**
 * B3 (Meta submission plan, part B) against a real Postgres: "Trennen"
 * deletes exactly the account it names, with its campaign, DM log, contact
 * and tag through the cascades, and nothing of the other account; without
 * an id, or with another workspace's id, nothing is deleted. In the app
 * review's demo workspace the earliest connected account stays.
 *
 * Skipped without TEST_DATABASE_URL; each run builds its own throwaway schema
 * from prisma/migrations and drops it at the end.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../app/generated/prisma/client";

const state = vi.hoisted(() => ({
  db: undefined as unknown as import("../app/generated/prisma/client").PrismaClient,
  context: null as unknown,
}));

vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));
vi.mock("@/lib/auth", () => ({ getCurrentUserId: vi.fn(), auth: vi.fn() }));
vi.mock("@/lib/workspace-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/workspace-access")>()),
  getCurrentWorkspaceContext: async () => state.context,
}));

import { POST } from "../app/api/instagram/disconnect/route";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `instagram_disconnect_${randomBytes(4).toString("hex")}`;
let sql: Client;

function disconnect(body: unknown) {
  return POST(
    new NextRequest("https://app.test/api/instagram/disconnect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  );
}

function signedIn(workspaceId: string, reviewDemo = false) {
  return {
    userId: "u_owner",
    workspaceId,
    workspace: { id: workspaceId, reviewDemo },
    role: "OWNER" as const,
  };
}

async function counts(workspaceId: string) {
  const row = (
    await sql.query(
      `SELECT
         (SELECT count(*) FROM "InstagramAccount" WHERE "workspaceId" = $1)::int AS accounts,
         (SELECT count(*) FROM "Automation" WHERE "workspaceId" = $1)::int AS campaigns,
         (SELECT count(*) FROM "DmLog" WHERE "workspaceId" = $1)::int AS logs,
         (SELECT count(*) FROM "Contact" WHERE "workspaceId" = $1)::int AS contacts,
         (SELECT count(*) FROM "ContactTag" WHERE "workspaceId" = $1)::int AS tags`,
      [workspaceId]
    )
  ).rows[0];
  return row as { accounts: number; campaigns: number; logs: number; contacts: number; tags: number };
}

// One account with a campaign, a DM log and a contact with a tag.
async function seedAccount(workspaceId: string, key: string, connectedAt: string) {
  await sql.query(
    `INSERT INTO "InstagramAccount" (id, "workspaceId", "instagramId", username, "accessToken", "connectedAt", "updatedAt")
     VALUES ($1, $2, $3, $4, 'encrypted', $5, now())`,
    [`acc_${key}`, workspaceId, `ig_${key}`, `user_${key}`, connectedAt]
  );
  await sql.query(
    `INSERT INTO "Automation" (id, "workspaceId", "instagramAccountId", name, "dmMessage", "updatedAt")
     VALUES ($1, $2, $3, 'Guide', 'Here {link}', now())`,
    [`auto_${key}`, workspaceId, `acc_${key}`]
  );
  await sql.query(
    `INSERT INTO "DmLog" (id, "workspaceId", "automationId", "instagramAccountId", "commenterId", "commentText", "commentId", "updatedAt")
     VALUES ($1, $2, $3, $4, 'igsid_1', 'GUIDE', $5, now())`,
    [`log_${key}`, workspaceId, `auto_${key}`, `acc_${key}`, `comment_${key}`]
  );
  await sql.query(
    `INSERT INTO "Contact" (id, "workspaceId", "instagramAccountId", igsid, "recipientHash", "updatedAt")
     VALUES ($1, $2, $3, 'igsid_1', $4, now())`,
    [`contact_${key}`, workspaceId, `acc_${key}`, `hash_${key}`]
  );
  await sql.query(
    `INSERT INTO "ContactTag" (id, "workspaceId", "contactId", tag) VALUES ($1, $2, $3, 'guide')`,
    [`tag_${key}`, workspaceId, `contact_${key}`]
  );
}

describe.skipIf(!databaseUrl)("disconnecting an Instagram account on Postgres", () => {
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
    for (const name of dirs) {
      await sql.query(readFileSync(path.join(root, name, "migration.sql"), "utf8"));
    }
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
    await sql.query(`DELETE FROM "Workspace"`);
    await sql.query(`DELETE FROM "User"`);
    await sql.query(`INSERT INTO "User" (id, email, "updatedAt") VALUES ('u_owner', 'owner@example.test', now())`);
    await sql.query(
      `INSERT INTO "Workspace" (id, name, "ownerId", "updatedAt", "reviewDemo") VALUES
        ('ws_studio', 'Studio', 'u_owner', now(), false),
        ('ws_other', 'Other', 'u_owner', now(), false),
        ('ws_demo', 'Demo', 'u_owner', now(), true)`
    );
    await seedAccount("ws_studio", "one", "2026-11-01T00:00:00.000Z");
    await seedAccount("ws_studio", "two", "2026-11-02T00:00:00.000Z");
    await seedAccount("ws_other", "other", "2026-11-01T00:00:00.000Z");
    state.context = signedIn("ws_studio");
    // No operator e-mail here: the demo case checks the lock, not the mail.
    vi.stubEnv("OPERATOR_EMAILS", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("deletes the named account with its campaign, DM log, contact and tag, and nothing of the other", async () => {
    const response = await disconnect({ instagramAccountId: "acc_one" });

    expect(response.status).toBe(200);
    expect(await counts("ws_studio")).toEqual({ accounts: 1, campaigns: 1, logs: 1, contacts: 1, tags: 1 });
    const left = await state.db.instagramAccount.findMany({ select: { id: true }, orderBy: { id: "asc" } });
    expect(left.map((row) => row.id)).toEqual(["acc_other", "acc_two"]);
    expect(await state.db.automation.findUnique({ where: { id: "auto_two" } })).not.toBeNull();
    const events = await state.db.operationalEvent.findMany();
    expect(events).toEqual([
      expect.objectContaining({
        workspaceId: "ws_studio",
        level: "WARNING",
        message: "Instagram account @user_one disconnected: 1 campaigns and 1 contacts deleted",
      }),
    ]);
  });

  it("deletes nothing without an id", async () => {
    for (const body of ["", "{}", { instagramAccountId: "" }, { instagramAccountId: 7 }]) {
      const response = await disconnect(body);
      expect(response.status).toBe(400);
    }
    expect(await counts("ws_studio")).toEqual({ accounts: 2, campaigns: 2, logs: 2, contacts: 2, tags: 2 });
  });

  it("deletes nothing for another workspace's account", async () => {
    const response = await disconnect({ instagramAccountId: "acc_other" });
    expect(response.status).toBe(404);
    expect(await counts("ws_other")).toEqual({ accounts: 1, campaigns: 1, logs: 1, contacts: 1, tags: 1 });
    expect(await counts("ws_studio")).toEqual({ accounts: 2, campaigns: 2, logs: 2, contacts: 2, tags: 2 });
  });

  it("keeps the demo workspace's earliest connected account and lets a later one go", async () => {
    await seedAccount("ws_demo", "reviewer", "2026-12-02T00:00:00.000Z");
    await seedAccount("ws_demo", "demo", "2026-12-01T00:00:00.000Z");
    state.context = signedIn("ws_demo", true);

    const locked = await disconnect({ instagramAccountId: "acc_demo" });
    expect(locked.status).toBe(403);
    expect(await locked.json()).toEqual({ success: false, error: "demo_account_locked" });
    expect(await counts("ws_demo")).toEqual({ accounts: 2, campaigns: 2, logs: 2, contacts: 2, tags: 2 });

    const other = await disconnect({ instagramAccountId: "acc_reviewer" });
    expect(other.status).toBe(200);
    const left = await state.db.instagramAccount.findMany({
      where: { workspaceId: "ws_demo" },
      select: { id: true },
    });
    expect(left.map((row) => row.id)).toEqual(["acc_demo"]);
  });
});
