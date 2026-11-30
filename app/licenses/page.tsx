/**
 * B9: the open-source licence this product is based on, linked as "Licences"
 * in the legal links of the sidebar and of the login page (S9-A3,
 * lib/legal-links.ts). Public: the proxy's matcher leaves it out and
 * next.config.ts sends it nowhere, so it opens without signing in.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { PRODUCT_NAME, UPSTREAM_PROJECT } from "@/lib/brand";
import { getI18n } from "@/lib/i18n/server";
import { LICENCE_TEXT } from "./licence-text";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getI18n();
  return { title: `${t("Open-source licences")} - ${PRODUCT_NAME}` };
}

export default async function LicensesPage() {
  const { t } = await getI18n();
  return (
    <main className="min-h-screen px-6 py-10">
      <div className="mx-auto w-full max-w-2xl">
        <h1 className="text-2xl font-semibold text-foreground">
          {t("Open-source licences")}
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-muted">
          {t("{product} is based on {project}, which is published under the following licence.", {
            product: PRODUCT_NAME,
            project: UPSTREAM_PROJECT,
          })}
        </p>
        <pre className="panel mt-6 overflow-x-auto whitespace-pre-wrap break-words rounded p-6 font-mono text-xs leading-relaxed text-foreground">
          {LICENCE_TEXT}
        </pre>
        {/* The installed home-screen app has no back button of its own. The
            login sends someone who is signed in on to the dashboard. */}
        <p className="mt-6 text-sm">
          <Link href="/login" className="text-accent hover:underline">
            {t("Back")}
          </Link>
        </p>
      </div>
    </main>
  );
}
