// Batch A L1 (DEEP-CHECK-1215 cluster B, part 1): the merge sweep reads a task's record ONCE per pull request row and passes it down.
//
// A row's read went through verify, reconcile, feedback, the test review and the Check, and each of them read the task record again (`DEVTASK#<id>` / `META`, 30 to 50 KB on beta): about fourteen reads, about 550 KB a
// row of the pass's 4 MiB store allowance, so a three-lane pass ran out part way (beta 2026-12-15: 29 of 50 passes in E2E 1215d). #2223 put a five-second memo in front of the store; its lifetime was a clock, and a memo whose
// lifetime is a clock can hand a decision an answer from before another writer's change (its review found it could call a closed task ready).
//
// This replaces it with an explicit lifetime: ONE row. The sweep runs each row inside `inRowRead`; inside it the first read of a task record goes to the store and every later read of the same record is answered from that
// read, until the row ends or the row itself writes the record (a put, update, delete or transaction step that names it drops it, before and after, applied or not, so a write retried on a failed condition reads again). A
// read a decision must make fresh (`readTaskFresh`: the pick, and the fresh check before a READY merge standing is stored) always asks the store, and what it reads answers the reads after it. Outside a row nothing is kept.
// Each answer is a copy: a caller that changes what it was given cannot change what the next one gets. Every write the row makes stays compare-and-set on the workflow's revision or the item's version, so a record read early
// can never be written back over a newer one.
import { AsyncLocalStorage } from "node:async_hooks";
import type { DocumentKey, DocumentStore, StoredDocument, TransactItem } from "@agentx/contracts";
import { OPERATION_SK_PREFIX } from "../task-flow/keys.js";
import { FRESH_READS } from "../task-flow/reads.js";

interface Shared { fence: string; value: unknown }

interface RowReads {
  kept: Map<string, Promise<StoredDocument | undefined>>;
  /** What the row derived from a read of many records, kept for the row only and for as long as the task's workflow revision is the one it was read under (`rowShared`). */
  shared: Map<string, Shared>;
  /** What the row's reads cost the store: task-record reads that went to the store, those answered from the row's read, and the bytes the store sent for them. */
  storeReads: number;
  keptReads: number;
  storeBytes: number;
  /** Derived reads answered from the row's share (`rowShared`). */
  sharedReads: number;
}

const rows = new AsyncLocalStorage<RowReads>();

/** The share a row-read store offers (`rowShared`); a store that is not one has none. */
export const ROW_SHARE: unique symbol = Symbol.for("rovara.store.rowShare");
type Share = <T>(key: string, task: DocumentKey, read: () => Promise<T | undefined>) => Promise<T | undefined>;

const isTaskRecord = (key: DocumentKey): boolean => key.sk === "META" && key.pk.startsWith("DEVTASK#");
const idOf = (key: DocumentKey): string => `${key.pk}\u0000${key.sk}`;
const copy = (document: StoredDocument | undefined): StoredDocument | undefined => (document === undefined ? undefined : structuredClone(document));
const keysOfTransact = (items: readonly TransactItem[]): DocumentKey[] => items.map((item) => (item.kind === "put" ? item.item : item.key));

/** What one row's task-record reads cost (for the sweep's log and the load test). */
export interface RowReadCost { storeReads: number; keptReads: number; storeBytes: number; sharedReads: number }

/** Runs one row with its own read of each task record. Answers what the row's work answers, and what its reads cost. */
export async function inRowRead<T>(work: () => Promise<T>): Promise<{ value: T; cost: RowReadCost }> {
  const reads: RowReads = { kept: new Map(), shared: new Map(), storeReads: 0, keptReads: 0, storeBytes: 0, sharedReads: 0 };
  const value = await rows.run(reads, work);
  return { value, cost: { storeReads: reads.storeReads, keptReads: reads.keptReads, storeBytes: reads.storeBytes, sharedReads: reads.sharedReads } };
}

