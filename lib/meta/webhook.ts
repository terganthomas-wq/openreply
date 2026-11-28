import { createHmac, timingSafeEqual } from "crypto";

export function verifyWebhookSignature(
  payload: string,
  signature: string | null
): boolean {
  if (!signature) return false;

  // Instagram-Login apps sign webhooks with the Instagram app secret, while
  // Facebook-Login apps use the Facebook app secret. Both belong to the same
  // app, so accept a signature that matches either — this avoids a config
  // guess about which key Meta uses for a given app type.
  const secrets = [
    process.env.FACEBOOK_APP_SECRET,
    process.env.INSTAGRAM_APP_SECRET,
  ].filter((s): s is string => Boolean(s));

  if (secrets.length === 0) {
    throw new Error(
      "FACEBOOK_APP_SECRET or INSTAGRAM_APP_SECRET is required to verify webhooks"
    );
  }

  return secrets.some((secret) => {
    const expected =
      "sha256=" + createHmac("sha256", secret).update(payload).digest("hex");
    try {
      return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
    } catch {
      return false;
    }
  });
}

export interface WebhookCommentEvent {
  instagramAccountId: string;
  commentId: string;
  commentText: string;
  commenterId: string;
  commenterName?: string;
  mediaId: string;
  /**
   * Set only when the comment was left on an ad: the id of the organic post
   * the ad was created from. Campaigns are configured against that post, so
   * matching has to consider it as well as mediaId.
   */
  originalMediaId?: string;
}

interface WebhookEntry {
  id: string;
  time: number;
  changes?: Array<{
    field: string;
    value: {
      id?: string;
      comment_id?: string;
      text?: string;
      from?: {
        id?: string;
        username?: string;
      };
      media?: {
        id?: string;
        // Present when media_product_type is "AD": the ad copy gets its own
        // media id, and this points back to the post it was boosted from.
        original_media_id?: string;
        ad_id?: string;
        media_product_type?: string;
      };
      media_id?: string;
    };
  }>;
  messaging?: WebhookMessagingItem[];
  /**
   * The same items while another app is the conversation's primary receiver
   * (Meta's Handover Protocol, "Conversation routing" in the Business Suite).
   * Nothing here is acted on, but the silence check (A2) counts them: they
   * show that Instagram still passes on what people do in their DMs.
   */
  standby?: WebhookMessagingItem[];
}

interface WebhookMessagingItem {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number;
  postback?: { mid?: string; title?: string; payload?: string };
  read?: { watermark?: number; seq?: number; mid?: string };
  reaction?: { mid?: string; action?: string; reaction?: string; emoji?: string };
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    is_deleted?: boolean;
    is_unsupported?: boolean;
    attachments?: Array<{ type?: string }>;
    /**
     * Set by this app, never by Meta (B6, lib/conversation/unsent.ts): the
     * person unsent this message, and its content was removed from the
     * stored copy. Nothing answers it or records its sender any more.
     */
    redacted?: boolean;
    /**
     * B5: on an echo, the app that sent the message, where Meta names it
     * (whether it does is checked in the live test). Our own app's id marks
     * the echo as the app's own send (lib/queue/process-webhook.ts).
     */
    app_id?: string | number;
  };
}

export interface WebhookMessageEvent {
  instagramAccountId: string;
  messageId: string;
  messageText: string;
  senderId: string;
}

/**
 * B5: the echo of a message the account sent to a person (parseEchoEvents):
 * by the app itself, by Instagram's own automatic answers, or by hand.
 */
export interface WebhookEchoEvent {
  /** The business account (the entry). */
  instagramAccountId: string;
  /** The person the message went to. */
  recipientId: string;
  mid: string;
  /** When Meta says the message was sent (epoch ms); null when it does not say. */
  echoAt: number | null;
  /** The sending app's id, where Meta names it. */
  appId: string | null;
}

/** An inbound DM that has no text for a campaign to match (parseMessageSenderEvents). */
export interface WebhookMessageSenderEvent {
  instagramAccountId: string;
  messageId: string;
  senderId: string;
}

export interface WebhookPostbackEvent {
  instagramAccountId: string;
  userId: string;
  payload: string;
  mid?: string;
}

