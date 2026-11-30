/**
 * The words of the service alarm (S9-D1, lib/ops/service-alarm.ts): the
 * e-mail to the operators when the DM server stops answering, its reminder
 * every 12 hours, the all-clear, and the e-mail when the queue (Redis)
 * itself does not answer. German with "du" when DEFAULT_LOCALE is de,
 * English otherwise, like the other operator e-mails
 * (lib/ops/connection-alert-email.ts). Plain text plus simple HTML of the
 * same content.
 *
 * What it says: what is not right and since when (Europe/Berlin time in
 * German, UTC in English), what that means, what to do, and a link to
 * Diagnostics. Never a host, an IP address, an error text, a name or an
 * Instagram id, so the alarm adds no personal data to what the mail service
 * sees. The e-mail about Redis names no time at all: every instance of the
 * web app must build the same text, so the mail service takes a repeat for
 * the same request.
 *
 * Pure: no database, no clock, no environment.
 */

import { PRODUCT_NAME } from "@/lib/brand";
import {
  formatAlertTime,
  type AlertLocale,
  type EmailContent,
} from "@/lib/ops/connection-alert-email";

/** The alert, its reminder, the all-clear, or the e-mail when Redis is away. */
export type ServiceAlarmMail = "alert" | "reminder" | "all-clear" | "redis-down";
/** What can count as down: the worker, its queue, the database. */
export type ServiceSignal = "worker" | "queue" | "database";

export interface ServiceAlarmEmailInput {
  locale: AlertLocale;
  mail: ServiceAlarmMail;
  /** When the incident began (alert, reminder, all-clear). */
  since?: Date;
  /** What counts as down now, each with since when (alert, reminder). */
  signals?: { signal: ServiceSignal; since: Date }[];
  /** When the all-clear found everything answering again. */
  endedAt?: Date;
  /** `{NEXTAUTH_URL}/diagnostics`; null without the app's address. */
  diagnosticsUrl: string | null;
}

/** A moment as the e-mail names it (formatAlertTime). */
type When = { date: string; time: string };

interface Copy {
  subject: Record<ServiceAlarmMail, string>;
  greeting: string;
  lead: (since: When) => string;
  reminderLead: (since: When) => string;
  signalsTitle: string;
  signal: Record<ServiceSignal, (since: When) => string>;
  meaningTitle: string;
  meaning: string[];
  todoTitle: string;
  todo: [string, string];
  diagnostics: (url: string | null) => string;
  openDiagnostics: string;
  allClearLead: (since: When, ended: When) => string;
  allClearMeaning: string;
  redisLead: string;
  redisMeaning: string[];
  redisNoAllClear: string;
  footer: Record<ServiceAlarmMail, string>;
}

