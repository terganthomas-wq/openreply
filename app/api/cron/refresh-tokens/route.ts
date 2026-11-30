import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { decryptToken, encryptToken } from "@/lib/meta/oauth";
import { refreshLongLivedToken } from "@/lib/meta/client";
import { runServiceAlarmCronStep } from "@/lib/ops/service-alarm";
import { remindReviewLoginExpiry } from "@/lib/review-login/expiry";

const DAYS_BEFORE_EXPIRY = 10;

// S9-D1: the service alarm's database check may wait 10 seconds for a second
// try, and its mail may take a few more; the token refresh still has room.
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET || process.env.NEXTAUTH_SECRET;

  if (authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  // B1: the e-mails 14 and 3 days before the app review sign-in ends. Its
  // own step: whatever happens to it, the token refresh below runs, and the
  // other way round.
  let reviewLoginReminder: string;
  try {
    reviewLoginReminder = (await remindReviewLoginExpiry(new Date())).outcome;
  } catch (error) {
    console.error(
      "[Cron] App review sign-in reminder failed:",
      error instanceof Error ? error.message : error
    );
    reviewLoginReminder = "error";
  }

  // S9-D1: the service alarm's daily check, with a database check of its
  // own whose result it keeps (lib/ops/service-alarm.ts). Also its own step,
  // before the database work below, which fails when the database does.
  let serviceAlarm: string;
  try {
    serviceAlarm = (await runServiceAlarmCronStep()).outcome;
  } catch (error) {
    console.error(
      "[Cron] Service alarm check failed:",
      error instanceof Error ? error.name : "unknown"
    );
    serviceAlarm = "error";
  }

  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() + DAYS_BEFORE_EXPIRY);
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const usageReset = await prisma.workspace.updateMany({
    where: { usagePeriodStart: { lt: monthStart } },
    data: {
      usagePeriodStart: monthStart,
      dmsSentThisPeriod: 0,
    },
  });

  const accountsToRefresh = await prisma.instagramAccount.findMany({
    where: {
      accessToken: { not: "" },
      provider: "META",
      // Unified login tokens cannot be refreshed with ig_refresh_token; one
      // that expires needs the client to connect again.
      metaLogin: "INSTAGRAM",
      tokenExpiresAt: {
        not: null,
        lte: cutoffDate,
      },
    },
    select: {
      id: true,
      workspaceId: true,
      username: true,
      accessToken: true,
    },
  });

  const results: Array<{
    instagramAccountId: string;
    username: string;
    status: "refreshed" | "failed";
    error?: string;
  }> = [];

  for (const account of accountsToRefresh) {
    try {
      const currentToken = decryptToken(account.accessToken);
      const { accessToken: newToken, expiresIn } =
        await refreshLongLivedToken(currentToken);
      const encryptedToken = encryptToken(newToken);
      const newExpiry = new Date(Date.now() + expiresIn * 1000);

      await prisma.instagramAccount.update({
        where: { id: account.id },
        data: {
          accessToken: encryptedToken,
          tokenExpiresAt: newExpiry,
        },
      });

      results.push({
        instagramAccountId: account.id,
        username: account.username,
        status: "refreshed",
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Unknown error";
      await prisma.operationalEvent.create({
        data: {
          workspaceId: account.workspaceId,
          source: "TOKEN_REFRESH",
          level: "ERROR",
          message: `Token refresh failed for @${account.username}: ${errorMessage}`,
          payload: {
            instagramAccountId: account.id,
            username: account.username,
          },
        },
      });

      results.push({
        instagramAccountId: account.id,
        username: account.username,
        status: "failed",
        error: errorMessage,
      });
    }
  }

  return NextResponse.json({
    success: true,
    data: {
      totalProcessed: accountsToRefresh.length,
      workspacesReset: usageReset.count,
      results,
      reviewLoginReminder,
      serviceAlarm,
    },
  });
}
