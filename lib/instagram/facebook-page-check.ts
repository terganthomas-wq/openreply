/**
 * B4 (Meta submission plan, part B): the worker reads the Facebook Pages of
 * each account connected through Unified login again, at most once a day.
 *
 * Why: every requested permission needs a successful call in the 30 days
 * before an App Review submission, and pages_show_list had none; a connect
 * makes one, but a connect is rare. And a Page that is no longer shared
 * stops the account's button taps and DMs, which Settings should say.
 *
 * The same routine as the connection check (worker/dm-worker.ts, every
 * comment sweep), as its own step at the end of the sweep, so A1's state
 * machine and its tests stay as they are:
 * - due: never read, or last read more than 24 hours ago
 *   (facebookPageReadAt, in the database, so a restart adds no read);
 * - never while the connection is lost (A1 incident) or one check failed
 *   (pending strike), never while the account is paused for a Meta limit
 *   (R1; no write then, the account stays due);
 * - at most 10 accounts per sweep, the longest connected first, one Meta
 *   call each (more only for an agency with more than 100 Pages), 1 second
 *   apart;
 * - a token that cannot be decrypted counts as failed and waits the 24
 *   hours, without a Meta call;
 * - the write is conditional on the read time it was decided on, so a
 *   reconnect in between wins.
 *
 * Diagnostics gets an event only when the Page changes: INFO when one is
 * found where there was none (also the first read after the update), WARNING
 * when a found Page is no longer shared or can no longer be read, also when
 * a read failed in between (hadFacebookPage). A failed read writes only a
 * console line. Never a token or a response body.
 */

