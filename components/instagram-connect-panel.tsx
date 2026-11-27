"use client";

/**
 * B3 (Meta submission plan, part B): "Instagram verbinden" in Settings. The
 * button opens a short checklist in place (no modal, no window.confirm);
 * only its "Weiter zu Meta" goes to Meta's dialog. The button says
 * "Instagram verbinden" with or without accounts (plan S5 amendment B): the
 * same steps reconnect an account, which the extra line says.
 *
 * Members get no button, only who can connect: the connect route refuses
 * them anyway.
 */

import { useState } from "react";
import type { StaticMessageKey } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";
import { META_LOGIN_URL } from "@/lib/instagram/connect-flow";

/**
 * What to check before Meta's dialog, in order. The menu path of point 2 is
 * the one in the German Instagram app (26.11.2026).
 */
export const CONNECT_CHECKLIST = [
  "Your Instagram account is a professional account (business or creator).",
  "In the Instagram app, “Allow access to messages” is switched on: Settings and activity → Messages and story replies → Message controls → Connected tools.",
  "In the Meta window, choose your business portfolio. If your account is in several portfolios, connect each one separately.",
  "Then select your Instagram account and the Facebook Page linked to it. Without the Page, Instagram does not pass on button taps and DMs. If your account is not linked to a Page, select only the account.",
  "Allow all permissions that Meta asks for.",
] as const satisfies readonly StaticMessageKey[];

const PRIMARY =
  "inline-flex w-full items-center justify-center rounded bg-accent px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-hover sm:w-auto";
const SECONDARY =
  "inline-flex w-full items-center justify-center rounded border border-border px-4 py-2 text-sm font-medium text-muted transition-colors hover:border-border-hover hover:text-foreground sm:w-auto";

export default function InstagramConnectPanel({
  hasAccounts,
  canManage,
  initiallyOpen,
}: {
  hasAccounts: boolean;
  /** Owner or admin: may connect. */
  canManage: boolean;
  /** Open at first: `?connect=1`, or the workspace has no account yet. */
  initiallyOpen: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(initiallyOpen);

  if (!canManage) {
    return (
      <p className="text-sm text-muted">
        {t("Ask your workspace owner or an admin to connect Instagram.")}
      </p>
    );
  }

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className={PRIMARY}>
        {t("Connect Instagram")}
      </button>
    );
  }

  return (
    <div className="space-y-3 rounded border border-border bg-surface/70 p-4">
      <h3 className="text-sm font-semibold text-foreground">{t("Before you connect")}</h3>
      <ol className="list-decimal space-y-2 pl-5 text-sm text-foreground">
        {CONNECT_CHECKLIST.map((point) => (
          <li key={point} className="break-words">
            {t(point)}
          </li>
        ))}
      </ol>
      {hasAccounts && (
        <p className="text-sm text-muted">
          {t(
            "Reconnecting works the same way and keeps your campaigns, contacts and statistics. You connect another Instagram account the same way."
          )}
        </p>
      )}
      <div className="flex flex-col gap-2 sm:flex-row">
        {/* A plain <a>: next/link could prefetch the route that redirects to Meta. */}
        <a href={META_LOGIN_URL} className={PRIMARY}>
          {t("Continue to Meta")}
        </a>
        <button type="button" onClick={() => setOpen(false)} className={SECONDARY}>
          {t("Cancel")}
        </button>
      </div>
    </div>
  );
}
