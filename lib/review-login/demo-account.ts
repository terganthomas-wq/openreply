/**
 * B3 (Meta submission plan, part B, plan S5 amendment C): the operator's
 * demo account stays connected during the app review.
 *
 * A deleted account takes its campaigns, contacts and logs with it, and the
 * reviewers could not set the demo up again. In a workspace with reviewDemo
 * the account with the earliest connectedAt is the operator's demo account:
 * the operator connects it first, before any reviewer can sign in, and a
 * reconnect keeps connectedAt (app/api/instagram/callback/route.ts). No
 * column and no production write: the rule is the order.
 *
 * - `POST /api/instagram/disconnect` refuses it (403 demo_account_locked)
 *   and deletes nothing; Settings shows "Demo account: stays connected
 *   during the review" in place of "Disconnect".
 * - Every other disconnect in a demo workspace works and also e-mails the
 *   operators (OPERATOR_EMAILS; nobody while it is unset), with the web
 *   app's own transport.
 */

import { prisma } from "@/lib/db/client";
import { resolveLocale } from "@/lib/i18n";
export { DEMO_ACCOUNT_LOCKED, demoAccountIdOf } from "@/lib/review-login/demo-access";
import { buildDemoDisconnectEmail } from "@/lib/ops/demo-disconnect-email";
import { hashedRecipient } from "@/lib/ops/incident-mail";
import { mailTransportFromEnv, type MailTransport } from "@/lib/ops/mail";
import { operatorEmails } from "@/lib/ops/operators";

/** The demo workspace's demo account, by the same order as demoAccountIdOf. */
export async function findDemoAccountId(workspaceId: string): Promise<string | null> {
  const first = await prisma.instagramAccount.findFirst({
    where: { workspaceId },
    orderBy: [{ connectedAt: "asc" }, { id: "asc" }],
    select: { id: true },
  });
  return first?.id ?? null;
}

type Env = Record<string, string | undefined>;

/**
 * The e-mail to the operators after a disconnect in the demo workspace, one
 * per person with an Idempotency-Key that is the same for every try. Never
 * throws: the account is gone either way, and the WARNING event of the
 * disconnect stays.
 */
export async function mailDemoDisconnect(
  {
    accountId,
    username,
    campaigns,
    contacts,
    at = new Date(),
  }: { accountId: string; username: string; campaigns: number; contacts: number; at?: Date },
  {
    env = process.env,
    transport = mailTransportFromEnv(env),
  }: { env?: Env; transport?: MailTransport | null } = {}
): Promise<{ sent: number; failed: number }> {
  const recipients = operatorEmails(env);
  if (recipients.length === 0) return { sent: 0, failed: 0 };
  if (!transport) {
    console.warn("[Demo workspace] No e-mail settings: the operators get no e-mail about the disconnect");
    return { sent: 0, failed: 0 };
  }
  const locale = resolveLocale(env.DEFAULT_LOCALE) === "de" ? "de" : "en";
  const email = buildDemoDisconnectEmail({ locale, username, campaigns, contacts, at });
  let sent = 0;
  let failed = 0;
  for (const to of recipients) {
    try {
      const result = await transport.send({
        to,
        ...email,
        idempotencyKey: `demo-disconnect:${accountId}:${hashedRecipient(to)}`,
      });
      if (result.ok) {
        sent += 1;
      } else {
        failed += 1;
        console.error("[Demo workspace] The disconnect e-mail was not sent:", result.error);
      }
    } catch (error) {
      failed += 1;
      console.error(
        "[Demo workspace] The disconnect e-mail was not sent:",
        error instanceof Error ? error.name : "unknown error"
      );
    }
  }
  return { sent, failed };
}
