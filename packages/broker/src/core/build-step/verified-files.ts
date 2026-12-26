// The list of changed files the code host gave for one code (`changed-files.ts` `verifyPublishedChanges` keeps it), and when it was verified. A leaf module: the proof readers (`test-review-run.ts` `proofWithKeptTestRules`)
// and the writers (`changed-files.ts`) both read it, and neither may import the other without a cycle.
import type { ChangedFilesRead } from "../proof/pull-request-body.js";
import { verifiedReadCovers } from "./repository-coverage.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";

/** Where the list read from the code host is kept, for the code with this digest. */
export const verifiedFilesKey = (workspace: { pk: string }, candidateDigest: string) => ({ pk: workspace.pk, sk: `VERIFIED_FILES#${candidateDigest}` });

/** What the verified row says: the files as the proof table reads them, when (ms) the code was verified (absent when the row has no time of its own), and whether the sweep gave up on the code's reviews (`testReviewGaveUp`). */
export interface VerifiedRead {
  read: ChangedFilesRead; verifiedAt?: number | undefined; gaveUp?: true | undefined;
  /** OP-ALLREPOS 1226: the repositories whose pull requests the list was read from, kept only for a change in several repositories (`repository-coverage.ts`); absent on every other row. */
  repositories?: readonly string[] | undefined;
}

/**
 * OP-HOLD 1225: what a look at the verified row found, so "read and not there" is never taken for "not read" (which reads again) nor for "read and failed" (which must fail closed): `found` (the row), `missing` (the read
 * answered: no row, or a row holding no list), or `failed` (the read itself did not answer).
 */
export type VerifiedLook = { state: "found"; row: VerifiedRead } | { state: "missing" } | { state: "failed" };

/** The verified row of the task's current code, or undefined when there is none or it holds no list. ONE read, whatever the caller needs from it. Throws when the read fails (`lookAtVerifiedRow` says so instead). */
export async function verifiedRowOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string, candidateDigest: string | undefined, whole?: WholeChange): Promise<VerifiedRead | undefined> {
  if (candidateDigest === undefined) return undefined;
  const read = verifiedReadOfRow(await deps.store.get(verifiedFilesKey((await workspaceKeys(deps, workspaceId)).workspaceKey, candidateDigest)));
  // OP-ALLREPOS 1226: `whole` (the task's workflow) given: a list read from only some of a change's repositories (a row an earlier release kept) is no list: no reader counts, judges or shows files from it.
  return read !== undefined && whole !== undefined && !verifiedReadCovers(read, whole) ? undefined : read;
}
/** The workflow's own record of the repositories the change is in and the pull requests registered (`repository-coverage.ts`). */
export type WholeChange = Parameters<typeof verifiedReadCovers>[1];

/** What a stored verified row says (pure): undefined when there is no row or it holds no list. */
export function verifiedReadOfRow(row: Record<string, unknown> | undefined): VerifiedRead | undefined {
  if (row === undefined || !Array.isArray(row["files"])) return undefined;
  const at = typeof row["verifiedAt"] === "string" ? Date.parse(row["verifiedAt"]) : Number.NaN;
  return { read: { files: row["files"], complete: row["complete"] === true }, ...(Number.isNaN(at) ? {} : { verifiedAt: at }), ...(row["testReviewGaveUp"] === true ? { gaveUp: true as const } : {}), ...repositoriesOf(row) };
}

/** The repositories a row names (only a change in several repositories keeps them). */
function repositoriesOf(row: Record<string, unknown>): { repositories?: string[] } {
  const named = row["repositories"];
  return Array.isArray(named) && named.every((entry) => typeof entry === "string") ? { repositories: named } : {};
}

/** The look a row the caller already holds amounts to (no read). `whole` (the task's workflow): a list read from only some of a change's repositories is no list, as for `verifiedRowOf`: the look is "missing". */
export function lookOfRow(row: Record<string, unknown> | undefined, whole?: WholeChange): VerifiedLook {
  const read = verifiedReadOfRow(row);
  return read === undefined || (whole !== undefined && !verifiedReadCovers(read, whole)) ? { state: "missing" } : { state: "found", row: read };
}

/** `verifiedRowOf` as a look: the one read, its answer named (never throws). */
export async function lookAtVerifiedRow(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string, candidateDigest: string | undefined, whole?: WholeChange): Promise<VerifiedLook> {
  try {
    const row = await verifiedRowOf(deps, workspaceId, candidateDigest, whole);
    return row === undefined ? { state: "missing" } : { state: "found", row };
  } catch {
    return { state: "failed" };
  }
}

/** The list read from the code host for the task's current code, when one was. */
export async function verifiedChangedFiles(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string, candidateDigest: string | undefined, whole?: WholeChange): Promise<ChangedFilesRead | undefined> {
  return (await verifiedRowOf(deps, workspaceId, candidateDigest, whole))?.read;
}
