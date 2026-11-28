"use client";

/**
 * B5 (Meta submission plan, part B): whether automated messages go to a
 * person, as the Contacts list, a contact's page and the Inbox show it, and
 * the owner's buttons to change it (PATCH /api/contacts?id=). Every action
 * can be undone, so none asks first (the built-in browser suppresses
 * window.confirm anyway). Members see the state, owners and admins change it.
 */

import { useState } from "react";
import {
  pausedUntilResumed,
  type AutomationView,
} from "@/lib/conversation/automation-block";
import type { I18n } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";

export type { AutomationView };

function formatWhen(iso: string, locale: string): string {
  return new Date(iso).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

/** The state in one line: "Mensch gewünscht · pausiert bis …", "Abgemeldet seit …". */
export function automationLabel(
  view: AutomationView,
  { t, locale }: Pick<I18n, "t" | "locale">
): string {
  if (view.state === "stopped") {
    return t("Opted out since {time}", { time: view.since ? formatWhen(view.since, locale) : "—" });
  }
  const until = view.until ?? "";
  const resumed = until !== "" && pausedUntilResumed(until);
  const time = until ? formatWhen(until, locale) : "—";
  if (view.reason === "HUMAN_REQUESTED") {
    return resumed
      ? t("Asked for a person · paused until you resume")
      : t("Asked for a person · paused until {time}", { time });
  }
  if (view.reason === "OWNER_REPLIED") {
    return t("You replied by hand · paused until {time}", { time });
  }
  return resumed ? t("Paused until you resume") : t("Paused until {time}", { time });
}

/** A short badge for a list row: "Mensch", "Pausiert", "Abgemeldet". */
export function automationBadge(view: AutomationView, { t }: Pick<I18n, "t">): string {
  if (view.state === "stopped") return t("Opted out");
  return view.reason === "HUMAN_REQUESTED" ? t("Wants a person") : t("Paused");
}

/**
 * The state as a badge: the short word (the Inbox's list rows), or with
 * `full` the whole line with since or until when (the Contacts list).
 */
export function AutomationBadge({
  view,
  full = false,
}: {
  view: AutomationView | null | undefined;
  full?: boolean;
}) {
  const i18n = useI18n();
  if (!view) return null;
  const stopped = view.state === "stopped";
  const label = automationLabel(view, i18n);
  return (
    <span
      title={label}
      className={`inline-block max-w-full truncate rounded-md border px-2 py-0.5 text-xs font-medium ${
        stopped
          ? "border-error/20 bg-error/10 text-error"
          : "border-warning/20 bg-warning/10 text-warning"
      }`}
    >
      {full ? label : automationBadge(view, i18n)}
    </span>
  );
}

// The pause lengths the owner picks from (hours; null: until resumed).
const PAUSE_CHOICES: { hours: number | null; label: "24 hours" | "72 hours" | "7 days" | "until you resume them" }[] = [
  { hours: 24, label: "24 hours" },
  { hours: 72, label: "72 hours" },
  { hours: 168, label: "7 days" },
  { hours: null, label: "until you resume them" },
];

type Action =
  | { action: "resume" }
  | { action: "pause"; hours: number | null }
  | { action: "lift-stop" }
  | { action: "stop" };

/** Run one owner action; the contact's state afterwards, or null when it failed. */
export async function changeAutomation(
  contactId: string,
  body: Action
): Promise<{ automation: AutomationView | null } | null> {
  try {
    const res = await fetch(`/api/contacts?id=${encodeURIComponent(contactId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = await res.json().catch(() => null);
    if (!res.ok || !payload?.success) return null;
    return { automation: payload.data.automation ?? null };
  } catch {
    return null;
  }
}

const BUTTON =
  "rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:border-border-hover disabled:opacity-50";

/**
 * The owner's buttons for one person: resume a pause, pause, lift an
 * opt-out (with the line that says when), mark as opted out. `compact`
 * shows only resume and mark as opted out (the Inbox banner).
 */
export function AutomationActions({
  contactId,
  view,
  canManage,
  compact = false,
  onChange,
}: {
  contactId: string;
  view: AutomationView | null;
  canManage: boolean;
  compact?: boolean;
  onChange: (view: AutomationView | null) => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!canManage) return null;

  async function run(body: Action) {
    setBusy(true);
    setFailed(false);
    const result = await changeAutomation(contactId, body);
    setBusy(false);
    if (result) onChange(result.automation);
    else setFailed(true);
  }

  const stopped = view?.state === "stopped";
  const paused = view?.state === "paused";
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {paused && (
          <button type="button" disabled={busy} onClick={() => void run({ action: "resume" })} className={BUTTON}>
            {t("Resume automation")}
          </button>
        )}
        {!stopped && !compact && (
          <>
            <span className="text-xs text-muted">{t("Pause automation")}:</span>
            {PAUSE_CHOICES.map((choice) => (
              <button
                key={choice.label}
                type="button"
                disabled={busy}
                onClick={() => void run({ action: "pause", hours: choice.hours })}
                className={BUTTON}
              >
                {t(choice.label)}
              </button>
            ))}
          </>
        )}
        {stopped && !compact && (
          <button type="button" disabled={busy} onClick={() => void run({ action: "lift-stop" })} className={BUTTON}>
            {t("Lift opt-out")}
          </button>
        )}
        {!stopped && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void run({ action: "stop" })}
            className={`${BUTTON} border-error/30 text-error hover:bg-error/10`}
          >
            {t("Mark as opted out")}
          </button>
        )}
      </div>
      {stopped && !compact && (
        <p className="text-xs text-muted">{t("Only lift this if the person wants messages again.")}</p>
      )}
      {!stopped && !compact && (
        <p className="text-xs text-muted">
          {t("Use this when the person asked in their own words not to get messages any more.")}
        </p>
      )}
      {busy && <p className="text-xs text-muted">{t("Saving…")}</p>}
      {failed && (
        <p role="alert" className="text-xs text-error">
          {t("Could not save the change.")}
        </p>
      )}
    </div>
  );
}

/** The card on a contact's page: the state, since or until when and why, and the buttons. */
export function ContactAutomationCard({
  contactId,
  view: initial,
  canManage,
}: {
  contactId: string;
  view: AutomationView | null;
  canManage: boolean;
}) {
  const i18n = useI18n();
  const { t } = i18n;
  const [view, setView] = useState<AutomationView | null>(initial);
  return (
    <section className="panel space-y-3 rounded p-4 sm:p-6">
      <h2 className="text-sm font-semibold">{t("Automated messages")}</h2>
      <p className="text-sm text-foreground">
        {view ? automationLabel(view, i18n) : t("Automated messages run as usual.")}
      </p>
      {view?.state === "stopped" && (
        <p className="text-xs text-muted">{t("Opt-outs stay respected after a reconnect.")}</p>
      )}
      <AutomationActions contactId={contactId} view={view} canManage={canManage} onChange={setView} />
    </section>
  );
}
