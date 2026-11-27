/**
 * B1 (Meta submission plan, part B): the password of the app review sign-in
 * is stored only as a scrypt hash, in REVIEW_LOGIN_PASSWORD_HASH:
 *
 *   scrypt:<N>:<r>:<p>:<salt base64url>:<key base64url>
 *
 * N = 32768, r = 8, p = 1, a 16-byte salt and a 32-byte key. The value holds
 * no "$", because @next/env would expand it in an .env file.
 * deploy/make-env.mjs computes the same hash in plain node:crypto (a test
 * keeps the two in step); the plaintext stays in the operator's own file.
 *
 * Verification accepts only N of 16384, 32768 or 65536 with r = 8 and p = 1,
 * so a configured value cannot make the server spend unbounded memory.
 */

import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

export const REVIEW_SCRYPT_N = 32768;
const R = 8;
const P = 1;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const ALLOWED_N = new Set([16384, 32768, 65536]);
const HASH = /^scrypt:(\d+):(\d+):(\d+):([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/;

export interface ParsedReviewHash {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  key: Buffer;
}

/** The parts of a configured hash, or null when it is malformed or not allowed. */
export function parseReviewPasswordHash(value: unknown): ParsedReviewHash | null {
  if (typeof value !== "string") return null;
  const match = HASH.exec(value.trim());
  if (!match) return null;
  const [, n, r, p, salt, key] = match;
  const parsed = {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    salt: Buffer.from(salt, "base64url"),
    key: Buffer.from(key, "base64url"),
  };
  if (!ALLOWED_N.has(parsed.N) || parsed.r !== R || parsed.p !== P) return null;
  if (parsed.salt.length !== SALT_BYTES || parsed.key.length !== KEY_BYTES) return null;
  return parsed;
}

// scrypt needs 128 * N * r bytes; Node refuses N = 32768, r = 8 under its
// default 32 MiB limit, so the limit is raised for exactly these parameters.
function derive(password: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, { N, r, p, maxmem: 256 * N * r }, (error, key) =>
      error ? reject(error) : resolve(key)
    );
  });
}

/** A new hash of the password, in the stored format. */
export async function hashReviewPassword(
  password: string,
  salt: Buffer = randomBytes(SALT_BYTES)
): Promise<string> {
  const key = await derive(password, salt, REVIEW_SCRYPT_N, R, P);
  return `scrypt:${REVIEW_SCRYPT_N}:${R}:${P}:${salt.toString("base64url")}:${key.toString("base64url")}`;
}

/**
 * Whether the password matches the hash, compared in constant time. A
 * malformed hash or input is false, never an exception.
 */
export async function verifyReviewPassword(password: string, hash: string): Promise<boolean> {
  const parsed = parseReviewPasswordHash(hash);
  if (!parsed || typeof password !== "string") return false;
  try {
    const key = await derive(password, parsed.salt, parsed.N, parsed.r, parsed.p);
    return key.length === parsed.key.length && timingSafeEqual(key, parsed.key);
  } catch {
    return false;
  }
}
