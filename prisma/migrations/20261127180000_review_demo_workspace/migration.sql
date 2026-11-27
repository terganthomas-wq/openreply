-- Additive only: marks the workspace of the Meta app review sign-in (B2). Existing workspaces get false.
-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "reviewDemo" BOOLEAN NOT NULL DEFAULT false;
