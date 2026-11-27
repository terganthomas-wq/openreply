/**
 * The words of the e-mail to the installation's operators when an Instagram
 * account is disconnected in the app review's demo workspace (B3, plan S5
 * amendment C; sent by lib/review-login/demo-account.ts): German with "du"
 * when the installation's DEFAULT_LOCALE is de, English otherwise, like the
 * other operator e-mails. Plain text plus simple HTML of the same content.
 *
 * What it says: which account, when, what went with it, that the demo
 * account itself stays connected, and where the details are. The account's
 * handle appears in the body only, never in the subject. No reviewer
 * address, no id, no link.
 *
 * Pure: no database, no clock, no environment.
 */

import { PRODUCT_NAME } from "@/lib/brand";
import {
  formatAlertTime,
  type AlertLocale,
  type EmailContent,
} from "@/lib/ops/connection-alert-email";

export interface DemoDisconnectEmailInput {
  locale: AlertLocale;
  /** The Instagram handle, without "@". */
  username: string;
  campaigns: number;
  contacts: number;
  at: Date;
}

interface Copy {
  subject: string;
  greeting: string;
  lead: (values: { account: string; date: string; time: string }) => string;
  deleted: (values: { campaigns: number; contacts: number }) => string;
  demo: string;
  details: string;
  footer: string;
}

const COPY: Record<AlertLocale, Copy> = {
  de: {
    subject: `${PRODUCT_NAME}: Im Demo-Workspace wurde ein Instagram-Konto getrennt`,
    greeting: "Hallo,",
    lead: ({ account, date, time }) =>
      `im Demo-Workspace für Metas App-Prüfung wurde am ${date} um ${time} Uhr das Instagram-Konto ${account} getrennt.`,
    deleted: ({ campaigns, contacts }) =>
      `Mit ihm wurden auch seine Kampagnen (${campaigns}) und Kontakte (${contacts}) gelöscht, dazu seine DM-Protokolle und Statistiken.`,
    demo: "Das Demo-Konto ist nicht betroffen: Es bleibt während der Prüfung verbunden.",
    details:
      "Die Ereignisse des Demo-Workspaces stehen in deiner Diagnose im Abschnitt „Demo-Workspace (App-Prüfung)“.",
    footer: `Diese E-Mail hat dir ${PRODUCT_NAME} automatisch geschickt, weil im Demo-Workspace ein Konto getrennt wurde.`,
  },
  en: {
    subject: `${PRODUCT_NAME}: an Instagram account was disconnected in the demo workspace`,
    greeting: "Hello,",
    lead: ({ account, date, time }) =>
      `in the demo workspace for Meta's app review, the Instagram account ${account} was disconnected on ${date} at ${time} UTC.`,
    deleted: ({ campaigns, contacts }) =>
      `Its campaigns (${campaigns}) and contacts (${contacts}) were deleted with it, as were its DM logs and statistics.`,
    demo: "The demo account is not affected: it stays connected during the review.",
    details:
      "The demo workspace's events are in your Diagnostics, in the section “Demo workspace (app review)”.",
    footer: `This e-mail was sent to you automatically by ${PRODUCT_NAME} because an account was disconnected in the demo workspace.`,
  },
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The e-mail: subject, plain text and simple HTML. */
export function buildDemoDisconnectEmail(input: DemoDisconnectEmailInput): EmailContent {
  const copy = COPY[input.locale];
  const { date, time } = formatAlertTime(input.at, input.locale);
  const lead = copy.lead({ account: `@${input.username}`, date, time });
  const deleted = copy.deleted({ campaigns: input.campaigns, contacts: input.contacts });

  const text = [
    copy.greeting,
    "",
    lead,
    deleted,
    "",
    copy.demo,
    copy.details,
    "",
    "--",
    copy.footer,
    "",
  ].join("\n");

  const html = [
    "<!doctype html>",
    `<html lang="${input.locale}">`,
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(copy.subject)}</title></head>`,
    '<body style="margin:0;padding:24px 16px;background:#ffffff;color:#18181b;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5">',
    '<div style="max-width:560px;margin:0 auto">',
    `<p style="margin:0 0 16px">${escapeHtml(copy.greeting)}</p>`,
    `<p style="margin:0 0 16px;font-weight:600">${escapeHtml(lead)}</p>`,
    `<p style="margin:0 0 16px">${escapeHtml(deleted)}</p>`,
    `<p style="margin:0 0 16px">${escapeHtml(copy.demo)}</p>`,
    `<p style="margin:0 0 16px">${escapeHtml(copy.details)}</p>`,
    `<p style="margin:24px 0 0;color:#71717a;font-size:13px">${escapeHtml(copy.footer)}</p>`,
    "</div>",
    "</body>",
    "</html>",
  ].join("\n");

  return { subject: copy.subject, text, html };
}
