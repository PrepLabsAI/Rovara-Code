// LIST-SPEED 1211: a read memo for ONE request. While the task list (or one task's read) runs, the same few records are asked for again and again by the checks that judge each row (the money, the readable, the standing, the queue): the task
// record, its People list, the person's project grant and the workspace record. Within one request those records are one moment's facts, so each is read from the table once and the rest of the request is answered from that read.
//
// The rules held here:
//  - Scoped to ONE request: `withRequestReadMemo` opens it (an AsyncLocalStorage, the way `withSharedDocumentLoads` scopes a press), and it ends with the request. Nothing is kept after it, never across requests, never between readers' requests;
//    a read that is still running after the request has answered goes to the table, not to the memo. Outside a scope every read goes straight to the table, exactly as before.
//  - Only the records above and those `isMemoizedRecord` lists: the records a row's checks ask for over and over. Every other read goes to the table.
//  - ONE-PLAN 1225: the same holds for the few LISTS of records a row's checks ask for again (`isMemoizedQuery`: a task's merge tracking, a workspace's operations, artifact rows and pull request rows, the merge standing's head records, a person's
//    queue) and for the objects a row's proof reads (`memoizingObjects`: an evidence pack, a plan document). A read is kept under everything that decides its answer (the store or bucket it asks, the whole request or the key and the byte limit),
//    so another company's, another table's or another limit's read is never answered from it. What is kept is DATA: every check that decides access still runs for every row, on the data it is given.
//  - ONE-PLAN 1225 (A): the task LIST alone (`{ listing: true }`) also keeps the stored rows the PEOPLE CHECK reads (a task's registered people, a project's record and revisions, the company's Slack workspaces and bindings, a person's project grants:
//    aws/request-read-memo-client.ts), each under its whole command. The check itself is never kept: it runs for every row and every call, and no allow or deny answer is stored here. A task's page, an action and a sign-in check never open a listing memo.
//  - A write ends the memo's trust at once: any write the store or the client sees (a put, update, delete or transaction, or a command this file does not know) empties the memo before it starts and again when it is done, so a record is
//    never read from the memo after the request has changed it.
//  - A read that failed is not kept. Every reader gets its own copy of a kept record, so no caller can change what another reader is given.
//  - It decides nothing: the checks that decide access still run for every row. What they read comes from the request's one read of the record instead of from a new one each time.
import { AsyncLocalStorage } from "node:async_hooks";
import type { DocumentKey, DocumentStore, ObjectStorage, QueryRequest } from "@agentx/contracts";

interface RequestMemo {
  readonly reads: Map<string, Promise<unknown>>;
  /** Set only by the task LIST (`withRequestReadMemo(run, { listing: true })`): the people check's own stored rows are kept for this request alone (`request-read-memo-client.ts`). Never set by a task's own page, an action or a sign-in check. */
  readonly listing: boolean;
  /** Set when the request has answered: a read still running after that is never memoized. */
  closed: boolean;
  /** The bytes of the objects kept now (`memoizingObjects`): a request keeps few and small ones, so a page of pictures is never held in memory for the sake of a repeat. */
  objectBytes: number;
}

const scope = new AsyncLocalStorage<RequestMemo>();

/**
 * Runs `run` with its repeated reads of the task record, People list, project grant and workspace record shared: inside it each of these records is read from the table once. Scoped to the call and gone when it ends. Already inside
 * one, `run` shares that request's memo (one request, one memo).
 */
export function withRequestReadMemo<T>(run: () => Promise<T>, options: { /** The task list only: the people check's stored rows are kept for this one request too. Asked inside a memo that is already open, it changes nothing (the open memo's own setting stands). */ listing?: boolean } = {}): Promise<T> {
  if (scope.getStore() !== undefined) return run();
  const memo: RequestMemo = { reads: new Map(), closed: false, objectBytes: 0, listing: options.listing === true };
  return scope.run(memo, async () => {
    try { return await run(); } finally { memo.closed = true; memo.reads.clear(); }
  });
}

