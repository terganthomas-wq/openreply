import {
  classifySendError,
  hasLegacyUnconfirmedDelivery,
  isConfirmedSendRejection,
  isDeliveryUnconfirmed,
  isMetaThrottle,
} from "@/lib/instagram/delivery-errors";
import {
  claimCommentDelivery,
  claimCommentPrivateReply,
  dmClaimInFlight,
  findPrivateReplyRival,
  MAX_COMMENT_SEND_ATTEMPTS,
  releaseCommentClaim,
  type PrivateReplyRival,
} from "./comment-delivery";
import {
  AccountPausedError,
  checkAccountPause,
  formatPauseTime,
  MAX_PAUSE_REQUEUES,
  metaLimitOf,
  nextPauseWait,
  PAUSE_JITTER_MS,
  pauseAccountForLimit,
  pauseJitterMs,
  pausedRunAt,
  pauseWaitMessage,
  requeueForPause,
} from "./account-pause";
import { lostTapPaceKey, recoveryPaceKey, reservePacedSlot } from "./send-pacing";
import { afterLinkDelivered } from "./after-delivery";
import {
  claimPostbackDelivery,
  formatError,
  isTemplateRejection,
  isUniqueViolation,
  logWorkerEvent,
  sendClaimedPostback,
  sendPostbackOnce,
} from "./send-helpers";
import type {
  InstagramAccount,
  Prisma,
  Workspace,
} from "@/app/generated/prisma/client";
import type { RateLimitError } from "@/lib/meta/client";
import {
  boundCampaignsFirst,
  matchCommentToCampaign,
} from "@/lib/automation/comment-match";
import {
  followRequestTexts,
  LINK_TEXT_FALLBACK,
  type BuiltInTextGap,
} from "@/lib/campaigns/fallback-texts";
import {
  MANUAL_MATCHED_KEYWORD,
  manualSendJobBase,
} from "@/lib/comments/manual";
import { ensureContactSafe, type ContactSummary } from "@/lib/contacts/store";
import { OFFER_PAYLOAD_PREFIX, withinWindow } from "@/lib/offers/schedule";
import { processOffer, processOfferTap } from "@/lib/offers/worker";
import { CATCH_UP_SPACING_MS } from "@/lib/instagram/catch-up-state";
import {
  CATCH_UP_BRAKE_WAIT_MS,
  CATCH_UP_USAGE_BRAKE_PERCENT,
  recoverJobId,
  runConnectionCatchUp,
} from "@/lib/instagram/connection-catch-up";
import { classifyConnectionError } from "@/lib/instagram/connection-check";
import {
  errorClassAndCode,
  isMarkedUnsent,
  messageJobId,
  scrubUnsentDmLogs,
  UNSENT_NOT_SENT,
} from "@/lib/conversation/unsent";
import {
  BUTTON_TAP_ROW_TEXT,
  REPLY_WORD_ROW_TEXT,
  withReplyWordHint,
} from "@/lib/conversation/reply-word";
import { handleReplyWord } from "@/lib/conversation/reply-word-messages";
import {
  blocksDirectAnswers,
  sendDecision,
  type AutomationBlock,
} from "@/lib/conversation/automation-block";
import {
  blockedMessage,
  CONTACT_STATE_SELECT,
  heldJobId,
  logConversationEvent,
  personBlock,
  queueHeldCopy,
} from "@/lib/conversation/automation-state";
import {
  handleControlMessage,
  type ControlAccount,
} from "@/lib/conversation/control-messages";
import { handleEcho } from "@/lib/conversation/owner-reply";
import { linkSentSince, lostTapAnswered } from "@/lib/instagram/lost-tap-records";
import { LOST_TAP_SPACING_MS } from "@/lib/instagram/lost-tap-state";
import { runLostTapSearch } from "@/lib/instagram/lost-tap-search";
import { recentAccountUsagePercent } from "@/lib/meta/usage";
import { createHash } from "node:crypto";
import { UnrecoverableError, Worker, type Job } from "bullmq";
import {
  getDMQueue,
  getRedisConnection,
  CATCH_UP_JOB_NAME,
  COMMENT_JOB_NAME,
  DM_SENDER_JOB_NAME,
  LOST_TAP_SEARCH_JOB_NAME,
  MESSAGE_JOB_NAME,
  POSTBACK_JOB_NAME,
  FOLLOWUP_JOB_NAME,
  OFFER_JOB_NAME,
  STANDBY_MESSAGE_JOB_NAME,
  ECHO_JOB_NAME,
  type DmQueueJob,
  type ProcessEchoJob,
  type ProcessCatchUpJob,
  type ProcessCommentJob,
  type ProcessDmSenderJob,
  type ProcessLostTapSearchJob,
  type ProcessMessageJob,
  type ProcessOfferJob,
  type ProcessPostbackJob,
  type ProcessFollowUpJob,
} from "./client";
import { prisma } from "@/lib/db/client";
import {
  getUserFollowStatus,
  resolveRecipientName,
  sendCommentReply,
  sendDirectMessage,
  sendDirectMessageWithButton,
  sendDirectMessageWithLinkButton,
  sendPrivateReply,
  sendPrivateReplyWithButton,
  sendPrivateReplyWithLinkButton,
} from "@/lib/instagram/provider";
import {
  createInstagramContext,
  hasInstagramCredentials,
  type InstagramContext,
} from "@/lib/instagram/provider";
import { matchKeywords } from "@/lib/utils/keyword-matcher";
import { reserveDMSlot, releaseDMSlot } from "@/lib/utils/rate-limiter";
import { DEMO_PRIVATE_REPLIES_PER_HOUR } from "@/lib/review-login/demo-access";
import {
  releaseWorkspaceDMReservation,
  reserveWorkspaceDMSend,
} from "@/lib/billing/usage";
import { recordWorkerAlert } from "@/lib/ops/worker-health";
import {
  appendLinkLines,
  buildTrackedUrl,
  renderMessageWithTracking,
  renderMessageWithoutLink,
} from "@/lib/tracking/message";
import { TRACKED_LINK_ORDER } from "@/lib/tracking/link-order";
import { hashRecipientId } from "@/lib/tracking/server";

const BACKOFF_DELAYS = [5 * 60 * 1000, 15 * 60 * 1000, 45 * 60 * 1000];

// How long to wait before re-checking a follow that came back false: one
// delay per re-check, each counted from the previous check.
//
// `is_user_follow_business` does not reflect a brand-new follow right away, and
// the follow gate asks people to follow and tap a button that is sitting in
// front of them — so tapping seconds after following is the normal case, not
// the exception. Rejecting on the first `false` therefore turns away the exact
// people who did what was asked, and they get told to follow an account they
// already follow.
//
// Two checks rather than one long wait: measured, a follow still read `false`
// 17 s after it happened and `true` by ~68 s. An early check catches the fast
// ones sooner; the last still covers the slow ones.
const FOLLOW_RECHECK_DELAYS_MS = (
  process.env.FOLLOW_RECHECK_DELAYS_MS ?? "20000,40000"
)
  .split(",")
  .map(Number)
  .filter((ms) => ms > 0);
const FOLLOW_RECHECK_TOTAL_MS = FOLLOW_RECHECK_DELAYS_MS.reduce(
  (total, ms) => total + ms,
  0
);

type WorkerTrackedLink = {
  slug: string;
  label: string | null;
  destinationUrl: string;
};

/**
 * Build the tappable link buttons for a DM. The first link uses the campaign's
 * `linkButtonLabel`; each additional link uses its own stored `label`. Capped at
 * Meta's 3-button limit for a button template.
 */
function buildLinkButtons(
  trackedLinks: WorkerTrackedLink[],
  primaryLabel: string | null,
  recipientToken: string
): { title: string; url: string }[] {
  return trackedLinks.slice(0, 3).map((link, index) => ({
    url: buildTrackedUrl(link.slug, undefined, recipientToken),
    title:
      (index === 0 ? primaryLabel : link.label) || link.label || "Open link",
  }));
}

/**
 * Fallback text when Meta rejects the button template: the text with the
 * primary link where `{link}` or its address stands, then every tracked link
 * that is not in it yet on a line of its own (appendLinkLines), so no link
 * is lost. A link DM without `{link}`, as the import and the dashboard's
 * create route store it, used to lose its primary link here.
 */
function buildInlineLinkFallback(
  message: string,
  commenterName: string | null | undefined,
  trackedLinks: WorkerTrackedLink[],
  bodyText: string,
  recipientToken: string
): string {
  const base =
    renderMessageWithTracking({
      message,
      commenterName,
      trackedLinks,
      recipientToken,
    }) || bodyText;
  return appendLinkLines(base, trackedLinks, recipientToken);
}

/**
 * The text of a link DM that goes out with its link buttons: its words
 * without `{link}`, or, with the campaign's links as text (B7), its words
 * with the primary link where `{link}` stands and every link not in them on
 * a line of its own, each with the person's token. The buttons stay either
 * way. A link DM without words of its own (only for a campaign stored
 * before that was refused, B9) gets the built-in one: `builtIn`.
 */
function linkMessageBody(
  automation: {
    dmMessage: string;
    linkAsTextEnabled?: boolean | null;
    trackedLinks: WorkerTrackedLink[];
  },
  commenterName: string | null | undefined,
  recipientToken: string
): { text: string; builtIn: boolean } {
  if (automation.linkAsTextEnabled) {
    return {
      text: appendLinkLines(
        renderMessageWithTracking({
          message: automation.dmMessage,
          commenterName,
          trackedLinks: automation.trackedLinks,
          recipientToken,
        }),
        automation.trackedLinks,
        recipientToken
      ),
      builtIn: false,
    };
  }
  const linkText = renderMessageWithoutLink({
    message: automation.dmMessage,
    commenterName,
  });
  return { text: linkText || LINK_TEXT_FALLBACK, builtIn: !linkText };
}

/**
 * B7: the hint the opening DM ends with while the campaign's reply word is
 * on, personalised like the opening itself; empty otherwise.
 */
function replyWordHintText(
  automation: { replyWordEnabled?: boolean | null; replyWordHint?: string | null },
  commenterName: string | null | undefined
): string {
  if (!automation.replyWordEnabled || !automation.replyWordHint?.trim()) return "";
  return renderMessageWithoutLink({ message: automation.replyWordHint, commenterName });
}

type RevealAutomation = {
  id: string;
  workspaceId: string;
  /** S9-C10: for the built-in text warning. */
  name: string;
  dmMessage: string;
  linkButtonLabel: string | null;
  linkAsTextEnabled?: boolean | null;
  trackedLinks: WorkerTrackedLink[];
  instagramAccount: { instagramId: string };
};

/**
 * B9: a campaign stored without its own follow request or link text got the
 * built-in one (lib/campaigns/fallback-texts.ts). Each time, a WARNING in
 * Diagnostics names the campaign and what it lacks, so the owner completes
 * it; saving a campaign like that is refused since (lib/campaigns/schema.ts).
 * The name is in the message (S9-C10, R2K2): Diagnostics shows no payload.
 * Best effort, like every event: it never fails the send it reports.
 */
async function logBuiltInText(
  automation: { id: string; workspaceId: string; name: string },
  gap: BuiltInTextGap
): Promise<void> {
  await logWorkerEvent({
    workspaceId: automation.workspaceId,
    level: "WARNING",
    message: `Built-in text sent: campaign "${automation.name}" has no ${gap}`,
    payload: { automationId: automation.id },
  });
}

/**
 * Deliver a campaign's reveal message as a direct message. Shared by the
 * button-tap (postback) path and the DM keyword-trigger path — both already
 * have an open conversation with the user, so neither uses a private reply.
 */
async function sendRevealDirectMessage({
  accessToken,
  automation,
  userId,
  commenterName,
  context,
}: {
  accessToken: InstagramContext;
  automation: RevealAutomation;
  userId: string;
  commenterName: string | null;
  context: string;
}): Promise<void> {
  if (automation.trackedLinks.length === 0) {
    await sendDirectMessage({
      context: accessToken,
      instagramAccountId: automation.instagramAccount.instagramId,
      userId: userId,
      message: renderMessageWithTracking({
        message: automation.dmMessage,
        commenterName,
        trackedLinks: automation.trackedLinks,
      }),
    });
    return;
  }

  // Try button template first; if Meta rejects it, fall back to inline links.
  // A link DM without words of its own (only for a campaign stored before
  // that was refused) gets the built-in one above the button; with the
  // campaign's links as text (B7) the text carries them too.
  const recipientToken = hashRecipientId(userId);
  const body = linkMessageBody(automation, commenterName, recipientToken);
  const buttons = buildLinkButtons(
    automation.trackedLinks,
    automation.linkButtonLabel,
    recipientToken
  );

  let builtInSent = false;
  try {
    await sendDirectMessageWithLinkButton({
      context: accessToken,
      instagramAccountId: automation.instagramAccount.instagramId,
      userId: userId,
      text: body.text,
      buttons: buttons,
    });
    builtInSent = body.builtIn;
  } catch (buttonError) {
    // A closed messaging window rejects the text retry too, so don't let it
    // overwrite the original error with a misleading one.
    if (!isTemplateRejection(buttonError)) throw buttonError;

    console.log(
      `[DM Worker] Button template rejected in ${context}, falling back to inline link:`,
      formatError(buttonError)
    );
    try {
      await sendDirectMessage({
        context: accessToken,
        instagramAccountId: automation.instagramAccount.instagramId,
        userId: userId,
        message: buildInlineLinkFallback(
          automation.dmMessage,
          commenterName,
          automation.trackedLinks,
          body.text,
          recipientToken
        ),
      });
    } catch (fallbackError) {
      throw classifySendError(fallbackError);
    }
  }
  // The inline text after a refused button carries the link itself.
  if (builtInSent) await logBuiltInText(automation, "link text");
}


function connectionScope(data: DmQueueJob) {
  return data.accountConnectionId ? { instagramAccountId: data.accountConnectionId } : {};
}

/**
 * What a comment job's copies are named after (the pause's `_pause_<n>`, the
 * hourly limit's `_retry_<n>`): comment_<account>_<comment>, or for a manual
 * send manual_<account>_<comment>_<campaign> (manualSendJobBase). A manual
 * send's copies carry the chosen campaign, so they must never share an id
 * with the copies of the comment's automatic job, which BullMQ would take
 * for the same job and drop.
 */
function commentJobBase(data: ProcessCommentJob): string {
  return data.forceAutomationId
    ? manualSendJobBase({
        instagramId: data.instagramAccountId,
        commentId: data.commentId,
        automationId: data.forceAutomationId,
      })
    : `comment_${data.instagramAccountId}_${data.commentId}`;
}

// When the tap behind a postback job happened (epoch ms). A follow re-check
// carries the time of the tap it repeats; a tap is its own job's timestamp.
function tapTime(job: Job<ProcessPostbackJob>): number {
  return job.data.tappedAt ?? job.timestamp ?? Date.now();
}

// What the DM log row of a tap's link says brought it: the tap, or a typed
// reply word standing in for it (B7). The row (reveal:<person>) is reused
// for every link to the person, so every write of it sets this, not only
// the first: it names what brought the latest link.
function tapRowText(job: Job<ProcessPostbackJob>): string {
  return job.data.replyWord ? REPLY_WORD_ROW_TEXT : BUTTON_TAP_ROW_TEXT;
}

/**
 * When a copy of a comment job runs that may not run before `earliest`: then,
 * or, for a job of the catch-up after a lost connection (source RECOVERY),
 * the catch-up's next free slot after it (lib/queue/send-pacing.ts). The
 * catch-up planned its jobs one CATCH_UP_SPACING_MS apart; copies that all
 * ran in the minute after an R1 pause would be the burst that runs into
 * Meta's limit again. Other jobs keep `earliest`: they must not wait behind
 * hours of catch-up. Should Redis not answer, `earliest` too.
 */
async function copyRunAt(
  data: ProcessCommentJob,
  earliest: number
): Promise<number> {
  if (data.source !== "RECOVERY") return earliest;
  try {
    return await reservePacedSlot(recoveryPaceKey(data.instagramAccountId), {
      earliest,
      spacingMs: CATCH_UP_SPACING_MS,
    });
  } catch (error) {
    console.error(
      "[DM Worker] Could not take a slot of the catch-up's pace:",
      formatError(error)
    );
    return earliest;
  }
}

/**
 * Put a comment back for the end of its account's pause instead of calling
 * Meta (lib/queue/account-pause.ts): its DM leg waits as PENDING with the
 * time of the next try, and a delayed copy of the job runs then, as
 * comment_<account>_<comment>_pause_<n>. The copy goes through every
 * campaign of the comment again, the one bound to the post first. A manual
 * send's copy is manual_<account>_<comment>_<campaign>_pause_<n> and sends
 * the chosen campaign again (commentJobBase). A catch-up job's copy runs in
 * the catch-up's next free slot after the pause (copyRunAt), not in the
 * minute after it.
 *
 * With `releaseClaim`, this job claimed the DM leg for a send that Meta
 * refused with a request limit. The claim is given back before the copy is
 * queued (a copy that ran first would find it and take the DM for sent), and
 * the refused try does not count as one of the comment's send attempts.
 *
 * After MAX_PAUSE_REQUEUES copies the comment is not put back ("capped"):
 * the caller fails it as any refused send.
 */
