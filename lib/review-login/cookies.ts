/**
 * B1: the session cookie the reviewer sign-in sets, and how its token is
 * told apart from Auth.js's own.
 *
 * Auth.js does not export its cookie defaults, so the name and options are
 * copied here; __tests__/review-login-action.test.ts compares them with
 * defaultCookies() of the installed @auth/core (a drift guard). The token is
 * `rv1.<tag>.<43 characters>`: Auth.js looks it up as an opaque value in
 * Session.sessionToken, and its own tokens (crypto.randomUUID()) never start
 * with "rv1.".
 *
 * Client-safe: no imports.
 */

/** Every name a session cookie of this app can have (also proxy.ts). */
export const SESSION_COOKIE_NAMES = [
  "authjs.session-token",
  "__Secure-authjs.session-token",
  "next-auth.session-token",
  "__Secure-next-auth.session-token",
] as const;

export const REVIEW_TOKEN_PREFIX = "rv1.";

/** Whether a session token was issued by the reviewer sign-in. */
export function isReviewToken(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(REVIEW_TOKEN_PREFIX);
}

/** The configuration tag inside a reviewer token, or null for any other value. */
export function reviewTokenTag(value: unknown): string | null {
  if (!isReviewToken(value)) return null;
  const match = /^rv1\.([A-Za-z0-9_-]{16})\.[A-Za-z0-9_-]{43}$/.exec(value);
  return match ? match[1] : null;
}

/**
 * The cookie Auth.js reads the session from on this deployment: the
 * __Secure- name over https (NEXTAUTH_URL), with Auth.js's own options.
 */
export function sessionCookie(baseUrl: string) {
  const secure = baseUrl.startsWith("https://");
  return {
    name: secure ? "__Secure-authjs.session-token" : "authjs.session-token",
    options: {
      httpOnly: true,
      sameSite: "lax" as const,
      path: "/",
      secure,
    },
  };
}
