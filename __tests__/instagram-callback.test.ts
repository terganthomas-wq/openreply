import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, mockExchange, mockQueueAdd } = vi.hoisted(() => ({
  mockPrisma: {
    workspaceMember: { findFirst: vi.fn() },
    instagramAccount: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
    },
    operationalEvent: { create: vi.fn() },
  },
  mockExchange: vi.fn(),
  mockQueueAdd: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
// The reconnect asks the worker for the catch-up of the missed comments.
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: mockQueueAdd }),
  CATCH_UP_JOB_NAME: "process-catch-up",
}));
vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "user" } })),
}));
vi.mock("@/lib/workspace-access", () => ({ canManageWorkspace: () => true }));
vi.mock("@/lib/instagram-accounts", () => ({
  canConnectInstagramAccount: vi.fn(async () => ({ allowed: true })),
}));
vi.mock("@/lib/meta/oauth", () => ({
  verifyOAuthState: () => ({ workspaceId: "workspace", ts: Date.now() }),
  exchangeCodeForToken: mockExchange,
  encryptToken: (value: string) => `enc:${value}`,
}));

import { GET } from "../app/api/instagram/callback/route";
import { canConnectInstagramAccount } from "@/lib/instagram-accounts";

// Meta answered by the request's path (without the API version), so a call
// added to the connect never shifts the answers of the others. Each path
// takes its answers in order and repeats its last one; a function answers
// from the request itself. A path without an answer fails like a broken
// network would.
type Answer = unknown | ((url: URL, init?: RequestInit) => Response | Promise<Response>);
const fetchMock = vi.fn();
let routes: Map<string, Answer[]>;

function answer(path: string, ...answers: Answer[]) {
  routes.set(path, answers);
}
function graphError(code: number, status = 400, subcode?: number) {
  return () =>
    Response.json(
      {
        error: {
          message: "Refused for this test",
          type: "OAuthException",
          code,
          error_subcode: subcode,
          fbtrace_id: "trace",
        },
      },
      { status }
    );
}
function pathOf(url: URL) {
  return url.pathname.replace(/^\/v[\d.]+/, "");
}
function callback() {
  return GET(
    new NextRequest("https://app.test/api/instagram/callback?code=c&state=s")
  );
}
const calls = () =>
  fetchMock.mock.calls.map(([input, init]) => ({
    url: new URL(String(input)),
    init: init as RequestInit | undefined,
  }));
const urls = () => calls().map(({ url }) => url.toString());
const paths = () => calls().map(({ url }) => pathOf(url));

function unifiedEnv() {
  vi.stubEnv("META_LOGIN_CONFIG_ID", "config");
  vi.stubEnv("META_APP_ID", "app");
  vi.stubEnv("FACEBOOK_APP_SECRET", "secret");
  mockExchange.mockResolvedValue({ accessToken: "suat", userId: "" });
}

// One Unified login that granted ig1, with the Page linked to it.
function unifiedLogin({
  expiresAt = 0,
  scopes = ["instagram_basic", "instagram_manage_comments", "instagram_manage_messages", "pages_show_list"],
}: { expiresAt?: number; scopes?: string[] } = {}) {
  unifiedEnv();
  answer("/debug_token", { data: { expires_at: expiresAt, scopes } });
  answer("/me/assigned_instagram_accounts", { data: [{ id: "ig1" }] });
  answer("/me/accounts", {
    data: [{ id: "page_1", name: "Studio Page", instagram_business_account: { id: "ig1" } }],
  });
  answer("/ig1", { id: "ig1", username: "one" });
  answer("/ig1/subscribed_apps", { success: true });
}

