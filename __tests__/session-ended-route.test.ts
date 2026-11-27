/**
 * B1 (Meta submission plan, part B, amendment B): a reviewer session that
 * ended leaves its cookie in the browser. /session-ended clears it, and only
 * it: a cookie of the operator's magic-link session is never cleared, and a
 * database error clears nothing. The dashboard layout sends only a reviewer
 * cookie there; any other cookie without a session goes to /login as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockAuth, mockPrisma, layoutCookies } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockPrisma: {
    session: { findUnique: vi.fn() },
    instagramAccount: { findMany: vi.fn() },
    workspaceMember: { findUnique: vi.fn() },
  },
  layoutCookies: { current: new Map<string, string>() },
}));

class Redirect extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}

vi.mock("@/lib/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = layoutCookies.current.get(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirect(url);
  },
  usePathname: () => "/dashboard",
}));
vi.mock("@/lib/i18n/server", async () => {
  const { createI18n } = await import("../lib/i18n");
  return { getI18n: async () => createI18n("en") };
});

import { GET } from "../app/session-ended/route";
import DashboardLayout from "../app/(dashboard)/layout";
import { readReviewLoginConfig } from "../lib/review-login/config";

const NOW = new Date("2026-12-01T10:00:00.000Z");
const SALT = Buffer.alloc(16, 1).toString("base64url");
const HASH = `scrypt:32768:8:1:${SALT}:${Buffer.alloc(32, 2).toString("base64url")}`;
const REVIEW_ENV = {
  REVIEW_LOGIN_EMAIL: "reviewer@example.test",
  REVIEW_LOGIN_PASSWORD_HASH: HASH,
  REVIEW_LOGIN_UNTIL: "2027-02-15",
  NEXTAUTH_SECRET: "a-test-secret-of-some-length",
  ALLOWED_EMAILS: "owner@example.test",
};
const SECURE = "__Secure-authjs.session-token";

function reviewerToken() {
  return `rv1.${readReviewLoginConfig(REVIEW_ENV, NOW)!.tag}.${"a".repeat(43)}`;
}

function request(cookies: Record<string, string>) {
  return new NextRequest("https://dm.example.test/session-ended", {
    headers: {
      cookie: Object.entries(cookies)
        .map(([name, value]) => `${name}=${value}`)
        .join("; "),
    },
  });
}

// The Set-Cookie lines of a response, by cookie name.
function cleared(response: Response): Record<string, string> {
  return Object.fromEntries(
    response.headers.getSetCookie().map((line) => [line.split("=")[0], line])
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  for (const [key, value] of Object.entries(REVIEW_ENV)) vi.stubEnv(key, value);
  mockAuth.mockResolvedValue(null);
  mockPrisma.session.findUnique.mockResolvedValue(null);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("GET /session-ended", () => {
  it("goes back to the dashboard with a valid session and clears nothing", async () => {
    mockAuth.mockResolvedValue({ user: { id: "user_1" } });
    const response = await GET(request({ [SECURE]: reviewerToken() }));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://dm.example.test/dashboard");
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(mockPrisma.session.findUnique).not.toHaveBeenCalled();
  });

  it("clears a reviewer cookie whose row is gone and says the session ended", async () => {
    const response = await GET(request({ [SECURE]: reviewerToken() }));
    expect(response.headers.get("location")).toBe("https://dm.example.test/login?ended=1");
    const lines = cleared(response);
    expect(Object.keys(lines)).toEqual([SECURE]);
    expect(lines[SECURE]).toMatch(/Max-Age=0/);
    expect(lines[SECURE]).toMatch(/Path=\//);
    expect(lines[SECURE]).toMatch(/Secure/);
  });

  it("clears reviewer cookies under every name, Secure on the __Secure- ones", async () => {
    const token = reviewerToken();
    const response = await GET(
      request({
        "authjs.session-token": token,
        [SECURE]: token,
        "next-auth.session-token": token,
        "__Secure-next-auth.session-token": token,
      })
    );
    const lines = cleared(response);
    expect(Object.keys(lines).sort()).toEqual(
      [
        "authjs.session-token",
        SECURE,
        "next-auth.session-token",
        "__Secure-next-auth.session-token",
      ].sort()
    );
    for (const [name, line] of Object.entries(lines)) {
      expect(line, name).toMatch(/Max-Age=0/);
      expect(/Secure/.test(line), name).toBe(name.startsWith("__Secure-"));
    }
  });

  it("clears a reviewer cookie whose row is still there once the sign-in is off or changed", async () => {
    const token = reviewerToken();
    mockPrisma.session.findUnique.mockResolvedValue({ expires: new Date(NOW.getTime() + 3600_000) });

    vi.stubEnv("REVIEW_LOGIN_UNTIL", "2026-11-30");
    expect(Object.keys(cleared(await GET(request({ [SECURE]: token }))))).toEqual([SECURE]);

    vi.stubEnv("REVIEW_LOGIN_UNTIL", "2027-02-15");
    vi.stubEnv("REVIEW_LOGIN_PASSWORD_HASH", HASH.replace(/.$/, "B"));
    expect(Object.keys(cleared(await GET(request({ [SECURE]: token }))))).toEqual([SECURE]);
  });

  it("never clears the cookie of a magic-link session", async () => {
    const response = await GET(
      request({ [SECURE]: "2b5c3f9e-1111-4222-8333-944455556666" })
    );
    expect(response.headers.get("location")).toBe("https://dm.example.test/login?ended=1");
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(mockPrisma.session.findUnique).not.toHaveBeenCalled();
  });

  it("clears nothing and asks to try again while the database cannot be asked", async () => {
    mockPrisma.session.findUnique.mockRejectedValue(new Error("Can't reach database server"));
    const response = await GET(request({ [SECURE]: reviewerToken() }));
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
    const html = await response.text();
    expect(html).toContain("Signing in is not possible right now. Please try again in a few minutes.");
    expect(html).toContain('href="/login?ended=1"');
  });

  it("clears nothing when the reviewer row looks valid although no session came back", async () => {
    mockPrisma.session.findUnique.mockResolvedValue({ expires: new Date(NOW.getTime() + 3600_000) });
    const response = await GET(request({ [SECURE]: reviewerToken() }));
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("says it in the reader's language", async () => {
    mockPrisma.session.findUnique.mockRejectedValue(new Error("down"));
    const response = await GET(
      request({ [SECURE]: reviewerToken(), "openreply-locale": "de" })
    );
    expect(await response.text()).toContain("Die Anmeldung ist gerade nicht möglich.");
  });
});

describe("the dashboard layout without a session", () => {
  async function render() {
    try {
      await DashboardLayout({ children: null });
    } catch (error) {
      if (error instanceof Redirect) return error.url;
      throw error;
    }
    throw new Error("no redirect");
  }

  it("sends a reviewer cookie to /session-ended", async () => {
    layoutCookies.current = new Map([[SECURE, reviewerToken()]]);
    expect(await render()).toBe("/session-ended");
  });

  it("sends any other cookie to /login, as before", async () => {
    layoutCookies.current = new Map([[SECURE, "2b5c3f9e-1111-4222-8333-944455556666"]]);
    expect(await render()).toBe("/login");
    layoutCookies.current = new Map();
    expect(await render()).toBe("/login");
  });
});
