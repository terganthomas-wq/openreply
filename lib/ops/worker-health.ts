import { MANUAL_SEND_FEATURE } from "@/lib/comments/manual";
import { CONVERSATION_CONTROLS_FEATURE } from "@/lib/conversation/controls";
import { prisma } from "@/lib/db/client";
import { getRedisConnection } from "@/lib/queue/client";

export const WORKER_HEALTH_KEY = "health:worker:dm";
const WORKER_ALERTS_KEY = "alerts:worker:dm";
const WORKER_HEARTBEAT_TTL_SECONDS = 120;
/**
 * S9-D1: when the worker last wrote its heartbeat (ISO time), written with
 * every heartbeat and kept 30 days, so the service alarm in the web app
 * (lib/ops/service-alarm.ts) knows how long the worker has been silent after
 * the heartbeat itself expired.
 */
export const WORKER_LAST_SEEN_KEY = "health:worker:dm:last";
const WORKER_LAST_SEEN_TTL_SECONDS = 30 * 24 * 60 * 60;
/**
 * S9-D1: the worker's own database check at the start of each poll
 * (WorkerDatabaseCheck), kept a day. The web app does not know the worker's
 * poll interval otherwise, and must not wake the database itself.
 */
export const WORKER_DATABASE_KEY = "health:worker:dm:db";
const WORKER_DATABASE_TTL_SECONDS = 24 * 60 * 60;
// A SELECT 1 that takes longer counts as failed: Neon wakes in seconds.
const DATABASE_CHECK_TIMEOUT_MS = 20_000;

/**
 * What this worker can do beyond what every worker before it could, named in
 * its heartbeat. The web app and the worker are updated one after the other
 * (deploy/README.de.md, Updates): a feature whose jobs an older worker would
 * misread waits until the running worker names it.
 */
export const WORKER_FEATURES: readonly string[] = [
  MANUAL_SEND_FEATURE,
  // B5: the hand-off, stop and start words; the settings card names a worker without it.
  CONVERSATION_CONTROLS_FEATURE,
];

export interface WorkerHeartbeat {
  status: "running";
  worker: "dm";
  pid: number;
  hostname?: string;
  startedAt?: string;
  checkedAt: string;
  // Absent in the heartbeat of a worker from before features were named.
  features?: string[];
}

export interface WorkerHealth {
  healthy: boolean;
  heartbeat: WorkerHeartbeat | null;
  ageMs: number | null;
}

export interface WorkerAlert {
  level: "warning" | "error";
  message: string;
  jobId?: string;
  instagramAccountId?: string;
  commentId?: string;
  createdAt: string;
}

function parseJson<T>(value: string | null): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

export async function recordWorkerHeartbeat(
  heartbeat: Omit<WorkerHeartbeat, "checkedAt" | "status" | "worker" | "features">
) {
  const payload: WorkerHeartbeat = {
    ...heartbeat,
    status: "running",
    worker: "dm",
    checkedAt: new Date().toISOString(),
    features: [...WORKER_FEATURES],
  };

  // One round trip for both keys (MULTI): the heartbeat and, for the
  // service alarm, the time of the last one.
  const results = await getRedisConnection()
    .multi()
    .set(WORKER_HEALTH_KEY, JSON.stringify(payload), "EX", WORKER_HEARTBEAT_TTL_SECONDS)
    .set(WORKER_LAST_SEEN_KEY, payload.checkedAt, "EX", WORKER_LAST_SEEN_TTL_SECONDS)
    .exec();
  if (!results) throw new Error("Heartbeat not written");
  const failed = results.find(([error]) => error);
  if (failed) throw failed[0];
}

/** S9-D1: what the worker's database check found (WORKER_DATABASE_KEY). */
export interface WorkerDatabaseCheck {
  ok: boolean;
  /** ISO time of the check. */
  at: string;
  /** Checks in a row that failed: 0 after one that worked. */
  failures: number;
  /** The worker's poll interval, so the reader knows when the key is stale. */
  intervalMs: number;
}

// Per process: the failed checks in a row.
let databaseFailures = 0;

/**
 * S9-D1: one SELECT 1 at the start of the worker's poll, which wakes the
 * database anyway, and its result in WORKER_DATABASE_KEY. Throws only when
 * Redis cannot take the result; the check's own failure is the result.
 */
export async function checkWorkerDatabase({
  intervalMs,
  now = () => new Date(),
}: {
  intervalMs: number;
  now?: () => Date;
}): Promise<WorkerDatabaseCheck> {
  let ok = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Database check timed out")), DATABASE_CHECK_TIMEOUT_MS);
      }),
    ]);
    databaseFailures = 0;
  } catch {
    ok = false;
    databaseFailures += 1;
  } finally {
    clearTimeout(timer);
  }
  const check: WorkerDatabaseCheck = {
    ok,
    at: now().toISOString(),
    failures: databaseFailures,
    intervalMs,
  };
  await getRedisConnection().set(
    WORKER_DATABASE_KEY,
    JSON.stringify(check),
    "EX",
    WORKER_DATABASE_TTL_SECONDS
  );
  return check;
}

export async function getWorkerHealth(): Promise<WorkerHealth> {
  const heartbeat = parseJson<WorkerHeartbeat>(
    await getRedisConnection().get(WORKER_HEALTH_KEY)
  );

  if (!heartbeat) {
    return { healthy: false, heartbeat: null, ageMs: null };
  }

  const ageMs = Date.now() - new Date(heartbeat.checkedAt).getTime();
  return {
    healthy: ageMs <= WORKER_HEARTBEAT_TTL_SECONDS * 1000,
    heartbeat,
    ageMs,
  };
}

/**
 * Whether the worker that runs right now is one from before `feature`: its
 * heartbeat is fresh and does not name it (WORKER_FEATURES). Without a fresh
 * heartbeat (no worker running, or Redis unreadable) nothing is known: false,
 * and a queued job waits for whichever worker comes next.
 */
export async function runningWorkerLacks(feature: string): Promise<boolean> {
  try {
    const health = await getWorkerHealth();
    return Boolean(
      health.healthy &&
        health.heartbeat &&
        !(health.heartbeat.features ?? []).includes(feature)
    );
  } catch {
    return false;
  }
}

export async function recordWorkerAlert(alert: Omit<WorkerAlert, "createdAt">) {
  const payload: WorkerAlert = {
    ...alert,
    createdAt: new Date().toISOString(),
  };

  const redis = getRedisConnection();
  await redis.lpush(WORKER_ALERTS_KEY, JSON.stringify(payload));
  await redis.ltrim(WORKER_ALERTS_KEY, 0, 24);
}

export async function getWorkerAlerts(limit = 10): Promise<WorkerAlert[]> {
  const values = await getRedisConnection().lrange(
    WORKER_ALERTS_KEY,
    0,
    Math.max(0, limit - 1)
  );

  return values
    .map((value) => parseJson<WorkerAlert>(value))
    .filter((value): value is WorkerAlert => Boolean(value));
}
