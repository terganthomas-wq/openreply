import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, mockSyncCampaignLinks } = vi.hoisted(() => {
  const mockPrisma = {
    automation: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    instagramAccount: {
      findFirst: vi.fn(),
    },
    workspace: {
      findUnique: vi.fn(),
    },
    // B7: the links a save leaves, for the links as text.
    trackedLink: {
      findMany: vi.fn(),
    },
    offer: {
      count: vi.fn(),
    },
    $transaction: vi.fn(),
  };
  return { mockPrisma, mockSyncCampaignLinks: vi.fn() };
});

vi.mock("@/lib/db/client", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/auth", () => ({
  getCurrentWorkspaceId: vi.fn(),
}));

vi.mock("@/lib/workspace-access", () => ({
  canManageWorkspace: () => true,
  getCurrentWorkspaceContext: vi.fn(async () => ({
    workspaceId: "workspace_123",
    role: "OWNER",
  })),
}));

vi.mock("@/lib/campaigns/links", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/campaigns/links")>()),
  syncCampaignLinks: mockSyncCampaignLinks,
}));

import { PATCH, POST } from "../app/api/automations/route";
import { getCurrentWorkspaceContext } from "@/lib/workspace-access";
import {
  LINK_AS_TEXT_LENGTH_RULE_MESSAGE,
  REPLY_WORD_CONTROL_RULE_MESSAGE,
  REPLY_WORD_HINT_RULE_MESSAGE,
  REPLY_WORD_OPENING_RULE_MESSAGE,
} from "../lib/conversation/reply-word";
import {
  FOLLOW_PROMPT_RULE_MESSAGE,
  LINK_TEXT_RULE_MESSAGE,
  OFFER_DELAY_MESSAGE,
  OFFER_RULE_MESSAGE,
  WEB_LINK_MESSAGE,
} from "../lib/campaigns/schema";

// Links that are no web links. Each would end up behind a DM button (the
// tracked /r/ redirect) or as the post's link on the campaigns page.
const NOT_WEB_LINKS = [
  "javascript:alert(document.cookie)",
  "JavaScript:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "vbscript:msgbox(1)",
  "file:///etc/passwd",
  "mailto:someone@example.com",
  "ftp://example.com/guide.pdf",
  "https:example.com/guide",
];
const LINK_FIELDS = [
  "trackedDestinationUrl",
  "secondaryDestinationUrl",
  "postUrl",
] as const;
const BAD_LINKS = LINK_FIELDS.flatMap((field) =>
  NOT_WEB_LINKS.map((link) => [field, link] as const)
);

// 11 units of text plus five emoji of two units each: 21 UTF-16 units but
// only 16 code points, so zod's own .max(20) would let it through.
const LABEL_21_UNITS = "Ja, gerne! 🙌🙌🙌🙌🙌";
const LABEL_20_UNITS = "Ja, gerne!! 🙌🙌🙌🙌";
// The second follow request goes out as the text of a button message, which
// Instagram cuts after 640 units. 641 units are 640 code points here, so
// zod's own .max(640) would let this through.
const TEXT_641_UNITS = `${"a".repeat(639)}🙌`;
const TEXT_640_UNITS = `${"a".repeat(638)}🙌`;

const newCampaign = {
  name: "Guide drop",
  instagramAccountId: "account_123",
  matchAnyPost: true,
  keywords: ["GUIDE"],
  dmMessage: "Here is your guide {link}",
};

const openingDm = {
  openingDmEnabled: true,
  openingDmMessage: "Want the guide? Tap the button.",
  openingDmButtonLabel: "Ja, schick sie mir",
};

// A follow gate with its own follow request, text and button (B9).
const followRequest = {
  requireFollow: true,
  followPromptMessage: "Follow me first",
  followPromptButtonLabel: "Done 👍",
};

// A campaign saved before this release: the new columns hold their database
// defaults, and its opening-DM label is longer than the new limit of 20
// (the API used to accept 64).
const legacyRow = {
  id: "automation_123",
  workspaceId: "workspace_123",
  instagramAccountId: "account_123",
  name: "Old campaign",
  isActive: true,
  dmMessage: "Here is the link {link}",
  openingDmEnabled: true,
  openingDmMessage: "Tap below for the link",
  openingDmButtonLabel: "Send me the link to the guide please",
  requireFollow: true,
  followPromptMessage: "Follow first, then tap below",
  followPromptButtonLabel: "i'm following",
  ignoreQuestionComments: false,
  followPromptRetryMessage: null,
  followPromptRetryButtonLabel: null,
  deliveryTag: null,
  offersEnabled: false,
  offerIds: [],
  offerDelayHours: 0,
};

