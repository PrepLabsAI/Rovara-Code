// Estimate versus actual, per finished task (PRICING-REVIEW-1202 section 4.5, finding E9). One additive ESTIMATE_ACTUAL row per task keeps what the person was told (the Start quote and the plan's estimate)
// next to what the task really cost (the cost ledger's total and the sum of the gateway's per-call receipts), by provider and model, so a weekly report can say how far off the estimates are. It changes
// nothing a person sees and feeds no estimate: RUN_COST and RUN_USAGE are untouched (RUN_USAGE is a strict v1 row, so no field is added to it; an older reader would drop the row).
import { INDEX_EXPIRY_ATTRIBUTE, chargeValue, companyScoped, parseChargeReceiptV1, when, type DocumentStore, type JsonValue, type StoredDocument } from "@agentx/contracts";
import { z } from "zod";
import { costPartition, taskCostFromTotal } from "./ledger.js";
import { runUsageKey } from "./run-usage.js";
import { estimatePathOf } from "./estimate.js";

const natural = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const text = z.string().min(1).max(512);
const field = <T extends z.ZodType>(value: T) => z.discriminatedUnion("state", [z.object({ state: z.literal("available"), value }).strict(), z.object({ state: z.literal("unavailable") }).strict()]);
const modelRow = z.object({ provider: text, modelId: text, receiptsMicros: natural, charges: natural, estimatedCharges: natural }).strict();
export const EstimateActualV1Schema = z.object({
  version: z.literal(1), companyId: z.string().regex(/^org_[0-9a-z]{20}$/u), project: z.string().min(1).max(63), taskId: text, path: z.enum(["QUICK", "FULL", "TASK", "AGENT"]),
  outcome: z.enum(["completed", "failed", "cancelled", "cap_stopped"]),
  /**
   * What Start said: "typical" is the median and "up to" the high figure the person was shown. `upToPercentile` says which percentile that figure was: owner decision 2026-12-02 is p90, but the range shown today is
   * the project's 80th percentile (or the default), so it is recorded as 80 and becomes 90 when the estimate service ships. Never relabelled: the row says what was actually shown.
   */
  start: field(z.object({ typicalMicros: natural, upToMicros: natural, upToPercentile: z.union([z.literal(80), z.literal(90)]), basis: z.enum(["default", "history", "unavailable"]) }).strict()),
  /** What the plan said (the task's own run estimate, a whole-task figure). */
  plan: field(z.object({ typicalMicros: natural, upToMicros: natural, upToPercentile: z.union([z.literal(80), z.literal(90)]), runLimitMicros: natural, basis: z.enum(["default", "history"]) }).strict()),
  /** `totalMicros`: the task ledger's total, the figure the task page shows (unavailable when not in dollars). `receiptsMicros`: the sum of the gateway's receipts for the task's calls. */
  actual: z.object({ totalMicros: field(natural), receiptsMicros: natural, charges: natural, estimatedCharges: natural, estimatedMicros: natural, legacyEntries: natural }).strict(),
  models: z.array(modelRow).max(20),
  provider: z.string().max(512).nullable(), modelId: z.string().max(512).nullable(),
  endedAt: z.iso.datetime(), revision: natural.positive(),
}).strict();
export type EstimateActualV1 = z.infer<typeof EstimateActualV1Schema>;

export const ESTIMATE_ACTUAL_ENTITY = "ESTIMATE_ACTUAL";
/** The percentile of the "up to" figure Start and the plan show today (core/cost/estimate.ts: p80). The estimate service moves it to 90 (owner decision 2026-12-02). */
const SHOWN_UP_TO_PERCENTILE = 80;
const KEPT_SECONDS = 365 * 86_400;
const PAGE = 200;
const PAGES = 10;
export const estimateActualKey = (companyId: string, project: string, taskId: string) => ({ pk: companyScoped(companyId, `${ESTIMATE_ACTUAL_ENTITY}#${project}`), sk: taskId });

const micros = (usd: unknown): number | undefined => (typeof usd === "number" && Number.isFinite(usd) && usd >= 0 && Number.isSafeInteger(Math.round(usd * 1e6)) ? Math.round(usd * 1e6) : undefined);

