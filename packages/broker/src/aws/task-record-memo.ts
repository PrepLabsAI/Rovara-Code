import type { DocumentKey, DocumentStore, StoredDocument, TransactItem } from "@agentx/contracts";
import { FRESH_READS } from "../core/task-flow/reads.js";

/**
 * How long one read of a task record (`DEVTASK#<id>` / `META`) answers the reads of the same record in a merge pass. One row's read takes 6 to 9 s and reads the record about fourteen times (the pass's pick, verify, the
 * reconcile and its view, feedback, the test review, the Check, the settle); five seconds is shorter than one poll and than one row's read, so a record is at most this old when the sweep acts on it, and any write the
 * pass makes to it drops it at once (below), so the pass never reads back an older record than the one it wrote.
 */
export const TASK_RECORD_MEMO_MS = 5_000;

const isTaskRecord = (key: DocumentKey): boolean => key.sk === "META" && key.pk.startsWith("DEVTASK#");
const keyOf = (key: DocumentKey): string => `${key.pk}\u0000${key.sk}`;
const keysOfTransact = (items: readonly TransactItem[]): DocumentKey[] => items.map((item) => (item.kind === "put" ? item.item : item.key));

/**
 * The merge pass's store with its task records read once (beta 2026-12-15, E2E 15c): a task record is 30 to 50 KB and a row's read read it about fourteen times, about 550 KB a row of the pass's 4 MiB allowance
 * (`CORE_PASS_MAX_BYTES`). Six rows in flight (three lanes of two) spent the allowance in nearly every pass, and the last rows were cut off mid-read (`sweep.allowance_spent`: 45 rows in 40 passes, and five pull requests
 * stuck at "checking" for 20 to 37 minutes). Wrapped OVER the pass's bounded store, so a read answered here costs the allowance nothing.
 *
 * Only task records, only `get`, only for `TASK_RECORD_MEMO_MS`; every other read goes to the store as before. Any write that names the record (a put, update, delete or transaction step, whether it applied, failed its
 * condition or threw) drops it first, so a write retried on a failed condition reads the record again from the store. Each answer is a copy: a caller that changes what it was given cannot change what the next one gets.
 * Writes by OTHER processes (dispatch, the worker callback, a person's stop on the web) cannot drop it, so the reads a decision is made from (the reconcile's task, the pick: closed, stopped, ready, the Check) ask the store
 * through `FRESH_READS` (`readTaskFresh`), and what they read answers the reads after them. A pull request was otherwise called ready on a task closed seconds before (review of PR 2223).
 */
export function memoTaskRecords(store: DocumentStore, now: () => number): DocumentStore {
  const kept = new Map<string, { at: number; read: Promise<StoredDocument | undefined> }>();
  // A write moves the record's generation: a read that began before it ended is not kept (it may hold the record from before the write).
  const generation = new Map<string, number>();
  const drop = (keys: readonly DocumentKey[]): void => { for (const key of keys) { const id = keyOf(key); kept.delete(id); generation.set(id, (generation.get(id) ?? 0) + 1); } };
  const copy = (document: StoredDocument | undefined): StoredDocument | undefined => (document === undefined ? undefined : structuredClone(document));
  // One read of the store, kept for the next reads of the same record unless a write named it while it was in flight.
  const readThrough = async (key: DocumentKey, id: string): Promise<StoredDocument | undefined> => {
    const began = generation.get(id) ?? 0;
    const read = store.get(key);
    const entry = { at: now(), read };
    kept.set(id, entry);
    // A read that failed (the pass ran out, the store refused) is never kept: the next read asks the store.
    read.catch(() => { if (kept.get(id) === entry) kept.delete(id); });
    const document = await read;
    if ((generation.get(id) ?? 0) !== began && kept.get(id) === entry) kept.delete(id);
    return copy(document);
  };
  // The reads a decision is made from (`readTaskFresh`) always ask the store, and what they read answers the reads after them.
  const fresh: Pick<DocumentStore, "get"> = { get: async (key) => (isTaskRecord(key) ? await readThrough(key, keyOf(key)) : await store.get(key)) };
  return new Proxy(store, {
    get(target, property) {
      if (property === FRESH_READS) return fresh;
      if (property === "get") {
        return async (key: DocumentKey): Promise<StoredDocument | undefined> => {
          if (!isTaskRecord(key)) return await target.get(key);
          const id = keyOf(key);
          const found = kept.get(id);
          if (found !== undefined && now() - found.at < TASK_RECORD_MEMO_MS) return copy(await found.read);
          return await readThrough(key, id);
        };
      }
      if (property === "put") return async (request: Parameters<DocumentStore["put"]>[0]) => { drop([request.item]); try { return await target.put(request); } finally { drop([request.item]); } };
      if (property === "update") return async (request: Parameters<DocumentStore["update"]>[0]) => { drop([request.key]); try { return await target.update(request); } finally { drop([request.key]); } };
      if (property === "delete") return async (request: Parameters<DocumentStore["delete"]>[0]) => { drop([request.key]); try { return await target.delete(request); } finally { drop([request.key]); } };
      if (property === "transact") return async (items: readonly TransactItem[]) => { const keys = keysOfTransact(items); drop(keys); try { return await target.transact(items); } finally { drop(keys); } };
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) as unknown : value;
    },
  });
}
