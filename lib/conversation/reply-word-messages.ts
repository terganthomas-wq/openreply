/**
 * B7 (Meta submission plan, part B): a DM that is a reply word, as the
 * worker's message job handles it (lib/queue/dm-worker.ts): after the
 * control words (B5) and before any campaign answers the DM by its
 * keywords, on the job's first run only. The rules and the matching are in
 * lib/conversation/reply-word.ts.
 *
 * 1. Only a DM of at most 40 characters can be one.
 * 2. The person's latest opening DM on this account, of any campaign, at
 *    most 7 days old (findReplyWordTarget): their newest comment row that
 *    went out or may have, of a campaign with the opening DM on (never a
 *    link "reveal:", a DM answer "dm:" or a deleted contact's "deleted:").
 * 3. That campaign has the reply word on and the DM is one of its words.
 *    Otherwise nothing happens here: the DM goes on to the campaigns'
 *    keywords, as before. So does a DM to a campaign that sent its link
 *    since that opening DM (linkSentSince, a link that waits for an R1 pause
 *    included).
 * 4. A lock per campaign and person (Redis, 60 seconds, holding the DM's
 *    mid) turns two words in a burst into one link.
 * 5. One postback job, exactly as a tap on that opening DM's button: the
 *    button's payload (followcheck: with the follow gate, else reveal:,
 *    marked :open), the DM's mid as the tap's id and its time as the tap's
 *    time, `replyWord` and the opening DM's time. Its id is
 *    replyword_<account>_<mid>, which B6 removes when the DM is unsent. The
 *    tap's own pipeline does the rest (processPostback): the person's state
 *    (B5), the follow gate, the R1 pause, the claim, the link, the tag, the
 *    follow-up and the offer.
 *
 * From 4 on the DM is the reply word: no campaign answers it by its
 * keywords. Nothing here calls Meta. An older worker runs such a postback
 * job as an ordinary tap, which is what it stands for.
 */

import type { Job } from "bullmq";
import { prisma } from "@/lib/db/client";
import { linkSentSince } from "@/lib/instagram/lost-tap-records";
import {
  getDMQueue,
  getRedisConnection,
  POSTBACK_JOB_NAME,
  type ProcessMessageJob,
  type ProcessPostbackJob,
} from "@/lib/queue/client";
import {
  matchesReplyWord,
  REPLY_WORD_LOCK_MS,
  REPLY_WORD_OPENING_MAX_AGE_MS,
  replyWordCandidate,
} from "./reply-word";
import { replyWordJobId } from "./unsent";

/** The campaign whose opening DM a reply word may stand in for a tap on. */
export interface ReplyWordTarget {
  automationId: string;
  replyWordEnabled: boolean;
  replyWords: string[];
  requireFollow: boolean;
  /**
   * When that opening DM went out (epoch ms); for one that may have gone
   * out, when its row was last written.
   */
  openingSentAt: number;
}

/** A comment row as findReplyWordTarget reads it. */
export interface OpeningRow {
  automationId: string;
  dmSentAt: Date | null;
  updatedAt: Date;
  automation: { replyWordEnabled: boolean; replyWords: string[]; requireFollow: boolean };
}

// The person's newest comment rows read for their latest opening DM: rows
// written later than it, without a later send time, would have to be more
// than this many to hide it.
const OPENING_ROWS = 20;

/** The lock against two reply words of one person for one campaign in a burst. */
export function replyWordLockKey(automationId: string, igsid: string): string {
  return `replyword:${automationId}:${igsid}`;
}

/**
 * The newest of these opening DMs by when it went out, at `sinceMs` or
 * later, as findReplyWordTarget picks it. Pure.
 */
export function newestOpening(
  rows: readonly OpeningRow[],
  sinceMs: number
): ReplyWordTarget | null {
  let newest: ReplyWordTarget | null = null;
  for (const row of rows) {
    const at = (row.dmSentAt ?? row.updatedAt).getTime();
    if (at < sinceMs || (newest && at <= newest.openingSentAt)) continue;
    newest = {
      automationId: row.automationId,
      replyWordEnabled: row.automation.replyWordEnabled,
      replyWords: row.automation.replyWords,
      requireFollow: row.automation.requireFollow,
      openingSentAt: at,
    };
  }
  return newest;
}

