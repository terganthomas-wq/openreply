"use client";

/**
 * The Instagram block of the settings page (B3, Meta submission plan, part
 * B): the status, one row per account and "Instagram verbinden" with its
 * checklist (components/instagram-connect-panel.tsx). Its own component, so
 * the other items that edit the settings page stay clear of these lines.
 *
 * Each account row: the handle; how it stands in plain words (since when it
 * is connected, until when its access holds, whether Instagram's updates
 * reach the app), unless an A1 or A2 notice takes that place; its Facebook
 * Page (B4, components/facebook-page-line.tsx); "Trennen" for owners and
 * admins, with a question that says what goes with the account. In the app
 * review's demo workspace the operator's demo account has no "Trennen"
 * (lib/review-login/demo-account.ts).
 *
 * Reads `?connect=1` (every "Instagram verbinden" and "Neu verbinden" links
 * there): the checklist is open and the section scrolled into view. It
 * needs a Suspense boundary for useSearchParams.
 */

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import type { AccountOption } from "@/components/account-select";
import { ConnectionIncidentNotice } from "@/components/connection-incident";
import FacebookPageLine from "@/components/facebook-page-line";
import InstagramConnectPanel from "@/components/instagram-connect-panel";
import { MessagingSilenceNotice } from "@/components/messaging-silence";
import type { I18n } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";
import { disconnectConfirmText } from "@/lib/instagram/connect-flow";
import { connectionIncidentOf } from "@/lib/instagram/connection-incident";
import { messagingSilenceOf } from "@/lib/instagram/messaging-silence-incident";
import { DEMO_ACCOUNT_LOCKED } from "@/lib/review-login/demo-access";

/** An account as the stats route returns it for Settings. */
export type ConnectionAccount = AccountOption & {
  provider?: "META" | "ZERNIO";
  metaLogin?: "INSTAGRAM" | "UNIFIED";
  tokenExpiresAt: string | null;
  webhookSubscribed: boolean;
  connectedAt?: string | null;
  // A1: set while the worker's check finds the connection lost.
  connectionLostAt?: string | null;
  connectionLostReason?: string | null;
  // A2: set while button taps, DMs and read receipts do not arrive.
  messagingSilentSince?: string | null;
  // B4: the account's Facebook Page (Unified login accounts).
  facebookPageId?: string | null;
  facebookPageName?: string | null;
  facebookPageStatus?: string | null;
  // B3: what "Trennen" deletes with it, and whether a campaign exists.
  _count?: { automations: number; contacts: number };
  // B3: the app review's demo account, which stays connected.
  demoAccount?: boolean;
};

/**
 * The account's state in plain words: "Verbunden seit …" · "Zugang läuft
 * nicht ab" (or "… gültig bis …") · "Empfang von Instagram aktiv". Zernio
 * accounts keep "Connected via Zernio".
 */
export function accountStatusLine(
  account: Pick<ConnectionAccount, "provider" | "connectedAt" | "tokenExpiresAt" | "webhookSubscribed">,
  { t, locale }: Pick<I18n, "t" | "locale">
): string {
  if (account.provider === "ZERNIO") return t("Connected via Zernio");
  const date = (value: string) => new Date(value).toLocaleDateString(locale);
  const parts: string[] = [];
  if (account.connectedAt && !Number.isNaN(Date.parse(account.connectedAt))) {
    parts.push(t("Connected since {date}", { date: date(account.connectedAt) }));
  }
  parts.push(
    account.tokenExpiresAt && !Number.isNaN(Date.parse(account.tokenExpiresAt))
      ? t("Access valid until {date}", { date: date(account.tokenExpiresAt) })
      : t("Access does not expire")
  );
  parts.push(
    account.webhookSubscribed
      ? t("Receiving updates from Instagram")
      : t("Not receiving updates from Instagram yet: reconnect")
  );
  return parts.join(" · ");
}