// A campaign saved before B9's rules: follow-gated without its follow
// request, and a link DM that is only the link. The worker sends the
// built-in texts for it.
const incompleteRow = {
  ...legacyRow,
  followPromptMessage: null,
  followPromptButtonLabel: null,
  dmMessage: "{link}",
};

const offerCampaignRow = {
  ...legacyRow,
  openingDmButtonLabel: "Ja, schick sie mir",
  followPromptRetryMessage: "Still can't see your follow",
  followPromptRetryButtonLabel: "Done now",
  offersEnabled: true,
  offerIds: ["offer_1"],
};

function postRequest(body: unknown) {
  return new NextRequest("https://example.com/api/automations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function patchRequest(body: unknown) {
  return new NextRequest("https://example.com/api/automations?id=automation_123", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function createData() {
  return mockPrisma.automation.create.mock.calls[0][0].data;
}

function updateData() {
  return mockPrisma.automation.update.mock.calls[0][0].data;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.workspace.findUnique.mockResolvedValue({ id: "workspace_123" });
  mockPrisma.instagramAccount.findFirst.mockResolvedValue({ id: "account_123" });
  mockPrisma.automation.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => ({
      id: "automation_new",
      ...data,
    })
  );
  mockPrisma.automation.findFirst.mockResolvedValue(legacyRow);
  mockPrisma.automation.update.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => ({
      ...legacyRow,
      ...data,
    })
  );
  // Every requested offer exists unless a test says otherwise.
  mockPrisma.offer.count.mockImplementation(
    async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.length
  );
  mockPrisma.$transaction.mockImplementation(async (fn) => fn(mockPrisma));
});

