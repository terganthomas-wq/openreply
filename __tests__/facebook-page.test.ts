/**
 * B4 (Meta submission plan, part B): what a read of the granted Facebook
 * Pages says about one account, what a connect and the daily read store, how
 * Settings and Diagnostics name it, in German, and the texts in every
 * catalog.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import FacebookPageLine from "../components/facebook-page-line";
import { createI18n } from "../lib/i18n";
import de from "../lib/i18n/de.json";
import ptBR from "../lib/i18n/pt-BR.json";
import ru from "../lib/i18n/ru.json";
import zhTW from "../lib/i18n/zh-TW.json";
import { I18nProvider } from "../lib/i18n/provider";
import {
  facebookPageCheckData,
  facebookPageConnectData,
  facebookPageEventText,
  facebookPageFor,
  facebookPageLine,
  facebookPageUrl,
  type FacebookPageFields,
} from "../lib/instagram/facebook-page";
import { facebookPageFailure } from "../lib/instagram/facebook-page-check";
import {
  MetaApiError,
  PermissionError,
  RateLimitError,
  TokenExpiredError,
  type GrantedFacebookPages,
} from "../lib/meta/client";
import { eventDetail } from "../lib/ops/event-details";

const german = createI18n("de");
const NOW = new Date("2026-11-27T12:00:00.000Z");

function read(overrides: Partial<GrantedFacebookPages> = {}): GrantedFacebookPages {
  return {
    pages: [
      { id: "page_other", name: "Other Page", instagramAccountId: "ig_other" },
      { id: "page_1", name: "Studio Page", instagramAccountId: "ig_1" },
    ],
    linkReadable: true,
    complete: true,
    ...overrides,
  };
}

describe("facebookPageFor", () => {
  it("finds the Page Instagram links to the account, also in an incomplete read", () => {
    expect(facebookPageFor(read(), "ig_1")).toEqual({
      status: "found",
      page: { id: "page_1", name: "Studio Page" },
    });
    expect(facebookPageFor(read({ complete: false }), "ig_1").status).toBe("found");
  });

  it("says none when no granted Page belongs to the account, but failed while Pages are left unread", () => {
    expect(facebookPageFor(read(), "ig_2")).toEqual({ status: "none", page: null });
    expect(facebookPageFor(read({ complete: false }), "ig_2")).toEqual({
      status: "failed",
      page: null,
    });
    expect(facebookPageFor(read({ pages: [] }), "ig_1")).toEqual({ status: "none", page: null });
  });

  it("takes the first Page by name as shared when Meta hides the link", () => {
    const hidden = read({
      linkReadable: false,
      pages: [
        { id: "page_z", name: "Zeta", instagramAccountId: null },
        { id: "page_a", name: "alpha", instagramAccountId: null },
        { id: "page_b", name: "Beta", instagramAccountId: null },
      ],
    });
    expect(facebookPageFor(hidden, "ig_1")).toEqual({
      status: "granted",
      page: { id: "page_a", name: "alpha" },
    });
    expect(facebookPageFor(read({ linkReadable: false, pages: [] }), "ig_1").status).toBe("none");
    expect(
      facebookPageFor(read({ linkReadable: false, pages: [], complete: false }), "ig_1").status
    ).toBe("failed");
  });
});

describe("facebookPageFailure", () => {
  const meta = (code: number) => new MetaApiError(code, undefined, "trace", `Refused (${code})`);

  it.each([
    ["10", new PermissionError("Refused", "trace", undefined, 10)],
    ["200", new PermissionError("Refused", "trace", undefined, 200)],
    ["299", meta(299)],
  ])("is denied for a permission refusal (%s)", (_code, error) => {
    expect(facebookPageFailure(error)).toEqual({ status: "denied", page: null });
  });

  it.each([
    ["a throttle (4)", new RateLimitError("Limit", "trace", undefined, 4)],
    ["a block (368)", new RateLimitError("Blocked", "trace", undefined, 368)],
    ["a token error (190)", new TokenExpiredError("Expired", "trace")],
    ["100", new PermissionError("Unsupported", "trace", 33, 100)],
    ["a 500", meta(500)],
    ["the network", new TypeError("fetch failed")],
    ["a timeout", new DOMException("The operation was aborted due to timeout", "TimeoutError")],
    ["anything else", "nope"],
  ])("is failed, to be read again, for %s", (_name, error) => {
    expect(facebookPageFailure(error)).toEqual({ status: "failed", page: null });
  });
});

describe("what gets stored", () => {
  it("replaces the Page at a connect: found and granted store it, none and denied clear it", () => {
    expect(
      facebookPageConnectData({ status: "found", page: { id: "page_1", name: "Studio Page" } }, NOW)
    ).toEqual({
      facebookPageId: "page_1",
      facebookPageName: "Studio Page",
      facebookPageStatus: "found",
      facebookPageReadAt: NOW,
    });
    for (const status of ["none", "denied"] as const) {
      expect(facebookPageConnectData({ status, page: null }, NOW)).toEqual({
        facebookPageId: null,
        facebookPageName: null,
        facebookPageStatus: status,
        facebookPageReadAt: NOW,
      });
    }
  });

  it("keeps the Page of a failed connect read and leaves the time empty, so the worker reads soon", () => {
    expect(facebookPageConnectData({ status: "failed", page: null }, NOW)).toEqual({
      facebookPageStatus: "failed",
      facebookPageReadAt: null,
    });
  });

  it("keeps the last Page at the daily read when it is no longer found", () => {
    expect(
      facebookPageCheckData({ status: "granted", page: { id: "page_a", name: "Alpha" } }, NOW)
    ).toEqual({
      facebookPageId: "page_a",
      facebookPageName: "Alpha",
      facebookPageStatus: "granted",
      facebookPageReadAt: NOW,
    });
    for (const status of ["none", "denied", "failed"] as const) {
      expect(facebookPageCheckData({ status, page: null }, NOW)).toEqual({
        facebookPageStatus: status,
        facebookPageReadAt: NOW,
      });
    }
  });
});

describe("the Page line in Settings", () => {
  const unified = (fields: FacebookPageFields): FacebookPageFields => ({
    provider: "META",
    metaLogin: "UNIFIED",
    ...fields,
  });
  const line = (fields: FacebookPageFields, place?: "row" | "notice") =>
    facebookPageLine(unified(fields), german, { place });
  const NONE_HINT =
    "Ist dieses Instagram-Konto mit einer Facebook-Seite verknüpft, verbinde neu und wähle die Seite mit aus. Sonst kommen Button-Tipps und DMs nicht an.";

  it("names a found Page and links it to Facebook", () => {
    expect(
      line({ facebookPageStatus: "found", facebookPageId: "812", facebookPageName: "Studio Page" })
    ).toEqual({
      status: "found",
      text: "Facebook-Seite: Studio Page",
      href: "https://www.facebook.com/812",
      tone: "normal",
      hint: null,
    });
    expect(facebookPageUrl("a/b")).toBe("https://www.facebook.com/a%2Fb");
  });

  it("calls a Page Meta does not link to the account shared, not linked", () => {
    expect(
      line({ facebookPageStatus: "granted", facebookPageId: "9", facebookPageName: "Alpha" })
    ).toEqual(expect.objectContaining({ text: "Freigegebene Facebook-Seite: Alpha", href: null, tone: "normal" }));
  });

  it("warns when a Page that was there is no longer shared", () => {
    expect(line({ facebookPageStatus: "none", facebookPageName: "Studio Page" })).toEqual({
      status: "none",
      text: "Die Facebook-Seite „Studio Page“ ist nicht mehr freigegeben.",
      href: null,
      tone: "warning",
      hint: NONE_HINT,
    });
  });

  it("says no Page is shared, muted in the row and as a warning in the connect notice, with the conditional hint", () => {
    expect(line({ facebookPageStatus: "none" })).toEqual({
      status: "none",
      text: "Keine Facebook-Seite freigegeben",
      href: null,
      tone: "muted",
      hint: NONE_HINT,
    });
    expect(line({ facebookPageStatus: "none" }, "notice")?.tone).toBe("warning");
  });

  it("asks for a reconnect when the Pages cannot be read, with or without a name", () => {
    for (const name of [null, "Studio Page"]) {
      expect(line({ facebookPageStatus: "denied", facebookPageName: name })).toEqual(
        expect.objectContaining({
          text: "Deine Facebook-Seiten lassen sich nicht lesen. Verbinde neu und erlaube alle Berechtigungen.",
          tone: "warning",
        })
      );
    }
  });

  it("stays muted while a read failed", () => {
    expect(line({ facebookPageStatus: "failed", facebookPageName: "Studio Page" })).toEqual(
      expect.objectContaining({ text: "Facebook-Seite: Studio Page (zuletzt nicht prüfbar)", tone: "muted" })
    );
    expect(line({ facebookPageStatus: "failed" })).toEqual(
      expect.objectContaining({
        text: "Die Facebook-Seite ließ sich gerade nicht prüfen. Das Tool versucht es automatisch noch einmal.",
        tone: "muted",
        hint: null,
      })
    );
  });

  it("shows nothing for Instagram Login, Zernio, an account never read and an unknown status", () => {
    const found = { facebookPageStatus: "found", facebookPageName: "Studio Page", facebookPageId: "1" };
    expect(facebookPageLine({ provider: "META", metaLogin: "INSTAGRAM", ...found }, german)).toBeNull();
    expect(facebookPageLine({ provider: "ZERNIO", metaLogin: "UNIFIED", ...found }, german)).toBeNull();
    expect(line({ facebookPageStatus: null })).toBeNull();
    expect(line({ facebookPageStatus: "linked" })).toBeNull();
  });

  it("renders the line with the link opening in a new tab, and the hint below", () => {
    const html = renderToStaticMarkup(
      // A .ts test has no JSX, and the provider's props require children.
      // eslint-disable-next-line react/no-children-prop
      createElement(I18nProvider, {
        locale: "de",
        children: createElement(FacebookPageLine, {
          account: unified({ facebookPageStatus: "found", facebookPageId: "812", facebookPageName: "Studio <Page>" }),
        }),
      })
    );
    expect(html).toContain(
      '<a href="https://www.facebook.com/812" target="_blank" rel="noopener noreferrer"'
    );
    expect(html).toContain("Facebook-Seite: Studio &lt;Page&gt;");
    const none = renderToStaticMarkup(
      // eslint-disable-next-line react/no-children-prop
      createElement(I18nProvider, {
        locale: "de",
        children: createElement(FacebookPageLine, { account: unified({ facebookPageStatus: "none" }) }),
      })
    );
    expect(none).toContain("Keine Facebook-Seite freigegeben");
    expect(none).toContain(NONE_HINT);
  });
});

describe("the Page events in Diagnostics", () => {
  it("hand the page only what it needs to name them, never the permissions", () => {
    expect(
      eventDetail({
        kind: "facebook-page",
        via: "connect",
        account: "studio",
        status: "found",
        page: "Studio Page",
        scopes: ["pages_show_list"],
        instagramAccountId: "ig_1",
      })
    ).toEqual({ kind: "facebook-page", via: "connect", account: "studio", status: "found", page: "Studio Page" });
    expect(
      eventDetail({ kind: "facebook-page", via: "check", account: "studio", status: "none" })
    ).toEqual({ kind: "facebook-page", via: "check", account: "studio", status: "none", page: null });
    for (const bad of [
      { kind: "facebook-page", via: "elsewhere", account: "studio", status: "found" },
      { kind: "facebook-page", via: "check", account: "studio", status: "linked" },
      { kind: "facebook-page", via: "check", account: "studio" },
    ]) {
      expect(eventDetail(bad)).toBeNull();
    }
  });

  it("are worded in the reader's language", () => {
    const text = (values: Parameters<typeof facebookPageEventText>[1]) =>
      facebookPageEventText(german, values);
    expect(text({ via: "connect", account: "studio", status: "found", page: "Studio Page" })).toBe(
      "@studio verbunden. Facebook-Seite: Studio Page"
    );
    expect(text({ via: "connect", account: "studio", status: "granted", page: "Alpha" })).toBe(
      "@studio verbunden. Facebook-Seite: Alpha"
    );
    expect(text({ via: "connect", account: "studio", status: "none", page: null })).toBe(
      "@studio verbunden, ohne Facebook-Seite."
    );
    for (const status of ["denied", "failed"] as const) {
      expect(text({ via: "connect", account: "studio", status, page: null })).toBe(
        "@studio verbunden. Die Facebook-Seite ließ sich nicht lesen."
      );
    }
    expect(text({ via: "check", account: "studio", status: "found", page: "Studio Page" })).toBe(
      "Facebook-Seite von @studio: Studio Page"
    );
    expect(text({ via: "check", account: "studio", status: "none", page: "Studio Page" })).toBe(
      "Für @studio ist keine Facebook-Seite mehr freigegeben. Ist das Konto mit einer Seite verknüpft, verbinde neu und wähle sie mit aus."
    );
    expect(text({ via: "check", account: "studio", status: "denied", page: null })).toBe(
      "Die Facebook-Seiten von @studio lassen sich nicht mehr lesen. Verbinde neu und erlaube alle Berechtigungen."
    );
    // No account, or nothing this version words: the stored message.
    expect(text({ via: "check", account: null, status: "found", page: "Studio Page" })).toBeNull();
    expect(text({ via: "check", account: "studio", status: "failed", page: null })).toBeNull();
  });
});

describe("the texts", () => {
  const keys = [
    "Facebook Page: {page}",
    "Shared Facebook Page: {page}",
    "The Facebook Page “{page}” is no longer shared.",
    "No Facebook Page shared",
    "If this Instagram account is linked to a Facebook Page, connect again and select that Page too. Otherwise button taps and DMs do not arrive.",
    "Your Facebook Pages cannot be read. Connect again and allow all permissions.",
    "Facebook Page: {page} (could not be checked last time)",
    "The Facebook Page could not be checked just now. It is checked again automatically.",
    "@{account} connected. Facebook Page: {page}",
    "@{account} connected without a Facebook Page.",
    "@{account} connected. Its Facebook Page could not be read.",
    "Facebook Page of @{account}: {page}",
    "No Facebook Page is shared for @{account} any more. If the account is linked to a Page, reconnect and select it too.",
    "The Facebook Pages of @{account} can no longer be read. Reconnect and allow all permissions.",
  ];

  it("are in every catalog", () => {
    for (const catalog of [de, ptBR, ru, zhTW] as Record<string, string>[]) {
      for (const key of keys) expect(catalog[key], key).toBeTruthy();
    }
  });
});
