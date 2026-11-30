/**
 * S9-D1 (Meta submission plan, part B, Sammel-Stufe): the e-mail when the DM
 * server stops answering. Which signals count and when, one incident with an
 * alert, a reminder every 12 hours and one all-clear, the hour of quiet after
 * an all-clear, a cron-only database failure that later webhook checks do not
 * clear, the gate of one check per 5 minutes, the lock, Redis down (one
 * e-mail per 12-hour key, the same on every instance, only from the cron with
 * SMTP), and the Neon rule: with Redis working and no mail due, the webhook
 * path never calls Prisma.
 *
 * Redis is the in-memory stand-in on a faked clock, the queue's counts and
 * Prisma are mocks, and the mail transport is a fake: nothing is sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedis } from "./helpers/fake-redis";

const { mockPrisma, getJobCounts, state } = vi.hoisted(() => ({
  mockPrisma: { $queryRaw: vi.fn(), operationalEvent: { create: vi.fn() } },
  getJobCounts: vi.fn(),
  state: { redis: null as unknown },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue/client")>()),
  getRedisConnection: () => state.redis,
  getDMQueue: () => ({ getJobCounts }),
}));

import {
  ALARM_CHECK_KEY,
  ALARM_DATABASE_KEY,
  ALARM_LOCK_KEY,
  ALARM_STATE_KEY,
  alarmSightingKey,
  createServiceAlarm,
  evaluateSignals,
  nextAlarmStep,
  parseAlarmState,
  type AlarmReadings,
  type ServiceAlarmOptions,
} from "../lib/ops/service-alarm";
import { buildServiceAlarmEmail } from "../lib/ops/service-alarm-email";
import { checkWorkerDatabase, recordWorkerHeartbeat } from "../lib/ops/worker-health";
import { hashedRecipient } from "../lib/ops/incident-mail";
import type { MailMessage, MailResult, MailTransport } from "../lib/ops/mail";
import { PRODUCT_NAME } from "../lib/brand";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.parse("2026-12-01T09:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const ENV = {
  OPERATOR_EMAILS: "operator@example.test",
  ALLOWED_EMAILS: "owner@example.test",
  DEFAULT_LOCALE: "de",
  NEXTAUTH_URL: "https://app.example.test",
};
const FORMAL = /\b(?:Sie|Ihnen|Ihr|Ihre[mnrs]?)\b/;

let fake: FakeRedis;
let sent: MailMessage[];
let answer: (message: MailMessage) => MailResult;
let alarm: ReturnType<typeof createServiceAlarm>;
const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});

function transport(name: "resend" | "smtp" = "resend"): MailTransport {
  return {
    name,
    async send(message) {
      sent.push(message);
      return answer(message);
    },
  };
}

function check(at: number, options: ServiceAlarmOptions = {}) {
  vi.setSystemTime(at);
  return alarm.check({ env: ENV, transport: transport(), sleep, ...options });
}

function cron(at: number, options: Omit<ServiceAlarmOptions, "source" | "database"> = {}) {
  vi.setSystemTime(at);
  return alarm.cron({ env: ENV, transport: transport(), sleep, ...options });
}

/** The worker's heartbeat at `at`, as the worker writes it (both keys). */
async function heartbeat(at: number) {
  vi.setSystemTime(at);
  await recordWorkerHeartbeat({ pid: 4242, hostname: "worker-host-7", startedAt: iso(T0 - HOUR) });
}

/** A heartbeat of a worker from before S9-D1: no health:worker:dm:last. */
async function oldHeartbeat(at: number) {
  vi.setSystemTime(at);
  await fake.set(
    "health:worker:dm",
    JSON.stringify({ status: "running", worker: "dm", pid: 4242, checkedAt: iso(at) }),
    "EX",
    120
  );
}

async function workerDatabase(at: number, ok: boolean, failures: number, intervalMs = 30 * MINUTE) {
  await fake.set(
    "health:worker:dm:db",
    JSON.stringify({ ok, at: iso(at), failures, intervalMs }),
    "EX",
    24 * 60 * 60
  );
}

function prismaCalls(): number {
  return mockPrisma.$queryRaw.mock.calls.length + mockPrisma.operationalEvent.create.mock.calls.length;
}