async function holdCommentForPause({
  job,
  automationId,
  resumeAt,
  releaseClaim,
}: {
  job: Job<ProcessCommentJob>;
  automationId: string;
  resumeAt: number;
  releaseClaim: boolean;
}): Promise<"held" | "capped"> {
  const { instagramAccountId, commentId } = job.data;
  const held = (job.data.pauseRequeue ?? 0) + 1;
  if (held > MAX_PAUSE_REQUEUES) return "capped";

  const jobId = `${commentJobBase(job.data)}_pause_${held}`;
  const runAt = await copyRunAt(job.data, pausedRunAt(resumeAt, jobId));
  const reason = pauseWaitMessage(runAt);
  console.log(`[DM Worker] Comment ${commentId}: ${reason} (wait ${held})`);
  if (releaseClaim) {
    await releaseCommentClaim(automationId, commentId, reason);
  } else {
    await prisma.dmLog.updateMany({
      where: {
        automationId,
        commentId,
        status: { not: "SENT" },
        dmDeliveryUnconfirmed: false,
      },
      data: { status: "PENDING", errorMessage: reason },
    });
  }
  await requeueForPause({
    name: COMMENT_JOB_NAME,
    data: { ...job.data, pauseRequeue: held },
    jobId,
    instagramAccountId,
    resumeAt,
    runAt,
  });
  return "held";
}

function pauseGaveUpMessage(resumeAt: number): string {
  return `Instagram request limit: the account was still paused after ${MAX_PAUSE_REQUEUES} waits (until ${formatPauseTime(resumeAt)}), so the DM was not sent`;
}

/**
 * The comment's account is paused, and nothing was claimed or sent for it
 * yet: the comment waits for the end of the pause, or, after
 * MAX_PAUSE_REQUEUES waits, fails like a refused send (FAILED, and the job
 * is thrown back to BullMQ, whose retries send nothing while the pause
 * lasts). Its send attempts stay as they are either way.
 */
async function waitForAccountPause(
  job: Job<ProcessCommentJob>,
  automationId: string,
  resumeAt: number
): Promise<void> {
  const hold = await holdCommentForPause({
    job,
    automationId,
    resumeAt,
    releaseClaim: false,
  });
  if (hold === "held") return;
  const message = pauseGaveUpMessage(resumeAt);
  await prisma.dmLog.updateMany({
    where: {
      automationId,
      commentId: job.data.commentId,
      status: { not: "SENT" },
      dmDeliveryUnconfirmed: false,
    },
    data: { status: "FAILED", errorMessage: message },
  });
  throw new AccountPausedError(message, resumeAt);
}

function pauseWindowClosedMessage(resumeAt: number): string {
  return `Instagram request limit: the messaging window closes before the account's pause ends (${formatPauseTime(resumeAt)}), so the DM was not sent`;
}

// Why a message that waited for the account's pause is not sent after all,
// although the pause is over: its copy no longer reaches the campaign, or a
// tap's follow check after the pause finds no follow.
const PAUSE_CAMPAIGN_CHANGED_MESSAGE =
  "Not sent: the campaign was paused or changed while the account was paused";
const PAUSE_NO_FOLLOW_MESSAGE =
  "Not sent: the follow check after the account's pause found no follow";
// B7: a reply word's link that comes too late for Instagram's window.
const REPLY_WORD_WINDOW_CLOSED_MESSAGE =
  "Not sent: Instagram's 24-hour window from the reply word closed";

/**
 * A tap's copy, queued for the account's pause, ends without the link: the
 * person's link that waits for the pause (PENDING, holdTapForPause) is
 * logged FAILED with the reason, as a refused link is. Only a waiting row
 * changes: one that says the link went out stays as it is, and a tap whose
 * link never waited has no row to change (a follow request has none).
 *
 * Nothing else would end the wait: only the copies settle the row, and the
 * read fallback reads a waiting row as a link still to come and stands back,
 * so a row left PENDING would hold the fallback back for good.
 */
async function settleWaitingReveal(
  automationId: string,
  userId: string,
  errorMessage: string
): Promise<void> {
  await prisma.dmLog.updateMany({
    where: { automationId, commentId: `reveal:${userId}`, status: "PENDING" },
    data: { status: "FAILED", errorMessage },
  });
}

// The latest of some times (epoch ms), any of which may be missing.
function latestTime(
  ...times: (Date | number | null | undefined)[]
): number | null {
  let latest: number | null = null;
  for (const time of times) {
    if (time === null || time === undefined) continue;
    const ms = typeof time === "number" ? time : time.getTime();
    if (latest === null || ms > latest) latest = ms;
  }
  return latest;
}

// What became of a tap, a DM reply or a follow-up that met its account's
// pause (holdConversation).
type ConversationHold = "held" | "window-closed" | "capped";

/**
 * When a copy of a conversation job that may not run before `earliest` runs
 * in a pace of its own (a tap the search after a messaging silence
 * continued: lib/instagram/lost-tap-search.ts): the pace's next free slot
 * after it (lib/queue/send-pacing.ts), so the copies of taps that were
 * planned one LOST_TAP_SPACING_MS apart do not all run in the minute after an
 * R1 pause, the burst that runs into Meta's limit again. The slot only while
 * Instagram's window from `windowFrom` still allows it: lined up behind the
 * taps still planned, an older tap may come too late there, and then it runs
 * at `earliest` after all, as every other copy does. Should Redis not answer,
 * `earliest` too.
 */
async function pacedRunAt(
  pace: { key: string; spacingMs: number },
  earliest: number,
  windowFrom: number | null
): Promise<number> {
  try {
    const slot = await reservePacedSlot(pace.key, { earliest, spacingMs: pace.spacingMs });
    return withinWindow(windowFrom, slot) ? slot : earliest;
  } catch (error) {
    console.error("[DM Worker] Could not take a slot of the lost taps' pace:", formatError(error));
    return earliest;
  }
}

/**
 * Put a conversation job (a button tap, the reply to a DM, a follow-up) back
 * for the end of its account's pause: a copy of it runs then, as
 * `<baseJobId>_pause_<n>` (requeueForPause). Nothing was sent: the pause was
 * found before Instagram was called, or Instagram refused with a request
 * limit, which gave the message's claim back as any refusal does.
 *
 * The copy is queued only while it can still be sent. Instagram lets the
 * account message the person for 24 hours after their last tap or DM
 * (`windowFrom`). When that window is closed by the time the copy would run,
 * within withinWindow's margin, nothing is queued ("window-closed"), and
 * after MAX_PAUSE_REQUEUES waits neither ("capped"). The caller handles
 * these as it handles a closed window and a refused send. With `pace`, the
 * copy runs in that pace's next slot after the pause (pacedRunAt).
 *
 * `beforeQueue` gets what the job shows meanwhile ("Instagram request limit;
 * next try at …") and runs before the copy is queued, so what the caller
 * records can never land after the copy's own outcome. Should the copy then
 * not reach the queue, `undoWaiting` takes back what `beforeQueue` recorded
 * (no copy would ever settle it) before the error goes to BullMQ, whose
 * retry runs the job again.
 */
async function holdConversation({
  name,
  data,
  baseJobId,
  instagramAccountId,
  resumeAt,
  windowFrom,
  pace,
  beforeQueue,
  undoWaiting,
}: {
  name: string;
  data: DmQueueJob;
  /** The job's usual id, without ":" (BullMQ forbids it in custom ids). */
  baseJobId: string;
  instagramAccountId: string;
  resumeAt: number;
  windowFrom: number | null;
  pace?: { key: string; spacingMs: number };
  beforeQueue?: (reason: string) => Promise<unknown>;
  undoWaiting?: (reason: string, error: unknown) => Promise<unknown>;
}): Promise<ConversationHold> {
  const wait = nextPauseWait(baseJobId, data.pauseRequeue, resumeAt);
  if (!withinWindow(windowFrom, wait.runAt)) return "window-closed";
  if (wait.capped) return "capped";
  const runAt = pace ? await pacedRunAt(pace, wait.runAt, windowFrom) : wait.runAt;
  const reason = pauseWaitMessage(runAt);
  await beforeQueue?.(reason);
  try {
    await requeueForPause({
      name,
      data: { ...data, pauseRequeue: wait.number },
      jobId: wait.jobId,
      instagramAccountId,
      resumeAt,
      ...(pace ? { runAt } : {}),
    });
  } catch (error) {
    if (undoWaiting) {
      await undoWaiting(reason, error).catch((undoError) =>
        console.error(
          `[DM Worker] ${baseJobId}: what waits for the pause could not be taken back:`,
          formatError(undoError)
        )
      );
    }
    throw error;
  }
  console.log(`[DM Worker] ${baseJobId}: ${reason} (wait ${wait.number})`);
  return "held";
}

/**
 * What a message row shows when its copy for the account's pause could not
 * be queued: FAILED with the reason, so the read fallback and a lost tap's
 * job do not stand back on a wait that nothing will end. The job's retry
 * starts over with the row.
 */
function pauseQueueFailedMessage(error: unknown): string {
  return `Instagram request limit: the try after the account's pause could not be queued (${formatError(error)})`;
}

/**
 * Take back the PENDING that markDmLogWaiting wrote for `reason`, unless the
 * row changed since (another job's outcome stands).
 */
async function undoDmLogWaiting(
  row: { automationId: string; commentId: string },
  reason: string,
  error: unknown
): Promise<void> {
  await prisma.dmLog.updateMany({
    where: {
      automationId: row.automationId,
      commentId: row.commentId,
      status: "PENDING",
      errorMessage: reason,
    },
    data: { status: "FAILED", errorMessage: pauseQueueFailedMessage(error) },
  });
}

/**
 * Show on its DmLog row that a message waits for the account's pause:
 * PENDING with the time of the next try. A row that says the message went
 * out keeps saying so: another job sent it meanwhile, or, on a tap's row, an
 * earlier tap did, which the read fallback must still see.
 *
 * A tap's row (reveal:) is one per person and campaign, reused for every
 * link: it also takes the label of what brings the link that waits, a tap
 * or a reply word (tapRowText). Any other row keeps its text, which B6 may
 * have removed.
 */
async function markDmLogWaiting(
  row: Prisma.DmLogUncheckedCreateInput,
  reason: string
): Promise<void> {
  const label = row.commentId.startsWith("reveal:") ? { commentText: row.commentText } : {};
  const { count } = await prisma.dmLog.updateMany({
    where: {
      automationId: row.automationId,
      commentId: row.commentId,
      status: { not: "SENT" },
    },
    data: { status: "PENDING", errorMessage: reason, ...label },
  });
  if (count > 0) return;
  try {
    await prisma.dmLog.create({
      data: { ...row, status: "PENDING", errorMessage: reason },
    });
  } catch (error) {
    // The row is there after all and says the message went out: leave it.
    if (!isUniqueViolation(error)) throw error;
  }
}

// What a comment job loads with each campaign it may answer with.
const COMMENT_CAMPAIGN_INCLUDE = {
  instagramAccount: true,
  workspace: true,
  trackedLinks: {
    select: {
      slug: true,
      label: true,
      destinationUrl: true,
    },
    orderBy: TRACKED_LINK_ORDER,
  },
} satisfies Prisma.AutomationInclude;

/**
 * The campaign a manual send names (forceAutomationId), on the comment's own
 * account, or none. Its keywords, its question filter, its post and whether
 * it is active do not matter: the owner chose it for this comment (an
 * inactive campaign may be sent by hand, the page says so). A campaign that
 * was deleted or moved to another account since sends nothing, recorded in
 * Diagnostics.
 */
async function loadManualCampaign(data: ProcessCommentJob) {
  const automation = await prisma.automation.findFirst({
    where: {
      id: data.forceAutomationId,
      ...connectionScope(data),
      instagramAccount: { instagramId: data.instagramAccountId },
    },
    include: COMMENT_CAMPAIGN_INCLUDE,
  });
  if (automation) return [automation];

  console.warn(
    `[DM Worker] Manual send for comment ${data.commentId}: campaign ${data.forceAutomationId} not found`
  );
  const account = await prisma.instagramAccount
    .findUnique({
      where: { instagramId: data.instagramAccountId },
      select: { workspaceId: true },
    })
    .catch(() => null);
  await logWorkerEvent({
    workspaceId: account?.workspaceId ?? null,
    level: "WARNING",
    message: `Manual send for comment ${data.commentId} not sent: the campaign was deleted or belongs to another account`,
    payload: {
      kind: "manual-send",
      commentId: data.commentId,
      automationId: data.forceAutomationId ?? null,
    },
  });
  return [];
}

// Why a manual send's public reply is closed: the owner switched "Öffentlich
// antworten" off. Written with the DM claim (claimCommentPrivateReply), and
// opened again only by a later manual send with it switched on.
const MANUAL_PUBLIC_REPLY_OFF =
  "Not posted: the public reply was switched off for this manual send";

// What a comment's DmLog row shows while its account's connection is lost
// (A1): nothing is sent or posted, and no attempt is counted.
const CONNECTION_LOST_MESSAGE =
  "Not sent: the Instagram connection is lost; nothing goes out until the account is reconnected";

/** How long a comment job waits for another campaign's DM on its way before it looks again. */
const RIVAL_RECHECK_MS = 60_000;
/** The looks are spread over this much more, by the copy's id. */
const RIVAL_RECHECK_SPREAD_MS = 30_000;
/**
 * Looks at most (about 6 to 9 minutes). A claim that is still on its way then
 * counts as a DM that may have gone out, as it does once it is older than a
 * send takes (DM_CLAIM_IN_FLIGHT_MS).
 */
const MAX_RIVAL_RECHECKS = 6;
/** How often a catch-up job waits for Meta's usage to drop; then it is sent. */
const MAX_RECOVERY_USAGE_WAITS = 4;

function dedupMessage(rival: PrivateReplyRival): string {
  return rival.state === "sent"
    ? `Another campaign (${rival.name}) already sent the one private reply Instagram allows for this comment`
    : `Another campaign (${rival.name}) is sending, or may have sent, the one private reply Instagram allows for this comment`;
}

/**
 * Another campaign's DM is on its way for this comment (its claim is in
 * flight), and Instagram allows one private reply per comment. Nothing is
 * decided yet: that DM may still be refused, or wait for a pause, and give
 * its claim back. So this campaign's row waits (PENDING, with the reason),
 * and a delayed copy of the job looks again in about a minute, as
 * <job base>_dedup_<n> (commentJobBase), through every campaign of the
 * comment in order. "capped" after MAX_RIVAL_RECHECKS looks.
 */
async function waitForRival(
  job: Job<ProcessCommentJob>,
  automationId: string,
  rival: PrivateReplyRival
): Promise<"held" | "capped"> {
  const { commentId } = job.data;
  const next = (job.data.dedupRecheck ?? 0) + 1;
  if (next > MAX_RIVAL_RECHECKS) return "capped";
  const jobId = `${commentJobBase(job.data)}_dedup_${next}`;
  const now = Date.now();
  const runAt =
    now + RIVAL_RECHECK_MS + (pauseJitterMs(jobId) % RIVAL_RECHECK_SPREAD_MS);
  const reason = `Waiting: another campaign (${rival.name}) is sending the one private reply Instagram allows for this comment; next look at ${formatPauseTime(runAt)}`;
  await prisma.dmLog.updateMany({
    where: {
      automationId,
      commentId,
      status: { not: "SENT" },
      dmDeliveryUnconfirmed: false,
    },
    data: { status: "PENDING", errorMessage: reason },
  });
  await getDMQueue().add(
    COMMENT_JOB_NAME,
    { ...job.data, dedupRecheck: next },
    {
      jobId,
      delay: Math.max(0, runAt - now),
      removeOnComplete: true,
      removeOnFail: true,
    }
  );
  console.log(`[DM Worker] Comment ${commentId}: ${reason}`);
  return "held";
}

/**
 * Another campaign's row takes this comment's one private reply: this
 * campaign stands back. For good (SKIPPED_DEDUP, which the sweep and the
 * catch-up count as handled) when that DM went out or may have; while it is
 * only on its way, the comment waits and looks again (waitForRival): "wait",
 * and the caller ends the job, as no campaign of the comment can send now.
 * Only a row that is not claimed changes: its own claim is never this job's
 * to overwrite.
 */
async function standBackForRival(
  job: Job<ProcessCommentJob>,
  automationId: string,
  matchedKeyword: string | null,
  rival: PrivateReplyRival
): Promise<"wait" | "skipped"> {
  if (
    rival.state === "sending" &&
    (await waitForRival(job, automationId, rival)) === "held"
  ) {
    return "wait";
  }
  await prisma.dmLog.updateMany({
    where: {
      automationId,
      commentId: job.data.commentId,
      status: { not: "SENT" },
      dmDeliveryUnconfirmed: false,
    },
    data: {
      status: "SKIPPED_DEDUP",
      matchedKeyword,
      errorMessage: dedupMessage(rival),
    },
  });
  return "skipped";
}

/**
 * A catch-up job (source RECOVERY) while Meta reports the app or the account
 * at CATCH_UP_USAGE_BRAKE_PERCENT of a request limit (a report of the last
 * few minutes): its DM waits for the catch-up's next slot at least
 * CATCH_UP_BRAKE_WAIT_MS later, as recover_<account>_<comment>_wait_<n>, so
 * the catch-up does not use up what the account's taps and new comments
 * need. Nothing is claimed or reserved, so no attempt is used. "capped"
 * after MAX_RECOVERY_USAGE_WAITS waits: the DM is sent then, and an R1 pause
 * holds it should Meta refuse.
 */
