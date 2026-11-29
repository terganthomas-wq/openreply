/**
 * B5 (Meta submission plan, part B): the workspace's conversation controls,
 * the hand-off, stop and start words, their confirmations and tags, and the
 * pauses (lib/conversation/controls.ts).
 *
 * GET — every member: the controls in effect (`controls`), whether the
 * workspace saved any (`saved`), what the form opens with while nothing is
 * saved (`builtIn`: the built-in words and pauses, observe for a reply by
 * hand, and the proposed texts and tags in the reader's language), whether
 * the reader may change them, and whether the running worker knows them.
 *
 * PUT — owners and admins: the whole set, validated (lists of 1 to 20 words,
 * no word in two lists, the lengths and hours of controls.ts), also refused
 * (400) when a word is a whole keyword of a campaign with the DM trigger on
 * or a reply word of a campaign with the reply word on (B7), naming the
 * campaign. Saves it and answers as GET does.
 *
 * Nothing here calls Meta or the worker; the worker reads the saved set with
 * every DM.
 */

import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@/app/generated/prisma/client";
import {
  CONVERSATION_CONTROLS_FEATURE,
  controlsCollision,
  controlsLocaleOf,
  controlsPrefill,
  savedControls,
  validateControls,
} from "@/lib/conversation/controls";
import { workspaceControls } from "@/lib/conversation/automation-state";
import { prisma } from "@/lib/db/client";
import { getI18n } from "@/lib/i18n/server";
import { runningWorkerLacks } from "@/lib/ops/worker-health";
import {
  canManageWorkspace,
  getCurrentWorkspaceContext,
} from "@/lib/workspace-access";

// Read-your-writes: a saved word must count at once.
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function fail(status: number, error: string, extra: Record<string, unknown> = {}) {
  return NextResponse.json(
    { success: false, error, ...extra },
    { status, headers: NO_STORE }
  );
}

async function respond(stored: unknown, canManage: boolean) {
  const { locale } = await getI18n();
  const saved = savedControls(stored);
  return NextResponse.json(
    {
      success: true,
      data: {
        controls: saved ?? workspaceControls(null),
        saved: saved !== null,
        builtIn: controlsPrefill(controlsLocaleOf(locale)),
        canManage,
        workerReady: !(await runningWorkerLacks(CONVERSATION_CONTROLS_FEATURE)),
      },
    },
    { headers: NO_STORE }
  );
}

export async function GET() {
  const context = await getCurrentWorkspaceContext();
  if (!context) return fail(401, "Unauthorized");
  return respond(
    context.workspace.conversationControls,
    canManageWorkspace(context.role)
  );
}

export async function PUT(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return fail(401, "Unauthorized");
  if (!canManageWorkspace(context.role)) {
    return fail(403, "Only owners and admins can change these settings");
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return fail(400, "Invalid JSON");
  }
  const result = validateControls(body);
  if (!result.ok) {
    return fail(400, "Invalid input", { issue: result.issue });
  }

  // A word that is also a whole keyword of a campaign with the DM trigger on:
  // that campaign would never get the DM.
  const campaigns = await prisma.automation.findMany({
    where: { workspaceId: context.workspaceId, dmTriggerEnabled: true },
    select: { name: true, keywords: true },
    orderBy: { createdAt: "asc" },
  });
  const collision = controlsCollision(result.value, campaigns);
  if (collision) {
    return fail(400, "A word is also a campaign's keyword", {
      issue: { code: "collision", phrase: collision.phrase, campaign: collision.campaign },
    });
  }
  // B7: nor one of a campaign's reply words: the control word would win, and
  // the campaign would never get that word.
  const replyWordCampaigns = await prisma.automation.findMany({
    where: { workspaceId: context.workspaceId, replyWordEnabled: true },
    select: { name: true, replyWords: true },
    orderBy: { createdAt: "asc" },
  });
  const replyWordCollision = controlsCollision(
    result.value,
    replyWordCampaigns.map((campaign) => ({
      name: campaign.name,
      keywords: campaign.replyWords ?? [],
    }))
  );
  if (replyWordCollision) {
    return fail(400, "A word is also a campaign's reply word", {
      issue: {
        code: "reply_word_collision",
        phrase: replyWordCollision.phrase,
        campaign: replyWordCollision.campaign,
      },
    });
  }

  await prisma.workspace.update({
    where: { id: context.workspaceId },
    data: { conversationControls: result.value as unknown as Prisma.InputJsonValue },
  });
  return respond(result.value, true);
}
