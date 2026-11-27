/**
 * B2 (Meta submission plan, part B): the demo workspace of the app review.
 *
 * Meta's reviewers must never see the data of real followers, and every
 * customer's data stays apart [M37]. The first reviewer sign-in therefore
 * creates one workspace of its own, "Demo workspace", with reviewDemo = true,
 * owned by the reviewer user and seeded with the English default texts. It
 * is that user's only workspace; later sign-ins reuse it.
 *
 * This is the only code that creates a demo workspace, and it runs only from
 * the reviewer sign-in (lib/review-login/sign-in.ts), never from
 * ensureWorkspaceForUser or Auth.js's createUser event. In one transaction,
 * under a lock, so two first sign-ins at once create one workspace. It never
 * changes a row of another workspace, apart from a PENDING invitation to the
 * reviewer address, which it revokes; and it never marks an existing
 * workspace as a demo.
 */

import type { Workspace } from "@/app/generated/prisma/client";
import { builtInMessageDefaults } from "@/lib/campaigns/message-defaults";
import { prisma } from "@/lib/db/client";

export const DEMO_WORKSPACE_NAME = "Demo workspace";
export const REVIEWER_USER_NAME = "App reviewer";

/** The reviewer address belongs to a workspace that is not its demo workspace. */
export class ReviewSetupError extends Error {
  constructor(
    readonly reason: "reviewer-in-foreign-workspace" | "reviewer-without-workspace"
  ) {
    super(`App review sign-in refused: ${reason}`);
    this.name = "ReviewSetupError";
  }
}

/**
 * The reviewer's demo workspace, created on the first call. Throws
 * ReviewSetupError, with nothing written, when the address already has a
 * membership in, or owns, a workspace that is not a demo workspace of its own.
 */
export async function ensureReviewDemoWorkspace(email: string): Promise<Workspace> {
  const seed = builtInMessageDefaults("en");
  if (!seed) throw new Error("The English default texts are missing");

  return prisma.$transaction(
    async (tx) => {
      // The database URL is unpooled, so a lock held for the transaction is
      // safe: a second first sign-in waits here and then finds the workspace.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('review-demo-workspace'))`;

      // The only write that can touch a row of another workspace; normally
      // it matches nothing.
      await tx.workspaceInvitation.updateMany({
        where: { email, status: "PENDING" },
        data: { status: "REVOKED" },
      });

      const user = await tx.user.upsert({
        where: { email },
        create: { email, name: REVIEWER_USER_NAME },
        update: {},
      });

      const [memberships, owned] = await Promise.all([
        tx.workspaceMember.findMany({
          where: { userId: user.id },
          orderBy: { createdAt: "asc" },
          select: { workspace: true },
        }),
        tx.workspace.findMany({
          where: { ownerId: user.id },
          orderBy: { createdAt: "asc" },
        }),
      ]);
      const foreign =
        memberships.some(
          ({ workspace }) => !workspace.reviewDemo || workspace.ownerId !== user.id
        ) || owned.some((workspace) => !workspace.reviewDemo);
      // The transaction rolls back: not even the revoked invitation stays.
      if (foreign) throw new ReviewSetupError("reviewer-in-foreign-workspace");

      if (memberships.length > 0) return memberships[0].workspace;

      // A demo workspace whose membership row went missing gets it back
      // rather than a second workspace.
      const orphan = owned[0];
      if (orphan) {
        await tx.workspaceMember.create({
          data: { workspaceId: orphan.id, userId: user.id, role: "OWNER" },
        });
        return orphan;
      }

      return tx.workspace.create({
        data: {
          name: DEMO_WORKSPACE_NAME,
          ownerId: user.id,
          reviewDemo: true,
          messageDefaults: seed,
          members: { create: { userId: user.id, role: "OWNER" } },
        },
      });
    },
    // A second sign-in at the same moment waits for the first one's lock.
    { maxWait: 10_000, timeout: 15_000 }
  );
}
