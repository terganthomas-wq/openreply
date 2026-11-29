"use client";

/**
 * B5 (Meta submission plan, part B): Settings, "Weg zu einem Menschen und
 * Abmeldung". The hand-off, stop and start words, the confirmation each
 * sends, the tags, how long a hand-off pauses, and what a reply by hand does
 * (GET/PUT /api/workspace/conversation-controls, lib/conversation/controls.ts,
 * lib/conversation/owner-reply.ts).
 *
 * While nothing is saved the card shows the built-in words and the proposed
 * texts in the reader's language, and "only log" for a reply by hand:
 * nothing is sent until the owner saves, and pausing after a reply by hand
 * needs an explicit choice (plan S7 amendment E). Owners and admins save;
 * members read.
 */

import { useEffect, useState } from "react";
import {
  CONFIRMATION_MAX,
  HANDOFF_PAUSE_HOURS_MAX,
  OWNER_REPLY_PAUSE_HOURS_MAX,
  TAG_MAX,
  type ConversationControls,
  type ControlsIssue,
} from "@/lib/conversation/controls";
import {
  fromForm,
  toForm,
  withDefaultTexts,
  type ControlsForm,
} from "@/lib/conversation/controls-form";
import type { I18n } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";

interface Loaded {
  controls: ConversationControls;
  saved: boolean;
  builtIn: ConversationControls;
  canManage: boolean;
  workerReady: boolean;
}

type Issue =
  | ControlsIssue
  | { code: "collision" | "reply_word_collision"; phrase: string; campaign: string };

const FIELD =
  "w-full rounded border border-border bg-surface px-3 py-2 text-sm text-foreground outline-none transition-colors focus:border-accent/40 disabled:opacity-60";
const LABEL = "text-xs font-semibold uppercase tracking-wide text-zinc-500";

/** Why the form could not be saved, in the reader's words. */
export function issueText(issue: Issue | null, { t }: Pick<I18n, "t">): string {
  switch (issue?.code) {
    case "phrases_count":
      return t("Each list needs 1 to 20 words.");
    case "phrase_length":
      return t("A word has at most 40 characters: {phrase}", { phrase: issue.phrase });
    case "phrase_empty":
      return t("A word needs letters or digits: {phrase}", { phrase: issue.phrase });
    case "phrase_twice":
      return t("A word is in two lists: {phrase}", { phrase: issue.phrase });
    case "confirmation_length":
      return t("A confirmation has at most 1000 characters.");
    case "tag_length":
      return t("A tag has at most 100 characters.");
    case "handoff_pause_hours":
      return t("The pause is 1 to 720 hours.");
    case "owner_reply_pause_hours":
      return t("The pause after your own reply is 1 to 168 hours.");
    case "collision":
      return t("“{phrase}” is also a keyword of the campaign “{campaign}”.", {
        phrase: issue.phrase,
        campaign: issue.campaign,
      });
    case "reply_word_collision":
      return t("“{phrase}” is also a reply word of the campaign “{campaign}”.", {
        phrase: issue.phrase,
        campaign: issue.campaign,
      });
    default:
      return t("Could not save the change.");
  }
}

