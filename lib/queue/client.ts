/**
 * BullMQ Queue Client
 *
 * Provides the DM processing queue and Redis connection for BullMQ.
 */

import { Queue } from "bullmq";
import Redis from "ioredis";

let connection: Redis | null = null;

export function getRedisConnection(): Redis {
  if (!connection) {
    connection = new Redis(process.env.REDIS_URL!, {
      maxRetriesPerRequest: null, // Required by BullMQ
    });
  }
  return connection;
}

// ─── DM Queue ───────────────────────────────────────────────────────────────────

// MANUAL: the owner sent it from the Kommentare page (lib/comments/server.ts).
// RECOVERY: the catch-up after a lost connection queued it
// (lib/instagram/connection-catch-up.ts).
export type CommentSource = "WEBHOOK" | "POLLING" | "MANUAL" | "RECOVERY";

export interface ProcessCommentJob {
  accountConnectionId?: string;
  instagramAccountId: string;
  commentId: string;
  commentText: string;
  commenterId: string;
  commenterName?: string;
  mediaId: string;
  // Set when the comment came from an ad: the organic post the ad was made
  // from. Campaigns are bound to that post, so both ids have to be matched.
  originalMediaId?: string;
  requeueAttempt?: number;
  // How often this comment was put back for the account's pause after a Meta
  // request limit (lib/queue/account-pause.ts), capped at MAX_PAUSE_REQUEUES.
  // Its copies are queued as comment_<account>_<comment>_pause_<n>.
  pauseRequeue?: number;
  // How often this comment looked again because another campaign's DM for it
  // was on its way (Instagram allows one private reply per comment): its
  // copies are <job base>_dedup_<n> (lib/queue/dm-worker.ts).
  dedupRecheck?: number;
  // A catch-up job (source RECOVERY): how often it waited because Meta
  // reported 60 % of a request limit, as recover_<account>_<comment>_wait_<n>.
  usageWait?: number;
  // Which path enqueued this comment. It is not copied to ProcessedComment or
  // used for reconciliation dedup.
  source?: CommentSource;
  // A manual send (source MANUAL): exactly this campaign answers, whatever
  // its keywords, its question filter, its post and whether it is active.
  // Every claim and the one private reply per comment hold as for any
  // comment. Its job id and its copies' are manualSendJobId and
  // manualSendJobBase (lib/comments/manual.ts).
  forceAutomationId?: string;
  // With forceAutomationId: whether the public reply goes out, in place of
  // the campaign's own setting (off when the owner already answered in
  // public). Absent: the campaign decides.
  publicReplyOverride?: boolean;
}

// Delivered when a user taps an opening DM's button — carries the reveal target.
export interface ProcessPostbackJob {
  accountConnectionId?: string;
  instagramAccountId: string;
  userId: string;
  payload: string;
  mid?: string;
  fallback?: boolean;
  // Set on the delayed second pass of a follow-gate check. Instagram does not
  // report a brand-new follow immediately, so the first `false` is re-checked
  // later instead of rejecting the tap outright.
  followRecheck?: boolean;
  // How many delayed re-checks have run, counting this one. Absent on jobs
  // queued before re-checks were counted, where `followRecheck` meant one.
  followRecheckAttempt?: number;
  // On a re-check, or a copy queued for the account's pause: when the tap it
  // repeats happened (epoch ms). That tap opened Instagram's messaging
  // window, while the job itself was queued later. Absent on taps and on
  // re-checks queued before it was carried, which fall back to the job's own
  // timestamp.
  tappedAt?: number;
  // On a copy queued for the account's pause: the id the tap had in the job
  // it copies (its mid, or that job's id). The tap's claim and its offer
  // start are keyed on it, so the copy can never count as a new tap.
  tapId?: string;
  // How often this tap was put back for the account's pause after a Meta
  // request limit (lib/queue/account-pause.ts), capped at MAX_PAUSE_REQUEUES.
  pauseRequeue?: number;
  // A2: a tap that a messaging silence swallowed, which the search after it
  // found in the person's conversation (lib/instagram/lost-tap-search.ts):
  // `mid` is the tap's id there and `tappedAt` its time. Before it does
  // anything, the job stands back if the person tapped again or got the link
  // since (lib/instagram/lost-tap-records.ts); its copies for a pause and its
  // follow re-checks carry the flag on but continue the same tap.
  lostTap?: boolean;
  // B5: how often this tap was held back for the person's pause (a hand-off
  // or the owner's own pause, lib/conversation/automation-block.ts); its
  // copies are postback_<claim>_held_<n>, at most 3.
  heldRequeue?: number;
  // B7: not a tap but a typed reply word standing in for the opening DM's
  // button (lib/conversation/reply-word-messages.ts), queued as
  // replyword_<account>_<mid>: `mid` is the DM's and `tappedAt` its time.
  // It runs as a tap, except that it stands back when the campaign's link
  // reached the person after their opening DM, never answers a DM the
  // person unsent (B6), and its link row says "(reply word)". An older
  // worker runs it as a tap.
  replyWord?: boolean;
  // With replyWord: when the opening DM it answers went out (epoch ms).
  openingSentAt?: number;
}