describe("POST /api/automations", () => {
  it("refuses offers without an opening DM and names the offers field", async () => {
    const response = await POST(postRequest({ ...newCampaign, offersEnabled: true }));

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.details.fieldErrors.offersEnabled).toEqual([OFFER_RULE_MESSAGE]);
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("refuses offers when the opening DM has no button label", async () => {
    const response = await POST(
      postRequest({
        ...newCampaign,
        ...openingDm,
        openingDmButtonLabel: "  ",
        offersEnabled: true,
      })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.details.fieldErrors.offersEnabled).toEqual([OFFER_RULE_MESSAGE]);
  });

  it("stores offers in the order given, without duplicates, when the opening DM is complete", async () => {
    const response = await POST(
      postRequest({
        ...newCampaign,
        ...openingDm,
        offersEnabled: true,
        offerIds: ["offer_2", "offer_1", "offer_2"],
      })
    );

    expect(response.status).toBe(201);
    expect(createData()).toMatchObject({
      offersEnabled: true,
      offerIds: ["offer_2", "offer_1"],
    });
    expect(mockPrisma.offer.count).toHaveBeenCalledWith({
      where: {
        workspaceId: "workspace_123",
        id: { in: ["offer_2", "offer_1"] },
        archivedAt: null,
      },
    });
  });

  it.each([
    ["a foreign", "offer_other_workspace"],
    ["an archived", "offer_archived"],
  ])("rejects %s offer id as an unknown offer", async (_kind, offerId) => {
    // The count only finds this workspace's offers that are not archived.
    mockPrisma.offer.count.mockResolvedValue(1);

    const response = await POST(
      postRequest({
        ...newCampaign,
        ...openingDm,
        offersEnabled: true,
        offerIds: ["offer_1", offerId],
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      success: false,
      error: "Unknown offer",
    });
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it.each([
    "openingDmButtonLabel",
    "linkButtonLabel",
    "followPromptButtonLabel",
    "followPromptRetryButtonLabel",
    "secondaryButtonLabel",
  ])("rejects a %s of 21 UTF-16 units", async (field) => {
    const response = await POST(
      postRequest({
        ...newCampaign,
        ...openingDm,
        requireFollow: true,
        [field]: LABEL_21_UNITS,
      })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.details.fieldErrors[field]).toEqual([
      "At most 20 characters (emoji count as 2)",
    ]);
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("accepts a label of exactly 20 UTF-16 units", async () => {
    const response = await POST(
      postRequest({
        ...newCampaign,
        ...openingDm,
        openingDmButtonLabel: LABEL_20_UNITS,
      })
    );

    expect(response.status).toBe(201);
    expect(createData().openingDmButtonLabel).toBe(LABEL_20_UNITS);
  });

  it("rejects a second follow request of 641 UTF-16 units", async () => {
    const response = await POST(
      postRequest({
        ...newCampaign,
        requireFollow: true,
        followPromptRetryMessage: TEXT_641_UNITS,
      })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.details.fieldErrors.followPromptRetryMessage).toEqual([
      "At most 640 characters (emoji count as 2)",
    ]);
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("keeps a second follow request of exactly 640 UTF-16 units", async () => {
    const response = await POST(
      postRequest({
        ...newCampaign,
        ...followRequest,
        followPromptRetryMessage: TEXT_640_UNITS,
      })
    );

    expect(response.status).toBe(201);
    expect(createData().followPromptRetryMessage).toBe(TEXT_640_UNITS);
  });

  it("still takes 1000 characters for the first follow request", async () => {
    const response = await POST(
      postRequest({
        ...newCampaign,
        ...followRequest,
        followPromptMessage: "a".repeat(1000),
      })
    );

    expect(response.status).toBe(201);
    expect(createData().followPromptMessage).toHaveLength(1000);
  });

  it("ignores question comments by default, saves an empty tag as none and drops the second follow request without a follow gate", async () => {
    const response = await POST(
      postRequest({
        ...newCampaign,
        requireFollow: false,
        followPromptRetryMessage: "Still not following?",
        followPromptRetryButtonLabel: "Done now",
        deliveryTag: "",
      })
    );

    expect(response.status).toBe(201);
    expect(createData()).toMatchObject({
      ignoreQuestionComments: true,
      deliveryTag: null,
      followPromptRetryMessage: null,
      followPromptRetryButtonLabel: null,
      offersEnabled: false,
      offerIds: [],
    });
    // No offer ids, no query.
    expect(mockPrisma.offer.count).not.toHaveBeenCalled();
  });

  it("keeps the second follow request and a trimmed tag on a follow-gated campaign", async () => {
    const response = await POST(
      postRequest({
        ...newCampaign,
        ignoreQuestionComments: false,
        ...followRequest,
        followPromptRetryMessage: "Still not following?",
        followPromptRetryButtonLabel: "Done now",
        deliveryTag: "  [LM] Guide sent  ",
      })
    );

    expect(response.status).toBe(201);
    expect(createData()).toMatchObject({
      ignoreQuestionComments: false,
      followPromptRetryMessage: "Still not following?",
      followPromptRetryButtonLabel: "Done now",
      deliveryTag: "[LM] Guide sent",
    });
  });

  it("saves a blank tag as no tag", async () => {
    await POST(postRequest({ ...newCampaign, deliveryTag: "   " }));

    expect(createData().deliveryTag).toBeNull();
  });

  it.each(BAD_LINKS)("refuses a %s of %j and stores nothing", async (field, link) => {
    const response = await POST(postRequest({ ...newCampaign, [field]: link }));

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.details.fieldErrors[field]).toEqual([WEB_LINK_MESSAGE]);
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("starts the offer right after the link unless the body says 22", async () => {
    const offers = { ...newCampaign, ...openingDm, offersEnabled: true };
    expect((await POST(postRequest(offers))).status).toBe(201);
    expect(createData().offerDelayHours).toBe(0);

    mockPrisma.automation.create.mockClear();
    expect((await POST(postRequest({ ...offers, offerDelayHours: 22 }))).status).toBe(201);
    expect(createData().offerDelayHours).toBe(22);
  });

  it.each([3, 21, 23, "22"])("refuses %j as when the offer starts", async (hours) => {
    const response = await POST(
      postRequest({ ...newCampaign, ...openingDm, offersEnabled: true, offerDelayHours: hours })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.details.fieldErrors).toEqual({ offerDelayHours: [OFFER_DELAY_MESSAGE] });
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("stores http and https links", async () => {
    const response = await POST(
      postRequest({
        ...newCampaign,
        matchAnyPost: false,
        postId: "media_1",
        postUrl: "https://www.instagram.com/reel/abc/",
        trackedDestinationUrl: " http://example.com/guide ",
        secondaryDestinationUrl: "HTTPS://Example.com/second",
      })
    );

    expect(response.status).toBe(201);
    expect(createData().postUrl).toBe("https://www.instagram.com/reel/abc/");
    expect(
      createData().trackedLinks.create.map(
        (link: { destinationUrl: string }) => link.destinationUrl
      )
    ).toEqual(["http://example.com/guide", "HTTPS://Example.com/second"]);
  });
});

describe("POST /api/automations, the texts a campaign needs (B9)", () => {
  it.each([
    ["without a follow request text", { requireFollow: true, followPromptButtonLabel: "Done 👍" }, "followPromptMessage", FOLLOW_PROMPT_RULE_MESSAGE],
    ["without the follow request's button", { requireFollow: true, followPromptMessage: "Follow me first" }, "followPromptButtonLabel", FOLLOW_PROMPT_RULE_MESSAGE],
    ["with a link DM that is only the link", { dmMessage: "  {link}  " }, "dmMessage", LINK_TEXT_RULE_MESSAGE],
  ])("refuses a campaign %s and stores nothing", async (_case, fields, field, message) => {
    const response = await POST(postRequest({ ...newCampaign, ...fields }));

    expect(response.status).toBe(400);
    expect((await response.json()).details.fieldErrors).toEqual({ [field]: [message] });
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("stores a follow-gated campaign with its own follow request, as sent", async () => {
    const response = await POST(postRequest({ ...newCampaign, ...followRequest }));

    expect(response.status).toBe(201);
    expect(createData()).toMatchObject({
      followPromptMessage: "Follow me first",
      followPromptButtonLabel: "Done 👍",
    });
  });
});

describe("PATCH /api/automations", () => {
  it("still toggles and pauses a campaign saved without its follow request or link text", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(incompleteRow);

    for (const isActive of [false, true]) {
      mockPrisma.automation.update.mockClear();
      const response = await PATCH(patchRequest({ isActive }));

      expect(response.status).toBe(200);
      expect(updateData()).toEqual({ isActive });
    }
  });

  it.each([
    ["the second follow request", { followPromptRetryMessage: "Still not?" }, "followPromptMessage"],
    ["the follow gate's switch", { requireFollow: true }, "followPromptMessage"],
    ["the text alone", { followPromptMessage: "Follow me first" }, "followPromptButtonLabel"],
    ["the button alone, cleared", { followPromptMessage: "Follow me first", followPromptButtonLabel: "  " }, "followPromptButtonLabel"],
  ])("refuses a change of %s that leaves the follow request incomplete", async (_case, fields, field) => {
    mockPrisma.automation.findFirst.mockResolvedValue(incompleteRow);

    const response = await PATCH(patchRequest(fields));

    expect(response.status).toBe(400);
    expect((await response.json()).details.fieldErrors).toEqual({
      [field]: [FOLLOW_PROMPT_RULE_MESSAGE],
    });
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("saves a change that completes the follow request", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(incompleteRow);

    const response = await PATCH(
      patchRequest({ followPromptMessage: "Follow me first", followPromptButtonLabel: "Done 👍" })
    );

    expect(response.status).toBe(200);
    expect(updateData()).toEqual({
      followPromptMessage: "Follow me first",
      followPromptButtonLabel: "Done 👍",
    });
  });

  it("takes the follow gate off without asking for its texts", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(incompleteRow);

    const response = await PATCH(patchRequest({ requireFollow: false }));

    expect(response.status).toBe(200);
    expect(updateData()).toMatchObject({ requireFollow: false, followPromptMessage: null });
  });

  it("refuses a link DM that is only the link, and saves one with words", async () => {
    const refused = await PATCH(patchRequest({ dmMessage: " {LINK} " }));

    expect(refused.status).toBe(400);
    expect((await refused.json()).details.fieldErrors).toEqual({
      dmMessage: [LINK_TEXT_RULE_MESSAGE],
    });
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();

    mockPrisma.automation.findFirst.mockResolvedValue(incompleteRow);
    const saved = await PATCH(patchRequest({ dmMessage: "Here it is {link}" }));
    expect(saved.status).toBe(200);
    expect(updateData()).toEqual({ dmMessage: "Here it is {link}" });
  });

  it("names both fields when both rules fail", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...legacyRow,
      followPromptMessage: null,
      followPromptButtonLabel: null,
    });

    const response = await PATCH(patchRequest({ requireFollow: true, dmMessage: "{link}" }));

    expect(response.status).toBe(400);
    expect((await response.json()).details.fieldErrors).toEqual({
      followPromptMessage: [FOLLOW_PROMPT_RULE_MESSAGE],
      dmMessage: [LINK_TEXT_RULE_MESSAGE],
    });
  });

  it("toggles a legacy campaign without touching any other field", async () => {
    const response = await PATCH(patchRequest({ isActive: false }));

    expect(response.status).toBe(200);
    expect(mockPrisma.automation.update).toHaveBeenCalledWith({
      where: { id: "automation_123" },
      data: { isActive: false },
    });
    // Not even as undefined: the update carries exactly what was sent.
    expect(Object.keys(updateData())).toEqual(["isActive"]);
    expect(mockPrisma.offer.count).not.toHaveBeenCalled();
  });

  it("toggles a campaign with offers", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(offerCampaignRow);

    const response = await PATCH(patchRequest({ isActive: false }));

    expect(response.status).toBe(200);
    expect(Object.keys(updateData())).toEqual(["isActive"]);
  });

  it("still pauses a campaign whose stored row breaks the offer rule", async () => {
    // Written outside this API, e.g. by hand in the database. Pausing is the
    // way to stop it, so it must not be refused over fields it leaves alone.
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...offerCampaignRow,
      openingDmEnabled: false,
      openingDmMessage: null,
      openingDmButtonLabel: null,
    });

    const response = await PATCH(patchRequest({ isActive: false }));

    expect(response.status).toBe(200);
    expect(updateData()).toEqual({ isActive: false });
  });

  it("refuses to switch the opening DM off while offers are on", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(offerCampaignRow);

    const response = await PATCH(patchRequest({ openingDmEnabled: false }));

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.details.fieldErrors.offersEnabled).toEqual([OFFER_RULE_MESSAGE]);
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("refuses to clear the opening DM's button while offers are on", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(offerCampaignRow);

    const response = await PATCH(patchRequest({ openingDmButtonLabel: " " }));

    expect(response.status).toBe(400);
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("refuses to turn offers on for a campaign without an opening DM", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...legacyRow,
      openingDmEnabled: false,
      openingDmMessage: null,
      openingDmButtonLabel: null,
    });

    const response = await PATCH(patchRequest({ offersEnabled: true }));

    expect(response.status).toBe(400);
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("switches offers and the opening DM off together", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(offerCampaignRow);

    const response = await PATCH(
      patchRequest({ offersEnabled: false, openingDmEnabled: false })
    );

    expect(response.status).toBe(200);
    expect(updateData()).toMatchObject({
      offersEnabled: false,
      openingDmEnabled: false,
      openingDmMessage: null,
      openingDmButtonLabel: null,
    });
  });

  it("turns offers on when the request also completes the opening DM", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...legacyRow,
      openingDmEnabled: false,
      openingDmMessage: null,
      openingDmButtonLabel: null,
    });

    const response = await PATCH(
      patchRequest({ ...openingDm, offersEnabled: true })
    );

    expect(response.status).toBe(200);
    expect(updateData()).toMatchObject({ ...openingDm, offersEnabled: true });
  });

  it("clears both second follow request fields when the follow gate goes off", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(offerCampaignRow);

    const response = await PATCH(patchRequest({ requireFollow: false }));

    expect(response.status).toBe(200);
    expect(updateData()).toEqual({
      requireFollow: false,
      followPromptMessage: null,
      followPromptButtonLabel: null,
      followPromptRetryMessage: null,
      followPromptRetryButtonLabel: null,
    });
  });

  it("saves the question filter, the second follow request and a trimmed tag", async () => {
    const response = await PATCH(
      patchRequest({
        ignoreQuestionComments: true,
        followPromptRetryMessage: "Still not following?",
        followPromptRetryButtonLabel: "Done now",
        deliveryTag: " [LM] Guide sent ",
      })
    );

    expect(response.status).toBe(200);
    expect(updateData()).toEqual({
      ignoreQuestionComments: true,
      followPromptRetryMessage: "Still not following?",
      followPromptRetryButtonLabel: "Done now",
      deliveryTag: "[LM] Guide sent",
    });
  });

  it("saves an empty tag as no tag", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...legacyRow,
      deliveryTag: "[LM] Guide sent",
    });

    const response = await PATCH(patchRequest({ deliveryTag: "  " }));

    expect(response.status).toBe(200);
    expect(updateData()).toEqual({ deliveryTag: null });
  });

  it("rejects a label of 21 UTF-16 units", async () => {
    const response = await PATCH(
      patchRequest({ followPromptRetryButtonLabel: LABEL_21_UNITS })
    );

    expect(response.status).toBe(400);
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("rejects a second follow request of 641 UTF-16 units", async () => {
    const response = await PATCH(
      patchRequest({ followPromptRetryMessage: TEXT_641_UNITS })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.details.fieldErrors.followPromptRetryMessage).toEqual([
      "At most 640 characters (emoji count as 2)",
    ]);
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("checks a new offer order against the workspace's current offers", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(offerCampaignRow);

    const response = await PATCH(
      patchRequest({ offerIds: ["offer_3", "offer_1", "offer_3"] })
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.offer.count).toHaveBeenCalledWith({
      where: {
        workspaceId: "workspace_123",
        id: { in: ["offer_3", "offer_1"] },
        archivedAt: null,
      },
    });
    expect(updateData()).toEqual({ offerIds: ["offer_3", "offer_1"] });
  });

  it("rejects an unknown offer in a new order", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(offerCampaignRow);
    mockPrisma.offer.count.mockResolvedValue(0);

    const response = await PATCH(patchRequest({ offerIds: ["offer_foreign"] }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "Unknown offer" });
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("clears a custom order without a query", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(offerCampaignRow);

    const response = await PATCH(patchRequest({ offerIds: [] }));

    expect(response.status).toBe(200);
    expect(updateData()).toEqual({ offerIds: [] });
    expect(mockPrisma.offer.count).not.toHaveBeenCalled();
  });

  it.each([22, 0])("sets when the offer starts to %i hours after the link", async (hours) => {
    mockPrisma.automation.findFirst.mockResolvedValue(offerCampaignRow);

    const response = await PATCH(patchRequest({ offerDelayHours: hours }));

    expect(response.status).toBe(200);
    expect(updateData()).toEqual({ offerDelayHours: hours });
    expect((await response.json()).data.offerDelayHours).toBe(hours);
  });

  it.each([1, 12, 23, 24, "22", null])(
    "refuses %j as when the offer starts and changes nothing",
    async (hours) => {
      mockPrisma.automation.findFirst.mockResolvedValue(offerCampaignRow);

      const response = await PATCH(patchRequest({ offerDelayHours: hours }));

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.details.fieldErrors).toEqual({ offerDelayHours: [OFFER_DELAY_MESSAGE] });
      expect(mockPrisma.automation.update).not.toHaveBeenCalled();
    }
  );

  it.each(BAD_LINKS)("refuses a %s of %j and changes nothing", async (field, link) => {
    const response = await PATCH(patchRequest({ [field]: link }));

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.details.fieldErrors[field]).toEqual([WEB_LINK_MESSAGE]);
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
    expect(mockSyncCampaignLinks).not.toHaveBeenCalled();
  });

  it("saves an https link and an http second link, and clears a link with an empty string", async () => {
    const saved = await PATCH(
      patchRequest({
        trackedDestinationUrl: "https://drive.google.com/file/d/abc/view?usp=sharing",
        secondaryDestinationUrl: "http://example.com/second",
      })
    );
    expect(saved.status).toBe(200);
    expect(mockSyncCampaignLinks).toHaveBeenCalledWith(mockPrisma, {
      workspaceId: "workspace_123",
      automationId: "automation_123",
      primaryUrl: "https://drive.google.com/file/d/abc/view?usp=sharing",
      secondaryUrl: "http://example.com/second",
      secondaryLabel: undefined,
    });

    const cleared = await PATCH(patchRequest({ secondaryDestinationUrl: "" }));
    expect(cleared.status).toBe(200);
    expect(mockSyncCampaignLinks).toHaveBeenLastCalledWith(
      mockPrisma,
      expect.objectContaining({ primaryUrl: undefined, secondaryUrl: "" })
    );
  });
});

