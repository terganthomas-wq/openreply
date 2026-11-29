/**
 * B5 (Meta submission plan, part B, plan S7 amendment I): apply the stop and
 * start words of the last 30 days once, from the stored Meta notifications
 * (lib/conversation/stop-word-backfill.ts). Run on the worker's server, in
 * the app's folder, with the worker's settings:
 *
 *   node --env-file=.env --import tsx scripts/backfill-stop-words.ts            dry run (default): counts only
 *   node --env-file=.env --import tsx scripts/backfill-stop-words.ts --apply    writes, only after the owner's go
 *
 * The dry run reads inside one READ ONLY transaction. --apply writes the stop
 * time, the stop tag and the opt-out record per person, nothing else: no
 * confirmation, no e-mail, no Meta call. Needs DATABASE_URL and
 * NEXTAUTH_SECRET (the web app's: it keys the opt-out records). Prints counts
 * only, never a text, an Instagram id, a handle or the database's address.
 */

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../app/generated/prisma/client";
import {
  backfillErrorText,
  backfillStopWords,
  formatBackfillCounts,
  missingBackfillEnv,
  parseBackfillArgs,
} from "../lib/conversation/stop-word-backfill";

async function main(): Promise<number> {
  const args = parseBackfillArgs(process.argv.slice(2));
  if ("error" in args) {
    console.error(`${args.error}. Usage: scripts/backfill-stop-words.ts [--dry-run | --apply]`);
    return 2;
  }
  const missing = missingBackfillEnv(process.env);
  if (missing.length > 0) {
    console.error(`Stopped: ${missing.join(" and ")} missing (run with --env-file=.env in the app's folder). Nothing was read or written.`);
    return 1;
  }

  const client = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 1 }),
  });
  try {
    const counts = await backfillStopWords({ client, apply: args.apply });
    for (const line of formatBackfillCounts(counts, args.apply)) console.log(line);
    if (!args.apply) {
      console.log("Nothing was written. With the owner's go: the same command with --apply.");
    }
    return 0;
  } catch (error) {
    console.error(
      `Stopped: ${backfillErrorText(error)}. ${
        args.apply
          ? "What was written so far stays; the next run completes it."
          : "Nothing was written."
      }`
    );
    return 1;
  } finally {
    await client.$disconnect().catch(() => {});
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`Stopped: ${backfillErrorText(error)}.`);
    process.exitCode = 1;
  }
);
