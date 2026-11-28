/**
 * B5 (Meta submission plan, part B): the e-mail when someone asks for a
 * person in a DM. Its words (German with "du" and Berlin time, English in
 * UTC; until when or until resumed; with or without a confirmation), what it
 * never contains (the person's message, an id, the person's handle in the
 * subject, a link to one contact), and how it is sent: at most one per
 * contact in 24 hours, claimed on the contact row and given back only after
 * a send without an answer; the app review's demo workspace e-mails its
 * operators only (plan S7 amendment G).
 *
 * The database is a stand-in and the transport records what it was given.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    contact: { findUnique: vi.fn(), updateMany: vi.fn() },
    workspace: { findUnique: vi.fn() },
    workspaceMember: { findMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
}));
vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import { PRODUCT_NAME } from "../lib/brand";
import { PAUSED_UNTIL_RESUMED_MS } from "../lib/conversation/automation-block";
import { buildHandoffEmail, handoffLinks } from "../lib/ops/handoff-email";
import {
  handoffIdempotencyKey,
  resetHandoffMailWarnings,
  sendHandoffMail,
} from "../lib/ops/handoff-mail";
import { hashedRecipient } from "../lib/ops/incident-mail";
import type { MailMessage, MailResult, MailTransport } from "../lib/ops/mail";

const NOW = Date.parse("2026-11-27T14:05:00.000Z");
const HOUR = 60 * 60_000;
const REQUESTED = new Date(NOW - 60_000);
const ACCOUNT = { id: "account_1", workspaceId: "workspace_1", username: "studio" };

const input = {
  locale: "de" as const,
  account: "studio",
  person: "reader_one",
  requestedAt: REQUESTED,
  pausedUntil: new Date(NOW + 72 * HOUR),
  tag: "Mensch gewünscht",
  confirmation: true,
  appUrl: "https://dm.example.test/",
};

function transport(results: MailResult[] = []): MailTransport & { sent: MailMessage[] } {
  const sent: MailMessage[] = [];
  return {
    name: "resend",
    sent,
    async send(message) {
      sent.push(message);
      return results.shift() ?? { ok: true };
    },
  };
}

beforeEach(() => {
  resetHandoffMailWarnings();
  mockPrisma.contact.findUnique.mockReset().mockResolvedValue({ handoffMailSentAt: null });
  mockPrisma.contact.updateMany.mockReset().mockResolvedValue({ count: 1 });
  mockPrisma.workspace.findUnique.mockReset().mockResolvedValue({
    reviewDemo: false,
    owner: { email: "owner@example.test", workspaceMembers: [{ role: "OWNER" }] },
  });
  mockPrisma.workspaceMember.findMany.mockReset().mockResolvedValue([
    { user: { email: "admin@example.test" } },
  ]);
  mockPrisma.operationalEvent.create.mockReset().mockResolvedValue({});
});

describe("the hand-off e-mail's words", () => {
  it("say in German who asked, when (Berlin time) and on which account, what happened and what to do", () => {
    const email = buildHandoffEmail(input);

    expect(email.subject).toBe("Jemand möchte mit dir persönlich schreiben (@studio)");
    expect(email.text).toContain(
      "@reader_one hat dir am 27.11.2026 um 15:04 Uhr auf deinem Instagram-Konto @studio geschrieben und möchte mit einem Menschen sprechen."
    );
    expect(email.text).toContain("Automatische Nachrichten an diese Person sind pausiert bis 30.11.2026, 15:05 Uhr.");
    expect(email.text).toContain("Der Kontakt hat den Tag „Mensch gewünscht“ bekommen.");
    expect(email.text).toContain("Die Person bekommt die Bestätigung, die du gespeichert hast.");
    expect(email.text).toContain("Antworte direkt in Instagram oder im Posteingang: https://dm.example.test/inbox");
    expect(email.text).toContain("Automatik fort: https://dm.example.test/contacts?automation=paused");
    expect(email.text).toContain(PRODUCT_NAME);
    expect(email.html).toContain("@reader_one");
    expect(email.html).toContain('<html lang="de">');
  });

  it("say in English, in UTC, until resumed and without a confirmation", () => {
    const email = buildHandoffEmail({
      ...input,
      locale: "en",
      person: null,
      pausedUntil: new Date(PAUSED_UNTIL_RESUMED_MS),
      confirmation: false,
      tag: "",
    });

    expect(email.subject).toBe("Someone asked to talk to a person (@studio)");
    expect(email.text).toContain("Someone (no handle known) wrote to your Instagram account @studio on 27 November 2026 at 14:04 UTC");
    expect(email.text).toContain("Automated messages to this person are paused until you resume them.");
    expect(email.text).toContain("The person gets no confirmation, because you have not saved a text for it yet.");
    expect(email.text).not.toContain("got the tag");
  });

  it("never name the person in the subject, nor carry an id or a link to one contact", () => {
    const email = buildHandoffEmail(input);
    const all = `${email.subject}\n${email.text}\n${email.html}`;

    expect(email.subject).not.toContain("reader_one");
    expect(all).not.toMatch(/contact_|account_1|\/contacts\/[A-Za-z0-9]/);
    expect(all).not.toMatch(/<img|utm_|\?r=/);
  });

  it("go without links when the worker does not know the app's address", () => {
    expect(handoffLinks(null)).toEqual({ inbox: null, contacts: null });
    expect(handoffLinks("dm.example.test")).toEqual({ inbox: null, contacts: null });
    const email = buildHandoffEmail({ ...input, appUrl: null });
    expect(email.text).toContain(`im Posteingang von ${PRODUCT_NAME}.`);
    expect(email.text).not.toContain("http");
  });
});

describe("sending the hand-off e-mail", () => {
  const send = (mail: MailTransport, now = NOW, env: Record<string, string | undefined> = {}) =>
    sendHandoffMail(
      {
        contactId: "contact_1",
        account: ACCOUNT,
        person: "reader_one",
        requestedAt: REQUESTED,
        pausedUntil: new Date(NOW + 72 * HOUR),
        tag: "Mensch gewünscht",
        confirmation: false,
      },
      { now, transport: mail, env: { DEFAULT_LOCALE: "de", NEXTAUTH_URL: "https://dm.example.test", ...env } }
    );

  it("claims it on the contact row and sends one e-mail to each owner and admin", async () => {
    const mail = transport();

    expect(await send(mail)).toBe("sent");

    expect(mockPrisma.contact.updateMany).toHaveBeenCalledWith({
      where: { id: "contact_1", handoffMailSentAt: null },
      data: { handoffMailSentAt: new Date(NOW) },
    });
    expect(mail.sent.map((message) => message.to)).toEqual(["owner@example.test", "admin@example.test"]);
    expect(mail.sent[0].idempotencyKey).toBe(
      `handoff:contact_1:${REQUESTED.getTime()}:${hashedRecipient("owner@example.test")}`
    );
    expect(handoffIdempotencyKey("contact_1", REQUESTED, "Owner@Example.test ")).toBe(mail.sent[0].idempotencyKey);
    // The event names no address and no person.
    const event = mockPrisma.operationalEvent.create.mock.calls[0][0].data;
    expect(JSON.stringify(event)).not.toMatch(/@example\.test|reader_one/);
    expect(event.payload).toMatchObject({ kind: "handoff-mail", contactId: "contact_1", recipients: 2 });
  });

  it("sends none within 24 hours of the last one", async () => {
    mockPrisma.contact.findUnique.mockResolvedValue({ handoffMailSentAt: new Date(NOW - 23 * HOUR) });
    const mail = transport();

    expect(await send(mail)).toBe("not-due");
    expect(mail.sent).toHaveLength(0);
    expect(mockPrisma.contact.updateMany).not.toHaveBeenCalled();
  });

  it("claims it once when two jobs send at the same moment", async () => {
    mockPrisma.contact.updateMany.mockResolvedValue({ count: 0 });
    const mail = transport();

    expect(await send(mail)).toBe("taken");
    expect(mail.sent).toHaveLength(0);
  });

  it("gives the claim back after a send without an answer, and keeps it after a refusal", async () => {
    const previous = new Date(NOW - 25 * HOUR);
    mockPrisma.contact.findUnique.mockResolvedValue({ handoffMailSentAt: previous });
    const lost = transport([
      { ok: false, transient: true, error: "timeout" },
      { ok: false, transient: true, error: "timeout" },
    ]);

    expect(await send(lost)).toBe("failed");
    expect(mockPrisma.contact.updateMany).toHaveBeenLastCalledWith({
      where: { id: "contact_1", handoffMailSentAt: new Date(NOW) },
      data: { handoffMailSentAt: previous },
    });

    mockPrisma.contact.updateMany.mockClear();
    const refused = transport([
      { ok: false, transient: false, error: "422" },
      { ok: false, transient: false, error: "422" },
    ]);
    expect(await send(refused)).toBe("failed");
    expect(mockPrisma.contact.updateMany).toHaveBeenCalledTimes(1);
  });

  it("goes only to the operators for the app review's demo workspace", async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({
      reviewDemo: true,
      owner: { email: "reviewer@example.test", workspaceMembers: [{ role: "OWNER" }] },
    });
    vi.stubEnv("OPERATOR_EMAILS", "operator@example.test");
    const mail = transport();

    expect(await send(mail)).toBe("sent");
    expect(mail.sent.map((message) => message.to)).toEqual(["operator@example.test"]);
    vi.unstubAllEnvs();
  });

  it("claims nothing without e-mail settings", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      await sendHandoffMail(
        {
          contactId: "contact_1",
          account: ACCOUNT,
          person: null,
          requestedAt: REQUESTED,
          pausedUntil: new Date(NOW + HOUR),
          tag: "",
          confirmation: false,
        },
        { now: NOW, transport: null, env: {} }
      )
    ).toBe("no-mail");
    expect(mockPrisma.contact.updateMany).not.toHaveBeenCalled();
  });
});
