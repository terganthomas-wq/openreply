/**
 * B1 (Meta submission plan, part B): ensureWorkspaceForUser runs on every
 * dashboard render. For the app review sign-in's address it never accepts
 * an invitation (it revokes them) and never creates a workspace: the
 * reviewer's only workspace is the demo workspace the sign-in creates. For
 * every other address nothing changes, and no query is added.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    $transaction: vi.fn(),
    workspaceInvitation: { findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    workspaceMember: { findFirst: vi.fn(), upsert: vi.fn() },
    workspace: { create: vi.fn() },
  },
}));
vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import { ReviewSetupError } from "../lib/review-login/demo-workspace";
import { acceptPendingInvitationsForUser, ensureWorkspaceForUser } from "../lib/workspace";

const REVIEWER = "reviewer@example.test";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("REVIEW_LOGIN_EMAIL", REVIEWER);
  vi.stubEnv("ALLOWED_EMAILS", "owner@example.test");
  mockPrisma.workspaceInvitation.findMany.mockResolvedValue([
    { id: "inv_1", workspaceId: "studio_ws", role: "ADMIN" },
  ]);
  mockPrisma.workspaceInvitation.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.workspaceMember.findFirst.mockResolvedValue(null);
  mockPrisma.workspace.create.mockResolvedValue({ id: "new_ws" });
  mockPrisma.$transaction.mockResolvedValue([]);
});
afterEach(() => vi.unstubAllEnvs());

describe("the reviewer address", () => {
  it("never accepts an open invitation: it revokes them and joins nothing", async () => {
    await acceptPendingInvitationsForUser("reviewer_user", " Reviewer@Example.TEST ");

    expect(mockPrisma.workspaceInvitation.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { email: REVIEWER, status: "PENDING" },
      data: { status: "REVOKED" },
    });
    expect(mockPrisma.workspaceInvitation.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.workspaceMember.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("never gets a workspace of its own from ensureWorkspaceForUser", async () => {
    await expect(ensureWorkspaceForUser("reviewer_user", REVIEWER)).rejects.toBeInstanceOf(
      ReviewSetupError
    );
    expect(mockPrisma.workspace.create).not.toHaveBeenCalled();
  });

  it("finds its demo workspace like any membership", async () => {
    const demo = { id: "demo_ws", reviewDemo: true };
    mockPrisma.workspaceMember.findFirst.mockResolvedValue({ workspace: demo, role: "OWNER" });
    expect(await ensureWorkspaceForUser("reviewer_user", REVIEWER)).toBe(demo);
    expect(mockPrisma.workspace.create).not.toHaveBeenCalled();
  });
});

describe("every other address", () => {
  it("accepts its invitations as before, with no extra query", async () => {
    await acceptPendingInvitationsForUser("owner_user", "owner@example.test");

    expect(mockPrisma.workspaceInvitation.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.workspaceInvitation.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("still gets its first workspace", async () => {
    mockPrisma.workspaceInvitation.findMany.mockResolvedValue([]);
    expect(await ensureWorkspaceForUser("new_user", "new@example.test")).toEqual({ id: "new_ws" });
  });

  it("keeps all of that while the review sign-in is not configured", async () => {
    vi.stubEnv("REVIEW_LOGIN_EMAIL", "");
    mockPrisma.workspaceInvitation.findMany.mockResolvedValue([]);
    expect(await ensureWorkspaceForUser("someone", REVIEWER)).toEqual({ id: "new_ws" });
    expect(mockPrisma.workspaceInvitation.updateMany).not.toHaveBeenCalled();
  });
});
