/**
 * S9-D1 (Meta submission plan, part B, Sammel-Stufe): an e-mail to the
 * operators when the DM server (the worker) stops answering, its queue stands
 * still or the database does not answer; a reminder every 12 hours while that
 * lasts; one all-clear when it is over. The alerts about Instagram (A1, A2)
 * go out from inside the worker and stop with it; this one runs in the web
 * app.
 *
 * What counts as down:
 * - worker: its last heartbeat (WORKER_LAST_SEEN_KEY, lib/ops/worker-health.ts)
 *   is older than 10 minutes. Without that key (a worker from before it): the
 *   heartbeat itself is missing at two checks at least 10 minutes apart.
 * - queue: jobs wait with none active, by the rule of /api/health
 *   (lib/ops/service-health.ts), at two checks at least 10 minutes apart.
 * - database: the worker's own check at the start of its poll
 *   (WORKER_DATABASE_KEY) failed twice in a row, while that key is at most two
 *   of its poll intervals plus 5 minutes old; or the daily cron's check
 *   (ops:alarm:db) failed twice, 10 seconds apart, and no newer result of
 *   either source says the database answers. So the next webhook check cannot
 *   clear a cron-only failure minutes after its alert.
 * - Redis: the check's own Redis calls fail twice, 3 seconds apart.
 *
 * When: after a webhook with a valid signature, once the answer is sent
 * (app/api/webhook/route.ts, after()), at most one check per 5 minutes across
 * instances (ops:alarm:check); and in the daily cron
 * (app/api/cron/refresh-tokens), with its own database check. A quiet night
 * can delay the mail until the next webhook or the morning. The webhook path
 * reads Redis only and touches the database only to record a mail that went
 * out, so Neon can sleep: the database signals come from the worker's poll
 * and the cron, which wake it anyway. /api/health is no trigger.
 *
 * Mails: one incident at a time (ops:alarm:state), decided and written under
 * a short lock (ops:alarm:lock), so two instances never send the same mail.
 * The alert when a signal first counts as down; a reminder every 12 hours
 * while one does; one all-clear at the first check where none does, only
 * after an alert. A new incident within an hour of an all-clear waits until
 * that hour is over. One mail lists everything that counts. Each mail to each
 * person carries an Idempotency-Key, service-alarm:<since>:<number>:<hashed
 * recipient>; a send without an answer gives the mail back for the next check,
 * a refusal keeps it. Every mail that went out writes one INFO event without
 * a workspace: kinds and times only.
 *
 * Redis down: no state, no database call, no event (one console line), and at
 * most one check per 15 minutes per instance (process memory). The e-mail's
 * key carries the 12-hour period, service-alarm:redis:<date>-<00|12>:<hashed
 * recipient>, and its text is the same on every instance, so Resend sends it
 * once per period. No all-clear follows it. With SMTP the key does nothing,
 * so that e-mail then goes only from the daily cron.
 *
 * Recipients: OPERATOR_EMAILS, otherwise ALLOWED_EMAILS (operatorRecipients).
 * Without recipients or e-mail settings nothing is read or claimed.
 */

import type Redis from "ioredis";
import { prisma } from "@/lib/db/client";
import { errorClassAndCode } from "@/lib/conversation/unsent";
import { resolveLocale } from "@/lib/i18n";
import { hashedRecipient } from "@/lib/ops/incident-mail";
import { mailTransportFromEnv, type MailResult, type MailTransport } from "@/lib/ops/mail";
import { operatorRecipients } from "@/lib/ops/operators";
import {
  buildServiceAlarmEmail,
  type ServiceAlarmMail,
  type ServiceSignal,
} from "@/lib/ops/service-alarm-email";
import { queueStuck } from "@/lib/ops/service-health";
import {
  WORKER_DATABASE_KEY,
  WORKER_HEALTH_KEY,
  WORKER_LAST_SEEN_KEY,
} from "@/lib/ops/worker-health";
import { getDMQueue, getRedisConnection } from "@/lib/queue/client";

type Env = Record<string, string | undefined>;

