// AI behaviour checks: what a CHECKS dispatch carries for them (PROMPT-CHECKS-DESIGN-1213). One function, like `browserEvidencePart`:
//   - the approved plan carries `promptChecks`: mode "run" with the cases, the runner and their digest (the broker's own, computed here from the approved plan, never from anything the worker or the repository said), and the pass this is;
//   - the plan carries none but the change tier says AI code is touched (`eval_hint` or `ai_code_touched`): mode "detect", so the worker looks at the real diff (nothing found: nothing said, nothing spent);
//   - anything else: nothing, and the dispatch is exactly what it was.
// The project's AI source is learned through the one seam `promptChecksAccess` (Cloud's store of the project's own keys). Without the seam, or without a key, the run says why it could not happen: never a block.
import type { PromptChecksPayload, WorkflowSnapshot } from "@agentx/contracts";
import { PROMPT_CHECK_LIMITS, promptChecksDigestOf } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { promptChecksPassOf } from "../proof/prompt-checks-reader.js";
import { approvedCodingPlan, type ApprovedPlan } from "./plan-input.js";
import { evalRequestForChecks } from "../proof/eval-round-reader.js";

const AI_REASONS: ReadonlySet<string> = new Set(["eval_hint", "ai_code_touched"]);

/** Whether one tier says AI code is touched. */
function aiTier(tier: NonNullable<WorkflowSnapshot["flow"]>["tier"]): boolean {
  const reasons = tier?.reasons;
  return Array.isArray(reasons) && reasons.some((reason) => typeof reason?.code === "string" && AI_REASONS.has(reason.code));
}

/** Whether the change tier says AI code is touched (`eval_hint` or `ai_code_touched`). */
const aiTouchedOf = (workflow: WorkflowSnapshot): boolean => aiTier(workflow.flow?.tier);

/** The project's AI source for this check, learned through the one seam, or the fixed reason it is not there (never throws). */
async function accessOf(deps: Pick<TaskFlowDeps, "promptChecksAccess">, task: TaskRecord, digest: string, spentMicros: number): Promise<{ access: PromptChecksPayload["access"]; notRun: "no_ai_key" | "not_connected" | undefined }> {
  const found = await Promise.resolve(deps.promptChecksAccess?.(task, { digest, spentMicros })).catch(() => undefined);
  const access = found === undefined || found === "no_key" ? undefined : found;
  const notRun = found === "no_key" ? "no_ai_key" as const : found === undefined ? "not_connected" as const : undefined;
  return { access, notRun };
}

type RunPlan = Parameters<typeof promptChecksPassOf>[2] & { promptChecks: NonNullable<PromptChecksPayload["checks"]>; promptRunner: NonNullable<PromptChecksPayload["runner"]> };

/** A planned run: the pass, and the access asked for only while the task has room left (review 2134: the hold and its claim are net of earlier spend). */
async function runPart(deps: Pick<TaskFlowDeps, "artifacts" | "companyId" | "store" | "promptChecksAccess">, task: TaskRecord, plan: RunPlan, digest: string): Promise<PromptChecksPayload> {
  const { pass, only, spentMicros, passesUsed } = await promptChecksPassOf(deps, task, plan);
  // Review 2134 (money): the $4 is the TASK's across its runs, and the gateway enforces it. The hold (and the signed plan-approval claim the gateway grants it from) is made NET of what earlier runs spent, so a later run is never
  // given a fresh $4 to hold. Both passes used, or nothing left: no access is asked for and no claim is minted at all.
  const early = passesUsed === true ? "passes_used" as const : (spentMicros ?? 0) >= PROMPT_CHECK_LIMITS.appCostMicros ? "budget_not_held" as const : undefined;
  const { access, notRun } = early === undefined ? await accessOf(deps, task, digest, spentMicros ?? 0) : { access: undefined, notRun: undefined };
  const stop = early ?? notRun;
  // With access, the hold is already net of `spentMicros` (the seam's rule), so the worker is not told it again (it would take it off twice).
  const spent = access === undefined && spentMicros !== undefined ? { spentMicros } : {};
  return { mode: "run", pass, digest, checks: plan.promptChecks, runner: plan.promptRunner, ...(only === undefined ? {} : { only }), ...(access === undefined ? {} : { access }), ...(stop === undefined ? {} : { notRun: stop }), ...spent };
}

/** The plan names prompt checks to run (and a runner to run them with). */
const plannedChecksOf = (plan: ApprovedPlan["structured"] | undefined): boolean => plan?.promptChecks !== undefined && plan.promptChecks.length > 0 && plan.promptRunner !== undefined;

/**
 * Whether a CHECKS dispatch of this task can have carried AI behaviour checks: a "run" of the plan's own, or a "detect" of a change some tier of the task said touched AI code. The earlier tiers count (`flow.tierHistory`): the first tier of the
 * real change replaces the forecast one, and a dispatch before it saved its artifact all the same. `promptChecksPart` itself sends them by the current tier only.
 */
export const promptChecksExpected = (approved: { structured?: ApprovedPlan["structured"] | undefined } | undefined, workflow: WorkflowSnapshot): boolean =>
  approved !== undefined && (plannedChecksOf(approved.structured) || [workflow.flow?.tier, ...(workflow.flow?.tierHistory ?? [])].some(aiTier));

export async function promptChecksPart(deps: Pick<TaskFlowDeps, "artifacts" | "companyId" | "store" | "promptChecksAccess">, task: TaskRecord, workflow: WorkflowSnapshot): Promise<PromptChecksPayload | undefined> {
  const approved = await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined);
  const plan = approved?.structured;
  if (approved === undefined) return undefined;
  const planned = plannedChecksOf(plan);
  if (!planned && !aiTouchedOf(workflow)) return undefined;
  const digest = planned ? promptChecksDigestOf(plan!.promptChecks!, plan!.promptRunner) : approved.sha256;
  if (!planned) {
    const { access } = await accessOf(deps, task, digest, 0);
    return { mode: "detect", pass: 1, ...(access === undefined ? {} : { access }) };
  }
  return runPart(deps, task, plan as RunPlan, digest);
}

/** The worker features a dispatch of this part needs: none (an older worker is dropped the member, and the proof then says "Couldn't check"). */
export function withoutUnsupportedPromptChecks(payload: Record<string, unknown>, features: readonly string[], log: (entry: { event: string }) => void): void {
  if (payload["promptChecks"] === undefined || features.includes("task.promptChecks.v1")) return;
  delete payload["promptChecks"];
  log({ event: "prompt_checks_dropped_unsupported_worker" });
}

/** Whether a step's payload carries work for the model gateway: the legacy eval request, or AI behaviour checks. Only such a step is sent the gateway's address. */
export const needsEvalGateway = (payload: Record<string, unknown>): boolean => payload["evalRequest"] !== undefined || payload["promptChecks"] !== undefined;

/** The legacy eval request, unless the plan's AI behaviour checks run in its place (same sealed round, same gateway: a task is not sent both, so nothing is paid for twice). */
export async function evalRequestUnlessPromptChecks(deps: Parameters<typeof evalRequestForChecks>[0], task: TaskRecord, workflow: WorkflowSnapshot, promptChecks: PromptChecksPayload | undefined): ReturnType<typeof evalRequestForChecks> {
  return promptChecks?.mode === "run" ? undefined : await evalRequestForChecks(deps, task, workflow);
}

/** The dispatch member for the AI behaviour checks: nothing when there are none. */
export const promptChecksMember = (promptChecks: PromptChecksPayload | undefined): { promptChecks?: PromptChecksPayload } => (promptChecks === undefined ? {} : { promptChecks });
