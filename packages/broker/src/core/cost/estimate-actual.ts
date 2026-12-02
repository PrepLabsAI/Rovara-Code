// Estimate versus actual, per finished task (PRICING-REVIEW-1202 section 4.5, finding E9). One additive ESTIMATE_ACTUAL row per task keeps what the person was told (the Start quote and the plan's estimate)
// next to what the task really cost (the cost ledger's total and the sum of the gateway's per-call receipts), by provider and model, so a weekly report can say how far off the estimates are. It changes
// nothing a person sees and feeds no estimate: RUN_COST and RUN_USAGE are untouched (RUN_USAGE is a strict v1 row, so no field is added to it; an older reader would drop the row).
import { INDEX_EXPIRY_ATTRIBUTE, chargeValue, companyScoped, parseChargeReceiptV1, when, type DocumentStore, type JsonValue } from "@agentx/contracts";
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
  /** What Start said: today's range is the median (low, "typical") to the 80th percentile (high, "up to") of the project's last tasks, or the default. */
  start: field(z.object({ lowMicros: natural, highMicros: natural, basis: z.enum(["default", "history", "unavailable"]) }).strict()),
  /** What the plan said (the task's own run estimate, a whole-task figure). */
  plan: field(z.object({ lowMicros: natural, highMicros: natural, runLimitMicros: natural, basis: z.enum(["default", "history"]) }).strict()),
  /** `totalMicros`: the task ledger's total, the figure the task page shows (unavailable when not in dollars). `receiptsMicros`: the sum of the gateway's receipts for the task's calls. */
  actual: z.object({ totalMicros: field(natural), receiptsMicros: natural, charges: natural, estimatedCharges: natural, estimatedMicros: natural, legacyEntries: natural }).strict(),
  models: z.array(modelRow).max(20),
  provider: z.string().max(512).nullable(), modelId: z.string().max(512).nullable(),
  endedAt: z.iso.datetime(), revision: natural.positive(),
}).strict();
export type EstimateActualV1 = z.infer<typeof EstimateActualV1Schema>;

export const ESTIMATE_ACTUAL_ENTITY = "ESTIMATE_ACTUAL";
const KEPT_SECONDS = 365 * 86_400;
const PAGE = 200;
const PAGES = 10;
export const estimateActualKey = (companyId: string, project: string, taskId: string) => ({ pk: companyScoped(companyId, `${ESTIMATE_ACTUAL_ENTITY}#${project}`), sk: taskId });

const micros = (usd: unknown): number | undefined => (typeof usd === "number" && Number.isFinite(usd) && usd >= 0 && Number.isSafeInteger(Math.round(usd * 1e6)) ? Math.round(usd * 1e6) : undefined);

interface Receipts { receiptsMicros: number; charges: number; estimatedCharges: number; estimatedMicros: number; models: Array<z.infer<typeof modelRow>> }
/** The task's per-call receipt rows, summed and grouped by model. Throws when there are more rows than the bound (a partial sum would be a wrong measure). */
async function readReceipts(store: Pick<DocumentStore, "query">, companyId: string, taskId: string): Promise<Receipts> {
  const out: Receipts = { receiptsMicros: 0, charges: 0, estimatedCharges: 0, estimatedMicros: 0, models: [] };
  const byModel = new Map<string, z.infer<typeof modelRow>>();
  let cursor: string | undefined;
  for (let page = 0; page < PAGES; page++) {
    const result = await store.query({ pk: costPartition(companyId, taskId), sk: { op: "beginsWith", prefix: "ENTRY#usage-charge:" }, limit: PAGE, ...(cursor === undefined ? {} : { cursor }) });
    for (const row of result.items) {
      const receipt = parseChargeReceiptV1(row["receipt"]);
      if (receipt === undefined) continue;
      const amount = chargeValue(receipt.amountMicros) ?? 0, estimated = receipt.status !== "final";
      out.receiptsMicros += amount; out.charges++;
      if (estimated) { out.estimatedCharges++; out.estimatedMicros += amount; }
      const key = JSON.stringify([receipt.model.provider, receipt.model.modelId]);
      const entry = byModel.get(key) ?? { provider: receipt.model.provider, modelId: receipt.model.modelId, receiptsMicros: 0, charges: 0, estimatedCharges: 0 };
      entry.receiptsMicros += amount; entry.charges++; if (estimated) entry.estimatedCharges++;
      byModel.set(key, entry);
    }
    cursor = result.cursor;
    if (cursor === undefined) break;
  }
  if (cursor !== undefined) throw new Error("estimate actual exceeds read bound");
  out.models = [...byModel.values()].sort((a, b) => b.receiptsMicros - a.receiptsMicros || a.provider.localeCompare(b.provider) || a.modelId.localeCompare(b.modelId)).slice(0, 20);
  return out;
}

