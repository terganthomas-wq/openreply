/**
 * proxy.ts: an optimistic check on the session cookie, no database lookup.
 * Unchanged: a protected page without a cookie goes to /login, /login with
 * one goes to the dashboard. B1: /login?ended=1 stays on the login page even
 * with a cookie (a reviewer session that ended). B2: /login?lang=<language>
 * sets the interface language for the whole page and drops the parameter.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { config, proxy } from "../proxy";
import { LOCALE_COOKIE } from "../lib/i18n/locale";

const SESSION = { "__Secure-authjs.session-token": "2b5c3f9e-1111-4222-8333-944455556666" };

function visit(path: string, cookies: Record<string, string> = {}) {
  return proxy(
    new NextRequest(`https://dm.example.test${path}`, {
      headers: {
        cookie: Object.entries(cookies)
          .map(([name, value]) => `${name}=${value}`)
          .join("; "),
      },
    })
  );
}

const location = (response: Response) => response.headers.get("location");
const passes = (response: Response) =>
  response.headers.get("x-middleware-next") === "1" && location(response) === null;

afterEach(() => vi.unstubAllEnvs());

describe("the session check", () => {
  it("sends a protected page without a cookie to the login page", () => {
    expect(location(visit("/settings"))).toBe(
      "https://dm.example.test/login?callbackUrl=%2Fsettings"
    );
    expect(location(visit("/dashboard/x"))).toBe(
      "https://dm.example.test/login?callbackUrl=%2Fdashboard%2Fx"
    );
  });

  it("lets a protected page with any session cookie through", () => {
    expect(passes(visit("/settings", SESSION))).toBe(true);
    expect(passes(visit("/logs", { "authjs.session-token": "x" }))).toBe(true);
    expect(passes(visit("/logs", { "next-auth.session-token": "x" }))).toBe(true);
  });

  it("sends the login page with a cookie to the dashboard", () => {
    expect(location(visit("/login", SESSION))).toBe("https://dm.example.test/dashboard");
  });

  it("keeps /login?ended=1 on the login page with a cookie, so it never loops", () => {
    expect(passes(visit("/login?ended=1", SESSION))).toBe(true);
    expect(passes(visit("/login?ended=1"))).toBe(true);
  });

  it("covers the same pages as before", () => {
    expect(config.matcher).toEqual([
      "/dashboard/:path*",
      "/automations/:path*",
      "/logs/:path*",
      "/settings/:path*",
      "/login",
    ]);
  });
});

describe("/login?lang=", () => {
  it("sets the language cookie and opens /login without the parameter, keeping the others", () => {
    vi.stubEnv("NODE_ENV", "production");
    const response = visit("/login?lang=en&callbackUrl=%2Fcampaigns&ended=1");
    expect(response.status).toBe(307);
    expect(location(response)).toBe(
      "https://dm.example.test/login?callbackUrl=%2Fcampaigns&ended=1"
    );
    const cookie = response.headers.getSetCookie().find((line) => line.startsWith(`${LOCALE_COOKIE}=`));
    expect(cookie).toMatch(/^openreply-locale=en;/);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).toMatch(/Max-Age=31536000/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=lax/i);
    expect(cookie).toMatch(/Secure/);
  });

  it("takes every supported language", () => {
    for (const lang of ["de", "pt-BR", "ru", "zh-TW"]) {
      const cookie = visit(`/login?lang=${lang}`).headers.getSetCookie().join("\n");
      expect(cookie, lang).toContain(`openreply-locale=${lang}`);
    }
  });

  it("ignores an unsupported value", () => {
    for (const lang of ["xx", "en; Path=/", "", "EN"]) {
      const response = visit(`/login?lang=${encodeURIComponent(lang)}`);
      expect(passes(response), lang).toBe(true);
      expect(response.headers.getSetCookie(), lang).toEqual([]);
    }
  });

  it("changes the language before the cookie check, then the login page goes on as before", () => {
    const response = visit("/login?lang=en", SESSION);
    expect(location(response)).toBe("https://dm.example.test/login");
    expect(response.headers.getSetCookie().join("\n")).toContain("openreply-locale=en");
  });

  it("does nothing on other pages", () => {
    const response = visit("/settings?lang=en", SESSION);
    expect(passes(response)).toBe(true);
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});