/** The store as a sweep's rows read it: task records once per row (see above); everything else, and anything outside a row, as the store answers. */
export function rowTaskReads(store: DocumentStore): DocumentStore {
  const fromStore = (row: RowReads, key: DocumentKey, id: string): Promise<StoredDocument | undefined> => {
    const read = store.get(key).then((document) => { row.storeReads += 1; row.storeBytes += document === undefined ? 0 : Buffer.byteLength(JSON.stringify(document)); return document; });
    row.kept.set(id, read);
    // A read that failed (a spent pass, a refusal) is never kept: the next read asks the store.
    read.catch(() => { if (row.kept.get(id) === read) row.kept.delete(id); });
    return read;
  };
  // What the row derived from operation rows is forgotten by a write of the row to one (it creates none today: a step's operation is made by another writer, and the fence below sees that).
  const drop = (keys: readonly DocumentKey[]): void => {
    const row = rows.getStore();
    if (row === undefined) return;
    for (const key of keys) { row.kept.delete(idOf(key)); if (key.sk.startsWith(OPERATION_SK_PREFIX)) row.shared.clear(); }
  };
  // The fence: the task's workflow revision and candidate, as the store holds them now (never the row's kept record, which is as old as the row's first read), read with `target.get` so the row's kept record is left as it was.
  const fenceOf = async (task: DocumentKey): Promise<string | undefined> => {
    const record = await store.get(task);
    const workflow = record?.["workflow"] as { revision?: unknown; candidate?: { digest?: unknown } } | undefined;
    return typeof workflow?.revision === "number" ? `${String(workflow.revision)}\u0000${typeof workflow.candidate?.digest === "string" ? workflow.candidate.digest : ""}` : undefined;
  };
  const share: Share = async (key, task, read) => {
    const row = rows.getStore();
    if (row === undefined) return await read();
    // The fence is taken BEFORE the read: a change after it shows as a different fence on the next use, never as an old answer kept under a new one.
    const fence = await fenceOf(task);
    if (fence === undefined) return await read();
    const found = row.shared.get(key);
    if (found !== undefined && found.fence === fence) { row.sharedReads += 1; return structuredClone(found.value) as Awaited<ReturnType<typeof read>>; }
    row.shared.delete(key);
    const value = await read();
    if (value !== undefined) row.shared.set(key, { fence, value: structuredClone(value) });
    return value;
  };
  const writing = async <R>(keys: readonly DocumentKey[], write: () => Promise<R>): Promise<R> => { drop(keys); try { return await write(); } finally { drop(keys); } };
  const fresh: Pick<DocumentStore, "get"> = {
    get: async (key) => {
      const row = rows.getStore();
      return row === undefined || !isTaskRecord(key) ? await store.get(key) : copy(await fromStore(row, key, idOf(key)));
    },
  };
  return new Proxy(store, {
    get(target, property) {
      if (property === FRESH_READS) return fresh;
      if (property === ROW_SHARE) return share;
      if (property === "get") {
        return async (key: DocumentKey): Promise<StoredDocument | undefined> => {
          const row = rows.getStore();
          if (row === undefined || !isTaskRecord(key)) return await target.get(key);
          const id = idOf(key);
          const found = row.kept.get(id);
          if (found !== undefined) { row.keptReads += 1; return copy(await found); }
          return copy(await fromStore(row, key, id));
        };
      }
      if (property === "put") return async (request: Parameters<DocumentStore["put"]>[0]) => await writing([request.item], () => target.put(request));
      if (property === "update") return async (request: Parameters<DocumentStore["update"]>[0]) => await writing([request.key], () => target.update(request));
      if (property === "delete") return async (request: Parameters<DocumentStore["delete"]>[0]) => await writing([request.key], () => target.delete(request));
      if (property === "transact") return async (items: readonly TransactItem[]) => await writing(keysOfTransact(items), () => target.transact(items));
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) as unknown : value;
    },
  });
}

/**
 * What one row derives from a read of many records, read once for the row (the merge sweep reads a task's proof three times in one job: verify, the standing's facts, the Check's verdict). `read` runs the first time and whenever the
 * task's workflow revision (or candidate) is no longer the one the kept answer was read under; otherwise the row's own earlier answer is returned, as a copy. A step that changes what is derived from (a new operation of the task) is
 * made together with a write of the task's record at a higher revision, so the fence sees it. Outside a row, or on a store that is not a row's, `read` runs every time: nothing is kept past the row, and a row shares
 * nothing with another (each task's job has its own; a share names the task's record). An answer of `undefined` (a read that could not be made) is never kept.
 */
export async function rowShared<T>(store: DocumentStore, key: string, task: DocumentKey, read: () => Promise<T | undefined>): Promise<T | undefined> {
  const share = Reflect.get(store, ROW_SHARE) as Share | undefined;
  return share === undefined ? await read() : await share(key, task, read);
}
