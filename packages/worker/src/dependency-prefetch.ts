// PC: the trusted prefetch of the dependency store, in a leaf module (the proof round and the task preparation both make store entries through it; neither imports the other).
import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { redactText } from "@agentx/contracts";
import { TEST_TOOLS_FAILED_MARK } from "./dependency-test-tools.js";
import { SANDBOX_TARGET, executionFor } from "./execution-target.js";
import { forceRemove, type PrefetchRun } from "./dependency-store.js";
import { prefetchDiskNote } from "./disk-report.js";
import { SANDBOX_CACHE_DIRECTORY } from "./home-cache.js";
import type { TaskSandbox } from "./task-sandbox.js";

const run = promisify(execFile);

/** A line a tool prints for the real failure (git's `fatal:` and `error:`, with or without indent). */
const FAILURE_LINE = /^\s*(?:fatal|error):/iu;

/**
 * The lines of a prefetch's output that say why it failed, for the reason a side was not made: every `fatal:` / `error:` line with the line before it (what the tool was doing), else the last three lines. A failing Composer install ends
 * with its own usage text, so the plain tail held only that and hid git's error (beta 2026-12-17: "cannot repack to clean up"). Redacted before it is cut (a build that prints a repository URL with a user and password, or a token, never
 * puts it in the words); the end is kept, where the last error is.
 */
export const prefetchTail = (text: string, root: string): string => {
  const lines = text.split(root).join("<workspace>").trim().split("\n");
  const wanted = new Set<number>();
  lines.forEach((line, index) => { if (FAILURE_LINE.test(line)) { wanted.add(index); if (index > 0) wanted.add(index - 1); } });
  const kept = wanted.size === 0 ? lines.slice(-3) : lines.filter((_line, index) => wanted.has(index));
  return redactText(kept.map((line) => line.trim()).filter((line) => line !== "").join(" ")).slice(-240);
};

/** The marked lines of a step's stderr (a declared test tool that could not be installed: `label: why`), added to `into` up to ten in all. */
function markedToolFailures(stderr: string, into: string[]): void {
  for (const line of stderr.split("\n")) if (line.startsWith(TEST_TOOLS_FAILED_MARK) && into.length < 10) into.push(line.slice(TEST_TOOLS_FAILED_MARK.length).trim());
}

/**
 * The trusted prefetch of the dependency store: a copy of the side's CLEAN checkout (source only: nothing is installed in it yet, so a workspace-style monorepo installs as it would for a person; its `.git` is not needed to install) in a
 * folder the worker and Docker both see, a new container over it, and the plan's fetch commands run in order. `ok` only when every one exited 0; the caller copies the data out and calls `cleanup`. PC: the proof round and the task
 * preparation's dependency warm-up (dependency-warm.ts) make their entries through this one function, so a key is filled the same way whichever of them asks first.
 */
export function containerPrefetch(ports: { sideRoot: string; scratch(prefix: string): Promise<string>; newSandbox(root: string): TaskSandbox; /** The dependency store's folder, for the disk line a failure carries. */ storeRoot?: string | undefined; /** A test's own disk note (the real one reads the machine's file systems). */ diskNote?: ((input: { scratch: string; cacheFolder: string; storeRoot?: string | undefined }) => Promise<string>) | undefined }): PrefetchRun {
  return {
    async run(plan, signal) {
      const scratch = await ports.scratch("prefetch-");
      const root = join(scratch, "ws");
      const sandbox = ports.newSandbox(root);
      const cleanup = async (): Promise<void> => { await sandbox.dispose().catch(() => undefined); await forceRemove(scratch).catch(() => undefined); };
      // PH-D: free space (and what the download had written) is read BEFORE the scratch is removed, or the line would show the space the cleanup just freed. Never throws; numbers only.
      const failed = async (reason: string): Promise<{ ok: false; reason: string }> => {
        const note = await (ports.diskNote ?? prefetchDiskNote)({ scratch, cacheFolder: join(root, SANDBOX_CACHE_DIRECTORY), storeRoot: ports.storeRoot }).catch(() => "");
        await cleanup();
        return { ok: false, reason: note === "" ? reason : `${reason} [${note}]` };
      };
      try {
        await run("cp", ["-RP", ports.sideRoot, root], { maxBuffer: 1 << 20 });
        await rm(join(root, ".git"), { recursive: true, force: true });
        const toolFailures: string[] = [];
        for (const command of plan.prefetch) {
          const result = await executionFor(SANDBOX_TARGET, { sandbox }).runCommand(command, signal);
          if (result.exitCode !== 0 || result.timedOut === true) {
            return failed(`installing the ${plan.words} in a clean container ${result.timedOut === true ? "timed out" : `failed (exit ${String(result.exitCode)}): ${prefetchTail(result.stderr || result.stdout, root)}`}`);
          }
          markedToolFailures(result.stderr, toolFailures);
        }
        return { ok: true, root, cleanup, ...(toolFailures.length === 0 ? {} : { toolFailures }) };
      } catch (error) {
        return failed(`installing the ${plan.words} in a clean container did not run (${error instanceof Error ? error.message.slice(0, 160) : "unknown error"})`);
      }
    },
  };
}
