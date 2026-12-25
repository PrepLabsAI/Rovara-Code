// OP-HOLD 1225: what the stored proof and the failing reads need beyond the world: the task kept in the store (the merge standing and the verify read it there), the merge standing's own source (which stores a final proof),
// the verify of the stored task, the final proof the store holds, and a read of the store that fails once.
import { mergeAskOf } from "@agentx/contracts";
import { verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { readStoredProof, proofInputsKeyOf } from "../../packages/broker/src/core/merge/proof-store.js";
import { createStandingFactsSource } from "../../packages/broker/src/services/rovara-check.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { CODE, type World } from "./review-owed-world-1225.js";
import { ORG } from "./service-host.js";

export const keepTask = (w: World) => w.store.put({ item: { ...taskKey(w.task.taskId), entityType: "TASK", ...JSON.parse(JSON.stringify(w.task)) as object, orgId: ORG } });
export const standing = async (w: World) => { const facts = await createStandingFactsSource(w.deps)({ taskId: w.task.taskId, orgId: ORG } as never); return facts.proof.kind === "summary" ? { ask: mergeAskOf(facts.proof.summary), summary: facts.proof.summary } : undefined; };
export const verify = async (w: World) => verifyPublishedChanges(w.deps, (await readTask(w.deps, w.task.taskId))!, undefined, { reviewsOwed: async () => undefined });
/** What the store holds as the final proof of the task's current code (the key is the stored workflow's). */
export const storedProof = async (w: World) => {
  const stored = (await readTask(w.deps, w.task.taskId))!;
  return readStoredProof(w.store, { orgId: ORG, taskId: w.task.taskId, candidateDigest: CODE.digest, inputsKey: proofInputsKeyOf(stored.workflow!), nowMs: w.now() });
};

/** Runs `run` with the n-th read of the store (get, getMany, query, queryIndex: 1 is the first) failing once; with n = 0 it only counts the reads. */
export async function withFailingRead<T>(w: World, n: number, run: () => Promise<T>): Promise<{ result: T; reads: number; failedAt: string | undefined; stack: string }> {
  const store = w.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const saved: Array<[string, (...args: unknown[]) => Promise<unknown>]> = [];
  let reads = 0; let failedAt: string | undefined; let stack = "";
  for (const name of ["get", "getMany", "query", "queryIndex"]) {
    const original = store[name]!; saved.push([name, original]);
    store[name] = function (...args: unknown[]) { reads += 1; if (reads === n) { stack = new Error().stack ?? ""; failedAt = `${name} ${JSON.stringify((args[0] as { key?: unknown } | undefined)?.key ?? args[0]).slice(0, 120)}`; return Promise.reject(new Error("injected read failure")); } return original.apply(w.store, args); };
  }
  try { return { result: await run(), reads, failedAt, stack }; } finally { for (const [name, original] of saved) store[name] = original; }
}
