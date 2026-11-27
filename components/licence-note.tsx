"use client";

/**
 * B9: "Based on OpenReply (MIT licence)" in the sidebar's footer and on the
 * login page, linking to the full licence text (/licenses). The MIT licence
 * asks for its notice to stay with the software.
 */

import Link from "next/link";
import { UPSTREAM_LICENCE, UPSTREAM_PROJECT } from "@/lib/brand";
import { useI18n } from "@/lib/i18n/provider";

export const LICENSES_PATH = "/licenses";

export default function LicenceNote({ className = "" }: { className?: string }) {
  const { t } = useI18n();
  return (
    <Link
      href={LICENSES_PATH}
      className={`text-xs text-muted underline-offset-2 hover:text-foreground hover:underline ${className}`.trim()}
    >
      {t("Based on {project} ({licence} licence)", {
        project: UPSTREAM_PROJECT,
        licence: UPSTREAM_LICENCE,
      })}
    </Link>
  );
}
