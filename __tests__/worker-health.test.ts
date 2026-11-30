/**
 * S9-D1: what the worker writes for the service alarm in the web app. Every
 * heartbeat writes its key (2 minutes) and the time of the last heartbeat (30
 * days) in one MULTI; the database check at the start of each poll writes its
 * result (a day): whether SELECT 1 worked, when, how many failed in a row and
 * the poll interval.
 *
 * Redis is the in-memory stand-in, Prisma a mock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedis } from "./helpers/fake-redis";

const { mockPrisma, state } = vi.hoisted(() => ({
  mockPrisma: { $queryRaw: vi.fn() },
  state: { redis: null as unknown },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => state.redis }));

type WorkerHealth = typeof import("../lib/ops/worker-health");
let health: WorkerHealth;
let fake: FakeRedis;

const NOW = Date.parse("2026-12-01T09:00:00.000Z");
const DAY_MS = 24 * 60 * 60_000;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  fake = new FakeRedis();
  state.redis = fake;
  mockPrisma.$queryRaw.mockReset().mockResolvedValue([{ "?column?": 1 }]);
  // The failed checks in a row live per process.
  vi.resetModules();
  health = await import("../lib/ops/worker-health");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the heartbeat", () => {
  it("writes the heartbeat and the time of the last one in one round trip, with their lifetimes", async () => {
    await health.recordWorkerHeartbeat({ pid: 7, hostname: "worker", startedAt: "2026-12-01T08:00:00.000Z" });

    expect(fake.commands[0]).toBe("MULTI 2");
    const heartbeat = JSON.parse((await fake.get(health.WORKER_HEALTH_KEY)) ?? "null");
    expect(heartbeat).toMatchObject({ status: "running", worker: "dm", pid: 7, checkedAt: "2026-12-01T09:00:00.000Z" });
    expect(fake.pttl(health.WORKER_HEALTH_KEY)).toBe(120_000);
    expect(await fake.get(health.WORKER_LAST_SEEN_KEY)).toBe("2026-12-01T09:00:00.000Z");
    expect(fake.pttl(health.WORKER_LAST_SEEN_KEY)).toBe(30 * DAY_MS);
    expect(health.WORKER_LAST_SEEN_KEY).toBe("health:worker:dm:last");
  });

  it("throws when Redis refuses a write of the MULTI, as a single SET did", async () => {
    const oom = new Error("OOM command not allowed when used memory > 'maxmemory'.");
    state.redis = {
      multi: () => {
        const chain = { set: () => chain, exec: async () => [[null, "OK"], [oom, null]] };
        return chain;
      },
    };
    await expect(health.recordWorkerHeartbeat({ pid: 7 })).rejects.toBe(oom);
  });
});

describe("the database check of each poll", () => {
  const key = () => JSON.parse(fake.strings.get("health:worker:dm:db")?.value ?? "null");

  it("records a working database with its time and the poll interval, for a day", async () => {
    await expect(health.checkWorkerDatabase({ intervalMs: 1_800_000 })).resolves.toEqual({
      ok: true,
      at: "2026-12-01T09:00:00.000Z",
      failures: 0,
      intervalMs: 1_800_000,
    });
    expect(key()).toEqual({ ok: true, at: "2026-12-01T09:00:00.000Z", failures: 0, intervalMs: 1_800_000 });
    expect(fake.pttl(health.WORKER_DATABASE_KEY)).toBe(DAY_MS);
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("counts failures in a row, and starts again at 0 after one that works", async () => {
    mockPrisma.$queryRaw.mockRejectedValueOnce(new Error("Can't reach database server"));
    mockPrisma.$queryRaw.mockRejectedValueOnce(new Error("Can't reach database server"));
    expect((await health.checkWorkerDatabase({ intervalMs: 1_800_000 })).failures).toBe(1);
    vi.setSystemTime(NOW + 1_800_000);
    expect(await health.checkWorkerDatabase({ intervalMs: 1_800_000 })).toMatchObject({ ok: false, failures: 2 });
    expect(key()).toMatchObject({ ok: false, failures: 2, at: "2026-12-01T09:30:00.000Z" });
    expect(await health.checkWorkerDatabase({ intervalMs: 1_800_000 })).toMatchObject({ ok: true, failures: 0 });
  });

  it("counts a database that does not answer in 20 seconds as failed", async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    mockPrisma.$queryRaw.mockReturnValueOnce(new Promise(() => {}));
    const pending = health.checkWorkerDatabase({ intervalMs: 1_800_000 });
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(pending).resolves.toMatchObject({ ok: false, failures: 1 });
  });

  it("throws when Redis cannot take the result", async () => {
    state.redis = { set: async () => Promise.reject(new Error("Connection is closed.")) };
    await expect(health.checkWorkerDatabase({ intervalMs: 1_800_000 })).rejects.toThrow("Connection is closed.");
  });
});