/** Whether the request now running is a task LIST's (and so may keep the people check's stored rows). False outside a request memo, and in every request memo a list did not open. */
export function isListingRequest(): boolean {
  const memo = scope.getStore();
  return memo !== undefined && !memo.closed && memo.listing;
}

/** Empties the request's memo (a write has been, or is being, made). Nothing outside a request memo. */
export function forgetRequestReads(): void {
  const memo = scope.getStore();
  if (memo === undefined) return;
  memo.reads.clear();
  memo.objectBytes = 0;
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

/**
 * ONE-PLAN 1225: the lists a row's checks ask for again, each by the partition and sort-key prefix a row's checks read them with. A list that is read to see a change is not here (the money ledger's total is read, its entries read, and the total read
 * again to see whether it moved: `COST#` is not listed, and a get of it is never kept). Every other query goes to the table.
 */
export function isMemoizedQuery(request: Pick<QueryRequest, "pk" | "sk">): boolean {
  const { pk, sk } = request;
  if (typeof pk !== "string" || sk === undefined || sk.op !== "beginsWith") return false;
  const { prefix } = sk;
  // A task's own partition: what merge tracking says of its pull requests, and the page's "Approved anyway by ..." override rows.
  if (pk.startsWith("DEVTASK#")) return prefix === "MERGE_TRACKING#" || prefix === "OVERRIDE#";
  if (!pk.startsWith("ORG#")) return false;
  // A workspace's operations, artifact rows and pull request rows.
  if (/^ORG#[^#]+#WORKSPACE#[^#]+$/u.test(pk)) return prefix === "OPERATION#" || prefix === "PULL_REQUEST#" || prefix.startsWith("ARTIFACT#");
  // The merge standing's head records of a company (the Check's own partition): read by task.
  if (/^ORG#[^#]+#ROVARA_CHECK$/u.test(pk)) return true;
  // A person's queue of starts that wait for a place.
  return /^ORG#[^#]+#TASK_QUEUE#[^#]+$/u.test(pk) && prefix === "QUEUED#";
}

/** The ids of the stores and buckets a memo has seen, so a read is never answered from another store's or bucket's. */
const instances = new WeakMap<object, number>();
let instanceCount = 0;
const instanceOf = (target: object): number => {
  let id = instances.get(target);
  if (id === undefined) { instanceCount += 1; id = instanceCount; instances.set(target, id); }
  return id;
};

/** The name a list is kept under: the store it asks and the WHOLE request (partition, sort-key range, filter, order, page size and cursor). */
const queryMemoName = (store: object, request: QueryRequest): string =>
  `query\u0000${String(instanceOf(store))}\u0000${JSON.stringify([request.pk, request.sk ?? null, request.filter ?? null, request.descending ?? null, request.limit ?? null, request.cursor ?? null])}`;

/** `load`'s answer for `name`, read once per request memo, each caller given its own copy. With no open memo (or a closed one) it is just `load()`. A failed load is not kept. */
export function memoizedRead<T>(name: string, load: () => Promise<T>, /** For a read of bytes: how many it holds. Past `OBJECT_MEMO_ONE_MAX` for one, or `OBJECT_MEMO_TOTAL_MAX` for the request's objects together, the read is answered to those already waiting for it and is not kept. */ bytesOf?: (value: T) => number): Promise<T> {
  const memo = scope.getStore();
  if (memo === undefined || memo.closed) return load();
  let kept = memo.reads.get(name) as Promise<T> | undefined;
  if (kept === undefined) {
    const loading = load();
    kept = loading;
    memo.reads.set(name, loading);
    loading.then((value) => {
      if (bytesOf === undefined || memo.reads.get(name) !== loading) return;
      const bytes = bytesOf(value);
      if (bytes > OBJECT_MEMO_ONE_MAX || memo.objectBytes + bytes > OBJECT_MEMO_TOTAL_MAX) memo.reads.delete(name); else memo.objectBytes += bytes;
    }, () => { if (memo.reads.get(name) === loading) memo.reads.delete(name); });
  }
  return kept.then((value) => structuredClone(value));
}

/** The most one object may weigh to be kept for a request, and the most the objects kept for one request may weigh together. */
export const OBJECT_MEMO_ONE_MAX = 1_048_576;
export const OBJECT_MEMO_TOTAL_MAX = 8_388_608;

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
    query: (request) => isMemoizedQuery(request) ? memoizedRead(queryMemoName(store, request), () => store.query(request)) : store.query(request),
    queryIndex: (request) => store.queryIndex(request),
    transact: (items) => writing(() => store.transact(items)),
  };
  // A store can carry a marker a later check asks for (Code's retention wrapper marks the table it wraps, `appliesCodeRetention`): the memo is a transparent layer, so the marks of the store it fronts stay on it.
  for (const mark of Object.getOwnPropertySymbols(store)) Object.defineProperty(memoizing, mark, Object.getOwnPropertyDescriptor(store, mark)!);
  return memoizing;
}

/**
 * ONE-PLAN 1225: the object store with the request memo in front of `get`. An object is read from the bucket once for a request under its key and the byte limit it was asked with (a limit decides whether an object "fits", so the answer depends on it);
 * the next ask of the same key and limit is answered from that read, each caller given its own copy. Objects are immutable unless a put says otherwise, and every write through it (put, delete, delete by prefix) empties the memo before and after,
 * so an object is never read from the memo after the request has changed it. Outside a request memo every read goes to the bucket. `stat` is the bucket's own. The marks of the store it fronts stay on it.
 */
export function memoizingObjects(objects: ObjectStorage): ObjectStorage {
  const own: ObjectStorage = {
    put: (key, bytes, meta, options) => writing(() => objects.put(key, bytes, meta, options)),
    // Each caller is given its own copy, of the kind the bucket gave (a Buffer stays one).
    get: (key, maxBytes) => memoizedRead(`object\u0000${String(instanceOf(objects))}\u0000${String(maxBytes)}\u0000${key}`, async () => { const bytes = await objects.get(key, maxBytes); return { bytes, buffer: Buffer.isBuffer(bytes) }; }, (entry) => entry.bytes?.byteLength ?? 0)
      .then((entry) => entry.bytes !== undefined && entry.buffer ? Buffer.from(entry.bytes.buffer, entry.bytes.byteOffset, entry.bytes.byteLength) : entry.bytes),
    stat: (key) => objects.stat(key),
    delete: (key) => writing(() => objects.delete(key)),
    deletePrefix: (prefix) => writing(() => objects.deletePrefix(prefix)),
  };
  // A bucket can carry more than the port (the erase's own calls, a fixture port's): they are the bucket's own, and since none is known to be a read each one empties the memo before and after, as a write does.
  // A test (or a caller) that replaces a port method on the returned object replaces the memoizing one, never the bucket's own (which the memoizing one calls): a replaced method wrapping the original is then not a loop.
  return new Proxy(objects, {
    defineProperty(target, property, descriptor) {
      if (property in own) { Object.defineProperty(own, property, descriptor); return true; }
      return Reflect.defineProperty(target, property, descriptor);
    },
    getOwnPropertyDescriptor(target, property) {
      return property in own ? Object.getOwnPropertyDescriptor(own, property) : Reflect.getOwnPropertyDescriptor(target, property);
    },
    set(target, property, value: unknown) {
      if (property in own) { (own as unknown as Record<string | symbol, unknown>)[property] = value; return true; }
      return Reflect.set(target, property, value, target);
    },
    get(target, property) {
      if (property in own) return (own as unknown as Record<string | symbol, unknown>)[property];
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (...args: unknown[]) => writing(async () => await (value as (...rest: unknown[]) => unknown).apply(target, args)) : value;
    },
  });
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
