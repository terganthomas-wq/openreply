/**
 * B9: the product's own name, the one place the interface, the page titles,
 * the home-screen manifest and the e-mails take it from.
 *
 * A code constant, not an environment variable: the web app and the worker
 * deploy from the same commit, so both always say the same. Changing the
 * name is this one line plus a deploy of both. The name is provisional until
 * the owner decides; it must match the Meta app's display name, and it must
 * not contain a Meta mark (no "Insta", "gram", "Facebook", "Meta", ...).
 *
 * Client-safe: no imports.
 */

export const PRODUCT_NAME = "sustainabim DM";

/**
 * The open-source project this product is based on, named only on the
 * licence page (/licenses, linked as "Licences"), and its licence.
 */
export const UPSTREAM_PROJECT = "OpenReply";
export const UPSTREAM_LICENCE = "MIT";

// A display name RFC 5322 takes as it is (the same form as "OpenReply Login"
// in the old EMAIL_FROM values); anything else goes in quotes.
const PLAIN_DISPLAY_NAME = /^[A-Za-z0-9 .-]+$/;

/**
 * The sender of every e-mail: `<name> <address>`, with the address from
 * EMAIL_FROM, which may be "Name <address>" or a bare address. A display
 * name in EMAIL_FROM is ignored, so today's values keep working unchanged.
 * Undefined when EMAIL_FROM is unset or holds no address.
 */
export function productSender(
  configured: string | undefined,
  name: string = PRODUCT_NAME
): string | undefined {
  const value = configured?.trim();
  if (!value) return undefined;
  const bracketed = /<([^<>]*)>\s*$/.exec(value);
  const address = bracketed
    ? bracketed[1].trim()
    : /[<>]/.test(value)
      ? ""
      : value;
  if (!address) return undefined;
  const display = PLAIN_DISPLAY_NAME.test(name)
    ? name
    : `"${name.replace(/(["\\])/g, "\\$1")}"`;
  return `${display} <${address}>`;
}
