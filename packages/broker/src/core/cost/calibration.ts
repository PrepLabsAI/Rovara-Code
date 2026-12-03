// Calibration: the project's own token history replaces the default profiles (pricing review 2026-12-02, section 4.2 step 3, PR 11, owner decision 8: fresh from ship day, nothing back-filled from old dollar totals).
//
// Source: the RUN_COST rows of one project, agent and path, newest first. A row feeds calibration only when it is a COMPLETED task (merged, never cancelled or abandoned: E7) whose per-stage tokens were read from the
// gateway's own receipts, every one of them final (`recordRunCost` writes `stageTokens` only then; `stage-tokens.ts`). Rows written before this shipped carry no tokens, so they feed nothing: calibration starts fresh.
// With `ESTIMATE_MIN_SAMPLES` or more of the newest `ESTIMATE_HISTORY_SIZE`, each call stage's profile is the project's median task (typical) and 90th-percentile task (up to) for that stage. The profile is a real task's own
// tokens (the task at that rank, ranked by what its tokens cost at a reference price), never a mix of classes taken from different tasks. Tokens carry over a model change, so the estimate follows the model at once;
// a per-model correction factor is not built yet.
import { ESTIMATE_HISTORY_SIZE, ESTIMATE_MIN_SAMPLES, ROVARA_CODE_AGENT_ID, runCostKey, type DocumentStore, type OrgId } from "@agentx/contracts";
import { readStageTokens, type StageTokens } from "./stage-tokens.js";
import { CALL_STAGES, type CallStage, type ProfilePath, type ProfileSet, type StageProfile, type TokenProfile } from "./token-profile.js";
import type { ProfileBasis } from "./estimate-service.js";

const ZERO: TokenProfile = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
/** Relative cost of a token class at a reference price (Sonnet's list price, doubled to stay whole): only the ORDER of tasks matters here, never a dollar figure. */
const weight = (t: TokenProfile): number => t.input * 20 + t.output * 100 + t.cacheRead * 2 + t.cacheWrite * 25;
const SCAN_PAGE = 100;
const SCAN_PAGES = 5;

/** The `percent`th percentile by nearest rank: the `ceil(percent x n / 100)`-th smallest. */
const rankOf = (n: number, percent: number): number => Math.min(n, Math.max(1, Math.ceil((percent * n) / 100))) - 1;

interface HistoryRow { endedAt: string; tokens: StageTokens }

/** One stored RUN_COST row as a calibration sample: a completed task with its receipt-backed tokens, else nothing. */
function sampleOf(item: Record<string, unknown>): HistoryRow | undefined {
  const tokens = item["completed"] === true ? readStageTokens(item["stageTokens"]) : undefined;
  return tokens === undefined || typeof item["endedAt"] !== "string" || Object.keys(tokens).length === 0 ? undefined : { endedAt: item["endedAt"], tokens };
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
export async function calibratedProfiles(deps: { store: Pick<DocumentStore, "query"> }, input: { orgId: OrgId; project: string; path: ProfilePath }): Promise<{ set: ProfileSet; basis: ProfileBasis } | undefined> {
  let history: HistoryRow[];
  try { history = await completedHistory(deps.store, input.orgId, input.project, input.path); } catch { return undefined; }
  if (history.length < ESTIMATE_MIN_SAMPLES) return undefined;
  const stages = Object.fromEntries(CALL_STAGES.map((stage: CallStage): [CallStage, StageProfile] => {
    const ranked = history.map((row) => row.tokens[stage] ?? ZERO).sort((a, b) => weight(a) - weight(b));
    return [stage, { typical: ranked[rankOf(ranked.length, 50)]!, upTo: ranked[rankOf(ranked.length, 90)]! }];
  })) as unknown as ProfileSet;
  return { set: stages, basis: { kind: "history", samples: history.length, newestSampleAt: history[0]!.endedAt } };
}