async function holdRecoveryForUsage(
  job: Job<ProcessCommentJob>,
  automationId: string,
  percent: number
): Promise<"held" | "capped"> {
  const { instagramAccountId, commentId } = job.data;
  const next = (job.data.usageWait ?? 0) + 1;
  if (next > MAX_RECOVERY_USAGE_WAITS) return "capped";
  const now = Date.now();
  const runAt = await copyRunAt(job.data, now + CATCH_UP_BRAKE_WAIT_MS);
  const reason = `Meta reports ${Math.round(percent)} % of a request limit; the catch-up's DM waits until ${formatPauseTime(runAt)}`;
  await prisma.dmLog.updateMany({
    where: {
      automationId,
      commentId,
      status: { not: "SENT" },
      dmDeliveryUnconfirmed: false,
    },
    data: { status: "PENDING", errorMessage: reason },
  });
  await getDMQueue().add(
    COMMENT_JOB_NAME,
    { ...job.data, usageWait: next },
    {
      jobId: `${recoverJobId(instagramAccountId, commentId)}_wait_${next}`,
      delay: Math.max(0, runAt - now),
      removeOnComplete: true,
      removeOnFail: true,
    }
  );
  console.log(`[DM Worker] Comment ${commentId}: ${reason}`);
  return "held";
}

/**
 * A send Meta refused for a reason that may be the account's, not this
 * comment's (A1: a token or permission error, or the account not found),
 * while the connection check has seen the account refused at least once or
 * holds an incident open: the reason, or null. Only a confirmed rejection
 * can be meant here, which proves nothing went out; an answer that may have
 * been delivered is never given back.
 */
async function refusedWithAccount(
  accountRowId: string,
  error: unknown
): Promise<string | null> {
  if (!isConfirmedSendRejection(error) || isMetaThrottle(error)) return null;
  const verdict = classifyConnectionError(error);
  if (verdict.outcome !== "lost") return null;
  const account = await prisma.instagramAccount
    .findUnique({
      where: { id: accountRowId },
      select: { connectionCheckFailedAt: true, connectionLostAt: true },
    })
    .catch(() => null);
  return account?.connectionCheckFailedAt || account?.connectionLostAt
    ? verdict.reason
    : null;
}

/**
 * B5: a comment from a person whose state keeps every answer back (a stop,
 * or a pause they asked for or the owner set; a pause after the owner's own
 * reply does not, blocksDirectAnswers). Nothing is sent or posted for any
 * campaign of the comment, no attempt is used and no row is written, so the
 * sweep answers a comment still in its 72 hours once a pause has ended. A
 * manual send writes its campaign's row FAILED with the reason instead, so
 * the Kommentare page says why (a send queued just before the state began).
 * One INFO event per comment.
 */
async function commentKeptBack({
  job,
  automation,
  block,
  contactId,
  manual,
  matchedKeyword,
}: {
  job: Job<ProcessCommentJob>;
  automation: { id: string; workspaceId: string; instagramAccountId: string };
  block: AutomationBlock;
  contactId: string | null;
  manual: boolean;
  matchedKeyword: string | null;
}): Promise<void> {
  const { commentId, commenterId, commenterName, commentText } = job.data;
  const reason = blockedMessage(block);
  if (manual) {
    const { count } = await prisma.dmLog.updateMany({
      where: {
        automationId: automation.id,
        commentId,
        status: { not: "SENT" },
        dmDeliveryUnconfirmed: false,
      },
      data: { status: "FAILED", errorMessage: reason },
    });
    if (count === 0) {
      try {
        await prisma.dmLog.create({
          data: {
            workspaceId: automation.workspaceId,
            automationId: automation.id,
            instagramAccountId: automation.instagramAccountId,
            commenterId,
            commenterName,
            commentText,
            commentId,
            matchedKeyword,
            status: "FAILED",
            errorMessage: reason,
          },
        });
      } catch (error) {
        // The row is there after all and says the DM went out: leave it.
        if (!isUniqueViolation(error)) throw error;
      }
    }
  }
  await logConversationEvent({
    workspaceId: automation.workspaceId,
    kind: "comment-kept-back",
    message:
      block.kind === "stopped"
        ? "Comment not answered: the person opted out of automated messages"
        : "Comment not answered: automated messages to this person are paused",
    userId: commenterId,
    contactId,
    details: { automationId: automation.id, commentId, manual },
  });
  console.log(`[DM Worker] Comment ${commentId}: ${reason}`);
}

/**
 * A comment's DM that cannot go out for a token problem (the account has no
 * token, or it cannot be decrypted): the campaign's row says FAILED with why,
 * without using an attempt. Never over a DM that went out (SENT) or may have
 * (dmDeliveryUnconfirmed), which a comment reaches this with while its
 * public reply is still owed: such a row stays as it is. Written FAILED, the
 * next job for the comment (the sweep, a retry) would send that DM a second
 * time (UEBERGABE 8.5).
 */
async function logCommentTokenProblem(
  job: Job<ProcessCommentJob>,
  automation: { id: string; workspaceId: string; instagramAccountId: string },
  matchedKeyword: string | null,
  errorMessage: string
): Promise<void> {
  const { commentId, commenterId, commenterName, commentText } = job.data;
  const { count } = await prisma.dmLog.updateMany({
    where: {
      automationId: automation.id,
      commentId,
      status: { not: "SENT" },
      dmDeliveryUnconfirmed: false,
    },
    data: { status: "FAILED", errorMessage },
  });
  if (count > 0) return;
  try {
    await prisma.dmLog.create({
      data: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId,
        commenterName,
        commentText,
        commentId,
        matchedKeyword,
        status: "FAILED",
        errorMessage,
      },
    });
  } catch (error) {
    // The row is there after all and says the DM went out or may have: it
    // stays as it is.
    if (!isUniqueViolation(error)) throw error;
  }
}

