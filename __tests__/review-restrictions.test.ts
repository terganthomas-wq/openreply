/**
 * B1 (Meta submission plan, part B): what the app review's demo workspace
 * cannot use, and how the reviewer address is kept out of other workspaces.
 *
 * - Diagnostics (instance-wide data), API & MCP (service keys), team
 *   management and the Zernio routes answer 403 in the demo workspace; its
 *   pages show a notice and its menu leaves Diagnostics and API & MCP out.
 * - The members API refuses the reviewer address and anyone in a demo
 *   workspace; accepting an invitation is refused for the reviewer address.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, mockContext, mockAuth } = vi.hoisted(() => ({
  mockPrisma: {
    workspaceMember: { findMany: vi.fn(), findFirst: vi.fn(), upsert: vi.fn() },
    workspaceInvitation: { findMany: vi.fn(), upsert: vi.fn(), findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    serviceKey: { findMany: vi.fn() },
  },
  mockContext: vi.fn(),
  mockAuth: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({
  auth: mockAuth,
  getCurrentUserId: vi.fn(),
  getCurrentWorkspaceId: vi.fn(),
}));
vi.mock("@/lib/workspace-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/workspace-access")>()),
  getCurrentWorkspaceContext: mockContext,
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => null,
  getDMQueue: () => ({ getJobCounts: vi.fn() }),
}));
vi.mock("@/lib/ops/worker-health", () => ({
  getWorkerHealth: vi.fn(),
  getWorkerAlerts: vi.fn(),
}));
vi.mock("@/lib/i18n/server", async () => {
  const { createI18n } = await import("../lib/i18n");
  return { getI18n: async () => createI18n("en") };
});

import { GET as diagnostics } from "../app/api/admin/diagnostics/route";
import * as keys from "../app/api/integrations/keys/route";
import * as members from "../app/api/workspace/members/route";
import { POST as acceptInvitation } from "../app/api/workspace/invitations/accept/route";
import DiagnosticsLayout from "../app/(dashboard)/diagnostics/layout";
import IntegrationsLayout from "../app/(dashboard)/integrations/layout";
import DemoUnavailable from "../components/demo-unavailable";
import { navItemsFor } from "../components/sidebar";
import { withZernioManagement } from "../lib/zernio/route-handler";
import { createI18n } from "../lib/i18n";
import { isReviewDemo } from "../lib/workspace-access";

const REVIEWER = "reviewer@example.test";

function context(reviewDemo: boolean) {
  return {
    userId: "user_1",
    workspaceId: reviewDemo ? "demo_ws" : "studio_ws",
    workspace: { id: reviewDemo ? "demo_ws" : "studio_ws", reviewDemo },
    role: "OWNER" as const,
  };
}

function json(method: string, url: string, body?: unknown) {
  return new NextRequest(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXTAUTH_URL", "https://dm.example.test");
  vi.stubEnv("REVIEW_LOGIN_EMAIL", REVIEWER);
  vi.stubEnv("ALLOWED_EMAILS", "owner@example.test");
  mockContext.mockResolvedValue(context(true));
  mockPrisma.workspaceMember.findMany.mockResolvedValue([
    { id: "m1", role: "OWNER", createdAt: new Date(), user: { id: "user_1", email: REVIEWER, name: "App reviewer" } },
  ]);
  mockPrisma.workspaceInvitation.findMany.mockResolvedValue([]);
  mockPrisma.workspaceMember.findFirst.mockResolvedValue(null);
  mockPrisma.user.findUnique.mockResolvedValue(null);
  mockPrisma.workspaceInvitation.upsert.mockResolvedValue({});
});
afterEach(() => vi.unstubAllEnvs());

describe("in the demo workspace", () => {
  it("knows the demo workspace by its flag alone", () => {
    expect(isReviewDemo(context(true))).toBe(true);
    expect(isReviewDemo(context(false))).toBe(false);
    expect(isReviewDemo({ workspace: { reviewDemo: null } })).toBe(false);
    expect(isReviewDemo(null)).toBe(false);
  });

  it("refuses Diagnostics", async () => {
    const response = await diagnostics();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      success: false,
      error: "Not available in the demo workspace.",
    });
  });

  it("refuses the service keys, reading and writing", async () => {
    for (const response of [
      await keys.GET(),
      await keys.POST(json("POST", "https://dm.example.test/api/integrations/keys", { name: "x", scopes: ["campaigns:read"] })),
      await keys.DELETE(json("DELETE", "https://dm.example.test/api/integrations/keys?id=key_1")),
    ]) {
      expect(response.status).toBe(403);
      expect((await response.json()).error).toBe("Not available in the demo workspace.");
    }
    expect(mockPrisma.serviceKey.findMany).not.toHaveBeenCalled();
  });

  it("refuses team management but lists its members, marked as the demo", async () => {
    for (const response of [
      await members.POST(json("POST", "https://dm.example.test/api/workspace/members", { email: "a@example.test" })),
      await members.PATCH(json("PATCH", "https://dm.example.test/api/workspace/members", { memberId: "m2", role: "ADMIN" })),
      await members.DELETE(json("DELETE", "https://dm.example.test/api/workspace/members", { invitationId: "i1" })),
    ]) {
      expect(response.status).toBe(403);
    }
    expect(mockPrisma.workspaceInvitation.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.workspaceMember.upsert).not.toHaveBeenCalled();

    const listed = await (await members.GET()).json();
    expect(listed.data.demo).toBe(true);
    expect(listed.data.members.map((m: { user: { email: string } }) => m.user.email)).toEqual([REVIEWER]);
  });

  it("refuses every Zernio route", async () => {
    const handler = vi.fn(async () => Response.json({ success: true }));
    const route = withZernioManagement(handler);
    for (const method of ["GET", "POST", "DELETE"]) {
      const response = await route(new Request("https://dm.example.test/api/zernio/settings", { method }));
      expect(response.status, method).toBe(403);
      expect(await response.json()).toEqual({ success: false, error: "Not available in the demo workspace." });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it("shows a notice instead of Diagnostics and API & MCP", async () => {
    for (const Layout of [DiagnosticsLayout, IntegrationsLayout]) {
      const page = await Layout({ children: "the page" });
      expect((page as { type: unknown }).type).toBe(DemoUnavailable);
    }
    mockContext.mockResolvedValue(context(false));
    for (const Layout of [DiagnosticsLayout, IntegrationsLayout]) {
      expect(await Layout({ children: "the page" })).toBe("the page");
    }
    expect(createI18n("de").t("Not available in the demo workspace.")).toBe(
      "Im Demo-Workspace nicht verfügbar."
    );
  });

  it("leaves Diagnostics and API & MCP out of the menu", () => {
    const labels = navItemsFor(true, true).map((item) => item.label);
    expect(labels).not.toContain("Diagnostics");
    expect(labels).not.toContain("API & MCP");
    expect(labels).toContain("Inbox");
    expect(labels).toContain("Comments");
    expect(navItemsFor(false, true).map((item) => item.label)).not.toContain("Comments");
    // Unchanged everywhere else.
    expect(navItemsFor(true).map((item) => item.label)).toEqual(
      expect.arrayContaining(["Diagnostics", "API & MCP"])
    );
    expect(navItemsFor(true)).toHaveLength(labels.length + 2);
  });
});

describe("in a normal workspace", () => {
  beforeEach(() => mockContext.mockResolvedValue(context(false)));

  it("lists the members without the demo mark", async () => {
    expect((await (await members.GET()).json()).data.demo).toBeUndefined();
  });

  it("refuses to invite or add the reviewer address", async () => {
    const response = await members.POST(
      json("POST", "https://dm.example.test/api/workspace/members", { email: "Reviewer@Example.test" })
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("This address is reserved for the app review sign-in.");
    expect(mockPrisma.workspaceInvitation.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.workspaceMember.upsert).not.toHaveBeenCalled();
  });

  it("refuses anyone who belongs to a demo workspace, also while the sign-in is off", async () => {
    vi.stubEnv("REVIEW_LOGIN_EMAIL", "");
    mockPrisma.workspaceMember.findFirst.mockResolvedValue({ id: "m_demo" });
    const response = await members.POST(
      json("POST", "https://dm.example.test/api/workspace/members", { email: "old-reviewer@example.test" })
    );
    expect(response.status).toBe(400);
    expect(mockPrisma.workspaceMember.findFirst).toHaveBeenCalledWith({
      where: { user: { email: "old-reviewer@example.test" }, workspace: { reviewDemo: true } },
      select: { id: true },
    });
  });

  it("still invites everyone else", async () => {
    const response = await members.POST(
      json("POST", "https://dm.example.test/api/workspace/members", { email: "teammate@example.test" })
    );
    expect(response.status).toBe(200);
    expect(mockPrisma.workspaceInvitation.upsert).toHaveBeenCalledTimes(1);
  });
});

describe("accepting an invitation", () => {
  it("is refused for the reviewer address", async () => {
    mockAuth.mockResolvedValue({ user: { id: "user_1", email: REVIEWER } });
    const response = await acceptInvitation(
      json("POST", "https://dm.example.test/api/workspace/invitations/accept", { token: "t" })
    );
    expect(response.status).toBe(403);
    expect(mockPrisma.workspaceInvitation.findUnique).not.toHaveBeenCalled();
  });

  it("goes on as before for anyone else", async () => {
    mockAuth.mockResolvedValue({ user: { id: "user_2", email: "teammate@example.test" } });
    mockPrisma.workspaceInvitation.findUnique.mockResolvedValue(null);
    const response = await acceptInvitation(
      json("POST", "https://dm.example.test/api/workspace/invitations/accept", { token: "t" })
    );
    expect(response.status).toBe(404);
  });
});
