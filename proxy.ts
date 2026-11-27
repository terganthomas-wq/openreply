import { NextResponse, type NextRequest } from "next/server";
import { isLocale, LOCALE_COOKIE, localeCookieOptions } from "@/lib/i18n/locale";
import { SESSION_COOKIE_NAMES } from "@/lib/review-login/cookies";

const PROTECTED_PREFIXES = ["/dashboard", "/automations", "/logs", "/settings"];

// Only whether a cookie is there: an optimistic check, no database lookup.
// The dashboard layout and every API check the session itself.
function hasSessionCookie(request: NextRequest): boolean {
  return SESSION_COOKIE_NAMES.some((name) => request.cookies.has(name));
}

export function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const isProtected = PROTECTED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
  const isLogin = pathname === "/login";

  // B2: /login?lang=en opens the login page in that language before anyone
  // signs in (the link in the app review's instructions). The cookie makes
  // the whole page follow, the language switcher of the layout included;
  // the other parameters stay. Unsupported values are ignored.
  const lang = isLogin ? request.nextUrl.searchParams.get("lang") : null;
  if (isLocale(lang)) {
    const target = request.nextUrl.clone();
    target.searchParams.delete("lang");
    const response = NextResponse.redirect(target);
    response.cookies.set(LOCALE_COOKIE, lang, localeCookieOptions());
    return response;
  }

  const isAuthenticated = hasSessionCookie(request);

  if (isProtected && !isAuthenticated) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("callbackUrl", pathname);
    return NextResponse.redirect(loginUrl);
  }

  // B1: /login?ended=1 (after a reviewer session ended, app/session-ended)
  // stays on the login page even if a cookie could not be cleared, so it
  // never loops back to the dashboard.
  if (isLogin && isAuthenticated && !request.nextUrl.searchParams.has("ended")) {
    return NextResponse.redirect(new URL("/dashboard", request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/dashboard/:path*",
    "/automations/:path*",
    "/logs/:path*",
    "/settings/:path*",
    "/login",
  ],
};
