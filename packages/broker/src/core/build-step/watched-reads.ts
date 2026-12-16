// Batch C C1: a read of several parts is all or nothing. The proof of a task is read from many places (the plan, the browser evidence, the kept test answers, the changed files, the stored baseline), and several of those
// readers keep their own `catch` so that a part that does not exist reads as "missing". The same `catch` also hid a part that could not be READ (a spent store allowance, a timeout): the summary then counted fewer proven
// rows and was stored as an answer (beta 2026-12-16, W8: "0 of 5", then "3 of 5").
//
// `watchedReads` hands the readers a view of the dependencies in which every call that fails (throws, or returns a promise that rejects) is reported before the reader's own `catch` sees it. The reader still behaves as it did;
// the caller learns that something it needed could not be read, and refuses the whole result. A part that is simply absent (the call answers `undefined`) is never a failure. It knows nothing about any one reader, so a
// reader added later is covered too.
const proxies = new WeakMap<object, WeakMap<(path: string, error: unknown) => void, object>>();
const DEPTH_MAX = 3;

const isThenable = (value: unknown): value is PromiseLike<unknown> => typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";

/** A plain object or a class instance whose members are worth watching (not a collection, a date, a promise, a typed array or a buffer). */
function watchable(value: unknown): value is object {
  if (typeof value !== "object" || value === null || Array.isArray(value) || isThenable(value)) return false;
  return !(value instanceof Date || value instanceof Map || value instanceof Set || value instanceof WeakMap || value instanceof WeakSet || ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof RegExp || value instanceof Error);
}

/**
 * The same object, in which every function reachable from it (to a small depth) reports its failure to `failed(path, error)` and still throws it. The functions run on the real object (`this` is never the proxy), so
 * private members and symbol marks keep working. The same proxy comes back for the same object and the same listener.
 */
export function watchedReads<T extends object>(root: T, failed: (path: string, error: unknown) => void): T {
  return watchObject(root, "", failed, 0);
}

function watchObject<T extends object>(target: T, path: string, failed: (path: string, error: unknown) => void, depth: number): T {
  const known = proxies.get(target)?.get(failed);
  if (known !== undefined) return known as T;
  const proxy = new Proxy(target, {
    get(real, key) {
      const value: unknown = Reflect.get(real, key, real);
      if (typeof key === "symbol") return value;
      // A property that is neither configurable nor writable (a frozen object's) must read as itself through a proxy, or the language throws a TypeError at the read, which a reader's own `catch` would take for
      // "missing". Such a member is handed back unwatched.
      const own = Object.getOwnPropertyDescriptor(real, key);
      if (own !== undefined && own.configurable === false && own.writable === false) return value;
      const here = path === "" ? key : `${path}.${key}`;
      if (typeof value === "function") return watchFunction(value as (...args: unknown[]) => unknown, real, here, failed);
      if (depth < DEPTH_MAX && watchable(value)) return watchObject(value, here, failed, depth + 1);
      return value;
    },
  });
  const byListener = proxies.get(target) ?? new WeakMap<(path: string, error: unknown) => void, object>();
  byListener.set(failed, proxy);
  proxies.set(target, byListener);
  return proxy;
}

function watchFunction(fn: (...args: unknown[]) => unknown, self: unknown, path: string, failed: (path: string, error: unknown) => void): (...args: unknown[]) => unknown {
  return (...args: unknown[]): unknown => {
    let result: unknown;
    try {
      result = fn.apply(self, args);
    } catch (error) {
      failed(path, error);
      throw error;
    }
    if (!isThenable(result)) return result;
    return Promise.resolve(result).then((value) => value, (error: unknown) => { failed(path, error); throw error; });
  };
}
