/**
 * No visitor statistics (Meta submission plan, part B, Sammel-Stufe, the
 * owner's decision of 4 December): for privacy, no page of the app loads
 * Vercel Web Analytics or Vercel Speed Insights. The upstream project ships
 * Web Analytics in its root layout, so this guard fails if a merge brings it
 * back (docs/stack.md, handbook "Rechtliche Links").
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.join(__dirname, "..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

// The two packages, and the scripts their components load from a deployment.
const STATISTICS = /@vercel\/(?:analytics|speed-insights)|\/_vercel\/(?:insights|speed-insights)\//;
const CODE = /\.[cm]?[jt]sx?$/;
const GENERATED = path.join("app", "generated") + path.sep;

/** The code files in a folder, with its subfolders or without, never the generated Prisma client. */
function codeFiles(dir: string, recursive: boolean): string[] {
  return readdirSync(path.join(ROOT, dir), { recursive, withFileTypes: true })
    .filter((entry) => entry.isFile() && CODE.test(entry.name))
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)))
    .filter((file) => !file.startsWith(GENERATED));
}

describe("no visitor statistics", () => {
  it("lists neither package in package.json", () => {
    expect(read("package.json")).not.toMatch(STATISTICS);
  });

  it("loads neither component nor script in the app's code", () => {
    // The configuration files at the top (next.config.ts, proxy.ts, ...) and the app.
    const files = [
      ...codeFiles(".", false),
      ...["app", "components", "lib"].flatMap((dir) => codeFiles(dir, true)),
    ];
    // The scan reaches the root layout, where upstream renders <Analytics />.
    expect(files).toContain(path.join("app", "layout.tsx"));
    for (const file of files) expect(read(file), file).not.toMatch(STATISTICS);
  });
});