function createdData(instagramId: string) {
  const call = mockPrisma.instagramAccount.create.mock.calls.find(
    ([args]) => args.data.instagramId === instagramId
  );
  return call?.[0].data as Record<string, unknown> | undefined;
}
function pageEvents() {
  return mockPrisma.operationalEvent.create.mock.calls
    .map(([args]) => args.data)
    .filter((data) => data.payload?.kind === "facebook-page");
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  routes = new Map();
  fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const queue = routes.get(pathOf(url));
    if (!queue || queue.length === 0) {
      throw new TypeError(`fetch failed: no answer for ${pathOf(url)} in this test`);
    }
    const next = queue.length > 1 ? queue.shift() : queue[0];
    return typeof next === "function"
      ? (next as (url: URL, init?: RequestInit) => Response | Promise<Response>)(url, init)
      : Response.json(next);
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("NEXTAUTH_URL", "https://app.test");
  mockPrisma.workspaceMember.findFirst.mockResolvedValue({ role: "OWNER" });
  mockPrisma.instagramAccount.findUnique.mockResolvedValue(null);
  mockPrisma.instagramAccount.create.mockResolvedValue({ id: "created_row" });
  mockPrisma.operationalEvent.create.mockResolvedValue({});
  mockQueueAdd.mockResolvedValue({ id: "job" });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Instagram OAuth callback", () => {
  it("connects through Instagram Login exactly as before when Unified login is not configured", async () => {
    vi.stubEnv("INSTAGRAM_APP_SECRET", "ig-secret");
    mockExchange.mockResolvedValue({ accessToken: "short", userId: "1" });
    answer("/access_token", { access_token: "long", expires_in: 5184000 });
    answer("/me", { id: "app-scoped", user_id: "ig1", username: "shop" });
    answer("/ig1/subscribed_apps", { success: true });

    const response = await callback();

    expect(response.headers.get("location")).toBe(
      "https://app.test/dashboard?connected=true"
    );
    expect(urls()).toHaveLength(3);
    expect(urls()[0]).toMatch(/^https:\/\/graph\.instagram\.com\/v[\d.]+\/access_token\?/);
    expect(urls()[1]).toMatch(/^https:\/\/graph\.instagram\.com\/v[\d.]+\/me\?/);
    expect(urls()[2]).toMatch(/^https:\/\/graph\.instagram\.com\/v[\d.]+\/ig1\/subscribed_apps$/);
    expect(mockPrisma.instagramAccount.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        instagramId: "ig1",
        accessToken: "enc:long",
        metaLogin: "INSTAGRAM",
        tokenExpiresAt: expect.any(Date),
      }),
    });
    // B4: no Page read, no Page column, no Page event for Instagram Login.
    expect(paths()).not.toContain("/me/accounts");
    expect(Object.keys(createdData("ig1")!).filter((key) => key.startsWith("facebookPage"))).toEqual([]);
    expect(pageEvents()).toEqual([]);
  });

  it("connects every account a Unified login granted, on graph.facebook.com", async () => {
    unifiedEnv();
    answer("/debug_token", { data: { expires_at: 0 } });
    answer("/me/assigned_instagram_accounts", { data: [{ id: "ig1" }, { id: "ig2" }] });
    answer("/me/accounts", { data: [] });
    answer("/ig1", { id: "ig1", username: "one" });
    answer("/ig1/subscribed_apps", { success: true });
    answer("/ig2", { id: "ig2", username: "two" });
    answer("/ig2/subscribed_apps", { success: true });

    const response = await callback();

    expect(response.headers.get("location")).toBe(
      "https://app.test/dashboard?connected=true"
    );
    expect(urls().every((url) => url.startsWith("https://graph.facebook.com/"))).toBe(true);
    expect(paths()).toEqual([
      "/debug_token",
      "/me/assigned_instagram_accounts",
      "/me/accounts",
      "/ig1",
      "/ig1/subscribed_apps",
      "/ig2",
      "/ig2/subscribed_apps",
    ]);
    expect(urls()[0]).toContain("access_token=app%7Csecret");
    expect(urls()[3]).not.toContain("user_id");
    expect(mockPrisma.instagramAccount.create).toHaveBeenCalledTimes(2);
    expect(mockPrisma.instagramAccount.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        instagramId: "ig2",
        username: "two",
        accessToken: "enc:suat",
        metaLogin: "UNIFIED",
        // A token that never expires stores no expiry.
        tokenExpiresAt: null,
        webhookSubscribed: true,
      }),
    });
  });

  it("moves an existing Instagram Login account to Unified login when it reconnects", async () => {
    unifiedLogin({ expiresAt: 1_900_000_000 });
    mockPrisma.instagramAccount.findUnique.mockResolvedValue({ id: "row" });
    mockPrisma.instagramAccount.updateMany.mockResolvedValue({ count: 1 });

    await callback();

    expect(mockPrisma.instagramAccount.updateMany).toHaveBeenCalledWith({
      where: { id: "row", workspaceId: "workspace", provider: "META" },
      data: expect.objectContaining({
        metaLogin: "UNIFIED",
        accessToken: "enc:suat",
        tokenExpiresAt: new Date(1_900_000_000 * 1000),
      }),
    });
  });

  // A1: the reconnect ends a lost-connection incident at once.
  describe("an account whose connection was lost", () => {
    const lostAt = new Date("2026-11-25T16:45:00.000Z");

    it("ends the incident and keeps its start for the catch-up", async () => {
      mockPrisma.instagramAccount.findUnique.mockResolvedValue({
        id: "row",
        workspaceId: "workspace",
        instagramId: "ig1",
        username: "one",
        connectionLostAt: lostAt,
        connectionCheckFailedAt: lostAt,
        connectionCatchUpFrom: null,
      });
      mockPrisma.instagramAccount.updateMany.mockResolvedValue({ count: 1 });
      unifiedLogin();

      const response = await callback();

      expect(response.headers.get("location")).toBe(
        "https://app.test/dashboard?connected=true"
      );
      // First the new token, then the incident, on the same row.
      expect(mockPrisma.instagramAccount.updateMany).toHaveBeenCalledTimes(2);
      expect(mockPrisma.instagramAccount.updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: "row", connectionLostAt: lostAt },
        data: {
          connectionLostAt: null,
          connectionLostReason: null,
          connectionCheckFailedAt: null,
          connectionAlertCount: 0,
          connectionRecoveredAt: expect.any(Date),
          connectionCatchUpFrom: lostAt,
        },
      });
      expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          workspaceId: "workspace",
          source: "SYSTEM",
          level: "INFO",
          payload: expect.objectContaining({
            kind: "connection-back",
            account: "one",
            via: "reconnect",
            lostAt: lostAt.toISOString(),
            catchUpFrom: lostAt.toISOString(),
          }),
        }),
      });
      // A1 catch-up: the worker gets the job, under the id the check and the
      // worker's sweep use too, so it runs once.
      expect(mockQueueAdd).toHaveBeenCalledTimes(1);
      expect(mockQueueAdd).toHaveBeenCalledWith(
        "process-catch-up",
        { accountConnectionId: "row", instagramAccountId: "ig1" },
        {
          jobId: `catchup_row_${lostAt.getTime()}`,
          delay: 0,
          removeOnComplete: true,
          removeOnFail: true,
        }
      );
    });

    it("still connects when the catch-up cannot be queued", async () => {
      mockPrisma.instagramAccount.findUnique.mockResolvedValue({
        id: "row",
        workspaceId: "workspace",
        instagramId: "ig1",
        username: "one",
        connectionLostAt: lostAt,
        connectionCheckFailedAt: lostAt,
        connectionCatchUpFrom: null,
      });
      mockPrisma.instagramAccount.updateMany.mockResolvedValue({ count: 1 });
      mockQueueAdd.mockRejectedValueOnce(new Error("Connection is closed."));
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      unifiedLogin();

      const response = await callback();

      expect(response.headers.get("location")).toBe(
        "https://app.test/dashboard?connected=true"
      );
      // The worker's next sweep asks for it again.
      expect(error).toHaveBeenCalledWith(
        "[Connection check] Could not queue the catch-up:",
        "Connection is closed."
      );
    });

    it("still connects when the incident cannot be ended", async () => {
      mockPrisma.instagramAccount.findUnique
        .mockResolvedValueOnce({ id: "row" })
        .mockRejectedValueOnce(new Error("Connection terminated unexpectedly"));
      mockPrisma.instagramAccount.updateMany.mockResolvedValue({ count: 1 });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      unifiedLogin();

      const response = await callback();

      expect(response.headers.get("location")).toBe(
        "https://app.test/dashboard?connected=true"
      );
      expect(error).toHaveBeenCalledWith(
        "[Instagram Callback] Could not end the connection incident:",
        "Connection terminated unexpectedly"
      );
    });

    it("has nothing to end for a newly connected account", async () => {
      unifiedLogin();
      await callback();
      expect(mockPrisma.instagramAccount.create).toHaveBeenCalledTimes(1);
      expect(mockPrisma.instagramAccount.updateMany).not.toHaveBeenCalled();
      expect(mockQueueAdd).not.toHaveBeenCalled();
    });
  });

  // B2: the app review's demo workspace connects through the same callback.
  // Its token may list an account of another workspace (the operator's live
  // account, if the wrong one is picked in Meta's window): that row is never
  // updated or subscribed from the demo workspace.
  it("never touches another workspace's account from the demo workspace", async () => {
    unifiedEnv();
    const real = await vi.importActual<typeof import("../lib/instagram-accounts")>(
      "../lib/instagram-accounts"
    );
    vi.mocked(canConnectInstagramAccount).mockImplementationOnce(real.canConnectInstagramAccount);
    // The state names the demo workspace ("workspace"); the live account
    // belongs to another one.
    mockPrisma.instagramAccount.findUnique.mockImplementation(async ({ where }) =>
      where.instagramId === "ig_live"
        ? { id: "live_row", workspaceId: "live_workspace", provider: "META" }
        : null
    );
    answer("/debug_token", { data: { expires_at: 0 } });
    answer("/me/assigned_instagram_accounts", { data: [{ id: "ig_live" }] });
    answer("/me/accounts", {
      data: [{ id: "page_live", name: "Live Page", instagram_business_account: { id: "ig_live" } }],
    });
    answer("/ig_live", { id: "ig_live", username: "live" });

    const response = await callback();

    expect(response.headers.get("location")).toBe(
      "https://app.test/settings?instagram=already_connected"
    );
    expect(mockPrisma.instagramAccount.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.instagramAccount.create).not.toHaveBeenCalled();
    expect(paths()).not.toContain("/ig_live/subscribed_apps");
    expect(mockQueueAdd).not.toHaveBeenCalled();
    // Nor does it note the other workspace's Page in Diagnostics.
    expect(pageEvents()).toEqual([]);
  });

  it("explains a Unified login that granted no Instagram account", async () => {
    unifiedEnv();
    answer("/debug_token", { data: { expires_at: 0 } });
    answer("/me/assigned_instagram_accounts", { data: [] });

    const response = await callback();

    expect(response.headers.get("location")).toContain("instagram=failed");
    expect(decodeURIComponent(response.headers.get("location")!)).toContain(
      "business_management"
    );
    expect(mockPrisma.instagramAccount.create).not.toHaveBeenCalled();
  });
});