/**
 * Writes (or revises) the task's estimate-versus-actual row from what is stored now: the task row (its Start quote and plan estimate), the RUN_USAGE label of how it ended, the task ledger's total and the receipts.
 * "skipped": a task with a purpose (never teaches an estimate), a task whose end is not labelled yet, or one that is not this company's; "unchanged": nothing new to say. Callers treat a throw as best effort.
 */
export async function recordEstimateActual(deps: { store: DocumentStore }, input: { companyId: string; taskId: string; endedAt: string }): Promise<"recorded" | "unchanged" | "skipped"> {
  const task = await deps.store.get({ pk: `DEVTASK#${input.taskId}`, sk: "META" });
  const project = task?.["project"];
  if (task === undefined || task["companyId"] !== input.companyId || typeof project !== "string" || task["purpose"] !== undefined) return "skipped";
  const usage = await deps.store.get(runUsageKey(input.companyId, project, input.taskId));
  const outcome = (usage?.["sample"] as { outcome?: unknown } | undefined)?.outcome;
  if (outcome !== "completed" && outcome !== "failed" && outcome !== "cancelled" && outcome !== "cap_stopped") return "skipped";
  const workflow = task["workflow"] as { path?: string } | undefined;
  const quote = (task["usageStartQuote"] as { range?: { state?: string; value?: { lowMicros?: number; highMicros?: number } }; basis?: string } | undefined);
  const range = quote?.range?.state === "available" ? quote.range.value : undefined;
  const run = task["runEstimate"] as { lowUsd?: unknown; highUsd?: unknown; runLimitUsd?: unknown; basis?: unknown } | undefined;
  const [planLow, planHigh, planLimit] = [micros(run?.lowUsd), micros(run?.highUsd), micros(run?.runLimitUsd)];
  const total = taskCostFromTotal(input.taskId, await deps.store.get({ pk: costPartition(input.companyId, input.taskId), sk: "TOTAL" }));
  const receipts = await readReceipts(deps.store, input.companyId, input.taskId);
  const lead = receipts.models[0];
  const key = estimateActualKey(input.companyId, project, input.taskId);
  const prior = await deps.store.get(key);
  const previous = EstimateActualV1Schema.safeParse(prior?.["row"]);
  const row: EstimateActualV1 = {
    version: 1, companyId: input.companyId, project, taskId: input.taskId, path: estimatePathOf({ ...(workflow === undefined ? {} : { workflow }) }), outcome,
    start: range !== undefined && Number.isSafeInteger(range.lowMicros) && Number.isSafeInteger(range.highMicros) ? { state: "available", value: { lowMicros: range.lowMicros!, highMicros: range.highMicros!, basis: quote?.basis === "history" ? "history" : quote?.basis === "default" ? "default" : "unavailable" } } : { state: "unavailable" },
    plan: planLow !== undefined && planHigh !== undefined && planLimit !== undefined ? { state: "available", value: { lowMicros: planLow, highMicros: planHigh, runLimitMicros: planLimit, basis: run?.basis === "history" ? "history" : "default" } } : { state: "unavailable" },
    actual: {
      totalMicros: total.currency === undefined || total.currency === "USD" ? { state: "available", value: total.micros } : { state: "unavailable" },
      receiptsMicros: receipts.receiptsMicros, charges: receipts.charges, estimatedCharges: receipts.estimatedCharges, estimatedMicros: receipts.estimatedMicros,
      legacyEntries: total.legacyUnknownEntries ?? Math.max(0, total.entries - receipts.charges),
    },
    models: receipts.models, provider: lead?.provider ?? null, modelId: lead?.modelId ?? null,
    endedAt: previous.success ? previous.data.endedAt : input.endedAt, revision: previous.success ? previous.data.revision + 1 : 1,
  };
  const parsed = EstimateActualV1Schema.parse(row);
  if (previous.success && JSON.stringify({ ...previous.data, revision: 0 }) === JSON.stringify({ ...parsed, revision: 0 })) return "unchanged";
  const written = await deps.store.put({
    item: { ...key, entityType: ESTIMATE_ACTUAL_ENTITY, companyId: input.companyId, project, revision: parsed.revision, endedAt: parsed.endedAt, row: JSON.parse(JSON.stringify(parsed)) as JsonValue, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(Date.parse(parsed.endedAt) / 1000) + KEPT_SECONDS },
    condition: prior === undefined ? when.absent() : when.eq("revision", prior["revision"] ?? 0),
  });
  if (!written.applied) throw new Error("estimate actual changed while recording");
  return "recorded";
}

