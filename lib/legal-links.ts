/**
 * S9-A2/A3 (Meta submission plan, part B, Sammel-Stufe): the row of legal
 * links under the sidebar's sign-out and at the bottom of the login page, in
 * this order: privacy, terms, legal notice, help, licences
 * (components/legal-links.tsx shows it).
 *
 * - Privacy and terms are always there: /privacy and /terms redirect to the
 *   operator's own pages when LEGAL_PRIVACY_URL and LEGAL_TERMS_URL are set
 *   (next.config.ts, fixed at build time); otherwise the bundled pages answer.
 * - The legal notice comes from LEGAL_IMPRINT_URL (https:// only) and help
 *   from HELP_URL (https:// or mailto: with one address), each only when it is
 *   set. An invalid value (http, javascript:, spaces) is left out, with one
 *   console warning per variable and process that never shows the value.
 * - Licences are always there: /licenses holds the licence text of the
 *   project this is based on, whose notice goes with the software.
 *
 * Pure, the environment comes in as a parameter: only the server passes
 * process.env (the login page per request, the dashboard layout).
 */

/** The public page with the whole licence text (app/licenses/page.tsx). */
export const LICENSES_PATH = "/licenses";

export type LegalLinkKind = "privacy" | "terms" | "imprint" | "help" | "licences";

export interface LegalLink {
  kind: LegalLinkKind;
  href: string;
}

type Env = Record<string, string | undefined>;

// One address after mailto:, with no query, path or second address.
const MAILTO = /^mailto:([^@\s?#/,;<>()"']+@[^@\s?#/,;<>()"']+\.[^@\s?#/,;<>()"']+)$/i;

/** An absolute https:// address, normalized; null for anything else. */
function httpsUrl(value: string): string | null {
  if (/\s/.test(value) || !/^https:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname === "" || url.username || url.password) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

/** mailto: with exactly one address; null for anything else. */
function mailtoUrl(value: string): string | null {
  const match = MAILTO.exec(value);
  return match ? `mailto:${match[1]}` : null;
}

const warned = new Set<string>();

function optionalLink(
  env: Env,
  name: "LEGAL_IMPRINT_URL" | "HELP_URL",
  parse: (value: string) => string | null,
  expected: string
): string | null {
  const value = env[name]?.trim();
  if (!value) return null;
  const href = parse(value);
  if (href === null && !warned.has(name)) {
    warned.add(name);
    console.warn(`[Legal links] ${name} is not ${expected}: its link is left out`);
  }
  return href;
}

/** The row for this environment: privacy, terms, legal notice, help, licences. */
export function legalLinks(env: Env): LegalLink[] {
  const imprint = optionalLink(env, "LEGAL_IMPRINT_URL", httpsUrl, "an https:// address");
  const help = optionalLink(
    env,
    "HELP_URL",
    (value) => httpsUrl(value) ?? mailtoUrl(value),
    "an https:// address or mailto: with one address"
  );
  const links: LegalLink[] = [
    { kind: "privacy", href: "/privacy" },
    { kind: "terms", href: "/terms" },
  ];
  if (imprint) links.push({ kind: "imprint", href: imprint });
  if (help) links.push({ kind: "help", href: help });
  links.push({ kind: "licences", href: LICENSES_PATH });
  return links;
}

/** Whether the link opens the mail program: it never gets a new tab. */
export function isMailLink(link: LegalLink): boolean {
  return link.href.startsWith("mailto:");
}
