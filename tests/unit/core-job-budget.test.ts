import { expect, it, vi } from "vitest";
import { boundedCorePass } from "../../packages/broker/src/aws/core-job-pass.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";

it("shares one total time and item allowance across awaited store calls", async () => {
  const store = new MemoryDocumentStore();
  let at = 0;
  const reads = vi.spyOn(store, "get");
  const pass = boundedCorePass(store, () => at, async (limited) => {
    await limited.get({ pk: "ONE", sk: "META" });
    at = 101;
    await limited.put({ item: { pk: "ONE", sk: "META" } });
    return { complete: true };
  });
  expect(await pass.pass({ budgetMs: 100 })).toEqual({ complete: false, reason: "budget" });
  expect(reads).toHaveBeenCalledTimes(1);
  expect(await store.get({ pk: "ONE", sk: "META" })).toBeUndefined();
});

it.each([0, -1, NaN, Infinity, "100"])("starts no work for invalid budget %s", async (budgetMs) => {
  const work = vi.fn(async () => ({}));
  const pass = boundedCorePass(new MemoryDocumentStore(), () => 0, work);
  expect(await pass.pass({ budgetMs: budgetMs as number })).toEqual({ complete: false, reason: "budget" });
  expect(work).not.toHaveBeenCalled();
});

it("room is asked for as many rows as read at once: the 1000 items and 4 MiB leave room for eight rows (120 items, 512 KiB each), not nine; one is the default", async () => {
  const seen: boolean[] = [];
  const pass = boundedCorePass(new MemoryDocumentStore(), () => 0, async (_limited, _deadline, hasRoom) => {
    seen.push(hasRoom(), hasRoom(1), hasRoom(8), hasRoom(9));
    return { complete: true };
  });
  expect(await pass.pass({ budgetMs: 10_000 })).toEqual({ complete: true });
  expect(seen).toEqual([true, true, true, false]);
});
