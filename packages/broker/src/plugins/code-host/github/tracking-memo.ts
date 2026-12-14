// What a merge-tracking sweep keeps between its reads so that a row does not ask GitHub again for what it already knows (beta 2026-12-14: a row cost about 30 sequential requests, 8.4 s, so a pass read two rows a minute).
//
// Four things live here, all in memory, none of them a fact Rovara decides on without GitHub's say-so:
//  - `ConditionalReads`: the last 200 answer of a GET and its ETag. The next read of the same address sends `If-None-Match`; GitHub's 304 means "unchanged" (and does not count against the rate limit), and the kept answer is
//    used. The answer is therefore always what a fresh read would give: nothing here can be stale.
//  - `BoundedMemo`: facts that cannot change for a key (a commit's tree, the workflow files at a commit) and, with a time, facts that change rarely and are shared by every row of a repository (the base branch's required checks).
//  - `inParallel`: a small concurrency for the independent reads of one row.
//  - the row's own read memo is in `request-context.ts` (it lives and dies with one row).

/** How many independent reads of one row run at once. GitHub's secondary limits ask for a handful, not dozens; the row's phase budget still counts every one. */
export const TRACKING_READ_PARALLEL = 4;
/** The most bytes of answers `ConditionalReads` keeps (UTF-16 counted as 2 each). Old rows come back an hour later, so entries have no time limit, only this bound. */
export const CONDITIONAL_READS_MAX_BYTES = 8 * 1024 * 1024;
/** An answer larger than this is not kept (a long file listing): the read is made in full each time. */
export const CONDITIONAL_READ_MAX_BYTES = 256 * 1024;

/** One kept answer. */
export interface KeptAnswer { etag: string; body: string; link: string | null; contentType: string | null }

/** Kept answers by address, least recently used out first. */
export class ConditionalReads {
  private readonly entries = new Map<string, { answer: KeptAnswer; bytes: number }>();
  private bytes = 0;

  get(key: string): KeptAnswer | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    // Used now: it goes to the end of the order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.answer;
  }

  set(key: string, answer: KeptAnswer): void {
    const bytes = 256 + 2 * (key.length + answer.etag.length + answer.body.length + (answer.link?.length ?? 0));
    this.forget(key);
    if (bytes > CONDITIONAL_READ_MAX_BYTES) return;
    this.entries.set(key, { answer, bytes });
    this.bytes += bytes;
    while (this.bytes > CONDITIONAL_READS_MAX_BYTES) {
      const oldest = this.entries.keys().next().value as string;
      this.forget(oldest);
    }
  }

  forget(key: string): void {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    this.bytes -= entry.bytes;
    this.entries.delete(key);
  }

  get size(): number { return this.entries.size; }
}

/** A bounded map of kept values; with `ttlMs` a value older than that is not served. Oldest out first. */
export class BoundedMemo<T> {
  private readonly entries = new Map<string, { value: T; at: number }>();
  constructor(private readonly max: number, private readonly ttlMs?: number) {}

  get(key: string, now: number): T | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    // A clock that went back never makes a value look younger than it is.
    if (this.ttlMs !== undefined && (now < entry.at || now - entry.at >= this.ttlMs)) { this.entries.delete(key); return undefined; }
    return entry.value;
  }

  set(key: string, value: T, now: number): void {
    this.entries.delete(key);
    this.entries.set(key, { value, at: now });
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value as string);
  }

  delete(key: string): void { this.entries.delete(key); }
  clear(): void { this.entries.clear(); }
  get size(): number { return this.entries.size; }
}

export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Runs the reads with at most `limit` at once and answers each one's outcome in the order given (a read that throws is an outcome, never a rejection), so the caller handles them in the order the sequential code did.
 * The reads start in order, so the first of them is always the first asked of GitHub.
 */
export async function inParallel<T>(limit: number, reads: ReadonlyArray<() => Promise<T>>): Promise<Array<Settled<T>>> {
  const outcomes: Array<Settled<T>> = new Array<Settled<T>>(reads.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= reads.length) return;
      try { outcomes[index] = { ok: true, value: await reads[index]!() }; } catch (error) { outcomes[index] = { ok: false, error }; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, reads.length)) }, worker));
  return outcomes;
}

/** The value of an outcome, or its error thrown. */
export function valueOf<T>(outcome: Settled<T>): T {
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
