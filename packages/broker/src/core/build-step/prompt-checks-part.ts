// AI behaviour checks: what a CHECKS dispatch carries for them (PROMPT-CHECKS-DESIGN-1213). One function, like `browserEvidencePart`:
//   - the approved plan carries `promptChecks`: mode "run" with the cases, the runner and their digest (the broker's own, computed here from the approved plan, never from anything the worker or the repository said), and the pass this is;
//   - the plan carries none but the change tier says AI code is touched (`eval_hint` or `ai_code_touched`): mode "detect", so the worker looks at the real diff (nothing found: nothing said, nothing spent);
//   - anything else: nothing, and the dispatch is exactly what it was.
// The project's AI source is learned through the one seam `promptChecksAccess` (Cloud's store of the project's own keys). Without the seam, or without a key, the run says why it could not happen: never a block.
import type { PromptChecksPayload, WorkflowSnapshot } from "@agentx/contracts";
import { promptChecksDigestOf } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { promptChecksPassOf } from "../proof/prompt-checks-reader.js";
import { approvedCodingPlan } from "./plan-input.js";
import { evalRequestForChecks } from "../proof/eval-round-reader.js";

const AI_REASONS: ReadonlySet<string> = new Set(["eval_hint", "ai_code_touched"]);

/** Whether the change tier says AI code is touched (`eval_hint` or `ai_code_touched`). */
function aiTouchedOf(workflow: WorkflowSnapshot): boolean {
  const reasons = workflow.flow?.tier?.reasons;
  return Array.isArray(reasons) && reasons.some((reason) => typeof reason?.code === "string" && AI_REASONS.has(reason.code));
}

/** The project's AI source for this check, learned through the one seam, or the fixed reason it is not there (never throws). */
async function accessOf(deps: Pick<TaskFlowDeps, "promptChecksAccess">, task: TaskRecord, digest: string): Promise<{ access: PromptChecksPayload["access"]; notRun: "no_ai_key" | "not_connected" | undefined }> {
  const found = await Promise.resolve(deps.promptChecksAccess?.(task, { digest })).catch(() => undefined);
  const access = found === undefined || found === "no_key" ? undefined : found;
  const notRun = found === "no_key" ? "no_ai_key" as const : found === undefined ? "not_connected" as const : undefined;
  return { access, notRun };
}

export async function promptChecksPart(deps: Pick<TaskFlowDeps, "artifacts" | "companyId" | "store" | "promptChecksAccess">, task: TaskRecord, workflow: WorkflowSnapshot): Promise<PromptChecksPayload | undefined> {
  const approved = await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined);
  const plan = approved?.structured;
  if (approved === undefined) return undefined;
  const planned = plan?.promptChecks !== undefined && plan.promptChecks.length > 0 && plan.promptRunner !== undefined;
  if (!planned && !aiTouchedOf(workflow)) return undefined;
  const digest = planned ? promptChecksDigestOf(plan.promptChecks!, plan.promptRunner) : approved.sha256;
  const { access, notRun } = await accessOf(deps, task, digest);
  if (!planned) return { mode: "detect", pass: 1, ...(access === undefined ? {} : { access }) };
  const { pass, only, spentMicros, passesUsed } = await promptChecksPassOf(deps, task, plan);
  const stop = passesUsed === true ? "passes_used" as const : notRun;
  return { mode: "run", pass, digest, checks: plan.promptChecks!, runner: plan.promptRunner!, ...(only === undefined ? {} : { only }), ...(access === undefined ? {} : { access }), ...(stop === undefined ? {} : { notRun: stop }), ...(spentMicros === undefined ? {} : { spentMicros }) };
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
