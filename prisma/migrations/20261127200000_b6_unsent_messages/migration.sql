-- Additive only: one nullable DmLog column (B6, Meta submission plan, part
-- B). When a person unsends a DM, the webhook route removes its text from the
-- "dm:<mid>" rows of that DM and stamps the time here, so the DM logs and the
-- contact history can say "Message unsent". Existing rows start NULL. The
-- previous web app and worker never read the column.

-- AlterTable
ALTER TABLE "DmLog" ADD COLUMN     "textRemovedAt" TIMESTAMP(3);