function events() {
  return mockPrisma.operationalEvent.create.mock.calls.map(([{ data }]) => data);
}

async function storedState() {
  return parseAlarmState(await fake.get(ALARM_STATE_KEY));
}

const KEY_HASH = hashedRecipient("operator@example.test");

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  fake = new FakeRedis();
  state.redis = fake;
  sent = [];
  answer = () => ({ ok: true });
  alarm = createServiceAlarm();
  getJobCounts.mockResolvedValue({ waiting: 0, active: 0 });
  mockPrisma.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
  mockPrisma.operationalEvent.create.mockResolvedValue({});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("while everything answers", () => {
  it("sends nothing, writes nothing but the gate, and never calls Prisma", async () => {
    await heartbeat(T0);
    expect(await check(T0 + MINUTE)).toEqual({ outcome: "healthy", signals: [] });
    expect(sent).toEqual([]);
    expect(prismaCalls()).toBe(0);
    expect(fake.commands.filter((command) => !command.startsWith("SET health:") && command !== "MULTI 2")).toEqual([
      `SET ${ALARM_CHECK_KEY} 1 PX 300000 NX`,
      expect.stringMatching(/^MGET health:worker:dm health:worker:dm:last /),
    ]);
  });

  it("checks at most once per 5 minutes across instances", async () => {
    await heartbeat(T0);
    const other = createServiceAlarm();
    expect((await check(T0)).outcome).toBe("healthy");
    vi.setSystemTime(T0 + 4 * MINUTE);
    expect((await other.check({ env: ENV, transport: transport(), sleep })).outcome).toBe("skipped");
    await heartbeat(T0 + 5 * MINUTE);
    vi.setSystemTime(T0 + 5 * MINUTE);
    expect((await other.check({ env: ENV, transport: transport(), sleep })).outcome).toBe("healthy");
    expect(fake.commands.filter((command) => command.startsWith("MGET"))).toHaveLength(2);
  });
});

