/**
 * B4 (Meta submission plan, part B): the Facebook Page of an Instagram
 * account, read with pages_show_list.
 *
 * Meta passes on the messaging webhooks of an Instagram account linked to a
 * Facebook Page (button taps, DMs, read receipts) only while the app also has
 * that Page; without it comments still arrive and nothing after the first DM
 * does (25./26.11.2026). The callback reads the Pages the login granted
 * (`GET /me/accounts`, lib/meta/client.ts getGrantedFacebookPages) and the
 * worker reads them again at most once a day
 * (lib/instagram/facebook-page-check.ts). This module decides what one read
 * says about one account, what gets stored, and how Settings, the connect
 * notice and Diagnostics name it.
 *
 * Client-safe: no database, queue or Meta import (types only).
 */

import type { I18n } from "@/lib/i18n";
import type { GrantedFacebookPages } from "@/lib/meta/client";

/**
 * The outcome of a read, as InstagramAccount.facebookPageStatus stores it:
 * - found: a granted Page is the one Instagram links to the account;
 * - granted: Meta hides the link, and the first granted Page (by name) is
 *   shown as "shared", not as "linked";
 * - none: no granted Page belongs to the account (an empty list is
 *   ambiguous: the account may have no Page, or its Page was not selected);
 * - denied: Meta refused the read for a permission (10, 200–299);
 * - failed: anything else (a request limit, a token error, 100, 5xx, the
 *   network, a timeout, a read cut off at its page cap): read again later.
 */
export const FACEBOOK_PAGE_STATUSES = ["found", "granted", "none", "denied", "failed"] as const;
export type FacebookPageStatus = (typeof FACEBOOK_PAGE_STATUSES)[number];

export function isFacebookPageStatus(value: unknown): value is FacebookPageStatus {
  return FACEBOOK_PAGE_STATUSES.some((status) => status === value);
}

/** Found or granted: the account has a Page the app can see. */
export function hasFacebookPage(status: unknown): boolean {
  return status === "found" || status === "granted";
}

/** What one read says about one account. */
export interface PageOutcome {
  status: FacebookPageStatus;
  /** The Page, for found and granted; null otherwise. */
  page: { id: string; name: string } | null;
}

