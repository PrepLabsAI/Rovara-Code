// Review 1229, item 3: both calls of the strengthening hook hand it the proof of the code as measured (the first verification, and every later pass over a verified row). Kills: either `proof` left out in changed-files.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as strengthening from "../../packages/broker/src/core/build-step/test-strengthening.js";
import { verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { FOLLOW_UP, live, world } from "../support/evidence-hold-world-1226.js";

const seen: Array<Parameters<typeof strengthening.strengthenTestsAfterReview>[2]> = [];
vi.mock("../../packages/broker/src/core/build-step/test-strengthening.js", async (original) => ({
  ...(await original<typeof strengthening>()), strengthenTestsAfterReview: async (_deps: unknown, _task: unknown, input: (typeof seen)[number]) => { seen.push(input); return { started: false, why: "no_need" }; },
}));
beforeEach(() => { seen.length = 0; });

describe("the strengthening hook is given the measured proof", () => {
  it("on the first verification and on a later pass", async () => {
    const w = world({ host: true });
    await live(w);
    expect(await verifyPublishedChanges(w.deps, w.task)).toBe("verified");
    expect(await verifyPublishedChanges(w.deps, w.task)).toBe("already");
    expect(seen).toHaveLength(2);
    // The changed files go with it: without them the hook cannot tell a detail from a requirement that decides.
    for (const input of seen) expect(input.files).toMatchObject({ complete: true, files: expect.arrayContaining([expect.objectContaining({ path: expect.any(String) as string })]) as unknown });
    for (const input of seen) expect((await input.proof?.())?.testProof).toMatchObject({ candidateDigest: FOLLOW_UP.digest, items: [{ verdict: "proves_change" }] });
  });
});