// B7 (Meta submission plan, part B): the reply word and the links as text,
// checked on the campaign as the update leaves it.
describe("PATCH /api/automations, the reply word and the links as text (B7)", () => {
  const withWord = {
    ...legacyRow,
    openingDmButtonLabel: "Ja, schick sie mir",
    replyWordEnabled: true,
    replyWords: ["ja"],
    replyWordHint: "Kein Button? Schreib JA.",
    linkAsTextEnabled: false,
  };

  beforeEach(() => {
    mockPrisma.trackedLink.findMany.mockResolvedValue([]);
  });

  it("switches the reply word off with the opening DM and keeps no words or hint", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(withWord);

    const response = await PATCH(patchRequest({ openingDmEnabled: false }));

    expect(response.status).toBe(200);
    expect(updateData()).toMatchObject({
      openingDmEnabled: false,
      replyWordEnabled: false,
      replyWords: [],
      replyWordHint: null,
    });
  });

  it("switches the reply word on for a campaign with a complete opening DM", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({ ...legacyRow, openingDmButtonLabel: "Ja, schick sie mir" });
    vi.mocked(getCurrentWorkspaceContext).mockResolvedValueOnce({
      workspaceId: "workspace_123",
      role: "OWNER",
      workspace: { conversationControls: null },
    } as never);

    const response = await PATCH(
      patchRequest({ replyWordEnabled: true, replyWords: ["ja", "ja bitte"], replyWordHint: " Schreib JA. " })
    );

    expect(response.status).toBe(200);
    expect(updateData()).toMatchObject({
      replyWordEnabled: true,
      replyWords: ["ja", "ja bitte"],
      replyWordHint: "Schreib JA.",
    });
  });

  it("refuses the reply word without the opening DM", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...legacyRow,
      openingDmEnabled: false,
      openingDmMessage: null,
      openingDmButtonLabel: null,
    });

    const response = await PATCH(
      patchRequest({ replyWordEnabled: true, replyWords: ["ja"], replyWordHint: "Schreib JA" })
    );

    expect(response.status).toBe(400);
    expect((await response.json()).details.fieldErrors).toEqual({
      replyWordEnabled: [REPLY_WORD_OPENING_RULE_MESSAGE],
    });
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("refuses an opening DM that the hint no longer fits under, and a hint that names no word", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(withWord);

    const tooLong = await PATCH(patchRequest({ openingDmMessage: "x".repeat(620) }));
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json()).details.fieldErrors).toEqual({
      replyWordHint: ["Opening DM and hint together are too long (640 characters)"],
    });

    const noWord = await PATCH(patchRequest({ replyWordHint: "Schreib einfach" }));
    expect(noWord.status).toBe(400);
    expect((await noWord.json()).details.fieldErrors).toEqual({
      replyWordHint: [REPLY_WORD_HINT_RULE_MESSAGE],
    });
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("lets a bare on/off toggle through whatever the stored reply word says", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({ ...withWord, replyWordHint: "names nothing" });

    const response = await PATCH(patchRequest({ isActive: false }));

    expect(response.status).toBe(200);
    expect(updateData()).toEqual({ isActive: false });
  });

  it("refuses a reply word that is one of the workspace's control words, naming it", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(withWord);
    vi.mocked(getCurrentWorkspaceContext).mockResolvedValueOnce({
      workspaceId: "workspace_123",
      role: "OWNER",
      workspace: { conversationControls: null },
    } as never);

    const response = await PATCH(
      patchRequest({ replyWords: ["ja", "Abmelden"], replyWordHint: "Schreib JA" })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      success: false,
      error: "A reply word must not be a hand-off, stop or start word: “Abmelden”",
      details: { formErrors: [], fieldErrors: { replyWords: [REPLY_WORD_CONTROL_RULE_MESSAGE] } },
    });
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("counts the links the save leaves for the links as text", async () => {
    // {link} becomes the first link, the second gets its own line.
    const dmMessage = `${"x".repeat(640 - 80 - 81 + 1)}{link}`;
    mockPrisma.automation.findFirst.mockResolvedValue({ ...legacyRow, dmMessage });
    mockPrisma.trackedLink.findMany.mockResolvedValue([{ id: "link_1" }, { id: "link_2" }]);

    const refused = await PATCH(patchRequest({ linkAsTextEnabled: true }));
    expect(refused.status).toBe(400);
    expect((await refused.json()).details.fieldErrors).toEqual({
      dmMessage: [LINK_AS_TEXT_LENGTH_RULE_MESSAGE],
    });
    expect(mockPrisma.trackedLink.findMany).toHaveBeenCalledWith({
      where: { automationId: "automation_123" },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      select: { id: true },
    });

    // The same save that removes the second link fits.
    const saved = await PATCH(patchRequest({ linkAsTextEnabled: true, secondaryDestinationUrl: "" }));
    expect(saved.status).toBe(200);
    expect(updateData()).toMatchObject({ linkAsTextEnabled: true });
  });
});
