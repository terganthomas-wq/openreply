import { prisma } from '@/lib/db/client';
import { COMMENT_JOB_NAME, DM_SENDER_JOB_NAME, ECHO_JOB_NAME, getDMQueue, MESSAGE_JOB_NAME, POSTBACK_JOB_NAME, STANDBY_MESSAGE_JOB_NAME } from '@/lib/queue/client';
import { inboundMessagingAccountIds, parseCommentEvents, parseEchoEvents, parseMessageEvents, parseMessageSenderEvents, parsePostbackEvents, parseReadEvents, parseStandbyMessageEvents, parseUnsentMessages } from '@/lib/meta/webhook';
import { isOwnSend } from '@/lib/instagram/own-sends';
import { ECHO_DELAY_MS, echoJobId, ownAppIds } from '@/lib/conversation/owner-reply';
import { Prisma, type InstagramProvider } from '@/app/generated/prisma/client';
import { MANUAL_MATCHED_KEYWORD } from '@/lib/comments/manual';
import {
  contentMids,
  isTransientCleanupError,
  markedUnsentMids,
  messageJobId,
  recordUnsentCleanupFailure,
  redactMessageInPayload,
  removeUnsentCopies,
  scrubWebhookEvent,
  unsentMidsIn,
} from '@/lib/conversation/unsent';
import { endMessagingSilencesFor } from '@/lib/instagram/messaging-silence-state';

const OPENING_DM_READ_FALLBACK_DELAY_MS = 5 * 60 * 1000;
type InstagramPayload = Parameters<typeof parseCommentEvents>[0];

// DmLog rows that stand for something other than a comment carry a prefix in
// place of the comment id: "reveal:<user>" for a link a button tap delivered,
// "dm:<mid>" for the answer to a DM keyword.
function isCommentRow(commentId: string): boolean {
  return !commentId.startsWith('reveal:') && !commentId.startsWith('dm:');
}

/**
 * B5: the echoes of messages the account sent to a person, for the pause
 * after a reply by hand (lib/conversation/owner-reply.ts). Redis only, never
 * a query, so an echo-only payload still costs the database nothing: an echo
 * that names this app or whose message id the app registered as its own send
 * is dropped; any other becomes a process-echo job 90 seconds later, which
 * decides. Never fails the webhook: an error is logged and the rest goes on.
 */
async function queueUnknownEchoes(payload: InstagramPayload): Promise<void> {
  const echoes = parseEchoEvents(payload as Parameters<typeof parseEchoEvents>[0]);
  if (echoes.length === 0) return;
  const ours = new Set(ownAppIds());
  for (const echo of echoes) {
    try {
      if (echo.appId && ours.has(echo.appId)) continue;
      if (await isOwnSend(echo.mid)) continue;
      await getDMQueue().add(
        ECHO_JOB_NAME,
        {
          instagramAccountId: echo.instagramAccountId,
          recipientId: echo.recipientId,
          mid: echo.mid,
          echoAt: echo.echoAt ?? Date.now(),
          appId: echo.appId ? 'other' : 'absent',
        },
        {
          jobId: echoJobId(echo.instagramAccountId, echo.mid),
          delay: ECHO_DELAY_MS,
          removeOnComplete: true,
          removeOnFail: { age: 3600 },
        }
      );
    } catch (error) {
      console.error(
        '[Webhook] Could not check an echo for a reply by hand:',
        error instanceof Error ? error.message : 'unknown error'
      );
      // Redis does not answer: the other echoes would wait the same way.
      return;
    }
  }
}

/**
 * B6, S9-C3 (R5K3, R5L2): the stored notification once more, right after its
 * insert. A deletion handled at the same moment on another instance may have
 * set its marker after the check before the insert and searched the stored
 * notifications before this row existed. The deletion marks before it
 * searches, and this look comes after the insert, so one of the two always
 * finds the row. One MGET, only for a payload with message content left. A
 * message marked by now loses its content in the row (written only while
 * the row is as stored) and in the payload the route goes on with, so no
 * job answers it or records its sender. Should Redis fail, it goes on as
 * stored; should the write fail, the row keeps the content until the
 * retention deletes it, and still nothing answers the message.
 */
