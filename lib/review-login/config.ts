/**
 * B1 (Meta submission plan, part B): whether the app review sign-in is on.
 *
 * Meta's reviewers cannot receive a magic link, so they sign in with an
 * e-mail address and a password, for exactly one address, only while the
 * review runs. Three variables of the web app (never the worker) switch it
 * on, all three or none:
 *
 * - REVIEW_LOGIN_EMAIL: the one address. It must not be in ALLOWED_EMAILS:
 *   then the sign-in counts as off (one console warning), because that
 *   address would otherwise lose its magic link (lib/auth.ts).
 * - REVIEW_LOGIN_PASSWORD_HASH: scrypt hash of the password
 *   (lib/review-login/password.ts); the plaintext stays in the operator's file.
 * - REVIEW_LOGIN_UNTIL: the last valid day, YYYY-MM-DD, inclusive until
 *   23:59:59 UTC.
 *
 * Read on every call, so a changed variable takes effect with the next
 * request after a redeploy. Nothing here touches Redis or the database.
 */

import { createHmac } from "node:crypto";
import { parseReviewPasswordHash } from "./password";

type Env = Record<string, string | undefined>;

/** A reviewer session lasts at most this long, and never beyond the end date. */
export const REVIEW_SESSION_MAX_MS = 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const EMAIL = /^[^@\s,;<>()"']+@[^@\s,;<>()"']+\.[^@\s,;<>()"']+$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface ReviewLoginConfig {
  /** The one address, lower case. */
  email: string;
  passwordHash: string;
  /** The last valid day, YYYY-MM-DD. */
  until: string;
  /** The last moment of that day in UTC. */
  endsAt: Date;
  /**
   * Binds reviewer sessions to this configuration: a new password, address
   * or date (or a new NEXTAUTH_SECRET) gives another tag and ends them.
   */
  tag: string;
}

/** An address as compared everywhere: trimmed and lower case. */
export function normaliseEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length > 0 && email.length <= 254 && EMAIL.test(email) ? email : null;
}

function allowedEmails(env: Env): string[] {
  return (env.ALLOWED_EMAILS ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

let warnedAllowed = false;

/**
 * The configured reviewer address whenever REVIEW_LOGIN_EMAIL is a valid
 * address outside ALLOWED_EMAILS, also while the hash or the date is
 * missing or past. The magic link, invitations and the members API refuse
 * it (lib/auth.ts, lib/workspace.ts). Null otherwise.
 */
export function configuredReviewEmail(env: Env = process.env): string | null {
  const email = normaliseEmail(env.REVIEW_LOGIN_EMAIL);
  if (!email) return null;
  if (allowedEmails(env).includes(email)) {
    if (!warnedAllowed) {
      warnedAllowed = true;
      console.warn(
        "[Review login] REVIEW_LOGIN_EMAIL is also in ALLOWED_EMAILS: the app review sign-in stays off"
      );
    }
    return null;
  }
  return email;
}

/** Whether an address is the app review sign-in's own. */
export function isReviewEmail(value: unknown, env: Env = process.env): boolean {
  const reviewer = configuredReviewEmail(env);
  return reviewer !== null && normaliseEmail(value) === reviewer;
}

/** A real calendar day as YYYY-MM-DD, with the last moment of it in UTC. */
export function parseUntil(value: unknown): { until: string; endsAt: Date } | null {
  if (typeof value !== "string") return null;
  const until = value.trim();
  const match = DATE.exec(until);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const start = Date.UTC(year, month - 1, day);
  const check = new Date(start);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { until, endsAt: new Date(start + DAY_MS - 1) };
}

export function reviewTag(
  secret: string,
  email: string,
  passwordHash: string,
  until: string
): string {
  return createHmac("sha256", secret)
    .update(`review-login|v1|${email}|${passwordHash}|${until}`)
    .digest("base64url")
    .slice(0, 16);
}

/**
 * The active configuration, or null: then the sign-in is off. Off when a
 * value is missing or malformed, NEXTAUTH_SECRET is missing, the address is
 * in ALLOWED_EMAILS, or the last day is over.
 */
export function readReviewLoginConfig(
  env: Env = process.env,
  now: Date = new Date()
): ReviewLoginConfig | null {
  const email = configuredReviewEmail(env);
  if (!email) return null;
  const passwordHash = env.REVIEW_LOGIN_PASSWORD_HASH?.trim();
  if (!passwordHash || !parseReviewPasswordHash(passwordHash)) return null;
  const end = parseUntil(env.REVIEW_LOGIN_UNTIL);
  if (!end) return null;
  const secret = env.NEXTAUTH_SECRET;
  if (!secret) return null;
  if (now.getTime() > end.endsAt.getTime()) return null;
  return {
    email,
    passwordHash,
    until: end.until,
    endsAt: end.endsAt,
    tag: reviewTag(secret, email, passwordHash, end.until),
  };
}

/** Whole days from today (UTC) to the last valid day: 0 on that day itself. */
export function reviewDaysLeft(config: Pick<ReviewLoginConfig, "endsAt">, now: Date = new Date()): number {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const last = config.endsAt.getTime() - (DAY_MS - 1);
  return Math.round((last - today) / DAY_MS);
}

/** Tests: forget that the ALLOWED_EMAILS warning was printed. */
export function resetReviewConfigWarnings(): void {
  warnedAllowed = false;
}
