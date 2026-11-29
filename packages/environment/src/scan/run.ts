// The scan under the guard: ONE worker thread per call (one repository), a clock and a heap limit. Fails closed: a thread that cannot be started answers `unavailable`, never an unguarded run, and a thread
// that runs out of time answers `partial` with no lines at all. The entry file is found WITHOUT `import.meta` (the broker is a CJS bundle where it is empty): in a Lambda it is `scan-thread.js` beside the handler;
// anywhere else it is the package's own `thread` export, resolved from the working directory. A caller (a test, a laptop) may pass its own.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SCAN_WORDS, ScanRepoSchema, type ScanRepo } from "@preplabsai/rovara-code-api";
import { runInThread, type ThreadEntry } from "../guard.js";
import type { RepositoryReader } from "../reader.js";
import { SCANNER_VERSION, type ScanInput } from "./index.js";

/**
 * The thread's heap, old plus young generation (the broker Lambda has 512 MB beside the broker's own heap; a Lambda-level out of memory kills the whole invocation, so the thread stays small: its input is capped at 4 MiB of
 * text and 20k YAML nodes). The thread's own working time is 10 s; the whole call, host reads included, is capped at 20 s, under the HTTP API's 30 s.
 */
export const SCAN_THREAD_HEAP_MB = 128;
export const SCAN_THREAD_YOUNG_MB = 32;
export const SCAN_THREAD_TIMEOUT_MS = 10_000;
export const SCAN_WALL_MS = 20_000;

export function resolveScanThreadEntry(environment: NodeJS.ProcessEnv = process.env): ThreadEntry | undefined {
  const root = environment["LAMBDA_TASK_ROOT"];
  if (root !== undefined && root !== "") {
    const file = join(root, "scan-thread.js");
    return existsSync(file) ? { url: pathToFileURL(file), execArgv: [] } : undefined;
  }
  try {
    return { url: pathToFileURL(createRequire(join(process.cwd(), "noop.js")).resolve("@agentx/environment/thread")), execArgv: [] };
  } catch {
    return undefined;
  }
}

/** A scan that read nothing, for a repository the guard could not read (the state and the fixed words say why). */
export function emptyScan(input: ScanInput, state: "partial" | "unavailable", words: string): ScanRepo {
  return { repo: input.repo, commit: input.commit, state, words, scannerVersion: SCANNER_VERSION, digest: "", ecosystems: [], install: [], checks: [], versions: [], browserDownloads: [], registries: [], notes: [] };
}

export async function scanGuarded(reader: RepositoryReader, input: ScanInput, options: { entry?: ThreadEntry | undefined; environment?: NodeJS.ProcessEnv; timeoutMs?: number; wallMs?: number; heapMb?: number } = {}): Promise<ScanRepo> {
  const entry = options.entry ?? resolveScanThreadEntry(options.environment);
  if (entry === undefined) return emptyScan(input, "unavailable", SCAN_WORDS.noGuard);
  const outcome = await runInThread<ScanRepo>({ entry, reader, data: { repo: input.repo, commit: input.commit }, timeoutMs: options.timeoutMs ?? SCAN_THREAD_TIMEOUT_MS, wallMs: options.wallMs ?? SCAN_WALL_MS, heapMb: options.heapMb ?? SCAN_THREAD_HEAP_MB, youngMb: SCAN_THREAD_YOUNG_MB });
  if (outcome.kind === "done") {
    // Defence in depth: what a thread says is read through the schema before anything stores or serves it.
    const read = ScanRepoSchema.safeParse(outcome.value);
    return read.success ? read.data : emptyScan(input, "partial", SCAN_WORDS.tooSlow);
  }
  return outcome.kind === "unavailable" ? emptyScan(input, "unavailable", SCAN_WORDS.noGuard) : emptyScan(input, "partial", SCAN_WORDS.tooSlow);
}