/** One receipt into the task's sums and its model's sums (an unreadable one is left out). */
function addReceipt(out: Receipts, byModel: Map<string, z.infer<typeof modelRow>>, receipt: ReturnType<typeof parseChargeReceiptV1>): void {
  if (receipt === undefined) return;
  const amount = chargeValue(receipt.amountMicros) ?? 0, estimated = receipt.status !== "final";
  out.receiptsMicros += amount; out.charges++;
  if (estimated) { out.estimatedCharges++; out.estimatedMicros += amount; }
  const key = JSON.stringify([receipt.model.provider, receipt.model.modelId]);
  const entry = byModel.get(key) ?? { provider: receipt.model.provider, modelId: receipt.model.modelId, receiptsMicros: 0, charges: 0, estimatedCharges: 0 };
  entry.receiptsMicros += amount; entry.charges++; if (estimated) entry.estimatedCharges++;
  byModel.set(key, entry);
}

interface Receipts { receiptsMicros: number; charges: number; estimatedCharges: number; estimatedMicros: number; models: Array<z.infer<typeof modelRow>> }
/** The task's per-call receipt rows, summed and grouped by model. Throws when there are more rows than the bound (a partial sum would be a wrong measure). */
async function readReceipts(store: Pick<DocumentStore, "query">, companyId: string, taskId: string): Promise<Receipts> {
  const out: Receipts = { receiptsMicros: 0, charges: 0, estimatedCharges: 0, estimatedMicros: 0, models: [] };
  const byModel = new Map<string, z.infer<typeof modelRow>>();
  let cursor: string | undefined;
  for (let page = 0; page < PAGES; page++) {
    const result = await store.query({ pk: costPartition(companyId, taskId), sk: { op: "beginsWith", prefix: "ENTRY#usage-charge:" }, limit: PAGE, ...(cursor === undefined ? {} : { cursor }) });
    for (const row of result.items) addReceipt(out, byModel, parseChargeReceiptV1(row["receipt"]));
    cursor = result.cursor;
    if (cursor === undefined) break;
  }
  if (cursor !== undefined) throw new Error("estimate actual exceeds read bound");
  out.models = [...byModel.values()].sort((a, b) => b.receiptsMicros - a.receiptsMicros || a.provider.localeCompare(b.provider) || a.modelId.localeCompare(b.modelId)).slice(0, 20);
  return out;
}

/** How the task ended, from its RUN_USAGE label (undefined until the close has labelled it). */
function outcomeOf(usage: { [key: string]: unknown } | undefined): EstimateActualV1["outcome"] | undefined {
  const outcome = (usage?.["sample"] as { outcome?: unknown } | undefined)?.outcome;
  return outcome === "completed" || outcome === "failed" || outcome === "cancelled" || outcome === "cap_stopped" ? outcome : undefined;
}
type Start = EstimateActualV1["start"];
type Plan = EstimateActualV1["plan"];
/** What the Start quote said (`task.usageStartQuote`: a range in micros and its basis), or unavailable. */
function startOf(value: unknown): Start {
  const quote = value as { range?: { state?: string; value?: { lowMicros?: number; highMicros?: number } }; basis?: string } | undefined;
  const range = quote?.range?.state === "available" ? quote.range.value : undefined;
  if (range === undefined || !Number.isSafeInteger(range.lowMicros) || !Number.isSafeInteger(range.highMicros)) return { state: "unavailable" };
  return { state: "available", value: { typicalMicros: range.lowMicros!, upToMicros: range.highMicros!, upToPercentile: SHOWN_UP_TO_PERCENTILE, basis: quote?.basis === "history" ? "history" : quote?.basis === "default" ? "default" : "unavailable" } };
}
/** What the plan said (`task.runEstimate`, whole-task dollars), or unavailable. */
function planOf(value: unknown): Plan {
  const run = value as { lowUsd?: unknown; highUsd?: unknown; runLimitUsd?: unknown; basis?: unknown } | undefined;
  const [typical, upTo, limit] = [micros(run?.lowUsd), micros(run?.highUsd), micros(run?.runLimitUsd)];
  if (typical === undefined || upTo === undefined || limit === undefined) return { state: "unavailable" };
  return { state: "available", value: { typicalMicros: typical, upToMicros: upTo, upToPercentile: SHOWN_UP_TO_PERCENTILE, runLimitMicros: limit, basis: run?.basis === "history" ? "history" : "default" } };
}

