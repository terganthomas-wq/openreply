/**
 * Creating campaigns outside the editor (R14).
 *
 * createCampaign is the dashboard's create route without its HTTP envelope,
 * so the service API (POST /api/v1/campaigns, MCP create_campaign) stores a
 * campaign exactly as the editor does. campaignDefaultsFor gives such a
 * campaign the texts and switches a new campaign opens with in the editor.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "../app/generated/prisma/client";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    automation: { create: vi.fn() },
    instagramAccount: { findFirst: vi.fn() },
    workspace: { findUnique: vi.fn(), updateMany: vi.fn() },
    offer: { count: vi.fn(), findFirst: vi.fn() },
  },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

vi.mock("@/lib/auth", () => ({ getCurrentWorkspaceId: vi.fn() }));

vi.mock("@/lib/workspace-access", () => ({
  canManageWorkspace: () => true,
  getCurrentWorkspaceContext: vi.fn(async () => ({
    workspaceId: "workspace_123",
    role: "OWNER",
  })),
}));

import { POST } from "../app/api/automations/route";
import { campaignDefaultsFor, createCampaign } from "../lib/campaigns/create";
import {
  builtInMessageDefaults,
  parseMessageDefaults,
  type MessageDefaults,
} from "../lib/campaigns/message-defaults";
import {
  createAutomationSchema,
  FOLLOW_PROMPT_RULE_MESSAGE,
  isWebLink,
  LINK_TEXT_RULE_MESSAGE,
  OFFER_DELAY_MESSAGE,
  updateAutomationSchema,
} from "../lib/campaigns/schema";
import {
  LINK_AS_TEXT_LENGTH_RULE_MESSAGE,
  REPLY_WORD_CONTROL_RULE_MESSAGE,
  REPLY_WORD_HINT_RULE_MESSAGE,
  REPLY_WORD_OPENING_RULE_MESSAGE,
  REPLY_WORDS_RULE_MESSAGE,
} from "../lib/conversation/reply-word";

const german = builtInMessageDefaults("de") as MessageDefaults;

// A Weg-2 campaign with every kind of field the mapping treats specially.
const body = {
  name: "Guide drop",
  goal: "Grow the newsletter",
  instagramAccountId: "account_123",
  postId: "media_1",
  postUrl: "https://www.instagram.com/reel/abc/",
  keywords: ["GUIDE", "Guid"],
  dmMessage: "Here is your guide {link}",
  trackedDestinationUrl: "https://docs.google.com/document/d/abc/edit?usp=sharing",
  secondaryDestinationUrl: "https://example.com/second",
  secondaryButtonLabel: "Second",
  linkButtonLabel: "Jetzt öffnen",
  openingDmEnabled: true,
  openingDmMessage: "Want it?",
  openingDmButtonLabel: "Ja, schick sie mir",
  requireFollow: true,
  followPromptMessage: "Follow first",
  followPromptButtonLabel: "Erledigt 👍",
  followPromptRetryMessage: "Still not?",
  followPromptRetryButtonLabel: "Erledigt 👍",
  followUpEnabled: true,
  followUpMessage: "Enjoy",
  followUpDelayMinutes: 5,
  publicReplyEnabled: true,
  publicReplyMessages: [" Check your DMs ", "", "Sent!"],
  ignoreQuestionComments: false,
  deliveryTag: "  [LM] Guide sent ",
  offersEnabled: true,
  offerIds: ["offer_2", "offer_1", "offer_2"],
  isActive: false,
  wholeWordMatch: false,
  dmTriggerEnabled: true,
};

// What the create route wrote for this body before createCampaign existed
// (slugs are random and checked by type).
const expectedRow = {
  name: "Guide drop",
  goal: "Grow the newsletter",
  postId: "media_1",
  postUrl: "https://www.instagram.com/reel/abc/",
  pendingNextReel: false,
  matchAnyPost: false,
  keywords: ["GUIDE", "Guid"],
  matchAnyWord: false,
  dmTriggerEnabled: true,
  dmMessage: "Here is your guide {link}",
  openingDmEnabled: true,
  openingDmMessage: "Want it?",
  openingDmButtonLabel: "Ja, schick sie mir",
  linkButtonLabel: "Jetzt öffnen",
  requireFollow: true,
  followPromptMessage: "Follow first",
  followPromptButtonLabel: "Erledigt 👍",
  followPromptRetryMessage: "Still not?",
  followPromptRetryButtonLabel: "Erledigt 👍",
  followUpEnabled: true,
  followUpMessage: "Enjoy",
  followUpDelayMinutes: 5,
  publicReplyEnabled: true,
  publicReplyMessages: ["Check your DMs", "Sent!"],
  publicReplyMessage: "Check your DMs",
  isActive: false,
  wholeWordMatch: false,
  ignoreQuestionComments: false,
  deliveryTag: "[LM] Guide sent",
  offersEnabled: true,
  offerIds: ["offer_2", "offer_1"],
  // The body leaves it out: the offer starts right after the link.
  offerDelayHours: 0,
  // B7: off unless the body asks for it.
  replyWordEnabled: false,
  replyWords: [],
  replyWordHint: null,
  linkAsTextEnabled: false,
  workspaceId: "workspace_123",
  instagramAccountId: "account_123",
  reportShareSlug: expect.any(String),
  trackedLinks: {
    create: [
      {
        workspaceId: "workspace_123",
        slug: expect.any(String),
        label: "Primary campaign link",
        destinationUrl: "https://docs.google.com/document/d/abc/edit?usp=sharing",
        position: 0,
      },
      {
        workspaceId: "workspace_123",
        slug: expect.any(String),
        label: "Second",
        destinationUrl: "https://example.com/second",
        position: 1,
      },
    ],
  },
};

function postRequest(payload: unknown) {
  return new NextRequest("https://example.com/api/automations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

const parse = (payload: unknown) => createAutomationSchema.parse(payload);

// The arguments of a create call, slugs aside: they are random.
function createArgs(call: number) {
  const args = mockPrisma.automation.create.mock.calls[call][0];
  return JSON.parse(
    JSON.stringify(args, (key, value) =>
      key === "slug" || key === "reportShareSlug" ? typeof value : value
    )
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.workspace.findUnique.mockResolvedValue({ id: "workspace_123" });
  mockPrisma.instagramAccount.findFirst.mockResolvedValue({ id: "account_123" });
  mockPrisma.automation.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => ({
      id: "automation_new",
      ...data,
      trackedLinks: [{ id: "link_1", slug: "abc" }],
    })
  );
  // Every requested offer exists unless a test says otherwise.
  mockPrisma.offer.count.mockImplementation(
    async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.length
  );
});

afterEach(() => vi.unstubAllEnvs());

describe("createCampaign", () => {
  it("writes the row the create route wrote before for a representative body", async () => {
    const result = await createCampaign("workspace_123", parse(body));

    expect(result.ok).toBe(true);
    expect(mockPrisma.automation.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.automation.create).toHaveBeenCalledWith({
      data: expectedRow,
      include: { trackedLinks: true },
    });
    expect(mockPrisma.instagramAccount.findFirst).toHaveBeenCalledWith({
      where: { id: "account_123", workspaceId: "workspace_123" },
      select: { id: true },
    });
    expect(mockPrisma.offer.count).toHaveBeenCalledWith({
      where: {
        workspaceId: "workspace_123",
        id: { in: ["offer_2", "offer_1"] },
        archivedAt: null,
      },
    });
  });

  it("is what the dashboard's create route stores, answered with 201 and the stored campaign", async () => {
    const response = await POST(postRequest(body));
    await createCampaign("workspace_123", parse(body));

    expect(response.status).toBe(201);
    expect(createArgs(0)).toEqual(createArgs(1));
    const created = await mockPrisma.automation.create.mock.results[0].value;
    expect(await response.json()).toEqual({
      success: true,
      data: JSON.parse(JSON.stringify(created)),
    });
  });

  it("uses the most recently connected account when none or all is named", async () => {
    for (const instagramAccountId of [undefined, "all"]) {
      mockPrisma.instagramAccount.findFirst.mockClear();
      await createCampaign(
        "workspace_123",
        parse({ ...body, instagramAccountId })
      );
      expect(mockPrisma.instagramAccount.findFirst).toHaveBeenCalledWith({
        where: { workspaceId: "workspace_123" },
        orderBy: { connectedAt: "desc" },
        select: { id: true },
      });
    }
  });

  it.each([
    ["the workspace is gone", { workspace: null, account: null, offers: 0 }, 404, "Workspace not found"],
    ["no account is connected", { workspace: {}, account: null, offers: 0 }, 400, "Connect Instagram before creating campaigns"],
    ["an offer is unknown", { workspace: {}, account: { id: "account_123" }, offers: 1 }, 400, "Unknown offer"],
  ])("stores nothing when %s", async (_case, found, status, error) => {
    mockPrisma.workspace.findUnique.mockResolvedValue(found.workspace);
    mockPrisma.instagramAccount.findFirst.mockResolvedValue(found.account);
    mockPrisma.offer.count.mockResolvedValue(found.offers);

    expect(await createCampaign("workspace_123", parse(body))).toEqual({
      ok: false,
      status,
      error,
    });

    const response = await POST(postRequest(body));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ success: false, error });
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("checks no offers when the campaign uses the default order", async () => {
    await createCampaign("workspace_123", parse({ ...body, offerIds: [] }));

    expect(mockPrisma.offer.count).not.toHaveBeenCalled();
    expect(mockPrisma.automation.create.mock.calls[0][0].data.offerIds).toEqual([]);
  });

  it.each([0, 22])("stores when the offer starts: %i hours after the link", async (hours) => {
    const result = await createCampaign(
      "workspace_123",
      parse({ ...body, offerDelayHours: hours })
    );

    expect(result.ok).toBe(true);
    expect(mockPrisma.automation.create.mock.calls[0][0].data.offerDelayHours).toBe(hours);
  });
});

// G1: an offer starts right after the link (0) or 22 hours later (22).
// Every way a campaign is created or changed takes only these two.
describe("offerDelayHours", () => {
  it.each([1, 5, 21, 23, 24, 48, -22, 22.5, "22", "0", null, true])(
    "refuses %j as a field error",
    (hours) => {
      for (const schema of [createAutomationSchema, updateAutomationSchema]) {
        const parsed = schema.safeParse({ ...body, offerDelayHours: hours });
        expect(parsed.success).toBe(false);
        expect(parsed.error?.flatten().fieldErrors).toEqual({
          offerDelayHours: [OFFER_DELAY_MESSAGE],
        });
      }
    }
  );

  it("names both values in its message", () => {
    expect(OFFER_DELAY_MESSAGE).toContain("0");
    expect(OFFER_DELAY_MESSAGE).toContain("22");
  });

  it("defaults to 0 on create and leaves a stored value alone on update", () => {
    expect(parse(body).offerDelayHours).toBe(0);
    expect(updateAutomationSchema.parse({ isActive: false })).toEqual({ isActive: false });
    expect(updateAutomationSchema.parse({ offerDelayHours: 22 })).toEqual({ offerDelayHours: 22 });
  });

  it("is answered as the field in the dashboard's create route", async () => {
    const response = await POST(postRequest({ ...body, offerDelayHours: 12 }));

    expect(response.status).toBe(400);
    expect((await response.json()).details.fieldErrors).toEqual({
      offerDelayHours: [OFFER_DELAY_MESSAGE],
    });
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  // It is not among the workspace's default texts: a campaign made without
  // the editor starts its offer right after the link, as one made in it.
  it("is 0 for a campaign made from the workspace's defaults", async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: german });
    mockPrisma.offer.findFirst.mockResolvedValue({ id: "offer_1" });

    const defaults = await campaignDefaultsFor("workspace_123");
    expect(defaults).not.toHaveProperty("offerDelayHours");
    const parsed = createAutomationSchema.strict().parse({
      ...defaults,
      isActive: false,
      name: "Prompt reel",
      keywords: ["Prompt"],
      postId: "media_1",
      trackedDestinationUrl: "https://drive.google.com/file/d/abc/view",
    });
    expect(parsed.offerDelayHours).toBe(0);

    mockPrisma.workspace.findUnique.mockResolvedValue({ id: "workspace_123" });
    await createCampaign("workspace_123", parsed);
    expect(mockPrisma.automation.create.mock.calls[0][0].data.offerDelayHours).toBe(0);
  });
});

describe("campaignDefaultsFor", () => {
  it("gives the campaign section of the stored defaults while an active offer exists", async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: german });
    mockPrisma.offer.findFirst.mockResolvedValue({ id: "offer_1" });

    expect(await campaignDefaultsFor("workspace_123")).toEqual(german.campaign);
    expect(mockPrisma.workspace.findUnique).toHaveBeenCalledWith({
      where: { id: "workspace_123" },
      select: { messageDefaults: true },
    });
    expect(mockPrisma.offer.findFirst).toHaveBeenCalledWith({
      where: { workspaceId: "workspace_123", isActive: true, archivedAt: null },
      select: { id: true },
    });
    expect(mockPrisma.workspace.updateMany).not.toHaveBeenCalled();
  });

  it("switches offers off while the workspace has no active offer", async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: german });
    mockPrisma.offer.findFirst.mockResolvedValue(null);

    expect(await campaignDefaultsFor("workspace_123")).toEqual({
      ...german.campaign,
      offersEnabled: false,
    });
    // The stored defaults keep their switch.
    expect(german.campaign.offersEnabled).toBe(true);
  });

  it("asks for no offer when the defaults leave offers off", async () => {
    const saved = { ...german, campaign: { ...german.campaign, offersEnabled: false } };
    mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: saved });

    expect(await campaignDefaultsFor("workspace_123")).toEqual(saved.campaign);
    expect(mockPrisma.offer.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ["switch the opening DM off", { openingDmEnabled: false }],
    ["leave the opening DM without a text", { openingDmMessage: "" }],
    ["leave the opening DM without a button", { openingDmButtonLabel: "" }],
  ])("switches offers off when the defaults %s (R11)", async (_case, opening) => {
    const saved = { ...german, campaign: { ...german.campaign, ...opening } };
    mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: saved });
    mockPrisma.offer.findFirst.mockResolvedValue({ id: "offer_1" });

    expect(await campaignDefaultsFor("workspace_123")).toEqual({
      ...saved.campaign,
      offersEnabled: false,
    });
    // The rule decides before any offer is looked up.
    expect(mockPrisma.offer.findFirst).not.toHaveBeenCalled();
  });

  it("gives defaults without the opening DM that a minimal create accepts", async () => {
    // Saved by "Save these texts as defaults" with the opening DM off, while
    // the German seed's offer switch stayed on.
    const saved = { ...german, campaign: { ...german.campaign, openingDmEnabled: false } };
    mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: saved });
    mockPrisma.offer.findFirst.mockResolvedValue({ id: "offer_1" });

    const minimal = {
      ...(await campaignDefaultsFor("workspace_123")),
      isActive: false,
      name: "Prompt reel",
      keywords: ["Prompt"],
      postId: "media_1",
      trackedDestinationUrl: "https://drive.google.com/file/d/abc/view",
    };
    const parsed = createAutomationSchema.strict().safeParse(minimal);

    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({ openingDmEnabled: false, offersEnabled: false });
  });

  it("seeds the installation language's built-in set once into an empty column", async () => {
    vi.stubEnv("DEFAULT_LOCALE", "de");
    mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: null });
    mockPrisma.workspace.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.offer.findFirst.mockResolvedValue({ id: "offer_1" });

    expect(await campaignDefaultsFor("workspace_123")).toEqual(german.campaign);
    expect(mockPrisma.workspace.updateMany).toHaveBeenCalledWith({
      where: { id: "workspace_123", messageDefaults: { equals: Prisma.DbNull } },
      data: { messageDefaults: german },
    });
    expect(
      mockPrisma.workspace.updateMany.mock.calls[0][0].where.messageDefaults.equals
    ).toBe(Prisma.DbNull);
  });

  it("takes defaults saved meanwhile over the built-in set", async () => {
    vi.stubEnv("DEFAULT_LOCALE", "de");
    const saved = {
      ...german,
      campaign: { ...german.campaign, dmMessage: "Hier ist dein Link 👇", offersEnabled: false },
    };
    mockPrisma.workspace.findUnique
      .mockResolvedValueOnce({ messageDefaults: null })
      .mockResolvedValueOnce({ messageDefaults: saved });
    mockPrisma.workspace.updateMany.mockResolvedValue({ count: 0 });

    expect(await campaignDefaultsFor("workspace_123")).toEqual(saved.campaign);
  });

  it("uses the built-in set without replacing stored defaults it cannot read", async () => {
    vi.stubEnv("DEFAULT_LOCALE", "de");
    const unreadable = { version: 99 };
    mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: unreadable });
    // The column holds JSON, so the NULL-only write takes nothing.
    mockPrisma.workspace.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.offer.findFirst.mockResolvedValue({ id: "offer_1" });

    expect(await campaignDefaultsFor("workspace_123")).toEqual(german.campaign);
  });

  it.each(["pt-BR", "ru", "zh-TW"])(
    "gives nothing and writes nothing in a language without a built-in set (%s)",
    async (locale) => {
      vi.stubEnv("DEFAULT_LOCALE", locale);
      mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: null });

      expect(await campaignDefaultsFor("workspace_123")).toEqual({});
      expect(mockPrisma.workspace.updateMany).not.toHaveBeenCalled();
    }
  );

  // B2: English has a built-in set (the app review's demo workspace), and an
  // unset DEFAULT_LOCALE means English.
  it.each([undefined, "en"])(
    "seeds the English set where the installation's language is English (%s)",
    async (locale) => {
      vi.stubEnv("DEFAULT_LOCALE", locale);
      const english = builtInMessageDefaults("en") as MessageDefaults;
      mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: null });
      mockPrisma.workspace.updateMany.mockResolvedValue({ count: 1 });

      const defaults = await campaignDefaultsFor("workspace_123");

      expect(defaults).toMatchObject({
        openingDmEnabled: true,
        requireFollow: false,
        offersEnabled: false,
        dmMessage: english.campaign.dmMessage,
      });
      expect(mockPrisma.workspace.updateMany).toHaveBeenCalledWith({
        where: { id: "workspace_123", messageDefaults: { equals: Prisma.DbNull } },
        data: { messageDefaults: english },
      });
    }
  );

  it("gives nothing for a workspace that does not exist", async () => {
    vi.stubEnv("DEFAULT_LOCALE", "de");
    mockPrisma.workspace.findUnique.mockResolvedValue(null);

    expect(await campaignDefaultsFor("workspace_gone")).toEqual({});
    expect(mockPrisma.workspace.updateMany).not.toHaveBeenCalled();
  });
});

// B9: a campaign brings its own follow request and words for its link DM,
// so the worker never needs a built-in text (lib/campaigns/fallback-texts.ts).
describe("the texts a new campaign needs", () => {
  it.each([
    ["no follow request text", { followPromptMessage: "" }, "followPromptMessage"],
    ["a follow request of spaces", { followPromptMessage: "  \n " }, "followPromptMessage"],
    ["no follow request at all", { followPromptMessage: null, followPromptButtonLabel: null }, "followPromptMessage"],
    ["no button label", { followPromptButtonLabel: "" }, "followPromptButtonLabel"],
    ["a button label of spaces", { followPromptButtonLabel: "   " }, "followPromptButtonLabel"],
  ])("refuses a follow-gated campaign with %s", (_case, fields, field) => {
    const parsed = createAutomationSchema.safeParse({ ...body, ...fields });

    expect(parsed.success).toBe(false);
    expect(parsed.error?.flatten().fieldErrors).toEqual({
      [field]: [FOLLOW_PROMPT_RULE_MESSAGE],
    });
  });

  it("takes a campaign without the follow gate and without its texts", () => {
    const parsed = createAutomationSchema.safeParse({
      ...body,
      requireFollow: false,
      followPromptMessage: "",
      followPromptButtonLabel: null,
    });

    expect(parsed.success).toBe(true);
  });

  it.each(["{link}", " {LINK} ", "{link}\n", "{link} {link}"])(
    "refuses the link DM %j, which is only the link",
    (dmMessage) => {
      const parsed = createAutomationSchema.safeParse({ ...body, dmMessage });

      expect(parsed.error?.flatten().fieldErrors).toEqual({
        dmMessage: [LINK_TEXT_RULE_MESSAGE],
      });
    }
  );

  it.each(["Here is your guide {link}", "{link} 👈", "Hi {username}, {link}", "No link here"])(
    "takes the link DM %j",
    (dmMessage) => {
      expect(createAutomationSchema.safeParse({ ...body, dmMessage }).success).toBe(true);
    }
  );

  it("leaves an empty DM text to the length check alone", () => {
    const parsed = createAutomationSchema.safeParse({ ...body, dmMessage: "" });

    expect(parsed.error?.flatten().fieldErrors.dmMessage).toHaveLength(1);
    expect(parsed.error?.flatten().fieldErrors.dmMessage?.[0]).not.toBe(LINK_TEXT_RULE_MESSAGE);
  });

  it("is answered as the field in the dashboard's create route, which stores nothing", async () => {
    for (const [fields, field, message] of [
      [{ followPromptButtonLabel: "" }, "followPromptButtonLabel", FOLLOW_PROMPT_RULE_MESSAGE],
      [{ dmMessage: "{link}" }, "dmMessage", LINK_TEXT_RULE_MESSAGE],
    ] as const) {
      const response = await POST(postRequest({ ...body, ...fields }));

      expect(response.status).toBe(400);
      expect((await response.json()).details.fieldErrors).toEqual({ [field]: [message] });
    }
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("refuses a campaign made without the editor from defaults that switch the follow gate on without its texts", async () => {
    const saved = {
      ...german,
      campaign: { ...german.campaign, followPromptMessage: "", offersEnabled: false },
    };
    mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: saved });

    const parsed = createAutomationSchema.strict().safeParse({
      ...(await campaignDefaultsFor("workspace_123")),
      isActive: false,
      name: "Prompt reel",
      keywords: ["Prompt"],
      postId: "media_1",
      trackedDestinationUrl: "https://drive.google.com/file/d/abc/view",
    });

    expect(parsed.error?.flatten().fieldErrors).toEqual({
      followPromptMessage: [FOLLOW_PROMPT_RULE_MESSAGE],
    });
  });
});

// B7 (Meta submission plan, part B): a typed reply word in place of the
// opening DM's button, and the link DM's links as text.
describe("the reply word and the links as text", () => {
  const minimal = {
    name: "Guide drop",
    matchAnyPost: true,
    keywords: ["GUIDE"],
    dmMessage: "Here is your guide {link}",
    trackedDestinationUrl: "https://example.com/guide",
  };
  const withWord = {
    ...minimal,
    openingDmEnabled: true,
    openingDmMessage: "Want the guide? Tap the button.",
    openingDmButtonLabel: "Yes please",
    replyWordEnabled: true,
    replyWords: [" yes ", "YES PLEASE"],
    replyWordHint: '  No button? Just reply "YES".  ',
  };
  const fieldErrorsOf = (payload: unknown) =>
    createAutomationSchema.safeParse(payload).error?.flatten().fieldErrors;

  it("are off unless the body asks, and the row says so", async () => {
    expect(parse(minimal)).toMatchObject({
      replyWordEnabled: false,
      replyWords: [],
      linkAsTextEnabled: false,
    });

    await createCampaign("workspace_123", parse(minimal));

    expect(mockPrisma.automation.create.mock.calls[0][0].data).toMatchObject({
      replyWordEnabled: false,
      replyWords: [],
      replyWordHint: null,
      linkAsTextEnabled: false,
    });
  });

  it("stores the words trimmed and the hint, with the links as text", async () => {
    await createCampaign("workspace_123", parse({ ...withWord, linkAsTextEnabled: true }));

    expect(mockPrisma.automation.create.mock.calls[0][0].data).toMatchObject({
      replyWordEnabled: true,
      replyWords: ["yes", "YES PLEASE"],
      replyWordHint: 'No button? Just reply "YES".',
      linkAsTextEnabled: true,
    });
  });

  it("keeps no words or hint for a reply word switched off", async () => {
    await createCampaign("workspace_123", parse({ ...withWord, replyWordEnabled: false }));

    expect(mockPrisma.automation.create.mock.calls[0][0].data).toMatchObject({
      replyWordEnabled: false,
      replyWords: [],
      replyWordHint: null,
    });
  });

  it.each([
    ["without the opening DM", { openingDmEnabled: false }, { replyWordEnabled: [REPLY_WORD_OPENING_RULE_MESSAGE] }],
    ["without words", { replyWords: [] }, { replyWords: [REPLY_WORDS_RULE_MESSAGE] }],
    ["with six words", { replyWords: ["a", "b", "c", "d", "e", "f"] }, { replyWords: [REPLY_WORDS_RULE_MESSAGE] }],
    ["with a word twice", { replyWords: ["yes", "YES!"] }, { replyWords: [REPLY_WORDS_RULE_MESSAGE] }],
    ["with a word over 30 characters", { replyWords: ["y".repeat(31)] }, { replyWords: [REPLY_WORDS_RULE_MESSAGE] }],
    ["with a hint that names no word", { replyWordHint: "Just reply below" }, { replyWordHint: [REPLY_WORD_HINT_RULE_MESSAGE] }],
    [
      "with an opening DM and hint too long together",
      { openingDmMessage: "x".repeat(620) },
      { replyWordHint: ["Opening DM and hint together are too long (640 characters)"] },
    ],
  ])("refuses a reply word %s, naming the field", (_case, change, errors) => {
    expect(fieldErrorsOf({ ...withWord, ...change })).toEqual(errors);
  });

  it("takes a hint left empty when the opening DM names the word", () => {
    expect(
      createAutomationSchema.safeParse({
        ...withWord,
        openingDmMessage: "Want the guide? Tap the button or reply YES.",
        replyWordHint: "",
      }).success
    ).toBe(true);
  });

  it("refuses links as text that would push a link past the 640 units of a button message", () => {
    // {link} becomes the first link (80), the second gets a line (81).
    const words = "x".repeat(640 - 80 - 81 + 1);
    expect(
      fieldErrorsOf({
        ...minimal,
        dmMessage: `${words}{link}`,
        secondaryDestinationUrl: "https://example.com/second",
        linkAsTextEnabled: true,
      })
    ).toEqual({ dmMessage: [LINK_AS_TEXT_LENGTH_RULE_MESSAGE] });
    // One link less, and it fits.
    expect(
      createAutomationSchema.safeParse({ ...minimal, dmMessage: `${words}{link}`, linkAsTextEnabled: true })
        .success
    ).toBe(true);
    // Switched off, the same text is fine.
    expect(
      createAutomationSchema.safeParse({
        ...minimal,
        dmMessage: `${words}{link}`,
        secondaryDestinationUrl: "https://example.com/second",
      }).success
    ).toBe(true);
  });

  it("refuses a reply word that is a stop word of the workspace, naming it, and stores nothing", async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({ id: "workspace_123", conversationControls: null });

    const result = await createCampaign(
      "workspace_123",
      parse({ ...withWord, replyWords: ["yes", "Stop!"], replyWordHint: 'Reply "YES".' })
    );

    expect(result).toEqual({
      ok: false,
      status: 400,
      error: "A reply word must not be a hand-off, stop or start word: “Stop!”",
      fieldErrors: { replyWords: [REPLY_WORD_CONTROL_RULE_MESSAGE] },
    });
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
    expect(mockPrisma.workspace.findUnique).toHaveBeenCalledWith({
      where: { id: "workspace_123" },
      select: { id: true, conversationControls: true },
    });
  });

  it("answers that refusal in the dashboard's create route with the field", async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({ id: "workspace_123", conversationControls: null });

    const response = await POST(
      postRequest({ ...withWord, instagramAccountId: "account_123", replyWords: ["mensch"], replyWordHint: "Reply mensch" })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      success: false,
      error: "A reply word must not be a hand-off, stop or start word: “mensch”",
      details: { formErrors: [], fieldErrors: { replyWords: [REPLY_WORD_CONTROL_RULE_MESSAGE] } },
    });
  });

  it("follows the words the workspace saved: a built-in start word it replaced is a reply word again", async () => {
    const saved = {
      version: 1,
      handoff: { phrases: ["mensch"], confirmation: "", tag: "", pauseHours: 72 },
      stop: { phrases: ["stopp"], confirmation: "", tag: "" },
      start: { phrases: ["weiter"], confirmation: "" },
      ownerReply: { mode: "observe", pauseHours: 6 },
    };
    mockPrisma.workspace.findUnique.mockResolvedValue({ id: "workspace_123", conversationControls: saved });

    const result = await createCampaign(
      "workspace_123",
      parse({ ...withWord, replyWords: ["start"], replyWordHint: "Reply START" })
    );

    expect(result.ok).toBe(true);
  });

  it("are among a minimal create's defaults only where their rules hold", async () => {
    // The English set switches the reply word on (plan S8 amendment A).
    const english = builtInMessageDefaults("en") as MessageDefaults;
    mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: english });
    expect(await campaignDefaultsFor("workspace_123")).toMatchObject({
      replyWordEnabled: true,
      replyWords: ["yes"],
      replyWordHint: 'No button? Just reply "YES".',
      linkAsTextEnabled: true,
    });

    // Saved with the opening DM off: the reply word goes off with it, so a
    // minimal create still passes.
    const saved = { ...english, campaign: { ...english.campaign, openingDmEnabled: false } };
    mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: saved });
    const defaults = await campaignDefaultsFor("workspace_123");
    expect(defaults).toMatchObject({ replyWordEnabled: false });
    expect(createAutomationSchema.strict().safeParse({ ...defaults, ...minimal }).success).toBe(true);
  });

  it("read as off from defaults saved before B7, with no fill whatever the language", async () => {
    const before = structuredClone(german) as unknown as { campaign: Record<string, unknown> };
    for (const field of ["replyWordEnabled", "replyWords", "replyWordHint", "linkAsTextEnabled"]) {
      delete before.campaign[field];
    }
    mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: before });
    mockPrisma.offer.findFirst.mockResolvedValue({ id: "offer_1" });

    expect(await campaignDefaultsFor("workspace_123")).toMatchObject({
      replyWordEnabled: false,
      replyWords: [],
      replyWordHint: "",
      linkAsTextEnabled: false,
    });
  });

  // R7 review (R7K2/R7L1): such a set as the defaults route stores it after
  // someone with an English interface saved or reset one section of it: it
  // is complete then, so nothing fills it again, and its switches are off.
  it("stay off once such a set was completed in an English interface", async () => {
    const before = structuredClone(german) as unknown as { campaign: Record<string, unknown> };
    for (const field of ["replyWordEnabled", "replyWords", "replyWordHint", "linkAsTextEnabled"]) {
      delete before.campaign[field];
    }
    const stored = parseMessageDefaults(before, builtInMessageDefaults("en") as MessageDefaults);
    expect(stored?.campaign).toMatchObject({ replyWords: ["yes"] });
    mockPrisma.workspace.findUnique.mockResolvedValue({ messageDefaults: stored });
    mockPrisma.offer.findFirst.mockResolvedValue({ id: "offer_1" });

    expect(await campaignDefaultsFor("workspace_123")).toMatchObject({
      replyWordEnabled: false,
      linkAsTextEnabled: false,
    });
  });

  it("are updated field by field, without defaults", () => {
    expect(updateAutomationSchema.parse({ isActive: false })).toEqual({ isActive: false });
    expect(updateAutomationSchema.parse({ replyWords: [" ja "], replyWordHint: " Schreib JA " })).toEqual({
      replyWords: ["ja"],
      replyWordHint: "Schreib JA",
    });
  });
});

// The campaign editor checks its links with this before it saves, as the
// API's schemas do.
describe("isWebLink", () => {
  it.each([
    "https://drive.google.com/file/d/abc/view?usp=sharing",
    "http://example.com/guide",
    "HTTPS://Example.com/guide",
    // Host names z.httpUrl() refuses: links campaigns may already store.
    "https://пример.рф/guide",
    "https://my_site.example.com/guide",
  ])("takes %j", (link) => {
    expect(isWebLink(link)).toBe(true);
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "mailto:someone@example.com",
    "ftp://example.com/guide",
    "https:example.com/guide",
    "example.com/guide",
    "",
  ])("refuses %j", (link) => {
    expect(isWebLink(link)).toBe(false);
  });
});
