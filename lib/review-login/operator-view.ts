/**
 * B1/B2 (Meta submission plan, part B, amendment D): what the operator sees
 * of the app review in Diagnostics. The demo workspace has no Diagnostics of
 * its own, and the operator's Diagnostics shows only the operator's
 * workspace, so without this nobody would see that the demo account lost
 * its connection, hit a Meta limit or failed to send while Meta reviews.
 *
 * Only for the operators of the installation (OPERATOR_EMAILS, by the
 * signed-in user's address), and only outside the demo workspace:
 * - the review sign-in's state, "on until …" and the warning from 14 days
 *   before the end, so later customers of the installation never see it;
 * - per demo workspace: its accounts (connection lost, button taps missing,
 *   paused for a Meta limit), its 20 newest events (Meta usage warnings,
 *   pauses, failed jobs carry its workspace), its 10 newest DM failures and
 *   skips and its 10 newest failed webhook deliveries.
 */

import type { DmStatus } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import {
  connectionLostCode,
  connectionLostKind,
  type ConnectionLostKind,
} from "@/lib/instagram/connection-incident";
import { messagingSilenceOf } from "@/lib/instagram/messaging-silence-incident";
import { eventDetail, type EventDetail } from "@/lib/ops/event-details";
import { isOperator, operatorEmails } from "@/lib/ops/operators";
import { readAccountPauses } from "@/lib/queue/account-pause";
import { readReviewLoginConfig, reviewDaysLeft } from "./config";

/** At most this many demo workspaces are shown (normally one). */
const MAX_DEMO_WORKSPACES = 3;

export interface ReviewLoginStatus {
  /** The last valid day, YYYY-MM-DD. */
  until: string;
  daysLeft: number;
}

export interface DemoWorkspaceReport {
  id: string;
  name: string;
  accounts: Array<{
    username: string;
    connectionLost: {
      since: string;
      reason: ConnectionLostKind;
      code: string | null;
      alertSentAt: string | null;
    } | null;
    messagingSilentSince: string | null;
    paused: { resumeAt: string; waiting: number | null } | null;
  }>;
  operationalEvents: Array<{
    id: string;
    source: string;
    level: string;
    message: string;
    createdAt: Date;
    resolvedAt: Date | null;
    detail: EventDetail | null;
  }>;
  dmFailures: Array<{
    id: string;
    status: string;
    commentText: string;
    textRemovedAt: Date | null;
    errorMessage: string | null;
    updatedAt: Date;
    automation: { name: string };
  }>;
  webhookFailures: Array<{
    id: string;
    object: string | null;
    errorMessage: string | null;
    createdAt: Date;
  }>;
}

/**
 * Whether the signed-in user is an operator. No query while OPERATOR_EMAILS
 * is unset; otherwise one look at the user's address.
 */
export async function isOperatorUser(
  userId: string,
  env: Record<string, string | undefined> = process.env
): Promise<boolean> {
  if (operatorEmails(env).length === 0) return false;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true },
  });
  return isOperator(user?.email, env);
}

/** The review sign-in's end date while it is on, or null. */
export function reviewLoginStatus(
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env
): ReviewLoginStatus | null {
  const config = readReviewLoginConfig(env, now);
  return config ? { until: config.until, daysLeft: reviewDaysLeft(config, now) } : null;
}

// The DM failures and skips the operator's own Diagnostics lists.
const DM_FAILURE_STATUSES: DmStatus[] = [
  "FAILED",
  "SKIPPED_RATE_LIMIT",
  "SKIPPED_PLAN_LIMIT",
  "SKIPPED_NO_MATCH",
];

/** What Diagnostics shows of each demo workspace. */
export async function demoWorkspaceReports(now: number = Date.now()): Promise<DemoWorkspaceReport[]> {
  const workspaces = await prisma.workspace.findMany({
    where: { reviewDemo: true },
    orderBy: { createdAt: "asc" },
    take: MAX_DEMO_WORKSPACES,
    select: { id: true, name: true },
  });

  return Promise.all(
    workspaces.map(async (workspace): Promise<DemoWorkspaceReport> => {
      const [accounts, events, dmFailures, webhookFailures] = await Promise.all([
        prisma.instagramAccount.findMany({
          where: { workspaceId: workspace.id },
          orderBy: { connectedAt: "asc" },
          select: {
            id: true,
            instagramId: true,
            username: true,
            connectionLostAt: true,
            connectionLostReason: true,
            connectionAlertSentAt: true,
            connectionAlertCount: true,
            messagingSilentSince: true,
          },
        }),
        prisma.operationalEvent.findMany({
          where: { workspaceId: workspace.id },
          orderBy: { createdAt: "desc" },
          take: 20,
          select: {
            id: true,
            source: true,
            level: true,
            message: true,
            createdAt: true,
            resolvedAt: true,
            payload: true,
          },
        }),
        prisma.dmLog.findMany({
          where: { workspaceId: workspace.id, status: { in: DM_FAILURE_STATUSES } },
          orderBy: { updatedAt: "desc" },
          take: 10,
          select: {
            id: true,
            status: true,
            commentText: true,
            textRemovedAt: true,
            errorMessage: true,
            updatedAt: true,
            automation: { select: { name: true } },
          },
        }),
        prisma.webhookEvent.findMany({
          where: { workspaceId: workspace.id, status: "FAILED" },
          orderBy: { createdAt: "desc" },
          take: 10,
          select: { id: true, object: true, errorMessage: true, createdAt: true },
        }),
      ]);
      const pauses = await readAccountPauses(accounts, now);
      return {
        id: workspace.id,
        name: workspace.name,
        accounts: accounts.map((account) => {
          const pause = pauses.find((entry) => entry.username === account.username);
          return {
            username: account.username,
            connectionLost: account.connectionLostAt
              ? {
                  since: account.connectionLostAt.toISOString(),
                  reason: connectionLostKind(account.connectionLostReason),
                  code: connectionLostCode(account.connectionLostReason),
                  alertSentAt:
                    account.connectionAlertCount > 0 && account.connectionAlertSentAt
                      ? account.connectionAlertSentAt.toISOString()
                      : null,
                }
              : null,
            messagingSilentSince: messagingSilenceOf(account)?.since ?? null,
            paused: pause ? { resumeAt: pause.resumeAt, waiting: pause.waiting } : null,
          };
        }),
        // The payload stays on the server, as for the operator's own events.
        operationalEvents: events.map(({ payload, ...event }) => ({
          ...event,
          detail: eventDetail(payload),
        })),
        dmFailures,
        webhookFailures,
      };
    })
  );
}
