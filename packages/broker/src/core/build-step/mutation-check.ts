// "Test the tests": what the broker tells the coding run about the automatic mutation check (`mutationCheck` in the IMPLEMENT payload). The broker holds what the worker cannot see: the project's setting, whether the plan or the
// code reviewer rated the change high risk, and what is left of the task's budget. The worker adds what only it can read (the diff itself) and decides (`decideMutationCheck`).
//
// Everything here fails toward running no more than the setting says: an unreadable setting is Auto (the default, never "off"), an unreadable budget is unknown (which never blocks, and the worker's own time cap still holds).
import {
  MUTATION_CHECK_FEATURE, MUTATION_FALLBACK_EXTRA_USD, MUTATION_WORDS, change, MutationCheckPayloadSchema, MutationCheckReportSchema, mutationCheckOf, type MutationCheckPayload, type MutationCheckReport, type MutationCheckSetting, type ProjectCommand,
  type WorkflowSnapshot,
} from "@agentx/contracts";
import { mutationExtraUpToMicros } from "../cost/estimate-service.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";

/** The project's setting; a read that fails or an install with no settings is Auto. */
export async function mutationCheckSettingOf(deps: Pick<TaskFlowDeps, "mutationCheck">, task: Pick<TaskRecord, "project">): Promise<MutationCheckSetting> {
  try { return mutationCheckOf({ mutationCheck: await deps.mutationCheck?.(task) }); } catch { return mutationCheckOf(undefined); }
}

/** Whether the plan or the code reviewer rated this task's change high risk: the workflow's own risk level, or any code review that said high. Read from the task's records, never from a model's free text. */
export function ratedHighRisk(workflow: Pick<WorkflowSnapshot, "risk" | "reviews">): boolean {
  return workflow.risk?.level === "high" || (workflow.reviews ?? []).some((review) => review.role === "CRITIC" && review.risk === "high");
}

/** Dollars left under the task's limit, or undefined when either figure cannot be read (unknown never blocks). */
async function remainingUsdOf(deps: Pick<TaskFlowDeps, "taskCapUsd" | "taskSpendUsd">, task: TaskRecord): Promise<number | undefined> {
  if (deps.taskCapUsd === undefined) return undefined;
  try {
    const cap = await deps.taskCapUsd(task);
    const spent = deps.taskSpendUsd === undefined ? 0 : (await deps.taskSpendUsd(task.taskId)) ?? 0;
    if (typeof cap !== "number" || !Number.isFinite(cap) || cap < 0 || !Number.isFinite(spent) || spent < 0) return undefined;
    return Math.max(0, cap - spent);
  } catch { return undefined; }
}

/** What the extra builder turn is expected to cost, in dollars: the estimate service's figure at the build stage's rates, or a fixed fallback when no rates can be read. */
async function expectedExtraUsdOf(deps: Pick<TaskFlowDeps, "estimateContext">, task: Pick<TaskRecord, "project">): Promise<number> {
  try {
    const context = await deps.estimateContext?.(task.project);
    if (context === undefined) return MUTATION_FALLBACK_EXTRA_USD;
    return mutationExtraUpToMicros(context.stages["build"]) / 1_000_000;
  } catch { return MUTATION_FALLBACK_EXTRA_USD; }
}

/**
 * The coding run's `mutationCheck` payload, or undefined when the project's setting is Off (nothing is sent, and the worker does nothing). Never throws: a read that fails leaves its fact out, and the worker's
 * decision runs on what it has.
 */
export async function mutationCheckPayloadFor(deps: Pick<TaskFlowDeps, "mutationCheck" | "taskCapUsd" | "taskSpendUsd" | "estimateContext">, task: TaskRecord, workflow: WorkflowSnapshot): Promise<MutationCheckPayload | undefined> {
  const setting = await mutationCheckSettingOf(deps, task);
  if (setting === "off") return undefined;
  const remainingUsd = await remainingUsdOf(deps, task);
  const expectedExtraUsd = await expectedExtraUsdOf(deps, task);
  return MutationCheckPayloadSchema.parse({
    setting,
    ...(ratedHighRisk(workflow) ? { ratedHighRisk: true } : {}),
    ...(remainingUsd === undefined ? {} : { remainingUsd: Math.min(remainingUsd, 1_000_000) }),
    expectedExtraUsd: Math.min(expectedExtraUsd, 1_000_000),
  });
}

/**
 * What a coding run's dispatch carries for the check: its `mutationCheck` payload, or nothing. Only a run with checks to run (a run with none has nothing to plant a mistake against), and not a fix after the pull request
 * (that code is already reviewed). The worker feature is NOT required: a worker that lacks it is sent the run without the check (`withoutUnsupportedMutation`), never refused. Spread into the payload, so the dispatch builder
 * gains no branch.
 */
export async function mutationDispatchPart(
  deps: Pick<TaskFlowDeps, "mutationCheck" | "taskCapUsd" | "taskSpendUsd" | "estimateContext">, task: TaskRecord, workflow: WorkflowSnapshot, readiness: readonly ProjectCommand[] | undefined,
): Promise<{ payload: { mutationCheck?: MutationCheckPayload } }> {
  const applies = readiness !== undefined && readiness.length > 0 && workflow.fixSource === undefined;
  const mutationCheck = applies ? await mutationCheckPayloadFor(deps, task, workflow) : undefined;
  return { payload: mutationCheck === undefined ? {} : { mutationCheck } };
}

/** Whether this dispatch carries the check to a worker that does not list the feature (an image older than the broker, during a rollout). */
export function mutationUnsupportedBy(spec: { kind: string; payload: Record<string, unknown> }, features: readonly string[]): boolean {
  return spec.kind === "task" && spec.payload["mutationCheck"] !== undefined && !features.includes(MUTATION_CHECK_FEATURE);
}

/** A worker that does not list `task.mutationCheck.v1` would refuse the payload's `mutationCheck` field (its schema is strict): it is dropped for that worker, which runs the task as it always did, and the drop is logged. */
export function withoutUnsupportedMutation(unsupported: boolean, payload: Record<string, unknown>, log: (entry: { event: string }) => void): void {
  if (!unsupported) return;
  delete payload["mutationCheck"];
  log({ event: "mutation_check_dropped_unsupported_worker" });
}

/**
 * The operation's claim also records whether the check was left out, so the result can say so. Spread into the claim's update. A claim by a worker that lists the feature clears an earlier mark: a stale claim re-handed to a
 * newer worker must not report "worker doesn't support it yet" over that worker's real report.
 */
export const mutationClaimOps = (unsupported: boolean): Array<ReturnType<typeof change.set>> => [unsupported ? change.set("mutationUnsupported", true) : change.remove("mutationUnsupported")];

/**
 * What a built result records as "Test strength": the worker's report, for exactly this code and only when it reads as Rovara's own words. A run the check was left out of (`unsupported`: the worker lacks the feature) records
 * the broker's own fixed sentence for this code. Else nothing. Spread into the new snapshot.
 */
export function testStrengthFact(mode: string, reported: Readonly<Record<string, unknown>>, candidateDigest: string, unsupported = false): { testStrength?: MutationCheckReport } {
  if (mode !== "IMPLEMENT") return {};
  if (unsupported) return { testStrength: { candidateDigest, status: "not_run", sentence: MUTATION_WORDS.workerOld, triggers: [], caught: 0, counted: 0, survivors: [], extraTurn: false } };
  const parsed = MutationCheckReportSchema.safeParse(reported["mutationCheck"]);
  return parsed.success && parsed.data.candidateDigest === candidateDigest ? { testStrength: parsed.data } : {};
}