export interface WebhookReadEvent {
  instagramAccountId: string;
  userId: string;
  watermark?: number;
}

interface WebhookPayload {
  object: string;
  entry: WebhookEntry[];
}

export function parseCommentEvents(payload: WebhookPayload): WebhookCommentEvent[] {
  const events: WebhookCommentEvent[] = [];

  if (payload.object !== "instagram") {
    return events;
  }

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "comments") continue;

      const value = change.value;
      const commentId = value?.id ?? value?.comment_id;
      const mediaId = value?.media?.id ?? value?.media_id;
      // A comment on a boosted post arrives with the ad's media id, while the
      // campaign is set up against the organic post. Keep both so the worker
      // can match either one.
      const originalMediaId =
        value?.media?.original_media_id === mediaId
          ? undefined
          : value?.media?.original_media_id;
      const commenterId = value?.from?.id;

      if (!entry.id || !commentId || !mediaId || !commenterId) {
        continue;
      }

      // Skip the connected account's own comments and comment replies.
      // A private reply to yourself is rejected by Meta, so queueing one
      // only produces a failed log and wasted retries.
      if (commenterId === entry.id) {
        continue;
      }

      events.push({
        instagramAccountId: entry.id,
        commentId,
        commentText: value.text ?? "",
        commenterId,
        commenterName: value.from?.username,
        mediaId,
        originalMediaId,
      });
    }
  }

  return events;
}

/**
 * Parse button-tap postbacks (from an opening DM's button) out of a webhook
 * payload. Each event carries the tapping user's IGSID and our postback payload.
 */
export function parsePostbackEvents(
  payload: WebhookPayload
): WebhookPostbackEvent[] {
  const events: WebhookPostbackEvent[] = [];

  if (payload.object !== "instagram") return events;

  for (const entry of payload.entry ?? []) {
    for (const messaging of entry.messaging ?? []) {
      const postbackPayload = messaging.postback?.payload;
      const userId = messaging.sender?.id;
      const accountId = entry.id ?? messaging.recipient?.id;

      if (!postbackPayload || !userId || !accountId) continue;
      // Ignore echoes of the account's own actions.
      if (userId === accountId) continue;

      events.push({
        instagramAccountId: accountId,
        userId,
        payload: postbackPayload,
        mid: messaging.postback?.mid,
      });
    }
  }

  return events;
}

/**
 * Parse inbound Instagram DMs out of a webhook payload. These drive the
 * keyword-triggered autoreply: a user messages the account, and a campaign
 * with `dmTriggerEnabled` whose keywords match the text replies to them.
 *
 * Echoes (messages the account itself sent, including our own autoreplies),
 * deletions, and attachment-only messages with no text are dropped here so
 * the worker never sees them — an echo would otherwise let an autoreply
 * containing its own keyword trigger itself. A DM a person sent without
 * text still opens the messaging window: parseMessageSenderEvents reports
 * those. A message the person unsent before this delivery was handled is
 * stored without its content (B6, `redacted`) and dropped as well.
 */
export function parseMessageEvents(
  payload: WebhookPayload
): WebhookMessageEvent[] {
  const events: WebhookMessageEvent[] = [];

  if (payload.object !== "instagram") return events;

  for (const entry of payload.entry ?? []) {
    for (const messaging of entry.messaging ?? []) {
      const message = messaging.message;
      if (!message) continue;
      if (
        message.is_echo ||
        message.is_deleted ||
        message.is_unsupported ||
        message.redacted
      ) {
        continue;
      }

      const text = message.text?.trim();
      const messageId = message.mid;
      const senderId = messaging.sender?.id;
      const accountId = entry.id ?? messaging.recipient?.id;

      if (!text || !messageId || !senderId || !accountId) continue;
      // Ignore anything the connected account sent to itself.
      if (senderId === accountId) continue;

      events.push({
        instagramAccountId: accountId,
        messageId,
        messageText: text,
        senderId,
      });
    }
  }

  return events;
}

/**
 * B5: the echoes of the messages the account sent to a person, in
 * `messaging` and in `standby` (lib/conversation/owner-reply.ts tells a reply
 * by hand from the app's own sends). An echo carries `is_echo`, the business
 * as sender and the person as recipient. Left out: an echo without a mid or
 * a recipient, one to the account itself, and one the account unsent.
 */
