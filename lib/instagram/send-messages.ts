import { createHash, randomUUID } from "node:crypto";
import * as meta from "@/lib/meta/client";
import {
  zernioRequest,
  ZernioApiError,
  ZernioDeliveryUnconfirmedError,
} from "@/lib/zernio/client";
import type { InstagramContext, ZernioContext } from "./context";
import { isConfirmedSendRejection } from "./delivery-errors";
import { markUnsureSend, registerOwnSend } from "./own-sends";

type Button =
  | { type: "url"; title: string; url: string }
  | { type: "postback"; title: string; payload: string };

async function sendZernioMessage({
  context,
  recipientId,
  commentId,
  postId,
  text,
  buttons,
}: {
  context: ZernioContext;
  recipientId?: string;
  commentId?: string;
  postId?: string;
  text: string;
  buttons?: Button[];
}) {
  const path = commentId
    ? `/inbox/comments/${encodeURIComponent(postId ?? commentId)}/${encodeURIComponent(commentId)}/private-reply`
    : `/inbox/conversations/${encodeURIComponent(recipientId!)}/messages`;
  const body = {
    accountId: context.accountId,
    message: buttons ? text.slice(0, 640) : text,
    ...(buttons ? { buttons } : {}),
  };
  const idempotencyKey = createHash("sha256")
    .update(
      JSON.stringify({
        operationId: context.operationId ?? randomUUID(),
        path,
        body,
      })
    )
    .digest("hex");
  const result = await zernioRequest<{
    messageId?: string;
    data?: { messageId: string };
  }>({
    apiKey: context.apiKey,
    path,
    method: "POST",
    body,
    ...(commentId ? {} : { idempotencyKey }),
  }).catch((error: unknown) => {
    // A send may have succeeded upstream before a network/5xx failure. The
    // service releases idempotency claims on non-2xx, so do not auto-resend.
    if (error instanceof ZernioApiError && error.code >= 500)
      throw new ZernioDeliveryUnconfirmedError();
    throw error;
  });
  const messageId = result?.messageId ?? result?.data?.messageId;
  if (!messageId) throw new ZernioDeliveryUnconfirmedError();
  return {
    message_id: messageId,
    ...(recipientId ? { recipient_id: recipientId } : {}),
  };
}

/**
 * B5: a message through the account's own Meta app, noted in the register of
 * the app's own sends (lib/instagram/own-sends.ts), so its echo is never
 * taken for a reply by hand: Meta's message id once it answered, or, when
 * the outcome is unknown (no confirmed refusal, so it may have gone out),
 * the time the send to `recipientId` started. A private reply names its
 * commenter only when the caller passes them. Best effort: the register
 * never fails or changes the send's own outcome.
 *
 * The start, not the moment the error arrives (S9-C1, R6K2/R6L2): Meta may
 * create the message and answer with an error much later (a send has no
 * client timeout), while the echo carries the time Meta created it.
 */
async function sentByUs<T extends { message_id?: string }>(
  send: () => Promise<T>,
  {
    instagramAccountId,
    recipientId,
  }: { instagramAccountId: string; recipientId?: string | null }
): Promise<T> {
  let result: T;
  const startedAt = Date.now();
  try {
    result = await send();
  } catch (error) {
    if (recipientId && !isConfirmedSendRejection(error)) {
      await markUnsureSend(instagramAccountId, recipientId, startedAt);
    }
    throw error;
  }
  await registerOwnSend(result?.message_id);
  return result;
}

function linkButtons(buttons: meta.LinkButton[]): Button[] {
  return buttons
    .slice(0, 3)
    .map(({ title, url }) => ({ type: "url", title: title.slice(0, 20), url }));
}

export async function sendPrivateReply({
  context,
  instagramAccountId,
  commentId,
  message,
  postId,
  recipientId,
}: {
  context: InstagramContext;
  instagramAccountId: string;
  commentId: string;
  message: string;
  postId?: string;
  /** B5: the commenter, for the register of the app's own sends. */
  recipientId?: string | null;
}) {
  if (context.provider === "META")
    return sentByUs(
      () => meta.sendPrivateReply(context, instagramAccountId, commentId, message),
      { instagramAccountId, recipientId }
    );
  return sendZernioMessage({ context, commentId, postId, text: message });
}

export async function sendPrivateReplyWithButton({
  context,
  instagramAccountId,
  commentId,
  text,
  buttonTitle,
  payload,
  postId,
  recipientId,
}: {
  context: InstagramContext;
  instagramAccountId: string;
  commentId: string;
  text: string;
  buttonTitle: string;
  payload: string;
  postId?: string;
  /** B5: the commenter, for the register of the app's own sends. */
  recipientId?: string | null;
}) {
  if (context.provider === "META")
    return sentByUs(
      () =>
        meta.sendPrivateReplyWithButton(
          context,
          instagramAccountId,
          commentId,
          text,
          buttonTitle,
          payload
        ),
      { instagramAccountId, recipientId }
    );
  return sendZernioMessage({
    context,
    commentId,
    postId,
    text: text,
    buttons: [{ type: "postback", title: buttonTitle.slice(0, 20), payload }],
  });
}

