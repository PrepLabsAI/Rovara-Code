// The list of changed files the code host gave for one code (`changed-files.ts` `verifyPublishedChanges` keeps it), and when it was verified. A leaf module: the proof readers (`test-review-run.ts` `proofWithKeptTestRules`)
// and the writers (`changed-files.ts`) both read it, and neither may import the other without a cycle.
import type { ChangedFilesRead } from "../proof/pull-request-body.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";

/** Where the list read from the code host is kept, for the code with this digest. */
export const verifiedFilesKey = (workspace: { pk: string }, candidateDigest: string) => ({ pk: workspace.pk, sk: `VERIFIED_FILES#${candidateDigest}` });

/** What the verified row says: the files as the proof table reads them, and when (ms) the code was verified (absent when the row has no time of its own). */
export interface VerifiedRead { read: ChangedFilesRead; verifiedAt?: number | undefined }

/** The verified row of the task's current code, or undefined when there is none or it holds no list. ONE read, whatever the caller needs from it. */
export async function verifiedRowOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string, candidateDigest: string | undefined): Promise<VerifiedRead | undefined> {
  if (candidateDigest === undefined) return undefined;
  const row = await deps.store.get(verifiedFilesKey((await workspaceKeys(deps, workspaceId)).workspaceKey, candidateDigest));
  if (row === undefined || !Array.isArray(row["files"])) return undefined;
  const at = typeof row["verifiedAt"] === "string" ? Date.parse(row["verifiedAt"]) : Number.NaN;
  return { read: { files: row["files"] as unknown as ChangedFilesRead["files"][number][], complete: row["complete"] === true }, ...(Number.isNaN(at) ? {} : { verifiedAt: at }) };
}

/** The list read from the code host for the task's current code, when one was. */
export async function verifiedChangedFiles(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string, candidateDigest: string | undefined): Promise<ChangedFilesRead | undefined> {
  return (await verifiedRowOf(deps, workspaceId, candidateDigest))?.read;
}
