/**
 * B1 (Meta submission plan, part B, amendment C): e-mails before the app
 * review sign-in ends. If it ends while Meta still reviews, the reviewers
 * cannot get in and Meta rejects the whole submission, so a notice in
 * Diagnostics alone is not enough.
 *
 * The daily cron (app/api/cron/refresh-tokens, 05:00 UTC) calls this. While
 * the sign-in is on, the first run with at most 14 days left sends the
 * 14-day e-mail, the first run with at most 3 days left the 3-day e-mail,
 * each once per end date: a claim (SET NX) on
 * review-login:expiry-mail:<until>:<14|3> for 40 days. A later date is a new
 * end date and gets its own two e-mails. When both are due at once (the
 * sign-in was switched on late), only the 3-day one goes out.
 *
 * Recipients: OPERATOR_EMAILS, otherwise ALLOWED_EMAILS. Each person gets an
 * e-mail of their own with an Idempotency-Key that is the same for every
 * try. When nobody got it and a send got no answer, the claim goes back and
 * the next day's run tries again. Diagnostics gets an event without any
 * address.
 */

import { resolveLocale } from "@/lib/i18n";
import { getRedisConnection } from "@/lib/queue/client";
import { hashedRecipient } from "@/lib/ops/incident-mail";
import { mailTransportFromEnv, type MailResult, type MailTransport } from "@/lib/ops/mail";
import { operatorEmails } from "@/lib/ops/operators";
import { buildReviewExpiryEmail } from "@/lib/ops/review-login-expiry-email";
import { readReviewLoginConfig, reviewDaysLeft } from "./config";
import { logReviewLoginEvent } from "./events";

type Env = Record<string, string | undefined>;

/** The two reminders: days before the end. */
export type ReviewExpiryReminder = 14 | 3;
const CLAIM_TTL_SECONDS = 40 * 24 * 60 * 60;
const REDIS_TIMEOUT_MS = 3000;
const MAX_RECIPIENTS = 20;
const ADDRESS = /^[^@\s,;<>()"']+@[^@\s,;<>()"']+\.[^@\s,;<>()"']+$/;

export type ReviewExpiryOutcome =
  | "off"
  | "not-due"
  | "already-sent"
  | "no-recipients"
  | "no-mail"
  | "sent"
  | "failed";

export function reviewExpiryClaimKey(until: string, reminder: ReviewExpiryReminder): string {
  return `review-login:expiry-mail:${until}:${reminder}`;
}

/** Which reminder is due with this many days left, or null. */
export function dueReminder(daysLeft: number): ReviewExpiryReminder | null {
  if (daysLeft <= 3) return 3;
  if (daysLeft <= 14) return 14;
  return null;
}

/** OPERATOR_EMAILS, otherwise the addresses of ALLOWED_EMAILS. */
export function reviewExpiryRecipients(env: Env = process.env): string[] {
  const operators = operatorEmails(env);
  if (operators.length > 0) return operators;
  const seen = new Set<string>();
  for (const entry of (env.ALLOWED_EMAILS ?? "").split(",")) {
    const address = entry.trim().toLowerCase();
    if (address && ADDRESS.test(address)) seen.add(address);
  }
  return [...seen].slice(0, MAX_RECIPIENTS);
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

/**
 * Sends the reminder that is due, once. Throws only when Redis cannot be
 * asked (the cron's step catches it); a failed send is an outcome.
 */
export async function remindReviewLoginExpiry(
  now: Date = new Date(),
  {
    env = process.env,
    transport = mailTransportFromEnv(env),
  }: { env?: Env; transport?: MailTransport | null } = {}
): Promise<{ outcome: ReviewExpiryOutcome; reminder?: ReviewExpiryReminder; daysLeft?: number }> {
  const config = readReviewLoginConfig(env, now);
  if (!config) return { outcome: "off" };
  const daysLeft = reviewDaysLeft(config, now);
  const reminder = dueReminder(daysLeft);
  if (!reminder) return { outcome: "not-due", daysLeft };

  const recipients = reviewExpiryRecipients(env);
  if (recipients.length === 0) return { outcome: "no-recipients", reminder, daysLeft };
  if (!transport) return { outcome: "no-mail", reminder, daysLeft };

  const key = reviewExpiryClaimKey(config.until, reminder);
  const claimed = await withTimeout(
    getRedisConnection().set(key, now.toISOString(), "EX", CLAIM_TTL_SECONDS, "NX")
  );
  if (claimed !== "OK") return { outcome: "already-sent", reminder, daysLeft };

  // German for DEFAULT_LOCALE=de, English otherwise, as the other operator e-mails.
  const locale = resolveLocale(env.DEFAULT_LOCALE) === "de" ? "de" : "en";
  const email = buildReviewExpiryEmail({ locale, until: config.until, daysLeft });
  const results: MailResult[] = [];
  for (const to of recipients) {
    results.push(
      await transport.send({
        to,
        ...email,
        idempotencyKey: `review-login-expiry:${config.until}:${reminder}:${hashedRecipient(to)}`,
      })
    );
  }
  const failures = results.filter(
    (result): result is Extract<MailResult, { ok: false }> => !result.ok
  );
  const delivered = results.length - failures.length;

  if (delivered > 0) {
    await logReviewLoginEvent(
      "INFO",
      `App review sign-in ends on ${config.until}: the ${reminder}-day reminder e-mail went to ${delivered} ${delivered === 1 ? "person" : "people"} (${transport.name})`,
      "expiry-mail",
      { reminder, recipients: delivered }
    );
    return { outcome: "sent", reminder, daysLeft };
  }

  // Nobody got it. Without an answer it may go out tomorrow with the same
  // keys; a refusal keeps the claim.
  const retry = failures.some((failure) => failure.transient);
  if (retry) await withTimeout(getRedisConnection().del(key)).catch(() => {});
  await logReviewLoginEvent(
    "WARNING",
    `App review sign-in ends on ${config.until}: the ${reminder}-day reminder e-mail was not sent (${transport.name}): ${failures.map((failure) => failure.error).join("; ")}; ${retry ? "the next daily run tries again" : "it is not sent again"}`,
    "expiry-mail",
    { reminder, recipients: 0 }
  );
  return { outcome: "failed", reminder, daysLeft };
}
