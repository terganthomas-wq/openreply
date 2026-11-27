/**
 * B1 (Meta submission plan, part B): when the app review sign-in counts as
 * on. All three REVIEW_LOGIN_* values valid, NEXTAUTH_SECRET set, the
 * address outside ALLOWED_EMAILS, and the last day not over (inclusive, UTC).
 * Anything else switches it off. The reviewer address itself is known even
 * while the rest is missing, so the magic link can still refuse it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configuredReviewEmail,
  isReviewEmail,
  parseUntil,
  readReviewLoginConfig,
  resetReviewConfigWarnings,
  reviewDaysLeft,
  reviewTag,
} from "../lib/review-login/config";

const SALT = Buffer.alloc(16, 1).toString("base64url");
const KEY = Buffer.alloc(32, 2).toString("base64url");
const HASH = `scrypt:32768:8:1:${SALT}:${KEY}`;
const NOW = new Date("2026-12-01T10:00:00.000Z");

function env(overrides: Record<string, string | undefined> = {}) {
  return {
    REVIEW_LOGIN_EMAIL: "reviewer@example.test",
    REVIEW_LOGIN_PASSWORD_HASH: HASH,
    REVIEW_LOGIN_UNTIL: "2027-02-15",
    NEXTAUTH_SECRET: "a-test-secret-of-some-length",
    ALLOWED_EMAILS: "owner@example.test",
    ...overrides,
  };
}

beforeEach(() => {
  resetReviewConfigWarnings();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("readReviewLoginConfig", () => {
  it("is on with valid values", () => {
    const config = readReviewLoginConfig(env(), NOW);
    expect(config).toMatchObject({
      email: "reviewer@example.test",
      passwordHash: HASH,
      until: "2027-02-15",
    });
    expect(config?.endsAt.toISOString()).toBe("2027-02-15T23:59:59.999Z");
    expect(config?.tag).toMatch(/^[A-Za-z0-9_-]{16}$/);
  });

  it.each([
    ["no address", { REVIEW_LOGIN_EMAIL: undefined }],
    ["an address without a domain", { REVIEW_LOGIN_EMAIL: "reviewer@example" }],
    ["two addresses", { REVIEW_LOGIN_EMAIL: "a@example.test,b@example.test" }],
    ["no hash", { REVIEW_LOGIN_PASSWORD_HASH: undefined }],
    ["a hash in another format", { REVIEW_LOGIN_PASSWORD_HASH: "$2b$10$abcdefghijklmnopqrstuv" }],
    ["a cut hash", { REVIEW_LOGIN_PASSWORD_HASH: `scrypt:32768:8:1:${SALT}` }],
    ["a short key", { REVIEW_LOGIN_PASSWORD_HASH: `scrypt:32768:8:1:${SALT}:${KEY.slice(0, 20)}` }],
    ["an unsupported N", { REVIEW_LOGIN_PASSWORD_HASH: `scrypt:1024:8:1:${SALT}:${KEY}` }],
    ["a huge N", { REVIEW_LOGIN_PASSWORD_HASH: `scrypt:1048576:8:1:${SALT}:${KEY}` }],
    ["another r", { REVIEW_LOGIN_PASSWORD_HASH: `scrypt:32768:16:1:${SALT}:${KEY}` }],
    ["another p", { REVIEW_LOGIN_PASSWORD_HASH: `scrypt:32768:8:2:${SALT}:${KEY}` }],
    ["no date", { REVIEW_LOGIN_UNTIL: undefined }],
    ["an impossible date", { REVIEW_LOGIN_UNTIL: "2027-02-30" }],
    ["a thirteenth month", { REVIEW_LOGIN_UNTIL: "2027-13-01" }],
    ["a German date", { REVIEW_LOGIN_UNTIL: "15.02.2027" }],
    ["no NEXTAUTH_SECRET", { NEXTAUTH_SECRET: undefined }],
  ])("is off with %s", (_case, overrides) => {
    expect(readReviewLoginConfig(env(overrides), NOW)).toBeNull();
  });

  it("is off when the address is also in ALLOWED_EMAILS, with one warning", () => {
    const both = env({ ALLOWED_EMAILS: "owner@example.test, Reviewer@Example.test" });
    expect(readReviewLoginConfig(both, NOW)).toBeNull();
    expect(readReviewLoginConfig(both, NOW)).toBeNull();
    expect(configuredReviewEmail(both)).toBeNull();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("lasts the whole last day in UTC, and not a second longer", () => {
    expect(readReviewLoginConfig(env(), new Date("2027-02-15T23:59:59.000Z"))).not.toBeNull();
    expect(readReviewLoginConfig(env(), new Date("2027-02-16T00:00:00.000Z"))).toBeNull();
  });

  it("compares the address trimmed and in lower case", () => {
    const config = readReviewLoginConfig(env({ REVIEW_LOGIN_EMAIL: "  Reviewer@Example.TEST " }), NOW);
    expect(config?.email).toBe("reviewer@example.test");
    expect(isReviewEmail(" REVIEWER@example.test", env())).toBe(true);
    expect(isReviewEmail("owner@example.test", env())).toBe(false);
  });

  it("changes its tag with the hash, the address, the date or the secret, and only then", () => {
    const tag = readReviewLoginConfig(env(), NOW)?.tag;
    expect(readReviewLoginConfig(env(), NOW)?.tag).toBe(tag);
    const otherHash = `scrypt:32768:8:1:${SALT}:${Buffer.alloc(32, 3).toString("base64url")}`;
    for (const overrides of [
      { REVIEW_LOGIN_PASSWORD_HASH: otherHash },
      { REVIEW_LOGIN_EMAIL: "other@example.test" },
      { REVIEW_LOGIN_UNTIL: "2027-02-16" },
      { NEXTAUTH_SECRET: "another-secret-of-some-length" },
    ]) {
      expect(readReviewLoginConfig(env(overrides), NOW)?.tag, JSON.stringify(overrides)).not.toBe(tag);
    }
    expect(reviewTag("s", "a@b.test", HASH, "2027-01-01")).toBe(
      reviewTag("s", "a@b.test", HASH, "2027-01-01")
    );
  });
});

describe("configuredReviewEmail", () => {
  it("knows the address without a hash or a date, and after the last day", () => {
    const partial = env({ REVIEW_LOGIN_PASSWORD_HASH: undefined, REVIEW_LOGIN_UNTIL: undefined });
    expect(configuredReviewEmail(partial)).toBe("reviewer@example.test");
    expect(configuredReviewEmail(env({ REVIEW_LOGIN_UNTIL: "2020-01-01" }))).toBe(
      "reviewer@example.test"
    );
  });

  it("is null without a valid address", () => {
    expect(configuredReviewEmail(env({ REVIEW_LOGIN_EMAIL: undefined }))).toBeNull();
    expect(configuredReviewEmail(env({ REVIEW_LOGIN_EMAIL: "nobody" }))).toBeNull();
    expect(isReviewEmail("nobody", env({ REVIEW_LOGIN_EMAIL: "nobody" }))).toBe(false);
  });
});

describe("the end date", () => {
  it("reads only real days", () => {
    expect(parseUntil("2028-02-29")?.endsAt.toISOString()).toBe("2028-02-29T23:59:59.999Z");
    expect(parseUntil("2027-02-29")).toBeNull();
    expect(parseUntil(" 2027-02-15 ")?.until).toBe("2027-02-15");
  });

  it("counts the days left from today in UTC: 0 on the last day", () => {
    const config = readReviewLoginConfig(env(), NOW)!;
    expect(reviewDaysLeft(config, new Date("2027-02-01T05:00:00.000Z"))).toBe(14);
    expect(reviewDaysLeft(config, new Date("2027-02-12T05:00:00.000Z"))).toBe(3);
    expect(reviewDaysLeft(config, new Date("2027-02-15T23:00:00.000Z"))).toBe(0);
  });
});
