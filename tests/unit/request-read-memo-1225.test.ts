// ONE-PLAN 1225 (Lane A): the request memo reaches lists and objects. Inside ONE request a list a row's checks ask again (a task's merge tracking, a workspace's operations, artifact rows, pull request rows, the merge standing's head records, a
// person's queue) and an object a row's proof reads (an evidence pack, a plan document) are read from the store or bucket once, under everything that decides the answer; outside a request nothing is kept; a write empties the memo; a failed
// read is not kept; no caller can change what another is given; and a read that is not a repeat of the same question (another request, store, bucket, limit, cursor or key) is never answered from it. It is data only: no check of access is here.
import { describe, expect, it } from "vitest";
import type { ObjectMeta, ObjectStorage, QueryRequest } from "@agentx/contracts";
import { OBJECT_MEMO_ONE_MAX, OBJECT_MEMO_TOTAL_MAX, isMemoizedQuery, memoizingObjects, memoizingStore, withRequestReadMemo } from "../../packages/broker/src/core/request-read-memo.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";

const WORKSPACE = "ORG#org_aaaaaaaaaaaaaaaaaaaa#WORKSPACE#w1";
const beginsWith = (prefix: string) => ({ op: "beginsWith" as const, prefix });

describe("which lists the memo keeps", () => {
  it("keeps the lists a row's checks ask again, and no other", () => {
    for (const request of [
      { pk: "DEVTASK#t1", sk: beginsWith("MERGE_TRACKING#") }, { pk: "DEVTASK#t1", sk: beginsWith("OVERRIDE#") },
      { pk: WORKSPACE, sk: beginsWith("OPERATION#") }, { pk: WORKSPACE, sk: beginsWith("PULL_REQUEST#") }, { pk: WORKSPACE, sk: beginsWith("ARTIFACT#") }, { pk: WORKSPACE, sk: beginsWith("ARTIFACT#op1#") },
      { pk: "ORG#org_aaaaaaaaaaaaaaaaaaaa#ROVARA_CHECK", sk: beginsWith("t1#") }, { pk: "ORG#org_aaaaaaaaaaaaaaaaaaaa#TASK_QUEUE#dev1", sk: beginsWith("QUEUED#") },
    ]) expect(isMemoizedQuery(request), JSON.stringify(request)).toBe(true);
    for (const request of [
      // the money ledger is read, read again and compared to see whether it moved: never kept
      { pk: "ORG#org_aaaaaaaaaaaaaaaaaaaa#COST#t1", sk: beginsWith("ENTRY#") },
      { pk: "DEVTASK#t1", sk: beginsWith("COMMENT#") }, { pk: WORKSPACE, sk: beginsWith("EVENT#") }, { pk: WORKSPACE }, { pk: WORKSPACE, sk: { op: "between" as const, low: "OPERATION#", high: "OPERATION#~" } },
      { pk: "ORG#org_aaaaaaaaaaaaaaaaaaaa#TASK_QUEUE#dev1", sk: beginsWith("DONE#") }, { pk: "SESSION#s1", sk: beginsWith("OPERATION#") }, { pk: "DEVELOPER#dev1", sk: beginsWith("TASK#") },
    ]) expect(isMemoizedQuery(request), JSON.stringify(request)).toBe(false);
  });
});

function countingStore() {
  const inner = new MemoryDocumentStore();
  const queries: QueryRequest[] = [];
  const store = { ...inner, indexes: inner.indexes, get: inner.get.bind(inner), getMany: inner.getMany.bind(inner), put: inner.put.bind(inner), update: inner.update.bind(inner), delete: inner.delete.bind(inner),
    query: async (request: QueryRequest) => { queries.push(request); return inner.query(request); }, queryIndex: inner.queryIndex.bind(inner), transact: inner.transact.bind(inner) };
  return { store: memoizingStore(store), queries, inner };
}

