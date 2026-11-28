/**
 * B5 (Meta submission plan, part B): the e-mail to the workspace's owners and
 * admins when someone asks for a person in a DM (lib/conversation/control-messages.ts).
 * The words are lib/ops/handoff-email.ts; who gets it, the one e-mail per
 * person and the retries are those of every incident e-mail
 * (lib/ops/incident-mail.ts): the app review's demo workspace goes to the
 * installation's operators (OPERATOR_EMAILS) instead of its owner.
 *
 * At most one e-mail per contact in 24 hours: the claim is on the contact
 * row (handoffMailSentAt), taken only from the state it was read in, so a
 * copy of the job, a retry or a second "Mensch" within the day sends none.
 * The claim goes back only when nobody got the e-mail and a send got no
 * answer; the next try then uses the same Idempotency-Keys. Without e-mail
 * settings nothing is claimed, and the hand-off works all the same.
 */

import { prisma } from "@/lib/db/client";
import { isLocale } from "@/lib/i18n/locale";
import type { AlertLocale } from "@/lib/ops/connection-alert-email";
import { buildHandoffEmail } from "@/lib/ops/handoff-email";
import {
  hashedRecipient,
  sendIncidentMail,
  type IncidentMailOutcome,
} from "@/lib/ops/incident-mail";
import { mailTransportFromEnv, type MailTransport } from "@/lib/ops/mail";

/** At most one hand-off e-mail per contact in this time. */
export const HANDOFF_MAIL_INTERVAL_MS = 24 * 60 * 60_000;
/** The Diagnostics event of a hand-off e-mail that went out. */
export const HANDOFF_MAIL_EVENT = "handoff-mail";

// Accounts already told about having nobody to e-mail, in this process.
const warnedNoRecipients = new Set<string>();

function mailLocale(env: Record<string, string | undefined>): AlertLocale {
  const value = env.DEFAULT_LOCALE;
  return isLocale(value) && value === "de" ? "de" : "en";
}

/** One e-mail to one person, the same for every try. */
export function handoffIdempotencyKey(contactId: string, requestedAt: Date, to: string): string {
  return `handoff:${contactId}:${requestedAt.getTime()}:${hashedRecipient(to)}`;
}

export type HandoffMailOutcome = IncidentMailOutcome | "not-due";

/**
 * Send the hand-off e-mail for this request, unless one went out for the
 * contact in the last 24 hours. Never throws for a failed send; a database
 * error is thrown before anything is sent.
 */
export async function sendHandoffMail(
  {
    contactId,
    account,
    person,
    requestedAt,
    pausedUntil,
    tag,
    confirmation,
  }: {
    contactId: string;
    /** The business account: its row id, workspace and handle. */
    account: { id: string; workspaceId: string; username: string };
    /** The person's handle, when it is known. */
    person: string | null;
    requestedAt: Date;
    pausedUntil: Date;
    tag: string;
    confirmation: boolean;
  },
  {
    now = Date.now(),
    transport = mailTransportFromEnv(),
    env = process.env,
  }: {
    now?: number;
    transport?: MailTransport | null;
    env?: Record<string, string | undefined>;
  } = {}
): Promise<HandoffMailOutcome> {
  const row = await prisma.contact.findUnique({
    where: { id: contactId },
    select: { handoffMailSentAt: true },
  });
  if (!row) return "not-due";
  const previous = row.handoffMailSentAt;
  if (previous && now - previous.getTime() < HANDOFF_MAIL_INTERVAL_MS) return "not-due";
  const sentAt = new Date(now);

  return sendIncidentMail({
    account,
    label: "Hand-off",
    noRecipientsLabel: "Hand-off e-mail",
    warnedNoRecipients,
    transport,
    claim: async () => {
      const claim = await prisma.contact.updateMany({
        where: { id: contactId, handoffMailSentAt: previous },
        data: { handoffMailSentAt: sentAt },
      });
      return claim.count === 1;
    },
    release: async () => {
      await prisma.contact.updateMany({
        where: { id: contactId, handoffMailSentAt: sentAt },
        data: { handoffMailSentAt: previous },
      });
    },
    build: () =>
      buildHandoffEmail({
        locale: mailLocale(env),
        account: account.username,
        person,
        requestedAt,
        pausedUntil,
        tag,
        confirmation,
        appUrl: env.NEXTAUTH_URL ?? null,
      }),
    idempotencyKey: (to) => handoffIdempotencyKey(contactId, requestedAt, to),
    // No handle and no IGSID: the contact's id names the row a deletion removes.
    event: { kind: HANDOFF_MAIL_EVENT, account: account.username, contactId },
    retryNote: "a later hand-off request of this person tries again",
    refusalNote: "not tried again for this person within 24 hours",
  });
}

/** Tests: forget which accounts were warned about having no recipients. */
export function resetHandoffMailWarnings(): void {
  warnedNoRecipients.clear();
}
