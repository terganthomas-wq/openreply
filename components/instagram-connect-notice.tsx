"use client";

/**
 * What the Instagram connect came back with, at the top of Settings (B3,
 * Meta submission plan, part B): `?instagram=` from the callback or the
 * connect route (lib/instagram/connect-flow.ts readConnectResult).
 *
 * - connected: "Instagram ist verbunden", each account of this login with
 *   its Facebook Page (B4) and "Neue Kampagne" while it has none, what the
 *   app now does, the accounts that were connected elsewhere, a missing
 *   permission, and that an open "Nachrichten kommen nicht an" ends by
 *   itself.
 * - every failure: a plain sentence, never Meta's text, a variable name or a
 *   `reason=` from an old link; "Noch mal versuchen" opens the checklist
 *   again. Owners and admins read that the details are in Diagnostics,
 *   except in the app review's demo workspace, which has none.
 */

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import FacebookPageLine from "@/components/facebook-page-line";
import type { ConnectionAccount } from "@/components/instagram-connection-section";
import type { StaticMessageKey } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";
import {
  CONNECT_START_URL,
  readConnectResult,
  type ConnectFailureKind,
  type ConnectResult,
} from "@/lib/instagram/connect-flow";
import { messagingSilenceOf } from "@/lib/instagram/messaging-silence-incident";

type Tone = "error" | "warning" | "success";

const TONE_CLASSES: Record<Tone, string> = {
  error: "border-error/20 bg-error/10 text-error",
  warning: "border-warning/20 bg-warning/10 text-warning",
  success: "border-success/20 bg-success/10 text-success",
};

/** The six kinds of a failed connect (lib/instagram/connect-errors.ts). */
export const CONNECT_FAILURE_TEXT = {
  no_account:
    "Meta did not share an Instagram account. Start again and select your Instagram account in the Meta window, and its Facebook Page if it has one. It must be a professional account.",
  permission:
    "Meta did not grant every permission that is needed. Start again and allow all permissions in the Meta window.",
  expired: "The sign-in with Meta expired or was interrupted. Start again.",
  rate_limited: "Meta is not accepting more requests right now. Try again in about an hour.",
  unavailable: "Meta could not be reached. Try again in a few minutes.",
  unknown: "Connecting did not work. Try again. If it fails again, contact support.",
} as const satisfies Record<ConnectFailureKind, StaticMessageKey>;

interface Failure {
  tone: Tone;
  title: StaticMessageKey;
  detail: StaticMessageKey;
  /** "Noch mal versuchen": not where trying again cannot help. */
  retry: boolean;
  /** "Die Details stehen in der Diagnose." for owners and admins. */
  diagnostics: boolean;
}

function failureOf(result: Exclude<ConnectResult, { status: "connected" }>): Failure {
  switch (result.status) {
    case "denied":
      return {
        tone: "warning",
        title: "Instagram connection cancelled",
        detail:
          "You closed the Meta window or did not allow the permissions. Start again and allow all permissions.",
        retry: true,
        diagnostics: false,
      };
    case "invalid":
      return {
        tone: "error",
        title: "Instagram connection expired",
        detail:
          "The sign-in with Meta took longer than 30 minutes or did not come back complete. Start again.",
        retry: true,
        diagnostics: false,
      };
    case "forbidden":
      return {
        tone: "error",
        title: "Not permitted",
        detail: "Only workspace owners and admins can connect an Instagram account.",
        retry: false,
        diagnostics: false,
      };
    case "already_connected":
      return {
        tone: "warning",
        title: "Account already connected",
        detail:
          "That Instagram account is connected to another workspace. Disconnect it there first, or connect a different account.",
        retry: true,
        diagnostics: false,
      };
    case "misconfigured":
      return {
        tone: "error",
        title: "Instagram app not configured",
        detail: "Connecting Instagram is not set up on this server yet.",
        retry: false,
        diagnostics: true,
      };
    case "failed":
      return {
        tone: "error",
        title: "Instagram connection failed",
        detail: CONNECT_FAILURE_TEXT[result.kind],
        retry: true,
        diagnostics: true,
      };
  }
}

export interface ConnectNoticeProps {
  /** The workspace's accounts, as Settings has them. */
  accounts: ConnectionAccount[];
  /** Owner or admin. */
  canManage: boolean;
  /** The app review's demo workspace: it has no Diagnostics. */
  demo: boolean;
}

/** The notice for one result; InstagramConnectNotice reads it from the URL. */
export function ConnectNoticeView({
  result,
  accounts,
  canManage,
  demo,
}: ConnectNoticeProps & { result: ConnectResult }) {
  const { t } = useI18n();

  if (result.status === "connected") {
    const connected = result.accountIds
      .map((id) => accounts.find((account) => account.id === id))
      .filter((account): account is ConnectionAccount => account !== undefined);
    const silent = connected.some((account) => messagingSilenceOf(account));
    return (
      <Notice tone="success" title={t("Instagram is connected")}>
        {connected.length > 0 && (
          <ul className="mt-2 space-y-2">
            {connected.map((account) => (
              <li key={account.id} className="break-words text-foreground">
                <span className="font-semibold">@{account.username}</span>
                <FacebookPageLine account={account} place="notice" />
                {account._count?.automations === 0 && (
                  <Link
                    href="/campaigns/new"
                    className="mt-1 inline-block text-sm font-medium text-accent hover:underline"
                  >
                    {t("New Campaign")}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-foreground">
          {t(
            "You can now create campaigns: comments with your keywords then get a DM, button taps get their answer, and a public reply appears under the comment."
          )}
        </p>
        {result.skipped > 0 && (
          <p className="mt-2 text-foreground">
            {result.skipped === 1
              ? t(
                  "{count} more Instagram account from this login is already connected elsewhere and was not connected again.",
                  { count: result.skipped }
                )
              : t(
                  "{count} more Instagram accounts from this login are already connected elsewhere and were not connected again.",
                  { count: result.skipped }
                )}
          </p>
        )}
        {result.permissionsMissing && (
          <p className="mt-2 font-medium text-warning">
            {t("Meta did not grant every permission. Connect again and allow all permissions.")}
          </p>
        )}
        {silent && (
          <p className="mt-2 text-foreground">
            {t(
              "The warning “Messages not arriving” goes away by itself as soon as a button tap or a DM arrives again."
            )}
          </p>
        )}
      </Notice>
    );
  }

  const failure = failureOf(result);
  return (
    <Notice tone={failure.tone} title={t(failure.title)}>
      <p>{t(failure.detail)}</p>
      {failure.diagnostics && canManage && !demo && (
        <p className="mt-1">{t("The details are in Diagnostics.")}</p>
      )}
      {failure.retry && canManage && (
        <a
          href={CONNECT_START_URL}
          className="mt-3 inline-flex items-center justify-center rounded bg-accent px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-hover"
        >
          {t("Try again")}
        </a>
      )}
    </Notice>
  );
}

/**
 * The `?instagram=` result at the top of Settings, rendered once the page's
 * data is there. Needs a Suspense boundary: useSearchParams in a prerendered
 * client page fails the production build without one.
 */
export function InstagramConnectNotice(props: ConnectNoticeProps) {
  const searchParams = useSearchParams();
  const result = readConnectResult(searchParams);
  if (!result) return null;
  return <ConnectNoticeView result={result} {...props} />;
}

function Notice({
  tone,
  title,
  children,
}: {
  tone: Tone;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div role="status" className={`rounded border p-4 text-sm ${TONE_CLASSES[tone]}`}>
      <p className="font-semibold">{title}</p>
      <div className="mt-1 opacity-90">{children}</div>
    </div>
  );
}