import type { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { createInstagramContext, type InstagramContext } from "@/lib/instagram/context";
import {
  facebookPageCheckData,
  facebookPageEventText,
  facebookPageFor,
  hasFacebookPage,
  type FacebookPageStatus,
  type PageOutcome,
} from "@/lib/instagram/facebook-page";
import { createI18n } from "@/lib/i18n";
import { getGrantedFacebookPages, MetaApiError } from "@/lib/meta/client";
import { FACEBOOK_PAGE_EVENT } from "@/lib/ops/event-details";
import { checkAccountPause } from "@/lib/queue/account-pause";
import { formatError, logWorkerEvent } from "@/lib/queue/send-helpers";

/** How long a read holds: the next one is due a day later. Constants, never env. */
export const FACEBOOK_PAGE_RECHECK_MS = 24 * 60 * 60_000;
/** Accounts read per sweep at most; the rest wait for the next sweep. */
export const FACEBOOK_PAGE_READS_PER_SWEEP = 10;
/** The gap between two accounts' reads. */
export const FACEBOOK_PAGE_READ_GAP_MS = 1_000;

/**
 * What a failed read says: a permission refusal (10, 200–299) is denied,
 * everything else (request limits, token errors, 100, 5xx, the network, a
 * timeout) failed, which is read again. An empty list is never an error: it
 * is none (facebookPageFor).
 */
export function facebookPageFailure(error: unknown): PageOutcome {
  if (
    error instanceof MetaApiError &&
    (error.code === 10 || (error.code >= 200 && error.code <= 299))
  ) {
    return { status: "denied", page: null };
  }
  return { status: "failed", page: null };
}

const ACCOUNT_SELECT = {
  id: true,
  workspaceId: true,
  instagramId: true,
  username: true,
  provider: true,
  metaLogin: true,
  accessToken: true,
  zernioAccountId: true,
  facebookPageId: true,
  facebookPageName: true,
  facebookPageStatus: true,
  facebookPageReadAt: true,
} satisfies Prisma.InstagramAccountSelect;

type DueAccount = Prisma.InstagramAccountGetPayload<{ select: typeof ACCOUNT_SELECT }>;

export type FacebookPageCheckOutcome =
  | FacebookPageStatus
  /** Paused for a Meta limit: not read, still due. */
  | "paused"
  /** A reconnect wrote in between: its result stays. */
  | "superseded"
  | "error";

export interface FacebookPageCheckSummary {
  /** Accounts that were due. */
  accounts: number;
  /** Meta reads made (accounts asked, not requests). */
  read: number;
  outcomes: Partial<Record<FacebookPageCheckOutcome, number>>;
}

const english = createI18n("en");

/**
 * Whether a stored account had a Facebook Page before this read: found or
 * granted, or a failed read since (S9-C6, R4K1/R4L2), which keeps the Page's
 * id. Without that, a Page lost right after a failed read wrote no WARNING.
 * The daily read and the connect callback decide their WARNING by it.
 */
export function hadFacebookPage(
  account: { facebookPageStatus?: string | null; facebookPageId?: string | null } | null | undefined
): boolean {
  if (!account) return false;
  return (
    hasFacebookPage(account.facebookPageStatus) ||
    (account.facebookPageStatus === "failed" && Boolean(account.facebookPageId))
  );
}

/** The event for a change between two reads, or null when nothing changed that counts. */
function changeEvent(
  account: DueAccount,
  outcome: PageOutcome
): { level: "INFO" | "WARNING"; page: string | null } | null {
  const before = account.facebookPageStatus;
  if (hasFacebookPage(outcome.status) && !hasFacebookPage(before)) {
    return { level: "INFO", page: outcome.page?.name ?? null };
  }
  if (hadFacebookPage(account) && (outcome.status === "none" || outcome.status === "denied")) {
    return { level: "WARNING", page: account.facebookPageName };
  }
  return null;
}

interface SweepState {
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Meta reads made so far in this sweep. */
  read: number;
}

async function readAccount(
  account: DueAccount,
  sweep: SweepState
): Promise<FacebookPageCheckOutcome> {
  // No call while the account is paused for a Meta limit: it would only
  // keep the limit going. Nothing is written, so it stays due.
  if ((await checkAccountPause(account.instagramId, sweep.clock())) !== null) {
    return "paused";
  }

  let outcome: PageOutcome;
  let context: InstagramContext | null;
  try {
    context = await createInstagramContext(account);
  } catch (error) {
    // This installation's problem, not Meta's: no call, and the throttle
    // keeps it from logging every sweep.
    console.warn(
      `[Facebook Page check] @${account.username}: the token could not be read (${formatError(error)})`
    );
    context = null;
  }
  if (!context || context.provider !== "META") {
    outcome = { status: "failed", page: null };
  } else {
    if (sweep.read > 0) await sweep.sleep(FACEBOOK_PAGE_READ_GAP_MS);
    sweep.read += 1;
    try {
      outcome = facebookPageFor(await getGrantedFacebookPages(context), account.instagramId);
    } catch (error) {
      outcome = facebookPageFailure(error);
      if (outcome.status === "failed") {
        console.log(
          `[Facebook Page check] @${account.username}: could not be read (${error instanceof MetaApiError ? `Meta ${error.code}` : error instanceof Error ? error.name : "unknown error"}); read again in 24 hours`
        );
      }
    }
  }

  const now = sweep.clock();
  const written = await prisma.instagramAccount.updateMany({
    where: { id: account.id, facebookPageReadAt: account.facebookPageReadAt },
    data: facebookPageCheckData(outcome, new Date(now)),
  });
  if (written.count !== 1) return "superseded";

  if (outcome.status !== "failed") {
    console.log(
      `[Facebook Page check] @${account.username}: ${outcome.status}${outcome.page ? ` (${outcome.page.name})` : ""}`
    );
  }
  const change = changeEvent(account, outcome);
  if (change) {
    const values = {
      via: "check" as const,
      account: account.username,
      status: outcome.status,
      page: change.page,
    };
    await logWorkerEvent({
      workspaceId: account.workspaceId,
      level: change.level,
      message:
        facebookPageEventText(english, values) ??
        `Facebook Page of @${account.username}: ${outcome.status}`,
      payload: { kind: FACEBOOK_PAGE_EVENT, ...values },
    });
  }
  return outcome.status;
}

/**
 * One pass over the accounts that are due, one after the other. An error for
 * one account is logged and the next one is read.
 */
export async function recheckFacebookPages({
  clock = Date.now,
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}: {
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
} = {}): Promise<FacebookPageCheckSummary> {
  const accounts = await prisma.instagramAccount.findMany({
    where: {
      provider: "META",
      metaLogin: "UNIFIED",
      accessToken: { not: "" },
      connectionLostAt: null,
      connectionCheckFailedAt: null,
      OR: [
        { facebookPageReadAt: null },
        { facebookPageReadAt: { lt: new Date(clock() - FACEBOOK_PAGE_RECHECK_MS) } },
      ],
    },
    select: ACCOUNT_SELECT,
    orderBy: { connectedAt: "asc" },
    take: FACEBOOK_PAGE_READS_PER_SWEEP,
  });

  const sweep: SweepState = { clock, sleep, read: 0 };
  const summary: FacebookPageCheckSummary = { accounts: accounts.length, read: 0, outcomes: {} };
  for (const account of accounts) {
    let outcome: FacebookPageCheckOutcome;
    try {
      outcome = await readAccount(account, sweep);
    } catch (error) {
      outcome = "error";
      console.error(
        `[Facebook Page check] @${account.username} could not be checked:`,
        formatError(error)
      );
    }
    summary.outcomes[outcome] = (summary.outcomes[outcome] ?? 0) + 1;
  }
  summary.read = sweep.read;
  return summary;
}
