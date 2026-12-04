// Reads that rows of one request share (see `ordered-reads.ts`).

/**
 * One answer per key for one request: rows that ask the same question at the same time (a person's company role, their grant on a project) share one read. A read that failed is not kept, so the next row asks again.
 * The map is the request's own (build it per request, never keep it past one); the key must name everything the answer depends on, so an answer is never shared with another person or company.
 */
export function rememberUnlessFailed<T>(known: Map<string, Promise<T>>, key: string, read: () => Promise<T> | T): Promise<T> {
  const kept = known.get(key);
  if (kept !== undefined) return kept;
  const asking = (async () => read())();
  known.set(key, asking);
  asking.catch(() => { if (known.get(key) === asking) known.delete(key); });
  return asking;
}
