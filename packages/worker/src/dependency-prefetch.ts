// PC: the trusted prefetch of the dependency store, in a leaf module (the proof round and the task preparation both make store entries through it; neither imports the other).
import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { redactText } from "@agentx/contracts";
import { SANDBOX_TARGET, executionFor } from "./execution-target.js";
import { forceRemove, type PrefetchRun } from "./dependency-store.js";
import type { TaskSandbox } from "./task-sandbox.js";

const run = promisify(execFile);

/** The last lines of a prefetch's output, for the reason a side was not made: redacted before it is cut (a build that prints a repository URL with a user and password, or a token, never puts it in the words). */
export const prefetchTail = (text: string, root: string): string => redactText(text.split(root).join("<workspace>").trim().split("\n").slice(-3).join(" ")).slice(-240);

/**
 * The trusted prefetch of the dependency store: a copy of the side's CLEAN checkout (source only: nothing is installed in it yet, so a workspace-style monorepo installs as it would for a person; its `.git` is not needed to install) in a
 * folder the worker and Docker both see, a new container over it, and the plan's fetch commands run in order. `ok` only when every one exited 0; the caller copies the data out and calls `cleanup`. PC: the proof round and the task
 * preparation's dependency warm-up (dependency-warm.ts) make their entries through this one function, so a key is filled the same way whichever of them asks first.
 */
export function containerPrefetch(ports: { sideRoot: string; scratch(prefix: string): Promise<string>; newSandbox(root: string): TaskSandbox }): PrefetchRun {
  return {
    async run(plan, signal) {
      const scratch = await ports.scratch("prefetch-");
      const root = join(scratch, "ws");
      const sandbox = ports.newSandbox(root);
      const cleanup = async (): Promise<void> => { await sandbox.dispose().catch(() => undefined); await forceRemove(scratch).catch(() => undefined); };
      try {
        await run("cp", ["-RP", ports.sideRoot, root], { maxBuffer: 1 << 20 });
        await rm(join(root, ".git"), { recursive: true, force: true });
        for (const command of plan.prefetch) {
          const result = await executionFor(SANDBOX_TARGET, { sandbox }).runCommand(command, signal);
          if (result.exitCode !== 0 || result.timedOut === true) {
            await cleanup();
            return { ok: false, reason: `installing the ${plan.words} in a clean container ${result.timedOut === true ? "timed out" : `failed (exit ${String(result.exitCode)}): ${prefetchTail(result.stderr || result.stdout, root)}`}` };
          }
        }
        return { ok: true, root, cleanup };
      } catch (error) {
        await cleanup();
        return { ok: false, reason: `installing the ${plan.words} in a clean container did not run (${error instanceof Error ? error.message.slice(0, 160) : "unknown error"})` };
      }
    },
  };
}
