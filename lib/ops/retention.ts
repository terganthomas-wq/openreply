/**
 * E3 (Meta submission plan, part B, Sammel-Stufe S9-B1/B2): how long the app
 * keeps Meta's raw notifications and its finished queue jobs.
 *
 * - Stored Meta notifications (WebhookEvent) older than 30 days are deleted,
 *   in every status. Meta's Platform Terms ask to delete data that is no
 *   longer needed, and the clean-up of an unsent DM (lib/conversation/
 *   unsent.ts) searches exactly these 30 days, so no older copy of a message
 *   is left behind. Nothing references the table, so a delete touches no
 *   other row. The readers that look back further lose what is older: the
 *   sweep's ad copies of a post (lib/polling/comment-reconciler.ts,
 *   adMediaFor, which takes its interval from RAW_EVENT_RETENTION_MS) and
 *   Diagnostics' webhook failures.
 * - Completed queue jobs older than 7 days and failed ones older than a day
 *   are deleted, and the queue's event log is cut to about 1000 entries. A
 *   job's data holds comment and DM texts and names, and the event log holds
 *   job ids, several of them with Instagram ids. BullMQ ignores an add whose
 *   id it still holds, but no answer to a comment, a tap or a DM relies on
 *   that for longer than Meta redelivers (36 hours): each has a durable claim
 *   or row of its own (the comment's claim, PostbackDelivery, the DM log). A
 *   read fallback or a follow-up can be queued again after 7 days (before:
 *   after 1000 jobs), and still goes only inside the messaging window
 *   (docs/retention.md). Waiting, delayed and active jobs are never touched,
 *   and neither are the queue's default job options, so no add changes its
 *   meaning.
 *
 * Runs as the last step of the worker's poll (worker/dm-worker.ts), at most
 * once an hour per process: the poll wakes the database anyway, so Neon can
 * still sleep between polls, nothing new lives in Redis, and a revert stops
 * it. A run deletes at most 20 batches of 500 rows in at most 20 seconds and
 * 1000 jobs per set; what is left goes with the next run. An error writes one
 * WARNING event per process and day with the error's class and code only,
 * never a payload, a text or an id.
 */

import { prisma } from "@/lib/db/client";
import { errorClassAndCode } from "@/lib/conversation/unsent";
import { getDMQueue } from "@/lib/queue/client";

const DAY_MS = 24 * 60 * 60_000;

/** Stored Meta notifications (WebhookEvent) older than this are deleted. */
export const RAW_EVENT_RETENTION_MS = 30 * DAY_MS;
/** Completed queue jobs that finished longer ago than this are deleted. */
export const FINISHED_JOB_MS = 7 * DAY_MS;
/** Failed queue jobs that failed longer ago than this are deleted. */
export const FAILED_JOB_MS = DAY_MS;
/** The queue's event log is cut to about this many entries. */
export const EVENT_LOG_LENGTH = 1000;
/** At most one run per process in this time. */
export const RETENTION_INTERVAL_MS = 60 * 60_000;
/** At most this many completed, and this many failed, jobs per run. */
export const JOB_CLEAN_LIMIT = 1000;
/** The start of the event of a run that failed, as Diagnostics shows it. */
export const RETENTION_FAILED_MESSAGE = "Retention failed";

export interface WebhookEventDeletion {
  deleted: number;
  // False when the run stopped at its batch limit or its time budget: older
  // rows may be left for the next run.
  complete: boolean;
}

export interface FinishedJobTrim {
  completed: number;
  failed: number;
  // False when a set hit JOB_CLEAN_LIMIT: older jobs may be left.
  complete: boolean;
}

export interface RetentionFailure {
  step: "stored notifications" | "finished jobs";
  // "<error class> <code>", never the error's message.
  error: string;
}

export interface RetentionRun {
  // Null when the step failed.
  webhookEvents: WebhookEventDeletion | null;
  finishedJobs: FinishedJobTrim | null;
  failures: RetentionFailure[];
}

/**
 * S9-B1: deletes the stored Meta notifications older than 30 days, oldest
 * first, in batches through the createdAt index. The cutoff is computed once
 * per run, so a run that takes a while never reaches younger rows. Stops on a
 * short batch (nothing older is left: complete), at the batch limit or once
 * the time budget is used up.
 */