// B4 (Meta submission plan, part B): the Facebook Page of each account.
describe("the Facebook Page at a connect", () => {
  it("reads the granted Pages once per login, after the assigned accounts, without a Page token", async () => {
    unifiedLogin();
    answer("/me/assigned_instagram_accounts", { data: [{ id: "ig1" }, { id: "ig2" }] });
    answer("/ig2", { id: "ig2", username: "two" });
    answer("/ig2/subscribed_apps", { success: true });

    await callback();

    expect(paths().filter((path) => path === "/me/accounts")).toHaveLength(1);
    expect(paths().slice(0, 3)).toEqual([
      "/debug_token",
      "/me/assigned_instagram_accounts",
      "/me/accounts",
    ]);
    const pages = calls().find(({ url }) => pathOf(url) === "/me/accounts")!;
    expect(pages.url.origin).toBe("https://graph.facebook.com");
    expect(pages.url.searchParams.get("fields")).toBe("id,name,instagram_business_account");
    expect(pages.url.searchParams.get("limit")).toBe("100");
    expect(pages.url.searchParams.has("access_token")).toBe(false);
    expect(new Headers(pages.init?.headers).get("authorization")).toBe("Bearer suat");
  });

  it("stores the linked Page as found, and none for a second account of the same login", async () => {
    unifiedLogin();
    answer("/me/assigned_instagram_accounts", { data: [{ id: "ig1" }, { id: "ig2" }] });
    answer("/ig2", { id: "ig2", username: "two" });
    answer("/ig2/subscribed_apps", { success: true });

    await callback();

    expect(createdData("ig1")).toEqual(
      expect.objectContaining({
        facebookPageId: "page_1",
        facebookPageName: "Studio Page",
        facebookPageStatus: "found",
        facebookPageReadAt: expect.any(Date),
      })
    );
    expect(createdData("ig2")).toEqual(
      expect.objectContaining({
        facebookPageId: null,
        facebookPageName: null,
        facebookPageStatus: "none",
        facebookPageReadAt: expect.any(Date),
      })
    );
  });

  it("stores the Page as granted when Meta refuses the linked-account field", async () => {
    unifiedLogin();
    answer(
      "/me/accounts",
      graphError(100),
      { data: [{ id: "page_b", name: "Zeta" }, { id: "page_a", name: "Alpha" }] }
    );

    await callback();

    const pageReads = calls().filter(({ url }) => pathOf(url) === "/me/accounts");
    expect(pageReads.map(({ url }) => url.searchParams.get("fields"))).toEqual([
      "id,name,instagram_business_account",
      "id,name",
    ]);
    // The first Page by name, named "shared", not "linked".
    expect(createdData("ig1")).toEqual(
      expect.objectContaining({
        facebookPageId: "page_a",
        facebookPageName: "Alpha",
        facebookPageStatus: "granted",
      })
    );
  });

  it.each([
    ["a 500", () => new Response("Bad gateway", { status: 502 })],
    ["a Meta 5xx error", graphError(2, 500)],
    ["a request limit", graphError(4)],
  ])("still connects after %s on the Page read, as failed, to be read again by the worker", async (_name, failure) => {
    unifiedLogin();
    answer("/me/accounts", failure);

    const response = await callback();

    expect(response.headers.get("location")).toBe("https://app.test/dashboard?connected=true");
    const data = createdData("ig1")!;
    expect(data.facebookPageStatus).toBe("failed");
    expect(data.facebookPageReadAt).toBeNull();
    // A failed read clears no Page: the row keeps what it had.
    expect(data).not.toHaveProperty("facebookPageId");
    expect(data).not.toHaveProperty("facebookPageName");
  });

  it("still connects after a network error on the Page read", async () => {
    unifiedLogin();
    routes.delete("/me/accounts");

    const response = await callback();

    expect(response.headers.get("location")).toBe("https://app.test/dashboard?connected=true");
    expect(createdData("ig1")).toEqual(
      expect.objectContaining({ facebookPageStatus: "failed", facebookPageReadAt: null })
    );
  });

  it("stores denied when Meta refuses the Pages for a permission, and still connects", async () => {
    unifiedLogin();
    answer("/me/accounts", graphError(10), graphError(10));

    const response = await callback();

    expect(response.headers.get("location")).toBe("https://app.test/dashboard?connected=true");
    expect(createdData("ig1")).toEqual(
      expect.objectContaining({
        facebookPageId: null,
        facebookPageName: null,
        facebookPageStatus: "denied",
        facebookPageReadAt: expect.any(Date),
      })
    );
  });

  it("records what it found in Diagnostics, with the granted permissions on the server", async () => {
    unifiedLogin({ scopes: ["instagram_basic", "pages_show_list"] });

    await callback();

    expect(pageEvents()).toEqual([
      {
        source: "SYSTEM",
        level: "INFO",
        workspaceId: "workspace",
        message: "@one connected. Facebook Page: Studio Page",
        payload: {
          kind: "facebook-page",
          via: "connect",
          account: "one",
          status: "found",
          page: "Studio Page",
          scopes: ["instagram_basic", "pages_show_list"],
        },
      },
    ]);
  });

  it("warns when a reconnect leaves out the Page the account had", async () => {
    unifiedLogin();
    answer("/me/accounts", { data: [] });
    mockPrisma.instagramAccount.findUnique.mockResolvedValue({
      id: "row",
      facebookPageStatus: "found",
      facebookPageName: "Studio Page",
    });
    mockPrisma.instagramAccount.updateMany.mockResolvedValue({ count: 1 });

    await callback();

    expect(mockPrisma.instagramAccount.updateMany).toHaveBeenCalledWith({
      where: { id: "row", workspaceId: "workspace", provider: "META" },
      data: expect.objectContaining({
        facebookPageId: null,
        facebookPageName: null,
        facebookPageStatus: "none",
      }),
    });
    expect(pageEvents()).toEqual([
      expect.objectContaining({
        level: "WARNING",
        message: "@one connected without a Facebook Page.",
        payload: expect.objectContaining({ status: "none", page: null }),
      }),
    ]);
  });

  it("does not warn for a reconnect that keeps the Page", async () => {
    unifiedLogin();
    mockPrisma.instagramAccount.findUnique.mockResolvedValue({
      id: "row",
      facebookPageStatus: "found",
    });
    mockPrisma.instagramAccount.updateMany.mockResolvedValue({ count: 1 });

    await callback();

    expect(pageEvents()).toEqual([expect.objectContaining({ level: "INFO" })]);
  });

  it("never fails the connect when the Page event cannot be written", async () => {
    unifiedLogin();
    mockPrisma.operationalEvent.create.mockRejectedValue(new Error("Connection terminated"));

    const response = await callback();

    expect(response.headers.get("location")).toBe("https://app.test/dashboard?connected=true");
    expect(mockPrisma.instagramAccount.create).toHaveBeenCalledTimes(1);
  });
});
