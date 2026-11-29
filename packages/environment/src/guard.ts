// The thread guard: a repository's files are untrusted text, and a pattern that backtracks on a crafted file can run for minutes in one synchronous call, which no timer in the same thread can interrupt. So
// detection runs in a worker thread and the starting thread keeps the clock. Moved from the worker's env-detect/guarded.ts so the broker's scan and the worker's test-service detectors share ONE guard.
//   - the thread has no file access and no environment: it asks this thread for each file's text, and this thread answers through the bounded reader, so it only ever sees text the reader already allows;
//   - the thread has its own memory limit, and `terminate()` frees its heap with it;
//   - on the time limit the thread is ended and the call answers `stopped`;
//   - when the thread cannot be started because its entry file is missing (`ERR_MODULE_NOT_FOUND`, `ERR_WORKER_PATH`) the call answers `unavailable`. What to do then is the CALLER's choice: the worker runs its
//     detectors unguarded as before and logs once; the broker never does (it fails closed).
import { Worker, parentPort, workerData } from "node:worker_threads";
import type { RepositoryReader } from "./reader.js";

export interface ThreadEntry { url: URL; execArgv: string[] }
export type ThreadOutcome<T> = { kind: "done"; value: T } | { kind: "stopped" } | { kind: "unavailable"; code: string };

/** The only errors that mean "no thread can be started here". */
const UNAVAILABLE_CODES: ReadonlySet<string> = new Set(["ERR_MODULE_NOT_FOUND", "ERR_WORKER_PATH", "MODULE_NOT_FOUND"]);
const codeOf = (error: unknown): string | undefined => (typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined);

export interface RunInThreadOptions {
  entry: ThreadEntry;
  /** Handed to the thread as `workerData` (the reader's path list is added). */
  data: Record<string, unknown>;
  reader: RepositoryReader;
  /** The thread's own working time. When `wallMs` is given the clock stops while a file read is outstanding (the starting thread's host I/O is not the thread's work). */
  timeoutMs: number;
  /** An overall cap on the whole call, host reads included. Absent: `timeoutMs` counts everything, as it always did for the worker. */
  wallMs?: number;
  /** The thread's old-generation heap, in MB. */
  heapMb: number;
  /** The thread's young-generation heap, in MB (default 64). */
  youngMb?: number;
}

export function runInThread<T>(options: RunInThreadOptions): Promise<ThreadOutcome<T>> {
  const { entry, reader, timeoutMs } = options;
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(entry.url, {
        workerData: { ...options.data, paths: [...reader.paths], truncated: reader.truncated === true },
        execArgv: entry.execArgv,
        env: {},
        resourceLimits: { maxOldGenerationSizeMb: options.heapMb, maxYoungGenerationSizeMb: options.youngMb ?? 64 },
      });
    } catch (error) {
      const code = codeOf(error);
      resolve(code !== undefined && UNAVAILABLE_CODES.has(code) ? { kind: "unavailable", code } : { kind: "stopped" });
      return;
    }
    let settled = false;
    let started = false;
    // The thread's clock: stopped while a read of the starting thread is outstanding when an overall cap is given, so slow code-host reads never count as the thread's time.
    const pausing = options.wallMs !== undefined;
    let left = timeoutMs;
    let armedAt = Date.now();
    let outstanding = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (): void => { armedAt = Date.now(); timer = setTimeout(() => finish({ kind: "stopped" }), Math.max(left, 1)); };
    const pause = (): void => { if (pausing && outstanding++ === 0) { clearTimeout(timer); left -= Date.now() - armedAt; } };
    const resume = (): void => { if (pausing && --outstanding === 0 && !settled) arm(); };
    const wall = options.wallMs === undefined ? undefined : setTimeout(() => finish({ kind: "stopped" }), options.wallMs);
    const finish = (value: ThreadOutcome<T>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(wall);
      void worker.terminate().then(() => resolve(value), () => resolve(value));
    };
    arm();
    worker.on("message", (message: { type: string; id?: number; path?: string; value?: T }) => {
      started = true;
      if (message.type === "read" && typeof message.path === "string") {
        const { id, path } = message;
        pause();
        reader.read(path).then(
          (text) => { resume(); if (!settled) worker.postMessage({ type: "text", id, text, exhausted: reader.budgetExhausted?.() === true }); },
          () => { resume(); if (!settled) worker.postMessage({ type: "text", id, text: undefined, exhausted: false }); },
        );
      } else if (message.type === "done" && message.value !== undefined) finish({ kind: "done", value: message.value });
      else if (message.type === "failed") finish({ kind: "stopped" });
    });
    // Only a missing entry file means "unavailable". A crash or running out of memory, before or after the first message, is "stopped".
    worker.on("error", (error: unknown) => {
      const code = codeOf(error);
      finish(!started && code !== undefined && UNAVAILABLE_CODES.has(code) ? { kind: "unavailable", code } : { kind: "stopped" });
    });
    worker.on("exit", () => finish({ kind: "stopped" }));
  });
}

type Reply = { type: "text"; id: number; text: string | undefined; exhausted: boolean };

/** What a thread entry starts from: the reader that asks the starting thread for every file, and the data it was given. Call only inside a worker thread. */
export function threadStart<D extends object>(): { reader: RepositoryReader; data: D; done: (value: unknown) => void; failed: () => void } {
  const port = parentPort;
  if (port === null) throw new Error("a detection thread entry must run as a worker thread");
  const start = workerData as { paths: string[]; truncated: boolean } & D;
  const allowed = new Set(start.paths);
  const waiting = new Map<number, (reply: Reply) => void>();
  let exhausted = false;
  let next = 0;
  port.on("message", (message: Reply) => {
    const resolve = waiting.get(message.id);
    if (resolve !== undefined) { waiting.delete(message.id); resolve(message); }
  });
  const reader: RepositoryReader = {
    paths: start.paths,
    truncated: start.truncated,
    budgetExhausted: () => exhausted,
    read(path) {
      if (!allowed.has(path)) return Promise.resolve(undefined);
      return new Promise((resolve) => {
        next += 1;
        const id = next;
        waiting.set(id, (reply) => { exhausted = reply.exhausted; resolve(reply.text); });
        port.postMessage({ type: "read", id, path });
      });
    },
  };
  return { reader, data: start, done: (value) => port.postMessage({ type: "done", value }), failed: () => port.postMessage({ type: "failed" }) };
}