/**
 * Writes (or revises) the task's estimate-versus-actual row from what is stored now: the task row (its Start quote and plan estimate), the RUN_USAGE label of how it ended, the task ledger's total and the receipts.
 * "skipped": a task with a purpose (never teaches an estimate), a task whose end is not labelled yet, or one that is not this company's; "unchanged": nothing new to say. Callers treat a throw as best effort.
 */
export async function recordEstimateActual(deps: { store: DocumentStore }, input: { companyId: string; taskId: string; endedAt: string }): Promise<"recorded" | "unchanged" | "skipped"> {
  const task = await deps.store.get({ pk: `DEVTASK#${input.taskId}`, sk: "META" });
  const project = task?.["project"];
  if (task === undefined || task["companyId"] !== input.companyId || typeof project !== "string" || task["purpose"] !== undefined) return "skipped";
  const outcome = outcomeOf(await deps.store.get(runUsageKey(input.companyId, project, input.taskId)));
  if (outcome === undefined) return "skipped";
  const workflow = task["workflow"] as { path?: string } | undefined;
  const total = taskCostFromTotal(input.taskId, await deps.store.get({ pk: costPartition(input.companyId, input.taskId), sk: "TOTAL" }));
  const receipts = await readReceipts(deps.store, input.companyId, input.taskId);
  const lead = receipts.models[0];
  const key = estimateActualKey(input.companyId, project, input.taskId);
  const prior = await deps.store.get(key);
  const previous = EstimateActualV1Schema.safeParse(prior?.["row"]);
  const row: EstimateActualV1 = {
    version: 1, companyId: input.companyId, project, taskId: input.taskId, path: estimatePathOf({ ...(workflow === undefined ? {} : { workflow }) }), outcome,
    start: startOf(task["usageStartQuote"]), plan: planOf(task["runEstimate"]),
    actual: {
      totalMicros: total.currency === undefined || total.currency === "USD" ? { state: "available", value: total.micros } : { state: "unavailable" },
      receiptsMicros: receipts.receiptsMicros, charges: receipts.charges, estimatedCharges: receipts.estimatedCharges, estimatedMicros: receipts.estimatedMicros,
      legacyEntries: total.legacyUnknownEntries ?? Math.max(0, total.entries - receipts.charges),
    },
    models: receipts.models, provider: lead?.provider ?? null, modelId: lead?.modelId ?? null,
    endedAt: previous.success ? previous.data.endedAt : input.endedAt, revision: previous.success ? previous.data.revision + 1 : 1,
  };
  return writeRow(deps.store, key, prior, previous.success ? previous.data : undefined, row);
}

/** Writes the row when it says something new (revision + 1, conditioned on the row read), else leaves it. */
async function writeRow(store: DocumentStore, key: { pk: string; sk: string }, prior: StoredDocument | undefined, previous: EstimateActualV1 | undefined, row: EstimateActualV1): Promise<"recorded" | "unchanged"> {
  const parsed = EstimateActualV1Schema.parse(row);
  if (previous !== undefined && JSON.stringify({ ...previous, revision: 0 }) === JSON.stringify({ ...parsed, revision: 0 })) return "unchanged";
  const written = await store.put({
    item: { ...key, entityType: ESTIMATE_ACTUAL_ENTITY, companyId: parsed.companyId, project: parsed.project, revision: parsed.revision, endedAt: parsed.endedAt, row: JSON.parse(JSON.stringify(parsed)) as JsonValue, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(Date.parse(parsed.endedAt) / 1000) + KEPT_SECONDS },
    condition: prior === undefined ? when.absent() : when.eq("revision", prior["revision"] ?? 0),
  });
  if (!written.applied) throw new Error("estimate actual changed while recording");
  return "recorded";
}

// ---- the weekly report

