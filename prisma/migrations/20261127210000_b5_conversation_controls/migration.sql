-- Additive only: B5 hand-off and opt-out state per contact, settings per
-- workspace (Meta submission plan, part B). Five nullable Contact columns
-- with two indexes for the sweep's blocked authors, one nullable Workspace
-- column for the words, texts and pause lengths, and the new table
-- ConversationOptOut, which keeps an opt-out (a keyed hash of the person,
-- never the Instagram id) when the account row and its contacts go with
-- "Trennen" or a contact is deleted. Existing rows start NULL, so every
-- person's automated messages run as before. The previous web app and
-- worker never read the columns or the table.

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "conversationControls" JSONB;

-- AlterTable
ALTER TABLE "Contact" ADD COLUMN     "automationPauseReason" TEXT,
ADD COLUMN     "automationPausedUntil" TIMESTAMP(3),
ADD COLUMN     "automationStoppedAt" TIMESTAMP(3),
ADD COLUMN     "handoffMailSentAt" TIMESTAMP(3),
ADD COLUMN     "humanRequestedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ConversationOptOut" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "businessInstagramId" TEXT NOT NULL,
    "recipientHash" TEXT NOT NULL,
    "stoppedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConversationOptOut_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ConversationOptOut_workspaceId_businessInstagramId_recipien_key" ON "ConversationOptOut"("workspaceId", "businessInstagramId", "recipientHash");

-- CreateIndex
CREATE INDEX "Contact_instagramAccountId_automationPausedUntil_idx" ON "Contact"("instagramAccountId", "automationPausedUntil");

-- CreateIndex
CREATE INDEX "Contact_instagramAccountId_automationStoppedAt_idx" ON "Contact"("instagramAccountId", "automationStoppedAt");

-- AddForeignKey
ALTER TABLE "ConversationOptOut" ADD CONSTRAINT "ConversationOptOut_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
