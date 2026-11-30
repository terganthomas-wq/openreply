/**
 * Webhook — Unit Tests
 *
 * Tests signature verification and comment event parsing.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, processWebhook, afterMock, alarmCheck } = vi.hoisted(() => ({
  mockPrisma: { operationalEvent: { create: vi.fn() } },
  processWebhook: vi.fn(),
  afterMock: vi.fn(),
  alarmCheck: vi.fn(),
}));
// The route's database and its processing, for the route tests at the end.
vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/process-webhook", () => ({ processInstagramWebhook: processWebhook }));
// S9-D1: what the route schedules after its answer, never run here.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: afterMock,
}));
vi.mock("@/lib/ops/service-alarm", () => ({ runServiceAlarmCheck: alarmCheck }));

import { POST as webhookRoute } from "../app/api/webhook/route";
import {
  verifyWebhookSignature,
  parseCommentEvents,
  parseMessageEvents,
  parseMessageSenderEvents,
  parseReadEvents,
  parseStandbyMessageEvents,
  parseEchoEvents,
  inboundMessagingAccountIds,
  inboundMessagingKind,
} from "../lib/meta/webhook";
import { createHmac } from "crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

// Mock the environment variable
beforeEach(() => {
  vi.stubEnv("FACEBOOK_APP_SECRET", "test_app_secret_12345");
});

describe("verifyWebhookSignature", () => {
  function createSignature(payload: string, secret: string): string {
    return (
      "sha256=" + createHmac("sha256", secret).update(payload).digest("hex")
    );
  }

  it("should return true for valid signature", () => {
    const payload = '{"test": "data"}';
    const signature = createSignature(payload, "test_app_secret_12345");
    expect(verifyWebhookSignature(payload, signature)).toBe(true);
  });

  it("should return false for invalid signature", () => {
    const payload = '{"test": "data"}';
    const signature = "sha256=invalid_signature_here";
    expect(verifyWebhookSignature(payload, signature)).toBe(false);
  });

  it("should return false for null signature", () => {
    expect(verifyWebhookSignature('{"test": "data"}', null)).toBe(false);
  });

  it("should return false for empty signature", () => {
    expect(verifyWebhookSignature('{"test": "data"}', "")).toBe(false);
  });

  it("should return false when payload is tampered", () => {
    const originalPayload = '{"test": "data"}';
    const signature = createSignature(originalPayload, "test_app_secret_12345");
    const tamperedPayload = '{"test": "tampered"}';
    expect(verifyWebhookSignature(tamperedPayload, signature)).toBe(false);
  });

  it("should return false when signed with wrong secret", () => {
    const payload = '{"test": "data"}';
    const signature = createSignature(payload, "wrong_secret");
    expect(verifyWebhookSignature(payload, signature)).toBe(false);
  });
});

describe("parseCommentEvents", () => {
  it("should parse a valid comment event", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_456",
                text: "I want the LINK!",
                from: {
                  id: "user_789",
                  username: "testuser",
                },
                media: {
                  id: "media_101",
                },
              },
            },
          ],
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      instagramAccountId: "page_123",
      commentId: "comment_456",
      commentText: "I want the LINK!",
      commenterId: "user_789",
      commenterName: "testuser",
      mediaId: "media_101",
    });
  });

  it("keeps the organic post id of a comment left on an ad", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_456",
                text: "Link",
                from: { id: "user_789", username: "testuser" },
                // A boosted post: the comment carries the ad's own media id,
                // while the campaign is bound to the post it was made from.
                media: {
                  id: "ad_media_999",
                  ad_id: "ad_123",
                  original_media_id: "media_101",
                  media_product_type: "AD",
                },
              },
            },
          ],
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(1);
    expect(events[0].mediaId).toBe("ad_media_999");
    expect(events[0].originalMediaId).toBe("media_101");
  });

  it("leaves originalMediaId unset when it repeats the media id", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_456",
                text: "Link",
                from: { id: "user_789", username: "testuser" },
                media: { id: "media_101", original_media_id: "media_101" },
              },
            },
          ],
        },
      ],
    };

    expect(parseCommentEvents(payload)[0].originalMediaId).toBeUndefined();
  });

  it("should ignore non-instagram objects", () => {
    const payload = {
      object: "page",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_456",
                text: "hello",
                from: { id: "user_789", username: "test" },
                media: { id: "media_101" },
              },
            },
          ],
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(0);
  });

  it("should ignore non-comment fields", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "messages",
              value: {
                id: "msg_456",
                text: "hello",
                from: { id: "user_789", username: "test" },
                media: { id: "media_101" },
              },
            },
          ],
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(0);
  });

  it("should handle multiple comment events in one payload", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_1",
                text: "LINK",
                from: { id: "user_1", username: "user1" },
                media: { id: "media_1" },
              },
            },
            {
              field: "comments",
              value: {
                id: "comment_2",
                text: "PRICE",
                from: { id: "user_2", username: "user2" },
                media: { id: "media_1" },
              },
            },
          ],
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(2);
  });

  it("should parse events with empty text so matching can decide later", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_1",
                text: "", // empty text
                from: { id: "user_1", username: "user1" },
                media: { id: "media_1" },
              },
            },
          ],
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(1);
    expect(events[0].commentText).toBe("");
  });

  it("should ignore comments from the connected account itself", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_1",
                text: "LINK",
                from: { id: "page_123", username: "ourbrand" },
                media: { id: "media_1" },
              },
            },
          ],
        },
      ],
    };

    expect(parseCommentEvents(payload)).toHaveLength(0);
  });

  it("should still parse other users' comments alongside a self-comment", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_1",
                text: "LINK",
                from: { id: "page_123", username: "ourbrand" },
                media: { id: "media_1" },
              },
            },
            {
              field: "comments",
              value: {
                id: "comment_2",
                text: "LINK",
                from: { id: "user_2", username: "user2" },
                media: { id: "media_1" },
              },
            },
          ],
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(1);
    expect(events[0].commenterId).toBe("user_2");
  });

  it("should handle entries without changes", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          // no changes field
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(0);
  });
});

describe("parseMessageEvents", () => {
  function messagingPayload(messaging: unknown[]) {
    return {
      object: "instagram",
      entry: [{ id: "ig_456", time: 1234567890, messaging }],
    } as Parameters<typeof parseMessageEvents>[0];
  }

  it("should parse an inbound DM", () => {
    const payload = messagingPayload([
      {
        sender: { id: "user_999" },
        recipient: { id: "ig_456" },
        message: { mid: "mid_abc", text: "send me the LINK please" },
      },
    ]);

    expect(parseMessageEvents(payload)).toEqual([
      {
        instagramAccountId: "ig_456",
        messageId: "mid_abc",
        messageText: "send me the LINK please",
        senderId: "user_999",
      },
    ]);
  });

  it("should ignore echoes of the account's own messages", () => {
    const payload = messagingPayload([
      {
        sender: { id: "ig_456" },
        recipient: { id: "user_999" },
        message: { mid: "mid_abc", text: "here's your link", is_echo: true },
      },
    ]);

    expect(parseMessageEvents(payload)).toHaveLength(0);
  });

  it("should ignore deleted and unsupported messages", () => {
    expect(
      parseMessageEvents(
        messagingPayload([
          {
            sender: { id: "user_999" },
            recipient: { id: "ig_456" },
            message: { mid: "mid_a", text: "link", is_deleted: true },
          },
          {
            sender: { id: "user_999" },
            recipient: { id: "ig_456" },
            message: { mid: "mid_b", text: "link", is_unsupported: true },
          },
        ])
      )
    ).toHaveLength(0);
  });

  it("should ignore attachment-only messages with no text", () => {
    const payload = messagingPayload([
      {
        sender: { id: "user_999" },
        recipient: { id: "ig_456" },
        message: { mid: "mid_abc", attachments: [{ type: "image" }] },
      },
    ]);

    expect(parseMessageEvents(payload)).toHaveLength(0);
  });

  it("should ignore messages the account sent to itself", () => {
    const payload = messagingPayload([
      {
        sender: { id: "ig_456" },
        recipient: { id: "ig_456" },
        message: { mid: "mid_abc", text: "link" },
      },
    ]);

    expect(parseMessageEvents(payload)).toHaveLength(0);
  });

  it("should ignore postback events that carry no message", () => {
    const payload = messagingPayload([
      {
        sender: { id: "user_999" },
        recipient: { id: "ig_456" },
        postback: { mid: "mid_abc", payload: "reveal:auto_1" },
      },
    ]);

    expect(parseMessageEvents(payload)).toHaveLength(0);
  });

  it("should ignore non-instagram payloads", () => {
    expect(
      parseMessageEvents({
        object: "page",
        entry: [
          {
            id: "ig_456",
            time: 1,
            messaging: [
              {
                sender: { id: "user_999" },
                message: { mid: "mid_abc", text: "link" },
              },
            ],
          },
        ],
      })
    ).toHaveLength(0);
  });
});

// B5: a DM in standby, while another app receives the conversation. Only
// its control word counts (a job of its own).
describe("parseStandbyMessageEvents", () => {
  const fromPerson = (message: Record<string, unknown>, sender = "user_999") => ({
    sender: { id: sender },
    recipient: { id: "ig_456" },
    message,
  });
  const payload = (standby: unknown[], messaging: unknown[] = []) =>
    ({
      object: "instagram",
      entry: [{ id: "ig_456", time: 1234567890, messaging, standby }],
    }) as Parameters<typeof parseStandbyMessageEvents>[0];

  it("reports the DMs with text in standby, and only those", () => {
    const events = parseStandbyMessageEvents(
      payload(
        [
          fromPerson({ mid: "mid_stop", text: " Stopp " }),
          fromPerson({ mid: "mid_echo", text: "Hallo", is_echo: true }, "ig_456"),
          fromPerson({ mid: "mid_photo", attachments: [{ type: "image" }] }),
          fromPerson({ mid: "mid_deleted", is_deleted: true }),
          fromPerson({ mid: "mid_redacted", redacted: true }),
          fromPerson({ mid: "mid_own", text: "own" }, "ig_456"),
        ],
        [fromPerson({ mid: "mid_messaging", text: "Stopp" })]
      )
    );

    expect(events).toEqual([
      { instagramAccountId: "ig_456", messageId: "mid_stop", messageText: "Stopp", senderId: "user_999" },
    ]);
  });

  it("leaves standby out of parseMessageEvents, which answers DMs", () => {
    expect(parseMessageEvents(payload([fromPerson({ mid: "mid_stop", text: "Stopp" })]))).toEqual([]);
  });

  it("reports nothing for a payload without standby, or of another object", () => {
    expect(parseStandbyMessageEvents(payload([]))).toEqual([]);
    expect(
      parseStandbyMessageEvents({ object: "page", entry: [] } as Parameters<typeof parseStandbyMessageEvents>[0])
    ).toEqual([]);
  });
});

// B5: the echoes of the account's messages, from which a reply by hand is
// told apart (lib/conversation/owner-reply.ts).
describe("parseEchoEvents", () => {
  // null leaves the recipient or the time out.
  const echo = (message: Record<string, unknown>, recipient: string | null = "user_999", timestamp: number | null = 1_764_244_800_000) => ({
    sender: { id: "ig_456" },
    ...(recipient === null ? {} : { recipient: { id: recipient } }),
    ...(timestamp === null ? {} : { timestamp }),
    message: { is_echo: true, ...message },
  });
  const payload = (messaging: unknown[], standby: unknown[] = []) =>
    ({
      object: "instagram",
      entry: [{ id: "ig_456", time: 1234567890, messaging, standby }],
    }) as Parameters<typeof parseEchoEvents>[0];

  it("reports the account's messages to a person, in messaging and in standby, without their text", () => {
    const events = parseEchoEvents(
      payload(
        [
          echo({ mid: "mid_hand", text: "Hallo, ich schreib dir gleich" }),
          echo({ mid: "mid_app", attachments: [{ type: "template" }], app_id: 123 }),
        ],
        [echo({ mid: "mid_standby", text: "Antwort" }, "user_777", null)]
      )
    );

    expect(events).toEqual([
      { instagramAccountId: "ig_456", recipientId: "user_999", mid: "mid_hand", echoAt: 1_764_244_800_000, appId: null },
      { instagramAccountId: "ig_456", recipientId: "user_999", mid: "mid_app", echoAt: 1_764_244_800_000, appId: "123" },
      { instagramAccountId: "ig_456", recipientId: "user_777", mid: "mid_standby", echoAt: null, appId: null },
    ]);
    expect(JSON.stringify(events)).not.toContain("Hallo");
  });

  it("leaves out an echo without a recipient or a mid, one to the account itself, an unsent one and a person's own DM", () => {
    expect(
      parseEchoEvents(
        payload([
          echo({ mid: "mid_nobody" }, null),
          echo({ text: "no mid" }),
          echo({ mid: "mid_self" }, "ig_456"),
          echo({ mid: "mid_unsent", is_deleted: true }),
          { sender: { id: "user_999" }, recipient: { id: "ig_456" }, message: { mid: "mid_person", text: "Hi" } },
        ])
      )
    ).toEqual([]);
    expect(
      parseEchoEvents({ object: "page", entry: [] } as Parameters<typeof parseEchoEvents>[0])
    ).toEqual([]);
  });

  it("is left out by every parser that answers or records a person", () => {
    const echoes = payload([echo({ mid: "mid_hand", text: "STOPP" })], [echo({ mid: "mid_sb", text: "STOPP" })]);
    expect(parseMessageEvents(echoes)).toEqual([]);
    expect(parseStandbyMessageEvents(echoes)).toEqual([]);
    expect(parseMessageSenderEvents(echoes)).toEqual([]);
  });
});

describe("parseMessageSenderEvents", () => {
  function messagingPayload(messaging: unknown[]) {
    return {
      object: "instagram",
      entry: [{ id: "ig_456", time: 1234567890, messaging }],
    } as Parameters<typeof parseMessageSenderEvents>[0];
  }
  const fromPerson = (message: Record<string, unknown>) => ({
    sender: { id: "user_999" },
    recipient: { id: "ig_456" },
    message,
  });

  it.each(["image", "audio", "video", "like_heart", "ig_reel", "share", "story_mention"])(
    "reports a DM that is only a %s, which parseMessageEvents leaves out",
    (type) => {
      const payload = messagingPayload([
        fromPerson({ mid: "mid_abc", attachments: [{ type }] }),
      ]);

      expect(parseMessageSenderEvents(payload)).toEqual([
        { instagramAccountId: "ig_456", messageId: "mid_abc", senderId: "user_999" },
      ]);
      expect(parseMessageEvents(payload)).toEqual([]);
    }
  );

  it("reports a message the API does not support, with or without text", () => {
    expect(
      parseMessageSenderEvents(
        messagingPayload([
          fromPerson({ mid: "mid_a", is_unsupported: true }),
          fromPerson({ mid: "mid_b", text: "link", is_unsupported: true }),
        ])
      ).map((event) => event.messageId)
    ).toEqual(["mid_a", "mid_b"]);
  });

  // B6: an original that arrived after its deletion is stored without its
  // content (lib/conversation/unsent.ts): nothing answers it or records it.
  it("ignores a message whose content was removed because it was unsent", () => {
    const payload = messagingPayload([fromPerson({ mid: "mid_abc", redacted: true })]);

    expect(parseMessageSenderEvents(payload)).toEqual([]);
    expect(parseMessageEvents(payload)).toEqual([]);
    expect(inboundMessagingAccountIds(payload)).toEqual(["ig_456"]);
  });

  it("leaves a DM with text to parseMessageEvents", () => {
    const payload = messagingPayload([
      fromPerson({ mid: "mid_abc", text: "ja", attachments: [{ type: "image" }] }),
    ]);

    expect(parseMessageSenderEvents(payload)).toEqual([]);
    expect(parseMessageEvents(payload)).toHaveLength(1);
  });

  it("ignores echoes, unsent messages, the account's own DMs and other events", () => {
    expect(
      parseMessageSenderEvents(
        messagingPayload([
          {
            sender: { id: "ig_456" },
            recipient: { id: "user_999" },
            message: { mid: "mid_echo", attachments: [{ type: "image" }], is_echo: true },
          },
          fromPerson({ mid: "mid_deleted", is_deleted: true }),
          {
            sender: { id: "ig_456" },
            recipient: { id: "ig_456" },
            message: { mid: "mid_self", attachments: [{ type: "image" }] },
          },
          fromPerson({ attachments: [{ type: "image" }] }),
          {
            sender: { id: "user_999" },
            recipient: { id: "ig_456" },
            reaction: { mid: "mid_abc", action: "react", emoji: "❤️" },
          },
          { sender: { id: "user_999" }, recipient: { id: "ig_456" }, read: { watermark: 1 } },
        ])
      )
    ).toEqual([]);
    expect(
      parseMessageSenderEvents({
        object: "page",
        entry: [
          {
            id: "ig_456",
            time: 1,
            messaging: [fromPerson({ mid: "mid_abc", attachments: [{ type: "image" }] })],
          },
        ],
      } as Parameters<typeof parseMessageSenderEvents>[0])
    ).toEqual([]);
  });
});

describe("parseReadEvents", () => {
  it("should parse Instagram DM read receipts", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "ig_456",
          time: 1234567890,
          messaging: [
            {
              sender: { id: "commenter_999" },
              recipient: { id: "ig_456" },
              read: { watermark: 1770000000000 },
            },
          ],
        },
      ],
    };

    expect(parseReadEvents(payload)).toEqual([
      {
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        watermark: 1770000000000,
      },
    ]);
  });

  it("should ignore read receipts from the connected account itself", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "ig_456",
          time: 1234567890,
          messaging: [
            {
              sender: { id: "ig_456" },
              recipient: { id: "ig_456" },
              read: { watermark: 1770000000000 },
            },
          ],
        },
      ],
    };

    expect(parseReadEvents(payload)).toHaveLength(0);
  });
});

describe("a bare reaction to a message", () => {
  // The handbook's read-fallback line (deploy/README.de.md, "Testen und
  // Eigenheiten") says a reaction does not count as writing. The webhook does
  // take one in: it counts for the messaging silence check (A2).
  const reaction = {
    sender: { id: "user_999" },
    recipient: { id: "ig_456" },
    reaction: { mid: "mid_abc", action: "react", emoji: "❤️" },
  };
  const payload = {
    object: "instagram",
    entry: [{ id: "ig_456", time: 1234567890, messaging: [reaction] }],
  } as Parameters<typeof parseMessageEvents>[0];

  it("arrives, but no DM job comes of it, so it stamps no messaging window", () => {
    expect(inboundMessagingKind(reaction, "ig_456")).toBe("reaction");
    expect(inboundMessagingAccountIds(payload)).toEqual(["ig_456"]);
    expect(parseMessageEvents(payload)).toEqual([]);
    expect(parseMessageSenderEvents(payload)).toEqual([]);
  });

  it("is described that way in the handbook, which does not claim the tool never gets one", () => {
    const handbook = readFileSync(path.join(__dirname, "..", "deploy", "README.de.md"), "utf8");
    const start = handbook.indexOf("- Liest jemand die erste DM nur");
    expect(start).toBeGreaterThan(-1);
    const fallbackLine = handbook.slice(start, handbook.indexOf("\n- ", start)).replace(/\s+/g, " ");
    expect(fallbackLine).toContain(
      "Eine bloße Reaktion auf eine Nachricht zählt nicht als Schreiben: Für das Tool öffnet sie das Fenster nicht."
    );
    const neverGetsOne = /Reaktion[^.]*bekommt das Tool nicht/.test(handbook.replace(/\s+/g, " "));
    expect(neverGetsOne, "the handbook says the tool never gets a reaction").toBe(false);
  });
});

describe("the webhook route", () => {
  // A follower's DM, as Meta would deliver it.
  const body = JSON.stringify({
    object: "instagram",
    entry: [
      {
        id: "ig_456",
        time: 1234567890,
        messaging: [
          {
            sender: { id: "person_789" },
            recipient: { id: "ig_456" },
            message: { mid: "mid_secret", text: "LINK bitte, das ist privat" },
          },
        ],
      },
    ],
  });
  const sign = (raw: string, secret = "test_app_secret_12345") =>
    "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
  const post = (raw: string, signature: string | null) =>
    webhookRoute(
      new NextRequest("https://app.example.test/api/webhook", {
        method: "POST",
        body: raw,
        headers: signature ? { "x-hub-signature-256": signature } : {},
      })
    );

  beforeEach(() => {
    mockPrisma.operationalEvent.create.mockReset().mockResolvedValue({});
    processWebhook.mockReset().mockResolvedValue(undefined);
    afterMock.mockReset();
    alarmCheck.mockReset();
  });

  it.each([
    ["a signature from another secret", sign(body, "wrong_secret"), true],
    ["no signature", null, false],
  ])("answers %s with 401 and keeps nothing of the body (S9-B3)", async (_case, signature, hadHeader) => {
    const response = await post(body, signature);

    expect(response.status).toBe(401);
    expect(processWebhook).not.toHaveBeenCalled();
    // S9-D1: no service alarm check for a delivery that is not Meta's.
    expect(afterMock).not.toHaveBeenCalled();
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(1);
    const [{ data }] = mockPrisma.operationalEvent.create.mock.calls[0];
    expect(data).toEqual({
      source: "SYSTEM",
      level: "WARNING",
      message: "Webhook signature verification failed",
      payload: { hadSignatureHeader: hadHeader, bodyLength: body.length },
    });
    const written = JSON.stringify(data);
    for (const piece of ["LINK", "privat", "person_789", "mid_secret", "messaging", "instagram"]) {
      expect(written, piece).not.toContain(piece);
    }
  });

  it("still answers 401 when the event cannot be written", async () => {
    mockPrisma.operationalEvent.create.mockRejectedValue(new Error("database away"));
    expect((await post(body, sign(body, "wrong_secret"))).status).toBe(401);
  });

  it("processes a delivery with a valid signature and writes no warning", async () => {
    const response = await post(body, sign(body));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });
    expect(processWebhook).toHaveBeenCalledWith({ payload: JSON.parse(body), provider: "META" });
    expect(mockPrisma.operationalEvent.create).not.toHaveBeenCalled();
  });

  it("schedules the service alarm check after the answer, only for a valid signature (S9-D1)", async () => {
    const response = await post(body, sign(body));

    expect(afterMock).toHaveBeenCalledTimes(1);
    expect(afterMock).toHaveBeenCalledWith(alarmCheck);
    // Scheduled, not run: the answer never waits for it.
    expect(alarmCheck).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });
  });

  it("answers as before when the check cannot be scheduled or the processing fails", async () => {
    afterMock.mockImplementation(() => {
      throw new Error("`after` was called outside a request scope");
    });
    const response = await post(body, sign(body));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });

    afterMock.mockReset();
    processWebhook.mockRejectedValueOnce(new Error("Redis down"));
    const failed = await post(body, sign(body));
    expect(failed.status).toBe(500);
    await expect(failed.json()).resolves.toEqual({ success: false, error: "Webhook processing failed" });
    expect(afterMock).toHaveBeenCalledTimes(1);
  });
});