export interface AccuracyGroup {
  provider: string; modelId: string; tasks: number; completed: number;
  /** Median of |actual - typical| / actual (typical: the median) over completed tasks with a Start estimate and a cost above zero; null when there are none. */
  medianAbsErrorRatio: number | null;
  /** Of completed tasks with a Start estimate: the share whose actual was above its "up to". */
  shareAboveUpTo: number | null;
  /** Of tasks with a Start estimate: the share a limit stopped while still below their "up to" (the limit was lower than the quote). */
  shareStoppedBelowUpTo: number | null;
  /** Of all receipts: the share marked estimated (not final). */
  shareChargesEstimated: number | null;
  /** Of tasks with no pre-receipt entries and some receipt: the share whose ledger total equals the sum of their receipts to the micro; and the largest gap. */
  shareTotalEqualsReceipts: number | null; maxTotalReceiptGapMicros: number;
  /** The percentile the "up to" figures of this group's Start estimates were (80 today, 90 from the estimate service): one number, "mixed" when a week spans the change, null with no estimates. */
  upToPercentile: 80 | 90 | "mixed" | null;
}

const percentileOf = (quoted: readonly EstimateActualV1[]): 80 | 90 | "mixed" | null => {
  const seen = new Set(quoted.flatMap((r) => (r.start.state === "available" ? [r.start.value.upToPercentile] : [])));
  return seen.size === 0 ? null : seen.size > 1 ? "mixed" : [...seen][0]!;
};
const ratio = (n: number, d: number): number | null => (d === 0 ? null : n / d);
const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** Groups rows by the provider and model that earned most of each task's receipts ("unknown" when a task has none) and works out the accuracy measures. Pure. */
export function summarizeEstimateAccuracy(rows: readonly EstimateActualV1[]): { groups: AccuracyGroup[]; total: AccuracyGroup } {
  const grouped = new Map<string, EstimateActualV1[]>();
  for (const row of rows) { const k = JSON.stringify([row.provider ?? "unknown", row.modelId ?? "unknown"]); grouped.set(k, [...(grouped.get(k) ?? []), row]); }
  const measure = (provider: string, modelId: string, set: readonly EstimateActualV1[]): AccuracyGroup => {
    const quoted = set.filter((r) => r.start.state === "available");
    const completed = quoted.filter((r) => r.outcome === "completed");
    const errors: number[] = []; let above = 0;
    for (const r of completed) {
      if (r.start.state !== "available" || r.actual.totalMicros.state !== "available") continue;
      const actual = r.actual.totalMicros.value;
      if (actual > r.start.value.upToMicros) above++;
      if (actual > 0) errors.push(Math.abs(actual - r.start.value.typicalMicros) / actual);
    }
    const stopped = quoted.filter((r) => r.outcome === "cap_stopped" && r.start.state === "available" && r.actual.totalMicros.state === "available" && r.actual.totalMicros.value < r.start.value.upToMicros);
    const charges = set.reduce((n, r) => n + r.actual.charges, 0), estimated = set.reduce((n, r) => n + r.actual.estimatedCharges, 0);
    const comparable = set.filter((r) => r.actual.legacyEntries === 0 && r.actual.charges > 0 && r.actual.totalMicros.state === "available");
    const gaps = comparable.map((r) => Math.abs((r.actual.totalMicros.state === "available" ? r.actual.totalMicros.value : 0) - r.actual.receiptsMicros));
    return {
      provider, modelId, tasks: set.length, completed: set.filter((r) => r.outcome === "completed").length,
      medianAbsErrorRatio: median(errors), shareAboveUpTo: ratio(above, completed.filter((r) => r.actual.totalMicros.state === "available").length),
      shareStoppedBelowUpTo: ratio(stopped.length, quoted.length), shareChargesEstimated: ratio(estimated, charges),
      shareTotalEqualsReceipts: ratio(gaps.filter((g) => g === 0).length, comparable.length), maxTotalReceiptGapMicros: Math.max(0, ...gaps),
      upToPercentile: percentileOf(quoted),
    };
  };
  const groups = [...grouped.entries()].map(([k, set]) => { const [provider, modelId] = JSON.parse(k) as [string, string]; return measure(provider, modelId, set); })
    .sort((a, b) => b.tasks - a.tasks || a.provider.localeCompare(b.provider) || a.modelId.localeCompare(b.modelId));
  return { groups, total: measure("all", "all", rows) };
}
