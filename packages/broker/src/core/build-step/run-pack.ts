// FX4 item 4: the evidence pack of the task's current code, loaded ONCE for every hosted read of the proof (the task view's record and counts, the pull request description, the "Rovara" Check's verdict). Before this the hosted proof never
// received the pack (`ProofContext.evidence` is set only where the description's evidence lines are written), so the run-inclusion rule found no per-test report ("the test run kept no per-test report") and the record's per-test
// comparison never ran, whatever the pack held (beta 12-22, RE row 4).
//
// The pack rides in its own field (`ProofContext.runPack`), not in `evidence`: `evidence` also switches on the description's evidence lines, which a hosted description has never shown. Fail closed, three ways:
// no loader or no pack is no field at all (the readers then say "no report", never Proven); a pack for other code is dropped here and again where it is read (`runPackOf`); a load that fails is no pack (`proofWithKeptTestRules`
// runs under `watchedReads`, so the task view's all-or-nothing read still sees the failure).
import { evidenceIsFor, type EvidencePack } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import type { ProofContext } from "../proof/proof-section.js";

/** The pack kept for exactly this code of this task, or undefined (none kept, for other code, unreadable, or this install keeps none). The one loader. */
export async function runPackOfTask(deps: { evidencePackOf?: TaskFlowDeps["evidencePackOf"] }, task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string): Promise<EvidencePack | undefined> {
  if (deps.evidencePackOf === undefined) return undefined;
  const pack = await deps.evidencePackOf(task, candidateDigest);
  return pack !== undefined && evidenceIsFor(pack, candidateDigest) ? pack : undefined;
}

/** The proof context with the pack, or exactly as it was when there is none. */
export function withRunPack(proof: ProofContext | undefined, pack: EvidencePack | undefined): ProofContext | undefined {
  return proof === undefined || pack === undefined ? proof : { ...proof, runPack: pack };
}
