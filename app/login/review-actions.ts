"use server";

/**
 * B1 (Meta submission plan, part B): the app review sign-in's form action.
 *
 * A Server Action is a public POST endpoint: everything it needs is checked
 * in signInReviewer (lib/review-login/sign-in.ts), and Next.js compares the
 * request's Origin with its Host. On success it sets the session cookie
 * (as Auth.js would) and the interface language to English, then opens the
 * dashboard. It always goes to /dashboard and never to a callbackUrl, so it
 * cannot redirect anywhere else. On failure it sets no cookie and goes back
 * to /login?review=<reason>, which the page turns into a fixed notice.
 */

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { getBaseUrl } from "@/lib/env";
import { LOCALE_COOKIE, localeCookieOptions } from "@/lib/i18n/locale";
import { sessionCookie } from "@/lib/review-login/cookies";
import { signInReviewer } from "@/lib/review-login/sign-in";

export async function reviewerSignIn(formData: FormData): Promise<void> {
  const requestHeaders = await headers();
  const result = await signInReviewer({
    email: formData.get("email"),
    password: formData.get("password"),
    // Vercel sets x-real-ip itself; nothing else is trusted for the limit.
    ip: requestHeaders.get("x-real-ip"),
  });
  if (!result.ok) redirect(`/login?review=${result.reason}`);

  const cookieStore = await cookies();
  const cookie = sessionCookie(getBaseUrl());
  cookieStore.set(cookie.name, result.sessionToken, {
    ...cookie.options,
    expires: result.expires,
  });
  // B2: the reviewers see the whole dashboard in English; the language
  // switcher still works.
  cookieStore.set(LOCALE_COOKIE, "en", localeCookieOptions());
  redirect("/dashboard");
}
