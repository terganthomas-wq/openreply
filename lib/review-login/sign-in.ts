/**
 * B1 (Meta submission plan, part B): the password sign-in of Meta's app
 * reviewers. No e-mail is sent: a correct address and password create a
 * database session, as a magic link would (lib/review-login/cookies.ts names
 * the cookie the server action sets).
 *
 * Against guessing (the strength rests on the password of at least 20
 * random characters; this only stops noise, and never locks the reviewers out
 * everywhere):
 *
 * - Per client address: at most 5 attempts in 15 minutes. The attempt is
 *   counted before the password is checked (INCR first), so parallel
 *   requests cannot all pass; a 6th gets `limited` without a check, and a
 *   correct sign-in clears the count. The address is the x-real-ip header,
 *   which Vercel sets itself; IPv6 counts by its /64 network. Without the
 *   header there is no per-address count (never one shared bucket for
 *   everyone), only the instance-wide one, and one WARNING an hour says so.
 *   Redis keys are an HMAC of the address, never the address.
 * - At most 2 password checks run at once per instance (scrypt costs about
 *   40 ms of CPU each); more get `unavailable`, "try again in a few minutes".
 * - 50 failed attempts in an hour (all addresses together) write one
 *   WARNING to Diagnostics. Nothing is locked.
 * - A wrong address and a wrong password give the same answer and both run
 *   the full check, so the time tells nothing about the address.
 *
 * Redis down or slow (3 seconds): `unavailable`, and no session (fails closed).
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { getRedisConnection } from "@/lib/queue/client";
import {
  readReviewLoginConfig,
  REVIEW_SESSION_MAX_MS,
  type ReviewLoginConfig,
} from "./config";
import { REVIEW_TOKEN_PREFIX } from "./cookies";
import { ensureReviewDemoWorkspace, ReviewSetupError } from "./demo-workspace";
import { logReviewLoginEvent } from "./events";
import { verifyReviewPassword } from "./password";

export type ReviewSignInReason = "off" | "invalid" | "limited" | "unavailable" | "blocked";
export type ReviewSignInResult =
  | { ok: true; sessionToken: string; expires: Date; userId: string }
  | { ok: false; reason: ReviewSignInReason };

/** Attempts per client address in REVIEW_ATTEMPT_WINDOW_MS. */
export const REVIEW_MAX_ATTEMPTS = 5;
export const REVIEW_ATTEMPT_WINDOW_MS = 15 * 60_000;
/** Failed attempts in one hour, all addresses together, that write a WARNING. */
export const REVIEW_FAILURE_ALERT = 50;
/** Password checks at once, per instance. */
export const REVIEW_MAX_CONCURRENT_CHECKS = 2;
const REDIS_TIMEOUT_MS = 3000;
const HOUR_MS = 60 * 60_000;

// INCR first, the expiry with the first count (as lib/comments/server.ts).
const COUNTER_SCRIPT =
  'local n = redis.call("INCR", KEYS[1]) if n == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end return n';

const input = z.object({
  email: z.string().trim().min(1).max(254),
  // A password manager's password has no spaces at its ends; the env file
  // drops them too (deploy/make-env.mjs).
  password: z.string().trim().min(1).max(256),
});

let checksRunning = 0;

/**
 * What the client address is counted by: an IPv4 address as it is, an IPv6
 * address by its /64 network (one connection can rotate through a whole
 * /64), an IPv4-mapped IPv6 address as IPv4. Null without a usable address.
 */
export function clientAddressBucket(value: string | null | undefined): string | null {
  const raw = value?.trim().replace(/%.*$/, "") ?? "";
  if (!raw) return null;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(raw);
  const address = mapped ? mapped[1] : raw;
  const version = isIP(address);
  if (version === 4) return address;
  if (version !== 6) return null;
  return `${expandIPv6(address).slice(0, 4).join(":")}::/64`;
}

// The eight groups of an IPv6 address, each as four hex digits.
function expandIPv6(address: string): string[] {
  let text = address.toLowerCase();
  // A dotted tail (::1.2.3.4) is two more groups.
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes("::") ? text.split("::") : [text, null];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === null ? [] : Array(8 - left.length - right.length).fill("0");
  return [...left, ...fill, ...right].map((group) => group.padStart(4, "0"));
}

function keyed(secret: string, value: string): string {
  return createHmac("sha256", secret).update(value).digest("hex").slice(0, 16);
}

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Redis timeout")), REDIS_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function count(key: string, windowMs: number): Promise<number> {
  return Number(
    await withTimeout(
      getRedisConnection().eval(COUNTER_SCRIPT, 1, key, String(windowMs)) as Promise<unknown>
    )
  );
}

