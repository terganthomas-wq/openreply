/**
 * S9-A1 (Meta submission plan, part B, Sammel-Stufe): "Sign out" in the
 * sidebar. The server action signs out through Auth.js and lands on
 * /login?ended=1. Before that, the form empties the tab's sessionStorage (the
 * Inbox's copies hold DM texts, handles and IGSIDs) and removes the two
 * localStorage keys of an unfinished CSV import, so the import never goes on
 * in the next account signed in on that browser; the demo notice's key
 * stays. The button is there for every reader, in the demo workspace too.
 *
 * Auth.js is a mock and the browser's storages are in-memory stand-ins. The
 * form's action is the one the sidebar's render gave the form element, as a
 * click on the button would run it.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockSignOut } = vi.hoisted(() => ({ mockSignOut: vi.fn() }));
// The elements of the renders, with their props.
const ui = vi.hoisted(() => ({
  elements: [] as { type: unknown; props: Record<string, unknown> }[],
}));

vi.mock("@/lib/auth", () => ({ signOut: mockSignOut }));
vi.mock("next/navigation", () => ({ usePathname: () => "/dashboard" }));
// JSX compiles to these: every element is noted with its props.
vi.mock("react/jsx-dev-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react/jsx-dev-runtime")>();
  const make = actual.jsxDEV as (type: unknown, props: Record<string, unknown>, ...rest: unknown[]) => unknown;
  return {
    ...actual,
    jsxDEV: (type: unknown, props: Record<string, unknown>, ...rest: unknown[]) => {
      ui.elements.push({ type, props });
      return make(type, props, ...rest);
    },
  };
});
vi.mock("react/jsx-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react/jsx-runtime")>();
  type Make = (type: unknown, props: Record<string, unknown>, ...rest: unknown[]) => unknown;
  const noted =
    (make: Make): Make =>
    (type, props, ...rest) => {
      ui.elements.push({ type, props });
      return make(type, props, ...rest);
    };
  return { ...actual, jsx: noted(actual.jsx as Make), jsxs: noted(actual.jsxs as Make) };
});

import { signOutAction } from "../app/(dashboard)/sign-out-action";
import Sidebar from "../components/sidebar";
import type { Locale } from "../lib/i18n";
import { I18nProvider } from "../lib/i18n/provider";
import { IMPORT_ACCOUNT_KEY, IMPORT_QUEUE_KEY } from "../lib/import-queue";

class MemoryStorage {
  readonly items = new Map<string, string>();
  get length() {
    return this.items.size;
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.items.set(key, String(value));
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
  clear() {
    this.items.clear();
  }
}

// components/demo-notice.tsx: whether the upstream demo notice was dismissed.
const DEMO_NOTICE_KEY = "openreply:demo-notice-dismissed";

let session: MemoryStorage;
let local: MemoryStorage;

function sidebar(locale: Locale, { canManage = true, demo = false } = {}) {
  ui.elements.length = 0;
  const menu = createElement(Sidebar, {
    isOpen: false,
    onClose: () => {},
    workspaceName: "Studio",
    canManage,
    demo,
  });
  return renderToStaticMarkup(
    // A .ts test has no JSX, and the provider's props require children.
    // eslint-disable-next-line react/no-children-prop
    createElement(I18nProvider, { locale, children: menu })
  );
}

/** The sign-out form's action, as the last render gave it to the form. */
function formAction(): () => Promise<void> {
  const forms = ui.elements.filter(
    (element) => element.type === "form" && typeof element.props.action === "function"
  );
  expect(forms).toHaveLength(1);
  return forms[0].props.action as () => Promise<void>;
}

beforeEach(() => {
  mockSignOut.mockReset();
  session = new MemoryStorage();
  local = new MemoryStorage();
  vi.stubGlobal("window", { sessionStorage: session, localStorage: local });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the sign-out action", () => {
  it("signs out through Auth.js once and lands on the notice that the session ended", async () => {
    await signOutAction();
    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(mockSignOut).toHaveBeenCalledWith({ redirectTo: "/login?ended=1" });
  });
});

describe("the sign-out form", () => {
  beforeEach(() => {
    session.setItem("inbox:convs:account_1", JSON.stringify({ ts: 1, data: [{ id: "thread_a" }] }));
    session.setItem("inbox:msgs:thread_a", JSON.stringify({ ts: 1, data: [{ text: "A DM" }] }));
    session.setItem("inbox:selectedAccount", "account_1");
    session.setItem("posts:account_1", JSON.stringify({ ts: 1, data: ["post"] }));
    local.setItem(IMPORT_QUEUE_KEY, JSON.stringify([{ name: "Guide" }]));
    local.setItem(IMPORT_ACCOUNT_KEY, "account_1");
    local.setItem(DEMO_NOTICE_KEY, "1");
  });

  it("empties the tab's storage of the account first, then signs out", async () => {
    let seen: { session: string[]; local: string[] } | null = null;
    mockSignOut.mockImplementation(async () => {
      seen = { session: [...session.items.keys()], local: [...local.items.keys()] };
    });
    sidebar("de");

    await formAction()();

    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(mockSignOut).toHaveBeenCalledWith({ redirectTo: "/login?ended=1" });
    // When Auth.js was asked, the tab held nothing of the account any more.
    expect(seen).toEqual({ session: [], local: [DEMO_NOTICE_KEY] });
  });

  it("still signs out, and removes the import, when sessionStorage cannot be used", async () => {
    vi.stubGlobal("window", {
      get sessionStorage(): Storage {
        throw new Error("The operation is insecure.");
      },
      localStorage: local,
    });
    sidebar("en");

    await formAction()();

    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect([...local.items.keys()]).toEqual([DEMO_NOTICE_KEY]);
  });

  it("still signs out, and empties sessionStorage, when localStorage cannot be used", async () => {
    vi.stubGlobal("window", {
      sessionStorage: session,
      localStorage: {
        removeItem: () => {
          throw new Error("The operation is insecure.");
        },
      },
    });
    sidebar("en");

    await formAction()();

    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(session.items.size).toBe(0);
  });
});

describe("the button in the sidebar", () => {
  it.each([
    ["de", "Abmelden", { canManage: true }],
    ["de", "Abmelden", { canManage: false }],
    ["de", "Abmelden", { canManage: true, demo: true }],
    ["en", "Sign out", { canManage: true }],
    ["en", "Sign out", { canManage: false }],
    ["en", "Sign out", { canManage: true, demo: true }],
  ] as const)("says %s „%s“ for %o, under the workspace's name", (locale, label, reader) => {
    const html = sidebar(locale, reader);
    expect(html).toMatch(new RegExp(`<form[^>]*><button type="submit"[^>]*>${label}</button></form>`));
    expect(html.indexOf(label)).toBeGreaterThan(html.indexOf(">Studio</p>"));
    formAction();
  });
});
