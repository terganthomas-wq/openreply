/**
 * B3 (Meta submission plan, part B): the Instagram block of Settings in
 * German and English. The checklist before Meta's dialog, who gets which
 * button, the account rows in plain words with their Facebook Page, the demo
 * account without "Trennen", the confirmation after a connect, every failure
 * in plain words (never Meta's text, a variable name or a `reason=`), and the
 * honest question before "Trennen".
 */
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const navigation = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => navigation.params,
  usePathname: () => "/settings",
}));

import InstagramConnectPanel, { CONNECT_CHECKLIST } from "../components/instagram-connect-panel";
import InstagramConnectionSection, {
  accountStatusLine,
  type ConnectionAccount,
} from "../components/instagram-connection-section";
import {
  CONNECT_FAILURE_TEXT,
  ConnectNoticeView,
  InstagramConnectNotice,
} from "../components/instagram-connect-notice";
import { createI18n, type Locale } from "../lib/i18n";
import de from "../lib/i18n/de.json";
import ptBR from "../lib/i18n/pt-BR.json";
import ru from "../lib/i18n/ru.json";
import zhTW from "../lib/i18n/zh-TW.json";
import { I18nProvider } from "../lib/i18n/provider";
import {
  CONNECT_START_URL,
  connectedUrl,
  disconnectConfirmText,
  lacksRequiredScope,
  META_LOGIN_URL,
  readConnectResult,
} from "../lib/instagram/connect-flow";

function render(element: ReactElement, locale: Locale = "de") {
  return renderToStaticMarkup(
    // A .ts test has no JSX, and the provider's props require children.
    // eslint-disable-next-line react/no-children-prop
    createElement(I18nProvider, { locale, children: element })
  );
}

function account(overrides: Partial<ConnectionAccount> = {}): ConnectionAccount {
  return {
    id: "acc_1",
    username: "studio",
    instagramId: "ig_1",
    provider: "META",
    metaLogin: "UNIFIED",
    tokenExpiresAt: null,
    webhookSubscribed: true,
    connectedAt: "2026-11-20T10:00:00.000Z",
    facebookPageId: "812",
    facebookPageName: "Studio Page",
    facebookPageStatus: "found",
    _count: { automations: 2, contacts: 17 },
    ...overrides,
  };
}

beforeEach(() => {
  navigation.params = new URLSearchParams();
});

describe("the connect flow's URLs", () => {
  it("open the checklist in Settings first, and only Weiter zu Meta goes to the route", () => {
    expect(CONNECT_START_URL).toBe("/settings?connect=1");
    expect(META_LOGIN_URL).toBe("/api/instagram/connect");
  });

  it("name the connected rows by id only, at most 10, with skipped and missing permissions", () => {
    const url = new URL(
      connectedUrl("https://app.test", {
        accountIds: Array.from({ length: 12 }, (_, i) => `row_${i}`),
        skipped: 2,
        permissionsMissing: true,
      })
    );
    expect(`${url.origin}${url.pathname}`).toBe("https://app.test/settings");
    expect(url.searchParams.get("instagram")).toBe("connected");
    expect(url.searchParams.get("accounts")?.split(",")).toHaveLength(10);
    expect(url.searchParams.get("skipped")).toBe("2");
    expect(url.searchParams.get("permissions")).toBe("missing");
    const plain = new URL(connectedUrl("https://app.test", { accountIds: ["row_1"], skipped: 0, permissionsMissing: false }));
    expect([...plain.searchParams.keys()]).toEqual(["instagram", "accounts"]);
  });

  it("know which permissions every account needs, and that an unknown list lacks none", () => {
    expect(lacksRequiredScope(null)).toBe(false);
    expect(lacksRequiredScope(["instagram_basic", "instagram_manage_comments", "instagram_manage_messages"])).toBe(false);
    expect(lacksRequiredScope(["instagram_basic", "instagram_manage_comments"])).toBe(true);
  });

  it("read the callback's result, with unknown values as an unknown failure and never a reason", () => {
    const read = (query: string) => readConnectResult(new URLSearchParams(query));
    expect(read("")).toBeNull();
    expect(read("instagram=connected&accounts=a1,b2,%3Cx%3E&skipped=1&permissions=missing")).toEqual({
      status: "connected",
      accountIds: ["a1", "b2"],
      skipped: 1,
      permissionsMissing: true,
    });
    expect(read("instagram=connected&skipped=-3")).toEqual(
      expect.objectContaining({ accountIds: [], skipped: 0, permissionsMissing: false })
    );
    expect(read("instagram=failed&code=rate_limited")).toEqual({ status: "failed", kind: "rate_limited" });
    expect(read("instagram=failed&code=whatever")).toEqual({ status: "failed", kind: "unknown" });
    expect(read("instagram=failed&reason=Token%20exchange%20failed")).toEqual({ status: "failed", kind: "unknown" });
    expect(read("instagram=surprise")).toEqual({ status: "failed", kind: "unknown" });
    expect(read("instagram=denied")).toEqual({ status: "denied" });
    expect(read("instagram=misconfigured&missing=META_APP_ID")).toEqual({ status: "misconfigured" });
  });
});

