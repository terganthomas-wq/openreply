/**
 * B3 (Meta submission plan, part B): "Trennen" needs the account. Without a
 * valid id nothing is deleted (it used to delete every account of the
 * workspace), another workspace's account is not found, and a valid id
 * deletes exactly that account with an audit event. In the app review's demo
 * workspace the operator's demo account stays (plan S5 amendment C), and
 * every other disconnect there e-mails the operators.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, workspaceContext } = vi.hoisted(() => ({
  mockPrisma: {
    instagramAccount: { findFirst: vi.fn(), deleteMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  workspaceContext: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({ getCurrentUserId: vi.fn(), auth: vi.fn() }));
vi.mock("@/lib/workspace-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/workspace-access")>()),
  getCurrentWorkspaceContext: workspaceContext,
}));

import { POST } from "../app/api/instagram/disconnect/route";
import { PRODUCT_NAME } from "../lib/brand";

let resend: { body: Record<string, unknown>; headers: Record<string, string> }[];

function signedIn({
  role = "OWNER",
  reviewDemo = false,
}: { role?: "OWNER" | "ADMIN" | "MEMBER"; reviewDemo?: boolean } = {}) {
  return {
    userId: "user_1",
    workspaceId: "workspace_1",
    workspace: { id: "workspace_1", reviewDemo },
    role,
  };
}
function disconnect(body: string) {
  return POST(
    new NextRequest("https://app.test/api/instagram/disconnect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    })
  );
}
const ACCOUNT = { username: "studio", _count: { automations: 3, contacts: 41 } };

beforeEach(() => {
  vi.clearAllMocks();
  resend = [];
  workspaceContext.mockResolvedValue(signedIn());
  mockPrisma.instagramAccount.findFirst.mockImplementation(async ({ where, select }) => {
    // The demo account's lookup: the workspace's earliest connected row.
    if (select?.id) return { id: "account_demo" };
    return where.id === "account_1" && where.workspaceId === "workspace_1" ? ACCOUNT : null;
  });
  mockPrisma.instagramAccount.deleteMany.mockResolvedValue({ count: 1 });
  mockPrisma.operationalEvent.create.mockResolvedValue({});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.origin !== "https://api.resend.com") throw new Error(`unexpected ${url}`);
      resend.push({
        body: JSON.parse(String(init?.body)),
        headers: init?.headers as Record<string, string>,
      });
      return Response.json({ id: `email_${resend.length}` });
    })
  );
  vi.stubEnv("RESEND_API_KEY", "re_test_only");
  vi.stubEnv("EMAIL_FROM", "alerts@example.test");
  vi.stubEnv("EMAIL_SERVER", "");
  vi.stubEnv("DEFAULT_LOCALE", "de");
  vi.stubEnv("OPERATOR_EMAILS", "operator@example.test");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("POST /api/instagram/disconnect", () => {
  it("answers 401 without a session", async () => {
    workspaceContext.mockResolvedValue(null);
    const response = await disconnect(JSON.stringify({ instagramAccountId: "account_1" }));
    expect(response.status).toBe(401);
    expect(mockPrisma.instagramAccount.deleteMany).not.toHaveBeenCalled();
  });

  it("answers 403 for a member", async () => {
    workspaceContext.mockResolvedValue(signedIn({ role: "MEMBER" }));
    const response = await disconnect(JSON.stringify({ instagramAccountId: "account_1" }));
    expect(response.status).toBe(403);
    expect(mockPrisma.instagramAccount.deleteMany).not.toHaveBeenCalled();
  });

  it.each([
    ["no body", ""],
    ["invalid JSON", "{not json"],
    ["an empty object", "{}"],
    ["an empty id", JSON.stringify({ instagramAccountId: "" })],
    ["a blank id", JSON.stringify({ instagramAccountId: "   " })],
    ["a number", JSON.stringify({ instagramAccountId: 42 })],
    ["null", JSON.stringify({ instagramAccountId: null })],
    ["an id that is too long", JSON.stringify({ instagramAccountId: "x".repeat(65) })],
    ["an array", JSON.stringify(["account_1"])],
  ])("answers 400 and deletes nothing for %s", async (_name, body) => {
    const response = await disconnect(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      success: false,
      error: "instagramAccountId is required",
    });
    expect(mockPrisma.instagramAccount.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.instagramAccount.deleteMany).not.toHaveBeenCalled();
  });

  it("answers 404 and deletes nothing for another workspace's account", async () => {
    const response = await disconnect(JSON.stringify({ instagramAccountId: "account_elsewhere" }));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ success: false, error: "Instagram account not found" });
    expect(mockPrisma.instagramAccount.findFirst).toHaveBeenCalledWith({
      where: { id: "account_elsewhere", workspaceId: "workspace_1" },
      select: { username: true, _count: { select: { automations: true, contacts: true } } },
    });
    expect(mockPrisma.instagramAccount.deleteMany).not.toHaveBeenCalled();
  });

  it("deletes exactly that account and records it with the counts", async () => {
    const response = await disconnect(JSON.stringify({ instagramAccountId: "account_1" }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(mockPrisma.instagramAccount.deleteMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.instagramAccount.deleteMany).toHaveBeenCalledWith({
      where: { workspaceId: "workspace_1", id: "account_1" },
    });
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith({
      data: {
        source: "SYSTEM",
        level: "WARNING",
        workspaceId: "workspace_1",
        message: "Instagram account @studio disconnected: 3 campaigns and 41 contacts deleted",
        payload: { userId: "user_1" },
      },
    });
    // Outside the demo workspace: no demo lookup and no e-mail.
    expect(mockPrisma.instagramAccount.findFirst).toHaveBeenCalledTimes(1);
    expect(resend).toEqual([]);
  });

  it("answers 404 when the account went away before the delete, without an event", async () => {
    mockPrisma.instagramAccount.deleteMany.mockResolvedValue({ count: 0 });
    const response = await disconnect(JSON.stringify({ instagramAccountId: "account_1" }));
    expect(response.status).toBe(404);
    expect(mockPrisma.operationalEvent.create).not.toHaveBeenCalled();
  });
});

describe("in the app review's demo workspace", () => {
  beforeEach(() => {
    workspaceContext.mockResolvedValue(signedIn({ role: "ADMIN", reviewDemo: true }));
  });

  it("keeps the operator's demo account: 403 demo_account_locked, nothing deleted, no e-mail", async () => {
    mockPrisma.instagramAccount.findFirst.mockImplementation(async ({ where, select }) =>
      select?.id ? { id: "account_1" } : where.id === "account_1" ? ACCOUNT : null
    );

    const response = await disconnect(JSON.stringify({ instagramAccountId: "account_1" }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ success: false, error: "demo_account_locked" });
    // The earliest connected account of the workspace is the demo account.
    expect(mockPrisma.instagramAccount.findFirst).toHaveBeenCalledWith({
      where: { workspaceId: "workspace_1" },
      orderBy: [{ connectedAt: "asc" }, { id: "asc" }],
      select: { id: true },
    });
    expect(mockPrisma.instagramAccount.deleteMany).not.toHaveBeenCalled();
    expect(mockPrisma.operationalEvent.create).not.toHaveBeenCalled();
    expect(resend).toEqual([]);
  });

  it("deletes an account a reviewer connected, and e-mails the operators once", async () => {
    const response = await disconnect(JSON.stringify({ instagramAccountId: "account_1" }));

    expect(response.status).toBe(200);
    expect(mockPrisma.instagramAccount.deleteMany).toHaveBeenCalledWith({
      where: { workspaceId: "workspace_1", id: "account_1" },
    });
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ level: "WARNING" }),
    });
    expect(resend).toHaveLength(1);
    const mail = resend[0].body as Record<string, string | string[]>;
    expect(mail.to).toEqual(["operator@example.test"]);
    expect(mail.subject).toBe(`${PRODUCT_NAME}: Im Demo-Workspace wurde ein Instagram-Konto getrennt`);
    // The handle only in the body, never in the subject.
    expect(mail.subject).not.toContain("studio");
    expect(mail.text).toContain("das Instagram-Konto @studio getrennt.");
    expect(mail.text).toContain("Kampagnen (3) und Kontakte (41)");
    expect(mail.text).toContain("Das Demo-Konto ist nicht betroffen");
    expect(resend[0].headers["Idempotency-Key"]).toMatch(/^demo-disconnect:account_1:[0-9a-f]{16}$/);
  });

  it("sends nothing without OPERATOR_EMAILS, and still disconnects", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "");
    const response = await disconnect(JSON.stringify({ instagramAccountId: "account_1" }));
    expect(response.status).toBe(200);
    expect(mockPrisma.instagramAccount.deleteMany).toHaveBeenCalledTimes(1);
    expect(resend).toEqual([]);
  });

  it("still disconnects when the e-mail cannot go out", async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError("fetch failed"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await disconnect(JSON.stringify({ instagramAccountId: "account_1" }));

    expect(response.status).toBe(200);
    expect(mockPrisma.instagramAccount.deleteMany).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalled();
    expect(JSON.stringify(error.mock.calls)).not.toContain("operator@example.test");
    error.mockRestore();
  });
});
