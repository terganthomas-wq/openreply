/**
 * B4 (Meta submission plan, part B): the worker's daily read of the
 * Facebook Pages. Which accounts are due and which never are, the cap and the
 * gap, what it writes, which change gets an event, and that a reconnect in
 * between wins.
 *
 * Meta is fetch answered here, never called; Redis (the account pause) is an
 * in-memory stand-in, and so are the account rows, whose conditional updates
 * are evaluated (helpers/fake-connection-db.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeConnectionDb, fakeAccount } from "./helpers/fake-connection-db";
import { FakeRedis } from "./helpers/fake-redis";

const state = vi.hoisted(() => ({
  db: null as unknown as import("./helpers/fake-connection-db").FakeConnectionDb,
  redis: null as unknown,
}));

vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db.prisma;
  },
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => state.redis,
  getDMQueue: () => ({ add: vi.fn() }),
}));
vi.mock("@/lib/meta/oauth", () => ({
  decryptToken: (value: string) => {
    if (value === "undecryptable") throw new Error("Unsupported state or unable to authenticate data");
    return "local-test-token";
  },
}));

import {
  FACEBOOK_PAGE_READ_GAP_MS,
  FACEBOOK_PAGE_RECHECK_MS,
  FACEBOOK_PAGE_READS_PER_SWEEP,
  recheckFacebookPages,
} from "../lib/instagram/facebook-page-check";

const NOW = new Date("2026-11-27T12:00:00.000Z").getTime();
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

let fake: FakeRedis;
let now: number;
let sleeps: number[];
let metaCalls: { url: URL; at: number; authorization: string | null }[];
let pagesAnswer: (url: URL) => Response | Promise<Response>;

function linkedTo(...instagramIds: string[]) {
  return () =>
    Response.json({
      data: instagramIds.map((id, index) => ({
        id: `page_${index + 1}`,
        name: index === 0 ? "Studio Page" : `Page ${index + 1}`,
        instagram_business_account: { id },
      })),
    });
}
function graphError(code: number) {
  return () =>
    Response.json(
      { error: { message: "Refused for this test", type: "OAuthException", code, fbtrace_id: "trace" } },
      { status: 400 }
    );
}

function sweep() {
  return recheckFacebookPages({
    clock: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });
}

function pageEvents() {
  return state.db.events.filter((event) => event.payload?.kind === "facebook-page");
}

beforeEach(() => {
  now = NOW;
  sleeps = [];
  metaCalls = [];
  fake = new FakeRedis();
  state.redis = fake;
  state.db = new FakeConnectionDb();
  state.db.accounts.push(fakeAccount({ username: "studio" }));
  pagesAnswer = linkedTo("ig_1");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      metaCalls.push({ url, at: now, authorization: new Headers(init?.headers).get("authorization") });
      if (url.pathname.endsWith("/me/accounts")) return pagesAnswer(url);
      throw new Error(`unexpected Meta call ${url.pathname}`);
    })
  );
  vi.stubEnv("META_GRAPH_API_VERSION", "v25.0");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the daily read of the Facebook Pages", () => {
  it("reads an account that was never read once, stores its Page and says so in Diagnostics", async () => {
    const summary = await sweep();

    expect(summary).toEqual({ accounts: 1, read: 1, outcomes: { found: 1 } });
    expect(metaCalls).toHaveLength(1);
    expect(metaCalls[0].url.origin).toBe("https://graph.facebook.com");
    expect(metaCalls[0].url.searchParams.has("access_token")).toBe(false);
    expect(metaCalls[0].authorization).toBe("Bearer local-test-token");
    expect(state.db.account()).toMatchObject({
      facebookPageId: "page_1",
      facebookPageName: "Studio Page",
      facebookPageStatus: "found",
      facebookPageReadAt: new Date(NOW),
    });
    expect(pageEvents()).toEqual([
      {
        workspaceId: "workspace_1",
        source: "WORKER",
        level: "INFO",
        message: "Facebook Page of @studio: Studio Page",
        payload: { kind: "facebook-page", via: "check", account: "studio", status: "found", page: "Studio Page" },
      },
    ]);
  });

  it("reads each account at most once in 24 hours, also over many sweeps and restarts", async () => {
    await sweep();
    for (let sweeps = 1; sweeps < 48; sweeps++) {
      now = NOW + sweeps * 30 * 60_000;
      await sweep();
    }
    expect(metaCalls).toHaveLength(1);

    now = NOW + FACEBOOK_PAGE_RECHECK_MS + 60_000;
    await sweep();
    expect(metaCalls).toHaveLength(2);
    expect(state.db.account().facebookPageReadAt).toEqual(new Date(now));
    // Nothing changed, so nothing new in Diagnostics.
    expect(pageEvents()).toHaveLength(1);
  });

  it("never reads an account with an open A1 incident, a pending strike, or one paused for a Meta limit", async () => {
    state.db.accounts.length = 0;
    state.db.accounts.push(
      fakeAccount({ id: "lost", instagramId: "ig_lost", connectionLostAt: new Date(NOW - HOUR) }),
      fakeAccount({ id: "strike", instagramId: "ig_strike", connectionCheckFailedAt: new Date(NOW - HOUR) }),
      fakeAccount({ id: "paused", instagramId: "ig_paused" })
    );
    await fake.set("meta:pause:ig_paused", String(NOW + HOUR), "PX", HOUR);

    const summary = await sweep();

    expect(metaCalls).toHaveLength(0);
    expect(summary).toEqual({ accounts: 1, read: 0, outcomes: { paused: 1 } });
    // Nothing written: the paused account stays due.
    expect(state.db.updates).toHaveLength(0);

    now = NOW + 2 * HOUR;
    await sweep();
    expect(metaCalls).toHaveLength(1);
    expect(state.db.account("paused").facebookPageStatus).toBe("none");
  });

  it("leaves Instagram Login, Zernio and accounts without a token alone", async () => {
    state.db.accounts.length = 0;
    state.db.accounts.push(
      fakeAccount({ id: "ig_login", instagramId: "ig_a", metaLogin: "INSTAGRAM" }),
      fakeAccount({ id: "zernio", instagramId: "ig_b", provider: "ZERNIO", zernioAccountId: "z_1", accessToken: "" }),
      fakeAccount({ id: "empty", instagramId: "ig_c", accessToken: "" })
    );
    expect(await sweep()).toEqual({ accounts: 0, read: 0, outcomes: {} });
    expect(metaCalls).toHaveLength(0);
  });

  it("reads at most 10 accounts per sweep, the longest connected first, 1 second apart; the rest next sweep", async () => {
    state.db.accounts.length = 0;
    for (let i = 0; i < 12; i++) {
      state.db.accounts.push(
        fakeAccount({
          id: `account_${i}`,
          instagramId: `ig_${i}`,
          username: `account${i}`,
          connectedAt: new Date(NOW - (20 - i) * DAY),
        })
      );
    }
    pagesAnswer = linkedTo(...Array.from({ length: 12 }, (_, i) => `ig_${i}`));

    const first = await sweep();

    expect(first.read).toBe(FACEBOOK_PAGE_READS_PER_SWEEP);
    expect(metaCalls).toHaveLength(10);
    expect(sleeps).toEqual(Array(9).fill(FACEBOOK_PAGE_READ_GAP_MS));
    for (let i = 1; i < metaCalls.length; i++) {
      expect(metaCalls[i].at - metaCalls[i - 1].at).toBeGreaterThanOrEqual(FACEBOOK_PAGE_READ_GAP_MS);
    }
    expect(state.db.account("account_9").facebookPageStatus).toBe("found");
    expect(state.db.account("account_10").facebookPageStatus).toBeNull();

    now += 30 * 60_000;
    const second = await sweep();
    expect(second).toEqual(expect.objectContaining({ accounts: 2, read: 2 }));
    expect(state.db.account("account_11").facebookPageStatus).toBe("found");
  });

  it("keeps the Page of a failed read, waits the 24 hours, and writes no event", async () => {
    state.db.account().facebookPageId = "page_1";
    state.db.account().facebookPageName = "Studio Page";
    state.db.account().facebookPageStatus = "found";
    state.db.account().facebookPageReadAt = new Date(NOW - DAY - HOUR);
    pagesAnswer = graphError(4);

    const summary = await sweep();

    expect(summary.outcomes).toEqual({ failed: 1 });
    expect(state.db.account()).toMatchObject({
      facebookPageId: "page_1",
      facebookPageName: "Studio Page",
      facebookPageStatus: "failed",
      facebookPageReadAt: new Date(NOW),
    });
    expect(pageEvents()).toEqual([]);
  });

  it("warns when a found Page is no longer shared, and keeps its name for Settings", async () => {
    state.db.account().facebookPageId = "page_1";
    state.db.account().facebookPageName = "Studio Page";
    state.db.account().facebookPageStatus = "found";
    state.db.account().facebookPageReadAt = new Date(NOW - DAY - HOUR);
    pagesAnswer = () => Response.json({ data: [] });

    await sweep();

    expect(state.db.account()).toMatchObject({
      facebookPageId: "page_1",
      facebookPageName: "Studio Page",
      facebookPageStatus: "none",
    });
    expect(pageEvents()).toEqual([
      expect.objectContaining({
        source: "WORKER",
        level: "WARNING",
        message:
          "No Facebook Page is shared for @studio any more. If the account is linked to a Page, reconnect and select it too.",
        payload: { kind: "facebook-page", via: "check", account: "studio", status: "none", page: "Studio Page" },
      }),
    ]);
  });

  it("warns when the Pages of an account with a Page can no longer be read", async () => {
    state.db.account().facebookPageName = "Studio Page";
    state.db.account().facebookPageStatus = "granted";
    state.db.account().facebookPageReadAt = new Date(NOW - DAY - HOUR);
    pagesAnswer = graphError(10);

    await sweep();

    expect(state.db.account().facebookPageStatus).toBe("denied");
    expect(pageEvents()).toEqual([
      expect.objectContaining({ level: "WARNING", payload: expect.objectContaining({ status: "denied" }) }),
    ]);
  });

  // S9-C6 (R4K1, R4L2): a failed read keeps the Page's id, so a loss right
  // after it still counts as losing the Page.
  describe("after a failed read in between", () => {
    function found() {
      state.db.account().facebookPageId = "page_1";
      state.db.account().facebookPageName = "Studio Page";
      state.db.account().facebookPageStatus = "found";
      state.db.account().facebookPageReadAt = new Date(NOW - DAY - HOUR);
    }
    async function nextDay() {
      now += DAY + HOUR;
      await sweep();
    }

    it("warns once when the Page is no longer shared, and names it", async () => {
      found();
      pagesAnswer = () =>
        Response.json(
          { error: { message: "Server error", type: "OAuthException", code: 2, fbtrace_id: "trace" } },
          { status: 500 }
        );
      await sweep();
      expect(state.db.account()).toMatchObject({ facebookPageStatus: "failed", facebookPageId: "page_1" });
      expect(pageEvents()).toEqual([]);

      pagesAnswer = () => Response.json({ data: [] });
      await nextDay();

      expect(state.db.account()).toMatchObject({ facebookPageStatus: "none", facebookPageName: "Studio Page" });
      expect(pageEvents()).toEqual([
        expect.objectContaining({
          level: "WARNING",
          payload: { kind: "facebook-page", via: "check", account: "studio", status: "none", page: "Studio Page" },
        }),
      ]);
    });

    it("warns when the Pages can no longer be read after a network error", async () => {
      found();
      pagesAnswer = () => {
        throw new TypeError("fetch failed");
      };
      await sweep();
      expect(state.db.account().facebookPageStatus).toBe("failed");

      pagesAnswer = graphError(10);
      await nextDay();

      expect(state.db.account().facebookPageStatus).toBe("denied");
      expect(pageEvents()).toEqual([
        expect.objectContaining({ level: "WARNING", payload: expect.objectContaining({ status: "denied" }) }),
      ]);
    });

    it("writes no WARNING for an account whose failed reads never found a Page", async () => {
      state.db.account().facebookPageStatus = "failed";
      state.db.account().facebookPageReadAt = new Date(NOW - DAY - HOUR);
      pagesAnswer = () => Response.json({ data: [] });

      await sweep();

      expect(state.db.account().facebookPageStatus).toBe("none");
      expect(pageEvents()).toEqual([]);
    });
  });

  it("writes INFO when a Page shows up where there was none, and nothing between two states without a Page", async () => {
    state.db.account().facebookPageStatus = "none";
    state.db.account().facebookPageReadAt = new Date(NOW - DAY - HOUR);
    pagesAnswer = graphError(10);
    await sweep();
    expect(state.db.account().facebookPageStatus).toBe("denied");
    expect(pageEvents()).toEqual([]);

    now = NOW + DAY + HOUR;
    pagesAnswer = linkedTo("ig_1");
    await sweep();
    expect(pageEvents()).toEqual([expect.objectContaining({ level: "INFO" })]);
  });

  it("counts a token that cannot be decrypted as failed, without a Meta call, and waits the 24 hours", async () => {
    state.db.account().accessToken = "undecryptable";

    expect((await sweep()).outcomes).toEqual({ failed: 1 });
    expect(metaCalls).toHaveLength(0);
    expect(state.db.account()).toMatchObject({
      facebookPageStatus: "failed",
      facebookPageReadAt: new Date(NOW),
    });
    now += 30 * 60_000;
    await sweep();
    expect(state.db.updates).toHaveLength(1);
  });

  it("lets a reconnect that wrote in between win", async () => {
    pagesAnswer = () => {
      // The callback stores what the new login granted while this read waits.
      state.db.account().facebookPageStatus = "granted";
      state.db.account().facebookPageName = "From the reconnect";
      state.db.account().facebookPageReadAt = new Date(now);
      return Response.json({ data: [] });
    };

    const summary = await sweep();

    expect(summary.outcomes).toEqual({ superseded: 1 });
    expect(state.db.account()).toMatchObject({
      facebookPageStatus: "granted",
      facebookPageName: "From the reconnect",
    });
    expect(pageEvents()).toEqual([]);
  });

  it("goes on with the other accounts when one cannot be read or written", async () => {
    state.db.accounts.push(
      fakeAccount({
        id: "account_2",
        instagramId: "ig_2",
        username: "second",
        connectedAt: new Date("2026-11-02T00:00:00.000Z"),
      })
    );
    pagesAnswer = linkedTo("ig_1", "ig_2");
    const realUpdateMany = state.db.prisma.instagramAccount.updateMany;
    let first = true;
    state.db.prisma.instagramAccount.updateMany = async (args) => {
      if (first) {
        first = false;
        throw new Error("Connection terminated unexpectedly");
      }
      return realUpdateMany(args);
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const summary = await sweep();

    expect(summary).toEqual({ accounts: 2, read: 2, outcomes: { error: 1, found: 1 } });
    expect(state.db.account("account_2").facebookPageStatus).toBe("found");
    expect(error).toHaveBeenCalledWith(
      "[Facebook Page check] @studio could not be checked:",
      expect.stringContaining("Connection terminated unexpectedly")
    );
    // The gap holds after the failed account too.
    expect(sleeps).toEqual([FACEBOOK_PAGE_READ_GAP_MS]);
  });

  it("never logs a token or a response body", async () => {
    const log = vi.mocked(console.log);
    await sweep();
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain("[Facebook Page check] @studio: found (Studio Page)");
    expect(logged).not.toContain("local-test-token");
    expect(logged).not.toContain("instagram_business_account");
  });
});