export default function ConversationControlsSettings() {
  const i18n = useI18n();
  const { t } = i18n;
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [form, setForm] = useState<ControlsForm | null>(null);
  const [failed, setFailed] = useState(false);
  const [reloads, setReloads] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [issue, setIssue] = useState<Issue | null | undefined>(undefined);

  useEffect(() => {
    let active = true;
    fetch("/api/workspace/conversation-controls", { cache: "no-store" })
      .then((res) => res.json())
      .then((payload) => {
        if (!active) return;
        if (!payload?.success) {
          setFailed(true);
          return;
        }
        const data = payload.data as Loaded;
        setFailed(false);
        setLoaded(data);
        setForm(toForm(data.saved ? data.controls : data.builtIn));
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [reloads]);

  function change<K extends keyof ControlsForm>(key: K, value: ControlsForm[K]) {
    setForm((current) => (current ? { ...current, [key]: value } : current));
    setSaved(false);
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!form) return;
    setSaving(true);
    setSaved(false);
    setIssue(undefined);
    try {
      const res = await fetch("/api/workspace/conversation-controls", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fromForm(form)),
      });
      const payload = await res.json().catch(() => null);
      if (res.ok && payload?.success) {
        const data = payload.data as Loaded;
        setLoaded(data);
        setForm(toForm(data.controls));
        setSaved(true);
      } else {
        setIssue(payload?.issue ?? null);
      }
    } catch {
      setIssue(null);
    }
    setSaving(false);
  }

  if (failed) {
    return (
      <section className="panel rounded p-4 sm:p-6">
        <h2 className="mb-3 text-base font-semibold">{t("Path to a person and opt-out")}</h2>
        <p className="text-sm text-muted">{t("Could not load the settings.")}</p>
        <button
          type="button"
          onClick={() => setReloads((count) => count + 1)}
          className="mt-3 rounded border border-border px-4 py-2 text-sm text-muted hover:text-foreground"
        >
          {t("Try again")}
        </button>
      </section>
    );
  }
  if (!loaded || !form) {
    return <section className="panel h-40 rounded p-4 sm:p-6" />;
  }

  const readOnly = !loaded.canManage;
  const words = (
    label: string,
    key: "handoffPhrases" | "stopPhrases" | "startPhrases",
    id: string
  ) => (
    <label htmlFor={id} className="block space-y-1">
      <span className={LABEL}>{label}</span>
      <textarea
        id={id}
        rows={3}
        value={form[key]}
        onChange={(event) => change(key, event.target.value)}
        disabled={readOnly}
        className={FIELD}
      />
      <span className="block text-xs text-muted">{t("One per line.")}</span>
    </label>
  );
  const confirmation = (
    key: "handoffConfirmation" | "stopConfirmation" | "startConfirmation",
    id: string
  ) => (
    <label htmlFor={id} className="block space-y-1">
      <span className="text-sm text-foreground">{t("Confirmation to the person (optional)")}</span>
      <textarea
        id={id}
        rows={2}
        maxLength={CONFIRMATION_MAX}
        value={form[key]}
        onChange={(event) => change(key, event.target.value)}
        disabled={readOnly}
        className={FIELD}
      />
    </label>
  );
  const tag = (key: "handoffTag" | "stopTag", id: string) => (
    <label htmlFor={id} className="block space-y-1">
      <span className="text-sm text-foreground">{t("Tag for the contact")}</span>
      <input
        id={id}
        type="text"
        maxLength={TAG_MAX}
        value={form[key]}
        onChange={(event) => change(key, event.target.value)}
        disabled={readOnly}
        className={FIELD}
      />
    </label>
  );

  return (
    <section className="panel rounded p-4 sm:p-6">
      <h2 className="mb-2 text-base font-semibold">{t("Path to a person and opt-out")}</h2>
      <p className="mb-4 text-sm text-muted">
        {t("Only the whole message counts. Case, punctuation and emoji do not matter: \"Mensch!\" counts, \"Mensch, ist das gut!\" does not.")}
      </p>
      {!loaded.workerReady && (
        <p role="status" className="mb-4 rounded border border-warning/20 bg-warning/10 px-3 py-2 text-sm text-warning">
          {t("The running worker does not know this yet; update it first")}
        </p>
      )}

      <form onSubmit={save} className="space-y-6">
        <fieldset className="space-y-3">
          {words(t("Hand-off words"), "handoffPhrases", "controls-handoff")}
          {confirmation("handoffConfirmation", "controls-handoff-confirmation")}
          {tag("handoffTag", "controls-handoff-tag")}
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <label htmlFor="controls-handoff-hours" className="text-foreground">
              {t("Pause automated messages for")}
            </label>
            <input
              id="controls-handoff-hours"
              type="number"
              min={1}
              max={HANDOFF_PAUSE_HOURS_MAX}
              value={form.handoffPauseHours}
              onChange={(event) => change("handoffPauseHours", event.target.value)}
              disabled={readOnly || form.handoffUntilResumed}
              className={`${FIELD} w-24`}
            />
            <span className="text-muted">{t("hours")}</span>
            <label className="flex items-center gap-2 text-foreground">
              <input
                type="checkbox"
                checked={form.handoffUntilResumed}
                onChange={(event) => change("handoffUntilResumed", event.target.checked)}
                disabled={readOnly}
                className="h-4 w-4 accent-accent"
              />
              {t("until you resume them")}
            </label>
          </div>
        </fieldset>

        <fieldset className="space-y-3">
          {words(t("Stop words"), "stopPhrases", "controls-stop")}
          {confirmation("stopConfirmation", "controls-stop-confirmation")}
          {tag("stopTag", "controls-stop-tag")}
          <p className="text-xs text-muted">{t("Opt-outs stay respected after a reconnect.")}</p>
        </fieldset>

        <fieldset className="space-y-3">
          {words(t("Start words"), "startPhrases", "controls-start")}
          {confirmation("startConfirmation", "controls-start-confirmation")}
        </fieldset>

        <fieldset className="space-y-2">
          <legend className={LABEL}>{t("When you reply by hand (in Instagram or in the Inbox)")}</legend>
          <label className="flex flex-wrap items-center gap-2 text-sm text-foreground">
            <input
              type="radio"
              name="controls-owner-reply"
              checked={form.ownerReplyMode === "pause"}
              onChange={() => change("ownerReplyMode", "pause")}
              disabled={readOnly}
              className="h-4 w-4 accent-accent"
            />
            {t("pause automated messages to that person for")}
            <input
              type="number"
              min={1}
              max={OWNER_REPLY_PAUSE_HOURS_MAX}
              aria-label={t("hours")}
              value={form.ownerReplyPauseHours}
              onChange={(event) => change("ownerReplyPauseHours", event.target.value)}
              disabled={readOnly}
              className={`${FIELD} w-24`}
            />
            {t("hours")}
          </label>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input
              type="radio"
              name="controls-owner-reply"
              checked={form.ownerReplyMode === "observe"}
              onChange={() => change("ownerReplyMode", "observe")}
              disabled={readOnly}
              className="h-4 w-4 accent-accent"
            />
            {t("Only log, do not pause yet")}
          </label>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input
              type="radio"
              name="controls-owner-reply"
              checked={form.ownerReplyMode === "off"}
              onChange={() => change("ownerReplyMode", "off")}
              disabled={readOnly}
              className="h-4 w-4 accent-accent"
            />
            {t("Off")}
          </label>
        </fieldset>

        <p className="text-xs text-muted">
          {t("Nothing is sent until you save. An empty field sends no confirmation.")}
        </p>

        {readOnly ? (
          <p className="text-sm text-muted">{t("Only owners and admins can change this.")}</p>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={saving}
              className="rounded bg-accent px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:opacity-50"
            >
              {saving ? t("Saving…") : t("Save changes")}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setForm(withDefaultTexts(form, loaded.builtIn));
                setSaved(false);
              }}
              className="rounded border border-border px-4 py-2 text-sm text-muted hover:text-foreground disabled:opacity-50"
            >
              {t("Use the default texts")}
            </button>
            {saved && <span role="status" className="text-sm text-success">{t("Settings saved.")}</span>}
          </div>
        )}
        {issue !== undefined && (
          <p role="alert" className="text-sm text-error">
            {issueText(issue, i18n)}
          </p>
        )}
      </form>
    </section>
  );
}