async function processComment(job: Job<ProcessCommentJob>): Promise<void> {
  const {
    instagramAccountId,
    commentId,
    commentText,
    commenterId,
    commenterName,
    mediaId,
    originalMediaId,
  } = job.data;
  const requeueAttempt = job.data.requeueAttempt ?? 0;
  // A manual send from the Kommentare page (lib/comments/manual.ts): exactly
  // the campaign it names, with the public reply as the owner chose.
  // Everything else, from the claims to what follows the DM, is the same.
  const manual = Boolean(job.data.forceAutomationId);

  const automations = manual
    ? await loadManualCampaign(job.data)
    : // Campaigns bound to the commented post go first
      // (lib/automation/comment-match.ts): only the first campaign to send
      // can use the comment's one private reply.
      boundCampaignsFirst(
        await prisma.automation.findMany({
          where: {
            ...connectionScope(job.data),
            // Match campaigns bound to this specific post, plus any-post
            // campaigns. A comment left on an ad carries the ad's own media
            // id, while the campaign is bound to the post the ad was created
            // from, so both ids have to be considered or the comment is
            // dropped without a trace.
            OR: [
              { postId: mediaId },
              ...(originalMediaId ? [{ postId: originalMediaId }] : []),
              { matchAnyPost: true },
            ],
            isActive: true,
            instagramAccount: {
              instagramId: instagramAccountId,
            },
          },
          include: COMMENT_CAMPAIGN_INCLUDE,
          orderBy: { createdAt: "asc" },
        }),
        mediaId,
        originalMediaId
      );

  // Recorded once per job, by the first campaign with work to do for this
  // comment. Undefined until then, null when that write failed.
  let contactId: string | null | undefined;

  for (const automation of automations) {
    // A campaign can leave questions to a human, "any word" campaigns fire on
    // every comment, the others need a keyword. A manual send needs neither:
    // the owner chose the campaign for this comment.
    const matchResult = manual
      ? { matched: true, matchedKeyword: MANUAL_MATCHED_KEYWORD }
      : matchCommentToCampaign(automation, commentText);

    if (!matchResult.matched) {
      continue;
    }

    // Whether this campaign posts its public reply. A manual send says it
    // itself (off when the owner already answered in public); without that,
    // the campaign's setting.
    const publicReplyOn =
      manual && typeof job.data.publicReplyOverride === "boolean"
        ? job.data.publicReplyOverride
        : automation.publicReplyEnabled;

    const existingLog = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId,
        },
      },
    });

    if (existingLog?.status === "FAILED" && hasLegacyUnconfirmedDelivery(existingLog.errorMessage)) {
      await prisma.dmLog.update({
        where: { automationId_commentId: { automationId: automation.id, commentId } },
        data: { dmDeliveryUnconfirmed: true },
      });
      existingLog.dmDeliveryUnconfirmed = true;
    }

    const alreadyDmd = existingLog?.status === "SENT";
    const alreadyPublicReplied = Boolean(existingLog?.publicReplySentAt);
    const needsDm = !alreadyDmd && !existingLog?.dmDeliveryUnconfirmed &&
      (existingLog?.attempts ?? 0) < MAX_COMMENT_SEND_ATTEMPTS;
    // The public reply follows the DM, so it is owed only once the DM went out
    // (or may have).
    const dmWentOut = alreadyDmd || Boolean(existingLog?.dmDeliveryUnconfirmed);
    // Another job's claim on this campaign's DM, on its way right now. That
    // job posts the public reply once its DM went out: posted here, a "check
    // your DMs" could stand under a comment whose DM Instagram then refuses.
    // A claim older than a send takes counts as a DM that may have gone out
    // (its worker died), and gets its public reply here.
    const claimOnItsWay = Boolean(existingLog && dmClaimInFlight(existingLog));

    // Skip only when there is genuinely nothing left to do. A comment whose DM
    // already went out but whose public reply never posted (e.g. it hit a rate
    // limit) must still come back so the public reply can be retried. A dedupe
    // skip is final: another campaign used the comment's private reply, and
    // the public reply belongs to that campaign. Not for a manual send: the
    // owner asks again, and the checks below decide anew (another campaign's
    // DM still rules it out).
    if (
      !manual &&
      (existingLog?.status === "SKIPPED_PLAN_LIMIT" ||
        existingLog?.status === "SKIPPED_DEDUP")
    ) {
      continue;
    }
    if (
      !needsDm &&
      (!dmWentOut || claimOnItsWay || alreadyPublicReplied || existingLog?.publicReplyDeliveryUnconfirmed || !publicReplyOn)
    ) {
      continue;
    }

    // The commenter becomes, or stays, a contact. A comment opens no
    // messaging window, so no interaction time is stamped. Best effort: a
    // failed write must not hold up the DM.
    if (contactId === undefined) {
      const contact = await ensureContactSafe({
        workspaceId: automation.workspaceId,
        instagramAccountId: automation.instagramAccountId,
        igsid: commenterId,
        username: commenterName ?? null,
      });
      contactId = contact?.id ?? null;
      // B5: the person's state, read once per comment before anything is
      // checked, claimed, reserved or sent, its opt-out record included
      // (lib/conversation/automation-state.ts). A stop, a hand-off or the
      // owner's pause keeps every campaign of the comment back; a pause after
      // the owner's own reply does not: the comment is the person's own.
      const block = await personBlock({
        contact,
        workspaceId: automation.workspaceId,
        businessInstagramId: instagramAccountId,
        igsid: commenterId,
      });
      if (block && blocksDirectAnswers(block)) {
        await commentKeptBack({
          job,
          automation,
          block,
          contactId,
          manual,
          matchedKeyword: matchResult.matchedKeyword,
        });
        return;
      }
    }

    if (!hasInstagramCredentials(automation.instagramAccount)) {
      await logCommentTokenProblem(
        job,
        automation,
        matchResult.matchedKeyword,
        "No Instagram access token available"
      );
      continue;
    }

    let accessToken: InstagramContext;
    try {
      accessToken = await createInstagramContext(
        automation.instagramAccount,
        `${job.id}:${automation.id}`
      );
    } catch {
      await logCommentTokenProblem(
        job,
        automation,
        matchResult.matchedKeyword,
        "Failed to decrypt Instagram access token"
      );
      continue;
    }

    await prisma.dmLog.upsert({
      where: { automationId_commentId: { automationId: automation.id, commentId } },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId, commenterName, commentText, commentId,
        matchedKeyword: matchResult.matchedKeyword,
        status: "PENDING",
      },
      update: {},
    });

    // A1: the account's connection is lost (an open incident). Meta refuses
    // every call until it is reconnected, and each refused DM would use up
    // one of the comment's three attempts. Nothing is called: the DM waits
    // (PENDING, no attempt), and the catch-up after the incident, the sweep
    // or "DM senden" sends it later. No other campaign could get through
    // either.
    if (automation.instagramAccount.connectionLostAt) {
      await prisma.dmLog.updateMany({
        where: {
          automationId: automation.id,
          commentId,
          status: { not: "SENT" },
          dmDeliveryUnconfirmed: false,
        },
        data: { status: "PENDING", errorMessage: CONNECTION_LOST_MESSAGE },
      });
      console.log(`[DM Worker] Comment ${commentId}: ${CONNECTION_LOST_MESSAGE}`);
      return;
    }

    // Public reply leg. It is posted after the DM leg, and only when the DM went
    // out or may have: a "check your DMs" reply under a comment whose DM was
    // refused or skipped would promise a message that never comes. A DM that
    // waits for a retry gets its public reply on the pass that sends it.
    // Idempotent across retries via publicReplySentAt.
    const postPublicReply = async (): Promise<void> => {
      if (manual && !publicReplyOn && automation.publicReplyEnabled) {
        // The owner sent this DM by hand without the public reply (usually
        // because they already answered in public). The public leg is closed
        // for good, as a reply that may have gone out closes it, so no later
        // webhook or sweep job posts the campaign's reply under the comment.
        // The DM claim closed it already (claimCommentPrivateReply); this is
        // for a manual job that found the DM sent by another one.
        await prisma.dmLog
          .updateMany({
            where: {
              automationId: automation.id,
              commentId,
              publicReplySentAt: null,
              publicReplyDeliveryUnconfirmed: false,
            },
            data: {
              publicReplyDeliveryUnconfirmed: true,
              publicReplyError: MANUAL_PUBLIC_REPLY_OFF,
            },
          })
          .catch((error) =>
            console.error(
              "[DM Worker] Could not close the public reply of a manual send:",
              formatError(error)
            )
          );
        return;
      }
      const replyPool =
        automation.publicReplyMessages.length > 0
          ? automation.publicReplyMessages
          : automation.publicReplyMessage
            ? [automation.publicReplyMessage]
            : [];
      // The owner asked for the public reply on this manual send: a closing
      // by an earlier manual send was opened again with the DM claim, so
      // only the claim below can tell whether the reply is still owed.
      const ownerAsked = manual && job.data.publicReplyOverride === true;
      if (
        !publicReplyOn ||
        replyPool.length === 0 ||
        (!ownerAsked &&
          (existingLog?.publicReplySentAt ||
            existingLog?.publicReplyDeliveryUnconfirmed)) ||
        !(await claimCommentDelivery(automation.id, commentId, "public"))
      ) {
        return;
      }
      try {
        const chosen = replyPool[Math.floor(Math.random() * replyPool.length)];
        const publicReply = renderMessageWithTracking({
          message: chosen,
          commenterName,
          trackedLinks: automation.trackedLinks,
        });
        await sendCommentReply({
          context: accessToken,
          commentId: commentId,
          message: publicReply,
          postId: mediaId,
        });
        await prisma.dmLog.update({
          where: {
            automationId_commentId: { automationId: automation.id, commentId },
          },
          data: { publicReplySentAt: new Date(), publicReplyError: null, publicReplyDeliveryUnconfirmed: false },
        });
      } catch (error) {
        console.error(
          "[DM Worker] Public comment reply failed:",
          formatError(error)
        );
        await prisma.dmLog
          .update({
            where: {
              automationId_commentId: {
                automationId: automation.id,
                commentId,
              },
            },
            data: { publicReplyError: formatError(classifySendError(error)), publicReplyDeliveryUnconfirmed: !isConfirmedSendRejection(error) },
          })
          .catch(() => {});
      }
    };

    // DM already handled on an earlier pass: only the public reply can be
    // left, and only if that DM went out. Don't re-send the DM.
    if (!needsDm) {
      if (dmWentOut) await postPublicReply();
      continue;
    }

    // Meta allows exactly ONE private reply per comment, ever — across every
    // campaign. When several campaigns match the same comment (duplicated
    // campaigns, or an any-post campaign overlapping a post-specific one), only
    // the first can deliver; the rest would fail with "The comment is invalid
    // for a private reply". Skip them explicitly instead of burning an API call
    // and logging a failure the user can do nothing about. Only the campaign
    // that sent the DM posts a public reply: a second "check your DMs" under
    // the same comment, from a campaign that sent nothing, adds noise and
    // promises a message that never comes. Every job, automatic or manual,
    // stands back for another campaign's DM that went out, may have, or is on
    // its way (then it looks again shortly: standBackForRival). This first
    // look only saves the reservations and the follow check; the claim below
    // decides, under a lock on the comment.
    const rival = await findPrivateReplyRival(commentId, automation.id);
    if (rival) {
      if (
        (await standBackForRival(job, automation.id, matchResult.matchedKeyword, rival)) ===
        "wait"
      ) {
        return;
      }
      continue;
    }

    // Meta refuses this account's calls for a request limit (the account is
    // paused): nothing is called and nothing reserved. The comment waits for
    // the end of the pause; the follow check and the send happen then.
    const pausedUntil = await checkAccountPause(instagramAccountId);
    if (pausedUntil !== null) {
      await waitForAccountPause(job, automation.id, pausedUntil);
      return;
    }

    // The catch-up after a lost connection sends what piled up while Meta
    // refused the account. Its DMs wait while Meta reports the app or the
    // account close to a limit: what is left belongs to new comments and to
    // the taps of people who just got their opening DM.
    if (job.data.source === "RECOVERY") {
      const percent = recentAccountUsagePercent(instagramAccountId);
      if (
        percent !== null &&
        percent >= CATCH_UP_USAGE_BRAKE_PERCENT &&
        (await holdRecoveryForUsage(job, automation.id, percent)) === "held"
      ) {
        return;
      }
    }

    const usage = await reserveWorkspaceDMSend(automation.workspaceId);
    if (!usage.allowed) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "SKIPPED_PLAN_LIMIT",
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
      });
      continue;
    }

    let rateLimit;
    try {
      // The app review's demo workspace sends at most 10 private replies an
      // hour (B2, plan S4 amendment E); every other account keeps Meta's 750.
      // A manual send from the Kommentare page goes through here as well.
      rateLimit = automation.workspace.reviewDemo
        ? await reserveDMSlot(instagramAccountId, requeueAttempt, DEMO_PRIVATE_REPLIES_PER_HOUR)
        : await reserveDMSlot(instagramAccountId, requeueAttempt);
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "FAILED",
          errorMessage: formatError(error),
        },
      });
      throw error;
    }

    if (!rateLimit.allowed) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );

      if (rateLimit.shouldSkip) {
        await prisma.dmLog.update({
          where: {
            automationId_commentId: {
              automationId: automation.id,
              commentId,
            },
          },
          data: {
            status: "SKIPPED_RATE_LIMIT",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Hourly Instagram DM rate limit reached",
          },
        });
        continue;
      }

      if (rateLimit.shouldRequeue) {
        await prisma.dmLog.update({
          where: {
            automationId_commentId: {
              automationId: automation.id,
              commentId,
            },
          },
          data: {
            status: "PENDING",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Hourly rate limit hit; retry scheduled",
          },
        });

        await getDMQueue().add(
          COMMENT_JOB_NAME,
          {
            ...job.data,
            requeueAttempt: requeueAttempt + 1,
          },
          {
            delay: rateLimit.requeueDelayMs,
            jobId: `${commentJobBase(job.data)}_retry_${requeueAttempt + 1}`,
          }
        );
        continue;
      }
    }

    // With an opening DM, the private reply is a button message; tapping it
    // fires a postback that delivers the reveal (see processPostback). Without
    // one, we send the reveal text directly as today.
    const useOpeningDm =
      automation.openingDmEnabled &&
      Boolean(automation.openingDmMessage) &&
      Boolean(automation.openingDmButtonLabel);

    // Follow-gating: the link is revealed only after a follow. When an opening
    // DM is enabled it comes FIRST, and its button routes into the follow check
    // (opening DM → follow gate → link). Without an opening DM, we check follow
    // status at comment time: confirmed followers get the link now, everyone
    // else gets the "follow me first" prompt (re-verified on tap).
    let sendFollowPrompt = false;
    if (automation.requireFollow && !useOpeningDm) {
      let alreadyFollows: boolean | null;
      try {
        // A request limit is thrown rather than read as unknown, which would
        // send the follow prompt to someone who may well follow.
        alreadyFollows = await getUserFollowStatus({
          context: accessToken,
          recipientId: commenterId,
          throwOnLimit: true,
        });
      } catch (error) {
        if (rateLimit?.reserved) await releaseDMSlot(instagramAccountId);
        await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);
        if (!isMetaThrottle(error)) throw error;
        const pause = await pauseAccountForLimit({
          instagramAccountId,
          workspaceId: automation.workspaceId,
          account: automation.instagramAccount.username,
          error,
        });
        await waitForAccountPause(job, automation.id, pause.resumeAt);
        return;
      }
      sendFollowPrompt =
        accessToken.provider === "ZERNIO"
          ? alreadyFollows === false
          : alreadyFollows !== true;
    }

    // Whether this private reply carries the link. The opening DM and the
    // follow prompt are logged SENT as well, but the link comes later, with
    // the tap on their button.
    const sendsLink = !useOpeningDm && !sendFollowPrompt;

    // The claim: this campaign's DM for the comment, and the comment's one
    // private reply, in one step (claimCommentPrivateReply). It fails when
    // another campaign's DM went out, may have, or is on its way (then this
    // campaign stands back as above), or when this campaign's own row cannot
    // be claimed: its DM went out, another job holds its claim, or its
    // attempts are used up. The claim labels the row with what this job
    // matched ("(manuell)" for a manual send, exactly when it claimed), and
    // a manual send closes the public reply in the same transaction when the
    // owner switched it off: from then on no other job posts it. Switched
    // on, a closing by an earlier manual send is opened again.
    let claim;
    try {
      claim = await claimCommentPrivateReply(automation.id, commentId, {
        matchedKeyword: matchResult.matchedKeyword,
        ...(manual && !publicReplyOn && automation.publicReplyEnabled
          ? { closePublicReply: MANUAL_PUBLIC_REPLY_OFF }
          : {}),
        ...(manual && job.data.publicReplyOverride === true
          ? { reopenPublicReply: MANUAL_PUBLIC_REPLY_OFF }
          : {}),
      });
    } catch (error) {
      if (rateLimit?.reserved) await releaseDMSlot(instagramAccountId);
      await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);
      throw error;
    }
    if (!claim.claimed) {
      if (rateLimit?.reserved) await releaseDMSlot(instagramAccountId);
      await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);
      if (
        claim.rival &&
        (await standBackForRival(job, automation.id, matchResult.matchedKeyword, claim.rival)) ===
          "wait"
      ) {
        return;
      }
      continue;
    }
    let delivered = false;
    // B9: what the campaign lacked when a built-in text went out.
    let builtInText: BuiltInTextGap | null = null;
    try {
      if (useOpeningDm) {
        // B7: with the reply word on, the hint below the text names the
        // word to type where Instagram shows no button (the web).
        const openingText = withReplyWordHint(
          renderMessageWithTracking({
            message: automation.openingDmMessage as string,
            commenterName,
            trackedLinks: [],
          }),
          replyWordHintText(automation, commenterName)
        );
        await sendPrivateReplyWithButton({
          context: accessToken,
          instagramAccountId: automation.instagramAccount.instagramId,
          commentId: commentId,
          text: openingText,
          buttonTitle: automation.openingDmButtonLabel as string,
          // The ":open" marker tells a tap here apart from the follow prompt's
          // own "I'm following" button, which sends the same prefix.
          payload: `${automation.requireFollow ? "followcheck" : "reveal"}:${automation.id}:open`,
          postId: mediaId,
          // B5: the register of the app's own sends names the commenter.
          recipientId: commenterId,
        });
      } else if (sendFollowPrompt) {
        // B9: a campaign without its own text gets the neutral built-in one.
        const request = followRequestTexts(automation);
        const promptText = renderMessageWithoutLink({
          message: request.message,
          commenterName,
        });
        await sendPrivateReplyWithButton({
          context: accessToken,
          instagramAccountId: automation.instagramAccount.instagramId,
          commentId: commentId,
          text: promptText,
          buttonTitle: request.buttonLabel,
          payload: `followcheck:${automation.id}`,
          postId: mediaId,
          // B5: the register of the app's own sends names the commenter.
          recipientId: commenterId,
        });
        if (request.builtIn) builtInText = "follow request";
      } else if (automation.trackedLinks.length > 0) {
        // Try button template first; if Meta rejects it, fall back to inline
        // links. With the campaign's links as text (B7) the text carries
        // them too.
        const recipientToken = hashRecipientId(commenterId);
        const body = linkMessageBody(automation, commenterName, recipientToken);
        const buttons = buildLinkButtons(
          automation.trackedLinks,
          automation.linkButtonLabel,
          recipientToken
        );

        try {
          await sendPrivateReplyWithLinkButton({
            context: accessToken,
            instagramAccountId: automation.instagramAccount.instagramId,
            commentId: commentId,
            text: body.text,
            buttons: buttons,
            postId: mediaId,
            recipientId: commenterId,
          });
          if (body.builtIn) builtInText = "link text";
        } catch (buttonError) {
          // Only a template rejection is worth retrying as text. Anything else
          // (closed window, comment already replied to) fails the same way and
          // would replace the real error with a misleading one.
          if (!isTemplateRejection(buttonError)) throw buttonError;

          console.log(
            "[DM Worker] Button template rejected, falling back to inline link:",
            formatError(buttonError)
          );
          const fallbackMessage = buildInlineLinkFallback(
            automation.dmMessage,
            commenterName,
            automation.trackedLinks,
            body.text,
            recipientToken
          );
          try {
            await sendPrivateReply({
              context: accessToken,
              instagramAccountId: automation.instagramAccount.instagramId,
              commentId: commentId,
              message: fallbackMessage,
              postId: mediaId,
              recipientId: commenterId,
            });
          } catch (fallbackError) {
            throw classifySendError(fallbackError);
          }
        }
      } else {
        const dmMessage = renderMessageWithTracking({
          message: automation.dmMessage,
          commenterName,
          trackedLinks: automation.trackedLinks,
          recipientToken: hashRecipientId(commenterId),
        });
        await sendPrivateReply({
          context: accessToken,
          instagramAccountId: automation.instagramAccount.instagramId,
          commentId: commentId,
          message: dmMessage,
          postId: mediaId,
          // B5: the register of the app's own sends names the commenter.
          recipientId: commenterId,
        });
      }

      delivered = true;
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "SENT",
          dmSentAt: new Date(),
          dmDeliveryUnconfirmed: false,
          errorMessage: null,
        },
      });
    } catch (error) {
      const sendError = classifySendError(error);
      // Retain reservations if the provider may have delivered the message.
      if (isConfirmedSendRejection(sendError)) {
        if (rateLimit?.reserved) await releaseDMSlot(instagramAccountId);
        await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);
      }
      let errorMessage = formatError(sendError);
      // A request limit proves nothing was sent, and the account's next calls
      // would be refused as well. The account pauses, the claim goes back
      // with its attempt, and the comment waits for the end of the pause.
      // This job then ends without an error: BullMQ's own retries (5 and 15
      // minutes) would only run into the limit again.
      if (!delivered && isMetaThrottle(sendError)) {
        const pause = await pauseAccountForLimit({
          instagramAccountId,
          workspaceId: automation.workspaceId,
          account: automation.instagramAccount.username,
          error: sendError,
        });
        const hold = await holdCommentForPause({
          job,
          automationId: automation.id,
          resumeAt: pause.resumeAt,
          releaseClaim: true,
        });
        if (hold === "held") return;
        errorMessage = `${pauseGaveUpMessage(pause.resumeAt)}. ${errorMessage}`;
      }
      // A1: Meta refused the account, not this comment (a token or
      // permission error, the account not found), while the connection check
      // has seen it refused already. The incident is about to open, and every
      // try until the reconnect would use up one of the comment's three
      // attempts. The claim goes back without counting it (the refusal proves
      // nothing went out), the DM waits, and the job ends without a retry:
      // the catch-up after the incident, the sweep or "DM senden" sends it.
      const accountRefusal = delivered
        ? null
        : await refusedWithAccount(automation.instagramAccountId, sendError);
      if (accountRefusal) {
        await releaseCommentClaim(
          automation.id,
          commentId,
          `Not sent: Instagram refused the account (${accountRefusal}) while its connection is being checked; this try does not count`
        );
        console.log(
          `[DM Worker] Comment ${commentId}: Instagram refused the account (${accountRefusal}); the DM waits for the connection`
        );
        return;
      }
      await prisma.dmLog.update({
        where: { automationId_commentId: { automationId: automation.id, commentId } },
        data: {
          status: delivered ? "SENT" : "FAILED",
          ...(delivered ? { dmSentAt: new Date() } : {}),
          errorMessage,
          dmDeliveryUnconfirmed: isDeliveryUnconfirmed(sendError),
        },
      });
      // A DM that may have arrived still gets its public reply. This job is
      // not retried (see processJob), so no later pass would post it.
      if (delivered || isDeliveryUnconfirmed(sendError)) {
        await postPublicReply().catch((replyError) =>
          console.error(
            "[DM Worker] Public comment reply failed:",
            formatError(replyError)
          )
        );
      }
      throw sendError;
    }

    if (builtInText) await logBuiltInText(automation, builtInText);

    // Outside the send's try block, like on every other delivery path: work
    // that follows the link must never turn it into a failure.
    if (sendsLink) {
      await afterLinkDelivered({
        automation,
        userId: commenterId,
        commenterName: commenterName ?? null,
        contactId: contactId ?? null,
        via: "private-reply",
        interactionAt: null,
        triggerId: commentId,
      });
    }

    await postPublicReply();
  }
}

// Tells someone whose "I'm following" tap is being re-checked that it is being
// looked at, so the chat does not sit silent while Instagram catches up with
// the follow. Opt-in through FOLLOW_RECHECK_ACK_MESSAGE, and best-effort: it
// never holds up the re-check, which is already queued when this runs.
//
// While the account is paused for a Meta request limit it is skipped, not
// held back: the re-check waits for the pause, and an acknowledgement that
// came after the pause would only arrive next to the link or the prompt.
// A limit on the acknowledgement itself pauses the account, so the re-check
// that follows waits as well.
async function sendFollowRecheckAck({
  context,
  instagramAccountId,
  automationId,
  userId,
  operationId,
  workspaceId,
  account,
}: {
  context: InstagramContext;
  instagramAccountId: string;
  automationId: string;
  userId: string;
  operationId: string | null;
  workspaceId: string;
  /** The account's username, for the pause's event. */
  account: string | null;
}): Promise<void> {
  const message = process.env.FOLLOW_RECHECK_ACK_MESSAGE?.trim();
  if (!message) return;
  try {
    if ((await checkAccountPause(instagramAccountId)) !== null) return;
    // One acknowledgement per re-check cycle: a burst of taps collapses into a
    // single re-check (bucketed job id) and should get a single reply too.
    const first = await getRedisConnection().set(
      `follow_recheck_ack:${automationId}:${userId}`,
      "1",
      "PX",
      FOLLOW_RECHECK_TOTAL_MS,
      "NX"
    );
    if (first !== "OK") return;
    const send = () =>
      sendDirectMessage({ context, instagramAccountId, userId, message });
    // Its own id: the tap's id is claimed later by the link or prompt that
    // the re-check sends, and claiming it here would suppress that message.
    // Without an id the Redis NX above is the only dedupe.
    if (operationId) {
      await sendPostbackOnce({ operationId: `${operationId}:ack`, send });
    } else {
      await send();
    }
  } catch (error) {
    const limit = metaLimitOf(error);
    if (limit) {
      await pauseAccountForLimit({
        instagramAccountId,
        workspaceId,
        account,
        error: limit,
      });
    }
    console.log(
      "[DM Worker] Failed to send follow re-check acknowledgement:",
      formatError(error),
    );
  }
}

/**
 * A button tap meets its account's pause, before anything was sent: the pause
 * was found, or Instagram refused the follow check, the follow prompt or the
 * link with a request limit (sendClaimedPostback gave the claim back, as for
 * any refusal). The tap waits for the end of the pause, as
 * postback_<claim>_pause_<n>, carrying the tap's time and id: the copy takes
 * the same claim, so it can never deliver this tap twice, and it starts the
 * same offer. `step` is what the tap was about to send or ask. The tap's
 * DmLog row is the link's, a follow request has none: a link that waits
 * shows on it (PENDING with the next try), and a follow check or prompt that
 * waits creates none. Once a link waited, though, its row stays PENDING
 * while the copies go on, also through the follow checks and prompts that
 * meet the pause before the link: each of them moves the next try along.
 *
 * A read fallback waits one minute longer than the taps and DM replies held
 * for the same pause. Whichever of those brings this person the link, the
 * fallback then finds it and sends nothing. A tap the search after a
 * messaging silence continued (lostTap) keeps its pace through the pause:
 * its copy runs in the lost taps' next free slot after it, while the window
 * allows (holdConversation, pacedRunAt). Should the copy not reach the
 * queue, the waiting link is logged FAILED again before the job fails: its
 * retry starts over, and nothing stands back on a wait that nothing ends.
 *
 * A closed window ends the tap here: a link is logged FAILED, and so is a
 * waiting link behind a follow check or prompt. "capped" ends it too: a
 * waiting link behind a follow check or prompt is logged FAILED here, with
 * `error`, what Instagram answered, if it was asked; a link that met the cap
 * itself is left to the caller, which fails the tap as a refused send.
 * Nothing is ever logged as sent.
 */
