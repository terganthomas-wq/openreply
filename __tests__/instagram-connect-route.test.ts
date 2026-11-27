/**
 * B3 (Meta submission plan, part B): the route behind "Weiter zu Meta". It
 * sends owners and admins to Meta's dialog; a missing configuration goes to
 * Diagnostics by name (never a value), and the URL carries none of it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, workspaceContext } = vi.hoisted(() => ({
  mockPrisma: { operationalEvent: { create: vi.fn() } },
  workspaceContext: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({ getCurrentUserId: vi.fn(), auth: vi.fn() }));
vi.mock("@/lib/workspace-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/workspace-access")>()),
  getCurrentWorkspaceContext: workspaceContext,
}));

import { GET } from "../app/api/instagram/connect/route";

function signedIn(role: "OWNER" | "ADMIN" | "MEMBER" = "OWNER") {
  return {
    userId: "user_1",
    workspaceId: "workspace_1",
    workspace: { id: "workspace_1", reviewDemo: false },
    role,
  };
}

function unifiedEnv() {
  vi.stubEnv("META_LOGIN_CONFIG_ID", "config_1");
  vi.stubEnv("META_APP_ID", "app_1");
  vi.stubEnv("FACEBOOK_APP_SECRET", "local-secret");
  vi.stubEnv("ENCRYPTION_KEY", "a".repeat(64));
  vi.stubEnv("NEXTAUTH_SECRET", "local-test-secret");
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXTAUTH_URL", "https://app.test");
  mockPrisma.operationalEvent.create.mockResolvedValue({});
});
afterEach(() => vi.unstubAllEnvs());

describe("GET /api/instagram/connect", () => {
  it("sends someone not signed in to the login", async () => {
    workspaceContext.mockResolvedValue(null);
    const response = await GET();
    expect(response.headers.get("location")).toBe("https://app.test/login");
  });

  it("refuses a member", async () => {
    unifiedEnv();
    workspaceContext.mockResolvedValue(signedIn("MEMBER"));
    const response = await GET();
    expect(response.headers.get("location")).toBe("https://app.test/settings?instagram=forbidden");
  });

  it("names a missing configuration in Diagnostics only, never in the URL", async () => {
    vi.stubEnv("META_LOGIN_CONFIG_ID", "config_1");
    vi.stubEnv("META_APP_ID", "");
    vi.stubEnv("FACEBOOK_APP_SECRET", "local-secret");
    vi.stubEnv("ENCRYPTION_KEY", "");
    vi.stubEnv("NEXTAUTH_SECRET", "local-test-secret");
    workspaceContext.mockResolvedValue(signedIn());

    const response = await GET();

    const location = response.headers.get("location")!;
    expect(location).toBe("https://app.test/settings?instagram=misconfigured");
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(1);
    const event = mockPrisma.operationalEvent.create.mock.calls[0][0].data;
    expect(event).toEqual(
      expect.objectContaining({ source: "SYSTEM", level: "ERROR", workspaceId: "workspace_1" })
    );
    expect(event.message).toMatch(/^Instagram connection is not set up: missing /);
    expect(event.message).toContain("META_APP_ID");
    expect(event.message).toContain("ENCRYPTION_KEY");
    // Names only: no value of any variable.
    expect(JSON.stringify(event)).not.toContain("local-secret");
    expect(JSON.stringify(event)).not.toContain("config_1");
  });

  it("sends an owner to Meta's dialog with the login configuration and no scope, as before", async () => {
    unifiedEnv();
    workspaceContext.mockResolvedValue(signedIn("ADMIN"));

    const response = await GET();

    const url = new URL(response.headers.get("location")!);
    expect(`${url.origin}${url.pathname}`).toBe("https://www.facebook.com/dialog/oauth");
    expect(url.searchParams.get("config_id")).toBe("config_1");
    expect(url.searchParams.get("client_id")).toBe("app_1");
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.test/api/instagram/callback");
    expect(url.searchParams.has("scope")).toBe(false);
    expect(url.searchParams.get("state")).toBeTruthy();
    expect(mockPrisma.operationalEvent.create).not.toHaveBeenCalled();
  });
});