async function redactUnsentAfterInsert<T>(webhookEventId: string, stored: T): Promise<T> {
  const marked = await markedUnsentMids(contentMids(stored));
  if (marked.size === 0) return stored;
  const redacted = redactMessageInPayload(stored, marked);
  if (!redacted) return stored;
  try {
    await scrubWebhookEvent(
      { id: webhookEventId, payload: stored as unknown as Prisma.JsonValue },
      marked
    );
  } catch {
    // No detail: the error can quote what was written.
    console.warn('[Webhook] A message unsent meanwhile keeps its stored copy until the retention (database error)');
  }
  return redacted;
}

export async function processInstagramWebhook({ payload: incoming, provider, workspaceId }: {
  payload: InstagramPayload; provider: InstagramProvider; workspaceId?: string;
}) {
  if (incoming.object !== 'instagram' || !Array.isArray(incoming.entry)) return;
  // B5: a reply by hand shows up as an echo; checked before anything else,
  // without a query.
  if (provider === 'META') await queueUnknownEchoes(incoming);
  // Every DM the account sends comes back as an echo, which the parsers below
  // drop (B5 looked at it above, in Redis only). A payload that holds nothing
  // else would still cost an account lookup and a WebhookEvent insert and
  // update, and wake the database for nothing. Nothing
  // reads such a row: Diagnostics shows failed events only, and the sweep
  // reads comment payloads. A payload with anything a person did in a DM is
  // kept even when no job comes of it (a reaction, an event in `standby`
  // while another app receives the conversation): the messaging silence
  // check (A2, lib/instagram/messaging-silence-check.ts) reads these rows to
  // tell whether Instagram still passes such events on. A message the account
  // itself unsent counts too (B6): its stored copies go below.
  const hasWork =
    [parseCommentEvents, parsePostbackEvents, parseMessageEvents, parseReadEvents]
      .some((parse) => parse(incoming).length > 0) ||
    inboundMessagingAccountIds(incoming).length > 0 ||
    (provider === 'META' && parseUnsentMessages(incoming).length > 0);
  if (!hasWork) return;
  const accounts = await prisma.instagramAccount.findMany({
    where: { instagramId: { in: incoming.entry.map(e => e.id) }, provider, ...(workspaceId ? { workspaceId } : {}) },
    // The silence fields: an inbound messaging event ends the account's
    // silence below, without a query while none is open.
    select: { id: true, instagramId: true, workspaceId: true, messagingSilentSince: true, messagingSilenceCheckAt: true },
  });
  const accountMap = new Map(accounts.map(a => [a.instagramId, a]));
  const allowed = new Set(accountMap.keys());
  let payload = { ...incoming, entry: incoming.entry.filter(e => allowed.has(e.id)) };
  if (!payload.entry.length) return;
  // B6: a message its sender unsent before this delivery was handled (in the
  // same delivery, or an original Meta delivers again after its deletion) is
  // stored without its content, and no job answers it or records its sender
  // (lib/conversation/unsent.ts). One MGET, only for payloads that hold a
  // message with content; should Redis fail, the payload is stored as it came.
  // Once more right after the insert (S9-C3, redactUnsentAfterInsert).
  if (provider === 'META') {
    const unsent = await unsentMidsIn(payload);
    if (unsent.size > 0) payload = redactMessageInPayload(payload, unsent) ?? payload;
  }
  const webhookEvent = await prisma.webhookEvent.create({
    data: {
      object:
        typeof payload === "object" && payload && "object" in payload
          ? String(payload.object)
          : null,
      payload: payload as unknown as Prisma.InputJsonValue,
      ...(workspaceId ? { workspaceId } : {}),
      status: "PENDING",
    },
  });
  if (provider === 'META') payload = await redactUnsentAfterInsert(webhookEvent.id, payload);

  // A2: one inbound messaging event ends the account's messaging silence at
  // once, now that it is stored. Never throws: should it fail, the worker's
  // next check ends the silence with this row.
  await endMessagingSilencesFor(payload, accounts, {
    at: webhookEvent.createdAt ?? new Date(),
  });

  try {
    const commentEvents = parseCommentEvents(
      payload as Parameters<typeof parseCommentEvents>[0]
    );
    const queue = getDMQueue();

    for (const event of commentEvents) {
      const account = accountMap.get(event.instagramAccountId);
      if (!account) continue;

      await queue.add(
        COMMENT_JOB_NAME,
        {
          instagramAccountId: event.instagramAccountId,
          accountConnectionId: accountMap.get(event.instagramAccountId)?.id,
          commentId: event.commentId,
          commentText: event.commentText,
          commenterId: event.commenterId,
          commenterName: event.commenterName,
          mediaId: event.mediaId,
          originalMediaId: event.originalMediaId,
          source: "WEBHOOK",
        },
        {
          jobId: `comment_${event.instagramAccountId}_${event.commentId}`,
        }
      );

      if (account) {
        await prisma.webhookEvent.update({
          where: { id: webhookEvent.id },
          data: { workspaceId: account.workspaceId },
        });
      }
    }

    // Button taps from opening DMs → deliver the reveal message.
    const postbackEvents = parsePostbackEvents(
      payload as Parameters<typeof parsePostbackEvents>[0]
    );

    for (const event of postbackEvents) {
      await queue.add(
        POSTBACK_JOB_NAME,
        {
          instagramAccountId: event.instagramAccountId,
          accountConnectionId: accountMap.get(event.instagramAccountId)?.id,
          userId: event.userId,
          payload: event.payload,
          mid: event.mid,
        },
        {
          // BullMQ forbids ":" in custom job ids, and the payload is
          // "reveal:<id>", so build with underscores and strip any colons.
          jobId: `postback_${event.instagramAccountId}_${event.userId}_${(
            event.mid ?? event.payload
          ).replace(/:/g, "_")}`,
        }
      );
    }

    // Inbound DMs → keyword-triggered autoreply.
    const messageEvents = parseMessageEvents(
      payload as Parameters<typeof parseMessageEvents>[0]
    );

    for (const event of messageEvents) {
      const account = accountMap.get(event.instagramAccountId);
      if (!account) continue;

      await queue.add(
        MESSAGE_JOB_NAME,
        {
          instagramAccountId: event.instagramAccountId,
          accountConnectionId: accountMap.get(event.instagramAccountId)?.id,
          messageId: event.messageId,
          messageText: event.messageText,
          senderId: event.senderId,
        },
        {
          // Message ids can contain characters BullMQ rejects in a job id (":"
          // in particular). base64url encodes into exactly the allowed alphabet
          // and stays injective — substituting invalid characters would let two
          // distinct mids collapse onto one job id, silently dropping a reply.
          // B6 removes the job by this id when the DM is unsent.
          jobId: messageJobId(event.instagramAccountId, event.messageId),
        }
      );

      if (account) {
        await prisma.webhookEvent.update({
          where: { id: webhookEvent.id },
          data: { workspaceId: account.workspaceId },
        });
      }
    }

    // B5: a DM with text in `standby`, while another app receives the
    // conversation. Only its stop, start or hand-off word counts (the
    // worker answers nothing else there), so a person who writes "Stopp"
    // is opted out wherever they write it. The message job's id, so an
    // unsend removes it like any DM's job (B6).
    for (const event of parseStandbyMessageEvents(
      payload as Parameters<typeof parseStandbyMessageEvents>[0]
    )) {
      const account = accountMap.get(event.instagramAccountId);
      if (!account) continue;

      await queue.add(
        STANDBY_MESSAGE_JOB_NAME,
        {
          instagramAccountId: event.instagramAccountId,
          accountConnectionId: account.id,
          messageId: event.messageId,
          messageText: event.messageText,
          senderId: event.senderId,
        },
        { jobId: messageJobId(event.instagramAccountId, event.messageId) }
      );
    }

    // DMs without text (a photo, a voice note, a sticker, the heart, a shared
    // reel): no campaign answers them, but they open Instagram's 24-hour
    // messaging window like any DM. Their own job records the sender's time
    // on the contact, so a read fallback, a follow-up or an offer that waits
    // for the window sees it. Never the message job: an older worker would
    // answer an empty DM for "any word" campaigns.
    const senderEvents = parseMessageSenderEvents(
      payload as Parameters<typeof parseMessageSenderEvents>[0]
    );

    for (const event of senderEvents) {
      const account = accountMap.get(event.instagramAccountId);
      if (!account) continue;

      await queue.add(
        DM_SENDER_JOB_NAME,
        {
          instagramAccountId: event.instagramAccountId,
          accountConnectionId: account.id,
          messageId: event.messageId,
          senderId: event.senderId,
        },
        {
          // Keyed on the message like the message job, in BullMQ's alphabet.
          jobId: `dmsender_${event.instagramAccountId}_${Buffer.from(
            event.messageId
          ).toString("base64url")}`,
        }
      );
    }

    // If a user reads the opening DM and never taps the button, deliver the
    // same next-step DM after five minutes. The worker no-ops this delayed job
    // if a real button tap has already delivered the reveal.
    const readEvents = parseReadEvents(
      payload as Parameters<typeof parseReadEvents>[0]
    );

    for (const event of readEvents) {
      const openingLogs = await prisma.dmLog.findMany({
        where: {
          commenterId: event.userId,
          status: "SENT",
          automation: {
            openingDmEnabled: true,
            instagramAccount: {
              instagramId: event.instagramAccountId,
            },
            // A paused campaign only for a reader it was sent to by hand
            // from the Kommentare page (M1): what follows its DM runs as for
            // an active one, and the worker finds it the same way.
            OR: [
              { isActive: true },
              {
                dmLogs: {
                  some: {
                    commenterId: event.userId,
                    matchedKeyword: MANUAL_MATCHED_KEYWORD,
                    status: "SENT",
                  },
                },
              },
            ],
          },
        },
        select: {
          commentId: true,
          automation: {
            select: {
              id: true,
            },
          },
        },
      });

      // A tap that delivered the link leaves a SENT "reveal:<user>" row, and
      // the fallback job returns as soon as it reads that row. So does a DM
      // keyword the campaign answered ("dm:<mid>"): the person typed the
      // keyword instead of tapping. Every later message this person reads
      // sends another receipt, so skip those campaigns here rather than queue
      // jobs that only wake the database to do nothing. The rows come with
      // the query above; no extra query.
      const revealedAutomationIds = new Set(
        openingLogs
          .filter(
            (log) =>
              log.commentId === `reveal:${event.userId}` ||
              log.commentId.startsWith('dm:')
          )
          .map((log) => log.automation.id)
      );
      const scheduledAutomationIds = new Set<string>();
      for (const log of openingLogs) {
        const automation = log.automation;
        // Only a comment's row means an opening DM went out. A DM keyword is
        // answered in the conversation the person started, with the link or
        // with a follow prompt whose own button delivers it. There is no
        // opening DM to fall back from, and a fallback would send the link a
        // second time.
        if (!isCommentRow(log.commentId)) continue;
        if (revealedAutomationIds.has(automation.id)) continue;
        if (scheduledAutomationIds.has(automation.id)) continue;
        scheduledAutomationIds.add(automation.id);

        await queue.add(
          POSTBACK_JOB_NAME,
          {
            instagramAccountId: event.instagramAccountId,
          accountConnectionId: accountMap.get(event.instagramAccountId)?.id,
            userId: event.userId,
            payload: `reveal:${automation.id}`,
            fallback: true,
          },
          {
            delay: OPENING_DM_READ_FALLBACK_DELAY_MS,
            jobId: `read_fallback_${event.instagramAccountId}_${event.userId}_${automation.id}`,
          }
        );
      }
    }

    // B6: someone unsent a DM. Its stored copies go now: the DM log text, the
    // stored notifications of the last 30 days and the jobs that could still
    // answer it (lib/conversation/unsent.ts); no Meta call. A database or
    // Redis that is briefly away, or a Redis that refuses for a while (full,
    // S9-C4), fails the webhook, so Meta delivers it again and every step
    // runs again (each is idempotent). Any other error would fail on every
    // delivery as well: it is written to Diagnostics, and the webhook goes on.
    if (provider === 'META') {
      for (const event of parseUnsentMessages(payload)) {
        const account = accountMap.get(event.instagramAccountId);
        if (!account) continue;
        try {
          await removeUnsentCopies({ account, senderId: event.senderId, mid: event.mid });
        } catch (error) {
          if (isTransientCleanupError(error)) throw error;
          await recordUnsentCleanupFailure(account.workspaceId, error);
        }
      }
    }

    await prisma.webhookEvent.update({
      where: { id: webhookEvent.id },
      data: {
        status: "PROCESSED",
        processedAt: new Date(),
      },
    });

    return;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    await prisma.webhookEvent.update({
      where: { id: webhookEvent.id },
      data: {
        status: "FAILED",
        errorMessage: message,
        processedAt: new Date(),
      },
    });

    throw error;
  }
}
