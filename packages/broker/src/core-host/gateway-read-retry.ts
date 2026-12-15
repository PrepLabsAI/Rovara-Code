// A read of the model gateway that FAILED (it did not answer in time, the connection dropped, the gateway answered 5xx or "slow down") is told apart here from a read that ANSWERED with a figure that is not usable (a 4xx, a
// body that is not the expected shape, a figure out of range). The first is worth asking once more, quickly, and (at the run-start gate) worth asking again when the run is redelivered; the second is not: it stops at once.
// Money stays fail closed throughout: a read that never succeeds never becomes a figure, and no run starts without a real reading (owner rule). Nothing here invents or defaults a figure.

/** The gateway (or the path to it) could not give an answer: a timeout, a network error, a 5xx or a 429. Never an answer that was received and was wrong. Fixed words only. */
export class GatewayReadFailedError extends Error {
  readonly readFailed = true as const;
  constructor(message: string) { super(message); this.name = "GatewayReadFailedError"; }
}

/** The gateway ANSWERED and the answer cannot be used (a 4xx, a body that is not the expected shape, a figure out of range). Never asked again. Fixed words only. */
export class GatewayAnswerUnusableError extends Error {
  readonly unusable = true as const;
  constructor(message: string) { super(message); this.name = "GatewayAnswerUnusableError"; }
}

/** Whether `error` says the gateway answered with something unusable. */
export const isUnusableAnswer = (error: unknown): boolean => error instanceof Error && (error as { unusable?: unknown }).unusable === true;

/** Whether `error` says a read failed (as opposed to a figure that was read and cannot be used). Tolerant of a copy of the class from another bundle. */
export const isReadFailure = (error: unknown): boolean => error instanceof Error && (error as { readFailed?: unknown }).readFailed === true;

/** Whether an HTTP status says the gateway could not answer now (retry-worthy), rather than answering "no": request timeout, too many requests, any 5xx. */
export const isTransientStatus = (status: number): boolean => status === 408 || status === 429 || (status >= 500 && status <= 599);

const DEFAULT_PAUSE_MS = 250;
/** A second try is made only when at least this much of the budget is left for it. */
const MIN_RETRY_MS = 500;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs one gateway read, and once more when the first failed in a transient way (`GatewayReadFailedError`). Bounded: the two tries and the pause between them take at most twice one try's time (`timeoutMs`), and the
 * second try gets only what is left of that, so a slow gateway costs at most that and a fast failure (a 503, a reset) is retried with a full try. Any other error (an unusable answer) is thrown at once, untried again.
 * `run` is given the time its try may take.
 */
export async function withOneQuickRetry<T>(input: { timeoutMs: number; pauseMs?: number | undefined }, run: (timeoutMs: number) => Promise<T>): Promise<T> {
  const started = Date.now();
  const pause = input.pauseMs ?? DEFAULT_PAUSE_MS;
  try {
    return await run(input.timeoutMs);
  } catch (error) {
    if (!isReadFailure(error)) throw error;
    const left = input.timeoutMs * 2 - (Date.now() - started) - pause;
    if (left < Math.min(MIN_RETRY_MS, input.timeoutMs / 2)) throw error;
    await sleep(pause);
    return run(Math.min(input.timeoutMs, left));
  }
}

/**
 * The last answer that was really read, per key, kept for `forMs`: the stand-in used only when a refresh FAILS to get an answer (never over an answer that says the figure changed). Bounded: expired entries are dropped when the
 * memo grows past `MAX_KEPT`.
 */
export function lastGoodMemo<T>(now: () => number, forMs: number): { keep(key: string, value: T): void; get(key: string): T | undefined } {
  const MAX_KEPT = 500;
  const kept = new Map<string, { value: T; until: number }>();
  return {
    keep(key, value) {
      kept.set(key, { value, until: now() + forMs });
      if (kept.size > MAX_KEPT) for (const [old, entry] of kept) if (entry.until <= now()) kept.delete(old);
    },
    get(key) {
      const held = kept.get(key);
      return held !== undefined && held.until > now() ? held.value : undefined;
    },
  };
}
