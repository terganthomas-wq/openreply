/**
 * B9 (Meta submission plan, part B): one product name for the interface,
 * the page titles, the home-screen manifest and the e-mails; the licence of
 * the project it is based on, linked as "Lizenzen" (S9-A3); no upstream
 * advertising. The brand guard keeps "OpenReply", "ManyChat", "Self-hosted",
 * Zernio and the GitHub-star request out of the catalogs and of the pages
 * that show the product, apart from the documented leftovers of unreachable
 * upstream UI; the setup docs say that this fork hides Zernio (S9-C9).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/dashboard" }));
// The sidebar's sign-out (S9-A1) would load Auth.js, which runs only inside Next.js.
vi.mock("../app/(dashboard)/sign-out-action", () => ({ signOutAction: async () => {} }));
// The login page signs in through Auth.js too.
vi.mock("@/lib/auth", () => ({ EMAIL_PROVIDER_ID: "resend", signIn: vi.fn() }));
vi.mock("../app/login/review-actions", () => ({ reviewerSignIn: async () => {} }));
vi.mock("@/lib/i18n/server", async () => {
  const { createI18n } = await import("../lib/i18n");
  return { getI18n: async () => createI18n("de") };
});

import manifest from "../app/manifest";
import LicensesPage, { generateMetadata } from "../app/licenses/page";
import { LICENCE_TEXT } from "../app/licenses/licence-text";
import LoginPage from "../app/login/page";
import nextConfig from "../next.config";
import { config as proxyConfig } from "../proxy";
import Sidebar from "../components/sidebar";
import {
  PRODUCT_NAME,
  productSender,
  UPSTREAM_LICENCE,
  UPSTREAM_PROJECT,
} from "../lib/brand";
import {
  FOLLOW_BUTTON_FALLBACK,
  FOLLOW_PROMPT_FALLBACK,
  LINK_TEXT_FALLBACK,
} from "../lib/campaigns/fallback-texts";
import de from "../lib/i18n/de.json";
import ptBR from "../lib/i18n/pt-BR.json";
import ru from "../lib/i18n/ru.json";
import zhTW from "../lib/i18n/zh-TW.json";
import { I18nProvider } from "../lib/i18n/provider";
import { LICENSES_PATH } from "../lib/legal-links";
import type { LostTapResult } from "../lib/instagram/lost-tap-state";
import { buildConnectionAlertEmail, type EmailContent } from "../lib/ops/connection-alert-email";
import { buildAllClearEmail } from "../lib/ops/connection-all-clear-email";
import { mailTransportFromEnv } from "../lib/ops/mail";
import {
  buildMessagingSilenceAlertEmail,
  buildMessagingSilenceAllClearEmail,
} from "../lib/ops/messaging-silence-email";
import { buildServiceAlarmEmail } from "../lib/ops/service-alarm-email";

const ROOT = path.join(__dirname, "..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

function inGerman(element: ReactElement) {
  return renderToStaticMarkup(
    // A .ts test has no JSX, and the provider's props require children.
    // eslint-disable-next-line react/no-children-prop
    createElement(I18nProvider, { locale: "de", children: element })
  );
}

describe("the product's name", () => {
  it("contains no Meta mark (Meta's brand rules)", () => {
    expect(PRODUCT_NAME).not.toMatch(/insta|gram|facebook|\bfb\b|whatsapp|messenger|\bmeta\b/i);
    expect(PRODUCT_NAME.trim()).toBe(PRODUCT_NAME);
    expect(PRODUCT_NAME).not.toBe("");
  });

  it("names the home-screen app", () => {
    const app = manifest();
    expect(app.name).toBe(PRODUCT_NAME);
    expect(app.short_name).toBe(PRODUCT_NAME);
    expect(JSON.stringify(app)).not.toMatch(/openreply/i);
  });
});

describe("the e-mail sender", () => {
  it("puts the product's name before EMAIL_FROM's address and ignores its own name", () => {
    expect(productSender("OpenReply Login <a@x.test>")).toBe(`${PRODUCT_NAME} <a@x.test>`);
    expect(productSender("OpenReply <a@x.test>")).toBe(`${PRODUCT_NAME} <a@x.test>`);
    expect(productSender('"Acme, Inc." <a@x.test> ')).toBe(`${PRODUCT_NAME} <a@x.test>`);
    expect(productSender("<a@x.test>")).toBe(`${PRODUCT_NAME} <a@x.test>`);
  });

  it("takes a bare address", () => {
    expect(productSender("onboarding@resend.dev")).toBe(`${PRODUCT_NAME} <onboarding@resend.dev>`);
    expect(productSender("  a@x.test  ")).toBe(`${PRODUCT_NAME} <a@x.test>`);
  });

  it("is undefined without an address", () => {
    expect(productSender(undefined)).toBeUndefined();
    expect(productSender("")).toBeUndefined();
    expect(productSender("   ")).toBeUndefined();
    expect(productSender("Name <>")).toBeUndefined();
    expect(productSender("Name <a@x.test")).toBeUndefined();
  });

  it("writes a plain name as it is and quotes any other", () => {
    expect(productSender("a@x.test", "Acme Mail-Bot 2.0")).toBe("Acme Mail-Bot 2.0 <a@x.test>");
    expect(productSender("a@x.test", "Acme, Inc.")).toBe('"Acme, Inc." <a@x.test>');
    expect(productSender("a@x.test", 'Say "hi" \\o/')).toBe('"Say \\"hi\\" \\\\o/" <a@x.test>');
  });

  it("is what the worker sends with, from today's EMAIL_FROM values", () => {
    for (const from of ["OpenReply <onboarding@resend.dev>", "onboarding@resend.dev"]) {
      expect(
        mailTransportFromEnv({ EMAIL_FROM: from, RESEND_API_KEY: "re_madeUp" })
      ).not.toBeNull();
    }
    expect(mailTransportFromEnv({ EMAIL_FROM: "Name <>", RESEND_API_KEY: "re_madeUp" })).toBeNull();
  });
});

describe("the licence", () => {
  it("keeps the MIT text of LICENSE word for word", () => {
    expect(LICENCE_TEXT.trim()).toBe(read("LICENSE").trim());
    expect(UPSTREAM_PROJECT).toBe("OpenReply");
    expect(UPSTREAM_LICENCE).toBe("MIT");
  });

  it("is linked as „Lizenzen“ under the workspace in the sidebar, which names no upstream project", () => {
    const html = inGerman(
      createElement(Sidebar, { isOpen: false, onClose: () => {}, workspaceName: "Studio", canManage: true })
    );
    expect(LICENSES_PATH).toBe("/licenses");
    expect(html).toContain(`>${PRODUCT_NAME}</a>`);
    // In the same tab: /licenses has its own way back.
    expect(html).toMatch(/<a href="\/licenses" class="[^"]*">Lizenzen<\/a>/);
    expect(html.indexOf(">Lizenzen</a>")).toBeGreaterThan(html.indexOf(">Studio</p>"));
    expect(html).not.toMatch(/OpenReply|Basiert auf|MIT-Lizenz/);
    expect(html).not.toMatch(/Self-hosted|Selbst gehostet|Unterstützt von|zernio/i);
  });

  it("is linked as „Lizenzen“ at the bottom of the login page, which names no upstream project", async () => {
    const page = (await LoginPage({ searchParams: Promise.resolve({}) })) as ReactElement;
    const html = inGerman(page);
    expect(html).toMatch(/<a href="\/licenses" class="[^"]*">Lizenzen<\/a>/);
    expect(html).not.toMatch(/OpenReply|Basiert auf|MIT-Lizenz/);
    expect(html).not.toMatch(/Self-hosted|Selbst gehostet|Unterstützt von|zernio/i);
  });

  it("has its own public page with the whole licence", async () => {
    const html = renderToStaticMarkup(await LicensesPage());
    expect(html).toContain("Open-Source-Lizenzen");
    expect(html).toContain(
      `${PRODUCT_NAME} basiert auf OpenReply, das unter der folgenden Lizenz veröffentlicht ist.`
    );
    expect(html).toContain("MIT License");
    expect(html).toContain("Permission is hereby granted, free of charge");
    expect((await generateMetadata()).title).toBe(`Open-Source-Lizenzen - ${PRODUCT_NAME}`);
    // No sign-in in front of it, and no redirect away from it.
    expect(proxyConfig.matcher.some((source) => source.startsWith("/licenses"))).toBe(false);
    const redirects = await nextConfig.redirects!();
    expect(redirects.some((rule) => rule.source.startsWith("/licenses"))).toBe(false);
  });
});

describe("the browser tab's icon", () => {
  it("is the chat bubble at 16, 32 and 48 pixels, not the Vercel triangle", () => {
    const ico = readFileSync(path.join(ROOT, "app/favicon.ico"));
    // The create-next-app default the upstream project shipped.
    expect(createHash("sha256").update(ico).digest("hex")).not.toBe(
      "2b8ad2d33455a8f736fc3a8ebf8f0bdea8848ad4c0db48a2833bd0f9cd775932"
    );
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1);
    const count = ico.readUInt16LE(4);
    const frames = Array.from({ length: count }, (_, index) => {
      const entry = 6 + index * 16;
      const offset = ico.readUInt32LE(entry + 12);
      return {
        size: ico.readUInt8(entry),
        png: ico.readUInt32BE(offset) === 0x89504e47,
        length: ico.readUInt32LE(entry + 8),
        offset,
      };
    });
    expect(frames.map((frame) => frame.size)).toEqual([16, 32, 48]);
    expect(frames.every((frame) => frame.png)).toBe(true);
    const last = frames[frames.length - 1];
    expect(last.offset + last.length).toBe(ico.length);
  });
});

// Keys whose interface no reader can reach: they leave with L7 (the
// upstream pages, the Zernio provider and the branded reports).
const ALLOWED_KEYS = new Set<string>([
  // The Zernio card (components/zernio-connection.tsx), no longer rendered.
  "After connecting Instagram, return here and select it for OpenReply. Keep Zernio automations off for these campaigns to avoid sending twice.",
  "Ask your workspace owner or admin to configure Zernio.",
  "Connect Instagram without creating your own Meta developer app. Zernio is a paid service and an OpenReply sponsor. Your campaigns and hosting stay in OpenReply.",
  "Create a profile in Zernio, then refresh this page.",
  "Get a Zernio API key",
  "Remove Zernio connection",
  "Remove the Zernio key and this OpenReply webhook? Disconnect its Instagram accounts from OpenReply first.",
  "Use an unrestricted, read-write key with Inbox access. OpenReply registers a webhook for this workspace. The key is encrypted and never shown again.",
  "Use in OpenReply",
  "Webhook configured. Choose an Instagram account for OpenReply:",
  "Zernio API key",
  "Zernio profile",
  "Zernio, OpenReply sponsor",
  // Only for an account connected through Zernio; none is.
  "Connected via Zernio",
  // DemoNotice: the upstream demo host only.
  "Signing in here will not send DMs for your Instagram account. OpenReply is self-hosted, so it only works on a deployment you run yourself, with your own Meta app and your own domain.",
  "is a demo. OpenReply is self-hosted — signing in here will not send DMs for your account.",
  // Branded reports: report.branded is always false.
  "Powered by OpenReply",
  "Built with OpenReply, the Instagram comment-to-DM campaign OS.",
]);
const UPSTREAM_WORDS = /openreply|manychat|self-hosted|selbst gehostet|star the repo|einen Stern|zernio/i;

// The pages and texts that show the product, read without their comments.
const BRANDED_SOURCES = [
  "components/sidebar.tsx",
  "components/sign-out-button.tsx",
  "components/legal-links.tsx",
  "app/login/page.tsx",
  "app/verify-request/page.tsx",
  "app/invite/[token]/page.tsx",
  "app/licenses/page.tsx",
  "app/layout.tsx",
  "app/(dashboard)/layout.tsx",
  "app/manifest.ts",
  "app/(dashboard)/settings/page.tsx",
  "app/(dashboard)/diagnostics/page.tsx",
  "components/connection-incident.tsx",
  "components/connection-catch-up.tsx",
  "components/messaging-silence.tsx",
  "components/messaging-silence-report.tsx",
  "components/facebook-page-line.tsx",
  "components/instagram-connection-section.tsx",
  "components/instagram-connect-panel.tsx",
  "components/instagram-connect-notice.tsx",
  "lib/instagram/connection-incident.ts",
  "lib/ops/connection-alert-email.ts",
  "lib/ops/connection-all-clear-email.ts",
  "lib/ops/messaging-silence-email.ts",
  "lib/ops/service-alarm-email.ts",
];

/** A source without its comments: block and JSX comments, and // lines. */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\w])\/\/.*$/gm, "$1");
}