const COPY: Record<AlertLocale, Copy> = {
  de: {
    subject: {
      alert: `${PRODUCT_NAME}: Der DM-Server antwortet nicht`,
      reminder: `Erinnerung: ${PRODUCT_NAME}: Der DM-Server antwortet nicht`,
      "all-clear": `${PRODUCT_NAME}: Der DM-Server antwortet wieder`,
      "redis-down": `${PRODUCT_NAME}: Die Warteschlange des DM-Servers antwortet nicht`,
    },
    greeting: "Hallo,",
    lead: ({ date, time }) =>
      `der DM-Server von ${PRODUCT_NAME} arbeitet seit dem ${date} um ${time} Uhr nicht richtig.`,
    reminderLead: ({ date, time }) =>
      `das ist die Erinnerung: Der DM-Server von ${PRODUCT_NAME} arbeitet seit dem ${date} um ${time} Uhr nicht richtig.`,
    signalsTitle: "Was nicht stimmt:",
    signal: {
      worker: ({ date, time }) => `Der DM-Server meldet sich nicht mehr, seit dem ${date} um ${time} Uhr.`,
      queue: ({ date, time }) =>
        `Seine Warteschlange steht still: Aufträge warten, aber keiner läuft, seit dem ${date} um ${time} Uhr.`,
      database: ({ date, time }) => `Die Datenbank antwortet nicht, seit dem ${date} um ${time} Uhr.`,
    },
    meaningTitle: "Was das heißt:",
    meaning: [
      "Gerade gehen keine DMs raus. Neue Kommentare, Button-Tipps und DMs warten in der Warteschlange.",
      "Läuft der Server wieder, beantwortet er Kommentare innerhalb ihrer 7 Tage und Button-Tipps innerhalb von 24 Stunden noch.",
      "Die Kommentar-Suche findet danach außerdem Kommentare der letzten 72 Stunden.",
    ],
    todoTitle: "Was du tust:",
    todo: [
      "Sag Claude Bescheid, oder wer sonst deinen Server betreut.",
      "Im Betriebshandbuch steht im Abschnitt „Alarm, wenn der DM-Server nicht antwortet“, was zu prüfen ist.",
    ],
    diagnostics: (url) =>
      url ? `Wie es steht, zeigt die Diagnose: ${url}` : `Wie es steht, zeigt die Diagnose in ${PRODUCT_NAME}.`,
    openDiagnostics: "Diagnose öffnen",
    allClearLead: (since, ended) =>
      `der DM-Server von ${PRODUCT_NAME} arbeitet wieder. Die Störung begann am ${since.date} um ${since.time} Uhr und war am ${ended.date} um ${ended.time} Uhr vorbei.`,
    allClearMeaning:
      "Er arbeitet jetzt ab, was in der Warteschlange wartet. Kommentare innerhalb ihrer 7 Tage und Button-Tipps innerhalb von 24 Stunden beantwortet er noch, und die Kommentar-Suche findet Kommentare der letzten 72 Stunden.",
    redisLead: `die Warteschlange (Redis) von ${PRODUCT_NAME} antwortet nicht.`,
    redisMeaning: [
      `Solange sie fehlt, nimmt ${PRODUCT_NAME} keine Kommentare, Button-Tipps und DMs an, und der DM-Server schickt keine DMs.`,
      "Meta liefert seine Meldungen nach einem Fehler noch eine Weile erneut. Die Kommentar-Suche findet danach Kommentare der letzten 72 Stunden.",
    ],
    redisNoAllClear:
      "In diesem Fall kommt keine Entwarnung. Lädt die Diagnose wieder, antwortet auch die Warteschlange wieder.",
    footer: {
      alert: `Diese E-Mail hat dir ${PRODUCT_NAME} automatisch geschickt. Solange die Störung dauert, kommt alle 12 Stunden eine Erinnerung, danach eine Entwarnung.`,
      reminder: `Diese E-Mail hat dir ${PRODUCT_NAME} automatisch geschickt. Solange die Störung dauert, kommt alle 12 Stunden eine Erinnerung, danach eine Entwarnung.`,
      "all-clear": `Diese E-Mail hat dir ${PRODUCT_NAME} automatisch geschickt, als Entwarnung zur Alarm-Mail.`,
      "redis-down": `Diese E-Mail hat dir ${PRODUCT_NAME} automatisch geschickt. Solange es dauert, kommt sie höchstens alle 12 Stunden.`,
    },
  },
  en: {
    subject: {
      alert: `${PRODUCT_NAME}: the DM server is not answering`,
      reminder: `Reminder: ${PRODUCT_NAME}: the DM server is not answering`,
      "all-clear": `${PRODUCT_NAME}: the DM server is answering again`,
      "redis-down": `${PRODUCT_NAME}: the DM server's queue is not answering`,
    },
    greeting: "Hello,",
    lead: ({ date, time }) =>
      `${PRODUCT_NAME}'s DM server has not been working properly since ${date}, ${time} UTC.`,
    reminderLead: ({ date, time }) =>
      `This is the reminder: ${PRODUCT_NAME}'s DM server has not been working properly since ${date}, ${time} UTC.`,
    signalsTitle: "What is wrong:",
    signal: {
      worker: ({ date, time }) => `The DM server has not reported since ${date}, ${time} UTC.`,
      queue: ({ date, time }) =>
        `Its queue stands still: jobs are waiting, but none runs, since ${date}, ${time} UTC.`,
      database: ({ date, time }) => `The database does not answer, since ${date}, ${time} UTC.`,
    },
    meaningTitle: "What this means:",
    meaning: [
      "No DMs go out right now. New comments, button taps and DMs wait in the queue.",
      "Once the server runs again, it still answers comments within their 7 days and button taps within 24 hours.",
      "The comment sweep then also finds comments of the last 72 hours.",
    ],
    todoTitle: "What to do:",
    todo: [
      "Tell Claude, or whoever looks after your server.",
      "The operations handbook says what to check, in the section on the service alarm (docs/service-alarm.md).",
    ],
    diagnostics: (url) =>
      url ? `Diagnostics shows where it stands: ${url}` : `Diagnostics in ${PRODUCT_NAME} shows where it stands.`,
    openDiagnostics: "Open Diagnostics",
    allClearLead: (since, ended) =>
      `${PRODUCT_NAME}'s DM server is working again. The outage began on ${since.date}, ${since.time} UTC and was over on ${ended.date}, ${ended.time} UTC.`,
    allClearMeaning:
      "It now works through what waits in the queue. It still answers comments within their 7 days and button taps within 24 hours, and the comment sweep finds comments of the last 72 hours.",
    redisLead: `${PRODUCT_NAME}'s queue (Redis) is not answering.`,
    redisMeaning: [
      `While it is away, ${PRODUCT_NAME} takes in no comments, button taps or DMs, and the DM server sends no DMs.`,
      "Meta delivers its notifications again for a while after an error. The comment sweep then finds comments of the last 72 hours.",
    ],
    redisNoAllClear:
      "No all-clear follows in this case. Once Diagnostics loads again, the queue answers again too.",
    footer: {
      alert: `This e-mail was sent to you automatically by ${PRODUCT_NAME}. While the outage lasts, a reminder follows every 12 hours, then an all-clear.`,
      reminder: `This e-mail was sent to you automatically by ${PRODUCT_NAME}. While the outage lasts, a reminder follows every 12 hours, then an all-clear.`,
      "all-clear": `This e-mail was sent to you automatically by ${PRODUCT_NAME}, as the all-clear for its alarm.`,
      "redis-down": `This e-mail was sent to you automatically by ${PRODUCT_NAME}. While it lasts, it comes at most every 12 hours.`,
    },
  },
};

