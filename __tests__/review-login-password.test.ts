/**
 * B1: the app review password is kept only as a scrypt hash
 * (scrypt:<N>:<r>:<p>:<salt>:<key>, base64url, no "$"). deploy/make-env.mjs
 * writes it with node:crypto's scryptSync and the same parameters; the
 * make-env test checks its output against this module too.
 */
import { randomBytes, scryptSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  hashReviewPassword,
  parseReviewPasswordHash,
  REVIEW_SCRYPT_N,
  verifyReviewPassword,
} from "../lib/review-login/password";

const PASSWORD = "correct-horse-battery-staple-42";

// The algorithm of deploy/make-env.mjs, step by step.
function makeEnvHash(password: string, N = 32768) {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, 32, { N, r: 8, p: 1, maxmem: 256 * N * 8 });
  return `scrypt:${N}:8:1:${salt.toString("base64url")}:${key.toString("base64url")}`;
}

describe("the review password hash", () => {
  it("verifies a hash made the way make-env.mjs makes it", async () => {
    const hash = makeEnvHash(PASSWORD);
    expect(hash).not.toContain("$");
    expect(await verifyReviewPassword(PASSWORD, hash)).toBe(true);
  });

  it("makes hashes of its own in the same format, with N = 32768 and a raised memory limit", async () => {
    const hash = await hashReviewPassword(PASSWORD);
    expect(hash).toMatch(/^scrypt:32768:8:1:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{43}$/);
    expect(REVIEW_SCRYPT_N).toBe(32768);
    expect(await verifyReviewPassword(PASSWORD, hash)).toBe(true);
    // A new salt every time.
    expect(await hashReviewPassword(PASSWORD)).not.toBe(hash);
  });

  it("refuses a wrong password", async () => {
    const hash = makeEnvHash(PASSWORD);
    expect(await verifyReviewPassword(`${PASSWORD}x`, hash)).toBe(false);
    expect(await verifyReviewPassword("", hash)).toBe(false);
  });

  it("accepts the other allowed costs and nothing outside them", async () => {
    expect(await verifyReviewPassword(PASSWORD, makeEnvHash(PASSWORD, 16384))).toBe(true);
    expect(parseReviewPasswordHash(makeEnvHash(PASSWORD, 1024))).toBeNull();
  });

  it("fails without throwing on malformed hashes and inputs", async () => {
    const salt = Buffer.alloc(16, 7).toString("base64url");
    const shortSalt = Buffer.alloc(15, 7).toString("base64url");
    const key = Buffer.alloc(32, 9).toString("base64url");
    const shortKey = Buffer.alloc(31, 9).toString("base64url");
    for (const hash of [
      "",
      "scrypt",
      `scrypt:32768:8:1:${salt}`,
      `scrypt:32768:8:1:${salt}:${shortKey}`,
      `scrypt:32768:8:1:${shortSalt}:${key}`,
      `scrypt:32768:8:1:${salt}:${key}:extra`,
      `scrypt:abc:8:1:${salt}:${key}`,
      `bcrypt:32768:8:1:${salt}:${key}`,
    ]) {
      await expect(verifyReviewPassword(PASSWORD, hash), hash).resolves.toBe(false);
    }
    await expect(
      verifyReviewPassword(undefined as unknown as string, makeEnvHash(PASSWORD, 16384))
    ).resolves.toBe(false);
  });
});
