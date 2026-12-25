// ONE-PLAN 1225 (review): the parts of the request memo no other test held. (1) A write in flight at the same time as a read: neither a read that began before the write nor one that began while it was under way may be served after it, so
// the memo is emptied both before the write starts and after it ends. (2) Work left running after the answer keeps nothing. (3) A people-check query is kept under its projection, its filter and its index too.
import { GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it } from "vitest";
import type { ObjectStorage } from "@agentx/contracts";
import { OBJECT_MEMO_ONE_MAX, memoizingObjects, memoizingStore, withRequestReadMemo } from "../../packages/broker/src/core/request-read-memo.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { withRequestMemo } from "../../packages/broker/src/aws/request-read-memo-client.js";

const CO = "org_aaaaaaaaaaaaaaaaaaaa";
const PERSON = "f".repeat(64);
const grants = (extra: Record<string, unknown> = {}) => new QueryCommand({ TableName: "state", KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)", ExpressionAttributeValues: { ":pk": `ORG#${CO}#MEMBER#${PERSON}`, ":prefix": "PROJECT#" }, ConsistentRead: true, ...extra });
const registry = new GetCommand({ TableName: "state", Key: { pk: "DEVTASK#t1", sk: `PERSON_SUBJECT#${PERSON}` }, ConsistentRead: true });
const write = new PutCommand({ TableName: "state", Item: { pk: "DEVTASK#t1", sk: `PERSON_SUBJECT#${PERSON}` } });

interface Sender { send(command: unknown): Promise<unknown> }
interface Held { command: unknown; answer: (value: unknown) => void }
/** A table whose every command waits until the test answers it. */
function heldTable() {
  const held: Held[] = [];
  const memo = withRequestMemo<Sender>({ send: (command: unknown) => new Promise((resolve) => { held.push({ command, answer: resolve }); }) });
  return { held, memo };
}
const row = (value: string) => ({ Item: { value } });

describe("a write and a read in flight at the same time", () => {
  it("a read that began before the write, and ends after it, is not served to a read that comes after the write", async () => {
    const { held, memo } = heldTable();
    await withRequestReadMemo(async () => {
      const early = memo.send(registry);
      const writing = memo.send(write);
      held[1]!.answer({});
      await writing;
      held[0]!.answer(row("old"));
      expect(await early).toEqual(row("old"));
      const late = memo.send(registry);
      expect(held).toHaveLength(3);
      held[2]!.answer(row("new"));
      expect(await late).toEqual(row("new"));
    }, { listing: true });
  });

  it("a read that begins while the write is under way does not join one that began before it", async () => {
    const { held, memo } = heldTable();
    await withRequestReadMemo(async () => {
      const early = memo.send(registry);
      const writing = memo.send(write);
      const during = memo.send(registry);
      expect(held).toHaveLength(3);
      held[0]!.answer(row("old")); held[2]!.answer(row("newer")); held[1]!.answer({});
      expect(await early).toEqual(row("old"));
      expect(await during).toEqual(row("newer"));
      await writing;
    }, { listing: true });
  });

  it("a read answered while the write is under way is not served once the write is done, even when the write fails", async () => {
    for (const fails of [false, true]) {
      let reads = 0;
      let end: () => void = () => undefined;
      const memo = withRequestMemo<Sender>({ send: (command: unknown) => command instanceof PutCommand ? new Promise((resolve, reject) => { end = () => { if (fails) reject(new Error("timed out")); else resolve({}); }; }) : Promise.resolve(row(String(++reads))) });
      await withRequestReadMemo(async () => {
        const writing = memo.send(write).catch(() => undefined);
        expect(await memo.send(registry)).toEqual(row("1"));
        end();
        await writing;
        expect(await memo.send(registry)).toEqual(row("2"));
      }, { listing: true });
    }
  });

  it("the same holds for an object and a bucket call the port does not name (the erase's own)", async () => {
    let stored = "old";
    let end: () => void = () => undefined;
    const bucket = { get: async () => new TextEncoder().encode(stored), put: async () => undefined, stat: async () => undefined, delete: async () => undefined, deletePrefix: async () => true,
      deleteEveryVersion: () => new Promise<boolean>((resolve) => { end = () => { stored = "gone"; resolve(true); }; }) };
    const objects = memoizingObjects(bucket) as ObjectStorage & { deleteEveryVersion(prefix: string): Promise<boolean> };
    const read = async () => new TextDecoder().decode(await objects.get("k", 10));
    await withRequestReadMemo(async () => {
      expect(await read()).toBe("old");
      const erasing = objects.deleteEveryVersion("p/");
      expect(await read()).toBe("old");
      end();
      await erasing;
      expect(await read()).toBe("gone");
    });
  });
});

describe("work left running after the answer", () => {
  it("keeps nothing: each of its reads goes to the table", async () => {
    let reads = 0;
    const memo = withRequestMemo<Sender>({ send: async () => row(String(++reads)) });
    let release: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => { release = resolve; });
    let left: Promise<unknown[]> = Promise.resolve([]);
    await withRequestReadMemo(async () => {
      left = (async () => { await answered; return [await memo.send(registry), await memo.send(registry), await memo.send(new GetCommand({ TableName: "state", Key: { pk: "DEVTASK#t1", sk: "PEOPLE" }, ConsistentRead: true })), await memo.send(new GetCommand({ TableName: "state", Key: { pk: "DEVTASK#t1", sk: "PEOPLE" }, ConsistentRead: true }))]; })();
    }, { listing: true });
    release();
    expect(await left).toEqual([row("1"), row("2"), row("3"), row("4")]);
  });
});