describe("the worker", () => {
  it("counts as silent once its last heartbeat is older than 10 minutes", () => {
    const readings: AlarmReadings = {
      heartbeat: false,
      lastSeen: T0,
      workerDatabase: null,
      cronDatabase: null,
      seen: { worker: null, queue: null },
      state: parseAlarmState(null),
      counts: { waiting: 0, active: 0 },
    };
    expect(evaluateSignals(readings, T0 + 9 * MINUTE).down).toEqual([]);
    expect(evaluateSignals(readings, T0 + 10 * MINUTE).down).toEqual([]);
    expect(evaluateSignals(readings, T0 + 11 * MINUTE).down).toEqual([{ signal: "worker", since: T0 }]);
  });

  it("gets an alert, no second one, a reminder after 12 hours and one all-clear", async () => {
    await heartbeat(T0);
    expect((await check(T0 + 9 * MINUTE)).outcome).toBe("healthy");
    expect(sent).toEqual([]);

    expect(await check(T0 + 14 * MINUTE)).toEqual({ outcome: "alert", signals: ["worker"] });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: "operator@example.test",
      subject: `${PRODUCT_NAME}: Der DM-Server antwortet nicht`,
      idempotencyKey: `service-alarm:${iso(T0)}:1:${KEY_HASH}`,
    });
    expect(sent[0].text).toContain("Der DM-Server meldet sich nicht mehr, seit dem 01.12.2026 um 10:00 Uhr.");
    expect(events()).toEqual([
      expect.objectContaining({
        workspaceId: null,
        level: "INFO",
        message: `Service alarm: alert e-mail sent to 1 person (worker silent since ${iso(T0)})`,
      }),
    ]);

    // Later checks while it lasts: no mail, and no database call.
    const calls = prismaCalls();
    expect((await check(T0 + 20 * MINUTE)).outcome).toBe("down");
    expect((await check(T0 + 6 * HOUR)).outcome).toBe("down");
    expect(sent).toHaveLength(1);
    expect(prismaCalls()).toBe(calls);

    expect((await check(T0 + 14 * MINUTE + 12 * HOUR)).outcome).toBe("reminder");
    expect(sent).toHaveLength(2);
    expect(sent[1].subject).toBe(`Erinnerung: ${PRODUCT_NAME}: Der DM-Server antwortet nicht`);
    expect(sent[1].idempotencyKey).toBe(`service-alarm:${iso(T0)}:2:${KEY_HASH}`);
    expect((await check(T0 + 20 * MINUTE + 12 * HOUR)).outcome).toBe("down");

    await heartbeat(T0 + 13 * HOUR);
    expect((await check(T0 + 13 * HOUR + MINUTE)).outcome).toBe("all-clear");
    expect(sent).toHaveLength(3);
    expect(sent[2].subject).toBe(`${PRODUCT_NAME}: Der DM-Server antwortet wieder`);
    expect(sent[2].idempotencyKey).toBe(`service-alarm:${iso(T0)}:3:${KEY_HASH}`);
    expect(sent[2].text).toContain("Die Störung begann am 01.12.2026 um 10:00 Uhr");

    await heartbeat(T0 + 13 * HOUR + 6 * MINUTE);
    expect((await check(T0 + 13 * HOUR + 6 * MINUTE)).outcome).toBe("healthy");
    expect(sent).toHaveLength(3);
    expect(await storedState()).toEqual({
      since: null,
      signals: [],
      mails: 0,
      lastMailAt: null,
      clearedAt: iso(T0 + 13 * HOUR + MINUTE),
    });
  });

  it("without the key of its last heartbeat (an older worker): the heartbeat missing at two checks 10 minutes apart", async () => {
    await oldHeartbeat(T0);
    expect((await check(T0 + MINUTE)).outcome).toBe("healthy");
    // The heartbeat lives 2 minutes: missing from here on.
    expect((await check(T0 + 6 * MINUTE)).outcome).toBe("healthy");
    expect(await fake.get(alarmSightingKey("worker"))).toBe(iso(T0 + 6 * MINUTE));
    expect((await check(T0 + 11 * MINUTE)).outcome).toBe("healthy");
    expect((await check(T0 + 16 * MINUTE)).outcome).toBe("alert");
    expect(sent[0].idempotencyKey).toBe(`service-alarm:${iso(T0 + 6 * MINUTE)}:1:${KEY_HASH}`);

    await oldHeartbeat(T0 + 20 * MINUTE);
    expect((await check(T0 + 21 * MINUTE)).outcome).toBe("all-clear");
    expect(await fake.get(alarmSightingKey("worker"))).toBeNull();
  });
});

describe("the queue", () => {
  it("counts as stuck only at two checks at least 10 minutes apart", async () => {
    getJobCounts.mockResolvedValue({ waiting: 30, active: 0 });
    for (const minutes of [0, 5]) {
      await heartbeat(T0 + minutes * MINUTE);
      expect((await check(T0 + minutes * MINUTE)).outcome).toBe("healthy");
    }
    await heartbeat(T0 + 10 * MINUTE);
    expect(await check(T0 + 10 * MINUTE)).toEqual({ outcome: "alert", signals: ["queue"] });
    expect(sent[0].text).toContain("Seine Warteschlange steht still");
  });

  it("starts over when a check in between finds it moving", async () => {
    getJobCounts.mockResolvedValue({ waiting: 30, active: 0 });
    await heartbeat(T0);
    await check(T0);
    getJobCounts.mockResolvedValueOnce({ waiting: 30, active: 3 });
    await heartbeat(T0 + 5 * MINUTE);
    await check(T0 + 5 * MINUTE);
    expect(await fake.get(alarmSightingKey("queue"))).toBeNull();
    await heartbeat(T0 + 10 * MINUTE);
    expect((await check(T0 + 10 * MINUTE)).outcome).toBe("healthy");
    await heartbeat(T0 + 20 * MINUTE);
    expect((await check(T0 + 20 * MINUTE)).outcome).toBe("alert");
  });
});

