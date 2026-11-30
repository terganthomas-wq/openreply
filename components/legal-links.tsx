"use client";

/**
 * S9-A2/A3 (Meta submission plan, part B, Sammel-Stufe): the row
 * "Privacy · Terms · Legal notice · Help · Licences" under the sidebar's
 * sign-out and at the bottom of the login page. Which links there are, and
 * where they lead, comes from lib/legal-links.ts.
 *
 * Plain anchors, not next/link: /privacy and /terms are then full page loads,
 * which the server answers with its redirect to the operator's pages
 * (next.config.ts). In the sidebar the legal pages open in a new tab, so the
 * dashboard stays as it was; on the login page they open in the same tab. A
 * mailto: link never gets a new tab (some browsers would leave an empty one
 * behind), and "Licences" always opens in the same tab: /licenses has its own
 * way back.
 */

import { Fragment } from "react";
import type { StaticMessageKey } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";
import { isMailLink, type LegalLink, type LegalLinkKind } from "@/lib/legal-links";

const LABELS: Record<LegalLinkKind, StaticMessageKey> = {
  privacy: "Privacy",
  terms: "Terms",
  imprint: "Legal notice",
  help: "Help",
  licences: "Licences",
};

export default function LegalLinks({
  links,
  newTab = false,
  className = "",
}: {
  links: readonly LegalLink[];
  /** The sidebar's variant: the legal pages open in a new tab. */
  newTab?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <nav
      aria-label={t("Legal information")}
      className={`text-xs leading-relaxed text-muted ${className}`.trim()}
    >
      {links.map((link, index) => {
        const opensTab = newTab && link.kind !== "licences" && !isMailLink(link);
        return (
          <Fragment key={link.kind}>
            {index > 0 ? " " : null}
            {/* A line breaks between the links, never inside one. */}
            <span className="whitespace-nowrap">
              <a
                href={link.href}
                {...(opensTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                className="underline-offset-2 hover:text-foreground hover:underline"
              >
                {t(LABELS[link.kind])}
              </a>
              {index < links.length - 1 ? <span aria-hidden="true"> ·</span> : null}
            </span>
          </Fragment>
        );
      })}
    </nav>
  );
}
