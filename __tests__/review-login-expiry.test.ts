/**
 * B1 (Meta submission plan, part B, amendment C): the e-mails 14 and 3 days
 * before the app review sign-in ends, from the daily cron. Each goes out
 * once per end date (a Redis claim), to OPERATOR_EMAILS or else
 * ALLOWED_EMAILS, never with an address in Diagnostics; a send without an
 * answer is tried again the next day. The cron's token refresh runs whatever
 * happens to the reminder.
 *
 * Redis is the in-memory stand-in, the mail transport a fake; nothing is
 * sent anywhere.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { FakeRedis } from "./helpers/fake-redis";

const { mockPrisma, redis } = vi.hoisted(() => ({
  mockPrisma: {
    operationalEvent: { create: vi.fn() },
    workspace: { updateMany: vi.fn() },
    instagramAccount: { findMany: vi.fn(), update: vi.fn() },
  },
  redis: { current: null as unknown },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => redis.current }));
// S9-D1: the cron's service alarm step has its own tests (service-alarm.test.ts).
vi.mock("@/lib/ops/service-alarm", () => ({
  runServiceAlarmCronStep: vi.fn(async () => ({ outcome: "healthy" })),
}));
// The real reminder, so the cron test can make it fail once.
vi.mock("@/lib/review-login/expiry", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/review-login/expiry")>();
  return { ...real, remindReviewLoginExpiry: vi.fn(real.remindReviewLoginExpiry) };
});

import {
  dueReminder,
  remindReviewLoginExpiry,
  reviewExpiryClaimKey,
  reviewExpiryRecipients,
} from "../lib/review-login/expiry";
import { buildReviewExpiryEmail } from "../lib/ops/review-login-expiry-email";
import type { MailMessage, MailResult, MailTransport } from "../lib/ops/mail";
import { GET as cron } from "../app/api/cron/refresh-tokens/route";
import { PRODUCT_NAME } from "../lib/brand";

const SALT = Buffer.alloc(16, 1).toString("base64url");
const HASH = `scrypt:32768:8:1:${SALT}:${Buffer.alloc(32, 2).toString("base64url")}`;
const UNTIL = "2027-02-15";
const at = (iso: string) => new Date(`${iso}T05:00:00.000Z`);
const FORMAL = /\b(?:Sie|Ihnen|Ihr|Ihre[mnrs]?)\b/;

let fake: FakeRedis;
let sent: MailMessage[];
let answer: (message: MailMessage) => MailResult;
const transport: MailTransport = {
  name: "resend",
  async send(message) {
    sent.push(message);
    return answer(message);
  },
};

function env(overrides: Record<string, string | undefined> = {}) {
  return {
    REVIEW_LOGIN_EMAIL: "reviewer@example.test",
    REVIEW_LOGIN_PASSWORD_HASH: HASH,
    REVIEW_LOGIN_UNTIL: UNTIL,
    NEXTAUTH_SECRET: "a-test-secret-of-some-length",
    ALLOWED_EMAILS: "owner@example.test",
    OPERATOR_EMAILS: "operator@example.test",
    DEFAULT_LOCALE: "de",
    ...overrides,
  };
}

function remind(day: string, overrides: Record<string, string | undefined> = {}) {
  return remindReviewLoginExpiry(at(day), { env: env(overrides), transport });
}

function events() {
  return mockPrisma.operationalEvent.create.mock.calls.map(([{ data }]) => data);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at("2027-02-01"));
  fake = new FakeRedis();
  redis.current = fake;
  sent = [];
  answer = () => ({ ok: true });
  mockPrisma.operationalEvent.create.mockResolvedValue({});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("when a reminder is due", () => {
  it("sends nothing while the sign-in is off", async () => {
    expect((await remind("2027-02-10", { REVIEW_LOGIN_UNTIL: undefined })).outcome).toBe("off");
    expect(fake.commands).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("sends nothing with more than 14 days left", async () => {
    expect((await remind("2027-01-31")).outcome).toBe("not-due");
    expect(sent).toEqual([]);
  });

  it("sends the 14-day e-mail once, then the 3-day e-mail once", async () => {
    expect(await remind("2027-02-01")).toEqual({ outcome: "sent", reminder: 14, daysLeft: 14 });
    expect(await remind("2027-02-02")).toEqual({ outcome: "already-sent", reminder: 14, daysLeft: 13 });
    expect((await remind("2027-02-11")).outcome).toBe("already-sent");
    expect(await remind("2027-02-12")).toEqual({ outcome: "sent", reminder: 3, daysLeft: 3 });
    expect((await remind("2027-02-14")).outcome).toBe("already-sent");
    expect(sent.map((message) => message.to)).toEqual(["operator@example.test", "operator@example.test"]);
    // The claims last 40 days.
    expect(fake.pttl(reviewExpiryClaimKey(UNTIL, 14))).toBeGreaterThan(39 * 86_400_000);
  });

  it("sends only the 3-day e-mail when the sign-in was switched on late", async () => {
    expect(await remind("2027-02-13")).toEqual({ outcome: "sent", reminder: 3, daysLeft: 2 });
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain("15.02.2027");
  });

  it("starts again for a later end date", async () => {
    await remind("2027-02-01");
    expect((await remind("2027-02-01", { REVIEW_LOGIN_UNTIL: "2027-02-14" })).outcome).toBe("sent");
    expect(sent).toHaveLength(2);
  });

  it("knows which reminder each day gets", () => {
    expect([15, 14, 4, 3, 1, 0].map(dueReminder)).toEqual([null, 14, 14, 3, 3, 3]);
  });
});

describe("who gets it", () => {
  it("the operators, otherwise the login addresses", () => {
    expect(reviewExpiryRecipients(env())).toEqual(["operator@example.test"]);
    expect(
      reviewExpiryRecipients(env({ OPERATOR_EMAILS: "", ALLOWED_EMAILS: "Owner@Example.test, no-address" }))
    ).toEqual(["owner@example.test"]);
  });

  it("nobody without either: nothing is claimed", async () => {
    expect((await remind("2027-02-01", { OPERATOR_EMAILS: "", ALLOWED_EMAILS: "" })).outcome).toBe(
      "no-recipients"
    );
    expect(fake.commands).toEqual([]);
  });

  it("nothing is claimed without e-mail settings", async () => {
    const result = await remindReviewLoginExpiry(at("2027-02-01"), { env: env(), transport: null });
    expect(result.outcome).toBe("no-mail");
    expect(fake.commands).toEqual([]);
  });

  it("records the send in Diagnostics without any address", async () => {
    await remind("2027-02-01", { OPERATOR_EMAILS: "operator@example.test,second@example.test" });
    expect(sent).toHaveLength(2);
    expect(events()).toEqual([
      expect.objectContaining({
        workspaceId: null,
        level: "INFO",
        payload: { kind: "review-login", outcome: "expiry-mail", reminder: 14, recipients: 2 },
      }),
    ]);
    expect(JSON.stringify(events())).not.toMatch(/@example\.test/);
    // One key per person and reminder, without the address in it.
    expect(new Set(sent.map((message) => message.idempotencyKey)).size).toBe(2);
    for (const message of sent) {
      expect(message.idempotencyKey).toMatch(/^review-login-expiry:2027-02-15:14:[0-9a-f]{16}$/);
    }
  });
});

describe("a failed send", () => {
  it("without an answer gives the claim back, so the next day tries again", async () => {
    answer = () => ({ ok: false, transient: true, error: "Resend 503: unavailable" });
    expect((await remind("2027-02-01")).outcome).toBe("failed");
    expect(await fake.get(reviewExpiryClaimKey(UNTIL, 14))).toBeNull();
    expect(events()[0]).toMatchObject({ level: "WARNING" });

    answer = () => ({ ok: true });
    expect((await remind("2027-02-02")).outcome).toBe("sent");
  });

  it("refused keeps the claim", async () => {
    answer = () => ({ ok: false, transient: false, error: "Resend 422: invalid" });
    expect((await remind("2027-02-01")).outcome).toBe("failed");
    expect(await fake.get(reviewExpiryClaimKey(UNTIL, 14))).not.toBeNull();
    expect((await remind("2027-02-02")).outcome).toBe("already-sent");
  });
});

describe("the e-mail", () => {
  it("says the date, what happens then and how to set a later one, in German with du", () => {
    const email = buildReviewExpiryEmail({ locale: "de", until: UNTIL, daysLeft: 14 });
    expect(email.subject).toBe(`${PRODUCT_NAME}: Der Prüfer-Login endet am 15.02.2027`);
    expect(email.text).toContain("am 15.02.2027 um 23:59 Uhr UTC, also in 14 Tagen");
    expect(email.text).toContain("lehnt Meta die ganze Einreichung ab");
    expect(email.text).toContain("REVIEW_LOGIN_UNTIL");
    expect(email.text).toContain("node deploy/make-env.mjs ../zugangsdaten");
    expect(email.text).not.toMatch(FORMAL);
    expect(email.html).toContain("<ol");
    expect(buildReviewExpiryEmail({ locale: "de", until: UNTIL, daysLeft: 1 }).text).toContain("also morgen");
    expect(buildReviewExpiryEmail({ locale: "de", until: UNTIL, daysLeft: 0 }).text).toContain("also heute");
  });

  it("is English otherwise, and names no password or hash", () => {
    const email = buildReviewExpiryEmail({ locale: "en", until: UNTIL, daysLeft: 3 });
    expect(email.subject).toBe(`${PRODUCT_NAME}: the app review sign-in ends on 15 February 2027`);
    expect(email.text).toContain("in 3 days");
    expect(`${email.text}${email.html}`).not.toMatch(/scrypt|REVIEW_LOGIN_PASSWORD/);
  });

  it("is German for DEFAULT_LOCALE=de and English otherwise", async () => {
    await remind("2027-02-01");
    await remind("2027-02-01", { DEFAULT_LOCALE: "en", REVIEW_LOGIN_UNTIL: "2027-02-14" });
    expect(sent[0].subject).toContain("Der Prüfer-Login endet");
    expect(sent[1].subject).toContain("the app review sign-in ends");
  });
});

describe("the daily cron", () => {
  function run() {
    return cron(
      new NextRequest("https://dm.example.test/api/cron/refresh-tokens", {
        headers: { authorization: "Bearer cron-secret-for-tests" },
      })
    );
  }

  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", "cron-secret-for-tests");
    for (const [key, value] of Object.entries(env())) vi.stubEnv(key, value);
    vi.stubEnv("RESEND_API_KEY", "re_test_only");
    vi.stubEnv("EMAIL_FROM", "alerts@example.test");
    mockPrisma.workspace.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.instagramAccount.findMany.mockResolvedValue([]);
  });

  it("runs the reminder as a step of its own", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ id: "email_1" }))
    );
    const response = await run();
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({ reviewLoginReminder: "sent", totalProcessed: 0 });
    expect(remindReviewLoginExpiry).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("refreshes the tokens even when the reminder fails", async () => {
    vi.mocked(remindReviewLoginExpiry).mockRejectedValueOnce(new Error("Redis timeout"));
    const response = await run();
    expect(response.status).toBe(200);
    const data = (await response.json()).data;
    expect(data.reviewLoginReminder).toBe("error");
    expect(mockPrisma.instagramAccount.findMany).toHaveBeenCalledTimes(1);
  });
});
