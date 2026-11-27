import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import {
  DEMO_ACCOUNT_LOCKED,
  findDemoAccountId,
  mailDemoDisconnect,
} from "@/lib/review-login/demo-account";
import {
  canManageWorkspace,
  getCurrentWorkspaceContext,
  isReviewDemo,
} from "@/lib/workspace-access";

// A cuid is 25 characters; anything longer is not an account row id.
const MAX_ID_LENGTH = 64;

/**
 * Disconnect one Instagram account (B3, Meta submission plan, part B).
 * Deleting the row cascades to its campaigns, contacts, DM logs, link clicks
 * and follower history, so the route needs the account: without a valid
 * `instagramAccountId` it answers 400, for another workspace's account 404,
 * and it deletes nothing. It used to delete every account of the workspace
 * when the body named none.
 */
export async function POST(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  if (!canManageWorkspace(context.role)) {
    return NextResponse.json(
      { success: false, error: "Only owners and admins can disconnect accounts" },
      { status: 403 }
    );
  }

  const body: unknown = await request.json().catch(() => null);
  const id =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as { instagramAccountId?: unknown }).instagramAccountId
      : undefined;
  if (typeof id !== "string" || id.trim() === "" || id.length > MAX_ID_LENGTH) {
    return NextResponse.json(
      { success: false, error: "instagramAccountId is required" },
      { status: 400 }
    );
  }

  const account = await prisma.instagramAccount.findFirst({
    where: { id, workspaceId: context.workspaceId },
    select: {
      username: true,
      _count: { select: { automations: true, contacts: true } },
    },
  });
  if (!account) {
    return NextResponse.json(
      { success: false, error: "Instagram account not found" },
      { status: 404 }
    );
  }

  // The app review's demo account stays (plan S5 amendment C): the
  // reviewers could not set it up again.
  const demo = isReviewDemo(context);
  if (demo && (await findDemoAccountId(context.workspaceId)) === id) {
    return NextResponse.json(
      { success: false, error: DEMO_ACCOUNT_LOCKED },
      { status: 403 }
    );
  }

  const deleted = await prisma.instagramAccount.deleteMany({
    where: { workspaceId: context.workspaceId, id },
  });
  if (deleted.count === 0) {
    // Gone in the meantime (another tab): nothing was deleted here.
    return NextResponse.json(
      { success: false, error: "Instagram account not found" },
      { status: 404 }
    );
  }

  const campaigns = account._count.automations;
  const contacts = account._count.contacts;
  // An audit trail for a destructive action.
  await prisma.operationalEvent
    .create({
      data: {
        source: "SYSTEM",
        level: "WARNING",
        workspaceId: context.workspaceId,
        message: `Instagram account @${account.username} disconnected: ${campaigns} campaigns and ${contacts} contacts deleted`,
        payload: { userId: context.userId },
      },
    })
    .catch(() => {});

  if (demo) {
    await mailDemoDisconnect({ accountId: id, username: account.username, campaigns, contacts });
  }

  return NextResponse.json({ success: true });
}
