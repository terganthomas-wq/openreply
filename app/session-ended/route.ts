/**
 * B1 (Meta submission plan, part B): where a browser lands whose reviewer
 * session has ended (switched off, 24 hours over, password or date
 * changed). Auth.js leaves the cookie in the browser (auth() runs without a
 * response here), and /login with any session cookie leads to the
 * dashboard, so the dashboard layout sends such a browser here
 * (app/(dashboard)/layout.tsx). Only a route handler may clear a cookie.
 *
 * - A valid session: back to /dashboard, nothing cleared. A link here never
 *   signs anyone out.
 * - Otherwise each session cookie of the reviewer sign-in (`rv1.`) is looked
 *   up once: a cookie whose row is gone or expired, or whose configuration
 *   no longer holds (sign-in off, other tag), is cleared, then /login?ended=1
 *   says the session ended. Any other cookie (the operator's magic-link
 *   session) is never cleared.
 * - While the database cannot be asked, or a reviewer row looks valid
 *   although no session came back (a passing fault), nothing is cleared and
 *   the page says to try again in a few minutes, with a link to the login.
 */

import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { createI18n, isLocale, LOCALE_COOKIE, resolveLocale } from "@/lib/i18n";
import { readReviewLoginConfig } from "@/lib/review-login/config";
import {
  isReviewToken,
  reviewTokenTag,
  SESSION_COOKIE_NAMES,
} from "@/lib/review-login/cookies";

export const dynamic = "force-dynamic";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// The answer while the session cannot be told apart from a passing fault.
function tryAgainLater(request: NextRequest): Response {
  const saved = request.cookies.get(LOCALE_COOKIE)?.value;
  const { t, locale } = createI18n(
    isLocale(saved) ? saved : resolveLocale(process.env.DEFAULT_LOCALE)
  );
  const message = t("Signing in is not possible right now. Please try again in a few minutes.");
  const link = t("Back to sign in");
  const html = [
    "<!doctype html>",
    `<html lang="${escapeHtml(locale)}">`,
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(message)}</title></head>`,
    '<body style="margin:0;padding:48px 16px;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#18181b;background:#ffffff">',
    '<main style="max-width:420px;margin:0 auto">',
    `<p style="margin:0 0 16px">${escapeHtml(message)}</p>`,
    `<p style="margin:0"><a href="/login?ended=1" style="color:#c2410c">${escapeHtml(link)}</a></p>`,
    "</main>",
    "</body>",
    "</html>",
  ].join("\n");
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export async function GET(request: NextRequest) {
  const session = await auth();
  if (session?.user?.id) {
    return NextResponse.redirect(new URL("/dashboard", request.url));
  }

  const now = Date.now();
  const config = readReviewLoginConfig(process.env, new Date(now));
  const expired: string[] = [];
  let unsure = false;
  for (const name of SESSION_COOKIE_NAMES) {
    const token = request.cookies.get(name)?.value;
    if (!isReviewToken(token)) continue;
    let row: { expires: Date } | null;
    try {
      row = await prisma.session.findUnique({
        where: { sessionToken: token },
        select: { expires: true },
      });
    } catch {
      unsure = true;
      continue;
    }
    const valid =
      row !== null &&
      row.expires.getTime() > now &&
      config !== null &&
      reviewTokenTag(token) === config.tag;
    if (valid) unsure = true;
    else expired.push(name);
  }
  if (unsure) return tryAgainLater(request);

  const response = NextResponse.redirect(new URL("/login?ended=1", request.url));
  for (const name of expired) {
    // A __Secure- cookie is only accepted, also to delete it, with Secure.
    response.cookies.set(name, "", {
      maxAge: 0,
      path: "/",
      ...(name.startsWith("__Secure-") ? { secure: true } : {}),
    });
  }
  return response;
}
