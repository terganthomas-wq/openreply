/**
 * B2 (Meta submission plan, part B): the warning e-mails about the app
 * review's demo workspace (A1, A2, later B5's owner e-mail) go to the
 * installation's operators, OPERATOR_EMAILS, never to the reviewer address
 * that owns the workspace (no mailbox receives it). Every other workspace
 * keeps its owners and admins.
 *
 * Resend is fetch answered here; the database is the in-memory stand-in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeConnectionDb, fakeAccount } from "./helpers/fake-connection-db";

const state = vi.hoisted(() => ({
  db: null as unknown as import("./helpers/fake-connection-db").FakeConnectionDb,
}));
vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db.prisma;
  },
}));

import { incidentMailRecipients } from "../lib/ops/incident-mail";
import { resetConnectionAlertWarnings, sendConnectionAlert } from "../lib/ops/connection-alert";
import { RESEND_EMAILS_URL, resetMailWarnings } from "../lib/ops/mail";
import { isOperator, operatorEmails } from "../lib/ops/operators";

const NOW = new Date("2026-11-25T18:15:00.000Z").getTime();
const LOST_AT = new Date("2026-11-25T16:45:00.000Z");
let sentTo: string[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  state.db = new FakeConnectionDb();
  state.db.users.push(
    { id: "u_owner", email: "owner@example.test" },
    { id: "u_admin", email: "admin@example.test" },
    { id: "u_reviewer", email: "reviewer@example.test" }
  );
  state.db.workspaces.push(
    { id: "workspace_1", ownerId: "u_owner" },
    { id: "demo_ws", ownerId: "u_reviewer", reviewDemo: true }
  );
  state.db.members.push(
    { workspaceId: "workspace_1", userId: "u_owner", role: "OWNER", createdAt: new Date(NOW - 7200_000) },
    { workspaceId: "workspace_1", userId: "u_admin", role: "ADMIN", createdAt: new Date(NOW - 3600_000) },
    { workspaceId: "demo_ws", userId: "u_reviewer", role: "OWNER", createdAt: new Date(NOW - 3600_000) }
  );
  state.db.accounts.push(
    fakeAccount({
      id: "demo_account",
      workspaceId: "demo_ws",
      instagramId: "ig_demo",
      username: "demo.account",
      connectionCheckFailedAt: LOST_AT,
      connectionLostAt: LOST_AT,
      connectionLostReason: "missing (Meta 100/33)",
    })
  );
  sentTo = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) !== RESEND_EMAILS_URL) throw new Error(`unexpected ${String(input)}`);
      sentTo.push(...(JSON.parse(String(init?.body)).to as string[]));
      return Response.json({ id: `email_${sentTo.length}` });
    })
  );
  vi.stubEnv("RESEND_API_KEY", "re_test_only");
  vi.stubEnv("EMAIL_FROM", "alerts@example.test");
  vi.stubEnv("EMAIL_SERVER", "");
  vi.stubEnv("NEXTAUTH_URL", "https://dm.example.test");
  vi.stubEnv("DEFAULT_LOCALE", "de");
  vi.stubEnv("OPERATOR_EMAILS", "operator@example.test");
  resetMailWarnings();
  resetConnectionAlertWarnings();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function demoAccount() {
  const row = state.db.account("demo_account");
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    username: row.username,
    connectionLostAt: row.connectionLostAt,
    connectionLostReason: row.connectionLostReason,
    connectionAlertSentAt: row.connectionAlertSentAt,
    connectionAlertCount: row.connectionAlertCount,
    connectionAllClearSentAt: row.connectionAllClearSentAt,
    connectionAlertRearmedAt: row.connectionAlertRearmedAt,
  };
}

describe("who gets the e-mails about the demo workspace", () => {
  it("exactly the operators, never its owner (the reviewer address)", async () => {
    vi.stubEnv("OPERATOR_EMAILS", " Operator@Example.test, second@example.test,operator@example.test ");
    expect(await incidentMailRecipients("demo_ws")).toEqual([
      "operator@example.test",
      "second@example.test",
    ]);
  });

  it("nobody while OPERATOR_EMAILS is unset", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "");
    expect(await incidentMailRecipients("demo_ws")).toEqual([]);
  });

  it("everyone else unchanged: a normal workspace keeps its owners and admins", async () => {
    expect(await incidentMailRecipients("workspace_1")).toEqual([
      "owner@example.test",
      "admin@example.test",
    ]);
  });

  it("sends the lost-connection alert of the demo account to the operator only", async () => {
    expect(await sendConnectionAlert(demoAccount(), { env: process.env })).toBe("sent");
    expect(sentTo).toEqual(["operator@example.test"]);
  });

  it("sends nothing and warns once per process without operators", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "");
    expect(await sendConnectionAlert(demoAccount(), { env: process.env })).toBe("no-recipients");
    expect(await sendConnectionAlert(demoAccount(), { env: process.env })).toBe("no-recipients");
    expect(sentTo).toEqual([]);
    const warnings = state.db.events.filter((event) => event.level === "WARNING");
    expect(warnings).toHaveLength(1);
    expect(warnings[0].message).toContain("OPERATOR_EMAILS");
  });
});

describe("OPERATOR_EMAILS", () => {
  it("takes valid addresses only, each once, lower case, at most 20", () => {
    const many = Array.from({ length: 25 }, (_, i) => `op${i}@example.test`).join(",");
    expect(operatorEmails({ OPERATOR_EMAILS: many })).toHaveLength(20);
    expect(operatorEmails({ OPERATOR_EMAILS: "no-address, a@b, OK@Example.test" })).toEqual([
      "ok@example.test",
    ]);
    expect(operatorEmails({})).toEqual([]);
  });

  it("tells an operator by the address", () => {
    const env = { OPERATOR_EMAILS: "operator@example.test" };
    expect(isOperator("Operator@Example.test", env)).toBe(true);
    expect(isOperator("owner@example.test", env)).toBe(false);
    expect(isOperator(null, env)).toBe(false);
  });
});