const MINUTE = 60_000;
/** The worker counts as silent once its last heartbeat is older than this. */
export const WORKER_SILENT_MS = 10 * MINUTE;
/** Two sightings of a signal count when they are at least this far apart. */
export const SIGHTING_MS = 10 * MINUTE;
/** While an incident lasts, a reminder after this long. */
export const REMINDER_MS = 12 * 60 * MINUTE;
/** After an all-clear, a new incident's alert waits this long. */
export const QUIET_AFTER_ALL_CLEAR_MS = 60 * MINUTE;
/** At most one webhook check in this time, across instances. */
export const CHECK_INTERVAL_MS = 5 * MINUTE;
/** With Redis down, at most one check in this time per instance. */
export const REDIS_DOWN_RECHECK_MS = 15 * MINUTE;
/** The worker's database key counts this long past two of its poll intervals. */
export const DATABASE_KEY_GRACE_MS = 5 * MINUTE;
/** The wait before Redis is asked a second time. */
export const REDIS_RETRY_MS = 3_000;
/** The wait before the cron asks the database a second time. */
export const DATABASE_RETRY_MS = 10_000;
const REDIS_TIMEOUT_MS = 3_000;
const DATABASE_TIMEOUT_MS = 8_000;
const LOCK_MS = 30_000;
const STATE_TTL_SECONDS = 30 * 24 * 60 * 60;
const SIGHTING_TTL_SECONDS = 24 * 60 * 60;
const CRON_DATABASE_TTL_SECONDS = 2 * 24 * 60 * 60;

export const ALARM_CHECK_KEY = "ops:alarm:check";
export const ALARM_LOCK_KEY = "ops:alarm:lock";
export const ALARM_STATE_KEY = "ops:alarm:state";
export const ALARM_DATABASE_KEY = "ops:alarm:db";
/** The payload kind of the event of a mail. */
export const SERVICE_ALARM_EVENT = "service-alarm";

export function alarmSightingKey(signal: "worker" | "queue"): string {
  return `ops:alarm:seen:${signal}`;
}

/** The incident, as ops:alarm:state keeps it. */
export interface AlarmState {
  /** ISO time the open incident began; null while none is open. */
  since: string | null;
  /** What counted as down at its last mail. */
  signals: ServiceSignal[];
  /** The incident's mails that went out: the alert is the first. */
  mails: number;
  /** ISO time of its last mail. */
  lastMailAt: string | null;
  /** ISO time of the last all-clear. */
  clearedAt: string | null;
}

const NO_INCIDENT: AlarmState = { since: null, signals: [], mails: 0, lastMailAt: null, clearedAt: null };

/** What one check read from Redis. Times in ms. */
export interface AlarmReadings {
  /** The worker's heartbeat key exists (it lives 2 minutes). */
  heartbeat: boolean;
  lastSeen: number | null;
  workerDatabase: { ok: boolean; at: number; failures: number; intervalMs: number } | null;
  cronDatabase: { ok: boolean; at: number } | null;
  seen: { worker: number | null; queue: number | null };
  state: AlarmState;
  counts: { [state: string]: number };
}

/** A signal that counts as down, with since when (ms). */
export interface SignalDown {
  signal: ServiceSignal;
  since: number;
}

type Sighting = "set" | "clear" | "keep";

export type ServiceAlarmOutcome =
  | "no-recipients"
  | "no-mail"
  /** Another check ran in the last 5 minutes. */
  | "skipped"
  /** Redis did not answer in this instance less than 15 minutes ago. */
  | "redis-down-waiting"
  | "redis-down-mailed"
  | "redis-down-not-sent"
  /** Redis down, SMTP, and not the cron: no mail. */
  | "redis-down-smtp"
  | "healthy"
  /** Something counts as down, and no mail is due. */
  | "down"
  /** Within the hour after an all-clear. */
  | "waiting"
  /** Another instance holds the lock. */
  | "locked"
  | "alert"
  | "reminder"
  | "all-clear"
  /** An incident whose alert never went out is over. */
  | "closed"
  /** Nobody got the mail. */
  | "mail-failed"
  /** Redis failed after the reads. */
  | "error";