describe("the database", () => {
  const readings = (overrides: Partial<AlarmReadings>): AlarmReadings => ({
    heartbeat: true,
    lastSeen: T0,
    workerDatabase: null,
    cronDatabase: null,
    seen: { worker: null, queue: null },
    state: parseAlarmState(null),
    counts: { waiting: 0, active: 0 },
    ...overrides,
  });
  const interval = 30 * MINUTE;

  it("counts after two failed polls of the worker, not after one", () => {
    const one = readings({ workerDatabase: { ok: false, at: T0, failures: 1, intervalMs: interval } });
    expect(evaluateSignals(one, T0 + MINUTE).down).toEqual([]);
    const two = readings({ workerDatabase: { ok: false, at: T0, failures: 2, intervalMs: interval } });
    expect(evaluateSignals(two, T0 + MINUTE).down).toEqual([{ signal: "database", since: T0 - interval }]);
  });

  it("does not count a worker key older than two of its intervals plus 5 minutes", () => {
    const two = readings({
      lastSeen: T0 + 65 * MINUTE,
      workerDatabase: { ok: false, at: T0, failures: 2, intervalMs: interval },
    });
    expect(evaluateSignals(two, T0 + 65 * MINUTE).down).toEqual([
      { signal: "database", since: T0 - interval },
    ]);
    expect(evaluateSignals(two, T0 + 65 * MINUTE + 1).down).toEqual([]);
  });

  it("from the worker's key: an alert after its second failed poll", async () => {
    await heartbeat(T0);
    await workerDatabase(T0, false, 1);
    expect((await check(T0 + MINUTE)).outcome).toBe("healthy");
    await heartbeat(T0 + 30 * MINUTE);
    await workerDatabase(T0 + 30 * MINUTE, false, 2);
    expect(await check(T0 + 31 * MINUTE)).toEqual({ outcome: "alert", signals: ["database"] });
    expect(sent[0].text).toContain("Die Datenbank antwortet nicht, seit dem 01.12.2026 um 10:00 Uhr.");
  });

  it("a failed cron check stays counted through later webhook checks until a newer result is fine", async () => {
    await heartbeat(T0 - 5 * MINUTE);
    await workerDatabase(T0 - 10 * MINUTE, true, 0);
    mockPrisma.$queryRaw.mockRejectedValue(new Error("connect ECONNREFUSED"));
    await heartbeat(T0);
    expect(await cron(T0)).toEqual({ outcome: "alert", signals: ["database"] });
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(10_000);
    expect(JSON.parse((await fake.get(ALARM_DATABASE_KEY)) ?? "null")).toEqual({ ok: false, at: iso(T0) });

    // A webhook check minutes later: the worker's last result is older.
    mockPrisma.$queryRaw.mockClear();
    await heartbeat(T0 + 6 * MINUTE);
    expect(await check(T0 + 6 * MINUTE)).toEqual({ outcome: "down", signals: ["database"] });
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);

    // The worker's next poll reaches the database: the next check clears it.
    mockPrisma.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    vi.setSystemTime(T0 + 20 * MINUTE);
    await checkWorkerDatabase({ intervalMs: 30 * MINUTE });
    await heartbeat(T0 + 20 * MINUTE);
    expect((await check(T0 + 21 * MINUTE)).outcome).toBe("all-clear");
  });

  it("is fine when the cron's second try reaches the database", async () => {
    await heartbeat(T0);
    mockPrisma.$queryRaw.mockRejectedValueOnce(new Error("timeout"));
    expect((await cron(T0)).outcome).toBe("healthy");
    expect(JSON.parse((await fake.get(ALARM_DATABASE_KEY)) ?? "null")).toEqual({ ok: true, at: iso(T0) });
  });
});

