// Port lane W0: the in-memory document store passes the shared conformance suite, and the pure rules behave as written.
import { describe, expect, it } from "vitest";
import { OUTBOX_PENDING_INDEX, applyUpdateOps, change, compareText, companyOfKey, companyScoped, deepEqual, evaluateCondition, when, type StoredDocument } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { CONFORMANCE_INDEXES, runDocumentStoreConformance } from "../support/ports/document-store-conformance.js";

runDocumentStoreConformance("in-memory fake", {
  async create() {
    const store = new MemoryDocumentStore({ indexes: [...CONFORMANCE_INDEXES, OUTBOX_PENDING_INDEX], ttlAttribute: "expiresAt" });
    return { store, settleFeed: () => store.settled(), sweepExpired: async () => void store.sweepExpired() };
  },
});

describe("document store rules", () => {
  it("orders text by code point, not by UTF-16 unit", () => {
    expect(compareText("～", "\u{1F600}")).toBeLessThan(0);
    expect(["\u{1F600}", "b", "a"].sort(compareText)).toEqual(["a", "b", "\u{1F600}"]);
    expect(compareText("a", "a")).toBe(0);
    expect(compareText("a", "ab")).toBeLessThan(0);
  });

  it("compares documents deeply", () => {
    expect(deepEqual({ a: [1, { b: null }] }, { a: [1, { b: null }] })).toBe(true);
    expect(deepEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(deepEqual([1, 2], [2, 1])).toBe(false);
    expect(deepEqual(null, undefined)).toBe(false);
  });

  it("evaluates a condition on an absent item as every path missing", () => {
    expect(evaluateCondition(undefined, when.absent())).toBe(true);
    expect(evaluateCondition(undefined, when.present())).toBe(false);
    expect(evaluateCondition(undefined, when.not(when.eq("a", 1)))).toBe(true);
  });

  it("applies an update without touching the input", () => {
    const original: StoredDocument = { pk: "p", sk: "s", n: 1 };
    const next = applyUpdateOps(original, original, [change.add("n", 2)]);
    expect(next.n).toBe(3);
    expect(original.n).toBe(1);
    expect(() => applyUpdateOps(original, original, [change.set("m.x", 1)])).toThrow(/parent/);
  });

  it("scopes keys to a company and reads the company back", () => {
    const pk = companyScoped("org_abc", "TASK#1");
    expect(pk).toBe("ORG#org_abc#TASK#1");
    expect(companyOfKey(pk)).toBe("org_abc");
    expect(companyOfKey("CHANNEL_ADAPTERS")).toBeUndefined();
    expect(() => companyScoped("org#bad", "x")).toThrow();
  });
});

describe("the in-memory store answers a query from its own partition", () => {
  const fill = async (store: MemoryDocumentStore, partitions: number, perPartition: number): Promise<void> => {
    for (let p = 0; p < partitions; p += 1) {
      for (let from = 0; from < perPartition; from += 100) {
        await store.transact(Array.from({ length: Math.min(100, perPartition - from) }, (_, i) => ({ kind: "put" as const, item: { pk: `crowd#${String(p)}`, sk: `row#${String(from + i).padStart(6, "0")}` } })));
      }
    }
  };
  /** The fastest of five batches of 100 queries for one small partition, in ms. */
  const fastestBatch = async (store: MemoryDocumentStore): Promise<number> => {
    let best = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 5; round += 1) {
      const started = performance.now();
      for (let n = 0; n < 100; n += 1) await store.query({ pk: "mine", sk: { op: "beginsWith", prefix: "row#" }, limit: 5 });
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };

  it("a query costs the same with 100,000 documents in other partitions (it never walks the whole store)", async () => {
    const store = new MemoryDocumentStore();
    await store.transact(Array.from({ length: 20 }, (_, i) => ({ kind: "put" as const, item: { pk: "mine", sk: `row#${String(i).padStart(3, "0")}` } })));
    const alone = await fastestBatch(store);
    await fill(store, 100, 1_000);
    expect(store.size).toBe(100_020);
    const crowded = await fastestBatch(store);
    // Walking the other 100,000 documents on every query costs tens of milliseconds a batch; reading its own partition costs about what it did alone.
    expect(crowded).toBeLessThan(alone * 10 + 15);
  }, 60_000);

  it("keeps the partitions in step with puts, updates, deletes, re-puts and expiry", async () => {
    let now = 100;
    const store = new MemoryDocumentStore({ ttlAttribute: "expiresAt", nowSeconds: () => now });
    const rows = async (pk: string) => (await store.query({ pk })).items.map((item) => item.sk);
    await store.transact([{ kind: "put", item: { pk: "a", sk: "3" } }, { kind: "put", item: { pk: "a", sk: "1" } }, { kind: "put", item: { pk: "b", sk: "1", expiresAt: 150 } }]);
    expect(await rows("a")).toEqual(["1", "3"]);
    await store.delete({ key: { pk: "a", sk: "1" } });
    expect(await rows("a")).toEqual(["3"]);
    await store.put({ item: { pk: "a", sk: "1" } });
    await store.update({ key: { pk: "a", sk: "2" }, ops: [change.set("n", 1)] });
    expect(await rows("a")).toEqual(["1", "2", "3"]);
    expect(await rows("b")).toEqual(["1"]);
    now = 200;
    expect(store.sweepExpired()).toBe(1);
    expect(await rows("b")).toEqual([]);
    expect(await rows("nobody")).toEqual([]);
    await store.transact([{ kind: "delete", key: { pk: "a", sk: "1" } }, { kind: "delete", key: { pk: "a", sk: "2" } }, { kind: "delete", key: { pk: "a", sk: "3" } }]);
    expect(await rows("a")).toEqual([]);
    expect(store.size).toBe(0);
  });
});
