// AI behaviour checks: the broker's read of the artifact a CHECKS run saved (`prompt-checks.json`), and of the earlier ones for the pass count. Task-scoped and bounded like the eval round's reader (`eval-round-reader.ts`): only this task's
// own operations whose dispatch carried `promptChecks`, only the operation's own folder, only the newest artifact that answers THIS candidate. A read that fails or is too big is no artifact: the proof says "could not check", never a guess.
import { PROMPT_CHECKS_ARTIFACT, PROMPT_CHECKS_ARTIFACT_MAX_BYTES, PROMPT_CHECK_LIMITS, readPromptChecksArtifact, promptChecksDigestOf, promptFixCaseIds, type PlanDocument, type PromptChecksArtifact } from "@agentx/contracts";
import { OPERATION_SK_PREFIX, taskKey } from "../task-flow/keys.js";
import { rowShared } from "../merge/row-task-read.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { readUnavailable } from "../read-unavailable.js";
import { PROOF_READ_MAX_MS, withinTime } from "./proof-keep.js";

const OPERATIONS_MAX = 10_000;
const component = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/u.test(value);

type Keys = ReturnType<typeof workspaceKeys>;
type ReaderDeps = Pick<TaskFlowDeps, "companyId" | "store" | "artifacts">;
type ReaderTask = Pick<TaskRecord, "ownerKey" | "workspaceId" | "companyId" | "taskId">;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether an operation row's dispatch carried `promptChecks`; its id and time when it did. */
function promptOperationOf(row: Record<string, unknown>): { id: string; createdAt: string } | undefined {
  const dispatch = row["dispatch"];
  const payload = isObject(dispatch) ? dispatch["payload"] : undefined;
  return isObject(payload) && payload["promptChecks"] !== undefined && component(row["id"]) && typeof row["createdAt"] === "string" ? { id: row["id"], createdAt: row["createdAt"] } : undefined;
}

/**
 * The task's operations whose dispatch carried `promptChecks`, newest first; undefined when there are too many pages or operations to read. In a merge row the list (ids and times only, which never change) is read once for
 * the row, while the task's workflow revision is the one it was read under (`rowShared`): the full pages are most of the proof's reads (about 1.8 MB of a job's 4 MiB), and the merge job reads the proof three times. A new
 * run of the checks is a step of the task's workflow, made with a write of the task record at a higher revision, so a list from before it is never used after it. The artifacts themselves are read every time.
 */
async function promptOperations(deps: ReaderDeps, keys: Keys, task: ReaderTask): Promise<Array<{ id: string; createdAt: string }> | undefined> {
  return await rowShared(deps.store, `prompt-operations:${(await keys).workspaceKey.pk}`, taskKey(task.taskId), () => readPromptOperations(deps, keys));
}

