/**
 * B1 (Meta submission plan, part B): the reviewer's password sign-in, with
 * the limits of plan S4 amendment A. Redis is the in-memory stand-in, the
 * database and the demo workspace are mocked; scrypt runs for real.
 *
 * - 5 attempts per client address in 15 minutes, counted before the check;
 *   IPv6 by its /64 network; no shared bucket for requests without
 *   x-real-ip, only a WARNING once an hour.
 * - At most 2 checks at once per instance.
 * - One WARNING at the 50th failure in an hour; nothing is locked.
 * - Redis down or slow: no session (fails closed).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedis } from "./helpers/fake-redis";

const { mockPrisma, redis, ensureDemo, verifySpy } = vi.hoisted(() => ({
  mockPrisma: {
    session: { create: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  redis: { current: null as unknown },
  ensureDemo: vi.fn(),
  verifySpy: { calls: 0 },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => redis.current }));
vi.mock("@/lib/review-login/demo-workspace", () => ({
  ensureReviewDemoWorkspace: ensureDemo,
  ReviewSetupError: class ReviewSetupError extends Error {
    constructor(readonly reason: string) {
      super(reason);
    }
  },
}));
// The real scrypt check, counted.
vi.mock("@/lib/review-login/password", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/review-login/password")>();
  return {
    ...real,
    verifyReviewPassword: async (password: string, hash: string) => {
      verifySpy.calls++;
      return real.verifyReviewPassword(password, hash);
    },
  };
});

import { hashReviewPassword } from "../lib/review-login/password";
import { ReviewSetupError } from "../lib/review-login/demo-workspace";
import {
  clientAddressBucket,
  REVIEW_FAILURE_ALERT,
  signInReviewer,
  type ReviewSignInResult,
} from "../lib/review-login/sign-in";

const PASSWORD = "Rk4!vT9#mQ2zLp7xWc5e";
const EMAIL = "reviewer@example.test";
const NOW = new Date("2026-12-01T10:00:00.000Z");
let HASH: string;
let fake: FakeRedis;

function env(overrides: Record<string, string | undefined> = {}) {
  return {
    REVIEW_LOGIN_EMAIL: EMAIL,
    REVIEW_LOGIN_PASSWORD_HASH: HASH,
    REVIEW_LOGIN_UNTIL: "2027-02-15",
    NEXTAUTH_SECRET: "a-test-secret-of-some-length",
    ALLOWED_EMAILS: "owner@example.test",
    ...overrides,
  };
}

function attempt(
  ip: string | null,
  { email = EMAIL, password = PASSWORD, now = new Date(), environment = env() } = {}
) {
  return signInReviewer({ email, password, ip, now, env: environment });
}

// "ok" or the reason of a refusal.
async function outcome(result: Promise<ReviewSignInResult>): Promise<string> {
  const settled = await result;
  return settled.ok ? "ok" : settled.reason;
}

function events() {
  return mockPrisma.operationalEvent.create.mock.calls.map(([{ data }]) => data);
}

beforeAll(async () => {
  HASH = await hashReviewPassword(PASSWORD);
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  fake = new FakeRedis();
  redis.current = fake;
  verifySpy.calls = 0;
  mockPrisma.session.create.mockReset().mockResolvedValue({});
  mockPrisma.operationalEvent.create.mockReset().mockResolvedValue({});
  ensureDemo.mockReset().mockResolvedValue({ id: "demo_ws", ownerId: "reviewer_user" });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a correct sign-in", () => {
  it("creates a reviewer session of 24 hours and records it without address or IP", async () => {
    const result = await attempt("203.0.113.7");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sessionToken).toMatch(/^rv1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{43}$/);
    expect(result.expires.toISOString()).toBe("2026-12-02T10:00:00.000Z");
    expect(ensureDemo).toHaveBeenCalledExactlyOnceWith(EMAIL);
    expect(mockPrisma.session.create).toHaveBeenCalledExactlyOnceWith({
      data: { sessionToken: result.sessionToken, userId: "reviewer_user", expires: result.expires },
    });
    expect(events()).toEqual([
      expect.objectContaining({
        workspaceId: null,
        level: "INFO",
        payload: { kind: "review-login", outcome: "signed-in" },
      }),
    ]);
    const recorded = JSON.stringify(events());
    expect(recorded).not.toContain("203.0.113");
    expect(recorded).not.toContain(EMAIL);
    // Redis holds an HMAC of the address, never the address.
    expect(fake.commands.join(" ")).not.toContain("203.0.113");
  });

  it("never lasts beyond the last day", async () => {
    const result = await attempt("203.0.113.7", {
      now: new Date("2027-02-15T10:00:00.000Z"),
    });
    expect(result.ok && result.expires.toISOString()).toBe("2027-02-15T23:59:59.999Z");
  });

  it("takes the address in any case and with spaces", async () => {
    expect((await attempt("203.0.113.7", { email: "  Reviewer@Example.TEST " })).ok).toBe(true);
  });
});

describe("a wrong sign-in", () => {
  it("answers the same to a wrong address and a wrong password, and checks both", async () => {
    expect(await attempt("203.0.113.7", { email: "someone@example.test" })).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(await attempt("203.0.113.7", { password: `${PASSWORD}!` })).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(verifySpy.calls).toBe(2);
    expect(mockPrisma.session.create).not.toHaveBeenCalled();
    expect(ensureDemo).not.toHaveBeenCalled();
  });

  it("refuses the sixth attempt of an address within 15 minutes without a check, until the window ends", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await attempt("198.51.100.4", { password: "wrong" })).ok).toBe(false);
    }
    expect(verifySpy.calls).toBe(5);

    expect(await attempt("198.51.100.4")).toEqual({ ok: false, reason: "limited" });
    expect(verifySpy.calls).toBe(5);

    // Another address is not affected.
    expect((await attempt("198.51.100.5")).ok).toBe(true);

    vi.setSystemTime(NOW.getTime() + 15 * 60_000 + 1);
    expect((await attempt("198.51.100.4")).ok).toBe(true);
    expect(verifySpy.calls).toBe(7);
  });

  it("clears the address's count with a correct sign-in", async () => {
    for (let i = 0; i < 4; i++) await attempt("198.51.100.4", { password: "wrong" });
    expect((await attempt("198.51.100.4")).ok).toBe(true);
    for (let i = 0; i < 5; i++) {
      expect(await outcome(attempt("198.51.100.4", { password: "wrong" }))).toBe("invalid");
    }
  });

  it("counts an IPv6 address by its /64 network", async () => {
    for (let i = 0; i < 5; i++) {
      await attempt("2001:db8:1:2::1", { password: "wrong" });
    }
    expect(await outcome(attempt("2001:db8:1:2:ffff:ffff:ffff:9"))).toBe("limited");
    // The next /64 is another network.
    expect((await attempt("2001:db8:1:3::1")).ok).toBe(true);
  });

  it("writes one WARNING at the 50th failure of the hour, and still lets the reviewers in", async () => {
    // 47 failures earlier in this hour, from other addresses.
    fake.strings.set("review-login:fail:all:2026120110", {
      value: String(REVIEW_FAILURE_ALERT - 3),
      expiresAt: NOW.getTime() + 2 * 60 * 60_000,
    });
    for (const ip of ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"]) {
      await attempt(ip, { password: "wrong" });
    }
    const warnings = events().filter((event) => event.level === "WARNING");
    expect(warnings).toEqual([
      expect.objectContaining({
        workspaceId: null,
        payload: { kind: "review-login", outcome: "many-failures", count: 50 },
      }),
    ]);
    expect((await attempt("192.0.2.9")).ok).toBe(true);
  });
});

describe("without x-real-ip", () => {
  it("counts no shared bucket, and says so once an hour", async () => {
    for (let i = 0; i < 7; i++) {
      expect(await outcome(attempt(null, { password: "wrong" }))).toBe("invalid");
    }
    expect(verifySpy.calls).toBe(7);
    expect((await attempt(null)).ok).toBe(true);
    const noIp = () =>
      events().filter((event) => event.payload.outcome === "no-client-ip");
    expect(noIp()).toHaveLength(1);
    expect(noIp()[0]).toMatchObject({ level: "WARNING", workspaceId: null });

    vi.setSystemTime(NOW.getTime() + 60 * 60_000 + 1);
    await attempt(null, { password: "wrong" });
    expect(noIp()).toHaveLength(2);
  });

  it("treats an unusable value like a missing one", async () => {
    expect(clientAddressBucket("not an address")).toBeNull();
    expect(clientAddressBucket("")).toBeNull();
    expect(clientAddressBucket(undefined)).toBeNull();
  });
});

describe("clientAddressBucket", () => {
  it("keeps an IPv4 address and cuts IPv6 to its /64", () => {
    expect(clientAddressBucket(" 203.0.113.7 ")).toBe("203.0.113.7");
    expect(clientAddressBucket("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(clientAddressBucket("2001:db8::1")).toBe("2001:0db8:0000:0000::/64");
    expect(clientAddressBucket("2001:DB8:0:0:8:800:200C:417A")).toBe("2001:0db8:0000:0000::/64");
    expect(clientAddressBucket("fe80::1%eth0")).toBe("fe80:0000:0000:0000::/64");
    expect(clientAddressBucket("::1")).toBe("0000:0000:0000:0000::/64");
  });
});

describe("parallel attempts", () => {
  // The per-instance limit of 2 checks turns 8 of them away before Redis, so
  // this case says nothing about the counter (R3K1); the next one does.
  it("run at most 2 checks per instance for 10 attempts from one address at once", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => attempt("198.51.100.20", { password: "wrong" }))
    );
    expect(verifySpy.calls).toBe(2);
    expect(results.map((result) => (result.ok ? "ok" : result.reason)).sort()).toEqual([
      "invalid",
      "invalid",
      ...Array<string>(8).fill("unavailable"),
    ]);
  });

  // S9-C11 (R3K1): the address is counted before its check (INCR first), so
  // two attempts at once after 4 failures make one check, not two. Reading
  // the count first and counting after a failure would let both through.
  it("count before the check: after 4 failures, 2 attempts at once make 1 check", async () => {
    for (let i = 0; i < 4; i++) {
      expect(await outcome(attempt("198.51.100.21", { password: "wrong" }))).toBe("invalid");
    }
    verifySpy.calls = 0;

    const results = await Promise.all([
      outcome(attempt("198.51.100.21", { password: "wrong" })),
      outcome(attempt("198.51.100.21", { password: "wrong" })),
    ]);

    expect(verifySpy.calls).toBe(1);
    expect(results.sort()).toEqual(["invalid", "limited"]);
  });

  it("run at most 2 checks at once; a third waits for nothing and hears 'unavailable'", async () => {
    const results = await Promise.all([
      attempt("198.51.100.30"),
      attempt("198.51.100.31"),
      attempt("198.51.100.32"),
    ]);
    expect(results.map((result) => (result.ok ? "ok" : result.reason))).toEqual([
      "ok",
      "ok",
      "unavailable",
    ]);
    // A moment later the next one gets through.
    expect((await attempt("198.51.100.32")).ok).toBe(true);
  });
});

describe("when it cannot decide", () => {
  it("does nothing while switched off: no Redis, no database", async () => {
    expect(await attempt("203.0.113.7", { environment: env({ REVIEW_LOGIN_UNTIL: "2026-11-30" }) })).toEqual({
      ok: false,
      reason: "off",
    });
    expect(fake.commands).toEqual([]);
    expect(verifySpy.calls).toBe(0);
    expect(mockPrisma.session.create).not.toHaveBeenCalled();
    expect(mockPrisma.operationalEvent.create).not.toHaveBeenCalled();
  });

  it("creates no session when Redis fails", async () => {
    redis.current = {
      eval: () => Promise.reject(new Error("connection refused")),
      set: () => Promise.reject(new Error("connection refused")),
      del: () => Promise.reject(new Error("connection refused")),
    };
    expect(await attempt("203.0.113.7")).toEqual({ ok: false, reason: "unavailable" });
    expect(await attempt(null)).toEqual({ ok: false, reason: "unavailable" });
    expect(verifySpy.calls).toBe(0);
    expect(mockPrisma.session.create).not.toHaveBeenCalled();
  });

  it("creates no session when Redis does not answer within 3 seconds", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    redis.current = { eval: () => new Promise(() => {}) };
    const pending = attempt("203.0.113.7");
    await vi.advanceTimersByTimeAsync(3000);
    expect(await pending).toEqual({ ok: false, reason: "unavailable" });
    expect(mockPrisma.session.create).not.toHaveBeenCalled();
  });

  it("refuses with an ERROR when the reviewer address belongs to another workspace", async () => {
    ensureDemo.mockRejectedValue(new ReviewSetupError("reviewer-in-foreign-workspace"));
    expect(await attempt("203.0.113.7")).toEqual({ ok: false, reason: "blocked" });
    expect(mockPrisma.session.create).not.toHaveBeenCalled();
    expect(events()).toEqual([
      expect.objectContaining({
        level: "ERROR",
        workspaceId: null,
        payload: { kind: "review-login", outcome: "blocked" },
      }),
    ]);
  });

  it("creates no session when the database fails", async () => {
    ensureDemo.mockRejectedValue(new Error("Can't reach database server"));
    expect(await attempt("203.0.113.7")).toEqual({ ok: false, reason: "unavailable" });
    ensureDemo.mockResolvedValue({ id: "demo_ws", ownerId: "reviewer_user" });
    mockPrisma.session.create.mockRejectedValue(new Error("Can't reach database server"));
    expect(await attempt("203.0.113.8")).toEqual({ ok: false, reason: "unavailable" });
  });

  it("refuses inputs that are no text or too long", async () => {
    expect(await outcome(attempt("203.0.113.7", { password: "x".repeat(257) }))).toBe("invalid");
    expect(
      (await signInReviewer({ email: EMAIL, password: null, ip: "203.0.113.7", env: env() })).ok
    ).toBe(false);
    expect(verifySpy.calls).toBe(0);
  });
});