describe("the checklist", () => {
  it("is one button while closed: Instagram verbinden, also with accounts", () => {
    for (const hasAccounts of [false, true]) {
      const html = render(
        createElement(InstagramConnectPanel, { hasAccounts, canManage: true, initiallyOpen: false })
      );
      expect(html).toMatch(/<button[^>]*>Instagram verbinden<\/button>/);
      expect(html).not.toContain("Bevor du verbindest");
      expect(html).not.toContain(META_LOGIN_URL);
    }
  });

  it("lists the five points and reaches Meta only through Weiter zu Meta", () => {
    const html = render(
      createElement(InstagramConnectPanel, { hasAccounts: false, canManage: true, initiallyOpen: true })
    );
    expect(html).toContain("Bevor du verbindest");
    const points = [...html.matchAll(/<li[^>]*>([^<]*)<\/li>/g)].map((match) => match[1]);
    expect(points).toEqual([
      "Dein Instagram-Konto ist ein professionelles Konto (Unternehmen oder Creator).",
      "In der Instagram-App ist „Zugriff auf Nachrichten erlauben“ eingeschaltet: Einstellungen → Nachrichten und Story-Antworten → Nachrichtensteuerung → Verbundene Tools.",
      "Im Meta-Fenster wählst du dein Business-Portfolio. Liegt dein Konto in mehreren Portfolios, verbindest du jedes einzeln.",
      "Dann wählst du dein Instagram-Konto und die damit verknüpfte Facebook-Seite. Ohne die Seite gibt Instagram Button-Tipps und DMs nicht weiter. Ist dein Konto mit keiner Seite verknüpft, wählst du nur das Konto.",
      "Erlaube alle Berechtigungen, die Meta abfragt.",
    ]);
    expect(html).toMatch(/<a href="\/api\/instagram\/connect"[^>]*>Weiter zu Meta<\/a>/);
    expect(html).toMatch(/<button[^>]*>Abbrechen<\/button>/);
    expect(html).not.toContain("Neu verbinden geht genauso");
    // No boxes to tick, no confirm dialog.
    expect(html).not.toContain('type="checkbox"');
  });

  it("says that the same steps reconnect, once there are accounts", () => {
    const html = render(
      createElement(InstagramConnectPanel, { hasAccounts: true, canManage: true, initiallyOpen: true })
    );
    expect(html).toContain(
      "Neu verbinden geht genauso, und deine Kampagnen, Kontakte und Statistiken bleiben dabei erhalten. Ein weiteres Instagram-Konto verbindest du auf dieselbe Weise."
    );
  });

  it("gives members no button, only who can connect", () => {
    const html = render(
      createElement(InstagramConnectPanel, { hasAccounts: false, canManage: false, initiallyOpen: true })
    );
    expect(html).toContain("Bitte den Inhaber oder einen Admin deines Workspaces, Instagram zu verbinden.");
    expect(html).not.toContain("<button");
    expect(html).not.toContain(META_LOGIN_URL);
  });

  it("is in English too, with the same steps", () => {
    const html = render(
      createElement(InstagramConnectPanel, { hasAccounts: true, canManage: true, initiallyOpen: true }),
      "en"
    );
    expect(html).toContain("Before you connect");
    for (const point of CONNECT_CHECKLIST) expect(html).toContain(point);
    expect(html).toContain(">Continue to Meta</a>");
  });
});

