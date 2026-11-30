/**
 * S9-A2/A3 (Meta submission plan, part B, Sammel-Stufe): the legal links
 * under the sidebar's sign-out and at the bottom of the login page. Privacy,
 * terms and licences are always there; the legal notice (https:// only) and
 * help (https:// or mailto: with one address) only with a valid value of
 * LEGAL_IMPRINT_URL and HELP_URL. The row is plain anchors in a nav; in the
 * sidebar the legal pages open in a new tab, a mailto: link and "Licences"
 * never do.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import LegalLinks from "../components/legal-links";
import type { Locale } from "../lib/i18n";
import { I18nProvider } from "../lib/i18n/provider";
import { LICENSES_PATH, legalLinks, type LegalLink } from "../lib/legal-links";

const IMPRINT = "https://example.test/impressum";
const HELP_MAIL = "mailto:help@example.test";
const BASIC = [
  { kind: "privacy", href: "/privacy" },
  { kind: "terms", href: "/terms" },
  { kind: "licences", href: "/licenses" },
];

function row(links: readonly LegalLink[], locale: Locale = "de", newTab = false) {
  const element = createElement(LegalLinks, { links, newTab });
  // A .ts test has no JSX, and the provider's props require children.
  // eslint-disable-next-line react/no-children-prop
  return renderToStaticMarkup(createElement(I18nProvider, { locale, children: element }));
}

/** Each anchor of the markup: its href, its label and whether it opens a tab. */
function anchors(html: string) {
  return [...html.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map(([, attributes, label]) => ({
    href: /href="([^"]*)"/.exec(attributes)?.[1],
    label,
    newTab: /target="_blank"/.test(attributes),
    rel: /rel="([^"]*)"/.exec(attributes)?.[1] ?? null,
  }));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("which links there are", () => {
  it("lists privacy, terms, legal notice, help and licences in this order", () => {
    expect(legalLinks({ LEGAL_IMPRINT_URL: IMPRINT, HELP_URL: HELP_MAIL })).toEqual([
      { kind: "privacy", href: "/privacy" },
      { kind: "terms", href: "/terms" },
      { kind: "imprint", href: IMPRINT },
      { kind: "help", href: HELP_MAIL },
      { kind: "licences", href: LICENSES_PATH },
    ]);
    expect(LICENSES_PATH).toBe("/licenses");
  });

  it("has privacy, terms and licences without the two variables", () => {
    expect(legalLinks({})).toEqual(BASIC);
    expect(legalLinks({ LEGAL_IMPRINT_URL: "", HELP_URL: "   " })).toEqual(BASIC);
  });

  it("takes help as an https:// page too, and trims both values", () => {
    expect(
      legalLinks({ LEGAL_IMPRINT_URL: ` ${IMPRINT} `, HELP_URL: "https://example.test/help" })
    ).toEqual([
      BASIC[0],
      BASIC[1],
      { kind: "imprint", href: IMPRINT },
      { kind: "help", href: "https://example.test/help" },
      BASIC[2],
    ]);
  });

  it("accepts mailto: for help only, with one address and nothing after it", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(legalLinks({ HELP_URL: "MAILTO:help@example.test" }).map((link) => link.href)).toContain(
      HELP_MAIL
    );
    expect(legalLinks({ LEGAL_IMPRINT_URL: HELP_MAIL })).toEqual(BASIC);
    for (const help of [
      "mailto:help@example.test,other@example.test",
      "mailto:help@example.test?subject=Hilfe",
      "mailto:",
      "mailto:help",
      "help@example.test",
    ]) {
      expect(legalLinks({ HELP_URL: help }), help).toEqual(BASIC);
    }
  });

  it.each([
    ["http", "http://example.test/impressum"],
    ["javascript:", "javascript:alert(1)"],
    ["a space", "https://example.test/im pressum"],
    ["no host", "https://"],
    ["credentials", "https://user:secret@example.test/impressum"],
    ["a relative path", "/impressum"],
  ])("leaves out a value with %s", (_case, value) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(legalLinks({ LEGAL_IMPRINT_URL: value, HELP_URL: value })).toEqual(BASIC);
  });

  it("warns once per variable and process, without the value", async () => {
    vi.resetModules();
    const fresh = await import("../lib/legal-links");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fresh.legalLinks({ LEGAL_IMPRINT_URL: "http://example.test/a", HELP_URL: "javascript:alert(1)" });
    fresh.legalLinks({ LEGAL_IMPRINT_URL: "http://example.test/b", HELP_URL: "javascript:alert(2)" });
    expect(warn).toHaveBeenCalledTimes(2);
    const said = JSON.stringify(warn.mock.calls);
    expect(said).toContain("LEGAL_IMPRINT_URL");
    expect(said).toContain("HELP_URL");
    expect(said).not.toContain("example.test");
    expect(said).not.toContain("alert");
    // A valid value warns nothing.
    fresh.legalLinks({ LEGAL_IMPRINT_URL: IMPRINT, HELP_URL: HELP_MAIL });
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("the row", () => {
  const ALL = legalLinks({ LEGAL_IMPRINT_URL: IMPRINT, HELP_URL: HELP_MAIL });

  it("says Datenschutz · AGB · Impressum · Hilfe · Lizenzen in German, in a nav", () => {
    const html = row(ALL, "de");
    expect(html).toMatch(/^<div lang="de" class="contents"><nav aria-label="Rechtliches"/);
    expect(anchors(html).map((link) => [link.label, link.href])).toEqual([
      ["Datenschutz", "/privacy"],
      ["AGB", "/terms"],
      ["Impressum", IMPRINT],
      ["Hilfe", HELP_MAIL],
      ["Lizenzen", "/licenses"],
    ]);
    // One dot between two links, none after the last.
    expect(html.match(/ ·<\/span>/g)).toHaveLength(4);
  });

  it("says Privacy · Terms · Legal notice · Help · Licences in English", () => {
    const html = row(ALL, "en");
    expect(html).toContain('aria-label="Legal information"');
    expect(anchors(html).map((link) => link.label)).toEqual([
      "Privacy",
      "Terms",
      "Legal notice",
      "Help",
      "Licences",
    ]);
  });

  it("opens every link in the same tab on the login page", () => {
    expect(anchors(row(ALL)).every((link) => !link.newTab && link.rel === null)).toBe(true);
  });

  it("opens the legal pages in a new tab in the sidebar, never a mailto: link or the licences", () => {
    expect(anchors(row(ALL, "de", true)).map((link) => [link.label, link.newTab, link.rel])).toEqual([
      ["Datenschutz", true, "noopener noreferrer"],
      ["AGB", true, "noopener noreferrer"],
      ["Impressum", true, "noopener noreferrer"],
      ["Hilfe", false, null],
      ["Lizenzen", false, null],
    ]);
    const webHelp = legalLinks({ HELP_URL: "https://example.test/help" });
    expect(anchors(row(webHelp, "de", true)).find((link) => link.label === "Hilfe")).toMatchObject({
      newTab: true,
      rel: "noopener noreferrer",
    });
  });

  it("shows three links without the two variables", () => {
    expect(anchors(row(legalLinks({}))).map((link) => link.label)).toEqual([
      "Datenschutz",
      "AGB",
      "Lizenzen",
    ]);
  });
});
