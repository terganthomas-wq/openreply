"use server";

/**
 * S9-A1 (Meta submission plan, part B, Sammel-Stufe): signing out from the
 * sidebar (components/sign-out-button.tsx).
 *
 * Auth.js deletes the database session row through the adapter and clears
 * the session cookie, the cookie even when the delete fails. A reviewer's
 * `rv1.` row goes the same way: the session guard keeps the base adapter's
 * deleteSession (lib/review-login/session-guard.ts). The browser then lands
 * on /login?ended=1, which says that the session has ended; the proxy keeps
 * that page even if a cookie of another name stayed (proxy.ts).
 *
 * It takes no input and acts only on the caller's own session.
 */
import { signOut } from "@/lib/auth";

export async function signOutAction(): Promise<void> {
  await signOut({ redirectTo: "/login?ended=1" });
}