describe("the Instagram block in Settings", () => {
  const section = (accounts: ConnectionAccount[], canManage = true, locale: Locale = "de") =>
    render(createElement(InstagramConnectionSection, { accounts, canManage }), locale);

  it("opens the checklist for ?connect=1, and without any account", () => {
    expect(section([account()])).not.toContain("Bevor du verbindest");
    navigation.params = new URLSearchParams("connect=1");
    expect(section([account()])).toContain("Bevor du verbindest");
    navigation.params = new URLSearchParams();
    expect(section([])).toContain("Bevor du verbindest");
  });

  it("shows each account in plain words, with its Facebook Page and Trennen", () => {
    const html = section([account()]);
    expect(html).toContain("@studio");
    expect(html).toMatch(/Verbunden seit \d{1,2}\.\d{1,2}\.2026 · Zugang läuft nicht ab · Empfang von Instagram aktiv/);
    expect(html).toContain('<a href="https://www.facebook.com/812"');
    expect(html).toContain("Facebook-Seite: Studio Page");
    expect(html).toMatch(/<button[^>]*>Trennen<\/button>/);
    expect(html).not.toMatch(/Token-Ablauf|Webhook bereit|Mit eigener Meta-App/);
  });

  it("gives members no Trennen", () => {
    const html = section([account()], false);
    expect(html).not.toContain(">Trennen<");
    expect(html).toContain("Bitte den Inhaber oder einen Admin deines Workspaces, Instagram zu verbinden.");
  });

  it("keeps the demo account without Trennen, and lets the others go", () => {
    const html = section([
      account({ id: "acc_demo", username: "demo", demoAccount: true }),
      account({ id: "acc_reviewer", username: "reviewer", demoAccount: false }),
    ]);
    expect(html).toContain("Demo-Konto: bleibt während der Prüfung verbunden");
    expect(html.match(/>Trennen</g)).toHaveLength(1);
    expect(html.indexOf("@demo")).toBeLessThan(html.indexOf("Demo-Konto: bleibt"));
    expect(html.indexOf("Demo-Konto: bleibt")).toBeLessThan(html.indexOf("@reviewer"));
  });

  it("lets the A1 notice take the plain status line's place", () => {
    const html = section([
      account({ connectionLostAt: "2026-11-25T16:45:00.000Z", connectionLostReason: "missing (Meta 100/33)" }),
    ]);
    expect(html).toContain("Verbindung unterbrochen seit");
    expect(html).not.toContain("Empfang von Instagram aktiv");
    expect(html).toMatch(/<a href="\/settings\?connect=1"[^>]*>Neu verbinden<\/a>/);
  });

  it("is in English too", () => {
    const html = section([account()], true, "en");
    expect(html).toContain("Access does not expire");
    expect(html).toContain("Receiving updates from Instagram");
    expect(html).toMatch(/<button[^>]*>Connect Instagram<\/button>/);
  });
});

describe("the account's status line", () => {
  const german = createI18n("de");
  it("says until when the access holds and whether Instagram's updates arrive", () => {
    expect(
      accountStatusLine(
        account({ tokenExpiresAt: "2027-01-19T10:00:00.000Z", webhookSubscribed: false, connectedAt: null }),
        german
      )
    ).toBe("Zugang gültig bis 19.1.2027 · Empfang von Instagram noch nicht eingerichtet: neu verbinden");
    expect(accountStatusLine(account({ provider: "ZERNIO" }), german)).toBe("Über Zernio verbunden");
  });
});

