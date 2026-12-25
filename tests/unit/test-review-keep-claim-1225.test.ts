// OP-CUT 1225, M1: the asker's final write is ONE transaction that also checks the claim is still its own. A call that ran past the claim's life must not write over the answers of the asker that took the claim over, and a refused
// or failed write must leave the requirement owed (never kept as answered). A scripted reviewer stands where the model is: no paid call.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { change } from "@agentx/contracts";
import { TEST_REVIEW_CLAIM_STALE_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { type W, passAll, pass, world, taskId } from "../support/cut-world-1225.js";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

/** The keep write (the one transaction that checks the claim) of the given number does this in place of the real one. */
const onKeep = (w: W, at: number, act: (real: () => Promise<unknown>, items: ReadonlyArray<{ kind: string; key: never }>) => Promise<unknown>): void => {
  const store = w.store as unknown as { transact: (items: ReadonlyArray<{ kind: string; key: never }>) => Promise<unknown> };
  const real = store.transact.bind(w.store); let keeps = 0;
  store.transact = async (items) => { if (!items.some((item) => item.kind === "check")) return await real(items); keeps += 1; return keeps === at ? await act(() => real(items), items) : await real(items); };
};
const failed = async (): Promise<never> => { throw new Error("conflict"); };

describe("the final write checks the claim", () => {
  // Kills: the write that does not check the claim (a plain update): the asker whose claim was taken over writes its answers anyway.
  it("a claim taken over before the write: nothing is written, the pass says waiting, and the next pass asks again", async () => {
    const w = world((prompt) => passAll(prompt), 2);
    onKeep(w, 1, async (real, items) => {
      // Another asker took the claim over: its token is on the claim row now.
      await w.store.update({ key: items.find((item) => item.kind === "check")!.key, ops: [change.set("token", "another-asker")] });
      return await real();
    });
    expect(await pass(w)).toBe("waiting");
    expect(await w.failures()).toEqual({});
    expect(Object.values(await w.results())).not.toContain("proven");
    // The other asker never finished: its claim goes stale, and the next pass asks.
    w.advance(TEST_REVIEW_CLAIM_STALE_MS);
    expect(await pass(w)).toBe("reviewed");
    expect(w.prompts.length).toBe(2);
    expect(await w.results()).toEqual({ "1": "proven", "2": "proven" });
  });
  // Kills: a refused write reported as kept.
  it("a refused write is reported as waiting and leaves the requirement as it was", async () => {
    const w = world((prompt) => passAll(prompt), 1);
    onKeep(w, 1, async () => ({ applied: false, reason: "condition_failed", failed: [1] }));
    expect(await pass(w)).toBe("waiting");
    expect(await w.failures()).toEqual({});
  });
  // Kills: a lost write that leaves the claim held or the requirement settled: the next pass asks again, once.
  it("a write that fails is asked again by the next pass, and nothing reads Proven in between", async () => {
    const w = world((prompt) => passAll(prompt), 2);
    onKeep(w, 1, failed);
    expect(await pass(w)).toBe("unavailable");
    expect(Object.values(await w.results())).not.toContain("proven");
    expect(await pass(w)).toBe("reviewed");
    expect(w.prompts.length).toBe(2);
    expect(await w.results()).toEqual({ "1": "proven", "2": "proven" });
  });
  // Kills: a write that landed and whose response was lost being bought again.
  it("a write that landed though its response was lost is not bought again", async () => {
    const w = world((prompt) => passAll(prompt), 2);
    onKeep(w, 1, async (real) => { await real(); return await failed(); });
    await pass(w); await pass(w);
    expect(w.prompts.length).toBe(1);
    expect(await w.results()).toEqual({ "1": "proven", "2": "proven" });
  });
  it("the claim holder's write still lands when nothing took the claim over", async () => {
    const w = world((prompt) => passAll(prompt), 2);
    expect(await pass(w)).toBe("reviewed");
    expect(await w.results()).toEqual({ "1": "proven", "2": "proven" });
    expect(taskId).toBeDefined();
  });
});
