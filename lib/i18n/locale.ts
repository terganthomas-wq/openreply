/**
 * The interface language's cookie: its name, the languages it may hold and
 * the options it is set with. Split from lib/i18n/index.ts so the proxy
 * (proxy.ts, /login?lang=) and the reviewer sign-in (app/login/review-actions.ts)
 * can set it without loading the four catalogs. lib/i18n/index.ts re-exports
 * everything here, so existing imports keep working.
 *
 * Client-safe: no imports.
 */

export const LOCALE_COOKIE = "openreply-locale";
export type Locale = "en" | "zh-TW" | "pt-BR" | "ru" | "de";

export function isLocale(value: unknown): value is Locale {
  return (
    value === "en" ||
    value === "zh-TW" ||
    value === "pt-BR" ||
    value === "ru" ||
    value === "de"
  );
}

/**
 * How the language cookie is stored: for a year, on every path, not
 * readable by scripts, and only over https in production.
 */
export function localeCookieOptions() {
  return {
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
    sameSite: "lax" as const,
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
  };
}
