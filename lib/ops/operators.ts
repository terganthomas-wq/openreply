/**
 * The operators of this installation: OPERATOR_EMAILS, comma separated, set
 * for the web app and the worker alike (deploy/make-env.mjs writes the
 * dashboard login address). B2 (Meta submission plan, part B): they get the
 * e-mails about the app review's demo workspace in place of its owner, the
 * reviewer address, which no mailbox receives (lib/ops/incident-mail.ts).
 *
 * Valid addresses only, each once, lower case, at most 20. Unset or empty:
 * nobody. Pure: no database, no clock.
 */

const MAX_OPERATORS = 20;
const ADDRESS = /^[^@\s,;<>()"']+@[^@\s,;<>()"']+\.[^@\s,;<>()"']+$/;

export function operatorEmails(
  env: Record<string, string | undefined> = process.env
): string[] {
  const seen = new Set<string>();
  for (const entry of (env.OPERATOR_EMAILS ?? "").split(",")) {
    const address = entry.trim().toLowerCase();
    if (!address || address.length > 254 || !ADDRESS.test(address)) continue;
    seen.add(address);
    if (seen.size === MAX_OPERATORS) break;
  }
  return [...seen];
}

/** Whether an address belongs to an operator of this installation. */
export function isOperator(
  email: string | null | undefined,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (!email) return false;
  return operatorEmails(env).includes(email.trim().toLowerCase());
}