async function readPromptOperations(deps: ReaderDeps, keys: Keys): Promise<Array<{ id: string; createdAt: string }> | undefined> {
  const found: Array<{ id: string; createdAt: string }> = [];
  let cursor: string | undefined; let pages = 0;
  do {
    if (++pages > 100) return undefined;
    const page = await deps.store.query({ pk: (await keys).workspaceKey.pk, sk: { op: "beginsWith", prefix: OPERATION_SK_PREFIX }, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    for (const row of page.items) {
      const operation = promptOperationOf(row);
      if (operation !== undefined) found.push(operation);
    }
    if (found.length > OPERATIONS_MAX) return undefined;
    cursor = page.cursor;
  } while (cursor !== undefined);
  return found.sort((left, right) => (left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : 0));
}

/** One operation's saved artifact, only from the operation's own folder and at most the artifact bound; undefined when there is none or it does not read. */
async function operationArtifact(deps: ReaderDeps, artifacts: NonNullable<ReaderDeps["artifacts"]>, keys: Keys, task: ReaderTask, operationId: string): Promise<PromptChecksArtifact | undefined> {
  const row = await deps.store.get({ pk: (await keys).workspaceKey.pk, sk: `ARTIFACT#${operationId}#${PROMPT_CHECKS_ARTIFACT}` });
  const objectKey = row?.["objectKey"];
  if (typeof objectKey !== "string" || objectKey.split("/").some((part) => part === "." || part === "..")) return undefined;
  if (![`private/${task.ownerKey}/${task.workspaceId}/${operationId}/`, `workspaces/${task.workspaceId}/operations/${operationId}/`].some((prefix) => objectKey.startsWith(prefix))) return undefined;
  const bytes = await artifacts.get(objectKey, PROMPT_CHECKS_ARTIFACT_MAX_BYTES);
  if (bytes === undefined || bytes.length > PROMPT_CHECKS_ARTIFACT_MAX_BYTES) return undefined;
  try { return readPromptChecksArtifact(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown); } catch { return undefined; }
}

/** The task's saved prompt-check artifacts, newest operation first, each at most the artifact bound. Never throws. */
async function savedArtifacts(deps: ReaderDeps, task: ReaderTask, stopAt: (artifact: PromptChecksArtifact) => boolean): Promise<PromptChecksArtifact[]> {
  if (deps.artifacts === undefined || task.companyId !== deps.companyId || !component(task.ownerKey) || !component(task.workspaceId)) return [];
  const artifacts = deps.artifacts;
  const keys = workspaceKeys(deps, task.workspaceId);
  const result = await withinTime(PROOF_READ_MAX_MS, async () => {
    const found = await promptOperations(deps, keys, task);
    // OP-EVIDENCE-HOLD 1226: too many operations to read is a read that could not be made, not "no artifact" (a reader of the proof says so; any other caller sees what it saw).
    if (found === undefined) { readUnavailable("prompt_checks"); return []; }
    const out: PromptChecksArtifact[] = [];
    for (const operation of found) {
      const parsed = await operationArtifact(deps, artifacts, keys, task, operation.id);
      if (parsed === undefined) continue;
      out.push(parsed);
      if (stopAt(parsed)) break;
    }
    return out;
  });
  // `withinTime` answers "not done" for a read that was too slow or that failed: neither is "no artifact", and a reader of the proof must be told (`readUnavailable`).
  if (!result.done) readUnavailable("prompt_checks");
  return result.done ? result.value : [];
}

/** The artifact that answers exactly this code (newest wins), or undefined. */
export async function promptChecksOfTask(deps: Pick<TaskFlowDeps, "companyId" | "store" | "artifacts">, task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "companyId" | "taskId">, candidateDigest: string | undefined): Promise<PromptChecksArtifact | undefined> {
  if (candidateDigest === undefined || !/^[a-f0-9]{64}$/u.test(candidateDigest)) return undefined;
  try { return (await savedArtifacts(deps, task, (found) => found.candidateDigest === candidateDigest)).find((found) => found.candidateDigest === candidateDigest); } catch { return undefined; }
}

/**
 * What the next dispatch needs of the task's earlier runs for the same approved checks: the pass this is, (a fix round) the cases to run again, what those runs already spent of the project's AI, and (review 1213) whether the task's two
 * passes are used: at most two runs that reached the model (`done`) per approved checks, and the $4 cap is the task's across them (`spentMicros`, a run of unknown spend counting as the whole cap).
 */
export async function promptChecksPassOf(deps: Pick<TaskFlowDeps, "companyId" | "store" | "artifacts">, task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "companyId" | "taskId">, plan: Pick<PlanDocument, "promptChecks" | "promptRunner">): Promise<{ pass: 1 | 2; only?: string[]; spentMicros?: number; passesUsed?: true }> {
  if (plan.promptChecks === undefined) return { pass: 1 };
  const digest = promptChecksDigestOf(plan.promptChecks, plan.promptRunner);
  try {
    const mine = (await savedArtifacts(deps, task, () => false)).filter((found) => found.checksDigest === digest);
    const spentMicros = mine.reduce((sum, found) => sum + (found.usage.calls === 0 ? 0 : found.usage.costMicros ?? PROMPT_CHECK_LIMITS.appCostMicros), 0);
    const spent = spentMicros === 0 ? {} : { spentMicros };
    const earlier = mine.filter((found) => found.outcome === "done");
    if (earlier.length === 0) return { pass: 1, ...spent };
    if (earlier.length >= 2) return { pass: 2, ...spent, passesUsed: true };
    const fix = promptFixCaseIds(earlier[0]);
    return { pass: 2, ...(fix.length === 0 ? {} : { only: fix }), ...spent };
  } catch { return { pass: 1 }; }
}