describe("a list inside a request", () => {
  it("is read once however many checks ask it, and read again outside a request", async () => {
    const { store, queries, inner } = countingStore();
    await inner.put({ item: { pk: "DEVTASK#t1", sk: "MERGE_TRACKING#demo#1", state: "open" } });
    const ask = () => store.query({ pk: "DEVTASK#t1", sk: beginsWith("MERGE_TRACKING#") });
    const answers = await withRequestReadMemo(async () => [await Promise.all([ask(), ask(), ask()]), await ask()]);
    expect(queries).toHaveLength(1);
    expect(answers.flat().every((page) => page.items.length === 1 && page.items[0]?.["state"] === "open")).toBe(true);
    await ask();
    await ask();
    expect(queries).toHaveLength(3);
  });

  it("is kept under the whole request: another partition, prefix, page size, cursor, order or filter is another read", async () => {
    const { store, queries } = countingStore();
    const base = { pk: WORKSPACE, sk: beginsWith("OPERATION#"), limit: 200 };
    await withRequestReadMemo(async () => {
      await store.query(base);
      await store.query({ ...base, pk: "ORG#org_bbbbbbbbbbbbbbbbbbbb#WORKSPACE#w1" });
      await store.query({ ...base, sk: beginsWith("ARTIFACT#") });
      await store.query({ ...base, limit: 1 });
      await store.query({ ...base, descending: true });
      await store.query({ ...base, filter: { op: "exists", path: "id" } as never });
      await store.query({ ...base });
    });
    expect(queries).toHaveLength(6);
  });

  it("is never shared between stores (another store's list is another list), nor between two requests that run at the same time", async () => {
    const one = countingStore(), two = countingStore();
    await one.inner.put({ item: { pk: "DEVTASK#t1", sk: "MERGE_TRACKING#demo#1", from: "one" } });
    await two.inner.put({ item: { pk: "DEVTASK#t1", sk: "MERGE_TRACKING#demo#1", from: "two" } });
    const ask = (store: ReturnType<typeof countingStore>["store"]) => store.query({ pk: "DEVTASK#t1", sk: beginsWith("MERGE_TRACKING#") });
    const [first, second] = await withRequestReadMemo(async () => [await ask(one.store), await ask(two.store)]);
    expect(first.items[0]?.["from"]).toBe("one");
    expect(second.items[0]?.["from"]).toBe("two");
    // two requests at once keep nothing between them
    const answers = await Promise.all([withRequestReadMemo(() => ask(one.store)), withRequestReadMemo(() => ask(one.store))]);
    expect(answers).toHaveLength(2);
    expect(one.queries).toHaveLength(3);
  });

  it("is read again after a write through the store, and a write empties the memo before it starts", async () => {
    const { store, queries } = countingStore();
    const ask = () => store.query({ pk: "DEVTASK#t1", sk: beginsWith("MERGE_TRACKING#") });
    const seen = await withRequestReadMemo(async () => {
      const before = await ask();
      await store.put({ item: { pk: "DEVTASK#t1", sk: "MERGE_TRACKING#demo#1", state: "merged" } });
      return [before, await ask(), await ask()];
    });
    expect(seen[0]?.items).toHaveLength(0);
    expect(seen[1]?.items[0]?.["state"]).toBe("merged");
    expect(queries).toHaveLength(2);
  });

  it("is not kept when its read failed, and each caller is given a copy of its own", async () => {
    const inner = new MemoryDocumentStore();
    let calls = 0;
    const store = memoizingStore({ ...inner, indexes: inner.indexes, get: inner.get.bind(inner), getMany: inner.getMany.bind(inner), put: inner.put.bind(inner), update: inner.update.bind(inner), delete: inner.delete.bind(inner),
      query: async (request: QueryRequest) => { calls += 1; if (calls === 1) throw new Error("throttled"); return inner.query(request); }, queryIndex: inner.queryIndex.bind(inner), transact: inner.transact.bind(inner) });
    await inner.put({ item: { pk: "DEVTASK#t1", sk: "MERGE_TRACKING#demo#1", state: "open" } });
    const ask = () => store.query({ pk: "DEVTASK#t1", sk: beginsWith("MERGE_TRACKING#") });
    await withRequestReadMemo(async () => {
      await expect(ask()).rejects.toThrow("throttled");
      const one = await ask();
      one.items[0]!["state"] = "changed";
      expect((await ask()).items[0]?.["state"]).toBe("open");
    });
    expect(calls).toBe(2);
  });

  it("is not kept for a list outside the list of lists (the money ledger is read, and read again to see whether it moved)", async () => {
    const { store, queries, inner } = countingStore();
    await inner.put({ item: { pk: "ORG#org_aaaaaaaaaaaaaaaaaaaa#COST#t1", sk: "ENTRY#1", micros: 5 } });
    await withRequestReadMemo(async () => {
      await store.query({ pk: "ORG#org_aaaaaaaaaaaaaaaaaaaa#COST#t1", sk: beginsWith("ENTRY#") });
      await store.query({ pk: "ORG#org_aaaaaaaaaaaaaaaaaaaa#COST#t1", sk: beginsWith("ENTRY#") });
    });
    expect(queries).toHaveLength(2);
  });
});