// Scheduled after the link is delivered, to send the appreciation follow-up.
// Enqueued with a delay (followUpDelayMinutes) so it can fire later, not just
// immediately.
export interface ProcessFollowUpJob {
  accountConnectionId?: string;
  instagramAccountId: string;
  userId: string;
  automationId: string;
  commenterName?: string | null;
  // How often the follow-up was put back for the account's pause.
  pauseRequeue?: number;
  // B5: how often it was held back for the person's pause
  // (followup_<campaign>_<person>_held_<n>).
  heldRequeue?: number;
}

// An inbound DM from a user. Campaigns with `dmTriggerEnabled` whose keywords
// match the text reply to the sender.
export interface ProcessMessageJob {
  accountConnectionId?: string;
  instagramAccountId: string;
  messageId: string;
  messageText: string;
  senderId: string;
  // On a copy queued for the account's pause: when the DM arrived (epoch
  // ms), which opened Instagram's messaging window. The webhook's own job
  // was queued on arrival, so its timestamp is that time.
  receivedAt?: number;
  // How often the DM was put back for the account's pause.
  pauseRequeue?: number;
  // B5: how often its answer was held back for the person's pause
  // (message_<account>_<mid>_held_<n>).
  heldRequeue?: number;
  // B5: set on a copy queued for the account's pause that only sends the
  // confirmation of this control word: the state was recorded by the job it
  // copies, and no campaign answers the DM (lib/conversation/control-messages.ts).
  control?: "handoff" | "stop" | "start";
}

// An inbound DM from a person without text a campaign could match (a photo,
// a voice note, a sticker, the heart, a shared post; lib/meta/webhook.ts
// parseMessageSenderEvents). Nothing answers it, but it opens Instagram's
// 24-hour messaging window, so the worker records the sender on their
// contact with the DM's time, the job's own timestamp (queued on arrival).
// No keyword is matched and Meta is not called.
export interface ProcessDmSenderJob {
  accountConnectionId?: string;
  instagramAccountId: string;
  messageId: string;
  senderId: string;
  // When the DM arrived (epoch ms), where that is not the job's own
  // timestamp. The webhook queues the job on arrival and leaves it out.
  receivedAt?: number;
  // Not used: this job is never put back for a pause. Here because code that
  // handles any job reads it.
  pauseRequeue?: number;
}

// B5: the echo of a message the account sent to a person that the app's
// register of its own sends did not know when it arrived (lib/meta/webhook.ts
// parseEchoEvents, lib/instagram/own-sends.ts). Queued 90 seconds late, so a
// send whose register write came after its echo is known by then; the
// worker decides whether it was a reply by hand (lib/conversation/owner-reply.ts).
// No text. A worker from before it ignores the name: nothing pauses until
// it is updated.
export interface ProcessEchoJob {
  // The Instagram business id.
  instagramAccountId: string;
  // The person the message went to.
  recipientId: string;
  mid: string;
  // When Meta says the message was sent (epoch ms).
  echoAt: number;
  // Whether Meta named an app that is not this one, or no app at all.
  appId: "other" | "absent";
  // Not used: the route reads no account for an echo, and the job is never
  // put back for a pause. Here because code that handles any job reads them.
  accountConnectionId?: string;
  pauseRequeue?: number;
}

// One step of a lead-magnet offer (lib/offers/worker.ts). "start" picks the
// offer after a delivered link and creates its ContactOffer row; every later
// phase sends one message for that row and queues the next one. "signup" is
// the chat confirmation after the landing page reported the sign-up
// (POST /api/offers/signup, which the web app queues).
export type OfferPhase =
  | "start"
  | "offer"
  | "confirm"
  | "card"
  | "reminder"
  | "signup";

export interface ProcessOfferJob {
  workspaceId: string;
  // The InstagramAccount row id.
  accountConnectionId: string;
  // The Instagram business id, which recordWorkerFailure reads.
  instagramAccountId: string;
  phase: OfferPhase;
  // start: the campaign whose link was delivered, the recipient's IGSID and
  // when the tap or DM behind the delivery happened (epoch ms).
  automationId?: string;
  userId?: string;
  interactionAt?: number;
  // start: the campaign plus the trigger behind the delivery (ContactOffer
  // .startKey). Every new trigger starts the next offer; a repeat of the
  // same trigger starts nothing.
  startKey?: string;
  // start: queued to run 22 hours after the delivery (the campaign's
  // offerDelayHours when its link went out). The ContactOffer row records it
  // and gets no reminder. Absent on starts that run right away.
  lateStart?: boolean;
  // Every other phase: the ContactOffer row.
  contactOfferId?: string;
  // offer, confirm: the index of the message.
  step?: number;
  // How often this message was put back for the account's pause after a
  // Meta request limit, capped at MAX_PAUSE_REQUEUES.
  pauseRequeue?: number;
  // B5: how often it was held back for the person's pause
  // (`<its id>_held_<n>`, at most 3).
  heldRequeue?: number;
  // B5, start: on a start held for the person's pause, when the delivery
  // queued the original start (epoch ms). A late start takes only a contact
  // recorded by then.
  queuedAt?: number;
}

