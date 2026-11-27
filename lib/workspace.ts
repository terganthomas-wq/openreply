import { prisma } from "@/lib/db/client";
import type { Workspace, WorkspaceRole } from "@/app/generated/prisma/client";
import { configuredReviewEmail } from "@/lib/review-login/config";
import { ReviewSetupError } from "@/lib/review-login/demo-workspace";

function normalizeInviteEmail(email: string) {
  return email.trim().toLowerCase();
}

/**
 * Accepts every open invitation to the user's address. Never for the address
 * of the app review sign-in (B1): its open invitations are revoked instead,
 * so the reviewer can never land in someone else's workspace. For any other
 * address that check is a string comparison, no query.
 */
export async function acceptPendingInvitationsForUser(
  userId: string,
  email?: string | null
): Promise<void> {
  if (!email) return;

  const normalizedEmail = normalizeInviteEmail(email);
  if (normalizedEmail === configuredReviewEmail()) {
    await prisma.workspaceInvitation.updateMany({
      where: { email: normalizedEmail, status: "PENDING" },
      data: { status: "REVOKED" },
    });
    return;
  }
  const now = new Date();
  const invitations = await prisma.workspaceInvitation.findMany({
    where: {
      email: normalizedEmail,
      status: "PENDING",
      expiresAt: { gt: now },
    },
  });

  for (const invitation of invitations) {
    await prisma.$transaction([
      prisma.workspaceMember.upsert({
        where: {
          workspaceId_userId: {
            workspaceId: invitation.workspaceId,
            userId,
          },
        },
        create: {
          workspaceId: invitation.workspaceId,
          userId,
          role: invitation.role,
        },
        update: {
          role: invitation.role,
        },
      }),
      prisma.workspaceInvitation.update({
        where: { id: invitation.id },
        data: {
          status: "ACCEPTED",
          acceptedAt: now,
        },
      }),
    ]);
  }
}

export async function getWorkspaceMembership(userId: string): Promise<{
  workspace: Workspace;
  role: WorkspaceRole;
} | null> {
  const membership = await prisma.workspaceMember.findFirst({
    where: { userId },
    include: { workspace: true },
    orderBy: { createdAt: "asc" },
  });

  if (!membership) return null;

  return {
    workspace: membership.workspace,
    role: membership.role,
  };
}

export async function ensureWorkspaceForUser(
  userId: string,
  email?: string | null
): Promise<Workspace> {
  await acceptPendingInvitationsForUser(userId, email);

  const existingMembership = await getWorkspaceMembership(userId);
  if (existingMembership) {
    return existingMembership.workspace;
  }

  // The reviewer's only workspace is its demo workspace, which only the
  // reviewer sign-in creates (lib/review-login/demo-workspace.ts). The
  // session guard makes this unreachable; it stays as a second line.
  if (email && normalizeInviteEmail(email) === configuredReviewEmail()) {
    throw new ReviewSetupError("reviewer-without-workspace");
  }

  const workspaceName = email ? `${email.split("@")[0]}'s workspace` : "My workspace";

  return prisma.workspace.create({
    data: {
      name: workspaceName,
      ownerId: userId,
      members: {
        create: {
          userId,
          role: "OWNER",
        },
      },
    },
  });
}

export async function getPrimaryWorkspace(userId: string): Promise<Workspace | null> {
  const membership = await getWorkspaceMembership(userId);
  return membership?.workspace ?? null;
}
