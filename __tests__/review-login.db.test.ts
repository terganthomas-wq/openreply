/**
 * B1 (Meta submission plan, part B) against a real Postgres, end to end:
 * the reviewer's password sign-in creates a database session, the real
 * Prisma adapter wrapped in the session guard (lib/auth.ts) returns it, and
 * once the sign-in is switched off every reviewer row goes while the
 * operator's own session row stays as it is. Signed in as the reviewer, the
 * dashboard's list APIs answer from the demo workspace and show nothing of
 * the operator's workspace.
 *
 * Auth.js's request handling is replaced by a small stand-in that does what
 * its session action does with the adapter (look the token up, drop expired
 * rows); everything behind it is the app's own code. Redis is the in-memory
 * stand-in. Skipped without TEST_DATABASE_URL; each run builds its own
 * throwaway schema from prisma/migrations and drops it at the end.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { NextAuthConfig } from "next-auth";
import { PrismaClient } from "../app/generated/prisma/client";
import { FakeRedis } from "./helpers/fake-redis";

const state = vi.hoisted(() => ({
  db: undefined as unknown as import("../app/generated/prisma/client").PrismaClient,
  redis: null as unknown,
  token: null as string | null,
}));

// A stand-in that forwards to the test's client on every use, as the app's
// own lazy client does: lib/auth.ts hands it to the adapter at import time.
vi.mock("@/lib/db/client", () => ({
  prisma: new Proxy(
    {},
    { get: (_target, property) => Reflect.get(state.db as object, property) }
  ),
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => state.redis,
  getDMQueue: () => ({ add: vi.fn() }),
}));
vi.mock("next-auth", () => ({
  default: (config: NextAuthConfig) => ({
    handlers: {},
    signIn: vi.fn(),
    signOut: vi.fn(),
    // What Auth.js's session action does with the adapter.
    auth: async () => {
      if (!state.token) return null;
      const found = await config.adapter!.getSessionAndUser!(state.token);
      if (!found || found.session.expires.getTime() < Date.now()) return null;
      return {
        user: { id: found.user.id, email: found.user.email },
        expires: found.session.expires.toISOString(),
      };
    },
  }),
}));

import { authConfig } from "../lib/auth";
import { hashReviewPassword } from "../lib/review-login/password";
import { signInReviewer } from "../lib/review-login/sign-in";
import { getCurrentWorkspaceContext } from "../lib/workspace-access";
import { GET as listAutomations } from "../app/api/automations/route";
import { GET as listContacts } from "../app/api/contacts/route";
import { GET as listLogs } from "../app/api/logs/route";
import { GET as listAccounts } from "../app/api/instagram/accounts/route";
import { GET as listOffers } from "../app/api/offers/route";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `review_login_${randomBytes(4).toString("hex")}`;
const REVIEWER = "reviewer@example.test";
const PASSWORD = "Rk4!vT9#mQ2zLp7xWc5e";
const OWNER_TOKEN = "2b5c3f9e-1111-4222-8333-944455556666";
let sql: Client;
let reviewEnv: Record<string, string>;

const adapter = () => authConfig.adapter;

async function ownerSession() {
  return state.db.session.findUnique({ where: { sessionToken: OWNER_TOKEN } });
}

async function reviewerRows() {
  return Number(
    (await sql.query(`SELECT count(*)::int AS n FROM "Session" WHERE "sessionToken" LIKE 'rv1.%'`)).rows[0].n
  );
}

async function signIn() {
  const result = await signInReviewer({
    email: REVIEWER,
    password: PASSWORD,
    ip: "203.0.113.7",
    env: reviewEnv,
  });
  if (!result.ok) throw new Error(`sign-in refused: ${result.reason}`);
  return result;
}

async function body(response: Response) {
  return JSON.stringify(await response.json());
}

describe.skipIf(!databaseUrl)("the app review sign-in on Postgres", () => {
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

    // The operator's workspace with a bit of everything, and a session.
    await sql.query(`INSERT INTO "User" (id, email, "updatedAt") VALUES ('u_owner', 'owner@example.test', now())`);
    await sql.query(`INSERT INTO "Workspace" (id, name, "ownerId", "updatedAt") VALUES ('studio_ws', 'Studio', 'u_owner', now())`);
    await sql.query(`INSERT INTO "WorkspaceMember" (id, "workspaceId", "userId", role) VALUES ('m_owner', 'studio_ws', 'u_owner', 'OWNER')`);
    await sql.query(
      `INSERT INTO "InstagramAccount" (id, "workspaceId", "instagramId", username, "accessToken", "updatedAt")
       VALUES ('acc_studio', 'studio_ws', 'ig_studio', 'studio_handle', 'encrypted', now())`
    );
    await sql.query(
      `INSERT INTO "Automation" (id, "workspaceId", "instagramAccountId", name, "dmMessage", "updatedAt")
       VALUES ('auto_studio', 'studio_ws', 'acc_studio', 'Studio guide', 'Here {link}', now())`
    );
    await sql.query(
      `INSERT INTO "Contact" (id, "workspaceId", "instagramAccountId", igsid, "recipientHash", username, "updatedAt")
       VALUES ('contact_studio', 'studio_ws', 'acc_studio', 'igsid_studio', 'hash_studio', 'follower_handle', now())`
    );
    await sql.query(
      `INSERT INTO "Offer" (id, "workspaceId", name, "offerButtonLabel", "cardTitle", "cardButtonLabel", "destinationUrl", "linkSlug",
                            "tagOffered", "tagInterested", "tagSent", "tagClicked", "updatedAt")
       VALUES ('offer_studio', 'studio_ws', 'Studio offer', 'Yes', 'Card', 'Get', 'https://example.test/guide', 'slug_studio',
               'o', 'i', 's', 'c', now())`
    );
    await sql.query(
      `INSERT INTO "DmLog" (id, "workspaceId", "automationId", "instagramAccountId", "commenterId", "commentText", "commentId", status, "updatedAt")
       VALUES ('log_studio', 'studio_ws', 'auto_studio', 'acc_studio', 'igsid_studio', 'studio comment', 'comment_studio', 'SENT', now())`
    );
    await sql.query(
      `INSERT INTO "Session" (id, "sessionToken", "userId", expires) VALUES ('s_owner', $1, 'u_owner', now() + interval '20 days')`,
      [OWNER_TOKEN]
    );

    state.db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl, max: 1 }, { schema }),
    });
    reviewEnv = {
      REVIEW_LOGIN_EMAIL: REVIEWER,
      REVIEW_LOGIN_PASSWORD_HASH: await hashReviewPassword(PASSWORD),
      REVIEW_LOGIN_UNTIL: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10),
      NEXTAUTH_SECRET: "a-test-secret-of-some-length",
      ALLOWED_EMAILS: "owner@example.test",
    };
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
    state.redis = new FakeRedis();
    state.token = null;
    for (const [key, value] of Object.entries(reviewEnv)) vi.stubEnv(key, value);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("creates a reviewer session the guarded adapter returns, and the operator's stays as it was", async () => {
    const before = await ownerSession();
    const { sessionToken, expires } = await signIn();

    const row = await state.db.session.findUniqueOrThrow({ where: { sessionToken } });
    expect(row.expires.toISOString()).toBe(expires.toISOString());
    const found = await adapter().getSessionAndUser!(sessionToken);
    expect(found?.user.email).toBe(REVIEWER);

    // Auth.js asks the adapter to extend a session on use: not this one.
    await adapter().updateSession!({ sessionToken, expires: new Date(Date.now() + 30 * 86_400_000) });
    const after = await state.db.session.findUniqueOrThrow({ where: { sessionToken } });
    expect(after.expires.toISOString()).toBe(expires.toISOString());

    expect((await adapter().getSessionAndUser!(OWNER_TOKEN))?.user.email).toBe("owner@example.test");
    expect(await ownerSession()).toEqual(before);
  });

  it("answers from the demo workspace and shows nothing of the operator's", async () => {
    const { sessionToken } = await signIn();
    state.token = sessionToken;

    const context = await getCurrentWorkspaceContext();
    expect(context?.workspace).toMatchObject({ name: "Demo workspace", reviewDemo: true });

    const responses = [
      await listAutomations(new NextRequest("https://app.test/api/automations")),
      await listContacts(new NextRequest("https://app.test/api/contacts")),
      await listLogs(new NextRequest("https://app.test/api/logs")),
      await listAccounts(),
      await listOffers(new NextRequest("https://app.test/api/offers")),
    ];
    const seen = (await Promise.all(responses.map(body))).join("\n");
    for (const response of responses) expect(response.status).toBe(200);
    for (const studio of [
      "auto_studio",
      "Studio guide",
      "contact_studio",
      "follower_handle",
      "log_studio",
      "studio comment",
      "acc_studio",
      "studio_handle",
      "offer_studio",
      "Studio offer",
    ]) {
      expect(seen, studio).not.toContain(studio);
    }

    // The same APIs show them to the operator: the check above is meaningful.
    state.token = OWNER_TOKEN;
    const own = (
      await Promise.all(
        [
          await listAutomations(new NextRequest("https://app.test/api/automations")),
          await listContacts(new NextRequest("https://app.test/api/contacts")),
          await listLogs(new NextRequest("https://app.test/api/logs")),
          await listAccounts(),
          await listOffers(new NextRequest("https://app.test/api/offers")),
        ].map(body)
      )
    ).join("\n");
    for (const studio of ["auto_studio", "contact_studio", "log_studio", "acc_studio", "offer_studio"]) {
      expect(own, studio).toContain(studio);
    }
  });

  it("ends every reviewer session once the sign-in is off, and only those", async () => {
    const first = await signIn();
    const second = await signIn();
    expect(await reviewerRows()).toBeGreaterThanOrEqual(2);
    const before = await ownerSession();

    vi.stubEnv("REVIEW_LOGIN_UNTIL", "2020-01-01");

    expect(await adapter().getSessionAndUser!(first.sessionToken)).toBeNull();
    expect(await reviewerRows()).toBe(0);
    expect(await adapter().getSessionAndUser!(second.sessionToken)).toBeNull();
    expect((await adapter().getSessionAndUser!(OWNER_TOKEN))?.user.email).toBe("owner@example.test");
    expect(await ownerSession()).toEqual(before);
  });
});
