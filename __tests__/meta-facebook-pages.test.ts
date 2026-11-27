/**
 * B4 (Meta submission plan, part B): reading the Facebook Pages a Unified
 * login granted (`GET /me/accounts`, pages_show_list) and the permissions
 * debug_token lists. Meta is fetch answered here, never called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getGrantedFacebookPages,
  getUnifiedTokenInfo,
  PermissionError,
  RateLimitError,
} from "../lib/meta/client";

const fetchMock = vi.fn();
const AUTH = { accessToken: "local-test-token", unifiedLogin: true, instagramId: "ig_1" };

function graphError(code: number, status = 400) {
  return Response.json(
    { error: { message: "Refused for this test", type: "OAuthException", code, fbtrace_id: "trace" } },
    { status }
  );
}
function page(n: number, next?: string) {
  return Response.json({
    data: Array.from({ length: 2 }, (_, i) => ({
      id: `page_${n}_${i}`,
      name: `Page ${n}.${i}`,
      instagram_business_account: { id: `ig_${n}_${i}` },
    })),
    ...(next ? { paging: { next } } : {}),
  });
}
const requests = () =>
  fetchMock.mock.calls.map(([input, init]) => ({
    url: new URL(String(input)),
    init: init as RequestInit,
  }));

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("META_GRAPH_API_VERSION", "v25.0");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("getGrantedFacebookPages", () => {
  it("asks /me/accounts on graph.facebook.com for id, name and the linked account, with the token in the header only", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        data: [
          { id: "page_1", name: "Studio Page", instagram_business_account: { id: "ig_1" } },
          { id: "page_2", name: "Second Page" },
        ],
      })
    );

    const read = await getGrantedFacebookPages(AUTH);

    expect(read).toEqual({
      pages: [
        { id: "page_1", name: "Studio Page", instagramAccountId: "ig_1" },
        { id: "page_2", name: "Second Page", instagramAccountId: null },
      ],
      linkReadable: true,
      complete: true,
    });
    expect(requests()).toHaveLength(1);
    const [{ url, init }] = requests();
    expect(url.origin).toBe("https://graph.facebook.com");
    expect(url.pathname).toBe("/v25.0/me/accounts");
    expect(url.searchParams.get("fields")).toBe("id,name,instagram_business_account");
    expect(url.searchParams.get("limit")).toBe("100");
    // Never the Page tokens, never the token in a URL.
    expect(url.searchParams.get("fields")).not.toContain("access_token");
    expect(url.searchParams.has("access_token")).toBe(false);
    expect(url.toString()).not.toContain("local-test-token");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer local-test-token");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("answers an empty list with no Pages, not an error (as seen on 26.11.2026)", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ data: [] }));
    await expect(getGrantedFacebookPages(AUTH)).resolves.toEqual({
      pages: [],
      linkReadable: true,
      complete: true,
    });
  });

  it("follows Meta's next link with the same header, up to 5 reads, and says when more are left", async () => {
    const next = (n: number) =>
      `https://graph.facebook.com/v25.0/me/accounts?fields=id%2Cname%2Cinstagram_business_account&limit=100&after=cursor_${n}`;
    for (let n = 1; n <= 6; n++) fetchMock.mockResolvedValueOnce(page(n, next(n)));

    const read = await getGrantedFacebookPages(AUTH);

    expect(requests()).toHaveLength(5);
    expect(read.complete).toBe(false);
    expect(read.pages).toHaveLength(10);
    for (const { url, init } of requests()) {
      expect(url.searchParams.has("access_token")).toBe(false);
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer local-test-token");
    }
    expect(requests()[1].url.searchParams.get("after")).toBe("cursor_1");
  });

  it("is complete when the last page has no next link", async () => {
    fetchMock
      .mockResolvedValueOnce(page(1, "https://graph.facebook.com/v25.0/me/accounts?after=c1"))
      .mockResolvedValueOnce(page(2));
    const read = await getGrantedFacebookPages(AUTH);
    expect(requests()).toHaveLength(2);
    expect(read).toEqual(expect.objectContaining({ complete: true, linkReadable: true }));
    expect(read.pages).toHaveLength(4);
  });

  it("never follows a next link to another host", async () => {
    fetchMock.mockResolvedValueOnce(page(1, "https://example.test/me/accounts?after=c1"));
    const read = await getGrantedFacebookPages(AUTH);
    expect(requests()).toHaveLength(1);
    expect(read.complete).toBe(true);
  });

  it.each([10, 100, 200])(
    "reads id and name once more when Meta refuses the first read with %i, and says the link is not readable",
    async (code) => {
      fetchMock
        .mockResolvedValueOnce(graphError(code))
        .mockResolvedValueOnce(
          Response.json({
            data: [{ id: "page_1", name: "Studio Page", instagram_business_account: { id: "ig_1" } }],
          })
        );

      const read = await getGrantedFacebookPages(AUTH);

      expect(requests().map(({ url }) => url.searchParams.get("fields"))).toEqual([
        "id,name,instagram_business_account",
        "id,name",
      ]);
      // Without the field nothing is linked, even if Meta sent one.
      expect(read).toEqual({
        pages: [{ id: "page_1", name: "Studio Page", instagramAccountId: null }],
        linkReadable: false,
        complete: true,
      });
    }
  );

  it("throws a refused second read", async () => {
    fetchMock.mockResolvedValueOnce(graphError(10)).mockResolvedValueOnce(graphError(10));
    await expect(getGrantedFacebookPages(AUTH)).rejects.toBeInstanceOf(PermissionError);
    expect(requests()).toHaveLength(2);
  });

  it("tries nothing else after a request limit or a token error", async () => {
    fetchMock.mockResolvedValueOnce(graphError(4));
    await expect(getGrantedFacebookPages(AUTH)).rejects.toBeInstanceOf(RateLimitError);
    fetchMock.mockResolvedValueOnce(graphError(190));
    await expect(getGrantedFacebookPages(AUTH)).rejects.toMatchObject({ code: 190 });
    expect(requests()).toHaveLength(2);
  });

  it("falls back only for the first read: a refused later page is thrown", async () => {
    fetchMock
      .mockResolvedValueOnce(page(1, "https://graph.facebook.com/v25.0/me/accounts?after=c1"))
      .mockResolvedValueOnce(graphError(100));
    await expect(getGrantedFacebookPages(AUTH)).rejects.toBeInstanceOf(PermissionError);
    expect(requests()).toHaveLength(2);
  });

  it("refuses an Instagram Login token: graph.instagram.com has no Pages", async () => {
    await expect(getGrantedFacebookPages("instagram-login-token")).rejects.toThrow(
      "Unified login"
    );
    await expect(
      getGrantedFacebookPages({ accessToken: "t", unifiedLogin: false })
    ).rejects.toThrow("Unified login");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names the Page by its id when Meta sends no name, and skips entries without an id", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ data: [{ id: "page_1" }, { name: "No id" }, { id: "" }] })
    );
    const read = await getGrantedFacebookPages(AUTH);
    expect(read.pages).toEqual([{ id: "page_1", name: "page_1", instagramAccountId: null }]);
  });
});

describe("getUnifiedTokenInfo", () => {
  it("reads the expiry and the permission names from one debug_token call", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        data: {
          expires_at: 1_900_000_000,
          scopes: ["instagram_basic", "pages_show_list", 42],
        },
      })
    );

    await expect(getUnifiedTokenInfo("suat", "app", "secret")).resolves.toEqual({
      expiresAt: new Date(1_900_000_000 * 1000),
      scopes: ["instagram_basic", "pages_show_list"],
    });
    expect(requests()).toHaveLength(1);
    expect(requests()[0].url.pathname).toBe("/v25.0/debug_token");
  });

  it("knows no expiry for a token that never expires, and no scopes when Meta lists none", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ data: { expires_at: 0 } }));
    await expect(getUnifiedTokenInfo("suat", "app", "secret")).resolves.toEqual({
      expiresAt: null,
      scopes: null,
    });
  });
});
