/**
 * The queue and worker checks of /api/health (app/api/health/route.ts),
 * shared with the service alarm (S9-D1, lib/ops/service-alarm.ts), so both
 * call a queue stuck by the same rule. The route's answer is the same as
 * before they moved here.
 */

import { getWorkerHealth } from "@/lib/ops/worker-health";
import { getDMQueue } from "@/lib/queue/client";

export interface HealthCheck {
  status: "ok" | "error";
  detail?: string;
}

// A fresh heartbeat does not mean the worker is still doing anything. The
// heartbeat runs on its own interval, so BullMQ's consumer can stop taking jobs
// — a dropped queue connection, a crashed consumer loop — while the process,
// and its heartbeat, stay perfectly alive. Health then keeps answering 200
// while the backlog grows and nobody is served. Seen in production: 385 jobs
// waiting for hours behind an uptime monitor that never once alerted.
//
// A backlog with nothing in flight is the signal, and it is unambiguous: a
// healthy worker with a concurrency of 5 never leaves jobs waiting with zero
// active. The threshold only exists to ride out the moment between a job being
// enqueued and the worker picking it up.
export const STUCK_QUEUE_MIN_WAITING = Number(
  process.env.HEALTH_STUCK_QUEUE_WAITING ?? 25
);

/** Whether jobs wait with none active: the worker is not consuming. */
export function queueStuck(counts: { [state: string]: number | undefined }): boolean {
  const waiting = counts.waiting ?? 0;
  const active = counts.active ?? 0;
  return waiting >= STUCK_QUEUE_MIN_WAITING && active === 0;
}

export async function checkQueue(): Promise<HealthCheck & { counts?: unknown }> {
  try {
    const counts = await getDMQueue().getJobCounts(
      "waiting",
      "active",
      "delayed",
      "failed"
    );
    const waiting = counts.waiting ?? 0;
    if (queueStuck(counts)) {
      return {
        status: "error",
        detail: `${waiting} jobs waiting with none active — the worker is not consuming`,
        counts,
      };
    }
    return { status: "ok", counts };
  } catch (error) {
    return {
      status: "error",
      detail: error instanceof Error ? error.message : "Queue check failed",
    };
  }
}

/** The worker's heartbeat; a Redis error reads as no worker, with its message. */
export function checkWorker() {
  return getWorkerHealth().catch((error) => ({
    healthy: false,
    heartbeat: null,
    ageMs: null,
    error: error instanceof Error ? error.message : "Worker check failed",
  }));
}
