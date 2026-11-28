/**
 * B5 (Meta submission plan, part B): the words of the e-mail to the owners
 * and admins when someone asks for a person in a DM ("Mensch", "human";
 * sent by lib/ops/handoff-mail.ts). German with "du" when the installation's
 * DEFAULT_LOCALE is de, English otherwise, like the other e-mails. Plain text
 * plus simple HTML of the same content.
 *
 * What it says: who asked (their handle, in the body only, never in the
 * subject), when and on which account; what the product did (paused until
 * when, the tag, whether a confirmation goes out); how to answer and how to
 * resume. Not in it: the person's message, any id, any tracking. The links
 * go to the Inbox and to the paused contacts, never to one contact.
 *
 * Pure: no database, no clock, no environment.
 */

import { PRODUCT_NAME } from "@/lib/brand";
import { PAUSED_UNTIL_RESUMED_MS } from "@/lib/conversation/automation-block";
import {
  formatAlertTime,
  type AlertLocale,
  type EmailContent,
} from "@/lib/ops/connection-alert-email";

export interface HandoffEmailInput {
  locale: AlertLocale;
  /** The business account's handle, without "@". */
  account: string;
  /** The person's handle, without "@", when it is known. */
  person: string | null;
  /** When the person asked. */
  requestedAt: Date;
  /** Until when automated messages to the person are paused (9999-12-31: until resumed). */
  pausedUntil: Date;
  /** The tag the contact got; empty: none. */
  tag: string;
  /** Whether a confirmation goes to the person (the workspace saved a text). */
  confirmation: boolean;
  /** `{NEXTAUTH_URL}`; null when the worker does not know the app's address. */
  appUrl: string | null;
}

interface Copy {
  subject: (account: string) => string;
  greeting: string;
  someone: string;
  lead: (values: { who: string; account: string; date: string; time: string }) => string;
  didTitle: string;
  pausedUntil: (until: string) => string;
  pausedUntilResumed: string;
  tagged: (tag: string) => string;
  confirmationSent: string;
  confirmationNone: string;
  nextTitle: string;
  reply: (url: string | null) => string;
  resume: (url: string | null) => string;
  footer: string;
}

