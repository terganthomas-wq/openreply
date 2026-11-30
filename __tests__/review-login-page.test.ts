/**
 * B1: the login page shows the app review sign-in only while it is on, with
 * the fields a password manager understands. Its notices come from fixed
 * texts for known values of ?review= and ?ended=1; the query string itself is
 * never put on the page. The magic-link form sends the reviewer address to
 * the password form instead of mailing it a link. At the bottom, with the
 * panel on or off, stand the legal links (S9-A2/A3).
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockSignIn } = vi.hoisted(() => ({ mockSignIn: vi.fn() }));

class Redirect extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}

vi.mock("@/lib/auth", () => ({ EMAIL_PROVIDER_ID: "resend", signIn: mockSignIn }));
vi.mock("@/lib/i18n/server", async () => {
  const { createI18n } = await import("../lib/i18n");
  return { getI18n: async () => createI18n("en") };
});
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirect(url);
  },
}));
vi.mock("../app/login/review-actions", () => ({ reviewerSignIn: async () => {} }));

import LoginPage from "../app/login/page";
import { I18nProvider } from "../lib/i18n/provider";

const SALT = Buffer.alloc(16, 1).toString("base64url");
const HASH = `scrypt:32768:8:1:${SALT}:${Buffer.alloc(32, 2).toString("base64url")}`;

function switchOn() {
  vi.stubEnv("REVIEW_LOGIN_EMAIL", "reviewer@example.test");
  vi.stubEnv("REVIEW_LOGIN_PASSWORD_HASH", HASH);
  vi.stubEnv("REVIEW_LOGIN_UNTIL", new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10));
  vi.stubEnv("NEXTAUTH_SECRET", "a-test-secret-of-some-length");
  vi.stubEnv("ALLOWED_EMAILS", "owner@example.test");
}

async function page(params: Record<string, string> = {}) {
  return (await LoginPage({ searchParams: Promise.resolve(params) })) as ReactElement;
}

async function html(params: Record<string, string> = {}) {
  return renderToStaticMarkup(
    // eslint-disable-next-line react/no-children-prop
    createElement(I18nProvider, { locale: "en", children: await page(params) })
  );
}

// The magic-link form's action, found in the page's element tree.
function magicLinkAction(node: ReactNode): ((data: FormData) => Promise<void>) | null {
  if (!isValidElement(node)) {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = magicLinkAction(child);
        if (found) return found;
      }
    }
    return null;
  }
  const props = node.props as { action?: unknown; children?: ReactNode };
  if (node.type === "form" && typeof props.action === "function" && props.action.name === "sendMagicLink") {
    return props.action as (data: FormData) => Promise<void>;
  }
  return magicLinkAction(props.children);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("REVIEW_LOGIN_EMAIL", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("the app review panel", () => {
  it("is not there while the sign-in is off", async () => {
    vi.stubEnv("REVIEW_LOGIN_EMAIL", "reviewer@example.test");
    const markup = await html();
    expect(markup).not.toContain("App review sign-in");
    expect(markup).not.toContain('type="password"');
  });

  it("is there while it is on, with fields a password manager understands", async () => {
    switchOn();
    const markup = await html();
    expect(markup).toContain("App review sign-in");
    expect(markup).toMatch(/<input[^>]*name="email"[^>]*autoComplete="username"|<input[^>]*autoComplete="username"[^>]*name="email"/i);
    expect(markup).toMatch(/type="password"/);
    expect(markup).toMatch(/autoComplete="current-password"/i);
    expect(markup).toContain("Sign in with password");
  });
});

describe("the notices", () => {
  it.each([
    ["invalid", "The e-mail address or password is wrong."],
    ["limited", "Too many attempts. Please wait 15 minutes and try again."],
    ["off", "Signing in with a password is switched off."],
    ["unavailable", "Signing in is not possible right now. Please try again in a few minutes."],
    ["blocked", "Signing in is not possible right now. Please try again in a few minutes."],
    ["use-password", "This address signs in with a password. Please use the app review sign-in below."],
  ])("say a fixed text for ?review=%s", async (review, text) => {
    expect(await html({ review })).toContain(text);
  });

  it("say that the session ended for ?ended=1", async () => {
    expect(await html({ ended: "1" })).toContain("Your session has ended. Please sign in again.");
  });

  it("never echo the query string", async () => {
    const markup = await html({ review: "<script>alert(1)</script>" });
    expect(markup).not.toContain("alert(1)");
    expect(markup).not.toContain('role="status"');
    expect(await html({ review: "constructor" })).not.toContain('role="status"');
  });
});

describe("the magic link", () => {
  it("is not sent to the reviewer address, which is pointed to the password form", async () => {
    switchOn();
    const action = magicLinkAction(await page());
    expect(action).not.toBeNull();
    const data = new FormData();
    data.set("email", " Reviewer@Example.test ");
    await expect(action!(data)).rejects.toMatchObject({ url: "/login?review=use-password" });
    expect(mockSignIn).not.toHaveBeenCalled();
  });

  it("says the password sign-in is off when it is", async () => {
    vi.stubEnv("REVIEW_LOGIN_EMAIL", "reviewer@example.test");
    const action = magicLinkAction(await page());
    const data = new FormData();
    data.set("email", "reviewer@example.test");
    await expect(action!(data)).rejects.toMatchObject({ url: "/login?review=off" });
    expect(mockSignIn).not.toHaveBeenCalled();
  });

  it("goes out to everyone else as before", async () => {
    switchOn();
    const action = magicLinkAction(await page({ callbackUrl: "/campaigns" }));
    const data = new FormData();
    data.set("email", "owner@example.test");
    await action!(data);
    expect(mockSignIn).toHaveBeenCalledExactlyOnceWith("resend", {
      email: "owner@example.test",
      redirectTo: "/campaigns",
    });
  });
});

// S9-A2/A3: the legal links at the bottom, in place of the based-on note.
describe("the legal links", () => {
  /** The row's links as label and target, and whether any opens a new tab. */
  function legalRow(markup: string) {
    const nav = /<nav aria-label="Legal information"[^>]*>(.*?)<\/nav>/.exec(markup)?.[1];
    expect(nav).toBeDefined();
    return {
      links: [...nav!.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(([, href, label]) => [label, href]),
      newTab: /target=/.test(nav!),
    };
  }

  it.each([
    ["off", false],
    ["on", true],
  ])("stand under everything else with the review panel %s", async (_state, on) => {
    vi.stubEnv("LEGAL_IMPRINT_URL", "");
    vi.stubEnv("HELP_URL", "");
    if (on) switchOn();
    const markup = await html();
    expect(markup.includes("App review sign-in")).toBe(on);
    expect(legalRow(markup)).toEqual({
      links: [
        ["Privacy", "/privacy"],
        ["Terms", "/terms"],
        ["Licences", "/licenses"],
      ],
      newTab: false,
    });
    expect(markup.lastIndexOf("</form>")).toBeLessThan(markup.indexOf('aria-label="Legal information"'));
    expect(markup).not.toMatch(/Based on|OpenReply/);
  });

  it("add the legal notice and help from the variables, read per request, in the same tab", async () => {
    switchOn();
    vi.stubEnv("LEGAL_IMPRINT_URL", "https://example.test/legal-notice");
    vi.stubEnv("HELP_URL", "mailto:help@example.test");
    expect(legalRow(await html())).toEqual({
      links: [
        ["Privacy", "/privacy"],
        ["Terms", "/terms"],
        ["Legal notice", "https://example.test/legal-notice"],
        ["Help", "mailto:help@example.test"],
        ["Licences", "/licenses"],
      ],
      newTab: false,
    });
  });
});
