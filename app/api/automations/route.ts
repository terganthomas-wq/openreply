import { NextRequest, NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import {
  calculateCtr,
  CLICK_ROW_SELECT,
  countUniqueClicksBy,
  normalizeTopKeywords,
} from "@/lib/tracking/analytics";
import { buildTrackedUrl } from "@/lib/tracking/message";
import { TRACKED_LINK_ORDER } from "@/lib/tracking/link-order";
import { syncCampaignLinks } from "@/lib/campaigns/links";
import {
  createCampaign,
  offersExist,
  replyWordCollisionFailure,
  uniqueOfferIds,
} from "@/lib/campaigns/create";
import {
  LINK_AS_TEXT_LENGTH_RULE_MESSAGE,
  linkAsTextTooLong,
  replyWordIssue,
  replyWordIssueMessage,
} from "@/lib/conversation/reply-word";
import {
  createAutomationSchema,
  FOLLOW_PROMPT_RULE_MESSAGE,
  LINK_TEXT_RULE_MESSAGE,
  linkTextMissing,
  missingFollowRequestField,
  OFFER_RULE_MESSAGE,
  offerRuleViolated,
  updateAutomationSchema,
} from "@/lib/campaigns/schema";
import { buildReportUrl, generateReportShareSlug } from "@/lib/reports/share";
import {
  canManageWorkspace,
  getCurrentWorkspaceContext,
} from "@/lib/workspace-access";

// This list is read-your-writes (created/imported campaigns must show up
// immediately), so never cache it at the route or CDN layer.
export const dynamic = "force-dynamic";

function unknownOfferResponse() {
  return NextResponse.json(
    { success: false, error: "Unknown offer" },
    { status: 400 }
  );
}

/**
 * B7: how many tracked links the campaign has once this save is applied
 * (syncCampaignLinks): for the link and the second link a URL sets one, an
 * empty string removes it, null or undefined keeps the stored one; any
 * further stored link stays.
 */
async function linkCountAfterSave(
  automationId: string,
  primaryUrl: string | null | undefined,
  secondaryUrl: string | null | undefined
): Promise<number> {
  const stored = await prisma.trackedLink.findMany({
    where: { automationId },
    orderBy: TRACKED_LINK_ORDER,
    select: { id: true },
  });
  const primary =
    primaryUrl !== undefined && primaryUrl !== null ? primaryUrl !== "" : stored.length >= 1;
  const secondary =
    secondaryUrl !== undefined && secondaryUrl !== null
      ? secondaryUrl !== ""
      : stored.length >= 2;
  return Number(primary) + Number(secondary) + Math.max(0, stored.length - 2);
}

export async function GET(request: NextRequest) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }
  const instagramAccountId =
    request.nextUrl.searchParams.get("instagramAccountId");
  const accountFilter =
    instagramAccountId && instagramAccountId !== "all"
      ? { instagramAccountId }
      : {};

  const automations = await prisma.automation.findMany({
    where: { workspaceId, ...accountFilter },
    include: {
      instagramAccount: {
        select: { username: true, instagramId: true },
      },
      _count: {
        select: { dmLogs: true },
      },
      trackedLinks: {
        select: {
          id: true,
          slug: true,
          label: true,
          destinationUrl: true,
          _count: { select: { clicks: true } },
        },
        orderBy: TRACKED_LINK_ORDER,
      },
    },
    orderBy: { createdAt: "desc" },
  });

  const automationsWithReports = await Promise.all(
    automations.map(async (automation) => {
      if (automation.reportShareSlug) return automation;

      const updated = await prisma.automation.update({
        where: { id: automation.id },
        data: { reportShareSlug: generateReportShareSlug() },
        select: { reportShareSlug: true },
      });

      return {
        ...automation,
        reportShareSlug: updated.reportShareSlug,
      };
    })
  );

  const [statusCounts, clickRows, keywordCounts] = await Promise.all([
    prisma.dmLog.groupBy({
      by: ["automationId", "status"],
      where: { workspaceId },
      _count: { _all: true },
    }),
    prisma.linkClick.findMany({
      where: { workspaceId },
      select: CLICK_ROW_SELECT,
    }),
    prisma.dmLog.groupBy({
      by: ["automationId", "matchedKeyword"],
      where: { workspaceId, matchedKeyword: { not: null } },
      _count: { _all: true },
    }),
  ]);

  const analytics = new Map<
    string,
    {
      sent: number;
      skipped: number;
      failed: number;
      clicks: number;
      topKeywords: { keyword: string; count: number }[];
    }
  >();

  for (const automation of automationsWithReports) {
    analytics.set(automation.id, {
      sent: 0,
      skipped: 0,
      failed: 0,
      clicks: 0,
      topKeywords: [],
    });
  }

  for (const row of statusCounts) {
    const item = analytics.get(row.automationId);
    if (!item) continue;
    const count = row._count._all;
    if (row.status === "SENT") item.sent += count;
    if (row.status === "FAILED") item.failed += count;
    if (row.status.startsWith("SKIPPED_")) item.skipped += count;
  }

  const clickCounts = countUniqueClicksBy(clickRows, (row) => row.automationId);
  for (const [automationId, clicks] of clickCounts) {
    const item = analytics.get(automationId);
    if (item) item.clicks = clicks;
  }

  for (const automation of automationsWithReports) {
    const item = analytics.get(automation.id);
    if (!item) continue;
    item.topKeywords = normalizeTopKeywords(
      keywordCounts
        .filter((row) => row.automationId === automation.id)
        .map((row) => ({
          matchedKeyword: row.matchedKeyword,
          _count: row._count._all,
        })),
      3
    );
  }

  return NextResponse.json(
    {
    success: true,
    data: automationsWithReports.map((automation) => {
      const item = analytics.get(automation.id) ?? {
        sent: 0,
        skipped: 0,
        failed: 0,
        clicks: 0,
        topKeywords: [],
      };

      return {
        ...automation,
        trackedLinks: automation.trackedLinks.map((link) => ({
          ...link,
          trackedUrl: buildTrackedUrl(link.slug),
        })),
        reportUrl: automation.reportShareSlug
          ? buildReportUrl(automation.reportShareSlug)
          : null,
        analytics: {
          ...item,
          ctr: calculateCtr(item.clicks, item.sent),
        },
      };
    }),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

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
      { success: false, error: "Only owners and admins can create campaigns" },
      { status: 403 }
    );
  }

  const workspaceId = context.workspaceId;

  const body = await request.json();
  const parsed = createAutomationSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json(
      {
        success: false,
        error: "Invalid input",
        details: parsed.error.flatten(),
      },
      { status: 400 }
    );
  }

  // The same account and offer checks and the same row as the service API
  // (lib/campaigns/create.ts); the editor has already put the workspace's
  // default texts into the body.
  const result = await createCampaign(workspaceId, parsed.data);
  if (!result.ok) {
    return NextResponse.json(
      {
        success: false,
        error: result.error,
        // A refused field, shaped like zod's flatten(), so the editor names it.
        ...(result.fieldErrors
          ? { details: { formErrors: [], fieldErrors: result.fieldErrors } }
          : {}),
      },
      { status: result.status }
    );
  }

  return NextResponse.json(
    { success: true, data: result.campaign },
    { status: 201 }
  );
}

