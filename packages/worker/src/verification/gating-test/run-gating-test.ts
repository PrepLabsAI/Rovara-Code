// One invocation of the gating test: for each model (cheapest first) skip it when its version, the reviewer request and the cases are all unchanged since its last result, else measure it inside the caps,
// write its ratings through the RatingsWriter, and at the end write ONE audit record for the run. It runs offline on a schedule on Rovara's own account, never per customer task.
import { Budget, type GatingCaps } from "./budget.js";
import { measureModel, fingerprintOf, type GatingLog, type ModelUnderTest, type ReviewCaller } from "./measure.js";
import { GATING_JOBS, type GatingCase } from "./cases.js";
import type { AuditWriter, RatingsWriter, RunAuditRecord } from "./ratings.js";

export type GatingTrigger = RunAuditRecord["trigger"];

export interface GatingRunInput {
  runId: string;
  trigger: GatingTrigger;
  models: readonly ModelUnderTest[];
  cases: readonly GatingCase[];
  casesDigest: string;
  requestDigest: string;
  caller: ReviewCaller;
  ratings: RatingsWriter;
  audit: AuditWriter;
  caps: GatingCaps;
  log: GatingLog;
  now: () => Date;
  /** The new-model trigger: only a model with no result at all is measured (a changed version of a known model waits for the weekly run). */
  onlyUnmeasured?: boolean;
}

type ModelRecord = RunAuditRecord["models"][number];

/** Whether the model's last results already stand for this version, request and cases (every job has one at this fingerprint). */
async function isUnchanged(input: GatingRunInput, model: ModelUnderTest): Promise<boolean> {
  const fingerprint = fingerprintOf(model, input.requestDigest, input.casesDigest);
  const last = await input.ratings.latest(model.name);
  return GATING_JOBS.every((job) => last.some((rating) => rating.job === job && rating.fingerprint === fingerprint));
}

const cheapestFirst = (models: readonly ModelUnderTest[]): ModelUnderTest[] => [...models].sort((a, b) => a.inputUsdPerMillion + a.outputUsdPerMillion - (b.inputUsdPerMillion + b.outputUsdPerMillion) || (a.name < b.name ? -1 : 1));

export async function runGatingTest(input: GatingRunInput): Promise<RunAuditRecord> {
  const startedAt = input.now();
  const budget = new Budget(input.caps, await input.audit.spentOnDay(startedAt.toISOString().slice(0, 10)));
  input.log({ event: "run_started", runId: input.runId, trigger: input.trigger, models: input.models.length });
  const records: ModelRecord[] = [];
  let runOrDayCapped = false;
  for (const model of cheapestFirst(input.models)) {
    if (await isUnchanged(input, model)) { input.log({ event: "model_skipped", model: model.name, reason: "unchanged" }); records.push({ model: model.name, outcome: "skipped_unchanged", calls: 0, costMicros: 0 }); continue; }
    if (input.onlyUnmeasured === true && (await input.ratings.latest(model.name)).length > 0) { input.log({ event: "model_skipped", model: model.name, reason: "already_measured" }); records.push({ model: model.name, outcome: "skipped_unchanged", calls: 0, costMicros: 0 }); continue; }
    if (runOrDayCapped) { records.push({ model: model.name, outcome: "capped", calls: 0, costMicros: 0 }); continue; }
    const measured = await measureModel({ model, cases: input.cases, caller: input.caller, budget: budget.forModel(), log: input.log, identity: { runId: input.runId, measuredAt: input.now().toISOString(), requestDigest: input.requestDigest, casesDigest: input.casesDigest } });
    if (measured.status === "rated") await input.ratings.write(measured.ratings);
    records.push({ model: model.name, outcome: measured.status === "rated" ? "rated" : measured.status, calls: measured.calls, costMicros: measured.costMicros });
    // A model stopped by the run's or the day's cap leaves nothing for the models after it; one stopped by its own cap does not.
    if (measured.status === "capped" && measured.cap !== "model") runOrDayCapped = true;
  }
  const record: RunAuditRecord = {
    runId: input.runId, startedAt: startedAt.toISOString(), endedAt: input.now().toISOString(), trigger: input.trigger, models: records, totalCostMicros: budget.runSpent,
    caps: { ...input.caps }, requestDigest: input.requestDigest, casesDigest: input.casesDigest,
  };
  await input.audit.append(record);
  input.log({ event: "run_ended", runId: input.runId, costMicros: budget.runSpent });
  return record;
}
