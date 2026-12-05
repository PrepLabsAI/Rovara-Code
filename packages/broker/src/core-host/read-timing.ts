// Where a task or session read spends its time: one structured log line per read (`core_host.read_timing`) with the milliseconds of each named step and the whole. Fixed words and numbers only: never a task title,
// a person, a token or a body. A read passes the timer to the steps it wants named; a step that runs beside others is timed as its own (the steps then add up to more than `totalMs`, which is the point).
// A host with no log leaves the reads untimed (`undefined`), and a fault of the log never reaches the read.

export type ReadLog = (entry: Record<string, unknown>) => void;

export interface ReadTimer {
  /** Runs `step` and records how long it took, whether it resolved or threw (the throw is the caller's). */
  step<T>(name: string, run: () => Promise<T>): Promise<T>;
  /** Writes the line, once; later calls do nothing. */
  done(outcome: "ok" | "error"): void;
}

/** The label of a read in the log: a fixed word per route, never the path (a path carries an id). */
export type ReadRoute = "task" | "session" | "session_log" | "session_activity" | "session_list";

const STEP_NAME = /^[a-z][a-z0-9_]{0,40}$/u;
const clockMs = (): number => performance.now();

/** A timer for one read, or `undefined` when there is no log to write to. `now` is the clock (milliseconds); tests pass their own. */
export function readTimer(log: ReadLog | undefined, route: ReadRoute, now: () => number = clockMs): ReadTimer | undefined {
  if (log === undefined) return undefined;
  const started = now();
  const steps: Record<string, number> = {};
  let written = false;
  return {
    async step(name, run) {
      const begun = now();
      try {
        return await run();
      } finally {
        // A name that is not a plain word is dropped, so the line never carries free text; a repeated name adds up.
        if (STEP_NAME.test(name)) steps[name] = Math.round(((steps[name] ?? 0) + (now() - begun)) * 10) / 10;
      }
    },
    done(outcome) {
      if (written) return;
      written = true;
      try { log({ component: "core-host", event: "core_host.read_timing", route, outcome, totalMs: Math.round((now() - started) * 10) / 10, steps }); } catch { /* the log never fails a read */ }
    },
  };
}

/**
 * The independent reads of one answer, run together, settled together. Every read finishes before the answer (no read keeps running, or writing, after the request has answered), and when more than one fails the
 * error is the FIRST read's in the order given: the order the reads ran in one after another before, so a failure answers exactly as it did then, whichever read happened to fail sooner.
 */
export async function allInOrder<T extends readonly unknown[]>(reads: { readonly [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const settled = await Promise.allSettled(reads);
  const failed = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
  if (failed !== undefined) throw failed.reason;
  return settled.map((outcome) => (outcome as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/** Runs `run` as a named step of `timer`, or plainly when there is no timer. */
export function timed<T>(timer: ReadTimer | undefined, name: string, run: () => Promise<T>): Promise<T> {
  return timer === undefined ? run() : timer.step(name, run);
}