async function holdTapForPause({
  job,
  automation,
  contact,
  commenterName,
  tapId,
  operationId,
  resumeAt,
  step,
  error,
}: {
  job: Job<ProcessPostbackJob>;
  automation: { id: string; workspaceId: string; instagramAccountId: string };
  contact: ContactSummary | null;
  commenterName: string | null;
  tapId: string;
  operationId: string;
  resumeAt: number;
  step: "check" | "prompt" | "link";
  error?: unknown;
}): Promise<ConversationHold> {
  const { userId } = job.data;
  const fallback = Boolean(job.data.fallback);
  const dedupeId = `reveal:${userId}`;
  const outcome = await holdConversation({
    name: POSTBACK_JOB_NAME,
    data: {
      ...job.data,
      ...(fallback ? {} : { tappedAt: tapTime(job) }),
      tapId,
    },
    baseJobId: `postback_${operationId}`,
    instagramAccountId: job.data.instagramAccountId,
    resumeAt: fallback ? resumeAt + PAUSE_JITTER_MS : resumeAt,
    // A read fallback opens no window: only one the person opened counts.
    windowFrom: latestTime(
      contact?.lastInteractionAt,
      fallback ? null : tapTime(job)
    ),
    pace:
      job.data.lostTap && !fallback
        ? { key: lostTapPaceKey(job.data.instagramAccountId), spacingMs: LOST_TAP_SPACING_MS }
        : undefined,
    // Whichever way this copy's wait was recorded on the link's row.
    undoWaiting: fallback
      ? undefined
      : (reason, queueError) =>
          undoDmLogWaiting(
            { automationId: automation.id, commentId: dedupeId },
            reason,
            queueError
          ),
    beforeQueue: fallback
      ? undefined
      : step === "link"
        ? (reason) =>
            markDmLogWaiting(
              {
                workspaceId: automation.workspaceId,
                automationId: automation.id,
                instagramAccountId: automation.instagramAccountId,
                commenterId: userId,
                commenterName,
                commentText: tapRowText(job),
                commentId: dedupeId,
              },
              reason
            )
        : // Only a link that waits already: the row says when it is tried
          // next, never that a follow request waits.
          (reason) =>
            prisma.dmLog.updateMany({
              where: {
                automationId: automation.id,
                commentId: dedupeId,
                status: "PENDING",
              },
              data: { errorMessage: reason },
            }),
  });
  if (outcome === "held") return outcome;

  if (outcome === "window-closed" && (fallback || step !== "link")) {
    console.log(
      `[DM Worker] ${fallback ? "Read fallback" : "Tap"} not answered: the messaging window closes before the account's pause ends (${formatPauseTime(resumeAt)})`,
      job.id
    );
  }
  // A read fallback records nothing while it waits, nor after.
  if (fallback) return outcome;
  if (step !== "link") {
    const gaveUp = pauseGaveUpMessage(resumeAt);
    await settleWaitingReveal(
      automation.id,
      userId,
      outcome === "window-closed"
        ? pauseWindowClosedMessage(resumeAt)
        : error
          ? `${gaveUp}. ${formatError(error)}`
          : gaveUp
    );
    return outcome;
  }
  if (outcome === "capped") return outcome;
  await prisma.dmLog.upsert({
    where: {
      automationId_commentId: { automationId: automation.id, commentId: dedupeId },
    },
    create: {
      workspaceId: automation.workspaceId,
      automationId: automation.id,
      instagramAccountId: automation.instagramAccountId,
      commenterId: userId,
      commenterName,
      commentText: tapRowText(job),
      commentId: dedupeId,
      status: "FAILED",
      errorMessage: pauseWindowClosedMessage(resumeAt),
    },
    update: {
      commentText: tapRowText(job),
      status: "FAILED",
      errorMessage: pauseWindowClosedMessage(resumeAt),
    },
  });
  return outcome;
}

/**
 * The campaign a button tap, a read fallback or a follow-up belongs to: an
 * active one, or a paused one the owner sent this person by hand from the
 * Kommentare page (M1: a DmLog row of the campaign for this person marked
 * "(manuell)" whose DM went out or may have). Sent by hand, a paused campaign
 * runs everything after its DM as for any comment: its follow gate, the link
 * behind its opening DM, its follow-up. Without such a row a paused campaign
 * answers nothing, as before.
 */
async function findConversationCampaign<
  const Include extends Prisma.AutomationInclude,
>(
  include: Include,
  automationId: string,
  userId: string,
  data: DmQueueJob
) {
  const active = await prisma.automation.findFirst({
    where: { id: automationId, isActive: true, ...connectionScope(data) },
    include,
  });
  if (active) return active;
  return prisma.automation.findFirst({
    where: {
      id: automationId,
      isActive: false,
      ...connectionScope(data),
      dmLogs: {
        some: {
          commenterId: userId,
          matchedKeyword: MANUAL_MATCHED_KEYWORD,
          OR: [{ status: "SENT" }, { dmDeliveryUnconfirmed: true }],
        },
      },
    },
    include,
  });
}

/**
 * The contact a button tap, a read fallback or a follow-up reads the
 * person's state from (B5: paused or stopped, lib/conversation/automation-block.ts)
 * and Instagram's 24-hour messaging window: `lastInteractionAt`, the
 * person's last button tap or DM. One lookup by its unique key, bound to the
 * campaign's workspace as the name lookup is (lib/instagram/recipient-name.ts).
 * Never created: null when there is none (a deleted contact stays deleted),
 * and a person who only commented has one without an interaction, which is
 * no window either.
 */
async function findConversationContact(
  automation: { workspaceId: string; instagramAccountId: string },
  userId: string
) {
  return prisma.contact.findUnique({
    where: {
      instagramAccountId_igsid: {
        instagramAccountId: automation.instagramAccountId,
        igsid: userId,
      },
      workspaceId: automation.workspaceId,
    },
    select: { id: true, lastInteractionAt: true, ...CONTACT_STATE_SELECT },
  });
}

/**
 * A button tap no campaign answers: its campaign was paused (and not sent to
 * this person by hand), deleted or moved to another account, its account
 * lost its token, or the payload is none of ours. It opens Instagram's
 * 24-hour messaging window all the same, so it is recorded on the person's
 * contact with its time, as every other tap is: a read fallback, a
 * follow-up or an offer of another campaign reads the window there. A read
 * fallback is no tap, and a follow re-check repeats a tap recorded already.
 * Nothing is answered and Meta is not called. Best effort, like
 * recordMessageSender: a failure is logged, and the job still ends without
 * an answer. A tap holds no text: it writes only the contact and its time,
 * so an unsent message (B6) leaves nothing here to remove.
 */
async function recordUnansweredTap(job: Job<ProcessPostbackJob>): Promise<void> {
  if (job.data.fallback || job.data.followRecheck) return;
  const { instagramAccountId, accountConnectionId, userId } = job.data;
  try {
    const account = await prisma.instagramAccount.findUnique({
      where: { instagramId: instagramAccountId },
      select: { id: true, workspaceId: true },
    });
    // A job bound to a connection that has since been replaced is not
    // credited to the new one, as for a DM (recordMessageSender).
    if (!account || (accountConnectionId && account.id !== accountConnectionId)) {
      return;
    }
    await ensureContactSafe({
      workspaceId: account.workspaceId,
      instagramAccountId: account.id,
      igsid: userId,
      // A copy for the account's pause and a lost tap carry their tap's time.
      interactionAt: new Date(tapTime(job)),
    });
  } catch (error) {
    console.error("[DM Worker] Failed to record the tap:", formatError(error));
  }
}

/**
 * B5: what a button tap, a follow re-check, a lost tap or a read fallback
 * does about the person's state (lib/conversation/automation-block.ts):
 * false when it goes on. A tap is the person's own action: it is answered
 * during a pause after the owner's reply by hand, and otherwise waits for a
 * pause's end while the window from the tap allows it, as
 * postback_<claim>_held_<n> (the same claim, so it can never deliver this tap
 * twice). A read fallback is the app's own message and waits the same way
 * during any pause. A stop, or a pause that outlasts the window, ends it: a
 * link that waited for an account pause is logged FAILED with the reason. A
 * real tap kept back is still recorded with its time: it opened the window;
 * a stop found only in the opt-out record marks that contact too. Nothing
 * here calls Meta.
 */
async function tapKeptBack({
  job,
  automation,
  contact,
  operationId,
  tapId,
  pauseCopy,
}: {
  job: Job<ProcessPostbackJob>;
  automation: { id: string; workspaceId: string; instagramAccountId: string };
  contact: ({ id: string; lastInteractionAt: Date | null } & Partial<ContactSummary>) | null;
  operationId: string;
  tapId: string;
  pauseCopy: boolean;
}): Promise<boolean> {
  const { userId, instagramAccountId } = job.data;
  const fallback = Boolean(job.data.fallback);
  const block = await personBlock({
    contact,
    workspaceId: automation.workspaceId,
    businessInstagramId: instagramAccountId,
    igsid: userId,
  });
  if (!block) return false;
  const baseJobId = `postback_${operationId}`;
  // A read fallback's copy runs a full jitter after every tap's and DM's
  // copy for the same pause, as for the account's pause (holdTapForPause):
  // a link those deliver first makes it stand back instead of sending the
  // link a second time.
  const after = fallback ? PAUSE_JITTER_MS : 0;
  const decision = sendDecision({
    block,
    kind: fallback ? "app" : "direct",
    // A read fallback opens no window: only one the person opened counts.
    windowFrom: latestTime(contact?.lastInteractionAt, fallback ? null : tapTime(job)),
    held: job.data.heldRequeue,
    jitterMs: after + pauseJitterMs(heldJobId(baseJobId, job.data.heldRequeue).jobId),
  });
  if (decision.action === "send") return false;

  if (!fallback && !job.data.followRecheck) {
    const recorded = await ensureContactSafe({
      workspaceId: automation.workspaceId,
      instagramAccountId: automation.instagramAccountId,
      igsid: userId,
      interactionAt: new Date(tapTime(job)),
    });
    // A stop known only from the person's opt-out record (their contact was
    // deleted, or they had none on this account row): the contact this tap
    // just recorded shows it too (plan S7 amendment B). Only then one more
    // lookup, which marks it. Best effort: the tap stays unanswered either way.
    if (block.kind === "stopped" && recorded && !recorded.automationStoppedAt) {
      await personBlock({
        contact: recorded,
        workspaceId: automation.workspaceId,
        businessInstagramId: instagramAccountId,
        igsid: userId,
      }).catch((error) =>
        console.error(
          "[DM Worker] Could not mark the tapper's new contact opted out:",
          formatError(error)
        )
      );
    }
  }
  if (decision.action === "hold") {
    await queueHeldCopy({
      name: POSTBACK_JOB_NAME,
      data: {
        ...job.data,
        ...(fallback ? {} : { tappedAt: tapTime(job) }),
        tapId,
      },
      baseJobId,
      held: job.data.heldRequeue,
      until: decision.until + after,
    });
    return true;
  }
  if (pauseCopy || job.data.heldRequeue) {
    await settleWaitingReveal(automation.id, userId, blockedMessage(block));
  }
  console.log(
    `[DM Worker] ${fallback ? "Read fallback" : "Tap"} not answered: ${blockedMessage(block)}`,
    job.id
  );
  return true;
}

/**
 * Deliver the reveal message after a user taps an opening DM's button.
 * The postback payload is `reveal:<automationId>`; the sender is the user's
 * IGSID (same id as their comment author id), which we DM directly.
 */