export default function InstagramConnectionSection({
  accounts,
  canManage,
}: {
  accounts: ConnectionAccount[];
  /** Owner or admin: may connect and disconnect. */
  canManage: boolean;
}) {
  const i18n = useI18n();
  const { t } = i18n;
  const searchParams = useSearchParams();
  const connectRequested = searchParams.get("connect") === "1";
  const sectionRef = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ accountId: string; text: string } | null>(null);

  // The page shows a skeleton until its data is there, so a #hash would find
  // nothing to scroll to: the section scrolls itself once it is rendered.
  useEffect(() => {
    if (connectRequested) sectionRef.current?.scrollIntoView({ block: "start" });
  }, [connectRequested]);

  const connectionLost = accounts.some((account) => connectionIncidentOf(account));
  const messagesMissing = accounts.some((account) => messagingSilenceOf(account));

  async function disconnect(account: ConnectionAccount) {
    // Disconnecting deletes the account's row, and with it its campaigns,
    // contacts, DM logs, link statistics and follower history: the question
    // says so, with the counts (still window.confirm, B3-6).
    const question = disconnectConfirmText(i18n, {
      account: account.username,
      campaigns: account._count?.automations ?? 0,
      contacts: account._count?.contacts ?? 0,
    });
    if (!confirm(question)) return;

    setBusy(account.id);
    setFailure(null);
    let response: Response | null = null;
    try {
      response = await fetch("/api/instagram/disconnect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instagramAccountId: account.id }),
      });
    } catch {
      response = null;
    }
    if (response?.ok) {
      window.location.reload();
      return;
    }
    const payload = (await response?.json().catch(() => null)) as { error?: unknown } | null;
    setFailure({
      accountId: account.id,
      text:
        payload?.error === DEMO_ACCOUNT_LOCKED
          ? t(
              "The demo account stays connected during the review. To test disconnecting, connect your own Instagram account and disconnect that one."
            )
          : t("The account could not be disconnected. Reload the page and try again."),
    });
    setBusy(null);
  }

  return (
    <section ref={sectionRef} className="panel scroll-mt-20 rounded p-4 sm:p-6">
      <h2 className="text-base font-semibold mb-6">{t("Instagram Connection")}</h2>

      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3 py-3 border-b border-border">
          <div>
            <p className="text-sm font-medium text-foreground">{t("Status")}</p>
            <p className="text-xs text-muted mt-0.5">
              {t("Comment webhooks and private replies depend on this connection.")}
            </p>
          </div>
          <span
            className={`shrink-0 px-3 py-1.5 rounded-full text-xs font-medium ${
              connectionLost || messagesMissing
                ? "bg-error/10 text-error"
                : accounts.length > 0
                  ? "bg-success/10 text-success"
                  : "bg-warning/10 text-warning"
            }`}
          >
            {connectionLost
              ? t("Connection lost")
              : messagesMissing
                ? t("Messages not arriving")
                : accounts.length > 0
                  ? t("Connected")
                  : t("Not connected")}
          </span>
        </div>

        <div className="flex items-center justify-between gap-3 py-3 border-b border-border">
          <div>
            <p className="text-sm font-medium text-foreground">{t("Accounts")}</p>
            <p className="text-xs text-muted mt-0.5">
              {t(accounts.length === 1 ? "{count} connected Instagram profile" : "{count} connected Instagram profiles", { count: accounts.length })}
            </p>
          </div>
          <span className="text-sm text-muted">
            {accounts.length > 0 ? t("{count} connected", { count: accounts.length }) : t("None")}
          </span>
        </div>

        <div className="space-y-3 py-3">
          {accounts.length === 0 && (
            <p className="text-sm text-muted">
              {t("Connect an Instagram professional account to launch campaigns.")}
            </p>
          )}
          {accounts.map((account) => {
            const incident = connectionIncidentOf(account);
            // Null while the connection is lost: that notice covers it.
            const silence = messagingSilenceOf(account);
            return (
              <div
                key={account.id}
                className="flex flex-col gap-3 rounded border border-border bg-surface/70 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="break-words text-sm font-semibold text-foreground">
                    @{account.username}
                  </p>
                  {incident ? (
                    // Not the plain status: the worker's check finds the
                    // connection lost (A1).
                    <ConnectionIncidentNotice incident={incident} canManage={canManage} />
                  ) : silence ? (
                    // Nor while button taps, DMs and read receipts do not
                    // arrive (A2).
                    <MessagingSilenceNotice silence={silence} canManage={canManage} />
                  ) : (
                    <p className="mt-1 text-xs text-muted">{accountStatusLine(account, i18n)}</p>
                  )}
                  <FacebookPageLine account={account} />
                  {failure?.accountId === account.id && (
                    <p role="alert" className="mt-2 text-xs text-error">
                      {failure.text}
                    </p>
                  )}
                </div>
                {canManage &&
                  (account.demoAccount ? (
                    <span className="inline-flex shrink-0 items-center justify-center rounded border border-border px-3 py-1.5 text-xs font-medium text-muted">
                      {t("Demo account: stays connected during the review")}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => disconnect(account)}
                      disabled={busy === account.id}
                      className="inline-flex shrink-0 items-center justify-center rounded border border-error/20 px-4 py-2 text-sm font-medium text-error transition-all hover:border-error/40 hover:bg-error/10 disabled:opacity-50"
                    >
                      {busy === account.id ? t("Disconnecting...") : t("Disconnect")}
                    </button>
                  ))}
              </div>
            );
          })}
        </div>
      </div>

      <div className="mt-6 pt-4 border-t border-border">
        <InstagramConnectPanel
          hasAccounts={accounts.length > 0}
          canManage={canManage}
          initiallyOpen={connectRequested || accounts.length === 0}
        />
      </div>
    </section>
  );
}