describe("the whole query is the name", () => {
  it("another projection, filter or index is another read", async () => {
    let reads = 0;
    const memo = withRequestMemo<Sender>({ send: async () => ({ Items: [{ n: ++reads }] }) });
    const asked = [grants(), grants({ ProjectionExpression: "pk, sk" }), grants({ FilterExpression: "attribute_not_exists(revokedAt)" }), grants({ IndexName: "gsi1" })];
    await withRequestReadMemo(async () => {
      for (const command of asked) { await memo.send(command); await memo.send(command); }
    }, { listing: true });
    expect(reads).toBe(asked.length);
  });
});

describe("the store's lists and the bucket's budget", () => {
  it("a list of several pages is read page by page: the next page is never answered with the first one", async () => {
    const store = memoizingStore(new MemoryDocumentStore());
    for (const n of [1, 2, 3]) await store.put({ item: { pk: "DEVTASK#t1", sk: `MERGE_TRACKING#demo#${String(n)}`, n } });
    await withRequestReadMemo(async () => {
      const page = (cursor?: string) => store.query({ pk: "DEVTASK#t1", sk: { op: "beginsWith", prefix: "MERGE_TRACKING#" }, limit: 2, ...(cursor === undefined ? {} : { cursor }) });
      for (let round = 0; round < 2; round += 1) {
        const first = await page();
        expect(first.items.map((item) => item["n"])).toEqual([1, 2]);
        expect((await page(first.cursor)).items.map((item) => item["n"])).toEqual([3]);
      }
    });
  });

  it("a write gives back the room the emptied objects took: objects are kept again after it", async () => {
    let gets = 0;
    const objects = memoizingObjects({ put: async () => undefined, get: async () => { gets += 1; return new Uint8Array(OBJECT_MEMO_ONE_MAX); }, stat: async () => undefined, delete: async () => undefined, deletePrefix: async () => true });
    await withRequestReadMemo(async () => {
      for (let n = 0; n < 8; n += 1) await objects.get(`part${String(n)}`, OBJECT_MEMO_ONE_MAX);
      await objects.delete("part0");
      gets = 0;
      await objects.get("part1", OBJECT_MEMO_ONE_MAX);
      await objects.get("part1", OBJECT_MEMO_ONE_MAX);
    });
    expect(gets).toBe(1);
  });
});