// Equal-length HMACs, so the comparison takes the same time for any input.
function sameAddress(secret: string, given: string, configured: string): boolean {
  const mac = (value: string) => createHmac("sha256", secret).update(value).digest();
  return timingSafeEqual(mac(given.trim().toLowerCase()), mac(configured));
}

function hourKey(now: Date): string {
  return now.toISOString().slice(0, 13).replace(/[-T]/g, "");
}

async function noteFailure(now: Date): Promise<void> {
  try {
    const failures = await count(`review-login:fail:all:${hourKey(now)}`, 2 * HOUR_MS);
    if (failures === REVIEW_FAILURE_ALERT) {
      await logReviewLoginEvent(
        "WARNING",
        `App review sign-in: ${failures} failed attempts within one hour`,
        "many-failures",
        { count: failures }
      );
    }
  } catch {
    // Only the hourly warning is lost; the attempt was counted per address.
  }
}

// Once an hour at most: a request reached the sign-in without x-real-ip.
async function noteMissingAddress(): Promise<void> {
  const first = await withTimeout(
    getRedisConnection().set("review-login:no-client-ip", "1", "PX", HOUR_MS, "NX")
  );
  if (first === "OK") {
    await logReviewLoginEvent(
      "WARNING",
      "App review sign-in without a client IP address (x-real-ip): such attempts count only toward the limit for all addresses",
      "no-client-ip"
    );
  }
}

function sessionExpiry(config: ReviewLoginConfig, now: Date): Date {
  return new Date(Math.min(now.getTime() + REVIEW_SESSION_MAX_MS, config.endsAt.getTime()));
}

/**
 * Checks the reviewer's address and password and, when both are right,
 * creates the demo workspace (first time) and a session of at most 24 hours.
 * Never throws.
 */
export async function signInReviewer({
  email,
  password,
  ip,
  now = new Date(),
  env = process.env,
}: {
  email: unknown;
  password: unknown;
  /** The x-real-ip header, as the request carried it. */
  ip: string | null | undefined;
  now?: Date;
  env?: Record<string, string | undefined>;
}): Promise<ReviewSignInResult> {
  const config = readReviewLoginConfig(env, now);
  if (!config) return { ok: false, reason: "off" };
  const secret = env.NEXTAUTH_SECRET as string;

  const parsed = input.safeParse({ email, password });
  if (!parsed.success) return { ok: false, reason: "invalid" };

  if (checksRunning >= REVIEW_MAX_CONCURRENT_CHECKS) {
    return { ok: false, reason: "unavailable" };
  }
  checksRunning++;
  try {
    const bucket = clientAddressBucket(ip);
    const bucketKey = bucket ? `review-login:fail:ip:${keyed(secret, bucket)}` : null;
    try {
      if (bucketKey) {
        const attempts = await count(bucketKey, REVIEW_ATTEMPT_WINDOW_MS);
        if (attempts > REVIEW_MAX_ATTEMPTS) return { ok: false, reason: "limited" };
      } else {
        await noteMissingAddress();
      }
    } catch {
      return { ok: false, reason: "unavailable" };
    }

    // Both checks always run: the time must not tell whether the address
    // was right.
    const addressRight = sameAddress(secret, parsed.data.email, config.email);
    const passwordRight = await verifyReviewPassword(
      parsed.data.password,
      config.passwordHash
    );
    if (!addressRight || !passwordRight) {
      await noteFailure(now);
      return { ok: false, reason: "invalid" };
    }

    if (bucketKey) {
      await withTimeout(getRedisConnection().del(bucketKey)).catch(() => {});
    }

    let userId: string;
    try {
      const workspace = await ensureReviewDemoWorkspace(config.email);
      userId = workspace.ownerId;
    } catch (error) {
      if (error instanceof ReviewSetupError) {
        await logReviewLoginEvent(
          "ERROR",
          "App review sign-in refused: the reviewer address belongs to another workspace",
          "blocked"
        );
        return { ok: false, reason: "blocked" };
      }
      console.error(
        "[Review login] Demo workspace not available:",
        error instanceof Error ? error.message : error
      );
      return { ok: false, reason: "unavailable" };
    }

    const sessionToken = `${REVIEW_TOKEN_PREFIX}${config.tag}.${randomBytes(32).toString("base64url")}`;
    const expires = sessionExpiry(config, now);
    try {
      await prisma.session.create({ data: { sessionToken, userId, expires } });
    } catch (error) {
      console.error(
        "[Review login] Session not created:",
        error instanceof Error ? error.message : error
      );
      return { ok: false, reason: "unavailable" };
    }

    // Who signed in stays out of it: no address, no IP.
    await logReviewLoginEvent("INFO", "App review sign-in: someone signed in", "signed-in");
    return { ok: true, sessionToken, expires, userId };
  } finally {
    checksRunning--;
  }
}
