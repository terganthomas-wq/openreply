/**
 * E3 (Meta submission plan, part B, Sammel-Stufe S9-B1/B2): the retention of
 * stored Meta notifications and finished queue jobs, with Prisma and the
 * queue mocked. Batches, limits and the time budget of the notification
 * delete, the cutoff computed once per run, the queue calls, a failing step
 * that leaves the other, one WARNING per process and day without payload
 * content, the once-an-hour gate, and the worker's log line.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, queue } = vi.hoisted(() => ({
  mockPrisma: {
    webhookEvent: { findMany: vi.fn(), deleteMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  queue: { clean: vi.fn(), trimEvents: vi.fn() },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue/client")>()),
  getDMQueue: () => queue,
}));

import { UNSENT_LOOKBACK_MS } from "../lib/conversation/unsent";

type Retention = typeof import("../lib/ops/retention");
let retention: Retention;

const NOW = new Date("2026-12-20T09:00:00.000Z");
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const CUTOFF = new Date(NOW.getTime() - 30 * DAY);

const ids = (...list: string[]) => list.map((id) => ({ id }));
// findMany answers these batches in turn, then nothing.
function batches(...pages: { id: string }[][]) {
  for (const page of pages) mockPrisma.webhookEvent.findMany.mockResolvedValueOnce(page);
  mockPrisma.webhookEvent.findMany.mockResolvedValue([]);
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockPrisma.webhookEvent.findMany.mockReset().mockResolvedValue([]);
  mockPrisma.webhookEvent.deleteMany
    .mockReset()
    .mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => ({ count: where.id.in.length }));
  mockPrisma.operationalEvent.create.mockReset().mockResolvedValue({});
  queue.clean.mockReset().mockResolvedValue([]);
  queue.trimEvents.mockReset().mockResolvedValue(0);
  // The once-a-day warning and the once-an-hour gate live per process.
  vi.resetModules();
  retention = await import("../lib/ops/retention");
});

describe("the periods", () => {
  it("are 30 days, 7 days, 24 hours and about 1000 log entries", () => {
    expect(retention.RAW_EVENT_RETENTION_MS).toBe(30 * DAY);
    expect(retention.FINISHED_JOB_MS).toBe(7 * DAY);
    expect(retention.FAILED_JOB_MS).toBe(DAY);
    expect(retention.EVENT_LOG_LENGTH).toBe(1000);
    expect(retention.RETENTION_INTERVAL_MS).toBe(HOUR);
  });

  it("never deletes a notification the clean-up of an unsent DM would still search", () => {
    // B6 searches UNSENT_LOOKBACK_MS back; a row the retention keeps longer
    // than that would keep an unsent message's text.
    expect(retention.RAW_EVENT_RETENTION_MS).toBeLessThanOrEqual(UNSENT_LOOKBACK_MS);
  });
});

describe("deleteOldWebhookEvents", () => {
  it("deletes the rows older than 30 days in batches, oldest first, until a short batch", async () => {
    batches(ids("a", "b"), ids("c", "d"), ids("e"));

    await expect(
      retention.deleteOldWebhookEvents({ now: NOW, batchSize: 2 })
    ).resolves.toEqual({ deleted: 5, complete: true });

    expect(mockPrisma.webhookEvent.findMany).toHaveBeenCalledTimes(3);
    for (const [args] of mockPrisma.webhookEvent.findMany.mock.calls) {
      expect(args).toEqual({
        where: { createdAt: { lt: CUTOFF } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: 2,
        select: { id: true },
      });
    }
    expect(mockPrisma.webhookEvent.deleteMany.mock.calls.map(([args]) => args)).toEqual([
      { where: { id: { in: ["a", "b"] }, createdAt: { lt: CUTOFF } } },
      { where: { id: { in: ["c", "d"] }, createdAt: { lt: CUTOFF } } },
      { where: { id: { in: ["e"] }, createdAt: { lt: CUTOFF } } },
    ]);
  });

  it("computes the cutoff once per run, however long the run takes", async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      mockPrisma.webhookEvent.findMany.mockImplementation(async () => {
        vi.advanceTimersByTime(4_000);
        return mockPrisma.webhookEvent.findMany.mock.calls.length < 3 ? ids("x", "y") : [];
      });

      await retention.deleteOldWebhookEvents({ now: NOW, batchSize: 2 });

      const cutoffs = mockPrisma.webhookEvent.findMany.mock.calls.map(
        ([args]) => (args.where.createdAt.lt as Date).getTime()
      );
      expect(cutoffs).toEqual([CUTOFF.getTime(), CUTOFF.getTime(), CUTOFF.getTime()]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deletes nothing and is complete when no row is that old", async () => {
    await expect(retention.deleteOldWebhookEvents({ now: NOW })).resolves.toEqual({
      deleted: 0,
      complete: true,
    });
    expect(mockPrisma.webhookEvent.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.webhookEvent.findMany.mock.calls[0][0].take).toBe(500);
    expect(mockPrisma.webhookEvent.deleteMany).not.toHaveBeenCalled();
  });

  it("stops at 20 batches of 500 by default, and the next run goes on", async () => {
    let n = 0;
    mockPrisma.webhookEvent.findMany.mockImplementation(async ({ take }: { take: number }) =>
      Array.from({ length: take }, () => ({ id: `row_${n++}` }))
    );

    await expect(retention.deleteOldWebhookEvents({ now: NOW })).resolves.toEqual({
      deleted: 10_000,
      complete: false,
    });
    expect(mockPrisma.webhookEvent.findMany).toHaveBeenCalledTimes(20);
  });

  it("stops once its time budget is used up", async () => {
    let at = 0;
    mockPrisma.webhookEvent.findMany.mockImplementation(async () => {
      at += 8_000;
      return ids(`r${at}a`, `r${at}b`);
    });

    await expect(
      retention.deleteOldWebhookEvents({ now: NOW, batchSize: 2, clock: () => at })
    ).resolves.toEqual({ deleted: 6, complete: false });
    // 8, 16 and 24 seconds: the third batch ends past the 20 seconds.
    expect(mockPrisma.webhookEvent.findMany).toHaveBeenCalledTimes(3);
  });

  it("counts what the database deleted, not what it found", async () => {
    batches(ids("a", "b"));
    mockPrisma.webhookEvent.deleteMany.mockResolvedValueOnce({ count: 1 });

    await expect(
      retention.deleteOldWebhookEvents({ now: NOW, batchSize: 5 })
    ).resolves.toEqual({ deleted: 1, complete: true });
  });
});

describe("trimFinishedJobs", () => {
  it("cleans completed jobs after 7 days and failed ones after 24 hours, then trims the event log", async () => {
    queue.clean.mockImplementation(async (_grace: number, _limit: number, type: string) =>
      type === "completed" ? ["comment_1", "postback_2"] : ["message_3"]
    );

    await expect(retention.trimFinishedJobs()).resolves.toEqual({
      completed: 2,
      failed: 1,
      complete: true,
    });
    expect(queue.clean.mock.calls).toEqual([
      [7 * DAY, 1000, "completed"],
      [DAY, 1000, "failed"],
    ]);
    expect(queue.trimEvents).toHaveBeenCalledWith(1000);
  });

  it("touches no waiting, delayed, active or prioritized job", async () => {
    await retention.trimFinishedJobs();
    const types = queue.clean.mock.calls.map(([, , type]) => type);
    expect(types).toEqual(["completed", "failed"]);
  });

  it("leaves the rest for the next run when a set reaches its limit", async () => {
    queue.clean.mockImplementation(async (_grace: number, limit: number, type: string) =>
      type === "completed" ? Array.from({ length: limit }, (_, i) => `job_${i}`) : []
    );

    await expect(retention.trimFinishedJobs()).resolves.toEqual({
      completed: 1000,
      failed: 0,
      complete: false,
    });
  });
});

describe("runRetention", () => {
  // A database error whose message quotes a stored DM and an IGSID.
  const leakyDatabaseError = () =>
    Object.assign(new Error('Invalid value "LINK bitte, das ist privat" for 1784140000000001'), {
      name: "PrismaClientKnownRequestError",
      code: "P1001",
    });

  it("runs both steps and writes no event when they work", async () => {
    batches(ids("a"));
    queue.clean.mockResolvedValueOnce(["comment_1"]);

    await expect(retention.runRetention({ now: NOW })).resolves.toEqual({
      webhookEvents: { deleted: 1, complete: true },
      finishedJobs: { completed: 1, failed: 0, complete: true },
      failures: [],
    });
    expect(mockPrisma.operationalEvent.create).not.toHaveBeenCalled();
  });

  it("still trims the queue when the database fails", async () => {
    mockPrisma.webhookEvent.findMany.mockRejectedValue(leakyDatabaseError());

    const run = await retention.runRetention({ now: NOW });

    expect(run.webhookEvents).toBeNull();
    expect(run.finishedJobs).toEqual({ completed: 0, failed: 0, complete: true });
    expect(run.failures).toEqual([
      { step: "stored notifications", error: "PrismaClientKnownRequestError P1001" },
    ]);
    expect(queue.clean).toHaveBeenCalledTimes(2);
    expect(queue.trimEvents).toHaveBeenCalledTimes(1);
  });

  it("still deletes the notifications when Redis fails", async () => {
    batches(ids("a", "b"));
    queue.clean.mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));

    const run = await retention.runRetention({ now: NOW });

    expect(run.webhookEvents).toEqual({ deleted: 2, complete: true });
    expect(run.finishedJobs).toBeNull();
    expect(run.failures).toEqual([{ step: "finished jobs", error: "Error ECONNREFUSED" }]);
  });

  it("writes one WARNING with the error's class and code only, never what it quotes", async () => {
    mockPrisma.webhookEvent.findMany.mockRejectedValue(leakyDatabaseError());

    await retention.runRetention({ now: NOW });

    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(1);
    const [{ data }] = mockPrisma.operationalEvent.create.mock.calls[0];
    expect(data).toEqual({
      workspaceId: null,
      source: "WORKER",
      level: "WARNING",
      message: "Retention failed: stored notifications (PrismaClientKnownRequestError P1001)",
      payload: {
        kind: "retention-failed",
        steps: [{ step: "stored notifications", error: "PrismaClientKnownRequestError P1001" }],
      },
    });
    const written = JSON.stringify(data);
    expect(written).not.toContain("LINK");
    expect(written).not.toContain("privat");
    expect(written).not.toContain("1784140000000001");
  });

  it("names both steps in that one event when both fail", async () => {
    mockPrisma.webhookEvent.findMany.mockRejectedValue(leakyDatabaseError());
    queue.clean.mockRejectedValue(new TypeError("boom"));

    await retention.runRetention({ now: NOW });

    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.operationalEvent.create.mock.calls[0][0].data.message).toBe(
      "Retention failed: stored notifications (PrismaClientKnownRequestError P1001), finished jobs (TypeError)"
    );
  });

  it("warns once a day per process, and again the next day", async () => {
    mockPrisma.webhookEvent.findMany.mockRejectedValue(leakyDatabaseError());

    await retention.runRetention({ now: NOW });
    await retention.runRetention({ now: new Date(NOW.getTime() + HOUR) });
    await retention.runRetention({ now: new Date(NOW.getTime() + 14 * HOUR) });
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(1);

    await retention.runRetention({ now: new Date(NOW.getTime() + 16 * HOUR) });
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(2);
  });

  it("tries the event again with the next failure when it could not be written", async () => {
    mockPrisma.webhookEvent.findMany.mockRejectedValue(leakyDatabaseError());
    mockPrisma.operationalEvent.create.mockRejectedValueOnce(leakyDatabaseError());

    await retention.runRetention({ now: NOW });
    await retention.runRetention({ now: new Date(NOW.getTime() + HOUR) });

    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(2);
  });
});

describe("runRetentionIfDue", () => {
  it("runs at most once an hour", async () => {
    await expect(retention.runRetentionIfDue({ now: NOW })).resolves.not.toBeNull();
    await expect(
      retention.runRetentionIfDue({ now: new Date(NOW.getTime() + 30 * 60_000) })
    ).resolves.toBeNull();
    await expect(
      retention.runRetentionIfDue({ now: new Date(NOW.getTime() + HOUR - 1) })
    ).resolves.toBeNull();
    await expect(
      retention.runRetentionIfDue({ now: new Date(NOW.getTime() + HOUR) })
    ).resolves.not.toBeNull();
    expect(queue.trimEvents).toHaveBeenCalledTimes(2);
  });

  it("runs once for two polls that overlap", async () => {
    let release: (rows: { id: string }[]) => void = () => {};
    mockPrisma.webhookEvent.findMany.mockImplementationOnce(
      () => new Promise((resolve) => (release = resolve))
    );

    const first = retention.runRetentionIfDue({ now: NOW });
    // The next poll starts while the first one still waits for the database.
    const second = await retention.runRetentionIfDue({ now: new Date(NOW.getTime() + 30 * 60_000) });
    release([]);

    expect(second).toBeNull();
    await expect(first).resolves.not.toBeNull();
    expect(mockPrisma.webhookEvent.findMany).toHaveBeenCalledTimes(1);
    expect(queue.trimEvents).toHaveBeenCalledTimes(1);
  });
});

describe("retentionSummary", () => {
  const run = (
    webhookEvents: { deleted: number; complete: boolean } | null,
    finishedJobs: { completed: number; failed: number; complete: boolean } | null
  ) => ({ webhookEvents, finishedJobs, failures: [] });

  it("says nothing when nothing was deleted", () => {
    expect(
      retention.retentionSummary(run({ deleted: 0, complete: true }, { completed: 0, failed: 0, complete: true }))
    ).toBeNull();
    expect(retention.retentionSummary(run(null, null))).toBeNull();
  });

  it("gives counts only, and whether the run got through", () => {
    expect(
      retention.retentionSummary(run({ deleted: 12, complete: true }, { completed: 300, failed: 3, complete: true }))
    ).toBe("Retention: 12 stored notifications older than 30 days, 303 finished jobs deleted (complete)");
    expect(
      retention.retentionSummary(run({ deleted: 10_000, complete: false }, { completed: 0, failed: 0, complete: true }))
    ).toBe("Retention: 10000 stored notifications older than 30 days, 0 finished jobs deleted (more next run)");
    expect(retention.retentionSummary(run(null, { completed: 1000, failed: 0, complete: false }))).toBe(
      "Retention: 0 stored notifications older than 30 days, 1000 finished jobs deleted (more next run)"
    );
  });
});
