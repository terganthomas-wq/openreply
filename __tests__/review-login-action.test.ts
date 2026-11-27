/**
 * B1: the app review sign-in's server action sets the session cookie the
 * way Auth.js would, switches the interface to English and opens the
 * dashboard, never a callbackUrl. A failure sets no cookie and goes back to
 * the login page with a fixed reason. The cookie's name and options are a
 * copy of Auth.js's defaults (not exported by the package); the drift guard
 * compares them with the installed version.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { store, requestHeaders, mockSignIn } = vi.hoisted(() => ({
  store: { set: vi.fn() },
  requestHeaders: { current: new Headers() },
  mockSignIn: vi.fn(),
}));

class Redirect extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}

vi.mock("next/headers", () => ({
  cookies: async () => store,
  headers: async () => requestHeaders.current,
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirect(url);
  },
}));
vi.mock("@/lib/review-login/sign-in", () => ({ signInReviewer: mockSignIn }));

import { defaultCookies } from "../node_modules/@auth/core/lib/utils/cookie.js";
import { reviewerSignIn } from "../app/login/review-actions";
import { LOCALE_COOKIE, localeCookieOptions } from "../lib/i18n/locale";
import { SESSION_COOKIE_NAMES, sessionCookie } from "../lib/review-login/cookies";

const EXPIRES = new Date("2026-12-02T10:00:00.000Z");
const TOKEN = `rv1.${"T".repeat(16)}.${"a".repeat(43)}`;

function form(values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

async function submit(values: Record<string, string> = { email: "r@example.test", password: "pw" }) {
  try {
    await reviewerSignIn(form(values));
  } catch (error) {
    if (error instanceof Redirect) return error.url;
    throw error;
  }
  throw new Error("no redirect");
}

beforeEach(() => {
  vi.clearAllMocks();
  requestHeaders.current = new Headers({ "x-real-ip": "203.0.113.7" });
  mockSignIn.mockResolvedValue({ ok: true, sessionToken: TOKEN, expires: EXPIRES, userId: "u" });
  vi.stubEnv("NEXTAUTH_URL", "https://dm.example.test");
  vi.stubEnv("NODE_ENV", "production");
});
afterEach(() => vi.unstubAllEnvs());

describe("a correct sign-in", () => {
  it("sets Auth.js's secure session cookie with the row's expiry over https", async () => {
    expect(await submit()).toBe("/dashboard");
    expect(store.set).toHaveBeenCalledWith("__Secure-authjs.session-token", TOKEN, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: true,
      expires: EXPIRES,
    });
  });

  it("uses the plain cookie name over http", async () => {
    vi.stubEnv("NEXTAUTH_URL", "http://localhost:3000");
    await submit();
    expect(store.set).toHaveBeenCalledWith("authjs.session-token", TOKEN, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: false,
      expires: EXPIRES,
    });
  });

  it("switches the interface to English with the language switcher's options", async () => {
    await submit();
    expect(store.set).toHaveBeenCalledWith(LOCALE_COOKIE, "en", localeCookieOptions());
    expect(localeCookieOptions()).toEqual({
      path: "/",
      maxAge: 31_536_000,
      sameSite: "lax",
      httpOnly: true,
      secure: true,
    });
    expect(store.set).toHaveBeenCalledTimes(2);
  });

  it("always opens the dashboard, whatever callbackUrl says", async () => {
    expect(
      await submit({ email: "r@example.test", password: "pw", callbackUrl: "https://evil.example" })
    ).toBe("/dashboard");
  });

  it("passes the form's values and x-real-ip only, never x-forwarded-for", async () => {
    requestHeaders.current = new Headers({
      "x-real-ip": "203.0.113.7",
      "x-forwarded-for": "198.51.100.1, 203.0.113.7",
    });
    await submit({ email: "r@example.test", password: "pw" });
    expect(mockSignIn).toHaveBeenCalledExactlyOnceWith({
      email: "r@example.test",
      password: "pw",
      ip: "203.0.113.7",
    });

    requestHeaders.current = new Headers({ "x-forwarded-for": "198.51.100.1" });
    await submit();
    expect(mockSignIn.mock.calls[1][0].ip).toBeNull();
  });
});

describe("a refused sign-in", () => {
  it.each(["off", "invalid", "limited", "unavailable", "blocked"])(
    "goes back to the login page with the reason (%s) and sets no cookie",
    async (reason) => {
      mockSignIn.mockResolvedValue({ ok: false, reason });
      expect(await submit()).toBe(`/login?review=${reason}`);
      expect(store.set).not.toHaveBeenCalled();
    }
  );
});

describe("the cookie Auth.js reads", () => {
  it("has the name and options of the installed @auth/core (drift guard)", () => {
    for (const secure of [true, false]) {
      const ours = sessionCookie(secure ? "https://dm.example.test" : "http://localhost:3000");
      const theirs = defaultCookies(secure).sessionToken;
      expect(ours.name).toBe(theirs.name);
      expect(ours.options).toEqual(theirs.options);
      expect(SESSION_COOKIE_NAMES).toContain(theirs.name);
    }
  });
});