const META: ObjectMeta = { contentType: "application/json", metadata: {}, retention: "evidence-std" };

function countingObjects(initial: Record<string, Uint8Array> = {}) {
  const held = new Map(Object.entries(initial));
  const gets: Array<{ key: string; maxBytes: number }> = [];
  const objects: ObjectStorage = {
    put: async (key, bytes) => { held.set(key, bytes); },
    get: async (key, maxBytes) => { gets.push({ key, maxBytes }); const bytes = held.get(key); return bytes === undefined || bytes.byteLength > maxBytes ? undefined : bytes; },
    stat: async (key) => { const bytes = held.get(key); return bytes === undefined ? undefined : { bytes: bytes.byteLength, metadata: {} }; },
    delete: async (key) => { held.delete(key); },
    deletePrefix: async (prefix) => { for (const key of [...held.keys()]) if (key.startsWith(prefix)) held.delete(key); return true; },
  };
  return { objects: memoizingObjects(objects), gets, held };
}
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe("an object inside a request", () => {
  it("is read from the bucket once however many proofs ask it, and again outside a request", async () => {
    const { objects, gets } = countingObjects({ "private/o/w1/evidence-pack/d/x.json": text("pack") });
    const key = "private/o/w1/evidence-pack/d/x.json";
    const answers = await withRequestReadMemo(async () => [...await Promise.all([objects.get(key, 100), objects.get(key, 100)]), await objects.get(key, 100)]);
    expect(answers.map((bytes) => new TextDecoder().decode(bytes))).toEqual(["pack", "pack", "pack"]);
    expect(gets).toHaveLength(1);
    await objects.get(key, 100);
    await objects.get(key, 100);
    expect(gets).toHaveLength(3);
  });

  it("is kept under its key and the limit it was asked with: another limit (which decides whether it fits) or another key is another read", async () => {
    const { objects, gets } = countingObjects({ "a": text("0123456789"), "b": text("b") });
    const seen = await withRequestReadMemo(async () => [await objects.get("a", 100), await objects.get("a", 5), await objects.get("a", 100), await objects.get("a", 5), await objects.get("b", 100), await objects.get("missing", 100), await objects.get("missing", 100)]);
    expect(seen.map((bytes) => bytes === undefined ? undefined : new TextDecoder().decode(bytes))).toEqual(["0123456789", undefined, "0123456789", undefined, "b", undefined, undefined]);
    // a/100, a/5, b/100 and missing/100 are read once each; the repeats of a/100, a/5 and missing/100 are answered from them
    expect(gets).toHaveLength(4);
  });

  it("is never shared between two buckets", async () => {
    const one = countingObjects({ k: text("one") }), two = countingObjects({ k: text("two") });
    const seen = await withRequestReadMemo(async () => [await one.objects.get("k", 10), await two.objects.get("k", 10)]);
    expect(seen.map((bytes) => new TextDecoder().decode(bytes))).toEqual(["one", "two"]);
  });

  it("is read again after the request writes it, deletes it or deletes its folder", async () => {
    const { objects, gets } = countingObjects({ "f/k": text("old") });
    const seen = await withRequestReadMemo(async () => {
      const first = await objects.get("f/k", 10);
      await objects.put("f/k", text("new"), META, { overwrite: true });
      const second = await objects.get("f/k", 10);
      await objects.delete("f/k");
      const third = await objects.get("f/k", 10);
      await objects.put("f/k", text("again"), META);
      await objects.get("f/k", 10);
      await objects.deletePrefix("f/");
      return [first, second, third, await objects.get("f/k", 10)];
    });
    expect(seen.map((bytes) => bytes === undefined ? undefined : new TextDecoder().decode(bytes))).toEqual(["old", "new", undefined, undefined]);
    expect(gets).toHaveLength(5);
  });

  it("gives each caller a copy of its own, of the kind the bucket gave (a Buffer stays a Buffer)", async () => {
    const { objects } = countingObjects({ k: Buffer.from("hello") });
    await withRequestReadMemo(async () => {
      const one = await objects.get("k", 10);
      const two = await objects.get("k", 10);
      expect(Buffer.isBuffer(one) && Buffer.isBuffer(two)).toBe(true);
      one![0] = 0x4a;
      expect(new TextDecoder().decode(two)).toBe("hello");
      expect(new TextDecoder().decode(await objects.get("k", 10))).toBe("hello");
    });
  });

  it("keeps small objects only: one past the one-object limit, or past the request's total, is read again", async () => {
    const big = new Uint8Array(OBJECT_MEMO_ONE_MAX + 1);
    const { objects, gets } = countingObjects({ big, ...Object.fromEntries(Array.from({ length: 9 }, (_, n) => [`part${String(n)}`, new Uint8Array(OBJECT_MEMO_ONE_MAX)])) });
    await withRequestReadMemo(async () => {
      await objects.get("big", big.byteLength);
      await objects.get("big", big.byteLength);
      // eight parts of the one-object limit fill the request's total; the ninth is not kept
      for (let n = 0; n < 9; n += 1) await objects.get(`part${String(n)}`, OBJECT_MEMO_ONE_MAX);
      for (let n = 0; n < 9; n += 1) await objects.get(`part${String(n)}`, OBJECT_MEMO_ONE_MAX);
    });
    expect(OBJECT_MEMO_TOTAL_MAX).toBe(8 * OBJECT_MEMO_ONE_MAX);
    expect(gets.filter((get) => get.key === "big")).toHaveLength(2);
    expect(gets.filter((get) => get.key === "part8")).toHaveLength(2);
    expect(gets.filter((get) => get.key === "part0")).toHaveLength(1);
  });

  it("is not kept when its read failed", async () => {
    let calls = 0;
    const objects = memoizingObjects({ put: async () => undefined, get: async () => { calls += 1; if (calls === 1) throw new Error("slow down"); return text("ok"); }, stat: async () => undefined, delete: async () => undefined, deletePrefix: async () => true });
    await withRequestReadMemo(async () => {
      await expect(objects.get("k", 10)).rejects.toThrow("slow down");
      expect(new TextDecoder().decode(await objects.get("k", 10))).toBe("ok");
      await objects.get("k", 10);
    });
    expect(calls).toBe(2);
  });

  it("keeps the marks of the bucket it fronts, and leaves `stat` to the bucket", async () => {
    const mark = Symbol("retention");
    const inner = countingObjects({ k: text("x") });
    const marked = Object.assign(Object.create(null) as object, inner.objects, { [mark]: true }) as ObjectStorage;
    expect((memoizingObjects(marked) as unknown as Record<symbol, unknown>)[mark]).toBe(true);
    expect(await inner.objects.stat("k")).toEqual({ bytes: 1, metadata: {} });
  });

  it("lets a caller wrap one of its methods with a spy that calls the original, without a loop", async () => {
    const inner = countingObjects({ k: text("x") });
    const objects = memoizingObjects(inner.objects);
    const original = objects.get.bind(objects);
    const seen: string[] = [];
    objects.get = async (key, maxBytes) => { seen.push(key); return original(key, maxBytes); };
    await withRequestReadMemo(async () => { await objects.get("k", 10); await objects.get("k", 10); });
    expect(seen).toEqual(["k", "k"]);
    expect(inner.gets).toHaveLength(1);
  });
});