describe("the brand guard", () => {
  it("finds no upstream name, sponsor or star request in any catalog, apart from the unreachable leftovers", () => {
    for (const catalog of [de, ptBR, ru, zhTW]) {
      for (const [key, value] of Object.entries(catalog)) {
        if (ALLOWED_KEYS.has(key)) continue;
        expect(key, key).not.toMatch(UPSTREAM_WORDS);
        expect(value, key).not.toMatch(UPSTREAM_WORDS);
      }
    }
    // Every leftover still exists, so the list never outlives its keys.
    for (const key of ALLOWED_KEYS) expect(Object.hasOwn(zhTW, key), key).toBe(true);
  });

  it.each(BRANDED_SOURCES)("finds none in %s", (file) => {
    const code = withoutComments(read(file));
    expect(code).not.toMatch(/OpenReply|ManyChat|Self-hosted|Supported by/i);
    // Imports and assets of the Zernio card and sponsor link.
    expect(code).not.toMatch(/zernio/);
  });

  it.each([
    "lib/queue/dm-worker.ts",
    "components/campaign-preview.tsx",
    "components/campaign-builder.tsx",
    "app/(dashboard)/campaigns/[id]/page.tsx",
  ])("finds no request for a star in %s", (file) => {
    expect(read(file)).not.toMatch(/star the repo|github/i);
  });

  it("keeps the built-in texts neutral, and the link's free of any language", () => {
    for (const text of [FOLLOW_PROMPT_FALLBACK, FOLLOW_BUTTON_FALLBACK, LINK_TEXT_FALLBACK]) {
      expect(text).not.toMatch(/github|star|openreply|automat|\bbot\b/i);
    }
    expect(LINK_TEXT_FALLBACK).not.toMatch(/[A-Za-z]/);
    expect(read("lib/queue/dm-worker.ts")).not.toMatch(/Here's your link|Almost there/);
  });
});

// S9-C9 (R2K1): Settings hides the Zernio card in this fork, so the docs
// that send operators there say so.
describe("the fork notes on Zernio", () => {
  const NOTE = "**Fork note:** this fork connects Instagram only through its own Meta app.";
  const section = (doc: string, heading: string) =>
    doc.split(`\n## ${heading}\n`)[1]?.split("\n## ")[0] ?? "";

  it("open docs/zernio.md", () => {
    const doc = read("docs/zernio.md");
    expect(doc.split("\n").slice(0, 3).join("\n")).toContain(NOTE);
    expect(doc).toContain("The Zernio card in Settings is hidden");
  });

  it("stand in docs/setup.md at the choice of the connection, the credentials and the Zernio section", () => {
    const doc = read("docs/setup.md");
    expect(section(doc, "Choose your Instagram connection first")).toContain(NOTE);
    expect(section(doc, "Environment variables")).toContain("where this fork hides the Zernio card");
    expect(section(doc, "Connect through Zernio")).toContain(NOTE);
    expect(doc).not.toMatch(/recommended for simpler connection setup/i);
  });
});

describe("the e-mails", () => {
  const LOST = new Date("2026-11-25T16:45:00.000Z");
  const BACK = new Date("2026-11-25T19:45:00.000Z");
  const URL = "https://app.example.test/settings";
  const TAPS: LostTapResult = {
    v: 1,
    finishedAt: "2026-11-26T10:40:00.000Z",
    people: 9,
    continued: 2,
    firstJobAt: "2026-11-26T10:40:00.000Z",
    lastJobAt: "2026-11-26T10:42:30.000Z",
    listed: [
      { username: "anna", campaign: "Guide", tappedAt: "2026-11-25T17:21:00.000Z", reason: "window" },
      { username: null, campaign: "Guide", tappedAt: "2026-11-25T17:22:00.000Z", reason: "campaign" },
      { username: "ben", campaign: "Guide", tappedAt: "2026-11-25T17:23:00.000Z", reason: "replied" },
      { username: "cleo", campaign: "Guide", tappedAt: "2026-11-25T17:24:00.000Z", reason: "unclear" },
    ],
    noTap: 2,
    answered: 1,
    notChecked: 2,
    reads: 5,
    gaveUp: true,
    complete: false,
  };

  function everyEmail(): EmailContent[] {
    const emails: EmailContent[] = [];
    for (const locale of ["de", "en"] as const) {
      for (const kind of ["alert", "reminder"] as const) {
        for (const settingsUrl of [URL, null]) {
          for (const reason of ["token", "permission", "missing", "unknown"] as const) {
            emails.push(
              buildConnectionAlertEmail({ locale, kind, username: "shop", lostAt: LOST, reason, settingsUrl })
            );
          }
          emails.push(buildMessagingSilenceAlertEmail({ locale, kind, username: "shop", since: LOST, settingsUrl }));
        }
      }
      for (const queued of [0, 1, 3]) {
        for (const commentsUrl of [URL, null]) {
          emails.push(
            buildAllClearEmail({
              locale,
              username: "shop",
              lostAt: LOST,
              recoveredAt: BACK,
              queued,
              ownerAnswered: [
                {
                  commentId: "c1",
                  username: "anna",
                  text: "Guide please",
                  timestamp: "2026-11-25T17:00:00.000Z",
                  permalink: "https://www.instagram.com/p/p1/",
                },
              ],
              ownerAnsweredTotal: queued === 1 ? 1 : 60,
              skipped: {
                olderPosts: true,
                postsNotRead: queued,
                postsPartial: 1,
                postsFailed: 1,
                tooOld: queued,
                notQueued: queued,
                gaveUp: true,
              },
              commentsUrl,
            })
          );
        }
      }
      for (const taps of [
        TAPS,
        { ...TAPS, continued: 1, listed: TAPS.listed.slice(2, 3), notChecked: 1, gaveUp: false },
        { ...TAPS, continued: 0, listed: [], notChecked: 0, complete: true, gaveUp: false },
        { ...TAPS, continued: 0, listed: [], complete: false, gaveUp: false },
        null,
      ]) {
        emails.push(
          buildMessagingSilenceAllClearEmail({
            locale,
            username: "shop",
            since: LOST,
            endedAt: BACK,
            earlier: [{ since: new Date("2026-11-24T08:00:00.000Z"), endedAt: new Date("2026-11-24T20:00:00.000Z") }],
            taps,
          })
        );
      }
      // S9-D1: the service alarm.
      for (const diagnosticsUrl of ["https://app.example.test/diagnostics", null]) {
        for (const mail of ["alert", "reminder"] as const) {
          emails.push(
            buildServiceAlarmEmail({
              locale,
              mail,
              since: LOST,
              signals: [
                { signal: "worker", since: LOST },
                { signal: "queue", since: LOST },
                { signal: "database", since: LOST },
              ],
              diagnosticsUrl,
            })
          );
        }
        emails.push(buildServiceAlarmEmail({ locale, mail: "all-clear", since: LOST, endedAt: BACK, diagnosticsUrl }));
        emails.push(buildServiceAlarmEmail({ locale, mail: "redis-down", diagnosticsUrl }));
      }
    }
    return emails;
  }

  it("name the product and never the upstream project, in both languages", () => {
    const emails = everyEmail();
    expect(emails.length).toBeGreaterThan(40);
    for (const { subject, text, html } of emails) {
      for (const part of [subject, text, html]) expect(part, subject).not.toMatch(/openreply/i);
      expect(text, subject).toContain(PRODUCT_NAME);
      expect(html, subject).toContain(PRODUCT_NAME);
      // "installation" spoke of self-hosting.
      expect(text, subject).not.toMatch(/installation/i);
    }
  });
});