export async function PATCH(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  if (!canManageWorkspace(context.role)) {
    return NextResponse.json(
      { success: false, error: "Only owners and admins can update campaigns" },
      { status: 403 }
    );
  }

  const workspaceId = context.workspaceId;

  const automationId = request.nextUrl.searchParams.get("id");
  if (!automationId) {
    return NextResponse.json(
      { success: false, error: "Missing campaign ID" },
      { status: 400 }
    );
  }

  const body = await request.json();
  const parsed = updateAutomationSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json(
      {
        success: false,
        error: "Invalid input",
        details: parsed.error.flatten(),
      },
      { status: 400 }
    );
  }

  const existing = await prisma.automation.findFirst({
    where: { id: automationId, workspaceId },
  });

  if (!existing) {
    return NextResponse.json(
      { success: false, error: "Campaign not found" },
      { status: 404 }
    );
  }

  const {
    trackedDestinationUrl,
    secondaryDestinationUrl,
    secondaryButtonLabel,
    ...automationData
  } = parsed.data;

  // Moving a campaign to another account: it must be one of this workspace's.
  if (
    automationData.instagramAccountId !== undefined &&
    automationData.instagramAccountId !== existing.instagramAccountId
  ) {
    const account = await prisma.instagramAccount.findFirst({
      where: { id: automationData.instagramAccountId, workspaceId },
      select: { id: true },
    });
    if (!account) {
      return NextResponse.json(
        { success: false, error: "Instagram account not found" },
        { status: 404 }
      );
    }
  }

  // Keep dependent fields consistent: any-word clears keywords; a disabled
  // opening DM clears its message and button.
  if (automationData.matchAnyWord === true) automationData.keywords = [];
  if (automationData.openingDmEnabled === false) {
    automationData.openingDmMessage = null;
    automationData.openingDmButtonLabel = null;
    // B7: the reply word stands in for the opening DM's button.
    automationData.replyWordEnabled = false;
  }
  // B7: the words and the hint only with their switch; an empty hint is none.
  if (automationData.replyWordEnabled === false) {
    automationData.replyWords = [];
    automationData.replyWordHint = null;
  }
  if (automationData.replyWordHint === "") automationData.replyWordHint = null;
  if (automationData.requireFollow === false) {
    automationData.followPromptMessage = null;
    automationData.followPromptButtonLabel = null;
    automationData.followPromptRetryMessage = null;
    automationData.followPromptRetryButtonLabel = null;
  }
  if (automationData.followUpEnabled === false) {
    automationData.followUpMessage = null;
    automationData.followUpDelayMinutes = 0;
  }
  // Any-post / next-reel campaigns carry no specific post.
  if (automationData.matchAnyPost === true || automationData.pendingNextReel === true) {
    automationData.postId = null;
    automationData.postUrl = null;
  }
  // Keep the public-reply variations list and the legacy single field in sync.
  if (automationData.publicReplyMessages !== undefined) {
    const list = automationData.publicReplyMessages
      .map((m) => m.trim())
      .filter(Boolean);
    automationData.publicReplyMessages = list;
    automationData.publicReplyMessage = list[0] ?? null;
  }
  if (automationData.publicReplyEnabled === false) {
    automationData.publicReplyMessages = [];
    automationData.publicReplyMessage = null;
  }
  // Trimmed by the schema; nothing left means no tag.
  if (automationData.deliveryTag === "") automationData.deliveryTag = null;

  // The update schema has no cross-field rules, since a body may carry a
  // single field. Offers need the opening DM, so the rule is checked on the
  // campaign as this update leaves it, and only when the body touches one of
  // its fields: switching the opening DM off on a campaign with offers is
  // refused, while a bare { isActive } toggle never runs into it.
  if (
    (automationData.offersEnabled !== undefined ||
      automationData.openingDmEnabled !== undefined ||
      automationData.openingDmMessage !== undefined ||
      automationData.openingDmButtonLabel !== undefined) &&
    offerRuleViolated({ ...existing, ...automationData })
  ) {
    return NextResponse.json(
      {
        success: false,
        error: "Invalid input",
        // Shaped like zod's flatten(), so the editor names the field.
        details: {
          formErrors: [],
          fieldErrors: { offersEnabled: [OFFER_RULE_MESSAGE] },
        },
      },
      { status: 400 }
    );
  }

  // B9: the follow request and the link DM bring their own words, so the
  // worker never needs a built-in text. Checked the same way: on the
  // campaign as this update leaves it, and only when the body touches the
  // follow request or the link DM, so a bare { isActive } toggle of a
  // campaign saved before this rule still works.
  const merged = { ...existing, ...automationData };
  const ruleErrors: Record<string, string[]> = {};
  if (
    automationData.requireFollow !== undefined ||
    automationData.followPromptMessage !== undefined ||
    automationData.followPromptButtonLabel !== undefined ||
    automationData.followPromptRetryMessage !== undefined ||
    automationData.followPromptRetryButtonLabel !== undefined
  ) {
    const field = missingFollowRequestField(merged);
    if (field) ruleErrors[field] = [FOLLOW_PROMPT_RULE_MESSAGE];
  }
  if (automationData.dmMessage !== undefined && linkTextMissing(merged.dmMessage)) {
    ruleErrors.dmMessage = [LINK_TEXT_RULE_MESSAGE];
  }
  if (Object.keys(ruleErrors).length > 0) {
    return NextResponse.json(
      {
        success: false,
        error: "Invalid input",
        details: { formErrors: [], fieldErrors: ruleErrors },
      },
      { status: 400 }
    );
  }

  // B7: the reply word's rules, checked the same way: only when the body
  // touches the reply word or the opening DM it stands in for (switching
  // the opening DM off switched it off above). The links as text only when
  // it touches them, the link DM or its links.
  const replyWordErrors: Record<string, string[]> = {};
  if (
    automationData.replyWordEnabled !== undefined ||
    automationData.replyWords !== undefined ||
    automationData.replyWordHint !== undefined ||
    automationData.openingDmEnabled !== undefined ||
    automationData.openingDmMessage !== undefined ||
    automationData.openingDmButtonLabel !== undefined
  ) {
    const issue = replyWordIssue(merged);
    if (issue) replyWordErrors[issue.field] = [replyWordIssueMessage(issue)];
  }
  if (
    merged.linkAsTextEnabled &&
    (automationData.linkAsTextEnabled !== undefined ||
      automationData.dmMessage !== undefined ||
      trackedDestinationUrl != null ||
      secondaryDestinationUrl != null) &&
    linkAsTextTooLong(
      merged,
      await linkCountAfterSave(automationId, trackedDestinationUrl, secondaryDestinationUrl)
    )
  ) {
    replyWordErrors.dmMessage = [LINK_AS_TEXT_LENGTH_RULE_MESSAGE];
  }
  if (Object.keys(replyWordErrors).length > 0) {
    return NextResponse.json(
      {
        success: false,
        error: "Invalid input",
        details: { formErrors: [], fieldErrors: replyWordErrors },
      },
      { status: 400 }
    );
  }
  // B7: a reply word that is one of the workspace's hand-off, stop or start
  // words (B5) would never reach the campaign.
  if (
    merged.replyWordEnabled &&
    (automationData.replyWordEnabled !== undefined ||
      automationData.replyWords !== undefined)
  ) {
    const collision = replyWordCollisionFailure(
      merged,
      context.workspace.conversationControls
    );
    if (collision) {
      return NextResponse.json(
        {
          success: false,
          error: collision.error,
          details: { formErrors: [], fieldErrors: collision.fieldErrors },
        },
        { status: collision.status }
      );
    }
  }

  if (automationData.offerIds !== undefined) {
    automationData.offerIds = uniqueOfferIds(automationData.offerIds);
    if (!(await offersExist(workspaceId, automationData.offerIds))) {
      return unknownOfferResponse();
    }
  }

  // One transaction, so a save never lands half applied. Updating the campaign
  // first locks its row, which makes a second save of the same campaign wait
  // for this one before it reads the links.
  const updated = await prisma.$transaction(async (tx) => {
    const campaign = await tx.automation.update({
      where: { id: automationId },
      data: automationData,
    });

    await syncCampaignLinks(tx, {
      workspaceId,
      automationId,
      primaryUrl: trackedDestinationUrl,
      secondaryUrl: secondaryDestinationUrl,
      secondaryLabel: secondaryButtonLabel,
    });

    return campaign;
  });

  return NextResponse.json({ success: true, data: updated });
}

export async function DELETE(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  if (!canManageWorkspace(context.role)) {
    return NextResponse.json(
      { success: false, error: "Only owners and admins can delete campaigns" },
      { status: 403 }
    );
  }

  const workspaceId = context.workspaceId;

  const automationId = request.nextUrl.searchParams.get("id");
  if (!automationId) {
    return NextResponse.json(
      { success: false, error: "Missing campaign ID" },
      { status: 400 }
    );
  }

  const existing = await prisma.automation.findFirst({
    where: { id: automationId, workspaceId },
  });

  if (!existing) {
    return NextResponse.json(
      { success: false, error: "Campaign not found" },
      { status: 404 }
    );
  }

  await prisma.automation.delete({ where: { id: automationId } });

  return NextResponse.json({ success: true, data: { deleted: true } });
}
