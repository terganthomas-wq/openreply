import { NextRequest, NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import {
  inboxBudgetResponse,
  inboxConnectionLostResponse,
  inboxPausedUntil,
  inboxRetryAfter,
  reserveInboxRead,
} from "@/lib/inbox/read-budget";
import { getWorkspaceInstagramAccount } from "@/lib/instagram-accounts";
import { isMetaThrottle, throttlePauseMs } from "@/lib/instagram/delivery-errors";
import {
  getConversations,
  sendDirectMessage,
  MetaApiError,
} from "@/lib/instagram/provider";
import { createInstagramContext } from "@/lib/instagram/provider";
import {
  automationView,
  type AutomationView,
} from "@/lib/conversation/automation-block";
import { CONTACT_STATE_SELECT } from "@/lib/conversation/automation-state";
import { recordOwnerReply } from "@/lib/conversation/owner-reply";
import { prisma } from "@/lib/db/client";
import { hashRecipientId } from "@/lib/tracking/server";

// A list read may take several requests to Meta, each waiting up to 20
// seconds (getConversations, lib/meta/client.ts); 60 seconds in all, as the
// Overview route allows.
export const maxDuration = 60;

export interface ConversationListItem {
  id: string;
  detailsUnavailable?: boolean;
  contact: { id: string; username: string | null };
  updatedTime: string | null;
  lastMessage: {
    text: string;
    fromMe: boolean;
    createdTime: string | null;
  } | null;
  /** B5: the person's contact row, for the Inbox's buttons; null without one. */
  contactId?: string | null;
  /** B5: paused or stopped; null while automated messages run. */
  automation?: AutomationView | null;
}

/**
 * B5: whether automated messages to the people of these conversations are
 * paused or stopped, from the database only (their contacts on this account
 * and the opt-out records of its business id). Best effort: without it the
 * list still shows, only without the badges.
 */
async function withAutomation(
  items: ConversationListItem[],
  account: { id: string; workspaceId: string; instagramId: string }
): Promise<ConversationListItem[]> {
  const people = [...new Set(items.map((item) => item.contact.id).filter(Boolean))];
  if (people.length === 0) return items;
  try {
    const hashes = new Map(people.map((igsid) => [hashRecipientId(igsid), igsid]));
    const [contacts, optOuts] = await Promise.all([
      prisma.contact.findMany({
        where: { workspaceId: account.workspaceId, instagramAccountId: account.id, igsid: { in: people } },
        select: { id: true, igsid: true, ...CONTACT_STATE_SELECT },
      }),
      prisma.conversationOptOut.findMany({
        where: {
          workspaceId: account.workspaceId,
          businessInstagramId: account.instagramId,
          recipientHash: { in: [...hashes.keys()] },
        },
        select: { recipientHash: true, stoppedAt: true },
      }),
    ]);
    const now = Date.now();
    const byPerson = new Map(contacts.map((contact) => [contact.igsid, contact]));
    const stoppedSince = new Map(
      optOuts.map((optOut) => [hashes.get(optOut.recipientHash) ?? "", optOut.stoppedAt])
    );
    return items.map((item) => {
      const contact = byPerson.get(item.contact.id);
      const recorded = stoppedSince.get(item.contact.id);
      const state = contact?.automationStoppedAt
        ? contact
        : recorded
          ? { automationStoppedAt: recorded }
          : contact;
      return { ...item, contactId: contact?.id ?? null, automation: automationView(state, now) };
    });
  } catch (error) {
    console.error(
      "[Conversations] Could not read who is paused or opted out:",
      error instanceof Error ? error.message : "unknown error"
    );
    return items;
  }
}

/**
 * B5: the reply by hand that just went out, as the workspace's setting says
 * (pause, observe, off). The person's state afterwards; undefined when it is
 * not known (no contact, the setting off) or could not be written, which is
 * logged: the message is sent either way.
 */
async function ownerReplied(
  account: { id: string; workspaceId: string },
  recipientId: string
): Promise<AutomationView | null | undefined> {
  try {
    const workspace = await prisma.workspace.findUnique({
      where: { id: account.workspaceId },
      select: { conversationControls: true },
    });
    const reply = await recordOwnerReply({
      account: { id: account.id, workspaceId: account.workspaceId, workspace },
      igsid: recipientId,
      at: Date.now(),
      source: "inbox",
    });
    return reply.outcome === "off" || reply.outcome === "no-contact"
      ? undefined
      : reply.automation;
  } catch (error) {
    console.error(
      "[Conversations] Could not apply the pause after a reply by hand:",
      error instanceof Error ? error.message : "unknown error"
    );
    return undefined;
  }
}

export interface ConversationsResponse {
  conversations: ConversationListItem[];
  account: { id: string; username: string; instagramId: string };
}

// List the account's DM conversations for the inbox. Every request to Meta
// takes one of the account's hourly Inbox reads (lib/inbox/read-budget.ts):
// a list of several pages, or a conversation Meta cannot expand being
// narrowed down, takes one per request. Beyond them, and while the worker
// has paused the account for a Meta request limit, the answer is 429
// inbox_budget; so it is when Meta refuses the read itself for a limit,
// with the pause the worker would take. A full read the budget stops before
// its end answers with the conversations read so far and `partial` (the
// window's end, also as Retry-After), so the page keeps what it shows. The
// Inbox's timer reads (`?silent=1`) make exactly one request: the newest
// page, and a page Meta refuses fails the read. While the account's
// connection is lost (A1) the answer is 409 connection_lost, without a Meta
// call.
export async function GET(request: NextRequest) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const account = await getWorkspaceInstagramAccount(
    workspaceId,
    request.nextUrl.searchParams.get("instagramAccountId")
  );
  if (!account) {
    return NextResponse.json(
      { success: false, error: "Instagram account not connected." },
      { status: 400 }
    );
  }

  // Meta refuses the account until it is reconnected: no request, no read.
  if (account.connectionLostAt) {
    return inboxConnectionLostResponse(account.connectionLostAt);
  }
  const pausedUntil = await inboxPausedUntil(account.instagramId);
  if (pausedUntil) return inboxBudgetResponse(pausedUntil);
  const budget = await reserveInboxRead(account.id);
  if (!budget.allowed) return inboxBudgetResponse(budget.retryAt);

  // The reservation above covers the first request; each further one takes
  // another read, and a timer read makes none.
  const silent = request.nextUrl.searchParams.get("silent") === "1";
  const refused: { until: Date | null } = { until: null };
  const beforeRequest = async (): Promise<boolean> => {
    if (silent) return false;
    const next = await reserveInboxRead(account.id);
    if (!next.allowed) refused.until = next.retryAt;
    return next.allowed;
  };

  try {
    const accessToken = await createInstagramContext(account);
    const raw = await getConversations({
      context: accessToken,
      igUserId: account.instagramId,
      beforeRequest,
      ...(silent ? { maxPages: 1 } : {}),
    });

    const conversations: ConversationListItem[] = raw.map((c) => {
      const participants = c.participants?.data ?? [];
      const contact =
        participants.find((p) => p.id !== account.instagramId) ?? null;
      const last = c.messages?.data?.[0] ?? null;

      return {
        id: c.id,
        detailsUnavailable: c.detailsUnavailable,
        contact: {
          id: contact?.id ?? "",
          username: contact?.username ?? null,
        },
        updatedTime: c.updated_time ?? null,
        lastMessage: last
          ? {
              text: last.message ?? "",
              fromMe: last.from?.id === account.instagramId,
              createdTime: last.created_time ?? null,
            }
          : null,
      };
    });

    const data: ConversationsResponse = {
      conversations: await withAutomation(conversations, account),
      account: {
        id: account.id,
        username: account.username,
        instagramId: account.instagramId,
      },
    };
    // The budget stopped the read before its end: what it read, marked, so
    // the page puts it on top of what it shows and pauses until then.
    if (refused.until) {
      return NextResponse.json(
        { success: true, data, partial: { retryAt: refused.until.toISOString() } },
        { headers: { "Retry-After": inboxRetryAfter(refused.until) } }
      );
    }
    return NextResponse.json({ success: true, data });
  } catch (err) {
    // The budget ran out before a single conversation could be read.
    if (refused.until) return inboxBudgetResponse(refused.until);
    // Meta refused the read for a request limit: the Inbox stops asking for
    // the pause the worker takes after such a refusal (throttlePauseMs: 20
    // minutes, an hour for a block, unless configured), instead of asking
    // again every 2 minutes.
    if (isMetaThrottle(err)) {
      return inboxBudgetResponse(new Date(Date.now() + throttlePauseMs(err)));
    }
    console.error("[Conversations] Error:", err);
    const message =
      err instanceof MetaApiError
        ? err.message
        : "Failed to load conversations";
    return NextResponse.json(
      { success: false, error: message },
      { status: 500 }
    );
  }
}

