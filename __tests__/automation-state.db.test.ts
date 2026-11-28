/**
 * B5 (Meta submission plan, part B) against a real Postgres: the migration
 * only adds columns that start NULL and an empty table; a pause never gets
 * shorter and keeps a hand-off a hand-off, also when two are written at
 * once; a stop keeps its earliest time with its opt-out record, and a start
 * lifts only the stop; the clean-up after a stop touches only the person's
 * open offers; the hand-off e-mail is claimed once; the sweep's kept-back
 * people come from the account's state and its opt-out records; and an
 * opt-out outlives "Trennen" and a reconnect (plan S7 amendment B), through
 * the worker's comment and message jobs.
 *
 * What these rules rest on are where clauses no mock evaluates: the
 * conditional writes of a pause and a stop, the e-mail's claim, the cascade
 * of the account row, the indexes the sweep reads. Instagram, Redis, the
 * queue, the usage counter and the hourly limiter are replaced. Skipped
 * without TEST_DATABASE_URL; each run builds its own throwaway schema from
 * prisma/migrations and drops it at the end.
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
  removed: [] as string[],
}));
const { mockQueueAdd, mockSendPrivateReply, mockSendDirectMessage } = vi.hoisted(() => ({
  mockQueueAdd: vi.fn(),
  mockSendPrivateReply: vi.fn(),
  mockSendDirectMessage: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({
    add: mockQueueAdd,
    remove: async (id: string) => {
      state.removed.push(id);
      return 1;
    },
  }),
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
// Closed: a Meta function these paths start to use without a mock here fails
// the suite instead of calling Instagram.
vi.mock("@/lib/meta/client", () => {
  class MetaApiError extends Error {
    code: number;
    subcode: number | undefined;
    constructor(code: number, subcode: number | undefined, _trace: string | undefined, message: string) {
      super(message);
      this.code = code;
      this.subcode = subcode;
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
    sendDirectMessage: mockSendDirectMessage,
    MetaApiError,
    TokenExpiredError,
    RateLimitError,
  };
});
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: () => "local-test-only" }));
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
import {
  cleanUpAfterStop,
  liftStop,
  pauseContact,
  stopContact,
} from "../lib/conversation/automation-state";
import { sendHandoffMail } from "../lib/ops/handoff-mail";
import type { MailTransport } from "../lib/ops/mail";
import { isKeptBack, keptBackAuthors } from "../lib/polling/comment-reconciler";
import { hashRecipientId } from "../lib/tracking/server";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `automation_state_${randomBytes(4).toString("hex")}`;
const MIGRATION = "20261127210000_b5_conversation_controls";
const migrationsDir = path.join(__dirname, "..", "prisma", "migrations");
const NOW = Date.parse("2026-11-27T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WS = "workspace_b5";
const IG = "ig_b5";
const ENV = { DEFAULT_LOCALE: "de", NEXTAUTH_URL: "https://app.example.test" };
let sql: Client;
let before: Record<string, Record<string, unknown>>;
let after: Record<string, Record<string, unknown>>;

async function contactRow(id: string) {
  return state.db.contact.findUniqueOrThrow({ where: { id }, include: { tags: true } });
}

async function seedContact(id: string, igsid: string, data: Record<string, unknown> = {}, accountId = "account_b5") {
  await state.db.contact.create({
    data: {
      id,
      workspaceId: WS,
      instagramAccountId: accountId,
      igsid,
      recipientHash: hashRecipientId(igsid),
      ...data,
    },
  });
}

describe.skipIf(!databaseUrl)("B5 state on Postgres", () => {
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

    // Rows as the previous web app and worker wrote them.
    await sql.query(`
      INSERT INTO "User" (id, email, "updatedAt") VALUES ('u_owner', 'owner@example.test', now());
      INSERT INTO "Workspace" (id, name, "ownerId", "updatedAt") VALUES ('${WS}', 'Studio', 'u_owner', now());
      INSERT INTO "InstagramAccount" (id, "workspaceId", "instagramId", username, "accessToken", "updatedAt")
        VALUES ('account_b5', '${WS}', '${IG}', 'studio', 'local-test-only', now());
      INSERT INTO "Contact" (id, "workspaceId", "instagramAccountId", igsid, username, "recipientHash", "lastInteractionAt", "updatedAt")
        VALUES ('c_old_a', '${WS}', 'account_b5', 'person_old_a', 'anna', 'hash_a', '2026-11-26T10:00:00.000Z', now()),
               ('c_old_b', '${WS}', 'account_b5', 'person_old_b', NULL, 'hash_b', NULL, now());
      INSERT INTO "ContactTag" (id, "workspaceId", "contactId", tag) VALUES ('t_old_a', '${WS}', 'c_old_a', 'Guide angeboten');
    `);
    const rows = async () =>
      Object.fromEntries(
        (await sql.query(`SELECT * FROM "Contact" ORDER BY id`)).rows.map((row) => [row.id, row])
      );
    before = await rows();
    for (const name of dirs.filter((name) => name >= MIGRATION)) await migrate(name);
    after = await rows();

    // One connection: the local test server runs every connection in one
    // backend session, where two statements at once garble each other. The
    // writes below still interleave at every await, as two jobs do.
    state.db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl, max: 1 }, { schema }),
    });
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
    for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
    state.redis = new FakeRedis();
    state.removed = [];
    mockQueueAdd.mockReset().mockResolvedValue({});
    mockSendPrivateReply.mockReset().mockResolvedValue({ recipient_id: "p", message_id: "m" });
    mockSendDirectMessage.mockReset().mockResolvedValue({ recipient_id: "p", message_id: "m" });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("adds the state columns NULL and an empty opt-out table, and keeps every existing contact", async () => {
    for (const [id, row] of Object.entries(before)) {
      for (const column of [
        "automationPausedUntil",
        "automationPauseReason",
        "humanRequestedAt",
        "handoffMailSentAt",
        "automationStoppedAt",
      ]) {
        expect(row, id).not.toHaveProperty(column);
        expect(after[id][column], `${id}.${column}`).toBeNull();
      }
      expect(after[id], id).toMatchObject(row);
    }
    const workspace = await state.db.workspace.findUniqueOrThrow({ where: { id: WS } });
    expect(workspace.conversationControls).toBeNull();
    expect(await state.db.conversationOptOut.count()).toBe(0);
    expect((await contactRow("c_old_a")).tags.map((tag) => tag.tag)).toEqual(["Guide angeboten"]);
  });

  describe("a pause", () => {
    it("never gets shorter, keeps a hand-off a hand-off, and starts afresh once it ran out", async () => {
      await seedContact("c_pause", "person_pause");
      const handoff = new Date(NOW + 72 * HOUR);

      expect(
        await pauseContact({ contactId: "c_pause", until: handoff, reason: "HUMAN_REQUESTED", now: NOW })
      ).toEqual({ until: handoff, reason: "HUMAN_REQUESTED" });
      // A reply by hand within it changes nothing.
      expect(
        await pauseContact({ contactId: "c_pause", until: new Date(NOW + 6 * HOUR), reason: "OWNER_REPLIED", now: NOW })
      ).toEqual({ until: handoff, reason: "HUMAN_REQUESTED" });
      // A longer one extends it and keeps the reason.
      const longer = new Date(NOW + 100 * HOUR);
      await pauseContact({ contactId: "c_pause", until: longer, reason: "OWNER_REPLIED", now: NOW });
      expect(await contactRow("c_pause")).toMatchObject({
        automationPausedUntil: longer,
        automationPauseReason: "HUMAN_REQUESTED",
      });

      // Once it ran out, a new pause is a pause of its own.
      const later = NOW + 101 * HOUR;
      const owner = new Date(later + 24 * HOUR);
      await pauseContact({ contactId: "c_pause", until: owner, reason: "OWNER_PAUSED", now: later });
      expect(await contactRow("c_pause")).toMatchObject({
        automationPausedUntil: owner,
        automationPauseReason: "OWNER_PAUSED",
      });
    });

    it("ends at the later of two pauses written at the same moment, with the stricter reason", async () => {
      await seedContact("c_race", "person_race");

      await Promise.all([
        pauseContact({ contactId: "c_race", until: new Date(NOW + 24 * HOUR), reason: "OWNER_PAUSED", now: NOW }),
        pauseContact({ contactId: "c_race", until: new Date(NOW + 48 * HOUR), reason: "OWNER_REPLIED", now: NOW }),
      ]);

      expect(await contactRow("c_race")).toMatchObject({
        automationPausedUntil: new Date(NOW + 48 * HOUR),
        automationPauseReason: "OWNER_PAUSED",
      });
    });
  });

  describe("a stop", () => {
    const person = {
      contactId: "c_stop",
      workspaceId: WS,
      businessInstagramId: IG,
      igsid: "person_stop",
    };

    it("keeps its earliest time with its opt-out record, and a start lifts only the stop", async () => {
      await seedContact("c_stop", "person_stop", {
        automationPausedUntil: new Date(NOW + 72 * HOUR),
        automationPauseReason: "HUMAN_REQUESTED",
      });

      await stopContact({ ...person, at: new Date(NOW - HOUR), tag: "Abgemeldet" });
      await stopContact({ ...person, at: new Date(NOW - 2 * HOUR), tag: "Abgemeldet" });
      await stopContact({ ...person, at: new Date(NOW), tag: "Abgemeldet" });

      const stopped = await contactRow("c_stop");
      expect(stopped.automationStoppedAt).toEqual(new Date(NOW - 2 * HOUR));
      expect(stopped.tags.map((tag) => tag.tag)).toEqual(["Abgemeldet"]);
      const records = await state.db.conversationOptOut.findMany();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        workspaceId: WS,
        businessInstagramId: IG,
        recipientHash: hashRecipientId("person_stop"),
        stoppedAt: new Date(NOW - 2 * HOUR),
      });
      // A keyed hash: never the Instagram id.
      expect(JSON.stringify(records)).not.toContain("person_stop");

      await liftStop({ ...person, tag: "Abgemeldet" });

      const lifted = await contactRow("c_stop");
      expect(lifted.automationStoppedAt).toBeNull();
      expect(lifted.tags).toEqual([]);
      expect(await state.db.conversationOptOut.count()).toBe(0);
      // The hand-off's pause is not the stop's to lift.
      expect(lifted).toMatchObject({
        automationPausedUntil: new Date(NOW + 72 * HOUR),
        automationPauseReason: "HUMAN_REQUESTED",
      });
    });

    it("stops only the person's open offers, and removes their reminder and the campaigns' queued jobs", async () => {
      await seedContact("c_offers", "person_offers");
      await seedContact("c_neighbour", "person_neighbour");
      await state.db.automation.createMany({
        data: [
          {
            id: "campaign_follow",
            workspaceId: WS,
            instagramAccountId: "account_b5",
            name: "Danke",
            keywords: ["GUIDE"],
            dmMessage: "Hier",
            followUpEnabled: true,
            followUpMessage: "Danke!",
          },
          {
            id: "campaign_opening",
            workspaceId: WS,
            instagramAccountId: "account_b5",
            name: "Opening",
            keywords: ["LINK"],
            dmMessage: "Hier",
            openingDmEnabled: true,
          },
        ],
      });
      await state.db.offer.create({
        data: {
          id: "offer_b5",
          workspaceId: WS,
          name: "Guide",
          offerMessages: ["Soll ich ihn dir schicken?"],
          offerDelaysSeconds: [0],
          offerButtonLabel: "Ja, gerne!",
          cardTitle: "Guide",
          cardButtonLabel: "Jetzt holen",
          destinationUrl: "https://example.test/guide",
          linkSlug: "offer_b5_slug",
          tagOffered: "angeboten",
          tagInterested: "Interesse",
          tagSent: "gesendet",
          tagClicked: "geklickt",
        },
      });
      await state.db.offer.create({
        data: {
          id: "offer_b5_two",
          workspaceId: WS,
          name: "Checkliste",
          offerMessages: ["Noch eine?"],
          offerDelaysSeconds: [0],
          offerButtonLabel: "Ja, gerne!",
          cardTitle: "Checkliste",
          cardButtonLabel: "Jetzt holen",
          destinationUrl: "https://example.test/check",
          linkSlug: "offer_b5_two_slug",
          tagOffered: "angeboten 2",
          tagInterested: "Interesse 2",
          tagSent: "gesendet 2",
          tagClicked: "geklickt 2",
        },
      });
      const stoppedBefore = new Date(NOW - 3 * HOUR);
      await state.db.contactOffer.createMany({
        data: [
          { id: "co_open", workspaceId: WS, contactId: "c_offers", offerId: "offer_b5" },
          { id: "co_delivered", workspaceId: WS, contactId: "c_offers", offerId: "offer_b5_two", sentAt: new Date(NOW - HOUR), sentVia: "CARD" },
          { id: "co_neighbour", workspaceId: WS, contactId: "c_neighbour", offerId: "offer_b5" },
        ],
      });
      await state.db.contactOffer.update({
        where: { id: "co_delivered" },
        data: { stoppedAt: stoppedBefore, stopReason: "WINDOW_CLOSED" },
      });

      const result = await cleanUpAfterStop({
        contactId: "c_offers",
        accountRowId: "account_b5",
        instagramId: IG,
        igsid: "person_offers",
      });

      expect(result).toEqual({ offers: 1, jobs: 2 });
      const offers = Object.fromEntries(
        (await state.db.contactOffer.findMany()).map((row) => [row.id, row])
      );
      expect(offers.co_open).toMatchObject({ stopReason: "CONTACT_STOPPED", stoppedAt: new Date(NOW) });
      expect(offers.co_delivered).toMatchObject({ stopReason: "WINDOW_CLOSED", stoppedAt: stoppedBefore });
      expect(offers.co_neighbour).toMatchObject({ stopReason: null, stoppedAt: null });
      expect(state.removed.sort()).toEqual(
        [
          "followup_campaign_follow_person_offers",
          "offer_co_open_reminder",
          `read_fallback_${IG}_person_offers_campaign_opening`,
        ].sort()
      );
    });
  });

  describe("the hand-off e-mail", () => {
    const sent: string[] = [];
    const transport = (result: () => Promise<{ ok: true } | { ok: false; transient: boolean; error: string }>): MailTransport => ({
      name: "resend",
      send: async (message) => {
        sent.push(message.to);
        return result();
      },
    });
    const mail = (contactId: string) => ({
      contactId,
      account: { id: "account_b5", workspaceId: WS, username: "studio" },
      person: "reader",
      requestedAt: new Date(NOW),
      pausedUntil: new Date(NOW + 72 * HOUR),
      tag: "Mensch gewünscht",
      confirmation: false,
    });

    beforeEach(() => {
      sent.length = 0;
    });

    it("is claimed once when two jobs send it at the same moment", async () => {
      await seedContact("c_mail", "person_mail");
      const ok = transport(async () => ({ ok: true }));

      const outcomes = await Promise.all([
        sendHandoffMail(mail("c_mail"), { now: NOW, transport: ok, env: ENV }),
        sendHandoffMail(mail("c_mail"), { now: NOW, transport: ok, env: ENV }),
      ]);

      expect(outcomes.filter((outcome) => outcome === "sent")).toHaveLength(1);
      expect(sent).toEqual(["owner@example.test"]);
      expect((await contactRow("c_mail")).handoffMailSentAt).toEqual(new Date(NOW));
      // Within the day, none more.
      expect(await sendHandoffMail(mail("c_mail"), { now: NOW + HOUR, transport: ok, env: ENV })).toBe("not-due");
    });

    it("gives the claim back after a send without an answer, and keeps it after a refusal", async () => {
      const previous = new Date(NOW - 25 * HOUR);
      await seedContact("c_mail_retry", "person_mail_retry", { handoffMailSentAt: previous });

      expect(
        await sendHandoffMail(mail("c_mail_retry"), {
          now: NOW,
          transport: transport(async () => ({ ok: false, transient: true, error: "timeout" })),
          env: ENV,
        })
      ).toBe("failed");
      expect((await contactRow("c_mail_retry")).handoffMailSentAt).toEqual(previous);

      expect(
        await sendHandoffMail(mail("c_mail_retry"), {
          now: NOW,
          transport: transport(async () => ({ ok: false, transient: false, error: "422" })),
          env: ENV,
        })
      ).toBe("failed");
      expect((await contactRow("c_mail_retry")).handoffMailSentAt).toEqual(new Date(NOW));
    });
  });

  it("gives the sweep the account's stopped people, hand-off and owner pauses and opt-out records, not a pause after a reply by hand", async () => {
    await state.db.instagramAccount.create({
      data: { id: "account_sweep", workspaceId: WS, instagramId: "ig_sweep", username: "sweep", accessToken: "local-test-only" },
    });
    const soon = new Date(NOW + HOUR);
    await seedContact("s_stopped", "p_stopped", { automationStoppedAt: new Date(NOW - HOUR) }, "account_sweep");
    await seedContact("s_handoff", "p_handoff", { automationPausedUntil: soon, automationPauseReason: "HUMAN_REQUESTED" }, "account_sweep");
    await seedContact("s_owner", "p_owner", { automationPausedUntil: soon, automationPauseReason: "OWNER_PAUSED" }, "account_sweep");
    await seedContact("s_replied", "p_replied", { automationPausedUntil: soon, automationPauseReason: "OWNER_REPLIED" }, "account_sweep");
    await seedContact("s_ended", "p_ended", { automationPausedUntil: new Date(NOW - MINUTE), automationPauseReason: "HUMAN_REQUESTED" }, "account_sweep");
    await seedContact("s_free", "p_free", {}, "account_sweep");
    // Someone stopped on another account of the workspace.
    await seedContact("s_elsewhere", "p_elsewhere", { automationStoppedAt: new Date(NOW - HOUR) });
    // Opt-outs that outlived an earlier connection, of this account and of another.
    await state.db.conversationOptOut.createMany({
      data: [
        { workspaceId: WS, businessInstagramId: "ig_sweep", recipientHash: hashRecipientId("p_gone"), stoppedAt: new Date(NOW - 9 * HOUR) },
        { workspaceId: WS, businessInstagramId: "ig_other", recipientHash: hashRecipientId("p_other"), stoppedAt: new Date(NOW - 9 * HOUR) },
      ],
    });

    const authors = await keptBackAuthors({ id: "account_sweep", instagramId: "ig_sweep", workspaceId: WS });

    expect([...authors.igsids].sort()).toEqual(["p_handoff", "p_owner", "p_stopped"]);
    expect(isKeptBack(authors, "p_gone")).toBe(true);
    for (const free of ["p_replied", "p_ended", "p_free", "p_elsewhere", "p_other"]) {
      expect(isKeptBack(authors, free), free).toBe(false);
    }
  });

  it("keeps an opt-out through Trennen and a reconnect: a keyword comment gets no DM, the new contact shows the stop, and START lifts it", async () => {
    const IG_BACK = "ig_back";
    const PERSON = "person_back";
    const stoppedAt = new Date(NOW - 5 * 24 * HOUR);
    await state.db.instagramAccount.create({
      data: { id: "account_first", workspaceId: WS, instagramId: IG_BACK, username: "studio_back", accessToken: "local-test-only" },
    });
    await seedContact("c_first", PERSON, {}, "account_first");
    await stopContact({
      contactId: "c_first",
      workspaceId: WS,
      businessInstagramId: IG_BACK,
      igsid: PERSON,
      at: stoppedAt,
      tag: "Abgemeldet",
    });

    // "Trennen": the account row goes, and its contacts with it.
    await state.db.instagramAccount.delete({ where: { id: "account_first" } });
    expect(await state.db.contact.count({ where: { igsid: PERSON } })).toBe(0);
    expect(await state.db.conversationOptOut.count({ where: { businessInstagramId: IG_BACK } })).toBe(1);

    // The reconnect makes a new row for the same business account.
    await state.db.instagramAccount.create({
      data: { id: "account_again", workspaceId: WS, instagramId: IG_BACK, username: "studio_back", accessToken: "local-test-only" },
    });
    await state.db.automation.create({
      data: {
        id: "campaign_back",
        workspaceId: WS,
        instagramAccountId: "account_again",
        name: "Link",
        matchAnyPost: true,
        keywords: ["LINK"],
        dmMessage: "Hier ist dein Link",
      },
    });
    const comment = (commentId: string) => ({
      name: "process-comment",
      id: `comment_${IG_BACK}_${commentId}`,
      attemptsMade: 0,
      opts: { attempts: 3 },
      timestamp: Date.now(),
      data: {
        instagramAccountId: IG_BACK,
        accountConnectionId: "account_again",
        commentId,
        commentText: "LINK",
        commenterId: PERSON,
        commenterName: "back_again",
        mediaId: "media_1",
        source: "WEBHOOK",
      },
    });

    await state.processor!(comment("comment_back_1"));

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(await state.db.dmLog.count({ where: { commentId: "comment_back_1" } })).toBe(0);
    const seeded = await state.db.contact.findUniqueOrThrow({
      where: { instagramAccountId_igsid: { instagramAccountId: "account_again", igsid: PERSON } },
      include: { tags: true },
    });
    expect(seeded.automationStoppedAt).toEqual(stoppedAt);
    expect(seeded.tags.map((tag) => tag.tag)).toEqual(["Abgemeldet"]);
    expect(
      await state.db.operationalEvent.count({
        where: { message: "Comment not answered: the person opted out of automated messages" },
      })
    ).toBe(1);

    // The person writes START: the stop, its record and its tag go. No
    // confirmation without a saved text.
    await state.processor!({
      name: "process-message",
      id: `message_${IG_BACK}_start`,
      attemptsMade: 0,
      opts: { attempts: 3 },
      timestamp: Date.now(),
      data: {
        instagramAccountId: IG_BACK,
        accountConnectionId: "account_again",
        messageId: "mid_start",
        messageText: "START",
        senderId: PERSON,
      },
    });

    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    const lifted = await state.db.contact.findUniqueOrThrow({
      where: { id: seeded.id },
      include: { tags: true },
    });
    expect(lifted.automationStoppedAt).toBeNull();
    expect(lifted.tags).toEqual([]);
    expect(await state.db.conversationOptOut.count({ where: { businessInstagramId: IG_BACK } })).toBe(0);

    // The next keyword comment gets its DM again.
    await state.processor!(comment("comment_back_2"));
    expect(mockSendPrivateReply).toHaveBeenCalledTimes(1);
    expect(
      await state.db.dmLog.findUniqueOrThrow({
        where: { automationId_commentId: { automationId: "campaign_back", commentId: "comment_back_2" } },
      })
    ).toMatchObject({ status: "SENT" });
  });
});
