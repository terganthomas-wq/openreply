/**
 * The words of the reminder e-mails before the app review sign-in ends (B1,
 * plan S4 amendment C; sent by lib/review-login/expiry.ts 14 and 3 days
 * ahead): German with "du" when the installation's DEFAULT_LOCALE is de,
 * English otherwise, like the other operator e-mails
 * (lib/ops/connection-alert-email.ts). Plain text plus simple HTML of the
 * same content.
 *
 * What it says: the last day, what happens after it (Meta's reviewers
 * cannot sign in, and a review that still runs is rejected), and how to set
 * a later date. No address, no password, no hash.
 *
 * Pure: no database, no clock, no environment.
 */

import { PRODUCT_NAME } from "@/lib/brand";
import type { AlertLocale, EmailContent } from "@/lib/ops/connection-alert-email";

export interface ReviewExpiryEmailInput {
  locale: AlertLocale;
  /** The last valid day, YYYY-MM-DD. */
  until: string;
  /** Whole days from today (UTC) to that day: 0 on the day itself. */
  daysLeft: number;
}

interface Copy {
  subject: (date: string) => string;
  greeting: string;
  lead: (date: string, when: string) => string;
  when: (days: number) => string;
  after: string;
  stepsTitle: string;
  steps: [string, string, string];
  done: string;
  footer: string;
}

const COPY: Record<AlertLocale, Copy> = {
  de: {
    subject: (date) => `${PRODUCT_NAME}: Der Prüfer-Login endet am ${date}`,
    greeting: "Hallo,",
    lead: (date, when) =>
      `der Prüfer-Login für Metas App-Prüfung endet am ${date} um 23:59 Uhr UTC, also ${when}.`,
    when: (days) =>
      days <= 0 ? "heute" : days === 1 ? "morgen" : `in ${days} Tagen`,
    after:
      "Danach kommen Metas Prüfer nicht mehr in den Demo-Workspace. Läuft die Prüfung dann noch, lehnt Meta die ganze Einreichung ab.",
    stepsTitle: "So trägst du ein späteres Datum ein:",
    steps: [
      "In meine-zugangsdaten.env bei REVIEW_LOGIN_UNTIL ein späteres Datum eintragen (JJJJ-MM-TT).",
      "Im Ordner openreply: node deploy/make-env.mjs ../zugangsdaten",
      "Den neuen Wert von REVIEW_LOGIN_UNTIL in Vercel eintragen (Production) und neu deployen.",
    ],
    done: "Ist die Prüfung abgeschlossen, lass den Login einfach ablaufen.",
    footer: `Diese E-Mail hat dir ${PRODUCT_NAME} automatisch geschickt, 14 und 3 Tage vor dem Ende des Prüfer-Logins.`,
  },
  en: {
    subject: (date) => `${PRODUCT_NAME}: the app review sign-in ends on ${date}`,
    greeting: "Hello,",
    lead: (date, when) =>
      `The sign-in for Meta's app review ends on ${date} at 23:59 UTC, ${when}.`,
    when: (days) =>
      days <= 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`,
    after:
      "After that, Meta's reviewers can no longer reach the demo workspace. If the review is still running then, Meta rejects the whole submission.",
    stepsTitle: "To set a later date:",
    steps: [
      "In meine-zugangsdaten.env, enter a later date as REVIEW_LOGIN_UNTIL (YYYY-MM-DD).",
      "In the openreply folder: node deploy/make-env.mjs ../zugangsdaten",
      "Enter the new value of REVIEW_LOGIN_UNTIL in Vercel (Production) and redeploy.",
    ],
    done: "Once the review is over, just let the sign-in end.",
    footer: `This e-mail was sent to you automatically by ${PRODUCT_NAME}, 14 and 3 days before the app review sign-in ends.`,
  },
};

/** The last day as the e-mail names it: 15.02.2027 or 15 February 2027. */
export function formatUntil(until: string, locale: AlertLocale): string {
  const [year, month, day] = until.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return locale === "de"
    ? new Intl.DateTimeFormat("de-DE", {
        timeZone: "UTC",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      }).format(date)
    : new Intl.DateTimeFormat("en-GB", {
        timeZone: "UTC",
        day: "numeric",
        month: "long",
        year: "numeric",
      }).format(date);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The reminder: subject, plain text and simple HTML. */
export function buildReviewExpiryEmail(input: ReviewExpiryEmailInput): EmailContent {
  const copy = COPY[input.locale];
  const date = formatUntil(input.until, input.locale);
  const lead = copy.lead(date, copy.when(input.daysLeft));
  const subject = copy.subject(date);

  const text = [
    copy.greeting,
    "",
    lead,
    copy.after,
    "",
    copy.stepsTitle,
    ...copy.steps.map((step, index) => `${index + 1}. ${step}`),
    "",
    copy.done,
    "",
    "--",
    copy.footer,
    "",
  ].join("\n");

  const html = [
    "<!doctype html>",
    `<html lang="${input.locale}">`,
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(subject)}</title></head>`,
    '<body style="margin:0;padding:24px 16px;background:#ffffff;color:#18181b;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5">',
    '<div style="max-width:560px;margin:0 auto">',
    `<p style="margin:0 0 16px">${escapeHtml(copy.greeting)}</p>`,
    `<p style="margin:0 0 16px;font-weight:600">${escapeHtml(lead)}</p>`,
    `<p style="margin:0 0 16px">${escapeHtml(copy.after)}</p>`,
    `<p style="margin:0 0 8px;font-weight:600">${escapeHtml(copy.stepsTitle)}</p>`,
    `<ol style="margin:0 0 16px;padding-left:20px">${copy.steps
      .map((step) => `<li style="margin:0 0 8px;overflow-wrap:anywhere">${escapeHtml(step)}</li>`)
      .join("")}</ol>`,
    `<p style="margin:0 0 16px">${escapeHtml(copy.done)}</p>`,
    `<p style="margin:24px 0 0;color:#71717a;font-size:13px">${escapeHtml(copy.footer)}</p>`,
    "</div>",
    "</body>",
    "</html>",
  ].join("\n");

  return { subject, text, html };
}