/**
 * The campaign of the person's latest opening DM on the account (its row),
 * of any campaign, within 7 days: their newest comment row whose DM went
 * out (SENT, by its send time) or may have (unconfirmed, by its last
 * write), of a campaign with the opening DM on. Null when there is none.
 * Whether that campaign has the reply word on is for the caller: an older
 * campaign with the word never answers for a newer opening DM without it.
 */
export async function findReplyWordTarget({
  instagramAccountId,
  userId,
  now = Date.now(),
}: {
  /** The InstagramAccount row id. */
  instagramAccountId: string;
  userId: string;
  now?: number;
}): Promise<ReplyWordTarget | null> {
  const since = new Date(now - REPLY_WORD_OPENING_MAX_AGE_MS);
  const rows = await prisma.dmLog.findMany({
    where: {
      instagramAccountId,
      commenterId: userId,
      NOT: [
        { commentId: { startsWith: "reveal:" } },
        { commentId: { startsWith: "dm:" } },
        { commentId: { startsWith: "deleted:" } },
      ],
      automation: { openingDmEnabled: true },
      OR: [
        { status: "SENT", dmSentAt: { gte: since } },
        { dmDeliveryUnconfirmed: true, updatedAt: { gte: since } },
      ],
    },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: OPENING_ROWS,
    select: {
      automationId: true,
      dmSentAt: true,
      updatedAt: true,
      automation: {
        select: { replyWordEnabled: true, replyWords: true, requireFollow: true },
      },
    },
  });
  return newestOpening(rows, since.getTime());
}

/**
 * What the message job did with the DM as a reply word: "none" (it is
 * none, and the campaigns' keywords decide as before), "queued" (its
 * postback job is queued) or "taken" (another word of the person for that
 * campaign was answered moments ago). After "queued" and "taken" no
 * campaign answers the DM by its keywords.
 */
export type ReplyWordOutcome = "none" | "queued" | "taken";

/**
 * Handle the DM as a reply word (steps 1 to 5 above). Throws what the
 * database, Redis or the queue throw: nothing was sent, and BullMQ's retry
 * handles the DM again (the lock and the job id keep it to one link).
 */
export async function handleReplyWord({
  job,
  account,
  messageTime,
  now = Date.now(),
}: {
  job: Pick<Job<ProcessMessageJob>, "id" | "data">;
  /** The account the DM arrived on: its row. */
  account: { id: string };
  /** When the DM arrived (epoch ms). */
  messageTime: number;
  now?: number;
}): Promise<ReplyWordOutcome> {
  const { instagramAccountId, accountConnectionId, messageId, messageText, senderId } = job.data;
  if (!replyWordCandidate(messageText)) return "none";
  const target = await findReplyWordTarget({
    instagramAccountId: account.id,
    userId: senderId,
    now,
  });
  if (!target?.replyWordEnabled || !matchesReplyWord(messageText, target.replyWords)) {
    return "none";
  }
  if (
    await linkSentSince({
      automationId: target.automationId,
      userId: senderId,
      since: target.openingSentAt,
      waiting: true,
    })
  ) {
    return "none";
  }

  // The lock holds this DM's mid, so a retry of this very job takes it again.
  const redis = getRedisConnection();
  const key = replyWordLockKey(target.automationId, senderId);
  const locked = await redis.set(key, messageId, "PX", REPLY_WORD_LOCK_MS, "NX");
  if (locked !== "OK" && (await redis.get(key)) !== messageId) {
    console.log(
      `[DM Worker] DM ${job.id}: a reply word of the person for campaign ${target.automationId} was answered moments ago`
    );
    return "taken";
  }

  const data: ProcessPostbackJob = {
    instagramAccountId,
    accountConnectionId,
    userId: senderId,
    payload: `${target.requireFollow ? "followcheck" : "reveal"}:${target.automationId}:open`,
    mid: messageId,
    tappedAt: messageTime,
    replyWord: true,
    openingSentAt: target.openingSentAt,
  };
  await getDMQueue().add(POSTBACK_JOB_NAME, data, {
    jobId: replyWordJobId(instagramAccountId, messageId),
  });
  console.log(
    `[DM Worker] DM ${job.id} is a reply word of campaign ${target.automationId}: answered as a tap on its opening DM`
  );
  return "queued";
}