export interface ServiceAlarmResult {
  outcome: ServiceAlarmOutcome;
  signals?: ServiceSignal[];
}

export interface ServiceAlarmOptions {
  source?: "webhook" | "cron";
  env?: Env;
  /** Null: no e-mail settings. Absent: from env. */
  transport?: MailTransport | null;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The cron's own database check, kept in ops:alarm:db (cron only). */
  database?: { ok: boolean; at: number };
}

class AlarmTimeoutError extends Error {
  constructor() {
    super("Redis did not answer in time");
    this.name = "AlarmTimeoutError";
  }
}

function withTimeout<T>(promise: Promise<T>, ms = REDIS_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AlarmTimeoutError()), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Once more after a pause when the first try fails; the second error is thrown. */
async function twice<T>(attempt: () => Promise<T>, sleep: (ms: number) => Promise<void>): Promise<T> {
  try {
    return await attempt();
  } catch {
    await sleep(REDIS_RETRY_MS);
    return attempt();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(value: string | null | undefined): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function parseTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

const SIGNALS: readonly ServiceSignal[] = ["worker", "queue", "database"];
const isSignal = (value: unknown): value is ServiceSignal => SIGNALS.includes(value as ServiceSignal);

export function parseAlarmState(value: string | null | undefined): AlarmState {
  const raw = parseJson(value);
  if (!isRecord(raw)) return { ...NO_INCIDENT };
  const iso = (field: unknown) => (parseTime(field) === null ? null : (field as string));
  return {
    since: iso(raw.since),
    signals: Array.isArray(raw.signals) ? raw.signals.filter(isSignal) : [],
    mails: typeof raw.mails === "number" && raw.mails > 0 ? Math.floor(raw.mails) : 0,
    lastMailAt: iso(raw.lastMailAt),
    clearedAt: iso(raw.clearedAt),
  };
}

function parseWorkerDatabase(value: string | null | undefined): AlarmReadings["workerDatabase"] {
  const raw = parseJson(value);
  if (!isRecord(raw) || typeof raw.ok !== "boolean") return null;
  const at = parseTime(raw.at);
  const { failures, intervalMs } = raw;
  if (at === null || typeof intervalMs !== "number" || !(intervalMs > 0)) return null;
  return {
    ok: raw.ok,
    at,
    failures: typeof failures === "number" && failures >= 0 ? failures : raw.ok ? 0 : 1,
    intervalMs,
  };
}

function parseCronDatabase(value: string | null | undefined): AlarmReadings["cronDatabase"] {
  const raw = parseJson(value);
  if (!isRecord(raw) || typeof raw.ok !== "boolean") return null;
  const at = parseTime(raw.at);
  return at === null ? null : { ok: raw.ok, at };
}

/** Everything one check needs: one MGET and the queue's counts. */
async function readAlarm(redis: Redis): Promise<AlarmReadings> {
  const [heartbeat, lastSeen, workerDatabase, cronDatabase, seenWorker, seenQueue, state] =
    await withTimeout(
      redis.mget(
        WORKER_HEALTH_KEY,
        WORKER_LAST_SEEN_KEY,
        WORKER_DATABASE_KEY,
        ALARM_DATABASE_KEY,
        alarmSightingKey("worker"),
        alarmSightingKey("queue"),
        ALARM_STATE_KEY
      )
    );
  const counts = await withTimeout(getDMQueue().getJobCounts("waiting", "active"));
  return {
    heartbeat: heartbeat !== null,
    lastSeen: parseTime(lastSeen),
    workerDatabase: parseWorkerDatabase(workerDatabase),
    cronDatabase: parseCronDatabase(cronDatabase),
    seen: { worker: parseTime(seenWorker), queue: parseTime(seenQueue) },
    state: parseAlarmState(state),
    counts,
  };
}

/** Which signals count as down now, and what to do with the sightings. Pure. */
export function evaluateSignals(
  readings: AlarmReadings,
  at: number
): { down: SignalDown[]; sightings: Record<"worker" | "queue", Sighting> } {
  const down: SignalDown[] = [];
  const sightings: Record<"worker" | "queue", Sighting> = { worker: "keep", queue: "keep" };
  const clearIfSeen = (seen: number | null): Sighting => (seen === null ? "keep" : "clear");

  // The worker: its last heartbeat says how long it has been silent.
  if (readings.lastSeen !== null) {
    if (at - readings.lastSeen > WORKER_SILENT_MS) {
      down.push({ signal: "worker", since: readings.lastSeen });
    }
    sightings.worker = clearIfSeen(readings.seen.worker);
  } else if (readings.heartbeat) {
    sightings.worker = clearIfSeen(readings.seen.worker);
  } else if (readings.seen.worker === null) {
    sightings.worker = "set";
  } else if (at - readings.seen.worker >= SIGHTING_MS) {
    down.push({ signal: "worker", since: readings.seen.worker });
  }

  // The queue: stuck at two checks at least 10 minutes apart.
  if (queueStuck(readings.counts)) {
    if (readings.seen.queue === null) sightings.queue = "set";
    else if (at - readings.seen.queue >= SIGHTING_MS) {
      down.push({ signal: "queue", since: readings.seen.queue });
    }
  } else {
    sightings.queue = clearIfSeen(readings.seen.queue);
  }

  // The database: the newer result of the worker's poll and the daily cron.
  const worker = readings.workerDatabase;
  const cron = readings.cronDatabase;
  const sinces: number[] = [];
  if (
    worker &&
    !worker.ok &&
    worker.failures >= 2 &&
    at - worker.at <= 2 * worker.intervalMs + DATABASE_KEY_GRACE_MS &&
    !(cron?.ok && cron.at > worker.at)
  ) {
    sinces.push(worker.at - (worker.failures - 1) * worker.intervalMs);
  }
  if (cron && !cron.ok && !(worker?.ok && worker.at > cron.at)) sinces.push(cron.at);
  if (sinces.length > 0) down.push({ signal: "database", since: Math.min(...sinces) });

  return { down, sightings };
}

/** What the incident needs now. Pure. */
export type AlarmStep =
  | { kind: "none" }
  | { kind: "wait" }
  | { kind: "close" }
  | { kind: "mail"; mail: "alert" | "reminder" | "all-clear"; number: number; since: string };

export function nextAlarmStep(state: AlarmState, down: SignalDown[], at: number): AlarmStep {
  if (down.length > 0) {
    if (!state.since) {
      const cleared = parseTime(state.clearedAt);
      if (cleared !== null && at - cleared < QUIET_AFTER_ALL_CLEAR_MS) return { kind: "wait" };
      const since = Math.min(...down.map((entry) => entry.since));
      return { kind: "mail", mail: "alert", number: 1, since: new Date(since).toISOString() };
    }
    if (state.mails === 0) return { kind: "mail", mail: "alert", number: 1, since: state.since };
    const last = parseTime(state.lastMailAt) ?? 0;
    if (at - last >= REMINDER_MS) {
      return { kind: "mail", mail: "reminder", number: state.mails + 1, since: state.since };
    }
    return { kind: "none" };
  }
  if (!state.since) return { kind: "none" };
  // Only after an alert: an incident whose alert never went out ends quietly.
  if (state.mails === 0) return { kind: "close" };
  return { kind: "mail", mail: "all-clear", number: state.mails + 1, since: state.since };
}

export function serviceAlarmIdempotencyKey(since: string, number: number, to: string): string {
  return `service-alarm:${since}:${number}:${hashedRecipient(to)}`;
}

/** The 12-hour period of the e-mail when Redis is down, in UTC: <date>-<00|12>. */
export function redisDownPeriod(at: number): string {
  const iso = new Date(at).toISOString();
  return `${iso.slice(0, 10)}-${Number(iso.slice(11, 13)) < 12 ? "00" : "12"}`;
}

/** `{NEXTAUTH_URL}/diagnostics`, or null without the app's address. */
export function diagnosticsUrl(env: Env = process.env): string | null {
  const base = env.NEXTAUTH_URL?.trim().replace(/\/+$/, "");
  return base && /^https?:\/\//.test(base) ? `${base}/diagnostics` : null;
}

const SIGNAL_LABEL: Record<ServiceSignal, string> = {
  worker: "worker silent",
  queue: "queue stuck",
  database: "database not answering",
};

interface Context {
  source: "webhook" | "cron";
  env: Env;
  transport: MailTransport;
  recipients: string[];
  at: number;
}

async function sendToAll(
  context: Context,
  mail: ServiceAlarmMail,
  input: Omit<Parameters<typeof buildServiceAlarmEmail>[0], "locale" | "mail" | "diagnosticsUrl">,
  keyOf: (to: string) => string
): Promise<{ delivered: number; failures: Extract<MailResult, { ok: false }>[] }> {
  const locale = resolveLocale(context.env.DEFAULT_LOCALE) === "de" ? "de" : "en";
  const email = buildServiceAlarmEmail({
    ...input,
    locale,
    mail,
    diagnosticsUrl: diagnosticsUrl(context.env),
  });
  const failures: Extract<MailResult, { ok: false }>[] = [];
  let delivered = 0;
  for (const to of context.recipients) {
    const result = await context.transport.send({ to, ...email, idempotencyKey: keyOf(to) });
    if (result.ok) delivered += 1;
    else failures.push(result);
  }
  return { delivered, failures };
}

async function recordEvent(
  level: "INFO" | "WARNING",
  message: string,
  payload: Record<string, string | number | null | { signal: ServiceSignal; since: string }[]>
): Promise<void> {
  try {
    await prisma.operationalEvent.create({
      data: { workspaceId: null, source: "SYSTEM", level, message, payload: { kind: SERVICE_ALARM_EVENT, ...payload } },
    });
  } catch {
    console.warn("[Service alarm] Event not recorded");
  }
}

/** The e-mail while Redis does not answer: no state, no database, no event. */
async function mailRedisDown(context: Context): Promise<ServiceAlarmResult> {
  console.error("[Service alarm] Redis did not answer twice, 3 seconds apart");
  if (context.transport.name !== "resend" && context.source !== "cron") {
    return { outcome: "redis-down-smtp" };
  }
  const period = redisDownPeriod(context.at);
  const { delivered, failures } = await sendToAll(
    context,
    "redis-down",
    {},
    (to) => `service-alarm:redis:${period}:${hashedRecipient(to)}`
  );
  if (delivered > 0) {
    console.log(`[Service alarm] E-mail about Redis sent for ${period}`);
    return { outcome: "redis-down-mailed" };
  }
  console.warn(
    `[Service alarm] E-mail about Redis not sent (${context.transport.name}): ${failures
      .map((failure) => failure.error)
      .join("; ")}`
  );
  return { outcome: "redis-down-not-sent" };
}

function describeSignals(signals: SignalDown[]): string {
  return signals
    .map((entry) => `${SIGNAL_LABEL[entry.signal]} since ${new Date(entry.since).toISOString()}`)
    .join(", ");
}

/**
 * The step under the lock: open the incident before its alert, so a retry
 * uses the same key, send, and write what went out.
 */
async function act(
  redis: Redis,
  context: Context,
  state: AlarmState,
  step: Extract<AlarmStep, { kind: "mail" | "close" }>,
  down: SignalDown[]
): Promise<ServiceAlarmResult> {
  const saveState = (next: AlarmState) =>
    withTimeout(redis.set(ALARM_STATE_KEY, JSON.stringify(next), "EX", STATE_TTL_SECONDS));
  const nowIso = new Date(context.at).toISOString();
  const signals = down.map((entry) => entry.signal);

  if (step.kind === "close") {
    await saveState({ ...state, since: null, signals: [], mails: 0, lastMailAt: null });
    return { outcome: "closed" };
  }

  let current = state;
  if (!current.since) {
    current = { ...current, since: step.since, signals, mails: 0, lastMailAt: null };
    await saveState(current);
  }

  const since = new Date(step.since);
  const { delivered, failures } = await sendToAll(
    context,
    step.mail,
    step.mail === "all-clear"
      ? { since, endedAt: new Date(context.at) }
      : { since, signals: down.map((entry) => ({ signal: entry.signal, since: new Date(entry.since) })) },
    (to) => serviceAlarmIdempotencyKey(step.since, step.number, to)
  );

  if (delivered === 0 && failures.some((failure) => failure.transient)) {
    // No answer: the next check sends the same mail with the same keys.
    console.warn(
      `[Service alarm] The ${step.mail} e-mail got no answer (${context.transport.name}); the next check tries again`
    );
    return { outcome: "mail-failed", signals };
  }

  // Sent, or refused (a refusal keeps the claim, as the other alerts do).
  await saveState(
    step.mail === "all-clear"
      ? { since: null, signals: [], mails: 0, lastMailAt: null, clearedAt: nowIso }
      : { ...current, signals, mails: step.number, lastMailAt: nowIso }
  );

  const detail =
    step.mail === "all-clear" ? `the DM server answers again; down since ${step.since}` : describeSignals(down);
  if (delivered > 0) {
    await recordEvent(
      "INFO",
      `Service alarm: ${step.mail} e-mail sent to ${delivered} ${delivered === 1 ? "person" : "people"} (${detail})`,
      {
        mail: step.mail,
        since: step.since,
        recipients: delivered,
        signals: down.map((entry) => ({ signal: entry.signal, since: new Date(entry.since).toISOString() })),
      }
    );
    return { outcome: step.mail, signals };
  }
  await recordEvent(
    "WARNING",
    `Service alarm: the ${step.mail} e-mail was not sent (${context.transport.name}): ${failures
      .map((failure) => failure.error)
      .join("; ")}; it is not sent again`,
    { mail: step.mail, since: step.since, recipients: 0 }
  );
  return { outcome: "mail-failed", signals };
}

async function decide(
  redis: Redis,
  context: Context,
  readings: AlarmReadings
): Promise<ServiceAlarmResult> {
  const { down, sightings } = evaluateSignals(readings, context.at);
  const nowIso = new Date(context.at).toISOString();
  for (const signal of ["worker", "queue"] as const) {
    if (sightings[signal] === "set") {
      await withTimeout(redis.set(alarmSightingKey(signal), nowIso, "EX", SIGHTING_TTL_SECONDS, "NX"));
    } else if (sightings[signal] === "clear") {
      await withTimeout(redis.del(alarmSightingKey(signal)));
    }
  }
  const signals = down.map((entry) => entry.signal);

  // Nothing due on what was read: no lock, nothing written.
  const first = nextAlarmStep(readings.state, down, context.at);
  if (first.kind === "none") return { outcome: down.length > 0 ? "down" : "healthy", signals };
  if (first.kind === "wait") return { outcome: "waiting", signals };

  const token = `${context.at}:${Math.random().toString(36).slice(2)}`;
  const locked = await withTimeout(redis.set(ALARM_LOCK_KEY, token, "PX", LOCK_MS, "NX"));
  if (locked !== "OK") return { outcome: "locked", signals };
  try {
    // Read again under the lock: another instance may have just sent it.
    const state = parseAlarmState(await withTimeout(redis.get(ALARM_STATE_KEY)));
    const step = nextAlarmStep(state, down, context.at);
    if (step.kind === "none") return { outcome: down.length > 0 ? "down" : "healthy", signals };
    if (step.kind === "wait") return { outcome: "waiting", signals };
    return await act(redis, context, state, step, down);
  } finally {
    try {
      if ((await withTimeout(redis.get(ALARM_LOCK_KEY))) === token) {
        await withTimeout(redis.del(ALARM_LOCK_KEY));
      }
    } catch {
      // It expires by itself.
    }
  }
}

async function databaseAnswers(): Promise<boolean> {
  try {
    await withTimeout(Promise.resolve(prisma.$queryRaw`SELECT 1`), DATABASE_TIMEOUT_MS);
    return true;
  } catch {
    return false;
  }
}

/**
 * One alarm with its own process memory (the Redis-down pause). The web app
 * uses the default one below; tests make several, as several instances.
 */
export function createServiceAlarm() {
  // When this instance last found Redis not answering.
  let redisDownAt: number | null = null;

  async function check(options: ServiceAlarmOptions = {}): Promise<ServiceAlarmResult> {
    const source = options.source ?? "webhook";
    const env = options.env ?? process.env;
    const transport = options.transport === undefined ? mailTransportFromEnv(env) : options.transport;
    const clock = options.clock ?? Date.now;
    const sleep = options.sleep ?? realSleep;

    const recipients = operatorRecipients(env);
    if (recipients.length === 0) return { outcome: "no-recipients" };
    if (!transport) return { outcome: "no-mail" };

    const at = clock();
    if (source === "webhook" && redisDownAt !== null && at - redisDownAt < REDIS_DOWN_RECHECK_MS) {
      return { outcome: "redis-down-waiting" };
    }
    const context: Context = { source, env, transport, recipients, at };

    let redis: Redis;
    let readings: AlarmReadings;
    try {
      redis = getRedisConnection();
      if (source === "webhook") {
        const gate = await twice(
          () => withTimeout(redis.set(ALARM_CHECK_KEY, "1", "PX", CHECK_INTERVAL_MS, "NX")),
          sleep
        );
        if (gate !== "OK") {
          redisDownAt = null;
          return { outcome: "skipped" };
        }
      } else if (options.database) {
        const database = { ok: options.database.ok, at: new Date(options.database.at).toISOString() };
        await twice(
          () =>
            withTimeout(
              redis.set(ALARM_DATABASE_KEY, JSON.stringify(database), "EX", CRON_DATABASE_TTL_SECONDS)
            ),
          sleep
        );
      }
      readings = await twice(() => readAlarm(redis), sleep);
    } catch {
      redisDownAt = at;
      return mailRedisDown(context);
    }
    redisDownAt = null;

    try {
      return await decide(redis, context, readings);
    } catch (error) {
      console.error("[Service alarm] Check stopped:", errorClassAndCode(error));
      return { outcome: "error" };
    }
  }

  /**
   * The daily cron's step: its own database check (SELECT 1, once more after
   * 10 seconds when it fails), kept in ops:alarm:db, then the check.
   */
  async function cron(options: Omit<ServiceAlarmOptions, "source" | "database"> = {}): Promise<ServiceAlarmResult> {
    const env = options.env ?? process.env;
    const transport = options.transport === undefined ? mailTransportFromEnv(env) : options.transport;
    if (operatorRecipients(env).length === 0) return { outcome: "no-recipients" };
    if (!transport) return { outcome: "no-mail" };
    const clock = options.clock ?? Date.now;
    const sleep = options.sleep ?? realSleep;
    let ok = await databaseAnswers();
    if (!ok) {
      await sleep(DATABASE_RETRY_MS);
      ok = await databaseAnswers();
    }
    return check({ ...options, env, transport, clock, sleep, source: "cron", database: { ok, at: clock() } });
  }

  return { check, cron };
}

const defaultAlarm = createServiceAlarm();

/** The check of this instance (webhook path by default). */
export function checkServiceAlarm(options?: ServiceAlarmOptions): Promise<ServiceAlarmResult> {
  return defaultAlarm.check(options);
}

/** The daily cron's step of this instance. */
export function runServiceAlarmCronStep(
  options?: Omit<ServiceAlarmOptions, "source" | "database">
): Promise<ServiceAlarmResult> {
  return defaultAlarm.cron(options);
}

/** For after() in the webhook route: the check, never throwing. */
export async function runServiceAlarmCheck(): Promise<void> {
  try {
    await defaultAlarm.check();
  } catch (error) {
    console.error("[Service alarm] Check failed:", errorClassAndCode(error));
  }
}
