import type { Metadata } from "next";
import { I18nProvider } from "@/lib/i18n/provider";
import { getI18n } from "@/lib/i18n/server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import DashboardShell from "@/components/dashboard-shell";
import { auth } from "@/lib/auth";
import { PRODUCT_NAME } from "@/lib/brand";
import { prisma } from "@/lib/db/client";
import { legalLinks } from "@/lib/legal-links";
import { ensureWorkspaceForUser } from "@/lib/workspace";
import { canManageWorkspace } from "@/lib/workspace-access";
import { isReviewToken, SESSION_COOKIE_NAMES } from "@/lib/review-login/cookies";
import {
  connectionIncidentOf,
  type ConnectionIncident,
} from "@/lib/instagram/connection-incident";
import {
  messagingSilenceOf,
  type MessagingSilenceIncident,
} from "@/lib/instagram/messaging-silence-incident";

// B9: every dashboard page carries the product's own name (lib/brand.ts).
export const metadata: Metadata = { title: PRODUCT_NAME };

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { locale } = await getI18n();
  const session = await auth();

  if (!session?.user?.id) {
    // B1: a reviewer session ends while its cookie stays in the browser, and
    // /login with a session cookie leads back here. /session-ended clears
    // that cookie (a layout cannot). Only a cookie of the reviewer sign-in
    // goes there: any other cookie without a session goes to /login as
    // before, so a database error never clears the operator's cookie.
    const cookieStore = await cookies();
    const reviewer = SESSION_COOKIE_NAMES.some((name) =>
      isReviewToken(cookieStore.get(name)?.value)
    );
    redirect(reviewer ? "/session-ended" : "/login");
  }

  const workspace = await ensureWorkspaceForUser(
    session.user.id,
    session.user.email
  );
  const [accounts, membership] = await Promise.all([
    prisma.instagramAccount.findMany({
      where: { workspaceId: workspace.id },
      orderBy: { connectedAt: "desc" },
      // The incident fields feed the banners about a lost connection (A1)
      // and about missing messaging events (A2).
      select: {
        id: true,
        username: true,
        connectionLostAt: true,
        connectionLostReason: true,
        messagingSilentSince: true,
      },
    }),
    // The menu leaves out what only owners and admins can use. Without a
    // membership row the user is the workspace's owner, as everywhere else
    // (lib/workspace-access.ts).
    prisma.workspaceMember.findUnique({
      where: {
        workspaceId_userId: { workspaceId: workspace.id, userId: session.user.id },
      },
      select: { role: true },
    }),
  ]);

  // Accounts whose connection Meta dropped: a banner above every page with
  // "Neu verbinden". The layout renders on a full page load (the reconnect
  // ends with one), not on every navigation within the dashboard.
  const connectionIncidents = accounts
    .map(connectionIncidentOf)
    .filter((incident): incident is ConnectionIncident => incident !== null);
  // Accounts whose button taps, DMs and read receipts no longer arrive (A2),
  // unless their connection is lost: that banner already covers them.
  const messagingSilences = accounts
    .map(messagingSilenceOf)
    .filter((silence): silence is MessagingSilenceIncident => silence !== null);

  return (
    <I18nProvider locale={locale}>
      <DashboardShell
        workspaceName={workspace.name}
        instagramUsername={accounts[0]?.username ?? null}
        instagramAccountCount={accounts.length}
        canManage={canManageWorkspace(membership?.role ?? "OWNER")}
        demo={workspace.reviewDemo}
        connectionIncidents={connectionIncidents}
        messagingSilences={messagingSilences}
        // S9-A2: the legal notice and help come from the server's variables.
        legalLinks={legalLinks(process.env)}
      >
        {children}
      </DashboardShell>
    </I18nProvider>
  );
}
