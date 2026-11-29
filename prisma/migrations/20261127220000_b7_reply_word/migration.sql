-- Additive only: four Automation columns with constant defaults (B7, Meta
-- submission plan, part B). A typed reply word stands in for the opening
-- DM's button (Instagram on the web shows no buttons), with the words, a
-- hint added to the opening DM, and a switch that puts the link DM's links
-- into its text as well. Every existing campaign reads false, an empty list
-- and NULL: nothing changes for it. A constant default is metadata only in
-- Postgres, so no row is rewritten. The previous web app and worker never
-- read these columns.

-- AlterTable
ALTER TABLE "Automation" ADD COLUMN     "linkAsTextEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "replyWordEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "replyWordHint" TEXT,
ADD COLUMN     "replyWords" TEXT[] DEFAULT ARRAY[]::TEXT[];
