// LIST-SPEED 1211: the per-request read memo (core/request-read-memo.ts). Inside one request each of the task record, People list, project grant and workspace record is read once; outside a request nothing is kept; a write empties it;
// a failed read is not kept; no caller can change what another is given.
import { GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it } from "vitest";
import { classifyDocumentClientCommand, withRequestMemo } from "../../packages/broker/src/aws/request-read-memo-client.js";
import { isMemoizedRecord, memoizedRead, memoizingStore, withRequestReadMemo } from "../../packages/broker/src/core/request-read-memo.js";
import { appliesCodeRetention, codeRetentionStore } from "../../packages/broker/src/core-host/retention.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";

const TASK = { pk: "DEVTASK#t1", sk: "META" };
const PEOPLE = { pk: "DEVTASK#t1", sk: "PEOPLE" };

function countingStore() {
  const inner = new MemoryDocumentStore();
  let reads = 0;
  const store = { ...inner, indexes: inner.indexes, get: async (key: Parameters<typeof inner.get>[0]) => { reads += 1; return inner.get(key); }, getMany: inner.getMany.bind(inner), put: inner.put.bind(inner), update: inner.update.bind(inner), delete: inner.delete.bind(inner), query: inner.query.bind(inner), queryIndex: inner.queryIndex.bind(inner), transact: inner.transact.bind(inner) };
  return { store: memoizingStore(store), reads: () => reads, inner };
}

describe("which records the memo keeps", () => {
  it("keeps exactly the task record, the People list, a project grant, a person's company membership and a workspace record", () => {
    expect(isMemoizedRecord(TASK)).toBe(true);
    expect(isMemoizedRecord(PEOPLE)).toBe(true);
    expect(isMemoizedRecord({ pk: "ORG#org_1#MEMBER#abc", sk: "PROJECT#payments" })).toBe(true);
    expect(isMemoizedRecord({ pk: "ORG#org_1#WORKSPACE#w1", sk: "META" })).toBe(true);
    expect(isMemoizedRecord({ pk: "DEVTASK#t1", sk: "COMMENT#1" })).toBe(false);
    expect(isMemoizedRecord({ pk: "ORG#org_1#COST#t1", sk: "TOTAL" })).toBe(false);
    expect(isMemoizedRecord({ pk: "ORG#org_1#MEMBER#abc", sk: "META" })).toBe(false);
    // U1 (the front door): a person's live company membership is read once for a request, not once for each check of each row (about 14 reads a row on beta). Any other row of that person is not kept.
    expect(isMemoizedRecord({ pk: "COMPANY_MEMBER#abc", sk: "COMPANY" })).toBe(true);
    expect(isMemoizedRecord({ pk: "COMPANY_MEMBER#abc", sk: "META" })).toBe(false);
    // TODAY-SPEED 1214: a developer's own record (every row of the same creator asked it again) and a task's engine mark.
    expect(isMemoizedRecord({ pk: "DEVELOPER#dev1", sk: "META" })).toBe(true);
    expect(isMemoizedRecord({ pk: "DEVELOPER#dev1", sk: "SESSION#1" })).toBe(false);
    expect(isMemoizedRecord({ pk: "TASK_ENGINE#t1", sk: "STAMP" })).toBe(true);
    expect(isMemoizedRecord({ pk: "TASK_ENGINE#t1", sk: "OTHER" })).toBe(false);
  });
});

