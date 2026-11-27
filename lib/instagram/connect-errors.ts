/**
 * B3 (Meta submission plan, part B): why a connect failed, in one of six
 * kinds the owner gets in plain words (Settings, components/
 * instagram-connect-notice.tsx). Meta's own text never reaches the URL or
 * the page; it goes to Diagnostics with the kind and the step it failed at.
 *
 * Server only: it tells Meta's error classes apart.
 */

import { isMetaLimitCode } from "@/lib/meta/limits";
import { MetaApiError, NoInstagramAccountError } from "@/lib/meta/client";
import type { ConnectFailureKind } from "@/lib/instagram/connect-flow";

/**
 * Where in the callback it failed: the code exchange, the token (the
 * Instagram Login swap; Unified login's debug_token never fails a connect),
 * the granted accounts, or one account (its profile, its subscription, its
 * row). The Page read never fails a connect.
 */
export type ConnectStep = "exchange" | "token" | "assets" | "account";

/** Meta no longer accepts the token. */
const TOKEN_CODES: readonly number[] = [190, 102, 463, 467];

function isTimeout(error: unknown): boolean {
  return (
    error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

export function classifyConnectError(error: unknown, step: ConnectStep): ConnectFailureKind {
  if (error instanceof NoInstagramAccountError) return "no_account";
  if (error instanceof MetaApiError) {
    const code = error.code;
    if (isMetaLimitCode(code)) return "rate_limited";
    if (TOKEN_CODES.includes(code)) return "expired";
    if (code === 10 || (code >= 200 && code <= 299) || (code === 100 && error.subcode === 33)) {
      return "permission";
    }
    // Meta's own "try again later" (1, 2), or an error page without a body.
    if (code === 1 || code === 2 || (code >= 500 && code <= 599)) return "unavailable";
    return "unknown";
  }
  // fetch's network failure, or a request given up.
  if (error instanceof TypeError || isTimeout(error)) return "unavailable";
  // The code exchange throws a plain Error with Meta's answer: an expired
  // or already used code, or a redirect that does not match.
  if (step === "exchange" && error instanceof Error) return "expired";
  return "unknown";
}

/** At most this much of the reason goes into the Diagnostics message. */
const REASON_MAX = 300;

/**
 * The message Diagnostics shows the workspace: the kind, the step and the
 * technical reason (Meta's text drops the query string with the token,
 * lib/meta/client.ts metaErrorFrom).
 */
export function connectFailureMessage(
  kind: ConnectFailureKind,
  step: ConnectStep,
  reason: string
): string {
  return `Instagram connection failed (${kind} at ${step}): ${reason.slice(0, REASON_MAX)}`;
}
