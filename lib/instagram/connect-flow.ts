/**
 * B3 (Meta submission plan, part B): one way into Meta's dialog. Every
 * "Instagram verbinden" and "Neu verbinden" (Settings, the top bar, the
 * Overview, the A1 and A2 banners, the Kommentare page, the alert e-mail's
 * steps) opens Settings with the checklist first; only its "Weiter zu Meta"
 * goes to the route that redirects to Meta. After the callback, Settings
 * says what was connected.
 *
 * Links to either URL stay plain <a>, never next/link: a Link could prefetch
 * the route handler.
 *
 * Client-safe: no database, Meta or queue import.
 */

import type { I18n } from "@/lib/i18n";

/** Every "Instagram verbinden" / "Neu verbinden": Settings with the checklist open. */
export const CONNECT_START_URL = "/settings?connect=1";
/** Only "Weiter zu Meta" links here (the route that redirects to Meta's dialog). */
export const META_LOGIN_URL = "/api/instagram/connect";

/**
 * The permissions every connected account needs. Not business_management:
 * a working system-user token lists none on debug_token (seen 26.11.2026).
 * Not the Page permissions: an account without a Page needs none.
 */
export const REQUIRED_SCOPES = [
  "instagram_basic",
  "instagram_manage_comments",
  "instagram_manage_messages",
] as const;

/** Whether debug_token's list lacks a required permission; unknown (null) is not missing. */
export function lacksRequiredScope(scopes: readonly string[] | null | undefined): boolean {
  if (!scopes) return false;
  return REQUIRED_SCOPES.some((scope) => !scopes.includes(scope));
}

/** At most this many account ids in the success link. */
export const MAX_CONNECTED_IDS = 10;

/**
 * Where a successful connect lands: Settings with the account row ids
 * (opaque cuids, never names), how many granted accounts were not connected
 * and whether a permission is missing.
 */
export function connectedUrl(
  baseUrl: string,
  {
    accountIds,
    skipped,
    permissionsMissing,
  }: { accountIds: readonly string[]; skipped: number; permissionsMissing: boolean }
): string {
  const params = new URLSearchParams({ instagram: "connected" });
  params.set("accounts", accountIds.slice(0, MAX_CONNECTED_IDS).join(","));
  if (skipped > 0) params.set("skipped", String(skipped));
  if (permissionsMissing) params.set("permissions", "missing");
  return `${baseUrl}/settings?${params.toString()}`;
}

/** Why a connect failed, as the callback's `code=` names it (lib/instagram/connect-errors.ts). */
export const CONNECT_FAILURE_KINDS = [
  "no_account",
  "permission",
  "expired",
  "rate_limited",
  "unavailable",
  "unknown",
] as const;
export type ConnectFailureKind = (typeof CONNECT_FAILURE_KINDS)[number];

/** The kind of a `code=` value; anything this version does not know is unknown. */
export function connectFailureKind(code: string | null | undefined): ConnectFailureKind {
  return CONNECT_FAILURE_KINDS.find((kind) => kind === code) ?? "unknown";
}

/** What the callback came back with, read from Settings' URL. */
export type ConnectResult =
  | {
      status: "connected";
      accountIds: string[];
      skipped: number;
      permissionsMissing: boolean;
    }
  | { status: "denied" | "invalid" | "forbidden" | "already_connected" | "misconfigured" }
  | { status: "failed"; kind: ConnectFailureKind };

const SIMPLE_STATUSES = ["denied", "invalid", "forbidden", "already_connected", "misconfigured"] as const;

/**
 * The `?instagram=` result, or null without one. An unknown status, an
 * unknown code and an old `reason=` link all read as a failure of unknown
 * kind; a `reason` is never used.
 */
export function readConnectResult(params: {
  get(name: string): string | null;
}): ConnectResult | null {
  const status = params.get("instagram");
  if (!status) return null;
  if (status === "connected") {
    const accountIds = (params.get("accounts") ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id))
      .slice(0, MAX_CONNECTED_IDS);
    const skipped = Number(params.get("skipped") ?? 0);
    return {
      status,
      accountIds,
      skipped: Number.isInteger(skipped) && skipped > 0 && skipped < 1000 ? skipped : 0,
      permissionsMissing: params.get("permissions") === "missing",
    };
  }
  const simple = SIMPLE_STATUSES.find((value) => value === status);
  if (simple) return { status: simple };
  return { status: "failed", kind: status === "failed" ? connectFailureKind(params.get("code")) : "unknown" };
}

/**
 * The question before "Trennen": what goes with the account, with the
 * counts (B3-6, Developer Policies 1.4: no deception), and that connecting
 * again keeps everything. Deleting the row cascades to the account's
 * campaigns, contacts, DM logs, link clicks and follower history. The
 * counts stand in brackets, so the sentence reads right for 0, 1 or more.
 */
export function disconnectConfirmText(
  { t }: Pick<I18n, "t">,
  { account, campaigns, contacts }: { account: string; campaigns: number; contacts: number }
): string {
  // B5: opt-outs are kept apart from the account's rows (ConversationOptOut).
  return `${t(
    "Disconnect @{account}? This also deletes everything that belongs to the account: its campaigns ({campaigns}), its contacts with their tags and offer history ({contacts}), its DM logs, link statistics and follower history. This cannot be undone. To repair a connection, tap “Connect Instagram” instead: reconnecting keeps everything.",
    { account, campaigns, contacts }
  )} ${t("Opt-outs stay respected after a reconnect.")}`;
}
