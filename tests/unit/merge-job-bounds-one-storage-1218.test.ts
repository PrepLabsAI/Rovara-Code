// The merge jobs' bounds (packages/broker/src/aws/core-job-pass.ts mergeJobBounds) find the running job from the async context. Node keeps every AsyncLocalStorage that has run once in a list for good, and every
// async step of the process then walks that list: a storage made per call (one per company per scheduled run) made each later promise, timer and immediate slower without end. In one test worker it made a
// later file's ESLint setup take over 60 s on CI (lint-shards) and a later file's 60 ms timers fire late (money-read-faults). These tests keep every bounds' jobs in ONE storage, and each bounds' count its own.
import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";
import { mergeJobBounds } from "../../packages/broker/src/aws/core-job-pass.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";

describe("the merge jobs' bounds keep their running jobs in one async storage", () => {
  it("runs the jobs of many bounds (one per company and run, as the scheduled passes make them) in the same storage, never a new one per bounds", async () => {
    const run = vi.spyOn(AsyncLocalStorage.prototype, "run");
    try {
      const store = new MemoryDocumentStore({ indexes: [] });
      for (let n = 0; n < 20; n += 1) {
        const bounds = mergeJobBounds(store);
        await bounds.scope(async (control) => { control.phase("read"); await bounds.store.get({ pk: "X", sk: String(n) }); return control.cost(); });
      }
      const storages = new Set(run.mock.contexts);
      expect(run.mock.calls.length).toBeGreaterThanOrEqual(20);
      expect(storages.size).toBe(1);
    } finally {
      run.mockRestore();
    }
  });

  it("counts a store call against the job of the bounds it came from only: a job of other bounds around it (even over the same store) counts nothing of it", async () => {
    const store = new MemoryDocumentStore({ indexes: [] });
    const outer = mergeJobBounds(store);
    const inner = mergeJobBounds(store);
    const result = await outer.scope(async (outerControl) => {
      outerControl.phase("read");
      await outer.store.get({ pk: "X", sk: "1" });
      const innerCost = await inner.scope(async (innerControl) => {
        innerControl.phase("read");
        await inner.store.get({ pk: "X", sk: "2" });
        await inner.store.get({ pk: "X", sk: "3" });
        // The outer bounds' store, called inside the inner job: still the outer job's call.
        await outer.store.get({ pk: "X", sk: "4" });
        return innerControl.cost();
      });
      return { innerCost, outerCost: outerControl.cost() };
    });
    expect(result.innerCost.operations).toBe(2);
    expect(result.outerCost.operations).toBe(2);
    // Outside any job: the store itself, counted by no job.
    expect(await inner.store.get({ pk: "X", sk: "5" })).toBeUndefined();
  });
});