export async function deleteOldWebhookEvents({
  now,
  batchSize = 500,
  maxBatches = 20,
  budgetMs = 20_000,
  clock = Date.now,
}: {
  now: Date;
  batchSize?: number;
  maxBatches?: number;
  budgetMs?: number;
  clock?: () => number;
}): Promise<WebhookEventDeletion> {
  const cutoff = new Date(now.getTime() - RAW_EVENT_RETENTION_MS);
  const startedAt = clock();
  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const rows = await prisma.webhookEvent.findMany({
      where: { createdAt: { lt: cutoff } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: batchSize,
      select: { id: true },
    });
    if (rows.length > 0) {
      const result = await prisma.webhookEvent.deleteMany({
        // The cutoff again: only a row older than 30 days is ever deleted.
        where: { id: { in: rows.map((row) => row.id) }, createdAt: { lt: cutoff } },
      });
      deleted += result.count;
    }
    if (rows.length < batchSize) return { deleted, complete: true };
    if (clock() - startedAt >= budgetMs) break;
  }
  return { deleted, complete: false };
}

/**
 * S9-B2: deletes the completed jobs that finished more than 7 days ago and
 * the failed ones that failed more than a day ago (BullMQ scores both sets
 * by finishedOn and measures the grace from its own clock), then cuts the
 * queue's event log to about EVENT_LOG_LENGTH entries. Never a waiting,
 * delayed or active job.
 */
export async function trimFinishedJobs(): Promise<FinishedJobTrim> {
  const queue = getDMQueue();
  const completed = await queue.clean(FINISHED_JOB_MS, JOB_CLEAN_LIMIT, "completed");
  const failed = await queue.clean(FAILED_JOB_MS, JOB_CLEAN_LIMIT, "failed");
  await queue.trimEvents(EVENT_LOG_LENGTH);
  return {
    completed: completed.length,
    failed: failed.length,
    complete: completed.length < JOB_CLEAN_LIMIT && failed.length < JOB_CLEAN_LIMIT,
  };
}

// The UTC day of the last WARNING this process wrote.
let warnedOn: string | null = null;

async function reportFailures(failures: RetentionFailure[], now: Date): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  if (warnedOn === day) return;
  try {
    await prisma.operationalEvent.create({
      data: {
        workspaceId: null,
        source: "WORKER",
        level: "WARNING",
        message: `${RETENTION_FAILED_MESSAGE}: ${failures
          .map((failure) => `${failure.step} (${failure.error})`)
          .join(", ")}`,
        payload: {
          kind: "retention-failed",
          steps: failures.map((failure) => ({ step: failure.step, error: failure.error })),
        },
      },
    });
    warnedOn = day;
  } catch {
    // The database is away as well: the next run that fails tries again.
  }
}

/** Both steps, each on its own: a failing step never stops the other. */
export async function runRetention({ now = new Date() }: { now?: Date } = {}): Promise<RetentionRun> {
  const failures: RetentionFailure[] = [];
  let webhookEvents: WebhookEventDeletion | null = null;
  try {
    webhookEvents = await deleteOldWebhookEvents({ now });
  } catch (error) {
    failures.push({ step: "stored notifications", error: errorClassAndCode(error) });
  }
  let finishedJobs: FinishedJobTrim | null = null;
  try {
    finishedJobs = await trimFinishedJobs();
  } catch (error) {
    failures.push({ step: "finished jobs", error: errorClassAndCode(error) });
  }
  if (failures.length > 0) await reportFailures(failures, now);
  return { webhookEvents, finishedJobs, failures };
}

// When this process last started a run. Set before the run's first await:
// the worker's setInterval starts the next poll even while one still runs.
let lastRunStartedAt: number | null = null;

/**
 * runRetention at most once an hour per process; null when it is not due. A
 * restart runs it once more, which is harmless.
 */
export async function runRetentionIfDue({ now = new Date() }: { now?: Date } = {}): Promise<RetentionRun | null> {
  const at = now.getTime();
  if (lastRunStartedAt !== null && at - lastRunStartedAt < RETENTION_INTERVAL_MS) return null;
  lastRunStartedAt = at;
  return runRetention({ now });
}

/** The worker's log line for a run that deleted something, otherwise null. */
export function retentionSummary(run: RetentionRun): string | null {
  const notifications = run.webhookEvents?.deleted ?? 0;
  const jobs = (run.finishedJobs?.completed ?? 0) + (run.finishedJobs?.failed ?? 0);
  if (notifications === 0 && jobs === 0) return null;
  const complete = Boolean(run.webhookEvents?.complete && run.finishedJobs?.complete);
  return `Retention: ${notifications} stored notifications older than 30 days, ${jobs} finished jobs deleted (${
    complete ? "complete" : "more next run"
  })`;
}