export function parseEchoEvents(payload: WebhookPayload): WebhookEchoEvent[] {
  const events: WebhookEchoEvent[] = [];
  if (payload?.object !== "instagram" || !Array.isArray(payload.entry)) return events;

  for (const entry of payload.entry) {
    if (typeof entry?.id !== "string" || !entry.id) continue;
    const items = [
      ...(Array.isArray(entry.messaging) ? entry.messaging : []),
      ...(Array.isArray(entry.standby) ? entry.standby : []),
    ];
    for (const item of items) {
      const message = item?.message;
      if (!message || message.is_echo !== true || message.is_deleted) continue;
      const mid = typeof message.mid === "string" ? message.mid : "";
      const recipientId = item.recipient?.id;
      if (!mid || typeof recipientId !== "string" || !recipientId) continue;
      if (recipientId === entry.id) continue;
      const appId =
        typeof message.app_id === "string" || typeof message.app_id === "number"
          ? String(message.app_id)
          : null;
      events.push({
        instagramAccountId: entry.id,
        recipientId,
        mid,
        echoAt: typeof item.timestamp === "number" && Number.isFinite(item.timestamp) ? item.timestamp : null,
        appId: appId || null,
      });
    }
  }
  return events;
}

/**
 * B5: the DMs with text a person sent while another app is the
 * conversation's primary receiver (Meta's Handover Protocol): the same items
 * as parseMessageEvents, in `standby`. Only the stop, start and hand-off
 * words count there (a job of its own, STANDBY_MESSAGE_JOB_NAME): someone
 * who writes "Stopp" is opted out wherever they write it.
 */
export function parseStandbyMessageEvents(
  payload: WebhookPayload
): WebhookMessageEvent[] {
  const events: WebhookMessageEvent[] = [];

  if (payload?.object !== "instagram" || !Array.isArray(payload.entry)) return events;

  for (const entry of payload.entry) {
    for (const item of Array.isArray(entry?.standby) ? entry.standby : []) {
      const message = item?.message;
      if (!message) continue;
      if (
        message.is_echo ||
        message.is_deleted ||
        message.is_unsupported ||
        message.redacted
      ) {
        continue;
      }
      const text = typeof message.text === "string" ? message.text.trim() : "";
      const messageId = message.mid;
      const senderId = item.sender?.id;
      const accountId = entry.id ?? item.recipient?.id;
      if (!text || !messageId || !senderId || !accountId) continue;
      if (senderId === accountId) continue;
      events.push({
        instagramAccountId: accountId,
        messageId,
        messageText: text,
        senderId,
      });
    }
  }

  return events;
}

/**
 * Parse the inbound DMs a person sent that parseMessageEvents leaves out
 * because they carry no text a campaign could match: a photo, a video, a
 * voice note, a sticker, the heart, a shared post or reel, a story mention,
 * or content the API does not support. No campaign answers them, but like
 * every DM they open Instagram's 24-hour messaging window, so the worker
 * records their sender's time (a job of its own, without keyword matching).
 * Echoes, deletions (an unsent message) and anything the account sent
 * itself are dropped, as there. So is a message the person unsent before
 * this delivery was handled (B6: stored without its content, `redacted`).
 */
export function parseMessageSenderEvents(
  payload: WebhookPayload
): WebhookMessageSenderEvent[] {
  const events: WebhookMessageSenderEvent[] = [];

  if (payload.object !== "instagram") return events;

  for (const entry of payload.entry ?? []) {
    for (const messaging of entry.messaging ?? []) {
      const message = messaging.message;
      if (!message || message.is_echo || message.is_deleted || message.redacted) {
        continue;
      }

      const messageId = message.mid;
      const senderId = messaging.sender?.id;
      const accountId = entry.id ?? messaging.recipient?.id;

      if (!messageId || !senderId || !accountId) continue;
      if (senderId === accountId) continue;
      // A DM with text is a message job of its own (parseMessageEvents).
      if (message.text?.trim() && !message.is_unsupported) continue;

      events.push({ instagramAccountId: accountId, messageId, senderId });
    }
  }

  return events;
}