describe("one incident at a time", () => {
  it("lists two signals in one mail", async () => {
    await heartbeat(T0);
    getJobCounts.mockResolvedValue({ waiting: 40, active: 0 });
    expect((await check(T0 + 5 * MINUTE)).outcome).toBe("healthy");
    expect(await check(T0 + 15 * MINUTE)).toEqual({ outcome: "alert", signals: ["worker", "queue"] });
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("Der DM-Server meldet sich nicht mehr");
    expect(sent[0].text).toContain("Seine Warteschlange steht still");
    expect(events()[0].message).toBe(
      `Service alarm: alert e-mail sent to 1 person (worker silent since ${iso(T0)}, queue stuck since ${iso(T0 + 5 * MINUTE)})`
    );
  });

  it("waits an hour after an all-clear before a new alert", async () => {
    await heartbeat(T0);
    expect((await check(T0 + 11 * MINUTE)).outcome).toBe("alert");
    await heartbeat(T0 + 20 * MINUTE);
    expect((await check(T0 + 20 * MINUTE)).outcome).toBe("all-clear");

    // Silent again at once: within the hour after the all-clear, no mail.
    expect((await check(T0 + 50 * MINUTE)).outcome).toBe("waiting");
    expect((await check(T0 + 79 * MINUTE)).outcome).toBe("waiting");
    expect(sent).toHaveLength(2);
    // The minute after (the 5-minute gate opened by hand): the hour is over.
    await fake.del(ALARM_CHECK_KEY);
    expect((await check(T0 + 80 * MINUTE)).outcome).toBe("alert");
    expect(sent[2].idempotencyKey).toBe(`service-alarm:${iso(T0 + 20 * MINUTE)}:1:${KEY_HASH}`);
  });

  it("never sends a mail another instance is sending", async () => {
    await heartbeat(T0);
    vi.setSystemTime(T0 + 11 * MINUTE);
    await fake.set(ALARM_LOCK_KEY, "the-other-instance", "PX", 30_000, "NX");
    expect((await check(T0 + 11 * MINUTE)).outcome).toBe("locked");
    expect(sent).toEqual([]);
    expect(await fake.get(ALARM_LOCK_KEY)).toBe("the-other-instance");
  });

  it("reads the incident again under the lock, so a mail that just went out is not repeated", async () => {
    await heartbeat(T0);
    expect((await check(T0 + 11 * MINUTE)).outcome).toBe("alert");
    // The next check reads the incident as it was before that alert.
    const stale = parseAlarmState(null);
    expect(nextAlarmStep(stale, [{ signal: "worker", since: T0 }], T0 + 16 * MINUTE)).toMatchObject({
      kind: "mail",
      mail: "alert",
    });
    const mget = fake.mget.bind(fake);
    vi.spyOn(fake, "mget").mockImplementationOnce(async (...keys) => {
      const values = await mget(...keys);
      return [...values.slice(0, -1), null];
    });
    expect((await check(T0 + 16 * MINUTE)).outcome).toBe("down");
    expect(sent).toHaveLength(1);
    expect(await fake.get(ALARM_LOCK_KEY)).toBeNull();
  });

  it("gives a mail without an answer back for the next check, with the same key", async () => {
    await heartbeat(T0);
    answer = () => ({ ok: false, transient: true, error: "Resend 503: unavailable" });
    expect((await check(T0 + 11 * MINUTE)).outcome).toBe("mail-failed");
    expect(events()).toEqual([]);
    expect(await storedState()).toMatchObject({ since: iso(T0), mails: 0 });

    answer = () => ({ ok: true });
    expect((await check(T0 + 16 * MINUTE)).outcome).toBe("alert");
    expect(sent.map((message) => message.idempotencyKey)).toEqual([
      `service-alarm:${iso(T0)}:1:${KEY_HASH}`,
      `service-alarm:${iso(T0)}:1:${KEY_HASH}`,
    ]);
  });

  it("keeps a refused mail as sent, with one WARNING", async () => {
    await heartbeat(T0);
    answer = () => ({ ok: false, transient: false, error: "Resend 422: invalid <address>" });
    expect((await check(T0 + 11 * MINUTE)).outcome).toBe("mail-failed");
    expect(events()).toEqual([expect.objectContaining({ level: "WARNING" })]);
    expect((await check(T0 + 16 * MINUTE)).outcome).toBe("down");
    expect(sent).toHaveLength(1);
  });

  it("ends quietly an incident whose alert never went out", async () => {
    await heartbeat(T0);
    answer = () => ({ ok: false, transient: true, error: "Resend 503: unavailable" });
    expect((await check(T0 + 11 * MINUTE)).outcome).toBe("mail-failed");
    await heartbeat(T0 + 15 * MINUTE);
    expect((await check(T0 + 16 * MINUTE)).outcome).toBe("closed");
    expect(sent).toHaveLength(1);
    expect(await storedState()).toMatchObject({ since: null, mails: 0 });
  });
});

