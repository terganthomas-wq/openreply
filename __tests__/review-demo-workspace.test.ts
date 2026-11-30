/**
 * S9-C12 (Meta submission plan, part B, finding R3K2): the advisory lock of
 * the reviewer's demo workspace (lib/review-login/demo-workspace.ts), which
 * keeps two first sign-ins on two instances from creating two workspaces.
 *
 * The DB test (review-demo-workspace.db.test.ts) runs on one connection,
 * where a second transaction waits for the pool anyway, so it passes with or
 * without the lock. Here the database is a mock whose transaction records
 * the order of the statements instead.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { calls, tx, mockPrisma } = vi.hoisted(() => {
  const calls: string[] = [];
  const step = (name: string, result: unknown) =>
    vi.fn(async () => {
      calls.push(name);
      return result;
    });
  const tx = {
    $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
      calls.push(`raw:${strings.join("?")}`);
      return 0;
    }),
    workspaceInvitation: { updateMany: step("invitation.updateMany", { count: 0 }) },
    user: { upsert: step("user.upsert", { id: "reviewer_user" }) },
    workspaceMember: {
      findMany: step("workspaceMember.findMany", []),
      create: step("workspaceMember.create", {}),
    },
    workspace: {
      findMany: step("workspace.findMany", []),
      create: step("workspace.create", { id: "demo_ws", ownerId: "reviewer_user", reviewDemo: true }),
    },
  };
  const mockPrisma = {
    $transaction: vi.fn(async (run: (client: typeof tx) => Promise<unknown>) => {
      calls.push("BEGIN");
      const result = await run(tx);
      calls.push("COMMIT");
      return result;
    }),
    $executeRaw: vi.fn(),
  };
  return { calls, tx, mockPrisma };
});

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import { ensureReviewDemoWorkspace } from "../lib/review-login/demo-workspace";

const LOCK = "raw:SELECT pg_advisory_xact_lock(hashtext('review-demo-workspace'))";

beforeEach(() => {
  calls.length = 0;
  vi.clearAllMocks();
});

describe("the reviewer's demo workspace", () => {
  it("takes the advisory lock as the first statement of its transaction, before any write", async () => {
    const workspace = await ensureReviewDemoWorkspace("reviewer@example.test");

    expect(workspace).toMatchObject({ id: "demo_ws", reviewDemo: true });
    expect(calls.slice(0, 2)).toEqual(["BEGIN", LOCK]);
    expect(calls.indexOf("invitation.updateMany")).toBeGreaterThan(calls.indexOf(LOCK));
    expect(calls.indexOf("user.upsert")).toBeGreaterThan(calls.indexOf("invitation.updateMany"));
    expect(calls.at(-1)).toBe("COMMIT");
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    // Never outside the transaction, where the lock would end at once.
    expect(mockPrisma.$executeRaw).not.toHaveBeenCalled();
    // A second sign-in waits for the first one's lock that long.
    expect(mockPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: 10_000,
      timeout: 15_000,
    });
  });

  it("takes it on a later sign-in too, before it reads what the first one created", async () => {
    tx.workspaceMember.findMany.mockImplementationOnce(async () => {
      calls.push("workspaceMember.findMany");
      return [{ workspace: { id: "demo_ws", ownerId: "reviewer_user", reviewDemo: true } }];
    });

    const workspace = await ensureReviewDemoWorkspace("reviewer@example.test");

    expect(workspace).toMatchObject({ id: "demo_ws" });
    expect(calls.slice(0, 2)).toEqual(["BEGIN", LOCK]);
    expect(calls.indexOf("workspaceMember.findMany")).toBeGreaterThan(calls.indexOf(LOCK));
    expect(calls).not.toContain("workspace.create");
  });
});
