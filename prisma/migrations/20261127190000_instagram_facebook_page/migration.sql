-- Additive only: four nullable InstagramAccount columns (B4, Meta submission
-- plan, part B). The callback stores the Facebook Page each Instagram account
-- is linked to among the Pages the login granted (pages_show_list), and the
-- worker reads them again at most once a day. Existing accounts start with
-- every column NULL: the updated worker reads their Pages at its next sweep.
-- The previous web app and worker never read the columns.

-- AlterTable
ALTER TABLE "InstagramAccount" ADD COLUMN     "facebookPageId" TEXT,
ADD COLUMN     "facebookPageName" TEXT,
ADD COLUMN     "facebookPageReadAt" TIMESTAMP(3),
ADD COLUMN     "facebookPageStatus" TEXT;
