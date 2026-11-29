/**
 * B5 (Meta submission plan, part B): GET and PUT
 * /api/workspace/conversation-controls. Every member reads the controls in
 * effect and what the form opens with; owners and admins save a validated
 * set, never one whose word is a DM-trigger campaign's keyword; the card
 * says when the running worker does not know the words yet.
 *
 * The session, the database and the reader's language are stand-ins; the
 * worker's heartbeat is in an in-memory Redis.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, mockContext, mockI18n, redis } = vi.hoisted(() => ({
  mockPrisma: {
    automation: { findMany: vi.fn() },
    workspace: { update: vi.fn() },
  },
  mockContext: vi.fn(),
  mockI18n: vi.fn(),
  redis: { current: null as unknown },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({
  getCurrentUserId: vi.fn(),
  getCurrentWorkspaceId: vi.fn(),
}));
// The real role check; only the signed-in context is replaced.
vi.mock("@/lib/workspace-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/workspace-access")>()),
  getCurrentWorkspaceContext: mockContext,
}));
vi.mock("@/lib/i18n/server", () => ({ getI18n: mockI18n }));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => redis.current }));

import { GET, PUT } from "../app/api/workspace/conversation-controls/route";
import {
  builtInControls,
  controlsPrefill,
  type ConversationControls,
} from "../lib/conversation/controls";
import { createI18n } from "../lib/i18n";
import { FakeRedis } from "./helpers/fake-redis";

const WORKSPACE = "workspace_1";

function context(role: "OWNER" | "ADMIN" | "MEMBER", stored: unknown = null) {
  return {
    userId: "user_1",
    workspaceId: WORKSPACE,
    role,
    workspace: { id: WORKSPACE, conversationControls: stored },
  };
}

function put(body: unknown) {
  return PUT(
    new NextRequest("https://dm.example.test/api/workspace/conversation-controls", {
      method: "PUT",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    })
  );
}

async function heartbeat(features: string[]) {
  await (redis.current as FakeRedis).set(
    "health:worker:dm",
    JSON.stringify({ status: "running", worker: "dm", pid: 1, checkedAt: new Date().toISOString(), features }),
    "EX",
    120
  );
}

const saved: ConversationControls = {
  ...controlsPrefill("de"),
  handoff: { ...controlsPrefill("de").handoff, pauseHours: 1 },
};

beforeEach(() => {
  vi.stubEnv("DEFAULT_LOCALE", "de");
  redis.current = new FakeRedis();
  mockContext.mockReset().mockResolvedValue(context("OWNER"));
  mockI18n.mockReset().mockResolvedValue(createI18n("de"));
  mockPrisma.automation.findMany.mockReset().mockResolvedValue([]);
  mockPrisma.workspace.update.mockReset().mockResolvedValue({});
});

describe("GET /api/workspace/conversation-controls", () => {
  it("shows a member the built-in controls and the form's German proposals, without the right to save", async () => {
    mockContext.mockResolvedValue(context("MEMBER"));

    const response = await GET();
    const { data } = await response.json();

    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(data.saved).toBe(false);
    expect(data.canManage).toBe(false);
    expect(data.controls).toEqual(builtInControls("de"));
    expect(data.builtIn).toEqual(controlsPrefill("de"));
    expect(data.controls.ownerReply.mode).toBe("observe");
  });

  it("gives an admin the saved set and the proposals in the reader's language", async () => {
    mockContext.mockResolvedValue(context("ADMIN", saved));
    mockI18n.mockResolvedValue(createI18n("en"));

    const { data } = await (await GET()).json();

    expect(data).toMatchObject({ saved: true, canManage: true, controls: saved });
    expect(data.builtIn).toEqual(controlsPrefill("en"));
  });

  it("says when the running worker does not know the words yet", async () => {
    await heartbeat(["manual-send"]);
    expect((await (await GET()).json()).data.workerReady).toBe(false);

    await heartbeat(["manual-send", "conversation-controls"]);
    expect((await (await GET()).json()).data.workerReady).toBe(true);
  });

  it("needs a session", async () => {
    mockContext.mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
  });
});

describe("PUT /api/workspace/conversation-controls", () => {
  it("saves a valid set for an owner and answers with it", async () => {
    const response = await put(saved);

    expect(response.status).toBe(200);
    expect(mockPrisma.workspace.update).toHaveBeenCalledWith({
      where: { id: WORKSPACE },
      data: { conversationControls: saved },
    });
    expect((await response.json()).data).toMatchObject({ saved: true, controls: saved });
  });

  it("refuses a member", async () => {
    mockContext.mockResolvedValue(context("MEMBER"));

    expect((await put(saved)).status).toBe(403);
    expect(mockPrisma.workspace.update).not.toHaveBeenCalled();
  });

  it("refuses an invalid set and says why", async () => {
    const response = await put({ ...saved, start: { ...saved.start, phrases: ["Stopp"] } });

    expect(response.status).toBe(400);
    expect((await response.json()).issue).toEqual({ code: "phrase_twice", phrase: "Stopp" });
    expect(mockPrisma.workspace.update).not.toHaveBeenCalled();
  });

  it("refuses a word that is a whole keyword of a campaign with the DM trigger on, and names the campaign", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { name: "Guide", keywords: ["GUIDE"] },
      { name: "Hilfe", keywords: ["Mensch!"] },
    ]);

    const response = await put(saved);

    expect(response.status).toBe(400);
    expect((await response.json()).issue).toEqual({ code: "collision", phrase: "mensch", campaign: "Hilfe" });
    expect(mockPrisma.automation.findMany).toHaveBeenCalledWith({
      where: { workspaceId: WORKSPACE, dmTriggerEnabled: true },
      select: { name: true, keywords: true },
      orderBy: { createdAt: "asc" },
    });
    expect(mockPrisma.workspace.update).not.toHaveBeenCalled();
  });

  // B7: nor a reply word of a campaign with the reply word on.
  it("refuses a word that is a reply word of a campaign, and names the campaign", async () => {
    mockPrisma.automation.findMany
      .mockResolvedValueOnce([{ name: "Guide", keywords: ["GUIDE"] }])
      .mockResolvedValueOnce([{ name: "Checkliste", replyWords: ["ja", "Start!"] }]);

    const response = await put(saved);

    expect(response.status).toBe(400);
    expect((await response.json()).issue).toEqual({
      code: "reply_word_collision",
      phrase: "start",
      campaign: "Checkliste",
    });
    expect(mockPrisma.automation.findMany).toHaveBeenLastCalledWith({
      where: { workspaceId: WORKSPACE, replyWordEnabled: true },
      select: { name: true, replyWords: true },
      orderBy: { createdAt: "asc" },
    });
    expect(mockPrisma.workspace.update).not.toHaveBeenCalled();
  });

  it("refuses a body that is not JSON", async () => {
    const response = await PUT(
      new NextRequest("https://dm.example.test/api/workspace/conversation-controls", {
        method: "PUT",
        body: "{",
      })
    );
    expect(response.status).toBe(400);
  });
});