describe("with Redis down", () => {
  const closed = () => Promise.reject(new Error("Connection is closed."));
  const down = {
    set: closed,
    get: closed,
    mget: closed,
    del: closed,
  };

  beforeEach(() => {
    state.redis = down;
    getJobCounts.mockImplementation(closed);
  });

  it("sends one e-mail per 12-hour key, the same on every instance, without Prisma", async () => {
    const other = createServiceAlarm();
    expect((await check(T0)).outcome).toBe("redis-down-mailed");
    expect(sleep).toHaveBeenCalledWith(3_000);
    vi.setSystemTime(T0 + MINUTE);
    expect((await other.check({ env: ENV, transport: transport(), sleep })).outcome).toBe("redis-down-mailed");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0].idempotencyKey).toBe(`service-alarm:redis:2026-12-01-00:${KEY_HASH}`);
    expect(sent[0].subject).toBe(`${PRODUCT_NAME}: Die Warteschlange des DM-Servers antwortet nicht`);
    expect(sent[0].text).toContain("In diesem Fall kommt keine Entwarnung.");
    expect(sent[0].text).not.toMatch(/\d{1,2}:\d{2}/);

    // This instance waits 15 minutes before it asks Redis again.
    expect((await check(T0 + 5 * MINUTE)).outcome).toBe("redis-down-waiting");
    expect((await check(T0 + 16 * MINUTE)).outcome).toBe("redis-down-mailed");
    expect(new Set(sent.map((message) => message.idempotencyKey)).size).toBe(1);

    // The next 12-hour period has a key of its own.
    expect((await check(T0 + 4 * HOUR)).outcome).toBe("redis-down-mailed");
    expect(sent.at(-1)?.idempotencyKey).toBe(`service-alarm:redis:2026-12-01-12:${KEY_HASH}`);
    expect(prismaCalls()).toBe(0);
  });

  it("with SMTP sends it only from the daily cron", async () => {
    expect((await check(T0, { transport: transport("smtp") })).outcome).toBe("redis-down-smtp");
    expect(sent).toEqual([]);
    expect((await cron(T0 + HOUR, { transport: transport("smtp") })).outcome).toBe("redis-down-mailed");
    expect(sent).toHaveLength(1);
  });

  it("goes on as usual once Redis answers again, without an all-clear for it", async () => {
    expect((await check(T0)).outcome).toBe("redis-down-mailed");
    state.redis = fake;
    getJobCounts.mockResolvedValue({ waiting: 0, active: 0 });
    await heartbeat(T0 + 20 * MINUTE);
    expect((await check(T0 + 20 * MINUTE)).outcome).toBe("healthy");
    expect(sent).toHaveLength(1);
  });
});

describe("without recipients or e-mail settings", () => {
  it("reads and claims nothing", async () => {
    expect((await check(T0, { env: { ...ENV, OPERATOR_EMAILS: "", ALLOWED_EMAILS: "" } })).outcome).toBe(
      "no-recipients"
    );
    expect((await check(T0, { transport: null })).outcome).toBe("no-mail");
    expect((await cron(T0, { transport: null })).outcome).toBe("no-mail");
    expect(fake.commands).toEqual([]);
    expect(prismaCalls()).toBe(0);
  });

  it("goes to the login addresses when no operator is set", async () => {
    await heartbeat(T0);
    await check(T0 + 11 * MINUTE, { env: { ...ENV, OPERATOR_EMAILS: "" } });
    expect(sent.map((message) => message.to)).toEqual(["owner@example.test"]);
  });
});

describe("what leaves the app", () => {
  it("names no host, IP address, e-mail address or error text, in the mails and the events", async () => {
    await heartbeat(T0);
    getJobCounts.mockResolvedValue({ waiting: 40, active: 0 });
    await workerDatabase(T0, false, 2);
    await check(T0 + 5 * MINUTE);
    await check(T0 + 15 * MINUTE);
    await heartbeat(T0 + 20 * MINUTE);
    getJobCounts.mockResolvedValue({ waiting: 0, active: 1 });
    await workerDatabase(T0 + 20 * MINUTE, true, 0);
    await check(T0 + 21 * MINUTE);
    expect(sent.map((message) => message.subject)).toEqual([
      `${PRODUCT_NAME}: Der DM-Server antwortet nicht`,
      `${PRODUCT_NAME}: Der DM-Server antwortet wieder`,
    ]);
    const written = JSON.stringify([
      sent.map(({ subject, text, html }) => ({ subject, text, html })),
      events(),
    ]);
    expect(written).not.toContain("worker-host-7");
    expect(written).not.toContain("4242");
    expect(written).not.toMatch(/@/);
    expect(written).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
    expect(written).not.toMatch(/ECONN|Error|Connection is closed/);
  });
});

