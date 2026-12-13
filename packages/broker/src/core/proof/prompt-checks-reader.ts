// AI behaviour checks: the broker's read of the artifact a CHECKS run saved (`prompt-checks.json`), and of the earlier ones for the pass count. Task-scoped and bounded like the eval round's reader (`eval-round-reader.ts`): only this task's
// own operations whose dispatch carried `promptChecks`, only the operation's own folder, only the newest artifact that answers THIS candidate. A read that fails or is too big is no artifact: the proof says "could not check", never a guess.
import { PROMPT_CHECKS_ARTIFACT, PROMPT_CHECKS_ARTIFACT_MAX_BYTES, PROMPT_CHECK_LIMITS, readPromptChecksArtifact, promptChecksDigestOf, promptFixCaseIds, type PlanDocument, type PromptChecksArtifact } from "@agentx/contracts";
import { OPERATION_SK_PREFIX } from "../task-flow/keys.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { PROOF_READ_MAX_MS, withinTime } from "./proof-keep.js";

const OPERATIONS_MAX = 10_000;
const component = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/u.test(value);

/** The task's saved prompt-check artifacts, newest operation first, each at most the artifact bound. Never throws. */
async function savedArtifacts(deps: Pick<TaskFlowDeps, "companyId" | "store" | "artifacts">, task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "companyId">, stopAt: (artifact: PromptChecksArtifact) => boolean): Promise<PromptChecksArtifact[]> {
  if (deps.artifacts === undefined || task.companyId !== deps.companyId || !component(task.ownerKey) || !component(task.workspaceId)) return [];
  const artifacts = deps.artifacts;
  const keys = workspaceKeys(deps, task.workspaceId);
  const result = await withinTime(PROOF_READ_MAX_MS, async () => {
    const found: Array<{ id: string; createdAt: string }> = [];
    let cursor: string | undefined; let pages = 0;
    do {
      if (++pages > 100) return [];
      const page = await deps.store.query({ pk: (await keys).workspaceKey.pk, sk: { op: "beginsWith", prefix: OPERATION_SK_PREFIX }, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
      for (const row of page.items) {
        const dispatch = row["dispatch"];
        const payload = typeof dispatch === "object" && dispatch !== null && !Array.isArray(dispatch) ? (dispatch as Record<string, unknown>)["payload"] : undefined;
        if (typeof payload === "object" && payload !== null && !Array.isArray(payload) && (payload as Record<string, unknown>)["promptChecks"] !== undefined && component(row["id"]) && typeof row["createdAt"] === "string") found.push({ id: row["id"], createdAt: row["createdAt"] });
      }
      if (found.length > OPERATIONS_MAX) return [];
      cursor = page.cursor;
    } while (cursor !== undefined);
    found.sort((left, right) => (left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : 0));
    const out: PromptChecksArtifact[] = [];
    for (const operation of found) {
      const row = await deps.store.get({ pk: (await keys).workspaceKey.pk, sk: `ARTIFACT#${operation.id}#${PROMPT_CHECKS_ARTIFACT}` });
      const objectKey = row?.["objectKey"];
      if (typeof objectKey !== "string" || objectKey.split("/").some((part) => part === "." || part === "..")) continue;
      if (![`private/${task.ownerKey}/${task.workspaceId}/${operation.id}/`, `workspaces/${task.workspaceId}/operations/${operation.id}/`].some((prefix) => objectKey.startsWith(prefix))) continue;
      const bytes = await artifacts.get(objectKey, PROMPT_CHECKS_ARTIFACT_MAX_BYTES);
      if (bytes === undefined || bytes.length > PROMPT_CHECKS_ARTIFACT_MAX_BYTES) continue;
      let parsed: PromptChecksArtifact | undefined;
      try { parsed = readPromptChecksArtifact(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown); } catch { parsed = undefined; }
      if (parsed === undefined) continue;
      out.push(parsed);
      if (stopAt(parsed)) break;
    }
    return out;
  });
  return result.done ? result.value : [];
}

/** The artifact that answers exactly this code (newest wins), or undefined. */
export async function promptChecksOfTask(deps: Pick<TaskFlowDeps, "companyId" | "store" | "artifacts">, task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "companyId">, candidateDigest: string | undefined): Promise<PromptChecksArtifact | undefined> {
  if (candidateDigest === undefined || !/^[a-f0-9]{64}$/u.test(candidateDigest)) return undefined;
  try { return (await savedArtifacts(deps, task, (found) => found.candidateDigest === candidateDigest)).find((found) => found.candidateDigest === candidateDigest); } catch { return undefined; }
}

/**
 * What the next dispatch needs of the task's earlier runs for the same approved checks: the pass this is, (a fix round) the cases to run again, what those runs already spent of the project's AI, and (review 1213) whether the task's two
 * passes are used: at most two runs that reached the model (`done`) per approved checks, and the $4 cap is the task's across them (`spentMicros`, a run of unknown spend counting as the whole cap).
 */
export async function promptChecksPassOf(deps: Pick<TaskFlowDeps, "companyId" | "store" | "artifacts">, task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "companyId">, plan: Pick<PlanDocument, "promptChecks" | "promptRunner">): Promise<{ pass: 1 | 2; only?: string[]; spentMicros?: number; passesUsed?: true }> {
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
