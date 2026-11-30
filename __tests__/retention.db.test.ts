/**
 * E3 (Meta submission plan, part B, Sammel-Stufe S9-B1) against a real
 * Postgres: the retention deletes the stored Meta notifications older than 30
 * days, in every status, oldest first and in batches, and keeps every younger
 * row, also one a minute short of 30 days; a second run deletes nothing; and
 * the sweep's ad lookup reads exactly as far back as rows are kept.
 *
 * No migration comes with it: the createdAt index exists since
 * 20261127090000_messaging_silence. The queue is never reached. Skipped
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

const state = vi.hoisted(() => ({
  db: undefined as unknown as import("../app/generated/prisma/client").PrismaClient,
}));

vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));
vi.mock("@/lib/queue/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue/client")>()),
  getDMQueue: () => {
    throw new Error("no queue in this test");
  },
  getRedisConnection: () => {
    throw new Error("no Redis in this test");
  },
}));

import { deleteOldWebhookEvents } from "../lib/ops/retention";
import { adMediaFor } from "../lib/polling/comment-reconciler";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `retention_${randomBytes(4).toString("hex")}`;
const migrationsDir = path.join(__dirname, "..", "prisma", "migrations");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// The ad lookup compares with the database's own now(), so the rows are
// written relative to the real time of this run.
const BASE = Date.now();
const ago = (ms: number) => new Date(BASE - ms);
const POST = "18000000000000099";
let sql: Client;

const comment = (mediaId: string, originalMediaId?: string) => ({
  object: "instagram",
  entry: [
    {
      id: "ig_retention",
      time: 1,
      changes: [
        {
          field: "comments",
          value: {
            id: `comment_${mediaId}`,
            text: "LINK",
            from: { id: "person_retention", username: "someone" },
            media: originalMediaId
              ? { id: mediaId, original_media_id: originalMediaId, media_product_type: "AD" }
              : { id: mediaId },
          },
        },
      ],
    },
  ],
});

type Row = {
  id: string;
  createdAt: Date;
  status: "PENDING" | "PROCESSED" | "FAILED";
  payload: unknown;
  workspaceId?: string;
};
const OLD: Row[] = [
  { id: "old_1", createdAt: ago(45 * DAY), status: "PROCESSED", payload: comment(POST) },
  { id: "old_2", createdAt: ago(40 * DAY), status: "FAILED", payload: comment(POST), workspaceId: "workspace_r" },
  { id: "old_3", createdAt: ago(31 * DAY + 2 * MINUTE), status: "PENDING", payload: comment(POST) },
  { id: "old_4", createdAt: ago(31 * DAY + MINUTE), status: "PROCESSED", payload: comment("ad_old", POST) },
  { id: "old_5", createdAt: ago(31 * DAY), status: "FAILED", payload: comment(POST) },
];
const KEPT: Row[] = [
  { id: "edge_pending", createdAt: ago(30 * DAY - MINUTE), status: "PENDING", payload: comment(POST) },
  { id: "edge_processed", createdAt: ago(30 * DAY - MINUTE), status: "PROCESSED", payload: comment(POST) },
  { id: "edge_failed", createdAt: ago(30 * DAY - MINUTE), status: "FAILED", payload: comment(POST), workspaceId: "workspace_r" },
  { id: "ad_recent", createdAt: ago(29 * DAY), status: "PROCESSED", payload: comment("ad_new", POST) },
  { id: "now_pending", createdAt: ago(0), status: "PENDING", payload: comment(POST) },
  { id: "now_processed", createdAt: ago(0), status: "PROCESSED", payload: comment(POST) },
  { id: "now_failed", createdAt: ago(0), status: "FAILED", payload: comment(POST) },
];

async function storedIds(): Promise<string[]> {
  return (await state.db.webhookEvent.findMany({ select: { id: true }, orderBy: { id: "asc" } })).map((row) => row.id);
}

describe.skipIf(!databaseUrl)("the retention of stored notifications on Postgres", () => {
  beforeAll(async () => {
    sql = new Client({ connectionString: databaseUrl });
    await sql.connect();
    await sql.query(`CREATE SCHEMA "${schema}"`);
    await sql.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    for (const name of dirs) {
      await sql.query(readFileSync(path.join(migrationsDir, name, "migration.sql"), "utf8"));
    }

    // One connection: the local test server runs every connection in one
    // backend session, where two statements at once garble each other.
    state.db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl, max: 1 }, { schema }),
    });
    await state.db.user.create({ data: { id: "u_retention", email: "retention@example.test" } });
    await state.db.workspace.create({ data: { id: "workspace_r", name: "Studio", ownerId: "u_retention" } });
    for (const row of [...OLD, ...KEPT]) {
      await state.db.webhookEvent.create({
        data: {
          id: row.id,
          object: "instagram",
          payload: row.payload as Prisma.InputJsonValue,
          status: row.status,
          createdAt: row.createdAt,
          workspaceId: row.workspaceId ?? null,
        },
      });
    }
  }, 60_000);

  afterAll(async () => {
    await state.db?.$disconnect();
    if (sql) {
      await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await sql.query("SET search_path TO DEFAULT");
      await sql.end();
    }
  });

  it("finds an ad copy through a comment of 29 days, not through one of 31 days", async () => {
    await expect(adMediaFor(POST)).resolves.toEqual(["ad_new"]);
  });

  it("deletes only the rows older than 30 days, oldest first, in batches", async () => {
    const now = new Date(BASE);

    // One batch of two: the two oldest go, the rest waits for the next run.
    await expect(deleteOldWebhookEvents({ now, batchSize: 2, maxBatches: 1 })).resolves.toEqual({
      deleted: 2,
      complete: false,
    });
    expect(await storedIds()).toEqual(
      [...OLD.slice(2), ...KEPT].map((row) => row.id).sort((a, b) => a.localeCompare(b))
    );

    // Batches of two (2, then 1): the other three old rows, in every status.
    await expect(deleteOldWebhookEvents({ now, batchSize: 2 })).resolves.toEqual({
      deleted: 3,
      complete: true,
    });
    expect(await storedIds()).toEqual(KEPT.map((row) => row.id).sort((a, b) => a.localeCompare(b)));

    // Every kept row is unchanged, and the workspace of a deleted row stays.
    for (const row of KEPT) {
      const stored = await state.db.webhookEvent.findUniqueOrThrow({ where: { id: row.id } });
      expect(stored.status, row.id).toBe(row.status);
      expect(stored.createdAt.getTime(), row.id).toBe(row.createdAt.getTime());
      expect(stored.payload, row.id).toEqual(row.payload);
    }
    await expect(state.db.workspace.count({ where: { id: "workspace_r" } })).resolves.toBe(1);
  });

  it("deletes nothing on a second run", async () => {
    await expect(deleteOldWebhookEvents({ now: new Date(BASE), batchSize: 2 })).resolves.toEqual({
      deleted: 0,
      complete: true,
    });
    expect(await storedIds()).toHaveLength(KEPT.length);
  });

  it("still finds the ad copy of 29 days after the deletion", async () => {
    await expect(adMediaFor(POST)).resolves.toEqual(["ad_new"]);
  });
});