describe("the confirmation after a connect", () => {
  const notice = (query: string, accounts: ConnectionAccount[] = [account()], { canManage = true, demo = false, locale = "de" as Locale } = {}) => {
    navigation.params = new URLSearchParams(query);
    return render(createElement(InstagramConnectNotice, { accounts, canManage, demo }), locale);
  };

  it("shows nothing without a result", () => {
    expect(notice("")).toBe('<div lang="de" class="contents"></div>');
  });

  it("names each connected account with its Page, what the app now does, and New campaign only without campaigns", () => {
    const html = notice("instagram=connected&accounts=acc_1,acc_2", [
      account(),
      account({ id: "acc_2", username: "second", facebookPageStatus: "none", facebookPageName: null, _count: { automations: 0, contacts: 0 } }),
      account({ id: "acc_3", username: "untouched" }),
    ]);
    expect(html).toContain("Instagram ist verbunden");
    expect(html).toContain("@studio");
    expect(html).toContain("Facebook-Seite: Studio Page");
    expect(html).toContain("@second");
    // A missing Page is a warning in the notice.
    expect(html).toMatch(/text-warning[^"]*">Keine Facebook-Seite freigegeben/);
    expect(html).not.toContain("@untouched");
    expect(html.match(/href="\/campaigns\/new"/g)).toHaveLength(1);
    expect(html.indexOf("@second")).toBeLessThan(html.indexOf("/campaigns/new"));
    expect(html).toContain(
      "Jetzt kannst du Kampagnen anlegen: Auf Kommentare mit deinen Stichwörtern geht dann eine DM raus, Button-Tipps werden beantwortet, und unter dem Kommentar erscheint eine öffentliche Antwort."
    );
  });

  it("says how many accounts were skipped, in the singular and the plural", () => {
    expect(notice("instagram=connected&accounts=acc_1&skipped=1")).toContain(
      "1 weiteres Instagram-Konto aus dieser Anmeldung ist schon anderweitig verbunden und wurde nicht noch einmal verbunden."
    );
    expect(notice("instagram=connected&accounts=acc_1&skipped=3")).toContain(
      "3 weitere Instagram-Konten aus dieser Anmeldung sind schon anderweitig verbunden und wurden nicht noch einmal verbunden."
    );
  });

  it("warns about a missing permission, and says an open A2 warning ends by itself", () => {
    const html = notice("instagram=connected&accounts=acc_1&permissions=missing", [
      account({ messagingSilentSince: "2026-11-25T16:00:00.000Z" }),
    ]);
    expect(html).toContain("Meta hat nicht alle Berechtigungen erteilt. Verbinde neu und erlaube alle Berechtigungen.");
    expect(html).toContain(
      "Der Hinweis „Nachrichten kommen nicht an“ verschwindet von selbst, sobald wieder ein Button-Tipp oder eine DM ankommt."
    );
    expect(notice("instagram=connected&accounts=acc_1")).not.toContain("Nachrichten kommen nicht an");
  });

  it("is in English too", () => {
    const html = notice("instagram=connected&accounts=acc_1", [account()], { locale: "en" });
    expect(html).toContain("Instagram is connected");
    expect(html).toContain("Facebook Page: Studio Page");
  });
});

describe("a connect that failed", () => {
  const notice = (query: string, { canManage = true, demo = false } = {}) => {
    navigation.params = new URLSearchParams(query);
    return render(createElement(InstagramConnectNotice, { accounts: [account()], canManage, demo }));
  };
  const RETRY = /<a href="\/settings\?connect=1"[^>]*>Noch mal versuchen<\/a>/;

  it("says what happened in plain words, with Noch mal versuchen and the details in Diagnostics", () => {
    const html = notice("instagram=failed&code=no_account");
    expect(html).toContain("Instagram-Verbindung fehlgeschlagen");
    expect(html).toContain(
      "Meta hat kein Instagram-Konto freigegeben. Starte neu und wähle im Meta-Fenster dein Instagram-Konto aus und, falls vorhanden, die verknüpfte Facebook-Seite. Es muss ein professionelles Konto sein."
    );
    expect(html).toContain("Die Details stehen in der Diagnose.");
    expect(html).toMatch(RETRY);
  });

  it("has a text for every kind", () => {
    const german = de as Record<string, string>;
    for (const [kind, key] of Object.entries(CONNECT_FAILURE_TEXT)) {
      expect(notice(`instagram=failed&code=${kind}`)).toContain(german[key]);
    }
  });

  it("shows the unknown text for an unknown code, an old reason link or an unknown status, and never the reason", () => {
    for (const query of [
      "instagram=failed&code=nope",
      "instagram=failed&reason=Token%20exchange%20failed%3A%20Invalid%20redirect_uri",
      "instagram=weird",
    ]) {
      const html = notice(query);
      expect(html).toContain("Das Verbinden hat nicht geklappt. Versuch es noch einmal. Klappt es wieder nicht, wende dich an den Support.");
      expect(html).not.toMatch(/Token exchange|redirect_uri|font-mono/);
    }
  });

  it("explains a declined prompt, an expired sign-in and an account of another workspace, each with Noch mal versuchen", () => {
    expect(notice("instagram=denied")).toContain(
      "Du hast das Meta-Fenster geschlossen oder die Berechtigungen nicht erlaubt. Starte neu und erlaube alle Berechtigungen."
    );
    expect(notice("instagram=invalid")).toContain(
      "Die Anmeldung bei Meta hat länger als 30 Minuten gedauert oder kam unvollständig zurück. Starte bitte neu."
    );
    for (const status of ["denied", "invalid", "already_connected"]) {
      expect(notice(`instagram=${status}`)).toMatch(RETRY);
      expect(notice(`instagram=${status}`)).not.toContain("Diagnose");
    }
  });

  it("names no variable for a missing setup, and offers no retry there or when forbidden", () => {
    const html = notice("instagram=misconfigured&missing=META_APP_ID,ENCRYPTION_KEY");
    expect(html).toContain("Die Verbindung zu Instagram ist auf diesem Server noch nicht eingerichtet.");
    expect(html).toContain("Die Details stehen in der Diagnose.");
    expect(html).not.toMatch(/META_APP_ID|ENCRYPTION_KEY|docs\/setup\.md|Umgebungsvariablen/);
    expect(html).not.toMatch(RETRY);
    const forbidden = notice("instagram=forbidden");
    expect(forbidden).toContain("Nur Inhaber und Admins des Workspaces können ein Instagram-Konto verbinden.");
    expect(forbidden).not.toMatch(RETRY);
  });

  it("leaves out Diagnostics for members and in the demo workspace, and the retry for members", () => {
    const member = notice("instagram=failed&code=unavailable", { canManage: false });
    expect(member).not.toContain("Diagnose");
    expect(member).not.toMatch(RETRY);
    const demo = notice("instagram=failed&code=unavailable", { demo: true });
    expect(demo).not.toContain("Diagnose");
    expect(demo).toMatch(RETRY);
  });

  it("renders a result handed to it directly the same way", () => {
    const html = render(
      createElement(ConnectNoticeView, {
        result: { status: "failed", kind: "expired" },
        accounts: [],
        canManage: true,
        demo: false,
      })
    );
    expect(html).toContain("Die Anmeldung bei Meta ist abgelaufen oder wurde unterbrochen. Starte bitte neu.");
  });
});

describe("the question before Trennen", () => {
  it("says what goes with the account, with the counts, that connecting again keeps everything, and that opt-outs stay (B5)", () => {
    expect(disconnectConfirmText(createI18n("de"), { account: "studio", campaigns: 3, contacts: 41 })).toBe(
      "@studio trennen? Dabei wird auch alles gelöscht, was zu diesem Konto gehört: die Kampagnen (3), die Kontakte mit Tags und Angebotsverlauf (41), die DM-Protokolle, die Link-Statistik und der Follower-Verlauf. Das lässt sich nicht rückgängig machen. Um eine Verbindung zu reparieren, tippe stattdessen auf „Instagram verbinden“: Beim Neu-Verbinden bleibt alles erhalten. Abmeldungen bleiben auch nach dem Neu-Verbinden bestehen."
    );
    expect(disconnectConfirmText(createI18n("en"), { account: "studio", campaigns: 1, contacts: 0 })).toContain(
      "its campaigns (1), its contacts with their tags and offer history (0)"
    );
  });
});

describe("the texts", () => {
  const keys = [
    "Before you connect",
    ...CONNECT_CHECKLIST,
    "Reconnecting works the same way and keeps your campaigns, contacts and statistics. You connect another Instagram account the same way.",
    "Continue to Meta",
    "Ask your workspace owner or an admin to connect Instagram.",
    "Instagram is connected",
    "Connected since {date}",
    "Access does not expire",
    "Access valid until {date}",
    "Receiving updates from Instagram",
    "Not receiving updates from Instagram yet: reconnect",
    "The account could not be disconnected. Reload the page and try again.",
    "Demo account: stays connected during the review",
    "The demo account stays connected during the review. To test disconnecting, connect your own Instagram account and disconnect that one.",
    "The details are in Diagnostics.",
    ...Object.values(CONNECT_FAILURE_TEXT),
  ];

  it("are in every catalog", () => {
    for (const catalog of [de, ptBR, ru, zhTW] as Record<string, string>[]) {
      for (const key of keys) expect(catalog[key], key).toBeTruthy();
    }
  });

  it("no longer carry the old label or the old hints", () => {
    for (const catalog of [de, ptBR, ru, zhTW] as Record<string, string>[]) {
      for (const gone of [
        // The old label, built from parts: the repository holds it nowhere (B3-1).
        ["Connect using your own", "Meta app"].join(" "),
        "Token expires",
        "Webhook ready",
        "these environment variables",
        "The login link was missing or older than 10 minutes. Click Connect Instagram to start a fresh attempt.",
      ]) {
        expect(Object.hasOwn(catalog, gone), gone).toBe(false);
      }
      expect(Object.keys(catalog).some((key) => key.startsWith("In the Meta window, choose your Instagram account"))).toBe(false);
    }
  });
});