describe("the e-mails", () => {
  const SINCE = new Date(T0);
  const signals = [
    { signal: "database" as const, since: new Date(T0 + 30 * MINUTE) },
    { signal: "worker" as const, since: SINCE },
  ];
  const URL = "https://app.example.test/diagnostics";

  it("say in German with du what is wrong, since when, what it means and what to do", () => {
    const email = buildServiceAlarmEmail({ locale: "de", mail: "alert", since: SINCE, signals, diagnosticsUrl: URL });
    expect(email.subject).toBe(`${PRODUCT_NAME}: Der DM-Server antwortet nicht`);
    expect(email.text).toContain("seit dem 01.12.2026 um 10:00 Uhr nicht richtig");
    // In a fixed order: the worker, the queue, the database.
    expect(email.text.indexOf("meldet sich nicht mehr")).toBeLessThan(email.text.indexOf("Datenbank antwortet"));
    expect(email.text).toContain("Kommentare innerhalb ihrer 7 Tage und Button-Tipps innerhalb von 24 Stunden");
    expect(email.text).toContain("Kommentare der letzten 72 Stunden");
    expect(email.text).toContain("Sag Claude Bescheid");
    expect(email.text).toContain("„Alarm, wenn der DM-Server nicht antwortet“");
    expect(email.text).toContain(URL);
    expect(email.html).toContain(`href="${URL}"`);
    expect(email.text).not.toMatch(FORMAL);
  });

  it("are English otherwise, in UTC", () => {
    const alert = buildServiceAlarmEmail({ locale: "en", mail: "alert", since: SINCE, signals, diagnosticsUrl: null });
    expect(alert.subject).toBe(`${PRODUCT_NAME}: the DM server is not answering`);
    expect(alert.text).toContain("since 1 December 2026, 09:00 UTC");
    expect(alert.text).not.toContain("https://");
    const allClear = buildServiceAlarmEmail({
      locale: "en",
      mail: "all-clear",
      since: SINCE,
      endedAt: new Date(T0 + 2 * HOUR),
      diagnosticsUrl: URL,
    });
    expect(allClear.subject).toBe(`${PRODUCT_NAME}: the DM server is answering again`);
    expect(allClear.text).toContain("began on 1 December 2026, 09:00 UTC and was over on 1 December 2026, 11:00 UTC");
  });

  it("build the e-mail about Redis without any time, so every instance sends the same", () => {
    for (const locale of ["de", "en"] as const) {
      const email = buildServiceAlarmEmail({ locale, mail: "redis-down", diagnosticsUrl: URL });
      expect(`${email.subject}${email.text}`).not.toMatch(/\d{1,2}:\d{2}|\d{4}/);
      expect(buildServiceAlarmEmail({ locale, mail: "redis-down", diagnosticsUrl: URL })).toEqual(email);
    }
  });
});

describe("the state", () => {
  it("reads a broken or foreign value as no incident", () => {
    expect(parseAlarmState("not json")).toEqual({
      since: null,
      signals: [],
      mails: 0,
      lastMailAt: null,
      clearedAt: null,
    });
    expect(parseAlarmState(JSON.stringify({ since: "x", signals: ["worker", "disk"], mails: -1 }))).toMatchObject({
      since: null,
      signals: ["worker"],
      mails: 0,
    });
  });

  it("keeps the incident and the sightings for their days", async () => {
    await heartbeat(T0);
    getJobCounts.mockResolvedValue({ waiting: 40, active: 0 });
    await check(T0 + 5 * MINUTE);
    expect(fake.pttl(alarmSightingKey("queue"))).toBe(24 * HOUR);
    await check(T0 + 15 * MINUTE);
    expect(fake.pttl(ALARM_STATE_KEY)).toBe(30 * 24 * HOUR);
  });
});
