import { getI18n } from "@/lib/i18n/server";

/**
 * B1: what Diagnostics and API & MCP show in the app review's demo
 * workspace instead of the page (their APIs answer 403 as well).
 */
export default async function DemoUnavailable() {
  const { t } = await getI18n();
  return (
    <div className="mx-auto max-w-2xl">
      <div className="panel rounded p-6">
        <p className="text-sm text-foreground">{t("Not available in the demo workspace.")}</p>
      </div>
    </div>
  );
}
