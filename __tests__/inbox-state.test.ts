/**
 * B5 (Meta submission plan, part B): the Inbox and the state of the people
 * in it. The list says per conversation whether automated messages to the
 * person are paused or stopped (their contact, or an opt-out record from
 * before a reconnect), from the database only and without another request
 * to Meta. A reply sent from the Inbox is the owner's reply by hand: with
 * pausing switched on it pauses the person at once, in observe mode it is
 * only logged, switched off nothing happens, and the send never depends on
 * it.
 *
 * The session and the database are stand-ins, Redis is in memory, and Meta
 * is fetch answered here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, mockWorkspaceId, state } = vi.hoisted(() => ({
  mockPrisma: {
    instagramAccount: { findFirst: vi.fn() },
    contact: { findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    conversationOptOut: { findMany: vi.fn() },
    workspace: { findUnique: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  mockWorkspaceId: vi.fn(),
  state: { redis: null as unknown },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({ getCurrentWorkspaceId: mockWorkspaceId }));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => state.redis }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: () => "local-test-token" }));

import { GET as listConversations, POST as reply } from "../app/api/instagram/conversations/route";
import { controlsPrefill, type ConversationControls } from "../lib/conversation/controls";
import { hashRecipientId } from "../lib/tracking/server";
import { FakeRedis } from "./helpers/fake-redis";

const NOW = Date.parse("2026-11-27T10:00:00.000Z");
const HOUR = 60 * 60_000;
const ACCOUNT = {
  id: "account_1",
  workspaceId: "workspace_1",
  instagramId: "ig_owner",
  username: "studio",
  provider: "META",
  metaLogin: "UNIFIED",
  zernioAccountId: null,
  accessToken: "encrypted",
};
const PEOPLE = ["ig_stopped", "ig_paused", "ig_record", "ig_free"];
let graphCalls: number;

function graph() {
  return vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    graphCalls += 1;
    if (url.pathname.endsWith("/ig_owner/conversations")) {
      return Response.json({
        data: PEOPLE.map((person, index) => ({
          id: `conversation-${index}`,
          updated_time: "2026-11-27T09:00:00+0000",
          participants: { data: [{ id: "ig_owner" }, { id: person, username: `user_${index}` }] },
          messages: { data: [{ id: `m-${index}`, message: "Hallo", from: { id: person } }] },
        })),
      });
    }
    if (url.pathname.endsWith("/ig_owner/messages")) {
      return Response.json({ recipient_id: "ig_free", message_id: "mid_by_hand" });
    }
    throw new Error(`unexpected Graph call ${url.pathname}`);
  });
}

const list = () =>
  listConversations(
    new NextRequest("https://dm.example.test/api/instagram/conversations?instagramAccountId=account_1")
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  state.redis = new FakeRedis();
  graphCalls = 0;
  vi.stubGlobal("fetch", graph());
  mockWorkspaceId.mockResolvedValue("workspace_1");
  mockPrisma.instagramAccount.findFirst.mockResolvedValue(ACCOUNT);
  mockPrisma.contact.findMany.mockResolvedValue([
    {
      id: "contact_stopped",
      igsid: "ig_stopped",
      automationStoppedAt: new Date(NOW - HOUR),
      automationPausedUntil: null,
      automationPauseReason: null,
    },
    {
      id: "contact_paused",
      igsid: "ig_paused",
      automationStoppedAt: null,
      automationPausedUntil: new Date(NOW + 72 * HOUR),
      automationPauseReason: "HUMAN_REQUESTED",
    },
    {
      id: "contact_free",
      igsid: "ig_free",
      automationStoppedAt: null,
      automationPausedUntil: null,
      automationPauseReason: null,
    },
  ]);
  mockPrisma.conversationOptOut.findMany.mockResolvedValue([
    { recipientHash: hashRecipientId("ig_record"), stoppedAt: new Date(NOW - 10 * 24 * HOUR) },
  ]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("POST /api/instagram/conversations: a reply by hand", () => {
  const send = () =>
    reply(
      new NextRequest("https://dm.example.test/api/instagram/conversations", {
        method: "POST",
        body: JSON.stringify({ instagramAccountId: "account_1", recipientId: "ig_free", text: "Klar, gern!" }),
      })
    );
  const saved = (mode: ConversationControls["ownerReply"]["mode"]): ConversationControls => ({
    ...controlsPrefill("de"),
    ownerReply: { mode, pauseHours: 6 },
  });
  const FREE = {
    id: "contact_free",
    username: "user_3",
    lastInteractionAt: new Date(NOW - HOUR),
    automationPausedUntil: null,
    automationPauseReason: null,
    automationStoppedAt: null,
  };
  const events = () =>
    mockPrisma.operationalEvent.create.mock.calls.map(
      ([args]) => (args as { data: { payload: { kind: string } } }).data.payload.kind
    );

  beforeEach(() => {
    mockPrisma.contact.findFirst.mockResolvedValue(FREE);
    mockPrisma.contact.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.operationalEvent.create.mockResolvedValue({});
  });

  it("pauses the person with pausing switched on, and answers how they stand now", async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({ conversationControls: saved("pause") });
    const until = new Date(NOW + 6 * HOUR);
    mockPrisma.contact.findUnique
      .mockResolvedValueOnce({ automationPausedUntil: null, automationPauseReason: null })
      .mockResolvedValueOnce({ automationPausedUntil: until, automationPauseReason: "OWNER_REPLIED", automationStoppedAt: null });

    const response = await send();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.automation).toEqual({ state: "paused", until: until.toISOString(), reason: "OWNER_REPLIED", since: null });
    expect(mockPrisma.contact.updateMany).toHaveBeenCalledWith({
      where: { id: "contact_free", automationPausedUntil: null, automationPauseReason: null },
      data: { automationPausedUntil: until, automationPauseReason: "OWNER_REPLIED" },
    });
    expect(events()).toEqual(["owner-reply-pause"]);
    // The contact is read, never created.
    expect(mockPrisma.contact.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "workspace_1", instagramAccountId: "account_1", igsid: "ig_free" } })
    );
  });

  it("only logs it while pausing is not switched on (nothing saved: observe)", async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({ conversationControls: null });

    const body = await (await send()).json();

    expect(body.success).toBe(true);
    expect(body.automation).toBeNull();
    expect(mockPrisma.contact.updateMany).not.toHaveBeenCalled();
    expect(events()).toEqual(["owner-reply-observed"]);
  });

  it("does nothing when it is switched off or the person has no contact", async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({ conversationControls: saved("off") });
    const off = await (await send()).json();
    expect(off).not.toHaveProperty("automation");
    expect(mockPrisma.contact.findFirst).not.toHaveBeenCalled();

    mockPrisma.workspace.findUnique.mockResolvedValue({ conversationControls: saved("pause") });
    mockPrisma.contact.findFirst.mockResolvedValue(null);
    const nobody = await (await send()).json();
    expect(nobody).not.toHaveProperty("automation");
    expect(mockPrisma.contact.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.operationalEvent.create).not.toHaveBeenCalled();
  });

  it("still answers that the message went out when the pause cannot be written", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockPrisma.workspace.findUnique.mockRejectedValue(new Error("database away"));

    const response = await send();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ success: true, data: { message_id: "mid_by_hand" } });
    expect(body).not.toHaveProperty("automation");
  });
});

describe("GET /api/instagram/conversations and the people's state", () => {
  it("gives each conversation its person's contact and state, from the database only", async () => {
    const response = await list();
    const { data } = await response.json();

    expect(response.status).toBe(200);
    expect(graphCalls).toBe(1);
    expect(
      data.conversations.map((c: { contactId: unknown; automation: unknown }) => [c.contactId, c.automation])
    ).toEqual([
      ["contact_stopped", { state: "stopped", until: null, reason: null, since: new Date(NOW - HOUR).toISOString() }],
      [
        "contact_paused",
        { state: "paused", until: new Date(NOW + 72 * HOUR).toISOString(), reason: "HUMAN_REQUESTED", since: null },
      ],
      // An opt-out record from before a reconnect, without a contact on this account.
      [null, { state: "stopped", until: null, reason: null, since: new Date(NOW - 10 * 24 * HOUR).toISOString() }],
      ["contact_free", null],
    ]);
    expect(mockPrisma.contact.findMany).toHaveBeenCalledWith({
      where: { workspaceId: "workspace_1", instagramAccountId: "account_1", igsid: { in: PEOPLE } },
      select: {
        id: true,
        igsid: true,
        automationPausedUntil: true,
        automationPauseReason: true,
        automationStoppedAt: true,
      },
    });
    expect(mockPrisma.conversationOptOut.findMany).toHaveBeenCalledWith({
      where: {
        workspaceId: "workspace_1",
        businessInstagramId: "ig_owner",
        recipientHash: { in: PEOPLE.map(hashRecipientId) },
      },
      select: { recipientHash: true, stoppedAt: true },
    });
  });

  it("still lists the conversations when the state cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockPrisma.contact.findMany.mockRejectedValue(new Error("database away"));

    const response = await list();
    const { data } = await response.json();

    expect(response.status).toBe(200);
    expect(data.conversations).toHaveLength(PEOPLE.length);
    expect(data.conversations[0]).not.toHaveProperty("automation");
  });
});