// ---- the weekly report

export interface AccuracyGroup {
  provider: string; modelId: string; tasks: number; completed: number;
  /** Median of |actual - typical| / actual over completed tasks with a Start estimate and a cost above zero; null when there are none. */
  medianAbsErrorRatio: number | null;
  /** Of completed tasks with a Start estimate: the share whose actual was above its "up to". */
  shareAboveUpTo: number | null;
  /** Of tasks with a Start estimate: the share a limit stopped while still below their "up to" (the limit was lower than the quote). */
  shareStoppedBelowUpTo: number | null;
  /** Of all receipts: the share marked estimated (not final). */
  shareChargesEstimated: number | null;
  /** Of tasks with no pre-receipt entries and some receipt: the share whose ledger total equals the sum of their receipts to the micro; and the largest gap. */
  shareTotalEqualsReceipts: number | null; maxTotalReceiptGapMicros: number;
}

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
      if (actual > r.start.value.highMicros) above++;
      if (actual > 0) errors.push(Math.abs(actual - r.start.value.lowMicros) / actual);
    }
    const stopped = quoted.filter((r) => r.outcome === "cap_stopped" && r.start.state === "available" && r.actual.totalMicros.state === "available" && r.actual.totalMicros.value < r.start.value.highMicros);
    const charges = set.reduce((n, r) => n + r.actual.charges, 0), estimated = set.reduce((n, r) => n + r.actual.estimatedCharges, 0);
    const comparable = set.filter((r) => r.actual.legacyEntries === 0 && r.actual.charges > 0 && r.actual.totalMicros.state === "available");
    const gaps = comparable.map((r) => Math.abs((r.actual.totalMicros.state === "available" ? r.actual.totalMicros.value : 0) - r.actual.receiptsMicros));
    return {
      provider, modelId, tasks: set.length, completed: set.filter((r) => r.outcome === "completed").length,
      medianAbsErrorRatio: median(errors), shareAboveUpTo: ratio(above, completed.filter((r) => r.actual.totalMicros.state === "available").length),
      shareStoppedBelowUpTo: ratio(stopped.length, quoted.length), shareChargesEstimated: ratio(estimated, charges),
      shareTotalEqualsReceipts: ratio(gaps.filter((g) => g === 0).length, comparable.length), maxTotalReceiptGapMicros: Math.max(0, ...gaps),
    };
  };
  const groups = [...grouped.entries()].map(([k, set]) => { const [provider, modelId] = JSON.parse(k) as [string, string]; return measure(provider, modelId, set); })
    .sort((a, b) => b.tasks - a.tasks || a.provider.localeCompare(b.provider) || a.modelId.localeCompare(b.modelId));
  return { groups, total: measure("all", "all", rows) };
}
