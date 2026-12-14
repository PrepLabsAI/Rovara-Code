// LIST-SPEED 1211: a read memo for ONE request. While the task list (or one task's read) runs, the same few records are asked for again and again by the checks that judge each row (the money, the readable, the standing, the queue): the task
// record, its People list, the person's project grant and the workspace record. Within one request those records are one moment's facts, so each is read from the table once and the rest of the request is answered from that read.
//
// The rules held here:
//  - Scoped to ONE request: `withRequestReadMemo` opens it (an AsyncLocalStorage, the way `withSharedDocumentLoads` scopes a press), and it ends with the request. Nothing is kept after it, never across requests, never between readers' requests;
//    a read that is still running after the request has answered goes to the table, not to the memo. Outside a scope every read goes straight to the table, exactly as before.
//  - Only the records above and those `isMemoizedRecord` lists: the records a row's checks ask for over and over. Every other read goes to the table.
//  - A write ends the memo's trust at once: any write the store or the client sees (a put, update, delete or transaction, or a command this file does not know) empties the memo before it starts and again when it is done, so a record is
//    never read from the memo after the request has changed it.
//  - A read that failed is not kept. Every reader gets its own copy of a kept record, so no caller can change what another reader is given.
//  - It decides nothing: the checks that decide access still run for every row. What they read comes from the request's one read of the record instead of from a new one each time.
import { AsyncLocalStorage } from "node:async_hooks";
import type { DocumentKey, DocumentStore } from "@agentx/contracts";

interface RequestMemo {
  readonly reads: Map<string, Promise<unknown>>;
  /** Set when the request has answered: a read still running after that is never memoized. */
  closed: boolean;
}

const scope = new AsyncLocalStorage<RequestMemo>();

/**
 * Runs `run` with its repeated reads of the task record, People list, project grant and workspace record shared: inside it each of these records is read from the table once. Scoped to the call and gone when it ends. Already inside
 * one, `run` shares that request's memo (one request, one memo).
 */
export function withRequestReadMemo<T>(run: () => Promise<T>): Promise<T> {
  if (scope.getStore() !== undefined) return run();
  const memo: RequestMemo = { reads: new Map(), closed: false };
  return scope.run(memo, async () => {
    try { return await run(); } finally { memo.closed = true; memo.reads.clear(); }
  });
}

/** Empties the request's memo (a write has been, or is being, made). Nothing outside a request memo. */
export function forgetRequestReads(): void {
  scope.getStore()?.reads.clear();
}

/** The records a row's checks ask for over and over: a task's own record and People list, a person's project grant in a company, a person's company membership, a workspace's record, a developer's record and a task's engine mark. */
export function isMemoizedRecord(key: DocumentKey): boolean {
  const { pk, sk } = key;
  if (typeof pk !== "string" || typeof sk !== "string") return false;
  if (pk.startsWith("DEVTASK#")) return sk === "META" || sk === "PEOPLE";
  // U1 (the front door): a person's live company membership (the sign-in table's `COMPANY_MEMBER#<person>` / `COMPANY`). Every check of a row (its money, its readable, its standing, its queue) asked it again: about 14 reads a row on beta.
  if (pk.startsWith("COMPANY_MEMBER#")) return sk === "COMPANY";
  // TODAY-SPEED 1214: a task's creator's own developer record (the sign-in table's `DEVELOPER#<id>` / `META`: every row of the same creator asked it again, for the People list's identity check) and a task's engine mark (`TASK_ENGINE#<id>` / `STAMP`: the list
  // asks it for each row, and a task route asks it again).
  if (pk.startsWith("DEVELOPER#")) return sk === "META";
  if (pk.startsWith("TASK_ENGINE#")) return sk === "STAMP";
  if (!pk.startsWith("ORG#")) return false;
  if (sk === "META") return /^ORG#[^#]+#WORKSPACE#[^#]+$/u.test(pk);
  return sk.startsWith("PROJECT#") && /^ORG#[^#]+#MEMBER#[^#]+$/u.test(pk);
}

/**
 * TODAY-SPEED 1214: the records of the registry's state table (a task's own record and People list, a workspace, a project grant) are read both through the document store (the core) and through the document client (the list's own checks): one
 * table, one row, the same document (the store's mapping is the one the client writes by default). Within one request the two doors share ONE read of such a row: the first to ask reads it, the other is answered from that read. A record of
 * another table (a person's membership, a developer's record: the sign-in table) is never shared with the store.
 */
export const isStateTableRecord = (key: DocumentKey): boolean => typeof key.pk === "string" && (key.pk.startsWith("DEVTASK#") || key.pk.startsWith("ORG#"));
/** The name under which the two doors keep the one read of a state-table record. */
export const sharedRecordName = (key: DocumentKey): string => `state\u0000${key.pk}\u0000${key.sk}`;

