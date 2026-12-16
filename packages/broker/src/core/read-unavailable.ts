// Batch C C1 review: a reader that keeps its own `catch` so a part that does not exist reads as "missing" must still say when the part could not be READ (a store that cannot answer, a storage error). It calls
// `readUnavailable(source)` there; the answer it gives its own caller does not change. Outside a watched read the call does nothing. A read that needs all of its parts (`readProofOfTask`) runs under
// `watchUnavailable`, and any such call during it makes the whole read unread. The scope follows the awaits of the read, so a reader needs no extra argument and no reader in between has to know.
import { AsyncLocalStorage } from "node:async_hooks";

const scope = new AsyncLocalStorage<(source: string) => void>();

/** Says that a read in progress could not be made (not that it found nothing). Never throws; does nothing outside `watchUnavailable`. */
export function readUnavailable(source: string): void {
  try { scope.getStore()?.(source); } catch { /* a listener never changes a reader's answer */ }
}

/** Runs `read` so that every `readUnavailable` call made during it (however deep, across awaits) is reported to `listener`. */
export function watchUnavailable<T>(listener: (source: string) => void, read: () => Promise<T>): Promise<T> {
  return scope.run(listener, read);
}
