// Calibration: the project's own token history replaces the default profiles (pricing review 2026-12-02, section 4.2 step 3, PR 11, owner decision 8: fresh from ship day, nothing back-filled from old dollar totals).
//
// Source: the RUN_COST rows of one project, agent and path, newest first. A row feeds calibration only when it is a COMPLETED task (merged, never cancelled or abandoned: E7) whose per-stage tokens were read from the
// gateway's own receipts, every one of them final (`recordRunCost` writes `stageTokens` only then; `stage-tokens.ts`). Rows written before this shipped carry no tokens, so they feed nothing: calibration starts fresh.
// With `ESTIMATE_MIN_SAMPLES` or more of the newest `ESTIMATE_HISTORY_SIZE`, each call stage's profile is the project's median task (typical) and 90th-percentile task (up to) for that stage. The profile is a real task's own
// tokens (the task at that rank, ranked by what its tokens cost at a reference price), never a mix of classes taken from different tasks. Tokens carry over a model change, so the estimate follows the model at once;
// a per-model correction factor is not built yet. A row that also carries the SIZE of the plan it ran (`planSize`, written from this change on) lets the stages after planning be scaled to the plan being priced: each task's tokens
// are taken per budgeted call of its own size, the median and 90th-percentile task by that rate, and the profile is that task's tokens scaled to the new plan's size. Rows with no size (older ones), or a stage with no per-unit budget,
// stand as they are.
import { ESTIMATE_HISTORY_SIZE, ESTIMATE_MIN_SAMPLES, ROVARA_CODE_AGENT_ID, runCostKey, type DocumentStore, type OrgId } from "@agentx/contracts";
import { readPlanSize, readStageTokens, type StageTokens } from "./stage-tokens.js";
import { CALL_STAGES, PLANNING_CALL_STAGES, SMALLEST_PLAN, scaleProfile, stageDriverCalls, tokenWeight, type CallStage, type PlanSize, type ProfilePath, type ProfileSet, type StageProfile, type TokenProfile } from "./token-profile.js";
import type { ProfileBasis } from "./estimate-service.js";

const ZERO: TokenProfile = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const weight = tokenWeight;
const SCAN_PAGE = 100;
const SCAN_PAGES = 5;

/** The `percent`th percentile by nearest rank: the `ceil(percent x n / 100)`-th smallest. */
const rankOf = (n: number, percent: number): number => Math.min(n, Math.max(1, Math.ceil((percent * n) / 100))) - 1;

interface HistoryRow { endedAt: string; tokens: StageTokens; size?: PlanSize }

/** One stored RUN_COST row as a calibration sample: a completed task with its receipt-backed tokens, else nothing. */
function sampleOf(item: Record<string, unknown>): HistoryRow | undefined {
  const tokens = item["completed"] === true ? readStageTokens(item["stageTokens"]) : undefined;
  if (tokens === undefined || typeof item["endedAt"] !== "string" || Object.keys(tokens).length === 0) return undefined;
  const size = readPlanSize(item["planSize"]);
  return { endedAt: item["endedAt"], tokens, ...(size === undefined ? {} : { size }) };
}

/** The project's newest completed tasks that carry receipt-backed tokens (up to the history window), newest first. Throws when the history cannot be read. */
async function completedHistory(store: Pick<DocumentStore, "query">, orgId: OrgId, project: string, path: ProfilePath): Promise<HistoryRow[]> {
  const key = runCostKey(orgId, project, ROVARA_CODE_AGENT_ID, path, "2000-01-01T00:00:00.000Z", "-");
  const rows: HistoryRow[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < SCAN_PAGES && rows.length < ESTIMATE_HISTORY_SIZE; page++) {
    const result = await store.query({ pk: key.pk, descending: true, limit: SCAN_PAGE, ...(cursor === undefined ? {} : { cursor }) });
    rows.push(...result.items.flatMap((item) => sampleOf(item) ?? []));
    cursor = result.cursor;
    if (cursor === undefined) break;
  }
  return rows.slice(0, ESTIMATE_HISTORY_SIZE);
}

/** The profiles the project's own history gives for a path, or undefined when it has too few completed tasks (the defaults then stand). Never throws: an unreadable history is the defaults, said as such by `basis`. */
export async function calibratedProfiles(deps: { store: Pick<DocumentStore, "query"> }, input: { orgId: OrgId; project: string; path: ProfilePath; /** The size of the plan being priced: the stages after planning are scaled to it when every row of the history carries its own size. */ size?: PlanSize }): Promise<{ set: ProfileSet; basis: ProfileBasis } | undefined> {
  let history: HistoryRow[];
  try { history = await completedHistory(deps.store, input.orgId, input.project, input.path); } catch { return undefined; }
  if (history.length < ESTIMATE_MIN_SAMPLES) return undefined;
  // Every row names the size of its own plan: the later stages are scaled to the new plan's. One row without a size leaves the whole history unscaled (never a mix of scaled and unscaled tasks).
  const sized = input.size !== undefined && history.every((row) => row.size !== undefined);
  const stages = Object.fromEntries(CALL_STAGES.map((stage: CallStage): [CallStage, StageProfile] => {
    const scalable = sized && !PLANNING_CALL_STAGES.includes(stage);
    // A task's tokens per budgeted call of its own size, so a big plan's tokens never stand in for a small plan's; the driver is that stage's static call budget at the size.
    const drive = (size: PlanSize | undefined): number => (scalable && size !== undefined ? stageDriverCalls(input.path, stage, size) : 0);
    const rows = history.map((row) => { const tokens = row.tokens[stage] ?? ZERO, driver = drive(row.size); return { tokens, driver, rate: driver > 0 ? weight(tokens) / driver : weight(tokens) }; }).sort((a, b) => a.rate - b.rate);
    const pick = (percent: number): TokenProfile => { const row = rows[rankOf(rows.length, percent)]!; const want = drive(input.size ?? SMALLEST_PLAN); return row.driver > 0 && want > 0 ? scaleProfile(row.tokens, want / row.driver) : row.tokens; };
    return [stage, { typical: pick(50), upTo: pick(90) }];
  })) as unknown as ProfileSet;
  return { set: stages, basis: { kind: "history", samples: history.length, newestSampleAt: history[0]!.endedAt } };
}
