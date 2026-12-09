// One request's reads of records it knows it will need, asked together (`prime`) instead of one call per row. A listing that proves many rows (the inbox) reads the same few kinds of record for each (the session, its task, the
// task's People list): primed, they are one `getMany` per hundred keys, and the per-row checks then find them in the request's own map. Nothing is decided here: a primed key answers exactly what a read of it answers
// (a document, or none), every check still runs on every row, and a key that was not primed (or whose prime failed) is read as before. The map is the request's own: build one per request and drop it with the request, so
// nothing is answered from an earlier request, another person or another company (the keys are the caller's own, built by the caller).
import { DOCUMENT_STORE_LIMITS, type DocumentKey, type DocumentStore, type StoredDocument } from "@agentx/contracts";

type ReadStore = Pick<DocumentStore, "get" | "getMany" | "query" | "put" | "update">;

export interface RequestReads {
  /** The store the request's checks read through: a primed key is answered from the map, anything else (and every write) goes to the real store. */
  store: Pick<DocumentStore, "get" | "query" | "put" | "update">;
  /** Reads these keys (the ones not read yet) a hundred at a time, together. Best effort: a failed read is left unprimed, so the row's own read asks again and fails or answers as it always did. */
  prime(keys: readonly DocumentKey[]): Promise<void>;
  /** The calls made to the real store so far (a `getMany` of a hundred keys is one call). */
  calls(): number;
}

const idOf = (key: DocumentKey): string => `${key.pk}\u0000${key.sk}`;

export function requestReads(real: ReadStore): RequestReads {
  const known = new Map<string, StoredDocument | undefined>();
  let calls = 0;
  const store: RequestReads["store"] = {
    get: async (key) => {
      const id = idOf(key);
      if (known.has(id)) return known.get(id);
      calls += 1;
      return real.get(key);
    },
    query: (request) => { calls += 1; return real.query(request); },
    // A write through the request's store drops everything primed (a listing writes nothing; this only keeps the map from ever answering with a record the request itself changed).
    put: async (request) => { calls += 1; known.clear(); return real.put(request); },
    update: async (request) => { calls += 1; known.clear(); return real.update(request); },
  };
  return {
    store,
    async prime(keys) {
      const wanted = new Map<string, DocumentKey>();
      for (const key of keys) if (!known.has(idOf(key))) wanted.set(idOf(key), key);
      const list = [...wanted.values()];
      const chunks: DocumentKey[][] = [];
      for (let from = 0; from < list.length; from += DOCUMENT_STORE_LIMITS.maxGetMany) chunks.push(list.slice(from, from + DOCUMENT_STORE_LIMITS.maxGetMany));
      await Promise.all(chunks.map(async (chunk) => {
        calls += 1;
        let found: (StoredDocument | undefined)[];
        try { found = await real.getMany(chunk); } catch { return; }
        if (found.length !== chunk.length) return;
        // A batch read LEAVES OUT a record the store cannot represent (it comes back as absent), where a single read of it throws. An absent answer of the batch is therefore never kept: each such key is asked
        // again alone, and kept only when that single read also says absent. A single read that fails leaves the key unprimed, so the check's own read asks again and fails as it always did. An unreadable
        // People list, task or session is never read as absent (an absent People list denies nobody: reading one that way would widen access).
        const absent: DocumentKey[] = [];
        chunk.forEach((key, index) => { const document = found[index]; if (document === undefined) absent.push(key); else known.set(idOf(key), document); });
        await Promise.all(absent.map(async (key) => {
          calls += 1;
          try { known.set(idOf(key), await real.get(key)); } catch { /* left unprimed: the check's own read fails closed */ }
        }));
      }));
    },
    calls: () => calls,
  };
}
