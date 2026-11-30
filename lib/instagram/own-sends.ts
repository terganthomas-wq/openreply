/**
 * B5 (Meta submission plan, part B): a register of the messages the app sent
 * itself, so that their echoes are never taken for a reply by hand
 * (lib/conversation/owner-reply.ts).
 *
 * Instagram sends every DM the account sends back as an echo, the app's own
 * included. lib/instagram/send-messages.ts notes each one here, for the
 * account's own Meta app only (Zernio accounts get no Meta webhooks):
 *
 * - after Meta answered with the message's id: `own:mid:<digest of the id>`
 *   for 6 hours (an id only, never a text);
 * - after a send whose outcome is unknown (no confirmed refusal, so it may
 *   have gone out): the time the send started in
 *   `own:unsure:<account>:<person>` for 10 minutes, so an echo close to it
 *   is not counted either.
 *
 * Every write is best effort with a short timeout and never fails or holds up
 * a send. Without REDIS_URL (nothing is queued then either) nothing is
 * written. Reads throw on a Redis error or after 3 seconds: a caller that
 * cannot tell must not pause anybody.
 */

import { createHash, randomUUID } from "node:crypto";
import { getRedisConnection } from "@/lib/queue/client";

/** How long a sent message's id is known. Echoes come within seconds. */
export const OWN_SEND_TTL_MS = 6 * 60 * 60_000;
/** How long a send with an unknown outcome keeps echoes from counting. */
export const UNSURE_SEND_TTL_MS = 10 * 60_000;
/** The longest a register write may hold up a send. */
export const OWN_SEND_WRITE_TIMEOUT_MS = 2_000;
/** The longest a register read may take before it counts as an error. */
export const OWN_SEND_READ_TIMEOUT_MS = 3_000;

/** The register key of one message: a digest of Meta's id, never the id itself. */
export function ownSendKey(messageId: string): string {
  return `own:mid:${createHash("sha256").update(messageId).digest("hex").slice(0, 32)}`;
}

/** The marker of sends with an unknown outcome from an account to a person. */
export function unsureSendKey(instagramId: string, recipientId: string): string {
  return `own:unsure:${instagramId}:${recipientId}`;
}

function registerAvailable(): boolean {
  return Boolean(process.env.REDIS_URL);
}

// Resolves when the write is done or after the timeout, whichever comes
// first; never rejects.
async function bestEffort(write: () => Promise<unknown>, what: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      write(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, OWN_SEND_WRITE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    console.warn(
      `[Own sends] Could not note ${what}:`,
      error instanceof Error ? error.message : "unknown error"
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Note a message Meta accepted, by its id (`message_id` of Meta's answer). */
export async function registerOwnSend(messageId: string | null | undefined): Promise<void> {
  if (!messageId || !registerAvailable()) return;
  await bestEffort(
    () => getRedisConnection().set(ownSendKey(messageId), "1", "PX", OWN_SEND_TTL_MS),
    "a sent message"
  );
}

/**
 * Note a send to `recipientId` whose outcome is unknown: it may have gone
 * out. `startedAt` is when the send started (S9-C1), which may be long
 * before its error arrived.
 */
export async function markUnsureSend(
  instagramId: string,
  recipientId: string,
  startedAt: number = Date.now()
): Promise<void> {
  if (!recipientId || !registerAvailable()) return;
  const key = unsureSendKey(instagramId, recipientId);
  await bestEffort(
    () =>
      getRedisConnection()
        .pipeline()
        .zadd(key, startedAt, `${startedAt}:${randomUUID().slice(0, 8)}`)
        .zremrangebyscore(key, "-inf", startedAt - UNSURE_SEND_TTL_MS)
        .pexpire(key, UNSURE_SEND_TTL_MS)
        .exec(),
    "a send with an unknown outcome"
  );
}

/** A read that did not answer within OWN_SEND_READ_TIMEOUT_MS. */
export class OwnSendsTimeoutError extends Error {
  constructor() {
    super(`Redis did not answer within ${OWN_SEND_READ_TIMEOUT_MS} ms`);
    this.name = "OwnSendsTimeoutError";
  }
}

async function withReadTimeout<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new OwnSendsTimeoutError()), OWN_SEND_READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Whether the app sent this message itself. Throws on a Redis error or timeout. */
export async function isOwnSend(messageId: string): Promise<boolean> {
  return (await withReadTimeout(getRedisConnection().get(ownSendKey(messageId)))) !== null;
}

/**
 * Whether a send with an unknown outcome from the account to the person
 * started between 3 minutes before `echoAt` and 5 seconds after it: the echo
 * may be that send's. Throws on a Redis error.
 */
export async function unsureSendNear(
  instagramId: string,
  recipientId: string,
  echoAt: number
): Promise<boolean> {
  const count = await withReadTimeout(
    getRedisConnection().zcount(
      unsureSendKey(instagramId, recipientId),
      echoAt - 3 * 60_000,
      echoAt + 5_000
    )
  );
  return Number(count) > 0;
}