const SIGNAL_ORDER: readonly ServiceSignal[] = ["worker", "queue", "database"];

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The e-mail: subject, plain text and simple HTML. */
export function buildServiceAlarmEmail(input: ServiceAlarmEmailInput): EmailContent {
  const copy = COPY[input.locale];
  const subject = copy.subject[input.mail];
  const when = (at: Date): When => formatAlertTime(at, input.locale);
  const signals = [...(input.signals ?? [])].sort(
    (a, b) => SIGNAL_ORDER.indexOf(a.signal) - SIGNAL_ORDER.indexOf(b.signal)
  );
  const since =
    input.since ??
    signals.reduce<Date | undefined>(
      (earliest, entry) => (!earliest || entry.since < earliest ? entry.since : earliest),
      undefined
    );

  // Paragraphs and lists, in order; the text and the HTML are built from them.
  type Block =
    | { kind: "p"; text: string; strong?: boolean }
    | { kind: "ul" | "ol"; items: string[] }
    | { kind: "link" };
  const blocks: Block[] = [{ kind: "p", text: copy.greeting }];

  if (input.mail === "redis-down") {
    blocks.push(
      { kind: "p", text: copy.redisLead, strong: true },
      { kind: "p", text: copy.meaningTitle, strong: true },
      { kind: "ul", items: copy.redisMeaning },
      { kind: "p", text: copy.redisNoAllClear },
      { kind: "p", text: copy.todoTitle, strong: true },
      { kind: "ol", items: [...copy.todo, copy.diagnostics(input.diagnosticsUrl)] },
      { kind: "link" }
    );
  } else if (input.mail === "all-clear") {
    const began = since ?? input.endedAt ?? new Date(0);
    blocks.push(
      { kind: "p", text: copy.allClearLead(when(began), when(input.endedAt ?? began)), strong: true },
      { kind: "p", text: copy.allClearMeaning },
      { kind: "p", text: copy.diagnostics(input.diagnosticsUrl) },
      { kind: "link" }
    );
  } else {
    const began = when(since ?? new Date(0));
    blocks.push(
      { kind: "p", text: input.mail === "reminder" ? copy.reminderLead(began) : copy.lead(began), strong: true },
      { kind: "p", text: copy.signalsTitle, strong: true },
      { kind: "ul", items: signals.map((entry) => copy.signal[entry.signal](when(entry.since))) },
      { kind: "p", text: copy.meaningTitle, strong: true },
      { kind: "ul", items: copy.meaning },
      { kind: "p", text: copy.todoTitle, strong: true },
      { kind: "ol", items: [...copy.todo, copy.diagnostics(input.diagnosticsUrl)] },
      { kind: "link" }
    );
  }
  const footer = copy.footer[input.mail];

  const text = [
    ...blocks.flatMap((block): string[] => {
      if (block.kind === "p") return [block.text, ""];
      if (block.kind === "link") return [];
      return [
        ...block.items.map((item, index) => (block.kind === "ol" ? `${index + 1}. ${item}` : `- ${item}`)),
        "",
      ];
    }),
    "--",
    footer,
    "",
  ].join("\n");

  const html = [
    "<!doctype html>",
    `<html lang="${input.locale}">`,
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(subject)}</title></head>`,
    '<body style="margin:0;padding:24px 16px;background:#ffffff;color:#18181b;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5">',
    '<div style="max-width:560px;margin:0 auto">',
    ...blocks.map((block) => {
      if (block.kind === "p") {
        return `<p style="margin:0 0 16px${block.strong ? ";font-weight:600" : ""}">${escapeHtml(block.text)}</p>`;
      }
      if (block.kind === "link") {
        return input.diagnosticsUrl
          ? `<p style="margin:0 0 16px"><a href="${escapeHtml(input.diagnosticsUrl)}" style="display:inline-block;padding:10px 16px;border-radius:6px;background:#f97316;color:#ffffff;font-weight:600;text-decoration:none">${escapeHtml(copy.openDiagnostics)}</a></p>`
          : "";
      }
      return `<${block.kind} style="margin:0 0 16px;padding-left:20px">${block.items
        .map((item) => `<li style="margin:0 0 8px;overflow-wrap:anywhere">${escapeHtml(item)}</li>`)
        .join("")}</${block.kind}>`;
    }),
    `<p style="margin:24px 0 0;color:#71717a;font-size:13px">${escapeHtml(footer)}</p>`,
    "</div>",
    "</body>",
    "</html>",
  ]
    .filter(Boolean)
    .join("\n");

  return { subject, text, html };
}