const COPY: Record<AlertLocale, Copy> = {
  de: {
    subject: (account) => `Jemand möchte mit dir persönlich schreiben (${account})`,
    greeting: "Hallo,",
    someone: "Jemand (ohne bekannten Namen)",
    lead: ({ who, account, date, time }) =>
      `${who} hat dir am ${date} um ${time} Uhr auf deinem Instagram-Konto ${account} geschrieben und möchte mit einem Menschen sprechen.`,
    didTitle: `Was ${PRODUCT_NAME} gemacht hat:`,
    pausedUntil: (until) => `Automatische Nachrichten an diese Person sind pausiert bis ${until} Uhr.`,
    pausedUntilResumed: "Automatische Nachrichten an diese Person sind pausiert, bis du sie fortsetzt.",
    tagged: (tag) => `Der Kontakt hat den Tag „${tag}“ bekommen.`,
    confirmationSent: "Die Person bekommt die Bestätigung, die du gespeichert hast.",
    confirmationNone: "Die Person bekommt keine Bestätigung, weil du noch keinen Text dafür gespeichert hast.",
    nextTitle: "So geht es weiter:",
    reply: (url) =>
      url
        ? `Antworte direkt in Instagram oder im Posteingang: ${url}`
        : `Antworte direkt in Instagram oder im Posteingang von ${PRODUCT_NAME}.`,
    resume: (url) =>
      url
        ? `Wenn du fertig bist, setz die Automatik fort: ${url}`
        : `Wenn du fertig bist, setz die Automatik in ${PRODUCT_NAME} unter Kontakte fort.`,
    footer: `Diese E-Mail hat dir ${PRODUCT_NAME} geschickt, weil jemand nach einem Menschen gefragt hat. Pro Person kommt höchstens eine solche E-Mail am Tag.`,
  },
  en: {
    subject: (account) => `Someone asked to talk to a person (${account})`,
    greeting: "Hello,",
    someone: "Someone (no handle known)",
    lead: ({ who, account, date, time }) =>
      `${who} wrote to your Instagram account ${account} on ${date} at ${time} UTC and asked to talk to a person.`,
    didTitle: `What ${PRODUCT_NAME} did:`,
    pausedUntil: (until) => `Automated messages to this person are paused until ${until} UTC.`,
    pausedUntilResumed: "Automated messages to this person are paused until you resume them.",
    tagged: (tag) => `The contact got the tag “${tag}”.`,
    confirmationSent: "The person gets the confirmation you saved.",
    confirmationNone: "The person gets no confirmation, because you have not saved a text for it yet.",
    nextTitle: "Next steps:",
    reply: (url) =>
      url
        ? `Reply right in Instagram or in the Inbox: ${url}`
        : `Reply right in Instagram or in the Inbox of ${PRODUCT_NAME}.`,
    resume: (url) =>
      url
        ? `When you are done, resume the automation: ${url}`
        : `When you are done, resume the automation in ${PRODUCT_NAME} under Contacts.`,
    footer: `${PRODUCT_NAME} sent you this e-mail because someone asked for a person. You get at most one such e-mail per person a day.`,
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

/** `{appUrl}/inbox` and `{appUrl}/contacts?automation=paused`, or null without an app address. */
export function handoffLinks(appUrl: string | null): { inbox: string | null; contacts: string | null } {
  const base = appUrl?.trim().replace(/\/+$/, "");
  if (!base || !/^https?:\/\//.test(base)) return { inbox: null, contacts: null };
  return { inbox: `${base}/inbox`, contacts: `${base}/contacts?automation=paused` };
}

/** The e-mail: subject, plain text and simple HTML. */
export function buildHandoffEmail(input: HandoffEmailInput): EmailContent {
  const copy = COPY[input.locale];
  const account = `@${input.account}`;
  const { date, time } = formatAlertTime(input.requestedAt, input.locale);
  const who = input.person ? `@${input.person}` : copy.someone;
  const lead = copy.lead({ who, account, date, time });
  const until = formatAlertTime(input.pausedUntil, input.locale);
  const did = [
    input.pausedUntil.getTime() >= PAUSED_UNTIL_RESUMED_MS
      ? copy.pausedUntilResumed
      : copy.pausedUntil(`${until.date}, ${until.time}`),
    ...(input.tag.trim() ? [copy.tagged(input.tag.trim())] : []),
    input.confirmation ? copy.confirmationSent : copy.confirmationNone,
  ];
  const links = handoffLinks(input.appUrl);
  const next = [copy.reply(links.inbox), copy.resume(links.contacts)];
  const subject = copy.subject(account);

  const text = [
    copy.greeting,
    "",
    lead,
    "",
    copy.didTitle,
    ...did.map((line) => `- ${line}`),
    "",
    copy.nextTitle,
    ...next.map((line, index) => `${index + 1}. ${line}`),
    "",
    "--",
    copy.footer,
    "",
  ].join("\n");

  const list = (items: string[], tag: "ul" | "ol") =>
    `<${tag} style="margin:0 0 16px;padding-left:20px">${items
      .map((item) => `<li>${escapeHtml(item)}</li>`)
      .join("")}</${tag}>`;
  const paragraph = (value: string, style = "") =>
    `<p style="margin:0 0 16px${style}">${escapeHtml(value)}</p>`;

  const html = [
    "<!doctype html>",
    `<html lang="${input.locale}">`,
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(subject)}</title></head>`,
    '<body style="margin:0;padding:24px 16px;background:#ffffff;color:#18181b;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5">',
    '<div style="max-width:560px;margin:0 auto">',
    paragraph(copy.greeting),
    `<p style="margin:0 0 16px;font-weight:600">${escapeHtml(lead)}</p>`,
    paragraph(copy.didTitle, ";font-weight:600"),
    list(did, "ul"),
    paragraph(copy.nextTitle, ";font-weight:600"),
    list(next, "ol"),
    `<p style="margin:24px 0 0;color:#71717a;font-size:13px">${escapeHtml(copy.footer)}</p>`,
    "</div>",
    "</body>",
    "</html>",
  ].join("\n");

  return { subject, text, html };
}
