"use client";

/**
 * B4: an Instagram account's Facebook Page, one line under the account in
 * Settings and in the connect notice: "Facebook-Seite: …" (linked to the
 * Page on Facebook), or why there is none. Unified login accounts only; the
 * rules are in lib/instagram/facebook-page.ts.
 */

import { useI18n } from "@/lib/i18n/provider";
import {
  facebookPageLine,
  type FacebookPageFields,
  type PageLineTone,
} from "@/lib/instagram/facebook-page";

const TONE_CLASSES: Record<PageLineTone, string> = {
  normal: "text-foreground",
  warning: "text-warning",
  muted: "text-muted",
};

export default function FacebookPageLine({
  account,
  place = "row",
}: {
  account: FacebookPageFields;
  /** In the connect notice, a missing Page is a warning; in the account row it stays muted. */
  place?: "row" | "notice";
}) {
  const i18n = useI18n();
  const line = facebookPageLine(account, i18n, { place });
  if (!line) return null;
  return (
    <div className="mt-1 text-xs">
      <p className={`break-words ${TONE_CLASSES[line.tone]}`}>
        {line.href ? (
          <a
            href={line.href}
            target="_blank"
            rel="noopener noreferrer"
            className="underline decoration-dotted underline-offset-2 hover:decoration-solid"
          >
            {line.text}
          </a>
        ) : (
          line.text
        )}
      </p>
      {line.hint && <p className="mt-0.5 text-muted">{line.hint}</p>}
    </div>
  );
}