/** The account's Page in one read of the granted Pages. */
export function facebookPageFor(
  read: GrantedFacebookPages,
  instagramId: string
): PageOutcome {
  if (read.linkReadable) {
    const linked = read.pages.find((page) => page.instagramAccountId === instagramId);
    if (linked) return { status: "found", page: { id: linked.id, name: linked.name } };
    // Never a false "missing" for an agency with more Pages than one read
    // holds: the account's Page may be among the rest.
    return { status: read.complete ? "none" : "failed", page: null };
  }
  if (read.pages.length === 0) {
    return { status: read.complete ? "none" : "failed", page: null };
  }
  const [first] = [...read.pages].sort(
    (a, b) => a.name.localeCompare(b.name, "en") || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
  return { status: "granted", page: { id: first.id, name: first.name } };
}

/** The Page columns of an InstagramAccount row. */
export interface FacebookPageColumns {
  facebookPageId?: string | null;
  facebookPageName?: string | null;
  facebookPageStatus?: string | null;
  facebookPageReadAt?: Date | null;
}

/**
 * What a connect writes (app/api/instagram/callback/route.ts). A fresh
 * choice in Meta's dialog replaces the Page: found and granted store it,
 * none and denied clear it. A failed read keeps what was there and leaves
 * the time empty, so the worker reads again at its next sweep.
 */
export function facebookPageConnectData(
  outcome: PageOutcome,
  now: Date
): FacebookPageColumns {
  switch (outcome.status) {
    case "found":
    case "granted":
      return {
        facebookPageId: outcome.page?.id ?? null,
        facebookPageName: outcome.page?.name ?? null,
        facebookPageStatus: outcome.status,
        facebookPageReadAt: now,
      };
    case "none":
    case "denied":
      return {
        facebookPageId: null,
        facebookPageName: null,
        facebookPageStatus: outcome.status,
        facebookPageReadAt: now,
      };
    case "failed":
      return { facebookPageStatus: "failed", facebookPageReadAt: null };
  }
}

/**
 * What the daily read writes (lib/instagram/facebook-page-check.ts). Unlike
 * a connect it keeps a Page it no longer finds, so Settings can say that
 * this Page is no longer shared.
 */
export function facebookPageCheckData(
  outcome: PageOutcome,
  now: Date
): FacebookPageColumns {
  if (hasFacebookPage(outcome.status) && outcome.page) {
    return {
      facebookPageId: outcome.page.id,
      facebookPageName: outcome.page.name,
      facebookPageStatus: outcome.status,
      facebookPageReadAt: now,
    };
  }
  return { facebookPageStatus: outcome.status, facebookPageReadAt: now };
}

/** The fields of an account (a row, or its JSON from the stats route) the line is made of. */
export interface FacebookPageFields {
  provider?: string | null;
  metaLogin?: string | null;
  facebookPageId?: string | null;
  facebookPageName?: string | null;
  facebookPageStatus?: string | null;
}

/** The Page on Facebook. */
export function facebookPageUrl(pageId: string): string {
  return `https://www.facebook.com/${encodeURIComponent(pageId)}`;
}

export type PageLineTone = "normal" | "warning" | "muted";

/** The account's Page as Settings and the connect notice show it. */
export interface PageLine {
  status: FacebookPageStatus;
  /** The line in the reader's language. */
  text: string;
  /** For found: the Page on Facebook, opened in a new tab. */
  href: string | null;
  tone: PageLineTone;
  /** Under the line for none: when to reconnect, worded for an account that may have no Page. */
  hint: string | null;
}

/**
 * The account's Page line, or null: Instagram Login and Zernio accounts have
 * none, and neither has an account never read (connected before B4, until
 * the worker's first read). `place` "notice" shows "no Page shared" as a
 * warning; in the account row it stays muted, because an account without a
 * Page needs none.
 */
export function facebookPageLine(
  account: FacebookPageFields,
  { t }: Pick<I18n, "t">,
  { place = "row" }: { place?: "row" | "notice" } = {}
): PageLine | null {
  if (account.provider === "ZERNIO" || account.metaLogin !== "UNIFIED") return null;
  const status = account.facebookPageStatus;
  if (!isFacebookPageStatus(status)) return null;
  const name = account.facebookPageName || null;
  const noneHint = t(
    "If this Instagram account is linked to a Facebook Page, connect again and select that Page too. Otherwise button taps and DMs do not arrive."
  );
  switch (status) {
    case "found":
      if (!name) return null;
      return {
        status,
        text: t("Facebook Page: {page}", { page: name }),
        href: account.facebookPageId ? facebookPageUrl(account.facebookPageId) : null,
        tone: "normal",
        hint: null,
      };
    case "granted":
      if (!name) return null;
      return {
        status,
        text: t("Shared Facebook Page: {page}", { page: name }),
        href: null,
        tone: "normal",
        hint: null,
      };
    case "none":
      // A name is left only by the daily read: the Page was there before.
      return name
        ? {
            status,
            text: t("The Facebook Page “{page}” is no longer shared.", { page: name }),
            href: null,
            tone: "warning",
            hint: noneHint,
          }
        : {
            status,
            text: t("No Facebook Page shared"),
            href: null,
            tone: place === "notice" ? "warning" : "muted",
            hint: noneHint,
          };
    case "denied":
      return {
        status,
        text: t("Your Facebook Pages cannot be read. Connect again and allow all permissions."),
        href: null,
        tone: "warning",
        hint: null,
      };
    case "failed":
      return name
        ? {
            status,
            text: t("Facebook Page: {page} (could not be checked last time)", { page: name }),
            href: null,
            tone: "muted",
            hint: null,
          }
        : {
            status,
            text: t(
              "The Facebook Page could not be checked just now. It is checked again automatically."
            ),
            href: null,
            tone: "muted",
            hint: null,
          };
  }
}

/** What Diagnostics needs of a Page event (lib/ops/event-details.ts). */
export interface FacebookPageEventValues {
  /** At a connect, or at the worker's daily read. */
  via: "connect" | "check";
  account: string | null;
  status: FacebookPageStatus;
  page: string | null;
}

/**
 * A Page event in the reader's language, or null for one this version does
 * not word (Diagnostics then shows its stored English message).
 */
export function facebookPageEventText(
  { t }: Pick<I18n, "t">,
  { via, account, status, page }: FacebookPageEventValues
): string | null {
  if (!account) return null;
  if (via === "connect") {
    if (hasFacebookPage(status)) {
      return page ? t("@{account} connected. Facebook Page: {page}", { account, page }) : null;
    }
    return status === "none"
      ? t("@{account} connected without a Facebook Page.", { account })
      : t("@{account} connected. Its Facebook Page could not be read.", { account });
  }
  switch (status) {
    case "found":
    case "granted":
      return page ? t("Facebook Page of @{account}: {page}", { account, page }) : null;
    case "none":
      return t(
        "No Facebook Page is shared for @{account} any more. If the account is linked to a Page, reconnect and select it too.",
        { account }
      );
    case "denied":
      return t(
        "The Facebook Pages of @{account} can no longer be read. Reconnect and allow all permissions.",
        { account }
      );
    case "failed":
      return null;
  }
}
