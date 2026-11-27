/**
 * B1 (Meta submission plan, part B): the session guard around the Prisma
 * adapter. A reviewer token (`rv1.`) passes only while the configuration
 * that issued it holds and the user sits in its own demo workspace only;
 * anything else deletes it, and errors refuse it. Every other session (the
 * operator's magic link) passes as the adapter returned it, with no extra
 * query, and is never refused because of an error (plan S4 amendment B).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Adapter, AdapterSession, AdapterUser } from "next-auth/adapters";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: { operationalEvent: { create: vi.fn() } },
}));
vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import { readReviewLoginConfig } from "../lib/review-login/config";
import { withReviewLoginGuard } from "../lib/review-login/session-guard";

const NOW = new Date("2026-12-01T10:00:00.000Z");
const SALT = Buffer.alloc(16, 1).toString("base64url");
const HASH = `scrypt:32768:8:1:${SALT}:${Buffer.alloc(32, 2).toString("base64url")}`;
const OTHER_HASH = `scrypt:32768:8:1:${SALT}:${Buffer.alloc(32, 3).toString("base64url")}`;

let environment: Record<string, string | undefined>;
const base = {
  getSessionAndUser: vi.fn(),
  updateSession: vi.fn(),
  deleteSession: vi.fn(),
  createSession: vi.fn(),
} satisfies Adapter;
const db = {
  session: { deleteMany: vi.fn() },
  workspaceMember: { findMany: vi.fn() },
};

function env(overrides: Record<string, string | undefined> = {}) {
  return {
    REVIEW_LOGIN_EMAIL: "reviewer@example.test",
    REVIEW_LOGIN_PASSWORD_HASH: HASH,
    REVIEW_LOGIN_UNTIL: "2027-02-15",
    NEXTAUTH_SECRET: "a-test-secret-of-some-length",
    ALLOWED_EMAILS: "owner@example.test",
    ...overrides,
  };
}

function guard(getEnv = () => environment) {
  return withReviewLoginGuard(base, {
    db: db as never,
    env: getEnv,
    now: () => NOW,
  });
}

function reviewerToken(hash = HASH) {
  const tag = readReviewLoginConfig({ ...env(), REVIEW_LOGIN_PASSWORD_HASH: hash }, NOW)!.tag;
  return `rv1.${tag}.${"a".repeat(43)}`;
}

function found(token: string, user: Partial<AdapterUser> = {}) {
  return {
    session: { sessionToken: token, userId: user.id ?? "user_1", expires: new Date(NOW.getTime() + 3600_000) } as AdapterSession,
    user: { id: "user_1", email: "reviewer@example.test", emailVerified: null, ...user } as AdapterUser,
  };
}

const OWN_DEMO = [{ workspace: { reviewDemo: true, ownerId: "user_1" } }];

beforeEach(() => {
  vi.clearAllMocks();
  environment = env();
  db.session.deleteMany.mockResolvedValue({ count: 1 });
  db.workspaceMember.findMany.mockResolvedValue(OWN_DEMO);
  mockPrisma.operationalEvent.create.mockResolvedValue({});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("the operator's own sessions", () => {
  it("pass unchanged, with no query beyond the adapter's", async () => {
    const session = found("2b5c3f9e-1111-4222-8333-944455556666", {
      email: "owner@example.test",
    });
    base.getSessionAndUser.mockResolvedValue(session);

    expect(await guard().getSessionAndUser!(session.session.sessionToken)).toBe(session);
    expect(db.workspaceMember.findMany).not.toHaveBeenCalled();
    expect(db.session.deleteMany).not.toHaveBeenCalled();
  });

  it("are extended as before", async () => {
    const update = { sessionToken: "2b5c3f9e-1111-4222-8333-944455556666", expires: NOW };
    base.updateSession.mockResolvedValue({ ...update, userId: "user_1" });
    await guard().updateSession!(update);
    expect(base.updateSession).toHaveBeenCalledExactlyOnceWith(update);
  });

  it("pass with malformed REVIEW_LOGIN_* values, and nothing is deleted", async () => {
    environment = env({
      REVIEW_LOGIN_EMAIL: "not-an-address",
      REVIEW_LOGIN_PASSWORD_HASH: "garbage",
      REVIEW_LOGIN_UNTIL: "someday",
    });
    const session = found("uuid-token", { email: "owner@example.test" });
    base.getSessionAndUser.mockResolvedValue(session);

    expect(await guard().getSessionAndUser!("uuid-token")).toBe(session);
    expect(db.session.deleteMany).not.toHaveBeenCalled();
  });

  it("pass when deciding throws: an error never signs the operator out", async () => {
    const session = found("uuid-token", { email: "owner@example.test" });
    base.getSessionAndUser.mockResolvedValue(session);
    const broken = guard(() => {
      throw new Error("env unreadable");
    });

    expect(await broken.getSessionAndUser!("uuid-token")).toBe(session);
    expect(db.session.deleteMany).not.toHaveBeenCalled();
  });

  it("stay signed out when the adapter finds none", async () => {
    base.getSessionAndUser.mockResolvedValue(null);
    expect(await guard().getSessionAndUser!("uuid-token")).toBeNull();
    expect(db.session.deleteMany).not.toHaveBeenCalled();
  });
});

describe("a session of the reviewer address without the password", () => {
  it("is refused and deleted", async () => {
    base.getSessionAndUser.mockResolvedValue(found("uuid-token"));
    expect(await guard().getSessionAndUser!("uuid-token")).toBeNull();
    expect(db.session.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { sessionToken: "uuid-token" },
    });
  });

  it("is refused even when the deletion fails", async () => {
    base.getSessionAndUser.mockResolvedValue(found("uuid-token"));
    db.session.deleteMany.mockRejectedValue(new Error("db down"));
    expect(await guard().getSessionAndUser!("uuid-token")).toBeNull();
  });
});

describe("a reviewer session", () => {
  it("passes while everything holds", async () => {
    const token = reviewerToken();
    const session = found(token);
    base.getSessionAndUser.mockResolvedValue(session);

    expect(await guard().getSessionAndUser!(token)).toBe(session);
    expect(db.workspaceMember.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { userId: "user_1" },
      select: { workspace: { select: { reviewDemo: true, ownerId: true } } },
    });
    expect(db.session.deleteMany).not.toHaveBeenCalled();
  });

  it("ends, with every reviewer row, once the sign-in is off", async () => {
    const token = reviewerToken();
    base.getSessionAndUser.mockResolvedValue(found(token));
    environment = env({ REVIEW_LOGIN_UNTIL: "2026-11-30" });

    expect(await guard().getSessionAndUser!(token)).toBeNull();
    expect(db.session.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { sessionToken: { startsWith: "rv1." } },
    });
  });

  it("ends when the password changed (another tag)", async () => {
    const token = reviewerToken(OTHER_HASH);
    base.getSessionAndUser.mockResolvedValue(found(token));

    expect(await guard().getSessionAndUser!(token)).toBeNull();
    expect(db.session.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { sessionToken: token },
    });
  });

  it("ends for another address", async () => {
    const token = reviewerToken();
    base.getSessionAndUser.mockResolvedValue(found(token, { email: "owner@example.test" }));
    expect(await guard().getSessionAndUser!(token)).toBeNull();
    expect(db.session.deleteMany).toHaveBeenCalledWith({ where: { sessionToken: token } });
  });

  it.each([
    ["in a workspace that is no demo", [...OWN_DEMO, { workspace: { reviewDemo: false, ownerId: "user_9" } }]],
    ["in someone else's demo workspace", [{ workspace: { reviewDemo: true, ownerId: "user_9" } }]],
    ["without any workspace", []],
  ])("ends with an ERROR %s", async (_case, memberships) => {
    const token = reviewerToken();
    base.getSessionAndUser.mockResolvedValue(found(token));
    db.workspaceMember.findMany.mockResolvedValue(memberships);

    expect(await guard().getSessionAndUser!(token)).toBeNull();
    expect(db.session.deleteMany).toHaveBeenCalledWith({ where: { sessionToken: token } });
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        level: "ERROR",
        workspaceId: null,
        payload: { kind: "review-login", outcome: "blocked" },
      }),
    });
  });

  it("is refused when the database cannot be asked (fails closed)", async () => {
    const token = reviewerToken();
    base.getSessionAndUser.mockResolvedValue(found(token));
    db.workspaceMember.findMany.mockRejectedValue(new Error("db down"));
    await expect(guard().getSessionAndUser!(token)).rejects.toThrow("db down");
  });

  it("is never extended", async () => {
    const result = await guard().updateSession!({
      sessionToken: reviewerToken(),
      expires: new Date(NOW.getTime() + 30 * 86_400_000),
    });
    expect(result).toBeNull();
    expect(base.updateSession).not.toHaveBeenCalled();
  });
});