describe("the store with the request memo", () => {
  it("reads a record once inside a request, and again for every read outside one", async () => {
    const { store, reads, inner } = countingStore();
    await inner.put({ item: { ...TASK, title: "a" } });
    await withRequestReadMemo(async () => {
      await Promise.all([store.get(TASK), store.get(TASK), store.get(TASK)]);
      await store.get(TASK);
    });
    expect(reads()).toBe(1);
    await store.get(TASK);
    await store.get(TASK);
    expect(reads()).toBe(3);
  });

  it("keeps the marks of the store it fronts, so a check for Code's retention still finds them on the registry's store", () => {
    const retained = codeRetentionStore(new MemoryDocumentStore());
    expect(appliesCodeRetention(retained)).toBe(true);
    expect(appliesCodeRetention(memoizingStore(retained))).toBe(true);
    expect(appliesCodeRetention(memoizingStore(new MemoryDocumentStore()))).toBe(false);
  });

  it("keeps nothing between two requests", async () => {
    const { store, reads, inner } = countingStore();
    await inner.put({ item: { ...TASK, title: "a" } });
    await withRequestReadMemo(() => store.get(TASK));
    await inner.put({ item: { ...TASK, title: "b" } });
    const second = await withRequestReadMemo(() => store.get(TASK));
    expect(second?.["title"]).toBe("b");
    expect(reads()).toBe(2);
  });

  it("does not keep a record that is not one of the four (every other read goes to the store)", async () => {
    const { store, reads, inner } = countingStore();
    await inner.put({ item: { pk: "DEVTASK#t1", sk: "COMMENT#1", text: "x" } });
    await withRequestReadMemo(async () => { await store.get({ pk: "DEVTASK#t1", sk: "COMMENT#1" }); await store.get({ pk: "DEVTASK#t1", sk: "COMMENT#1" }); });
    expect(reads()).toBe(2);
  });

  it("a write through the store ends the memo: the next read sees the change (put, update, delete and transact)", async () => {
    const { store, reads, inner } = countingStore();
    await inner.put({ item: { ...TASK, title: "a", n: 1 } });
    await withRequestReadMemo(async () => {
      expect((await store.get(TASK))?.["title"]).toBe("a");
      await store.put({ item: { ...TASK, title: "b", n: 1 } });
      expect((await store.get(TASK))?.["title"]).toBe("b");
      await store.update({ key: TASK, ops: [{ op: "set", path: ["title"], value: "c" }] });
      expect((await store.get(TASK))?.["title"]).toBe("c");
      await store.transact([{ kind: "put", item: { ...TASK, title: "d", n: 1 } }]);
      expect((await store.get(TASK))?.["title"]).toBe("d");
      await store.delete({ key: TASK });
      expect(await store.get(TASK)).toBeUndefined();
    });
    expect(reads()).toBe(5);
  });

  it("gives each caller its own copy, so one caller cannot change what another reads", async () => {
    const { store, inner } = countingStore();
    await inner.put({ item: { ...TASK, title: "a", nested: { list: [1, 2] } } });
    await withRequestReadMemo(async () => {
      const first = await store.get(TASK);
      ((first as unknown as { nested: { list: number[] } }).nested.list).push(3);
      (first as Record<string, unknown>)["title"] = "changed";
      const second = await store.get(TASK);
      expect(second).toEqual({ ...TASK, title: "a", nested: { list: [1, 2] } });
    });
  });

  it("does not keep a read that failed", async () => {
    let calls = 0;
    await withRequestReadMemo(async () => {
      const load = async () => { calls += 1; if (calls === 1) throw new Error("throttled"); return "ok"; };
      await expect(memoizedRead("k", load)).rejects.toThrow("throttled");
      await expect(memoizedRead("k", load)).resolves.toBe("ok");
      await expect(memoizedRead("k", load)).resolves.toBe("ok");
    });
    expect(calls).toBe(2);
  });

  it("a read that is still running after the request has answered goes to the store, not to the memo", async () => {
    const { store, reads, inner } = countingStore();
    await inner.put({ item: { ...TASK, title: "a" } });
    let late: (() => Promise<unknown>) | undefined;
    await withRequestReadMemo(async () => {
      await store.get(TASK);
      late = () => store.get(TASK);
    });
    await inner.put({ item: { ...TASK, title: "b" } });
    expect(((await late!()) as { title: string }).title).toBe("b");
    expect(reads()).toBe(2);
  });
});

describe("the document client with the request memo", () => {
  function fakeClient() {
    const rows = new Map<string, Record<string, unknown>>([["DEVTASK#t1\u0000PEOPLE", { pk: "DEVTASK#t1", sk: "PEOPLE", revision: 1 }]]);
    const seen: string[] = [];
    const client = { send: async (command: unknown): Promise<unknown> => {
      seen.push((command as { constructor: { name: string } }).constructor.name);
      if (command instanceof GetCommand) { const key = command.input.Key as { pk: string; sk: string }; return { Item: rows.get(`${key.pk}\u0000${key.sk}`) }; }
      if (command instanceof PutCommand) { const item = command.input.Item as { pk: string; sk: string }; rows.set(`${item.pk}\u0000${item.sk}`, item); return {}; }
      return { Items: [] };
    } };
    return { client, seen };
  }
  const get = (pk: string, sk: string) => new GetCommand({ TableName: "state", Key: { pk, sk }, ConsistentRead: true });

  it("reads a record once inside a request, and a write through the client ends the memo", async () => {
    const { client, seen } = fakeClient();
    const memo = withRequestMemo(client);
    await withRequestReadMemo(async () => {
      await memo.send(get("DEVTASK#t1", "PEOPLE"));
      await memo.send(get("DEVTASK#t1", "PEOPLE"));
      expect(seen).toEqual(["GetCommand"]);
      await memo.send(new PutCommand({ TableName: "state", Item: { pk: "DEVTASK#t1", sk: "PEOPLE", revision: 2 } }));
      const after = await memo.send(get("DEVTASK#t1", "PEOPLE")) as { Item: { revision: number } };
      expect(after.Item.revision).toBe(2);
    });
    expect(seen).toEqual(["GetCommand", "PutCommand", "GetCommand"]);
  });

  it("sends straight through outside a request, and wraps a client once", async () => {
    const { client, seen } = fakeClient();
    const memo = withRequestMemo(client);
    expect(withRequestMemo(memo)).toBe(memo);
    expect(withRequestMemo(client)).toBe(memo);
    await memo.send(get("DEVTASK#t1", "PEOPLE"));
    await memo.send(get("DEVTASK#t1", "PEOPLE"));
    expect(seen).toEqual(["GetCommand", "GetCommand"]);
  });

  it("classifies: a plain consistent read of one of the four records is kept; other reads are reads; anything else is a write", () => {
    expect(classifyDocumentClientCommand(get("DEVTASK#t1", "META")).kind).toBe("record");
    expect(classifyDocumentClientCommand(get("DEVTASK#t1", "COMMENT#1")).kind).toBe("read");
    expect(classifyDocumentClientCommand(new GetCommand({ TableName: "state", Key: { pk: "DEVTASK#t1", sk: "META" } })).kind).toBe("read");
    expect(classifyDocumentClientCommand(new GetCommand({ TableName: "state", Key: { pk: "DEVTASK#t1", sk: "META" }, ConsistentRead: true, ProjectionExpression: "title" })).kind).toBe("read");
    expect(classifyDocumentClientCommand(new QueryCommand({ TableName: "state", KeyConditionExpression: "pk = :p", ExpressionAttributeValues: { ":p": "x" } })).kind).toBe("read");
    expect(classifyDocumentClientCommand(new PutCommand({ TableName: "state", Item: { pk: "a", sk: "b" } })).kind).toBe("write");
    expect(classifyDocumentClientCommand({ unknown: true }).kind).toBe("write");
  });
});