export async function sendDirectMessageWithButton({
  context,
  instagramAccountId,
  userId,
  text,
  buttonTitle,
  payload,
}: {
  context: InstagramContext;
  instagramAccountId: string;
  userId: string;
  text: string;
  buttonTitle: string;
  payload: string;
}) {
  if (context.provider === "META")
    return sentByUs(
      () =>
        meta.sendDirectMessageWithButton(
          context,
          instagramAccountId,
          userId,
          text,
          buttonTitle,
          payload
        ),
      { instagramAccountId, recipientId: userId }
    );
  return sendZernioMessage({
    context,
    recipientId: userId,
    text: text,
    buttons: [{ type: "postback", title: buttonTitle.slice(0, 20), payload }],
  });
}

export async function sendPrivateReplyWithLinkButton({
  context,
  instagramAccountId,
  commentId,
  text,
  buttons,
  postId,
  recipientId,
}: {
  context: InstagramContext;
  instagramAccountId: string;
  commentId: string;
  text: string;
  buttons: meta.LinkButton[];
  postId?: string;
  /** B5: the commenter, for the register of the app's own sends. */
  recipientId?: string | null;
}) {
  if (context.provider === "META")
    return sentByUs(
      () =>
        meta.sendPrivateReplyWithLinkButton(
          context,
          instagramAccountId,
          commentId,
          text,
          buttons
        ),
      { instagramAccountId, recipientId }
    );
  return sendZernioMessage({
    context,
    commentId,
    postId,
    text: text,
    buttons: linkButtons(buttons),
  });
}

export async function sendDirectMessage({
  context,
  instagramAccountId,
  userId,
  message,
}: {
  context: InstagramContext;
  instagramAccountId: string;
  userId: string;
  message: string;
}) {
  if (context.provider === "META")
    return sentByUs(
      () => meta.sendDirectMessage(context, instagramAccountId, userId, message),
      { instagramAccountId, recipientId: userId }
    );
  return sendZernioMessage({ context, recipientId: userId, text: message });
}

export async function sendDirectMessageWithLinkButton({
  context,
  instagramAccountId,
  userId,
  text,
  buttons,
}: {
  context: InstagramContext;
  instagramAccountId: string;
  userId: string;
  text: string;
  buttons: meta.LinkButton[];
}) {
  if (context.provider === "META")
    return sentByUs(
      () =>
        meta.sendDirectMessageWithLinkButton(
          context,
          instagramAccountId,
          userId,
          text,
          buttons
        ),
      { instagramAccountId, recipientId: userId }
    );
  return sendZernioMessage({
    context,
    recipientId: userId,
    text: text,
    buttons: linkButtons(buttons),
  });
}

/**
 * The text of a card where the card itself cannot be sent: the title, then
 * the subtitle on its own line. Shared by the Zernio send below and the
 * fallbacks for a card Meta refuses, so a card reads the same either way.
 */
export function cardFallbackText(card: meta.CardMessage): string {
  return [card.title, card.subtitle].filter(Boolean).join("\n");
}

export async function sendDirectMessageWithCard({
  context,
  instagramAccountId,
  userId,
  card,
}: {
  context: InstagramContext;
  instagramAccountId: string;
  userId: string;
  card: meta.CardMessage;
}) {
  if (context.provider === "META")
    return sentByUs(
      () => meta.sendDirectMessageWithCard(context, instagramAccountId, userId, card),
      { instagramAccountId, recipientId: userId }
    );
  // Zernio messages carry text with url or postback buttons and nothing else,
  // so the card goes out as its text and its button in this one request,
  // without the image.
  return sendZernioMessage({
    context,
    recipientId: userId,
    text: cardFallbackText(card),
    buttons: linkButtons([card.button]),
  });
}

export async function sendCommentReply({
  context,
  commentId,
  message,
  postId,
}: {
  context: InstagramContext;
  commentId: string;
  message: string;
  postId?: string;
}) {
  if (context.provider === "META")
    return meta.sendCommentReply(context, commentId, message);
  const result = await zernioRequest<{ data: { commentId: string } }>({
    apiKey: context.apiKey,
    path: `/inbox/comments/${encodeURIComponent(postId ?? commentId)}`,
    method: "POST",
    body: { accountId: context.accountId, commentId, message },
  }).catch((error: unknown) => {
    if (error instanceof ZernioApiError && error.code >= 500) throw new ZernioDeliveryUnconfirmedError();
    throw error;
  });
  if (!result?.data?.commentId) throw new ZernioDeliveryUnconfirmedError();
  return { id: result.data.commentId };
}