/** `load`'s answer for `name`, read once per request memo, each caller given its own copy. With no open memo (or a closed one) it is just `load()`. A failed load is not kept. */
export function memoizedRead<T>(name: string, load: () => Promise<T>): Promise<T> {
  const memo = scope.getStore();
  if (memo === undefined || memo.closed) return load();
  let kept = memo.reads.get(name) as Promise<T> | undefined;
  if (kept === undefined) {
    const loading = load();
    kept = loading;
    memo.reads.set(name, loading);
    loading.catch(() => { if (memo.reads.get(name) === loading) memo.reads.delete(name); });
  }
  return kept.then((value) => structuredClone(value));
}

/** A write goes through: the memo is emptied before it starts (a read that begins now must not be answered from the old record) and again when it is done. */
async function writing<T>(write: () => Promise<T>): Promise<T> {
  forgetRequestReads();
  try { return await write(); } finally { forgetRequestReads(); }
}

/**
 * The store with the request memo in front of `get` for the four records (`isMemoizedRecord`). Every write through it empties the memo. Every other read is the store's own. The store's index list, expiry attribute and change feed
 * are the store's own.
 */
export function memoizingStore(store: DocumentStore): DocumentStore {
  const memoizing: DocumentStore = {
    get indexes() { return store.indexes; },
    ...(store.ttlAttribute === undefined ? {} : { ttlAttribute: store.ttlAttribute }),
    ...(store.changes === undefined ? {} : { changes: store.changes }),
    get: (key) => !isMemoizedRecord(key) ? store.get(key)
      : isStateTableRecord(key) ? memoizedRead(sharedRecordName(key), async () => ({ item: await store.get(key) })).then((entry) => entry.item)
      : memoizedRead(`store\u0000${key.pk}\u0000${key.sk}`, () => store.get(key)),
    getMany: (keys) => store.getMany(keys),
    put: (request) => writing(() => store.put(request)),
    update: (request) => writing(() => store.update(request)),
    delete: (request) => writing(() => store.delete(request)),
    query: (request) => store.query(request),
    queryIndex: (request) => store.queryIndex(request),
    transact: (items) => writing(() => store.transact(items)),
  };
  // A store can carry a marker a later check asks for (Code's retention wrapper marks the table it wraps, `appliesCodeRetention`): the memo is a transparent layer, so the marks of the store it fronts stay on it.
  for (const mark of Object.getOwnPropertySymbols(store)) Object.defineProperty(memoizing, mark, Object.getOwnPropertyDescriptor(store, mark)!);
  return memoizing;
}

/** What a client command is, as far as the memo cares: a read of one record it may keep, a read of anything else, or (anything not known to be a read) a write. */
export type ClientCommandKind = { kind: "record"; name: string; /** Set for a record of the registry's state table, which the store's reads of the same row share (`sharedRecordName`). */ shared?: DocumentKey } | { kind: "read" } | { kind: "write" };

/** A client that only sends commands (the table's document client, or a fake of it). */
export interface CommandSender { send(command: never, options?: never): Promise<unknown> }

/**
 * A client in front of which the request memo answers the four records' strongly consistent single reads (`classify` says which command is one); every command that is not known to be a read empties the memo before it is sent and again
 * when it is done. Outside a request memo it sends straight through. A client is wrapped once (the same wrapper comes back), so a client handed through several layers is never memoized twice. The wrapper has `send` and nothing else.
 */
export function memoizingClient(client: CommandSender, classify: (command: unknown) => ClientCommandKind): { send(command: unknown, options?: unknown): Promise<unknown> } {
  const existing = wrappers.get(client);
  if (existing !== undefined) return existing;
  // The client's own `send` is looked up at each command, never kept from the moment of wrapping: whatever stands in for it later (a test's spy that makes one read fail, an instrumented client) is what the wrapper sends through.
  const send = (command: unknown, options?: unknown): Promise<unknown> => client.send(command as never, options as never);
  const wrapped = {
    send: (command: unknown, options?: unknown): Promise<unknown> => {
      if (scope.getStore() === undefined) return send(command, options);
      const kind = classify(command);
      if (kind.kind === "record") {
        if (kind.shared === undefined) return memoizedRead(kind.name, () => send(command, options));
        // The row's item is what is kept, so the store's read of the same row is answered from it (and the other way round).
        return memoizedRead(sharedRecordName(kind.shared), async () => ({ item: ((await send(command, options)) as { Item?: unknown } | undefined)?.Item })).then((entry) => (entry.item === undefined ? {} : { Item: entry.item }));
      }
      if (kind.kind === "read") return send(command, options);
      return writing(() => send(command, options));
    },
  };
  wrappers.set(client, wrapped);
  wrappers.set(wrapped, wrapped);
  return wrapped;
}

const wrappers = new WeakMap<object, { send(command: unknown, options?: unknown): Promise<unknown> }>();
