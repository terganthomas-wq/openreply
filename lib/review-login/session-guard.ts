/**
 * B1 (Meta submission plan, part B): the reviewer's session is checked on
 * every request, because Auth.js extends any database session to 30 days on
 * its first use (@auth/core/lib/actions/session.js) and the reviewer must
 * lose access the moment the review sign-in is switched off, its password or
 * date changes, or 24 hours have passed.
 *
 * The guard wraps the Prisma adapter (lib/auth.ts) and replaces two methods:
 *
 * - getSessionAndUser. A token of the reviewer sign-in (`rv1.`, never one of
 *   Auth.js's own) passes only while the sign-in is on, its tag matches the
 *   current configuration, the user is the configured address, and every
 *   workspace the user belongs to is a demo workspace the user owns (one
 *   query, for reviewer requests only). Otherwise the row is deleted and the
 *   request counts as signed out; switched off, every reviewer row goes.
 *   Errors on this path refuse the session (fail closed).
 *   Every other token (the operator's magic-link sessions) passes as the
 *   base adapter returned it, with no further query. Only a session of the
 *   reviewer address that did not come through the password (a
 *   misconfiguration) is refused. Any error while deciding that lets the
 *   session through: a database error never signs anyone else out.
 * - updateSession writes nothing for a reviewer token, so its row is never
 *   extended beyond the expiry it was created with.
 */

import type { Adapter } from "next-auth/adapters";
import type { PrismaClient } from "@/app/generated/prisma/client";
import { configuredReviewEmail, normaliseEmail, readReviewLoginConfig } from "./config";
import { isReviewToken, REVIEW_TOKEN_PREFIX, reviewTokenTag } from "./cookies";
import { logReviewLoginEvent } from "./events";

type Db = Pick<PrismaClient, "session" | "workspaceMember">;

export interface ReviewGuardOptions {
  db: Db;
  env?: () => Record<string, string | undefined>;
  now?: () => Date;
}

export function withReviewLoginGuard(base: Adapter, options: ReviewGuardOptions): Adapter {
  const { db } = options;
  const env = options.env ?? (() => process.env);
  const now = options.now ?? (() => new Date());
  const baseGetSessionAndUser = base.getSessionAndUser;
  const baseUpdateSession = base.updateSession;
  if (!baseGetSessionAndUser || !baseUpdateSession) {
    throw new Error("The session guard needs an adapter with database sessions");
  }

  async function refuse(sessionToken: string) {
    await db.session.deleteMany({ where: { sessionToken } });
    return null;
  }

  return {
    ...base,

    async getSessionAndUser(sessionToken) {
      const found = await baseGetSessionAndUser(sessionToken);

      if (!isReviewToken(sessionToken)) {
        if (!found) return found;
        let reviewerAddress: boolean;
        try {
          const reviewer = configuredReviewEmail(env());
          reviewerAddress = reviewer !== null && normaliseEmail(found.user.email) === reviewer;
        } catch {
          return found;
        }
        if (!reviewerAddress) return found;
        // The reviewer address signs in with its password only.
        await db.session.deleteMany({ where: { sessionToken } }).catch(() => {});
        return null;
      }

      const config = readReviewLoginConfig(env(), now());
      if (!config) {
        // Switched off (or expired, or misconfigured): no reviewer session stays.
        await db.session.deleteMany({
          where: { sessionToken: { startsWith: REVIEW_TOKEN_PREFIX } },
        });
        return null;
      }
      if (!found) return null;
      if (
        reviewTokenTag(sessionToken) !== config.tag ||
        normaliseEmail(found.user.email) !== config.email
      ) {
        return refuse(sessionToken);
      }

      const memberships = await db.workspaceMember.findMany({
        where: { userId: found.user.id },
        select: { workspace: { select: { reviewDemo: true, ownerId: true } } },
      });
      const onlyOwnDemo =
        memberships.length > 0 &&
        memberships.every(
          ({ workspace }) => workspace.reviewDemo && workspace.ownerId === found.user.id
        );
      if (!onlyOwnDemo) {
        await logReviewLoginEvent(
          "ERROR",
          "App review sign-in refused: the reviewer address belongs to another workspace",
          "blocked"
        );
        return refuse(sessionToken);
      }
      return found;
    },

    async updateSession(session) {
      if (isReviewToken(session.sessionToken)) return null;
      return baseUpdateSession(session);
    },
  };
}
