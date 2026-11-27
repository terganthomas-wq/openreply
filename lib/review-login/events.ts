/**
 * B1: what the app review sign-in records in Diagnostics. The events carry no
 * workspace (they show in the operator's Diagnostics, never in the demo
 * workspace, which has none), and never an IP address or an e-mail address:
 * only the kind and the outcome, which Diagnostics translates
 * (lib/ops/event-details.ts).
 */

import type { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { REVIEW_LOGIN_EVENT } from "@/lib/ops/event-details";

export type ReviewLoginOutcome =
  | "signed-in"
  | "many-failures"
  | "blocked"
  | "no-client-ip"
  | "expiry-mail";

/** One event; a failed write is lost, never the sign-in. */
export async function logReviewLoginEvent(
  level: "INFO" | "WARNING" | "ERROR",
  message: string,
  outcome: ReviewLoginOutcome,
  extra: Record<string, Prisma.InputJsonValue> = {}
): Promise<void> {
  try {
    await prisma.operationalEvent.create({
      data: {
        workspaceId: null,
        source: "SYSTEM",
        level,
        message,
        payload: { kind: REVIEW_LOGIN_EVENT, outcome, ...extra },
      },
    });
  } catch (error) {
    console.warn(
      "[Review login] Event not recorded:",
      error instanceof Error ? error.message : error
    );
  }
}
