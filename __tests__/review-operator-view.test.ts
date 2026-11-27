/**
 * B1/B2 (Meta submission plan, part B, amendment D): the operator sees the
 * app review in Diagnostics. The demo workspace has no Diagnostics of its
 * own, so an operator (OPERATOR_EMAILS) of another workspace gets, per demo
 * workspace, its accounts (connection, button taps, pause), 20 events, 10 DM
 * failures and 10 webhook failures, and the review sign-in's end date. Nobody
 * else does, and without OPERATOR_EMAILS nothing is even looked up; the demo
 * workspace itself still gets 403.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedis } from "./helpers/fake-redis";

const { mockPrisma, redis, workspaceContext } = vi.hoisted(() => ({
  mockPrisma: {
    webhookEvent: { findMany: vi.fn() },
    dmLog: { findMany: vi.fn() },
    operationalEvent: { findMany: vi.fn() },
    instagramAccount: { findMany: vi.fn() },
    serviceKey: { findMany: vi.fn() },
    user: { findUnique: vi.fn() },
    workspace: { findMany: vi.fn() },
  },
  redis: { current: null as unknown },
  workspaceContext: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({
  getCurrentUserId: vi.fn(),
  getCurrentWorkspaceId: vi.fn(),
}));
vi.mock("@/lib/workspace-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/workspace-access")>()),
  getCurrentWorkspaceContext: workspaceContext,
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => redis.current,
  getDMQueue: () => ({
    getJobCounts: async () => ({ waiting: 0, active: 0, delayed: 0, failed: 0 }),
  }),
}));
vi.mock("@/lib/ops/worker-health", () => ({
  getWorkerHealth: async () => ({ healthy: true, heartbeat: null, ageMs: 1000 }),
  getWorkerAlerts: async () => [],
}));

import { GET } from "../app/api/admin/diagnostics/route";

const NOW = new Date("2027-02-03T10:00:00.000Z").getTime();
const SALT = Buffer.alloc(16, 1).toString("base64url");
const HASH = `scrypt:32768:8:1:${SALT}:${Buffer.alloc(32, 2).toString("base64url")}`;
let fake: FakeRedis;

function signedIn(reviewDemo = false) {
  return {
    userId: "user_operator",
    workspaceId: reviewDemo ? "demo_ws" : "studio_ws",
    workspace: { id: reviewDemo ? "demo_ws" : "studio_ws", reviewDemo },
    role: "OWNER" as const,
  };
}

// What each query returns for the operator's own workspace and for the demo.
function byWorkspace(own: unknown[], demo: unknown[]) {
  return async ({ where }: { where: { workspaceId?: string; OR?: unknown } }) =>
    where.workspaceId === "demo_ws" ? demo : own;
}

async function diagnostics() {
  const response = await GET();
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  fake = new FakeRedis();
  redis.current = fake;
  workspaceContext.mockResolvedValue(signedIn());
  vi.stubEnv("OPERATOR_EMAILS", "operator@example.test");
  vi.stubEnv("REVIEW_LOGIN_EMAIL", "reviewer@example.test");
  vi.stubEnv("REVIEW_LOGIN_PASSWORD_HASH", HASH);
  vi.stubEnv("REVIEW_LOGIN_UNTIL", "2027-02-15");
  vi.stubEnv("NEXTAUTH_SECRET", "a-test-secret-of-some-length");
  vi.stubEnv("ALLOWED_EMAILS", "operator@example.test");
  mockPrisma.user.findUnique.mockResolvedValue({ email: "Operator@Example.test" });
  mockPrisma.workspace.findMany.mockResolvedValue([{ id: "demo_ws", name: "Demo workspace" }]);
  mockPrisma.serviceKey.findMany.mockResolvedValue([]);
  mockPrisma.instagramAccount.findMany.mockImplementation(
    byWorkspace(
      [{ instagramId: "ig_studio", username: "studio", connectionAlertCount: 0 }],
      [
        {
          id: "acc_demo",
          instagramId: "ig_demo",
          username: "demo.account",
          connectionLostAt: new Date("2027-02-03T08:00:00.000Z"),
          connectionLostReason: "token (Meta 190/463)",
          connectionAlertSentAt: new Date("2027-02-03T08:30:00.000Z"),
          connectionAlertCount: 1,
          messagingSilentSince: null,
        },
        {
          id: "acc_demo_2",
          instagramId: "ig_demo_2",
          username: "demo.second",
          connectionLostAt: null,
          connectionLostReason: null,
          connectionAlertSentAt: null,
          connectionAlertCount: 0,
          messagingSilentSince: new Date("2027-02-02T22:00:00.000Z"),
        },
      ]
    )
  );
  mockPrisma.operationalEvent.findMany.mockImplementation(
    byWorkspace(
      [],
      [
        {
          id: "event_demo",
          source: "WORKER",
          level: "WARNING",
          message: "Meta usage at 85%",
          createdAt: new Date(NOW - 60_000),
          resolvedAt: null,
          payload: { kind: "meta-usage", highestPercent: 85, account: "demo.account", igsid: "secret" },
        },
      ]
    )
  );
  mockPrisma.dmLog.findMany.mockImplementation(
    byWorkspace(
      [],
      [
        {
          id: "log_demo",
          status: "SKIPPED_RATE_LIMIT",
          commentText: "LINK",
          errorMessage: "Hourly Instagram DM rate limit reached",
          updatedAt: new Date(NOW - 120_000),
          automation: { name: "Demo campaign" },
        },
      ]
    )
  );
  mockPrisma.webhookEvent.findMany.mockImplementation(
    byWorkspace([], [{ id: "hook_demo", object: "instagram", errorMessage: "boom", createdAt: new Date(NOW) }])
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("an operator", () => {
  it("sees the demo workspace's accounts, events and failures", async () => {
    // The demo account is paused for a Meta limit, with two jobs waiting.
    await fake.set("meta:pause:ig_demo_2", String(NOW + 20 * 60_000), "PX", 20 * 60_000);
    const { status, body } = await diagnostics();
    expect(status).toBe(200);
    const [demo] = body.data.demoWorkspaces;
    expect(demo).toMatchObject({ id: "demo_ws", name: "Demo workspace" });
    expect(demo.accounts).toEqual([
      {
        username: "demo.account",
        connectionLost: {
          since: "2027-02-03T08:00:00.000Z",
          reason: "token",
          code: "Meta 190/463",
          alertSentAt: "2027-02-03T08:30:00.000Z",
        },
        messagingSilentSince: null,
        paused: null,
      },
      {
        username: "demo.second",
        connectionLost: null,
        messagingSilentSince: "2027-02-02T22:00:00.000Z",
        paused: { resumeAt: new Date(NOW + 20 * 60_000).toISOString(), waiting: 0 },
      },
    ]);
    expect(demo.operationalEvents).toEqual([
      expect.objectContaining({
        id: "event_demo",
        detail: { kind: "meta-usage", percent: 85, account: "demo.account" },
      }),
    ]);
    // The payload itself stays on the server.
    expect(JSON.stringify(demo)).not.toContain("secret");
    expect(demo.dmFailures).toEqual([expect.objectContaining({ id: "log_demo" })]);
    expect(demo.webhookFailures).toEqual([expect.objectContaining({ id: "hook_demo" })]);

    expect(mockPrisma.workspace.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { reviewDemo: true } })
    );
    expect(mockPrisma.operationalEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "demo_ws" }, take: 20 })
    );
    expect(mockPrisma.dmLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 10, where: expect.objectContaining({ workspaceId: "demo_ws" }) })
    );
    expect(mockPrisma.webhookEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 10, where: { workspaceId: "demo_ws", status: "FAILED" } })
    );
  });

  it("sees the review sign-in's end date and the days left", async () => {
    expect((await diagnostics()).body.data.reviewLogin).toEqual({ until: "2027-02-15", daysLeft: 12 });
  });

  it("sees no end date while the sign-in is off", async () => {
    vi.stubEnv("REVIEW_LOGIN_UNTIL", "2027-01-31");
    expect((await diagnostics()).body.data.reviewLogin).toBeNull();
  });
});

describe("anyone else", () => {
  it("sees neither, whatever the role", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ email: "member@example.test" });
    const { body } = await diagnostics();
    expect(body.data).not.toHaveProperty("demoWorkspaces");
    expect(body.data).not.toHaveProperty("reviewLogin");
    expect(mockPrisma.workspace.findMany).not.toHaveBeenCalled();
  });

  it("costs no query at all while OPERATOR_EMAILS is unset", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "");
    const { body } = await diagnostics();
    expect(body.data).not.toHaveProperty("demoWorkspaces");
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.workspace.findMany).not.toHaveBeenCalled();
  });

  it("in the demo workspace, even an operator, gets 403", async () => {
    workspaceContext.mockResolvedValue(signedIn(true));
    const { status, body } = await diagnostics();
    expect(status).toBe(403);
    expect(body).toEqual({ success: false, error: "Not available in the demo workspace." });
    expect(mockPrisma.workspace.findMany).not.toHaveBeenCalled();
  });
});