/** A DM its sender unsent, as Meta reports it (parseUnsentMessages). */
export interface WebhookUnsentMessage {
  /** The connected account's Instagram business id (the entry's id). */
  instagramAccountId: string;
  /**
   * Who sent the message and unsent it: a person's IGSID, or the account's
   * own id for a message the account sent. Empty when Meta left it out.
   */
  senderId: string;
  mid: string;
}

/**
 * B6: the messages unsent in this payload, whoever sent them. Meta reports
 * an unsent DM as a message item that carries `is_deleted: true` and its
 * mid, in `messaging`, or in `standby` while another app receives the
 * conversation. lib/conversation/unsent.ts removes what the app stored of
 * each. One event per account and message, also when Meta repeats it.
 */
export function parseUnsentMessages(payload: WebhookPayload): WebhookUnsentMessage[] {
  const events: WebhookUnsentMessage[] = [];

  if (payload?.object !== "instagram" || !Array.isArray(payload.entry)) return events;

  const seen = new Set<string>();
  for (const entry of payload.entry) {
    if (typeof entry?.id !== "string" || !entry.id) continue;
    const items = [
      ...(Array.isArray(entry.messaging) ? entry.messaging : []),
      ...(Array.isArray(entry.standby) ? entry.standby : []),
    ];
    for (const item of items) {
      const message = item?.message;
      if (message?.is_deleted !== true) continue;
      const mid = message.mid;
      if (typeof mid !== "string" || !mid) continue;
      const key = `${entry.id}\u0000${mid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      events.push({
        instagramAccountId: entry.id,
        senderId: typeof item.sender?.id === "string" ? item.sender.id : "",
        mid,
      });
    }
  }

  return events;
}

/**
 * Parse Instagram DM read receipts. When a user reads an opening DM but does
 * not tap its button, the webhook route uses this to schedule the reveal after
 * a short grace period.
 */
export function parseReadEvents(payload: WebhookPayload): WebhookReadEvent[] {
  const events: WebhookReadEvent[] = [];

  if (payload.object !== "instagram") return events;

  for (const entry of payload.entry ?? []) {
    for (const messaging of entry.messaging ?? []) {
      if (!messaging.read) continue;

      const userId = messaging.sender?.id;
      const accountId = entry.id ?? messaging.recipient?.id;

      if (!userId || !accountId) continue;
      if (userId === accountId) continue;

      events.push({
        instagramAccountId: accountId,
        userId,
        watermark: messaging.read.watermark,
      });
    }
  }

  return events;
}

/** What a person did in a DM, as the silence check (A2) counts it. */
export type InboundMessagingKind = "postback" | "message" | "read" | "reaction";

/**
 * What one messaging item says a person did, or null when it is nothing a
 * person did: an echo (every DM the account sends comes back as one), the
 * account's own action, or an item of another kind.
 */
export function inboundMessagingKind(
  item: WebhookMessagingItem,
  accountId: string
): InboundMessagingKind | null {
  if (item.sender?.id === accountId) return null;
  if (item.message) return item.message.is_echo ? null : "message";
  if (item.postback) return "postback";
  if (item.read) return "read";
  if (item.reaction) return "reaction";
  return null;
}

/**
 * A2: the accounts (their Instagram business ids, entry.id) for which the
 * payload carries at least one inbound messaging event: a button tap, a DM
 * that is not an echo (also one without text, deleted or unsupported), a read
 * receipt or a reaction, in `messaging` or in `standby`. Comment changes and
 * echoes never count. The webhook route stores such a payload and ends the
 * account's messaging silence with it (lib/instagram/messaging-silence-state.ts);
 * the worker's check reads the stored ones (lib/instagram/messaging-silence-check.ts).
 */
export function inboundMessagingAccountIds(payload: WebhookPayload): string[] {
  if (payload?.object !== "instagram" || !Array.isArray(payload.entry)) return [];
  const accounts = new Set<string>();
  for (const entry of payload.entry) {
    if (typeof entry?.id !== "string" || !entry.id) continue;
    const items = [
      ...(Array.isArray(entry.messaging) ? entry.messaging : []),
      ...(Array.isArray(entry.standby) ? entry.standby : []),
    ];
    if (items.some((item) => item && inboundMessagingKind(item, entry.id) !== null)) {
      accounts.add(entry.id);
    }
  }
  return [...accounts];
}
