/**
 * B1 (Meta submission plan, part B): what the app review's demo workspace
 * cannot use. Diagnostics shows instance-wide data (worker alerts, events of
 * every workspace without one), API & MCP hands out service keys, and team
 * management and Zernio could add people or accounts. Their pages say
 * DEMO_UNAVAILABLE, their APIs answer 403 with it, and the menu leaves the
 * pages out.
 *
 * Keyed on the workspace's reviewDemo flag, which the workspace context
 * already loads (lib/workspace-access.ts): no query. The reviewer's only
 * workspace is the demo workspace, so "the reviewer" and "the demo
 * workspace" are the same, also when the operator signs in as the reviewer
 * to prepare the demo.
 *
 * Client-safe: no imports.
 */

export const DEMO_UNAVAILABLE = "Not available in the demo workspace.";

/**
 * Automatic DMs to comments (private replies) per hour for an account of
 * the demo workspace (plan S4 amendment E). Meta's limit is shared by every
 * account of the app, so a reviewer commenting dozens of times could
 * otherwise pause the live account's DMs. Further comments wait 30 minutes,
 * up to three times, then they are skipped (lib/utils/rate-limiter.ts).
 */
export const DEMO_PRIVATE_REPLIES_PER_HOUR = 10;

/**
 * What a disconnect answers for the demo workspace's demo account (plan S5
 * amendment C, lib/review-login/demo-account.ts): it stays connected during
 * the review.
 */
export const DEMO_ACCOUNT_LOCKED = "demo_account_locked";

/**
 * The demo workspace's demo account among its accounts: the earliest
 * connected, then the smallest id. The operator connects it first, before
 * any reviewer can sign in, and a reconnect keeps connectedAt.
 */
export function demoAccountIdOf(
  accounts: readonly { id: string; connectedAt: Date | string }[]
): string | null {
  let first: { id: string; at: number } | null = null;
  for (const account of accounts) {
    const at = new Date(account.connectedAt).getTime();
    if (Number.isNaN(at)) continue;
    if (!first || at < first.at || (at === first.at && account.id < first.id)) {
      first = { id: account.id, at };
    }
  }
  return first?.id ?? null;
}

/** Whether the signed-in context is the app review's demo workspace. */
export function isReviewDemo(
  context: { workspace?: { reviewDemo?: boolean | null } | null } | null | undefined
): boolean {
  return context?.workspace?.reviewDemo === true;
}

/** The 403 of an API the demo workspace cannot use. */
export function demoUnavailableResponse(): Response {
  return Response.json(
    { success: false, error: DEMO_UNAVAILABLE },
    { status: 403, headers: { "Cache-Control": "no-store" } }
  );
}
