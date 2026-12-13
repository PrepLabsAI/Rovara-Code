// The dependency detectors (test services D1-D7) under the scan's thread guard, for the broker: a project's profile and a task that starts with no profile read the repository's own files through the bounded reader, and
// a crafted file cannot stall the broker (the thread has a clock and a heap limit). Fails closed: a thread that cannot start, or that runs out of time, gives `undefined`, never an unguarded run. The worker has its own
// guarded pass (worker `env-detect/guarded.ts`), which runs the same detectors on the checkout.
import { runInThread, type ThreadEntry } from "../guard.js";
import type { RepositoryReader } from "../reader.js";
import { SCAN_THREAD_TIMEOUT_MS, SCAN_WALL_MS, resolveScanThreadEntry } from "../scan/run.js";
import type { Detection } from "./types.js";

const DEPENDENCY_THREAD_HEAP_MB = 192;
const DEPENDENCY_THREAD_YOUNG_MB = 32;

/** The detection of the dependency detectors over a repository, or undefined when it could not be made safely (no thread entry, a stopped thread). Never throws. */
export async function detectDependenciesGuarded(reader: RepositoryReader, options: { entry?: ThreadEntry | undefined; environment?: NodeJS.ProcessEnv; timeoutMs?: number; wallMs?: number } = {}): Promise<Detection | undefined> {
  try {
    const entry = options.entry ?? resolveScanThreadEntry(options.environment);
    if (entry === undefined) return undefined;
    const outcome = await runInThread<Detection>({ entry, reader, data: { job: "dependencies" }, timeoutMs: options.timeoutMs ?? SCAN_THREAD_TIMEOUT_MS, wallMs: options.wallMs ?? SCAN_WALL_MS, heapMb: DEPENDENCY_THREAD_HEAP_MB, youngMb: DEPENDENCY_THREAD_YOUNG_MB });
    return outcome.kind === "done" ? outcome.value : undefined;
  } catch {
    return undefined;
  }
}