async function processPostback(job: Job<ProcessPostbackJob>): Promise<void> {
  const { instagramAccountId, userId, payload, fallback } = job.data;

  // The "yes, send it" button of a lead-magnet offer. It belongs to the
  // offer, not to a campaign: the campaign that started the offer may be
  // paused or deleted by now, which must not leave the tap unanswered.
  if (payload.startsWith(OFFER_PAYLOAD_PREFIX)) return processOfferTap(job);

  const isFollowCheck = payload.startsWith("followcheck:");
  if (!isFollowCheck && !payload.startsWith("reveal:")) {
    // No button of a campaign, but a tap all the same: it opens the window.
    await recordUnansweredTap(job);
    return;
  }
  // The opening DM's button appends ":open" to the payload; the first follow
  // prompt's button does not. Automation ids are cuids and contain no colon.
  const [automationId, marker] = payload
    .slice(isFollowCheck ? "followcheck:".length : "reveal:".length)
    .split(":");
  const fromOpeningDm = marker === "open";
  // The second follow request's button appends ":retry". A tap on it gets the
  // link without another check, so nobody who was asked twice ends up stuck
  // when Instagram is slow to report the follow.
  const retryTap = isFollowCheck && marker === "retry";
  // A copy of a tap, queued for the account's pause (a follow re-check of
  // one included). Where it ends without the link, the person's link that
  // waits for the pause ends as well (settleWaitingReveal): no later copy of
  // this tap would.
  const pauseCopy = !fallback && Boolean(job.data.pauseRequeue);

  // B7 with B6: a reply word the person unsent is answered by neither this
  // job nor any copy of it (their ids do not name the DM, so the clean-up
  // cannot remove them), and Instagram is asked nothing. A link that waits
  // for the account's pause on its behalf ends with B6's reason. Looked at
  // here, before any Meta call, and again after the calls that ask Instagram
  // about the person (the follow check, a live name lookup): the clean-up
  // cannot remove a job that runs, so a word unsent meanwhile still gets
  // neither the follow prompt nor the link (R7 review, R7K4).
  const replyWordUnsent = async (): Promise<boolean> => {
    if (!job.data.replyWord || !(await isMarkedUnsent(job.data.mid))) return false;
    if (pauseCopy || job.data.heldRequeue) {
      await settleWaitingReveal(automationId, userId, UNSENT_NOT_SENT);
    }
    console.log(`[DM Worker] Reply word ${job.id} was unsent: not answered`);
    return true;
  };
  if (await replyWordUnsent()) return;

  const automation = await findConversationCampaign(
    {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        select: { slug: true, label: true, destinationUrl: true },
        orderBy: TRACKED_LINK_ORDER,
      },
    },
    automationId,
    userId,
    job.data
  );

  if (
    !automation ||
    automation.instagramAccount.instagramId !== instagramAccountId ||
    !hasInstagramCredentials(automation.instagramAccount)
  ) {
    // The campaign was paused (and not sent to this person by hand) or moved
    // to another account while the tap waited, or its account lost its
    // token. (A deleted campaign took its rows with it.) The tap still
    // opened the person's messaging window.
    await recordUnansweredTap(job);
    if (pauseCopy) {
      await settleWaitingReveal(
        automationId,
        userId,
        automation?.instagramAccount.instagramId === instagramAccountId
          ? "No Instagram access token available"
          : PAUSE_CAMPAIGN_CHANGED_MESSAGE
      );
    }
    return;
  }

  // Duplicate sends are enabled: every button tap re-sends the reveal
  // instead of only firing once per person.
  const dedupeId = `reveal:${userId}`;

  // This tap, by Instagram's message id. A follow re-check carries the mid
  // of the tap it repeats, a redelivered webhook the same mid again, and a
  // copy queued for the account's pause (or held for the person's, B5) the
  // id of the tap it copies.
  const tapId = job.data.tapId ?? job.data.mid ?? job.id ?? payload;
  const operationId = createHash("sha256")
    .update(JSON.stringify([
      automation.instagramAccountId,
      automation.id,
      userId,
      tapId,
    ]))
    .digest("hex");

  // One contact lookup: the person's state (B5) and, for a read fallback,
  // Instagram's window (B8).
  const knownContact = await findConversationContact(automation, userId);

  if (fallback) {
    const existingReveal = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
    });
    // PENDING: a tap's link waits for the account's pause (only
    // holdTapForPause writes it on this row) and goes out after it. A copy
    // that ends without it logs it FAILED (settleWaitingReveal), and the
    // fallback works again.
    if (
      existingReveal?.status === "SENT" ||
      existingReveal?.status === "PENDING" ||
      existingReveal?.dmDeliveryUnconfirmed
    )
      return;

    // The person may have answered the opening DM by typing the keyword
    // instead of tapping. With the DM trigger on, this campaign answered
    // that DM itself, logged as "dm:<mid>": with the link, or with a follow
    // prompt whose button brings it, or the answer waits for the account's
    // pause (PENDING, until the DM's copy sends it or logs it FAILED:
    // settleUnansweredDm). Either way the conversation holds the campaign's
    // next step already, and a fallback would send the link a second time.
    const answeredByDm = await prisma.dmLog.findFirst({
      where: {
        automationId: automation.id,
        commenterId: userId,
        commentId: { startsWith: "dm:" },
        OR: [
          { status: "SENT" },
          { status: "PENDING" },
          { dmDeliveryUnconfirmed: true },
        ],
      },
      select: { id: true },
    });
    if (answeredByDm) return;
  }

  // B5: a stopped person gets nothing; a paused one gets the answer to their
  // own tap only while the pause came from the owner's reply by hand, and a
  // read fallback (the app's own message) waits for the pause's end while
  // the window allows (tapKeptBack). Before every Meta call.
  if (
    await tapKeptBack({
      job,
      automation,
      contact: knownContact,
      operationId,
      tapId,
      pauseCopy,
    })
  ) {
    return;
  }

  if (fallback) {
    // Reading a DM opens no messaging window (Meta does not count a read),
    // and Meta refuses a message outside it. So the fallback asks Instagram
    // nothing (no name, no follow check, no send), reserves and records
    // nothing, unless the person tapped or wrote in the last 24 hours by
    // their contact, within withinWindow's margin. Decided when the job runs,
    // so someone who typed a reply after reading still gets the link, and
    // before the account's pause: without a window there is nothing to wait
    // for.
    if (!withinWindow(knownContact?.lastInteractionAt)) {
      console.log(
        "[DM Worker] Read fallback skipped: no open messaging window",
        job.id
      );
      return;
    }
  }

  // B7: a reply word is a DM, which opens Instagram's 24-hour window; its
  // link goes out only while that window (or a later one the person opened)
  // is still open, decided before anything leads to Meta. A job that runs
  // late, after an outage, asks Instagram nothing.
  if (
    job.data.replyWord &&
    !withinWindow(latestTime(knownContact?.lastInteractionAt, tapTime(job)))
  ) {
    console.log(
      "[DM Worker] Reply word not answered: the messaging window closed",
      job.id
    );
    if (pauseCopy || job.data.heldRequeue) {
      await settleWaitingReveal(automation.id, userId, REPLY_WORD_WINDOW_CLOSED_MESSAGE);
    }
    return;
  }

  // A2: a tap that a messaging silence swallowed, which the search after it
  // found in the conversation (lib/instagram/lost-tap-search.ts). Since then
  // the person may have tapped again, or got the link another way (a read
  // fallback, a DM keyword, this very tap delivered late after all): that
  // answer stands and this job sends nothing, so nobody gets the link twice
  // (lib/instagram/lost-tap-records.ts). Its copies for a pause and its
  // follow re-checks continue it and are not asked again.
  if (job.data.lostTap && !job.data.pauseRequeue && !job.data.followRecheck) {
    const answered = await lostTapAnswered({
      instagramId: instagramAccountId,
      automationId: automation.id,
      userId,
      tappedAt: tapTime(job),
      mid: job.data.mid ?? null,
    });
    if (answered) {
      console.log(
        `[DM Worker] Lost tap ${job.id} was answered meanwhile (${answered}): nothing sent`
      );
      return;
    }
  }

  // B7: a reply word stands in for a tap on the opening DM's button only
  // while the campaign's link has not reached the person since that opening
  // DM (a tap, a read fallback or a DM keyword may have brought it by now,
  // or a tap's link waits for the account's pause), so nobody gets it twice.
  // A copy held for the person's pause looks again as well. A copy for the
  // account's pause does not: its own link may be the one that waits, and
  // it checks the link it may have missed below (pauseCopy).
  if (job.data.replyWord && !job.data.pauseRequeue && !job.data.followRecheck) {
    const sent = await linkSentSince({
      automationId: automation.id,
      userId,
      since: job.data.openingSentAt ?? tapTime(job),
      waiting: true,
    });
    if (sent) {
      console.log(
        `[DM Worker] Reply word ${job.id} was answered meanwhile (${sent}): nothing sent`
      );
      return;
    }
  }

  let accessToken: InstagramContext;
  try {
    accessToken = await createInstagramContext(
      automation.instagramAccount,
      `${job.id}:${automation.id}`,
    );
  } catch {
    if (pauseCopy) {
      await settleWaitingReveal(
        automation.id,
        userId,
        "Failed to decrypt Instagram access token"
      );
    }
    return;
  }

  // The tapper becomes, or stays, a contact. A tap opens Instagram's 24-hour
  // messaging window, so it stamps the tap's time. A read fallback is no
  // interaction, and a re-check repeats a tap that was stamped already. A
  // copy queued for the account's pause stamps the time of its tap again,
  // which moves nothing.
  const realTap = !fallback && !job.data.followRecheck;
  const interactionAt = realTap ? new Date(tapTime(job)) : null;
  // Whether the follow gate below asks Instagram before the link.
  const checksFollow =
    automation.requireFollow && !retryTap && (isFollowCheck || Boolean(fallback));
  const pauseScope = {
    job,
    automation,
    tapId,
    operationId,
  };

  // Meta refuses this account's calls for a request limit (the account is
  // paused): nothing is looked up, checked, reserved, claimed or sent. The
  // tap is recorded on the contact, which is where the window is read from,
  // and waits for the end of the pause.
  const pausedUntil = await checkAccountPause(instagramAccountId);
  if (pausedUntil !== null) {
    const waiting = await ensureContactSafe({
      workspaceId: automation.workspaceId,
      instagramAccountId: automation.instagramAccountId,
      igsid: userId,
      interactionAt,
    });
    const outcome = await holdTapForPause({
      ...pauseScope,
      contact: waiting,
      commenterName: waiting?.username ?? null,
      resumeAt: pausedUntil,
      step: checksFollow ? "check" : "link",
    });
    if (outcome !== "capped") return;
    // It waited MAX_PAUSE_REQUEUES times: it fails like a refused send, and
    // BullMQ's retries send nothing while the pause lasts. A follow check
    // that met the cap logged a link that waited behind it already
    // (holdTapForPause).
    const message = pauseGaveUpMessage(pausedUntil);
    if (fallback) {
      console.log("[DM Worker] Read fallback not delivered:", message);
      return;
    }
    if (!checksFollow) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId: userId,
          commenterName: waiting?.username ?? null,
          commentText: tapRowText(job),
          commentId: dedupeId,
          status: "FAILED",
          errorMessage: message,
        },
        update: { commentText: tapRowText(job), status: "FAILED", errorMessage: message },
      });
    }
    throw new AccountPausedError(message, pausedUntil);
  }

  // Personalize {username}. The postback carries only the tapper's IGSID.
  const commenterName = await resolveRecipientName({
    context: accessToken,
    workspaceId: automation.workspaceId,
    recipientId: userId,
    instagramAccountRowId: automation.instagramAccountId,
  });

  const contact = await ensureContactSafe({
    workspaceId: automation.workspaceId,
    instagramAccountId: automation.instagramAccountId,
    igsid: userId,
    username: commenterName,
    interactionAt,
  });
  // A request limit on this tap's follow check or follow prompt.
  const pauseForLimit = async (
    error: RateLimitError,
    step: "check" | "prompt"
  ): Promise<ConversationHold> => {
    const pause = await pauseAccountForLimit({
      instagramAccountId,
      workspaceId: automation.workspaceId,
      account: automation.instagramAccount.username,
      error,
    });
    return holdTapForPause({
      ...pauseScope,
      contact,
      commenterName,
      resumeAt: pause.resumeAt,
      step,
      error,
    });
  };

  // Follow-gate: before revealing the link, verify the user follows. On a
  // `followcheck:` tap a non-follower gets the prompt again (no quota spent);
  // on a read fallback a non-follower is silently skipped — the gate must not
  // be bypassable by just reading the DM and waiting. On a tap, following or
  // unverifiable (null) falls through and delivers the link — fail-open so a
  // real follower is never trapped. A tap on the second follow request skips
  // the check; that is recorded, so Diagnostics shows how often the link went
  // out without a confirmed follow.
  if (retryTap && automation.requireFollow) {
    await logWorkerEvent({
      workspaceId: automation.workspaceId,
      level: "INFO",
      message: "Follow gate skipped after the second follow request",
      payload: {
        automationId: automation.id,
        automationName: automation.name,
        userId,
        commenterName,
      },
    });
  } else if ((isFollowCheck || fallback) && automation.requireFollow) {
    let follows: boolean | null;
    try {
      // A request limit is thrown rather than read as unknown: a tap would
      // then get the link without a check, a read fallback nothing at all.
      follows = await getUserFollowStatus({
        context: accessToken,
        recipientId: userId,
        throwOnLimit: true,
      });
    } catch (error) {
      if (!isMetaThrottle(error)) throw error;
      if ((await pauseForLimit(error, "check")) !== "capped") return;
      if (fallback) {
        console.log(
          "[DM Worker] Read fallback not delivered:",
          formatError(error),
        );
        return;
      }
      throw error;
    }
    // B7 with B6: a reply word unsent during the follow check gets neither
    // the follow prompt nor the link.
    if (await replyWordUnsent()) return;
    // A read fallback needs a confirmed follow. Instagram only reports follow
    // status once the person has tapped a button (before that it answers
    // "User consent is required", i.e. null), so failing open here handed the
    // link to anyone who read the opening DM and waited, follower or not.
    if (fallback && follows !== true) return;
    if (follows === false) {
      if (fallback) return;

      // A tap on an opening-DM button is not a claim to follow — most people
      // who tap it simply don't follow yet — so they get the follow prompt
      // right away. Only the prompt's own button earns the delayed re-check;
      // holding an opening tap for it left people staring at a silent chat.
      if (!fromOpeningDm) {
        // A `false` on a button tap: give the follow time to register and look
        // again, rather than rejecting someone who just followed.
        //
        // The job id is bucketed by the recheck window, not fixed per user.
        // BullMQ keeps completed jobs (removeOnComplete: count 1000) and silently
        // drops an add whose id is still retained, so a fixed id let a person be
        // re-checked once and then never again — their next false tap did
        // nothing at all, no link and no prompt. Bucketing still collapses a burst
        // of taps into a single re-check, which is what the fixed id was for.
        //
        // Jobs queued before re-checks were counted carry only `followRecheck`,
        // which meant one re-check done.
        const rechecksDone =
          job.data.followRecheckAttempt ?? (job.data.followRecheck ? 1 : 0);
        if (rechecksDone < FOLLOW_RECHECK_DELAYS_MS.length) {
          const delay = FOLLOW_RECHECK_DELAYS_MS[rechecksDone];
          const window = Math.floor(Date.now() / delay);
          await getDMQueue().add(
            POSTBACK_JOB_NAME,
            {
              ...job.data,
              followRecheck: true,
              followRecheckAttempt: rechecksDone + 1,
              // The tap's own time, kept through every pass: this job's
              // timestamp will be the time of this pass, not of the tap.
              tappedAt: tapTime(job),
            },
            {
              delay,
              jobId: `postback_recheck_${automation.id}_${userId}_${rechecksDone + 1}_${window}`,
            }
          );
          if (rechecksDone === 0) {
            await sendFollowRecheckAck({
              context: accessToken,
              instagramAccountId: automation.instagramAccount.instagramId,
              automationId: automation.id,
              userId,
              operationId,
              workspaceId: automation.workspaceId,
              account: automation.instagramAccount.username,
            });
          }
          return;
        }

        // Last `false`: they are genuinely not following. Record it — this
        // branch used to return without writing anything at all, so a gate that
        // turned people away left no trace and its rejection rate could not be
        // measured, only guessed at from complaints.
        await prisma.operationalEvent
          .create({
            data: {
              workspaceId: automation.workspaceId,
              source: "WORKER",
              level: "INFO",
              message: "Follow gate rejected a button tap",
              payload: {
                automationId: automation.id,
                automationName: automation.name,
                userId,
                commenterName,
              },
            },
          })
          .catch(() => {});
      }

      // After an opening-DM tap this is the first follow request. Otherwise
      // the person was asked before and the last re-check still saw no follow,
      // so this is the second request: its own text and label, falling back
      // to the first ones, and a ":retry" button whose tap gets the link.
      const secondRequest = !fromOpeningDm;
      // B9: the built-in text and button only for what the campaign lacks.
      const request = followRequestTexts(automation, secondRequest);
      const promptText = renderMessageWithoutLink({
        message: request.message,
        commenterName,
      });
      let promptSent = false;
      try {
        promptSent = await sendPostbackOnce({
          operationId,
          send: () =>
            sendDirectMessageWithButton({
              context: accessToken,
              instagramAccountId: automation.instagramAccount.instagramId,
              userId: userId,
              text: promptText,
              buttonTitle: request.buttonLabel,
              payload: secondRequest
                ? `followcheck:${automation.id}:retry`
                : `followcheck:${automation.id}`,
            }),
        });
      } catch (error) {
        // A request limit: the account pauses, and the prompt goes out
        // after the pause (its claim is back, as for any refusal). A refused
        // prompt whose claim could not be given back is not tried again.
        // A prompt that cannot wait any more ended a link that waited
        // behind it (holdTapForPause).
        const limit = metaLimitOf(error);
        if (isMetaThrottle(error)) {
          if ((await pauseForLimit(error, "prompt")) !== "capped") return;
          console.log(
            "[DM Worker] Failed to re-send follow prompt:",
            formatError(error),
          );
          return;
        }
        if (limit) {
          await pauseAccountForLimit({
            instagramAccountId,
            workspaceId: automation.workspaceId,
            account: automation.instagramAccount.username,
            error: limit,
          });
        }
        console.log(
          "[DM Worker] Failed to re-send follow prompt:",
          formatError(error),
        );
      }
      if (promptSent && request.builtIn) {
        await logBuiltInText(automation, "follow request");
      }
      // The person's link waited for the pause, and this copy asked them to
      // follow instead: the link does not come with it.
      if (pauseCopy) {
        await settleWaitingReveal(automation.id, userId, PAUSE_NO_FOLLOW_MESSAGE);
      }
      return;
    }
  }

  // A copy queued for the account's pause runs after the pause, and the link
  // may have reached the person meanwhile: from a read fallback that ran
  // once the pause was over, or from another of their taps that waited with
  // this one. A tap answered that way is not answered once more. (Every
  // other tap re-sends the link, as always.)
  if (pauseCopy) {
    const reveal = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
      select: { status: true, dmSentAt: true },
    });
    if (
      reveal?.status === "SENT" &&
      reveal.dmSentAt &&
      reveal.dmSentAt.getTime() >= tapTime(job)
    ) {
      console.log(
        "[DM Worker] Tap already answered while it waited for the pause:",
        job.id,
      );
      return;
    }
  }

  // B7 with B6: and once more right before the link is reserved, claimed and
  // sent, after every lookup that may have asked Instagram (the name above).
  if (await replyWordUnsent()) return;

  const usage = await reserveWorkspaceDMSend(automation.workspaceId);
  if (!usage.allowed) {
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: tapRowText(job),
        commentId: dedupeId,
        status: "SKIPPED_PLAN_LIMIT",
        errorMessage: `Monthly DM limit reached (${usage.limit})`,
      },
      // With its reason: a link that waited for the account's pause showed
      // the time of its next try here.
      update: {
        commentText: tapRowText(job),
        status: "SKIPPED_PLAN_LIMIT",
        errorMessage: `Monthly DM limit reached (${usage.limit})`,
      },
    });
    return;
  }

  // The claim stays outside the send's error handling, as for a DM keyword
  // reply. A database error on it means nothing was sent: the reservation is
  // released (the retry takes its own) and the error is rethrown as it is,
  // so BullMQ retries the job. Read as a send error it would count as an
  // unknown delivery: the tap would be logged FAILED and unconfirmed and the
  // job ended for good, with the link never sent.
  let claimed: boolean;
  try {
    claimed = await claimPostbackDelivery(operationId);
  } catch (error) {
    await releaseWorkspaceDMReservation(
      automation.workspaceId,
      usage.periodStart,
    );
    throw error;
  }
  if (!claimed) {
    // An earlier run sent this link, or may have: never send it again.
    await releaseWorkspaceDMReservation(
      automation.workspaceId,
      usage.periodStart,
    );
    return;
  }

  try {
    await sendClaimedPostback({
      operationId,
      send: () =>
        sendRevealDirectMessage({
          accessToken: accessToken,
          automation: automation,
          userId: userId,
          commenterName: commenterName,
          context: "postback",
        }),
    });
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: tapRowText(job),
        commentId: dedupeId,
        status: "SENT",
        dmSentAt: new Date(),
      },
      // R7 review (R7K1): also on a row an earlier tap or reply word created.
      update: {
        commentText: tapRowText(job),
        status: "SENT",
        dmSentAt: new Date(),
        errorMessage: null,
      },
    });
  } catch (originalError) {
    const error = classifySendError(originalError);
    if (isConfirmedSendRejection(error)) await releaseWorkspaceDMReservation(
      automation.workspaceId,
      usage.periodStart,
    );

    // A request limit proves nothing was sent, and the account's next calls
    // would be refused as well. The account pauses, and the tap waits for
    // the end of the pause: sendClaimedPostback gave its claim back, and the
    // reservation went back above, as for any refusal. It is not retried by
    // BullMQ, whose retries would only run into the limit again. A refusal
    // whose claim could not be given back only pauses the account: a copy
    // would find the claim and send nothing.
    let errorMessage = formatError(error);
    const limit = metaLimitOf(originalError);
    if (limit) {
      const pause = await pauseAccountForLimit({
        instagramAccountId,
        workspaceId: automation.workspaceId,
        account: automation.instagramAccount.username,
        error: limit,
      });
      if (isMetaThrottle(error)) {
        const outcome = await holdTapForPause({
          ...pauseScope,
          contact,
          commenterName,
          resumeAt: pause.resumeAt,
          step: "link",
        });
        if (outcome !== "capped") return;
        errorMessage = `${pauseGaveUpMessage(pause.resumeAt)}. ${errorMessage}`;
      }
    }

    // The read fallback is speculative: the user read the opening DM and never
    // tapped its button. It only gets here while their contact shows a tap or
    // DM in the last 24 hours (the window check above), but Meta keeps its own
    // clock and may still answer "outside of allowed window". That is an
    // expected outcome here, not a failure the user can act on — so don't log
    // it as FAILED and don't retry it against a window that cannot reopen on
    // its own.
    if (fallback && !isDeliveryUnconfirmed(error)) {
      console.log(
        "[DM Worker] Read fallback not delivered (messaging window closed):",
        errorMessage,
      );
      return;
    }

    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: tapRowText(job),
        commentId: dedupeId,
        status: "FAILED",
        errorMessage,
        dmDeliveryUnconfirmed: isDeliveryUnconfirmed(error),
      },
      update: {
        commentText: tapRowText(job),
        status: "FAILED",
        errorMessage,
        dmDeliveryUnconfirmed: isDeliveryUnconfirmed(error),
      },
    });
    throw error;
  }

  // The link is out and recorded. Nothing that follows may turn this delivery
  // into a failure or a retry, so it runs outside the send's try block.
  await afterLinkDelivered({
    automation,
    userId,
    commenterName,
    contactId: contact?.id ?? null,
    via: fallback ? "read-fallback" : "tap",
    // A link a re-check delivers counts from the tap, which opened the window.
    interactionAt: fallback ? null : tapTime(job),
    triggerId: tapId,
  });
}

/**
 * Send the scheduled appreciation follow-up. Runs after its delay elapses.
 * It goes out only while Instagram's 24-hour messaging window is open: its
 * delay may be up to 24 hours after the link, and Meta refuses a message
 * outside the window. Best effort otherwise: a message that still can't be
 * delivered is logged, not retried forever.
 */
