// What a finished task really used, in tokens, by kind of model call (pricing review 2026-12-02, section 4.2 step 3, PR 11). Read from the gateway's own per-call receipts (the `usage-charge:` rows of the task's cost
// partition), never from a worker's claim and never re-priced: tokens are what carries over from one model to another, dollars are not. `recordRunCost` keeps the result on the task's RUN_COST row, and
// `calibration.ts` turns the project's newest completed rows into the profiles the estimate service prices.
import { chargeValue, parseChargeReceiptV1, type DocumentStore, type JsonValue, type OrgId } from "@agentx/contracts";
import { workspaceOperations } from "../task-flow/reads.js";
import { costPartition } from "./ledger.js";
import { CALL_STAGES, planSizeFrom, type CallStage, type PlanSize, type TokenProfile } from "./token-profile.js";

/** The tokens of one task by call stage (a stage the task never called is absent). */
export type StageTokens = Partial<Record<CallStage, TokenProfile>>;

/** The kind of model call a workflow step makes (the model-selection stage it runs under; the review step covers the code and the security review, which share one operation kind). */
const CALL_STAGE_OF_MODE: Readonly<Record<string, CallStage | undefined>> = {
  UNDERSTAND: "understand", PLAN: "plan", PLAN_CRITIQUE: "plan_check", IMPLEMENT: "build", CHECKS: "checks", REVIEW: "code_review", FEEDBACK_REVIEW: "pull_request",
};
const RECEIPT_PAGES = 10;

/** Whether a stored value is a task's stage tokens as this module writes them (every stage a known one, every count a whole number). */
export function readStageTokens(value: unknown): StageTokens | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: StageTokens = {};
  for (const [stage, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!(CALL_STAGES as readonly string[]).includes(stage) || raw === null || typeof raw !== "object") return undefined;
    const p = raw as Record<string, unknown>;
    const counts = [p["calls"], p["input"], p["output"], p["cacheRead"], p["cacheWrite"]];
    if (counts.some((n) => typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)) return undefined;
    out[stage as CallStage] = { calls: counts[0] as number, input: counts[1] as number, output: counts[2] as number, cacheRead: counts[3] as number, cacheWrite: counts[4] as number };
  }
  return out;
}

/** The plan size a RUN_COST row carries, or undefined when it has none (an older row) or it is not a size. */
export function readPlanSize(value: unknown): PlanSize | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const counts = [v["files"], v["workItems"], v["checks"]];
  return counts.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 1) ? planSizeFrom({ files: counts[0] as number, workItems: counts[1] as number, checks: counts[2] as number }) : undefined;
}

const emptyTokens = (): TokenProfile => ({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/** One receipt into the task's sums. False when it cannot be counted (not final, no usage, or a step with no known kind): the task is then unusable for calibration, never counted short. */
function addReceipt(tokens: StageTokens, row: Record<string, unknown>, task: { companyId: string; taskId: string }, modes: ReadonlyMap<string, string | undefined>, lenient: boolean): boolean {
  const receipt = parseChargeReceiptV1(row["receipt"]);
  if (receipt === undefined || receipt.companyId !== task.companyId || receipt.taskId !== task.taskId) return false;
  // A call confirmed never sent used nothing and is not a call.
  if (receipt.reason === "confirmed_not_sent") return true;
  const usage = chargeValue(receipt.usage), stage = CALL_STAGE_OF_MODE[modes.get(receipt.operationId) ?? ""];
  // `lenient` (a read to SCALE a price, never to teach the estimator) counts a call whose usage is known but not yet final.
  if ((receipt.status !== "final" && !lenient) || usage === undefined || stage === undefined) return false;
  const t = tokens[stage] ??= emptyTokens();
  t.calls += 1; t.input += usage.input; t.output += usage.output; t.cacheRead += usage.cacheRead; t.cacheWrite += usage.cacheWrite5m + usage.cacheWrite1h + usage.cacheWriteUnknown;
  return true;
}

/**
 * The tokens a task used by call stage, summed from its gateway receipts. `undefined` when the task has no receipts to read from (no gateway receipt, or more rows than the read bound: a partial sum would be a wrong
 * profile). `complete` is true only when EVERY receipt is final, has its usage and belongs to an operation whose step is known: a task with any other call is not used to calibrate, never counted short.
 */
export async function taskStageTokens(deps: { store: DocumentStore; /** The workspace's operations (default: the flow's own read). */ operations?: (workspaceId: string) => Promise<ReadonlyArray<{ id: string; workflowMode?: string | undefined }>>; /** Count calls whose usage is known but not final (a price read, never calibration). */ lenient?: boolean }, input: { companyId: OrgId; taskId: string; workspaceId: string | undefined }): Promise<{ tokens: StageTokens; complete: boolean } | undefined> {
  if (input.workspaceId === undefined) return undefined;
  const operations = await (deps.operations ?? ((id) => workspaceOperations({ store: deps.store, companyId: input.companyId }, id)))(input.workspaceId);
  const modes = new Map(operations.map((operation) => [operation.id, operation.workflowMode]));
  const tokens: StageTokens = {};
  let complete = true, receipts = 0, cursor: string | undefined;
  for (let page = 0; page < RECEIPT_PAGES; page++) {
    const result = await deps.store.query({ pk: costPartition(input.companyId, input.taskId), sk: { op: "beginsWith", prefix: "ENTRY#usage-charge:" }, limit: 200, ...(cursor === undefined ? {} : { cursor }) });
    for (const row of result.items) { receipts++; complete = addReceipt(tokens, row, input, modes, deps.lenient === true) && complete; }
    cursor = result.cursor;
    if (cursor === undefined) return receipts === 0 ? undefined : { tokens, complete };
  }
  // More rows than the read bound: a partial sum would be a wrong profile.
  return undefined;
}

/**
 * What a closed task adds to its RUN_COST row so it can calibrate the estimate: only a MERGED task whose every receipt is final and attributable (else nothing is added and the task teaches nothing, rather than
 * teaching a short profile). Never throws into the close: an unreadable receipt page is "nothing to add".
 */
export async function calibrationFields(deps: Parameters<typeof taskStageTokens>[0], task: { companyId: OrgId; taskId: string; workspaceId?: string | undefined; workflow?: { stage?: string | undefined } | undefined; /** The size of the task's plan (`TaskRecord.planSize`): kept with the tokens so a project's history can be scaled to a new plan. */ planSize?: unknown }): Promise<{ completed: true; stageTokens: StageTokens; planSize?: PlanSize } | Record<string, never>> {
  if (task.workflow?.stage !== "MERGED") return {};
  try {
    const read = await taskStageTokens(deps, { companyId: task.companyId, taskId: task.taskId, workspaceId: task.workspaceId });
    const size = readPlanSize(task.planSize);
    return read?.complete === true ? { completed: true, stageTokens: read.tokens, ...(size === undefined ? {} : { planSize: size }) } : {};
  } catch { return {}; }
}

/** The attributes a RUN_COST row carries for calibration: both or neither (a row that says completed without its tokens, or tokens without completed, is never written). */
export const calibrationRow = (input: { completed?: true | undefined; stageTokens?: StageTokens | undefined; planSize?: PlanSize | undefined }): Record<string, JsonValue> =>
  input.completed === true && input.stageTokens !== undefined ? { completed: true, stageTokens: JSON.parse(JSON.stringify(input.stageTokens)) as JsonValue, ...(input.planSize === undefined ? {} : { planSize: { files: input.planSize.files, workItems: input.planSize.workItems, checks: input.planSize.checks } }) } : {};
