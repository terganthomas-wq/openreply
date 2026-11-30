/**
 * B2 (Meta submission plan, part B) against a real Postgres: the migration
 * only adds Workspace.reviewDemo (false for every workspace there is), and
 * the reviewer's demo workspace is created once, under a lock, without
 * touching any row of another workspace except a PENDING invitation to the
 * reviewer address, which it revokes. A reviewer address that already
 * belongs to a normal workspace is refused with nothing written at all.
 * The lock itself is checked in review-demo-workspace.test.ts: on this
 * test's one connection two transactions run one after the other anyway.
 *
 * Skipped without TEST_DATABASE_URL; each run builds its own throwaway schema
 * from prisma/migrations and drops it at the end.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../app/generated/prisma/client";

const state = vi.hoisted(() => ({
  db: undefined as unknown as import("../app/generated/prisma/client").PrismaClient,
}));
vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));

import { builtInMessageDefaults } from "../lib/campaigns/message-defaults";
import {
  DEMO_WORKSPACE_NAME,
  ensureReviewDemoWorkspace,
  ReviewSetupError,
} from "../lib/review-login/demo-workspace";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `review_demo_${randomBytes(4).toString("hex")}`;
const MIGRATION = "20261127180000_review_demo_workspace";
const REVIEWER = "reviewer@example.test";
let sql: Client;

// Every row of every table that belongs to the studio workspace, as JSON.
async function studioRows() {
  const tables = {
    Workspace: `SELECT * FROM "Workspace" WHERE id = 'studio_ws'`,
    WorkspaceMember: `SELECT * FROM "WorkspaceMember" WHERE "workspaceId" = 'studio_ws' ORDER BY id`,
    WorkspaceInvitation: `SELECT * FROM "WorkspaceInvitation" WHERE "workspaceId" = 'studio_ws' ORDER BY id`,
    InstagramAccount: `SELECT * FROM "InstagramAccount" WHERE "workspaceId" = 'studio_ws' ORDER BY id`,
    Automation: `SELECT * FROM "Automation" WHERE "workspaceId" = 'studio_ws' ORDER BY id`,
    Contact: `SELECT * FROM "Contact" WHERE "workspaceId" = 'studio_ws' ORDER BY id`,
    User: `SELECT * FROM "User" WHERE id = 'u_studio'`,
  };
  const out: Record<string, unknown[]> = {};
  for (const [name, query] of Object.entries(tables)) {
    out[name] = (await sql.query(query)).rows;
  }
  return JSON.parse(JSON.stringify(out));
}

async function counts() {
  const row = (
    await sql.query(
      `SELECT
         (SELECT count(*) FROM "User")::int AS users,
         (SELECT count(*) FROM "Workspace")::int AS workspaces,
         (SELECT count(*) FROM "WorkspaceMember")::int AS members,
         (SELECT count(*) FROM "WorkspaceInvitation" WHERE status = 'PENDING')::int AS pending`
    )
  ).rows[0];
  return row as { users: number; workspaces: number; members: number; pending: number };
}

describe.skipIf(!databaseUrl)("the app review's demo workspace on Postgres", () => {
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

    // A workspace written as the previous app wrote it, before the column.
    await sql.query(
      `INSERT INTO "User" (id, email, "updatedAt") VALUES ('u_studio', 'owner@example.test', now())`
    );
    await sql.query(
      `INSERT INTO "Workspace" (id, name, "ownerId", "updatedAt") VALUES ('studio_ws', 'Studio', 'u_studio', now())`
    );
    await sql.query(
      `INSERT INTO "WorkspaceMember" (id, "workspaceId", "userId", role) VALUES ('m_studio', 'studio_ws', 'u_studio', 'OWNER')`
    );
    await sql.query(
      `INSERT INTO "InstagramAccount" (id, "workspaceId", "instagramId", username, "accessToken", "updatedAt")
       VALUES ('acc_studio', 'studio_ws', 'ig_studio', 'studio', 'encrypted', now())`
    );
    await sql.query(
      `INSERT INTO "Automation" (id, "workspaceId", "instagramAccountId", name, "dmMessage", "updatedAt")
       VALUES ('auto_studio', 'studio_ws', 'acc_studio', 'Guide', 'Here {link}', now())`
    );
    await sql.query(
      `INSERT INTO "Contact" (id, "workspaceId", "instagramAccountId", igsid, "recipientHash", "updatedAt")
       VALUES ('contact_studio', 'studio_ws', 'acc_studio', 'igsid_1', 'hash_1', now())`
    );

    await sql.query(readFileSync(path.join(root, MIGRATION, "migration.sql"), "utf8"));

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
    // Every test starts without a reviewer, with one invitation to its address.
    await sql.query(`DELETE FROM "Workspace" WHERE id <> 'studio_ws'`);
    await sql.query(`DELETE FROM "User" WHERE id <> 'u_studio'`);
    await sql.query(`DELETE FROM "WorkspaceInvitation"`);
    await sql.query(
      `INSERT INTO "WorkspaceInvitation" (id, "workspaceId", email, role, token, status, "invitedByUserId", "expiresAt", "updatedAt")
       VALUES ('inv_reviewer', 'studio_ws', '${REVIEWER}', 'ADMIN', 'token_reviewer', 'PENDING', 'u_studio', now() + interval '7 days', now()),
              ('inv_other', 'studio_ws', 'teammate@example.test', 'MEMBER', 'token_other', 'PENDING', 'u_studio', now() + interval '7 days', now())`
    );
  });

  it("adds the column as false to the workspaces there are", async () => {
    const column = (
      await sql.query(
        `SELECT data_type, is_nullable, column_default FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'Workspace' AND column_name = 'reviewDemo'`,
        [schema]
      )
    ).rows[0];
    expect(column).toEqual({ data_type: "boolean", is_nullable: "NO", column_default: "false" });
    const studio = await state.db.workspace.findUniqueOrThrow({ where: { id: "studio_ws" } });
    expect(studio.reviewDemo).toBe(false);
  });

  it("creates the reviewer, its demo workspace with the English texts and the membership, once", async () => {
    const workspace = await ensureReviewDemoWorkspace(REVIEWER);

    expect(workspace).toMatchObject({ name: DEMO_WORKSPACE_NAME, reviewDemo: true });
    expect(workspace.messageDefaults).toEqual(builtInMessageDefaults("en"));
    const user = await state.db.user.findUniqueOrThrow({ where: { email: REVIEWER } });
    expect(user.name).toBe("App reviewer");
    expect(workspace.ownerId).toBe(user.id);
    expect(
      await state.db.workspaceMember.findMany({
        where: { userId: user.id },
        select: { workspaceId: true, role: true },
      })
    ).toEqual([{ workspaceId: workspace.id, role: "OWNER" }]);

    const before = await counts();
    const again = await ensureReviewDemoWorkspace(REVIEWER);
    expect(again.id).toBe(workspace.id);
    expect(await counts()).toEqual(before);
  });

  // S9-C12 (R3K2): on this one connection the second transaction only
  // starts once the first committed, so this is a re-entry right behind the
  // first, not a race; the lock's place is checked in
  // review-demo-workspace.test.ts.
  it("finds the workspace for a second first sign-in right behind the first (sequential re-entry)", async () => {
    const [first, second] = await Promise.all([
      ensureReviewDemoWorkspace(REVIEWER),
      ensureReviewDemoWorkspace(REVIEWER),
    ]);
    expect(second.id).toBe(first.id);
    expect(await state.db.workspace.count({ where: { reviewDemo: true } })).toBe(1);
    expect(await state.db.user.count({ where: { email: REVIEWER } })).toBe(1);
  });

  it("changes no row of another workspace but the invitation to the reviewer address", async () => {
    const before = await studioRows();
    await ensureReviewDemoWorkspace(REVIEWER);
    const after = await studioRows();

    const invitation = (rows: { id: string }[]) => rows.find((row) => row.id === "inv_reviewer");
    expect(invitation(before.WorkspaceInvitation as { id: string }[])).toMatchObject({ status: "PENDING" });
    expect(invitation(after.WorkspaceInvitation as { id: string }[])).toMatchObject({ status: "REVOKED" });

    const withoutIt = (rows: Record<string, unknown[]>) => ({
      ...rows,
      WorkspaceInvitation: rows.WorkspaceInvitation.filter(
        (row) => (row as { id: string }).id !== "inv_reviewer"
      ),
    });
    expect(withoutIt(after)).toEqual(withoutIt(before));
    // The studio workspace never becomes a demo, and the reviewer never a member.
    expect((after.Workspace[0] as { reviewDemo: boolean }).reviewDemo).toBe(false);
    expect(after.WorkspaceMember).toHaveLength(1);
  });

  it("refuses an address that belongs to a normal workspace, and writes nothing", async () => {
    await sql.query(
      `INSERT INTO "User" (id, email, "updatedAt") VALUES ('u_reviewer', '${REVIEWER}', now())`
    );
    await sql.query(
      `INSERT INTO "WorkspaceMember" (id, "workspaceId", "userId", role) VALUES ('m_reviewer', 'studio_ws', 'u_reviewer', 'MEMBER')`
    );
    const before = { rows: await studioRows(), counts: await counts() };

    await expect(ensureReviewDemoWorkspace(REVIEWER)).rejects.toBeInstanceOf(ReviewSetupError);

    expect({ rows: await studioRows(), counts: await counts() }).toEqual(before);
    expect(await state.db.workspace.count({ where: { reviewDemo: true } })).toBe(0);
    // Not even the invitation was revoked: the transaction rolled back.
    expect(
      (await state.db.workspaceInvitation.findUniqueOrThrow({ where: { id: "inv_reviewer" } })).status
    ).toBe("PENDING");
    await sql.query(`DELETE FROM "WorkspaceMember" WHERE id = 'm_reviewer'`);
  });

  it("refuses an address that owns a normal workspace", async () => {
    await sql.query(
      `INSERT INTO "User" (id, email, "updatedAt") VALUES ('u_reviewer', '${REVIEWER}', now())`
    );
    await sql.query(
      `INSERT INTO "Workspace" (id, name, "ownerId", "updatedAt") VALUES ('own_ws', 'Own', 'u_reviewer', now())`
    );
    await expect(ensureReviewDemoWorkspace(REVIEWER)).rejects.toBeInstanceOf(ReviewSetupError);
    expect(await state.db.workspace.count({ where: { reviewDemo: true } })).toBe(0);
  });
});