async function processFollowUp(job: Job<ProcessFollowUpJob>): Promise<void> {
  const { instagramAccountId, userId, automationId, commenterName } = job.data;

  const automation = await findConversationCampaign(
    { instagramAccount: true },
    automationId,
    userId,
    job.data
  );

  if (
    !automation ||
    !automation.followUpEnabled ||
    !automation.followUpMessage?.trim() ||
    automation.instagramAccount.instagramId !== instagramAccountId ||
    !hasInstagramCredentials(automation.instagramAccount)
  ) {
    return;
  }

  // The window counts from the person's last tap or DM (their contact),
  // within withinWindow's margin. Closed, or no contact: Instagram is not
  // asked at all, and Diagnostics says why. Read once, before the account's
  // pause, whose wait counts the same window.
  const contact = await findConversationContact(automation, userId);

  // B5: the follow-up is the app's own message. A stop ends it; any pause
  // holds it until the pause ends while the window allows it, as
  // followup_<campaign>_<person>_held_<n>; otherwise it is not sent.
  const block = await personBlock({
    contact,
    workspaceId: automation.workspaceId,
    businessInstagramId: instagramAccountId,
    igsid: userId,
  });
  if (block) {
    const baseJobId = `followup_${automation.id}_${userId}`;
    const decision = sendDecision({
      block,
      kind: "app",
      windowFrom: contact?.lastInteractionAt,
      held: job.data.heldRequeue,
      jitterMs: pauseJitterMs(heldJobId(baseJobId, job.data.heldRequeue).jobId),
    });
    if (decision.action === "hold") {
      try {
        await queueHeldCopy({
          name: FOLLOWUP_JOB_NAME,
          data: job.data,
          baseJobId,
          held: job.data.heldRequeue,
          until: decision.until,
        });
      } catch (error) {
        console.error(
          "[DM Worker] Follow-up not held for the person's pause:",
          formatError(error)
        );
      }
      return;
    }
    if (decision.action !== "send") {
      await logWorkerEvent({
        workspaceId: automation.workspaceId,
        level: "INFO",
        message:
          block.kind === "stopped"
            ? "Follow-up not sent: the person opted out of automated messages"
            : "Follow-up not sent: automation paused for this person",
        payload: { automationId: automation.id, userId },
      });
      return;
    }
  }

  if (!contact || !withinWindow(contact.lastInteractionAt)) {
    await logWorkerEvent({
      workspaceId: automation.workspaceId,
      level: "INFO",
      message: "Follow-up not sent: messaging window closed",
      payload: { automationId: automation.id, userId },
    });
    return;
  }

  let accessToken: InstagramContext;
  try {
    accessToken = await createInstagramContext(
      automation.instagramAccount,
      `${job.id}:${automation.id}`
    );
  } catch {
    return;
  }

  // Meta refuses this account's calls for a request limit (the account is
  // paused): the follow-up waits for the end of the pause instead.
  const pausedUntil = await checkAccountPause(instagramAccountId);
  if (pausedUntil !== null) {
    return holdFollowUpForPause(job, automation, contact, pausedUntil);
  }

  try {
    await sendDirectMessage({
      context: accessToken,
      instagramAccountId: automation.instagramAccount.instagramId,
      userId: userId,
      message: renderMessageWithoutLink({
        message: automation.followUpMessage,
        commenterName: commenterName ?? null,
      }),
    });
  } catch (error) {
    // A request limit: nothing was sent. The account pauses, and the
    // follow-up goes out after the pause.
    if (isMetaThrottle(error)) {
      const pause = await pauseAccountForLimit({
        instagramAccountId,
        workspaceId: automation.workspaceId,
        account: automation.instagramAccount.username,
        error,
      });
      return holdFollowUpForPause(job, automation, contact, pause.resumeAt);
    }
    console.log(
      "[DM Worker] Failed to send follow-up message:",
      formatError(error)
    );
  }
}

/**
 * The follow-up meets its account's pause, before anything was sent: it goes
 * out after the pause, as followup_<campaign>_<person>_pause_<n>, while
 * Instagram's window from the person's last tap or DM (`contact`, as
 * processFollowUp read it) is still open then. Best effort, like the
 * follow-up itself: what keeps it from waiting is logged, and this job never
 * fails. The follow-up has no claim, so a BullMQ retry next to a copy that
 * was queued after all could send it twice.
 */
async function holdFollowUpForPause(
  job: Job<ProcessFollowUpJob>,
  automation: { id: string },
  contact: { lastInteractionAt: Date | null },
  resumeAt: number
): Promise<void> {
  try {
    const outcome = await holdConversation({
      name: FOLLOWUP_JOB_NAME,
      data: job.data,
      baseJobId: `followup_${automation.id}_${job.data.userId}`,
      instagramAccountId: job.data.instagramAccountId,
      resumeAt,
      windowFrom: latestTime(contact.lastInteractionAt),
    });
    if (outcome === "window-closed") {
      console.log(
        `[DM Worker] Follow-up not sent: the messaging window closes before the account's pause ends (${formatPauseTime(resumeAt)})`,
        job.id
      );
    } else if (outcome === "capped") {
      console.log(
        "[DM Worker] Follow-up not sent:",
        pauseGaveUpMessage(resumeAt),
        job.id
      );
    }
  } catch (error) {
    console.error(
      "[DM Worker] Follow-up not put back for the account's pause:",
      formatError(error)
    );
  }
}

// When the DM behind a message job (or a DM sender job) arrived (epoch ms):
// a copy queued for the account's pause carries it, the webhook's own job
// was queued on arrival.
function messageTime(job: Job<ProcessMessageJob> | Job<ProcessDmSenderJob>): number {
  return job.data.receivedAt ?? job.timestamp ?? Date.now();
}

/**
 * The reply to a DM meets its account's pause, before anything was sent: the
 * pause was found, or Instagram refused the follow check or the reply with a
 * request limit (sendClaimedPostback gave the reply's claim back, as for any
 * refusal). The whole DM waits for the end of the pause, as
 * message_<account>_<mid>_pause_<n> (the webhook job's id plus the wait): the
 * copy answers it for every campaign again, and each reply's claim and DmLog
 * row keep one that went out from going out twice. Meanwhile this campaign's
 * row shows PENDING with the next try.
 *
 * A closed window and "capped" log the reply FAILED: the caller moves on to
 * the next campaign after the first and fails the job after the second, as
 * after a refused send.
 *
 * "unsent": the person unsent the DM meanwhile (B6). Nothing waits and
 * nothing is logged: the caller ends the job, whose `finally` removes the
 * DM's text (processMessage).
 */
async function holdMessageForPause({
  job,
  contact,
  row,
  resumeAt,
  error,
}: {
  job: Job<ProcessMessageJob>;
  contact: ContactSummary | null;
  /** The reply's DmLog row as this job would create it. */
  row: Prisma.DmLogUncheckedCreateInput;
  resumeAt: number;
  /** What Instagram answered, if it was asked. */
  error?: unknown;
}): Promise<ConversationHold | "unsent"> {
  const { instagramAccountId, messageId } = job.data;
  // A copy would carry the text of a DM the person took back.
  if (await isMarkedUnsent(messageId)) return "unsent";
  const outcome = await holdConversation({
    name: MESSAGE_JOB_NAME,
    data: { ...job.data, receivedAt: messageTime(job) },
    baseJobId: messageJobId(instagramAccountId, messageId),
    instagramAccountId,
    resumeAt,
    windowFrom: latestTime(contact?.lastInteractionAt, messageTime(job)),
    beforeQueue: (reason) => markDmLogWaiting(row, reason),
    undoWaiting: (reason, queueError) => undoDmLogWaiting(row, reason, queueError),
  });
  if (outcome === "held") return outcome;

  const gaveUp = pauseGaveUpMessage(resumeAt);
  const errorMessage =
    outcome === "window-closed"
      ? pauseWindowClosedMessage(resumeAt)
      : error
        ? `${gaveUp}. ${formatError(error)}`
        : gaveUp;
  const attempts = outcome === "capped" ? { attempts: job.attemptsMade + 1 } : {};
  await prisma.dmLog.upsert({
    where: {
      automationId_commentId: {
        automationId: row.automationId,
        commentId: row.commentId,
      },
    },
    create: { ...row, status: "FAILED", errorMessage, ...attempts },
    update: { status: "FAILED", errorMessage, ...attempts },
  });
  return outcome;
}

/**
 * A DM's copy, queued for the account's pause, answers it for the campaigns
 * that answer it now. A campaign that no longer does (paused, its DM
 * trigger switched off, its keywords changed, or its account connected
 * anew) leaves its reply waiting for the pause (PENDING): that reply is
 * logged FAILED. Only the copies would settle it, and while it waits the
 * campaign's read fallback for the person stands back (processPostback).
 * Runs before the copy answers anything, so it holds whichever way the copy
 * ends.
 */
async function settleUnansweredDm(
  job: Job<ProcessMessageJob>,
  answering: string[]
): Promise<void> {
  const { instagramAccountId, accountConnectionId, messageId } = job.data;
  await prisma.dmLog.updateMany({
    where: {
      commentId: `dm:${messageId}`,
      status: "PENDING",
      // This DM's account only, the connection its job is bound to as for
      // its campaigns (connectionScope).
      ...(accountConnectionId
        ? { instagramAccountId: accountConnectionId }
        : { instagramAccount: { instagramId: instagramAccountId } }),
      ...(answering.length > 0 ? { automationId: { notIn: answering } } : {}),
    },
    data: { status: "FAILED", errorMessage: PAUSE_CAMPAIGN_CHANGED_MESSAGE },
  });
}

/**
 * B6: the person unsent this DM (lib/conversation/unsent.ts). Its text goes
 * from the job's own data, which the queue keeps after the job, and from the
 * DM log rows this job may have written while the webhook route removed the
 * others. Best effort: what fails is logged without detail.
 */
async function scrubUnsentMessage(job: Job<ProcessMessageJob>): Promise<void> {
  const { instagramAccountId, accountConnectionId, messageId, senderId } = job.data;
  if (job.data.messageText) {
    try {
      await job.updateData({ ...job.data, messageText: "" });
    } catch (error) {
      console.error(
        "[DM Worker] Could not remove an unsent DM's text from its job:",
        errorClassAndCode(error)
      );
    }
  }
  try {
    await scrubUnsentDmLogs({
      scope: accountConnectionId
        ? { instagramAccountId: accountConnectionId }
        : { instagramAccount: { instagramId: instagramAccountId } },
      senderId,
      mid: messageId,
      now: new Date(),
    });
  } catch (error) {
    console.error(
      "[DM Worker] Could not remove an unsent DM's text from the DM log:",
      errorClassAndCode(error)
    );
  }
}

/**
 * Reply to an inbound DM whose text matches a campaign's keywords
 * (answerMessage), unless the person unsent it (B6). A DM unsent before the
 * job runs is not answered and its sender is not recorded: the webhook route
 * set the unsent marker, and the job ends at once. One unsent while the job
 * runs stops it before a reply is reserved, claimed or queued for a pause.
 * Either way the job's text and its DM log rows are scrubbed at the end.
 */
async function processMessage(job: Job<ProcessMessageJob>): Promise<void> {
  if (await isMarkedUnsent(job.data.messageId)) {
    console.log(`[DM Worker] DM ${job.id} was unsent: not answered`);
    await scrubUnsentMessage(job);
    return;
  }
  try {
    await answerMessage(job);
  } finally {
    if (await isMarkedUnsent(job.data.messageId)) await scrubUnsentMessage(job);
  }
}

/**
 * Reply to an inbound DM whose text matches a campaign's keywords.
 *
 * The user has messaged us, so the conversation is already open: this path
 * skips the opening DM (which exists to work around private-reply limits from
 * comments) and delivers the reveal directly, honouring the follow gate.
 * Dedup is per inbound message id, so each message triggers at most one reply.
 */
async function answerMessage(job: Job<ProcessMessageJob>): Promise<void> {
  const { instagramAccountId, messageId, messageText, senderId } = job.data;
  // B5: a DM in standby (another app receives the conversation): only its
  // control word counts. No campaign answers it, and its sender is not
  // recorded as writing to the app.
  const standby = job.name === STANDBY_MESSAGE_JOB_NAME;

  const automations = standby
    ? []
    : await prisma.automation.findMany({
        where: {
          ...connectionScope(job.data),
          dmTriggerEnabled: true,
          isActive: true,
          instagramAccount: { instagramId: instagramAccountId },
        },
        include: {
          instagramAccount: true,
          workspace: true,
          trackedLinks: {
            select: { slug: true, label: true, destinationUrl: true },
            orderBy: TRACKED_LINK_ORDER,
          },
        },
        orderBy: { createdAt: "asc" },
      });

  const account = await messageAccount(job, automations[0]);
  // Every inbound DM records its sender as a contact, whether or not a
  // campaign answers it: the DM opens Instagram's 24-hour messaging window,
  // which later messages to this person depend on.
  const contact = standby || !account ? null : await recordMessageSender(job, account);
  // The name the contact has stored. A DM carries no handle, so a name found
  // below is stored once, not again for every matching campaign.
  let contactName = contact?.username ?? null;

  // B5: a hand-off, stop or start word (lib/conversation/control-messages.ts).
  // No campaign answers it, and its confirmation is the one automated
  // message that goes out regardless of the person's state.
  if (account) {
    const handled = await handleControlMessage({
      job,
      account,
      contact,
      standby,
      messageTime: messageTime(job),
      holdForPause: (resumeAt, kind) =>
        holdConversation({
          name: MESSAGE_JOB_NAME,
          data: { ...job.data, receivedAt: messageTime(job), control: kind },
          baseJobId: messageJobId(instagramAccountId, messageId),
          instagramAccountId,
          resumeAt,
          windowFrom: messageTime(job),
        }),
    });
    if (handled === "handled") return;
  }
  if (standby) return;

  // B7: a reply word in place of the opening DM's button
  // (lib/conversation/reply-word-messages.ts) is answered as a tap on that
  // button, by a postback job of its own, and no campaign answers the DM by
  // its keywords. Only on the job's first run: its copies come from the
  // keyword answers below, after the word was ruled out.
  if (account && !job.data.pauseRequeue && !job.data.heldRequeue) {
    const replyWord = await handleReplyWord({
      job,
      account,
      messageTime: messageTime(job),
    });
    if (replyWord !== "none") return;
  }

  const dedupeId = `dm:${messageId}`;

  // The campaigns that answer this DM, in order, each with its keyword.
  const answering = automations.flatMap((automation) => {
    const matchResult = automation.matchAnyWord
      ? { matched: true, matchedKeyword: null }
      : matchKeywords(
          messageText,
          automation.keywords,
          automation.wholeWordMatch
        );
    return matchResult.matched
      ? [{ automation, matchedKeyword: matchResult.matchedKeyword }]
      : [];
  });

  if (job.data.pauseRequeue || job.data.heldRequeue) {
    await settleUnansweredDm(
      job,
      answering.map(({ automation }) => automation.id)
    );
  }
  if (answering.length === 0) return;

  // B5: the answer to the person's own DM. A stop keeps it back, and so
  // does a pause the person asked for or the owner set, which holds the DM
  // until the pause ends while the window from this DM allows it. A pause
  // after the owner's own reply lets it through.
  if (account && (await dmAnswerKeptBack(job, account, contact))) return;

  for (const { automation, matchedKeyword } of answering) {
    const existingLog = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
    });

    // Already replied to this message (or deliberately skipped it) — a retry
    // of the job must not send a second DM.
    if (
      existingLog?.status === "SENT" ||
      existingLog?.status === "SKIPPED_PLAN_LIMIT" ||
      existingLog?.dmDeliveryUnconfirmed
    ) {
      continue;
    }

    const logBase = {
      workspaceId: automation.workspaceId,
      automationId: automation.id,
      instagramAccountId: automation.instagramAccountId,
      commenterId: senderId,
      commentText: messageText,
      commentId: dedupeId,
      matchedKeyword,
    };

    if (!hasInstagramCredentials(automation.instagramAccount)) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
        update: {
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
      });
      continue;
    }

    let accessToken: InstagramContext;
    try {
      accessToken = await createInstagramContext(
        automation.instagramAccount,
        `${job.id}:${automation.id}`
      );
    } catch {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
        update: {
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
      });
      continue;
    }

    // Meta refuses this account's calls for a request limit (the account is
    // paused): nothing is looked up, checked, reserved, claimed or sent. The
    // DM waits for the end of the pause, and its copy answers it for this
    // campaign and the ones after it.
    const pausedUntil = await checkAccountPause(instagramAccountId);
    if (pausedUntil !== null) {
      const outcome = await holdMessageForPause({
        job,
        contact,
        row: { ...logBase, commenterName: contactName },
        resumeAt: pausedUntil,
      });
      if (outcome === "held" || outcome === "unsent") return;
      if (outcome === "window-closed") continue;
      throw new AccountPausedError(pauseGaveUpMessage(pausedUntil), pausedUntil);
    }

    // Personalize {username}. The messages webhook carries only the sender's
    // IGSID, so the handle is recovered from an earlier send or read live.
    const commenterName = await resolveRecipientName({
      context: accessToken,
      workspaceId: automation.workspaceId,
      recipientId: senderId,
      instagramAccountRowId: automation.instagramAccountId,
    });
    // A contact stored without a name keeps the one found here, for the
    // contact list and the next message, which then needs no lookup. Best
    // effort: the reply does not depend on it.
    if (contact && commenterName && commenterName !== contactName) {
      contactName = commenterName;
      await prisma.contact
        .updateMany({
          where: { id: contact.id },
          data: { username: commenterName },
        })
        .catch((error) =>
          console.error(
            "[DM Worker] Failed to store the contact's name:",
            formatError(error)
          )
        );
    }

    // Follow gate: anyone not confirmed as a follower gets the prompt instead of
    // the link, with the same `followcheck:` button that re-verifies on tap.
    // `null` (unverifiable) prompts too — this is first contact, exactly like a
    // comment, so it follows processComment's fail-closed rule rather than the
    // postback path's fail-open one. Fail-open is only safe after a tap, where
    // the user has already claimed to follow; here it would hand the link to
    // anyone whose status the API happens not to resolve.
    let sendFollowPrompt = false;
    if (automation.requireFollow) {
      let follows: boolean | null;
      try {
        // A request limit is thrown rather than read as unknown, which would
        // send the follow prompt to someone who may well follow.
        follows = await getUserFollowStatus({
          context: accessToken,
          recipientId: senderId,
          throwOnLimit: true,
        });
      } catch (error) {
        if (!isMetaThrottle(error)) throw error;
        const pause = await pauseAccountForLimit({
          instagramAccountId,
          workspaceId: automation.workspaceId,
          account: automation.instagramAccount.username,
          error,
        });
        const outcome = await holdMessageForPause({
          job,
          contact,
          row: { ...logBase, commenterName },
          resumeAt: pause.resumeAt,
          error,
        });
        if (outcome === "held" || outcome === "unsent") return;
        if (outcome === "window-closed") continue;
        throw error;
      }
      sendFollowPrompt =
        accessToken.provider === "ZERNIO"
          ? follows === false
          : follows !== true;
    }

    // B6: the person may have unsent the DM while Instagram was asked about
    // them. Then nothing is reserved, claimed or sent, for this campaign or
    // any after it.
    if (await isMarkedUnsent(messageId)) {
      console.log(`[DM Worker] DM ${job.id} was unsent: not answered`);
      return;
    }

    const usage = await reserveWorkspaceDMSend(automation.workspaceId);
    if (!usage.allowed) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          status: "SKIPPED_PLAN_LIMIT",
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
        update: {
          status: "SKIPPED_PLAN_LIMIT",
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
      });
      continue;
    }

    // A durable claim per account, campaign and inbound message, taken before
    // Instagram is called. The DmLog check above only sees rows that were
    // written: a retry after a send whose log write failed, or the same
    // message redelivered once BullMQ no longer remembers its job id, used to
    // send the reply a second time.
    const operationId = createHash("sha256")
      .update(JSON.stringify([
        automation.instagramAccountId,
        "dm",
        automation.id,
        messageId,
      ]))
      .digest("hex");

    // The claim stays outside the send's error handling, like the comment
    // claim. A database error on it means nothing was sent: the reservation is
    // released (the retry takes its own) and the error is rethrown as it is,
    // so BullMQ retries the job. Read as a send error it would count as an
    // unknown delivery and end the job for good, with the reply never sent.
    let claimed: boolean;
    try {
      claimed = await claimPostbackDelivery(operationId);
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      throw error;
    }
    if (!claimed) {
      // An earlier run sent this reply, or may have: never send it again.
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      continue;
    }

    // B9: the same built-in follow request as after a comment, only for
    // what the campaign lacks.
    const followRequest = followRequestTexts(automation);
    let linkSent = false;
    try {
      await sendClaimedPostback({
        operationId,
        send: () =>
          sendFollowPrompt
            ? sendDirectMessageWithButton({
                context: accessToken,
                instagramAccountId: automation.instagramAccount.instagramId,
                userId: senderId,
                text: renderMessageWithoutLink({
                  message: followRequest.message,
                  commenterName,
                }),
                buttonTitle: followRequest.buttonLabel,
                payload: `followcheck:${automation.id}`,
              })
            : sendRevealDirectMessage({
                accessToken: accessToken,
                automation: automation,
                userId: senderId,
                commenterName: commenterName,
                context: "message trigger",
              }),
      });
      // The follow prompt carries no link, so nothing follows it yet: the tap
      // on its button delivers the link and schedules the follow-up.
      linkSent = !sendFollowPrompt;

      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          commenterName,
          status: "SENT",
          dmSentAt: new Date(),
        },
        update: {
          status: "SENT",
          dmSentAt: new Date(),
          errorMessage: null,
        },
      });
    } catch (originalError) {
      const error = classifySendError(originalError);
      // Like a button tap: the reservation is kept when Instagram may have
      // delivered the reply, and an unknown outcome ends the job without a
      // retry (see processJob), since a retry could only send it again.
      if (isConfirmedSendRejection(error)) {
        await releaseWorkspaceDMReservation(
          automation.workspaceId,
          usage.periodStart
        );
      }
      // A request limit proves nothing was sent: the account pauses, and the
      // DM waits for the end of the pause, its claim and reservation back as
      // for any refusal. A refusal whose claim could not be given back only
      // pauses the account: a copy would find the claim and send nothing.
      const limit = metaLimitOf(originalError);
      if (limit) {
        const pause = await pauseAccountForLimit({
          instagramAccountId,
          workspaceId: automation.workspaceId,
          account: automation.instagramAccount.username,
          error: limit,
        });
        if (isMetaThrottle(error)) {
          const outcome = await holdMessageForPause({
            job,
            contact,
            row: { ...logBase, commenterName },
            resumeAt: pause.resumeAt,
            error,
          });
          if (outcome === "held" || outcome === "unsent") return;
          if (outcome === "window-closed") continue;
          throw error;
        }
      }
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          commenterName,
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
          dmDeliveryUnconfirmed: isDeliveryUnconfirmed(error),
        },
        update: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
          dmDeliveryUnconfirmed: isDeliveryUnconfirmed(error),
        },
      });
      throw error;
    }

    if (sendFollowPrompt && followRequest.builtIn) {
      await logBuiltInText(automation, "follow request");
    }

    // Outside the send's try block, so a failure here can never mark the
    // delivered reply FAILED or retry the job into a second send.
    if (linkSent) {
      await afterLinkDelivered({
        automation,
        userId: senderId,
        commenterName,
        contactId: contact?.id ?? null,
        via: "dm",
        interactionAt: messageTime(job),
        triggerId: messageId,
      });
    }
  }
}