// Send a direct message reply. It is the owner's reply by hand (B5,
// lib/conversation/owner-reply.ts): once Meta accepted it, the workspace's
// rule for that applies at once, without waiting for the echo. With pausing
// switched on the person's automated messages pause; otherwise it is only
// logged. The answer carries the person's state (`automation`) when their
// contact is known. Never blocked by that state: a person answers in every
// state.
export async function POST(request: NextRequest) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  let body: {
    instagramAccountId?: string;
    recipientId?: string;
    text?: string;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid request body" },
      { status: 400 }
    );
  }

  const text = body.text?.trim();
  if (!body.recipientId || !text) {
    return NextResponse.json(
      { success: false, error: "A recipient and message are required." },
      { status: 400 }
    );
  }

  const account = await getWorkspaceInstagramAccount(
    workspaceId,
    body.instagramAccountId ?? null
  );
  if (!account) {
    return NextResponse.json(
      { success: false, error: "Instagram account not connected." },
      { status: 400 }
    );
  }

  try {
    const accessToken = await createInstagramContext(account);
    const result = await sendDirectMessage({
      context: accessToken,
      instagramAccountId: account.instagramId,
      userId: body.recipientId,
      message: text,
    });
    const automation = await ownerReplied(account, body.recipientId);
    return NextResponse.json({
      success: true,
      data: result,
      ...(automation !== undefined ? { automation } : {}),
    });
  } catch (err) {
    console.error("[Conversations] Send error:", err);
    // Surface Meta's own message — the common case is the 24-hour messaging
    // window having closed, which the user needs to see explicitly.
    const message =
      err instanceof MetaApiError ? err.message : "Failed to send message";
    return NextResponse.json(
      { success: false, error: message },
      { status: 502 }
    );
  }
}