describe("the store and the document client share one read of a record of the state table (TODAY-SPEED 1214)", () => {
  const get = (pk: string, sk: string, table = "state") => new GetCommand({ TableName: table, Key: { pk, sk }, ConsistentRead: true });
  function world() {
    const inner = new MemoryDocumentStore();
    let storeReads = 0, clientReads = 0;
    const store = memoizingStore({ ...inner, indexes: inner.indexes, get: async (key: Parameters<typeof inner.get>[0]) => { storeReads += 1; return inner.get(key); }, getMany: inner.getMany.bind(inner), put: inner.put.bind(inner), update: inner.update.bind(inner), delete: inner.delete.bind(inner), query: inner.query.bind(inner), queryIndex: inner.queryIndex.bind(inner), transact: inner.transact.bind(inner) });
    const rows = new Map<string, Record<string, unknown>>([["DEVTASK#t1\u0000META", { pk: "DEVTASK#t1", sk: "META", title: "a" }], ["DEVELOPER#d1\u0000META", { pk: "DEVELOPER#d1", sk: "META", name: "Ada" }]]);
    const client = withRequestMemo({ send: async (command: unknown): Promise<unknown> => { clientReads += 1; if (command instanceof GetCommand) { const key = command.input.Key as { pk: string; sk: string }; return { Item: rows.get(`${key.pk}\u0000${key.sk}`), $metadata: {} }; } return {}; } });
    return { inner, store, client, reads: () => ({ store: storeReads, client: clientReads }) };
  }

  it("a task's record read through the client is not read again through the store, and the other way round", async () => {
    const w = world();
    await w.inner.put({ item: { pk: "DEVTASK#t1", sk: "META", title: "a" } });
    await withRequestReadMemo(async () => {
      const fromClient = await w.client.send(get("DEVTASK#t1", "META")) as { Item?: { title: string } };
      const fromStore = await w.store.get({ pk: "DEVTASK#t1", sk: "META" });
      expect(fromClient.Item?.title).toBe("a");
      expect(fromStore?.["title"]).toBe("a");
    });
    expect(w.reads()).toEqual({ store: 0, client: 1 });
    const second = world();
    await second.inner.put({ item: { pk: "DEVTASK#t1", sk: "META", title: "a" } });
    await withRequestReadMemo(async () => {
      await second.store.get({ pk: "DEVTASK#t1", sk: "META" });
      const fromClient = await second.client.send(get("DEVTASK#t1", "META")) as { Item?: { title: string } };
      expect(fromClient.Item?.title).toBe("a");
    });
    expect(second.reads()).toEqual({ store: 1, client: 0 });
  });

  it("each door is given its own copy, and a write ends the shared read for both", async () => {
    const w = world();
    await w.inner.put({ item: { pk: "DEVTASK#t1", sk: "META", title: "a" } });
    await withRequestReadMemo(async () => {
      const one = await w.client.send(get("DEVTASK#t1", "META")) as { Item: { title: string } };
      one.Item.title = "changed";
      expect((await w.store.get({ pk: "DEVTASK#t1", sk: "META" }))?.["title"]).toBe("a");
      await w.store.put({ item: { pk: "DEVTASK#t1", sk: "META", title: "b" } });
      expect((await w.store.get({ pk: "DEVTASK#t1", sk: "META" }))?.["title"]).toBe("b");
    });
  });

  it("a record of the sign-in table (a developer's) is kept by the client alone, never shared with the store's table", async () => {
    const w = world();
    await withRequestReadMemo(async () => {
      expect(await w.store.get({ pk: "DEVELOPER#d1", sk: "META" })).toBeUndefined();
      const found = await w.client.send(get("DEVELOPER#d1", "META", "signin")) as { Item?: { name: string } };
      expect(found.Item?.name).toBe("Ada");
      await w.client.send(get("DEVELOPER#d1", "META", "signin"));
    });
    expect(w.reads()).toEqual({ store: 1, client: 1 });
  });
});