/**
 * The account an inbound DM arrived on, with its workspace's conversation
 * controls (B5). A campaign that may answer it already holds both; without
 * one the account is looked up, once. Null for a job bound to a connection
 * that has since been replaced (it is not credited to the new one, just as
 * its campaigns are not, connectionScope) and for an unknown account.
 *
 * A database error is logged. For a DM with text (process-message, and
 * process-standby-message) it is then thrown: the lookup decides whether
 * the DM's stop, start or hand-off word is handled at all, nothing has been
 * sent yet, and BullMQ's retry handles the DM again
 * (lib/conversation/control-messages.ts). Only the record of a DM without
 * text (process-dm-sender) is best effort and gets null.
 */
async function messageAccount(
  job: Job<ProcessMessageJob> | Job<ProcessDmSenderJob>,
  campaign:
    | {
        instagramAccountId: string;
        workspaceId: string;
        instagramAccount: InstagramAccount;
        workspace: Workspace;
      }
    | undefined
): Promise<ControlAccount | null> {
  const { instagramAccountId, accountConnectionId } = job.data;
  try {
    const account: ControlAccount | null = campaign
      ? {
          ...campaign.instagramAccount,
          // The campaign's own: a campaign belongs to its account's workspace.
          id: campaign.instagramAccountId,
          workspaceId: campaign.workspaceId,
          workspace: { conversationControls: campaign.workspace.conversationControls ?? null },
        }
      : await prisma.instagramAccount.findUnique({
          where: { instagramId: instagramAccountId },
          include: { workspace: { select: { conversationControls: true } } },
        });
    if (!account || (accountConnectionId && account.id !== accountConnectionId)) {
      return null;
    }
    return account;
  } catch (error) {
    console.error(
      "[DM Worker] Failed to look up the DM's account:",
      formatError(error)
    );
    if (job.name !== DM_SENDER_JOB_NAME) throw error;
    return null;
  }
}

/**
 * Record the sender of an inbound DM, with or without text, as a contact,
 * stamped with the time of the DM. Best effort, like every contact write on
 * a send path: a failure is logged and the DM is still handled.
 */
async function recordMessageSender(
  job: Job<ProcessMessageJob> | Job<ProcessDmSenderJob>,
  account: { id: string; workspaceId: string }
): Promise<ContactSummary | null> {
  try {
    return await ensureContactSafe({
      workspaceId: account.workspaceId,
      instagramAccountId: account.id,
      igsid: job.data.senderId,
      interactionAt: new Date(messageTime(job)),
    });
  } catch (error) {
    console.error(
      "[DM Worker] Failed to record the DM sender:",
      formatError(error)
    );
    return null;
  }
}

/**
 * B5: whether the answer to a DM keyword is kept back by the person's state
 * (true) or goes on (false). A stop keeps it back, and so does a pause the
 * person asked for or the owner set; a pause after the owner's own reply
 * does not. A pause that ends while the window from the DM is still open
 * holds the DM until then, as message_<account>_<mid>_held_<n> (an unsend
 * removes it like the DM's other jobs). Otherwise a reply that waited for an
 * account pause is logged FAILED with the reason.
 */
async function dmAnswerKeptBack(
  job: Job<ProcessMessageJob>,
  account: ControlAccount,
  contact: ContactSummary | null
): Promise<boolean> {
  const { instagramAccountId, accountConnectionId, messageId, senderId } = job.data;
  const block = await personBlock({
    contact,
    workspaceId: account.workspaceId,
    businessInstagramId: account.instagramId,
    igsid: senderId,
  });
  if (!block) return false;
  const baseJobId = messageJobId(instagramAccountId, messageId);
  const decision = sendDecision({
    block,
    kind: "direct",
    windowFrom: latestTime(contact?.lastInteractionAt, messageTime(job)),
    held: job.data.heldRequeue,
    jitterMs: pauseJitterMs(heldJobId(baseJobId, job.data.heldRequeue).jobId),
  });
  if (decision.action === "send") return false;
  if (decision.action === "hold") {
    // A copy would carry the text of a DM the person took back.
    if (await isMarkedUnsent(messageId)) return true;
    await queueHeldCopy({
      name: MESSAGE_JOB_NAME,
      data: { ...job.data, receivedAt: messageTime(job) },
      baseJobId,
      held: job.data.heldRequeue,
      until: decision.until,
    });
    return true;
  }
  if (job.data.pauseRequeue || job.data.heldRequeue) {
    await prisma.dmLog.updateMany({
      where: {
        commentId: `dm:${messageId}`,
        status: "PENDING",
        ...(accountConnectionId
          ? { instagramAccountId: accountConnectionId }
          : { instagramAccount: { instagramId: instagramAccountId } }),
      },
      data: { status: "FAILED", errorMessage: blockedMessage(block) },
    });
  }
  console.log(`[DM Worker] DM ${job.id} not answered: ${blockedMessage(block)}`);
  return true;
}

/**
 * A DM without text from a person (a photo, a voice note, a sticker, the
 * heart, a shared post): nothing answers it, but it opens Instagram's
 * 24-hour messaging window, so its sender is recorded with its time exactly
 * as for a DM with text. That is what a read fallback, a follow-up or an
 * offer reads the window from. No campaign is read, no keyword matched, and
 * Meta is not called. The job carries ids only, no content, so an unsend
 * (B6) leaves nothing in it to remove; one unsent before the job runs
 * records nothing, as a DM with text does not (processMessage).
 */
async function processDmSender(job: Job<ProcessDmSenderJob>): Promise<void> {
  if (await isMarkedUnsent(job.data.messageId)) return;
  const account = await messageAccount(job, undefined);
  if (account) await recordMessageSender(job, account);
}

async function dispatchJob(job: Job<DmQueueJob>): Promise<void> {
  if (job.name === POSTBACK_JOB_NAME) {
    return processPostback(job as Job<ProcessPostbackJob>);
  }
  if (job.name === FOLLOWUP_JOB_NAME) {
    return processFollowUp(job as Job<ProcessFollowUpJob>);
  }
  // B5: a DM in standby runs the message job's start (B6's marker check)
  // and then only its control word.
  if (job.name === MESSAGE_JOB_NAME || job.name === STANDBY_MESSAGE_JOB_NAME) {
    return processMessage(job as Job<ProcessMessageJob>);
  }
  if (job.name === DM_SENDER_JOB_NAME) {
    return processDmSender(job as Job<ProcessDmSenderJob>);
  }
  // B5: the echo of a message the account sent, which the app's register of
  // its own sends did not know: perhaps a reply by hand
  // (lib/conversation/owner-reply.ts). It never sends anything.
  if (job.name === ECHO_JOB_NAME) {
    const outcome = await handleEcho((job as Job<ProcessEchoJob>).data);
    console.log(`[DM Worker] Echo ${job.id}: ${outcome}`);
    return;
  }
  if (job.name === OFFER_JOB_NAME) {
    return processOffer(job as Job<ProcessOfferJob>);
  }
  // The catch-up after a lost connection (A1): it reads the comments of the
  // meantime and queues their comment jobs; it sends nothing itself.
  if (job.name === CATCH_UP_JOB_NAME) {
    const outcome = await runConnectionCatchUp(
      (job as Job<ProcessCatchUpJob>).data.accountConnectionId
    );
    console.log(`[DM Worker] Catch-up ${job.id}: ${outcome}`);
    return;
  }
  // The search for lost taps after a messaging silence (A2): it reads the
  // conversations of the people who got an opening DM in the silence and
  // queues the postback job of each tap it finds; it sends nothing itself.
  if (job.name === LOST_TAP_SEARCH_JOB_NAME) {
    const outcome = await runLostTapSearch(
      (job as Job<ProcessLostTapSearchJob>).data.accountConnectionId
    );
    console.log(`[DM Worker] Lost-tap search ${job.id}: ${outcome}`);
    return;
  }
  // Every other name used to fall through to processComment. A job type this
  // worker does not know yet (one added by a newer release, still delayed in
  // Redis when the worker is rolled back) would then be read as a comment.
  // Ignore it instead. A job without a name still counts as a comment.
  if (job.name && job.name !== COMMENT_JOB_NAME) {
    console.warn("[DM Worker] Ignoring unknown job", job.name, job.id);
    return;
  }
  return processComment(job as Job<ProcessCommentJob>);
}

/**
 * Sends Meta answered with an error but may well have delivered anyway.
 *
 * Meta returns the generic code 1 OAuthException on /messages *after* the DM
 * has reached the recipient — observed in production: a user tapped the reply's
 * button 30 seconds after a send this worker had already marked FAILED. Logging
 * that as a plain failure is harmful twice over: the job is retried (up to
 * BACKOFF_DELAYS.length times, each retry another copy in the same inbox), and
 * the comment never satisfies the reconciler's "handled" test, so every sweep
 * re-enqueues it for the whole lookback window. Together that sent one person
 * dozens of identical DMs.
 *
 * Flagging it as unconfirmed instead is exactly what dmDeliveryUnconfirmed is
 * for: the sweep's dedup already treats that as handled, and processComment
 * skips a DM whose delivery is unconfirmed. The trade-off is deliberate — a
 * code 1 that really did fail means that person gets no DM and can comment
 * again, which is far better than spamming someone who already received it.
 */
async function processJob(job: Job<DmQueueJob>): Promise<void> {
  try {
    await dispatchJob(job);
  } catch (error) {
    // formatError() takes unknown; isDeliveryUnconfirmed() is a type guard on
    // Error subclasses, but keep using formatError() for a consistent message
    // format across every UnrecoverableError thrown from this worker.
    if (isDeliveryUnconfirmed(error))
      throw new UnrecoverableError(formatError(error));
    throw error;
  }
}

async function recordWorkerFailure(
  job: Job<DmQueueJob> | undefined,
  error: Error
) {
  try {
    const instagramAccountId = job?.data.instagramAccountId;
    const commentId =
      job && "commentId" in job.data ? job.data.commentId : null;
    const account = instagramAccountId
      ? await prisma.instagramAccount.findUnique({
          where: { instagramId: instagramAccountId },
          select: { workspaceId: true },
        })
      : null;

    await prisma.operationalEvent.create({
      data: {
        workspaceId: account?.workspaceId ?? null,
        source: "WORKER",
        level: "ERROR",
        message: `DM worker job ${job?.id ?? "unknown"} failed: ${error.message}`,
        payload: {
          jobId: job?.id ?? null,
          attemptsMade: job?.attemptsMade ?? null,
          instagramAccountId: instagramAccountId ?? null,
          commentId,
        },
      },
    });

    await recordWorkerAlert({
      level: "error",
      message: error.message,
      jobId: job?.id,
      instagramAccountId,
      commentId: commentId ?? undefined,
    });
  } catch (recordError) {
    console.error(
      "[DM Worker] Failed to record worker failure:",
      formatError(recordError)
    );
  }
}

export function createDMWorker(): Worker<DmQueueJob> {
  const worker = new Worker<DmQueueJob>("dm-processing", processJob, {
    connection: getRedisConnection(),
    concurrency: 5,
    settings: {
      backoffStrategy: (attemptsMade: number) =>
        BACKOFF_DELAYS[Math.min(attemptsMade - 1, BACKOFF_DELAYS.length - 1)],
    },
  });

  worker.on("completed", (job) => {
    console.log(`[DM Worker] Job ${job.id} completed`);
  });

  worker.on("failed", (job, err) => {
    console.error(
      `[DM Worker] Job ${job?.id} failed (attempt ${job?.attemptsMade}):`,
      err.message
    );
    void recordWorkerFailure(job, err);
  });

  worker.on("error", (err) => {
    console.error("[DM Worker] Worker error:", err.message);
    void prisma.operationalEvent
      .create({
        data: {
          source: "WORKER",
          level: "ERROR",
          message: `DM worker process error: ${err.message}`,
          payload: { name: err.name },
        },
      })
      .catch((recordError) => {
        console.error(
          "[DM Worker] Failed to record worker process error:",
          formatError(recordError)
        );
      });
  });

  return worker;
}