// The catch-up after a lost Instagram connection (A1,
// lib/instagram/connection-catch-up.ts) for one account. Queued when an
// incident ends (by the worker's check or by the reconnect callback), and by
// the worker's sweep for a catch-up still owed. It sends nothing itself: it
// reads the comments of the meantime and queues their comment jobs.
export interface ProcessCatchUpJob {
  // The InstagramAccount row id.
  accountConnectionId: string;
  // The Instagram business id, which recordWorkerFailure reads.
  instagramAccountId: string;
  // Not used: the catch-up keeps its own progress on the account row. Here
  // because code that handles any job reads it.
  pauseRequeue?: number;
}

// The search for lost taps after a messaging silence (A2,
// lib/instagram/lost-tap-search.ts) for one account. Queued when a silence
// ends (at the webhook route or by the worker's check), and by the worker's
// sweep for a search still owed. It sends nothing itself: it reads the
// conversations of the people who got an opening DM in the silence and
// queues the postback job of each tap it finds.
export interface ProcessLostTapSearchJob {
  // The InstagramAccount row id.
  accountConnectionId: string;
  // The Instagram business id, which recordWorkerFailure reads.
  instagramAccountId: string;
  // Not used: the search keeps its own progress on the account row. Here
  // because code that handles any job reads it.
  pauseRequeue?: number;
}

export type DmQueueJob =
  | ProcessCommentJob
  | ProcessPostbackJob
  | ProcessFollowUpJob
  | ProcessMessageJob
  | ProcessDmSenderJob
  | ProcessEchoJob
  | ProcessOfferJob
  | ProcessCatchUpJob
  | ProcessLostTapSearchJob;

// The worker runs a comment job only under this name (or none at all), so a
// job name it does not know yet is ignored instead of being read as a comment.
export const COMMENT_JOB_NAME = "process-comment";
export const POSTBACK_JOB_NAME = "process-postback";
export const FOLLOWUP_JOB_NAME = "process-followup";
export const MESSAGE_JOB_NAME = "process-message";
// B5: a DM with text that arrived in `standby` (another app receives the
// conversation, Meta's Handover Protocol). Only the stop, start and hand-off
// words count there (lib/conversation/control-messages.ts): no campaign
// answers it, no confirmation goes out and its sender is not recorded. A job
// of its own, with the message job's id (message_<account>_<mid>, so an
// unsend removes it like any DM's job): a worker from before it ignores the
// name, where it would answer a message job's DM. Data: ProcessMessageJob.
export const STANDBY_MESSAGE_JOB_NAME = "process-standby-message";
// A worker from before this job ignores its name (dispatchJob: "Ignoring
// unknown job"), and BullMQ counts the job as done: it never runs again, not
// even on the newer worker that follows, so that DM never counts for the
// messaging window. Before this job, no DM without text counted at all. So
// for up to 24 hours after the worker update that brings this job, a DM
// without text sent before it, or in the minutes between the web app's
// deploy and the worker's update, opens no window for a read fallback, a
// follow-up or an offer. DMs without text never go into the message job,
// which an older worker would answer for "any word" campaigns.
export const DM_SENDER_JOB_NAME = "process-dm-sender";
// B5: ProcessEchoJob. A worker from before it ignores the name and BullMQ
// counts the job as done, so a reply by hand in those minutes pauses
// nobody; the job holds no text.
export const ECHO_JOB_NAME = "process-echo";
export const OFFER_JOB_NAME = "process-offer";
// A worker from before the catch-up ignores this name (dispatchJob), and the
// catch-up stays owed in the database until a newer worker runs it.
export const CATCH_UP_JOB_NAME = "process-catch-up";
// The same holds for the search for lost taps after a messaging silence.
export const LOST_TAP_SEARCH_JOB_NAME = "process-lost-taps";

let dmQueue: Queue<DmQueueJob> | null = null;

export function getDMQueue(): Queue<DmQueueJob> {
  if (!dmQueue) {
    dmQueue = new Queue<DmQueueJob>("dm-processing", {
      connection: getRedisConnection(),
      defaultJobOptions: {
        // Keep last 1000 completed jobs. The worker's retention also deletes
        // those that finished more than 7 days ago, and failed ones after a
        // day (lib/ops/retention.ts, E3).
        removeOnComplete: { count: 1000 },
        // Clear failed jobs shortly after they exhaust retries. Job ids are
        // deterministic (comment_<acct>_<id>), so a retained failed job would
        // block the polling reconciler from ever retrying that comment. Clearing
        // them lets a later sweep re-enqueue and try again once a transient
        // failure (e.g. an Instagram rate-limit window) has passed. Failure
        // detail is still preserved in DmLog.
        removeOnFail: { age: 300, count: 2000 },
        attempts: 3,
        backoff: {
          type: "custom",
        },
      },
    });
  }
  return dmQueue;
}
