import { RunUsageCallSchema, type RunUsageCallV1, type JsonValue } from "@agentx/contracts";
// The actual cost of a task (lane L6b, inventory B9): what the model calls it made cost, from the Metering seam. Code prices tokens times a price table (Cloud reads the proxy keys' spend); the ledger is the
// part both need: it records each usage once, keeps the task's running total, and says plainly when a call could not be priced. It decides nothing: no limit, no pause. Whether a run may go on is the Admission seam's.
//
// Layout, in the task's own company-scoped partition:
//   `ORG#<c>#COST#<taskId>` / `ENTRY#<entryId>`   one per recorded usage (tokens, the cost the adapter charged, or no cost); written once, so a usage told twice counts once whatever the adapter does
//   `ORG#<c>#COST#<taskId>` / `TOTAL`             the running total, changed in the same transaction as the entry that changed it
//   `ORG#<c>#COST_DAY` / `DAY#<yyyy-mm-dd>`        the company's spend on one UTC day (the day the usage was recorded), changed in the same transaction: dollars in `usdMicros`, and a count of
//                                                  the entries it could not add (`uncountedEntries`: no price, or another currency), so a reader holding a daily cap knows the figure is a floor
import { INDEX_EXPIRY_ATTRIBUTE, companyScoped, when, type ApplyChargeResult, type Cost, type DocumentKey, type DocumentStore, type MeterEntry, type MeterResult, type Metering, type ModelUsage, type StoredDocument, type TransactItem, type UpdateOp } from "@agentx/contracts";

import { applyChargeReceipt } from "./charge-ledger.js";

/** What a model call of unknown cost holds (an Ask, a diagnosis, a second review on an unpriced model) and counts for on the company's day when it is booked with no price: never nothing, so a full day refuses it. */
export const UNKNOWN_CALL_HOLD_MICROS = 1_000_000;

export const ENTRY_KEPT_SECONDS = 400 * 86_400;

/**
 * Calls counted on the day's load at the unknown-call hold: only on a ledger that keeps holds, only a call with no price at all (another currency stays "uncounted"), and only a REAL call: one that sent tokens, or one
 * known to have started with its usage missing. A marker (a lost run's unknown tail, the gateway-record marker: no tokens, no missing calls) stands for spend that is counted elsewhere, so it is left as it was.
 */
const heldUnknownCalls = (keepsHolds: boolean, cost: Cost | null, calls: number, call: boolean): number => (keepsHolds && cost === null && call ? calls : 0);
/** What an entry row notes of the unknown-call hold its calls were counted at (so a later settlement of the run can take it into account). */
const heldEntryFields = (heldMicros: number): { heldMicros?: number } => (heldMicros > 0 ? { heldMicros } : {});
/** The day row's changes for calls that have no dollar figure: held ones are counted (and noted), the rest are uncounted. */
function noFigureOps(cost: Cost | null, heldUnknown: number, calls: number): UpdateOp[] {
  const uncounted = cost !== null && cost.currency === "USD" ? 0 : calls - heldUnknown;
  return [{ op: "add", path: ["uncountedEntries"], amount: uncounted }, ...(heldUnknown > 0 ? [{ op: "add" as const, path: ["heldUnknownEntries"] as const, amount: heldUnknown }] : [])];
}

export interface TaskCost {
  /** Receipt-aware coverage; absent on historical rows (legacy_unknown). */
  chargeRevision?: number;
  provisionalCalls?: number;
  legacyUnknownEntries?: number;
  taskId: string;
  currency: string | undefined;
  /** The priced part, in millionths of the currency. */
  micros: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** How many usages were recorded, and how many of them no price covers (an unknown model): the total is then a floor, and the figure says so. */
  entries: number;
  unpricedEntries: number;
  /** Of `unpricedEntries`, the calls counted at the unknown-call hold (PRICING-REVIEW-1202 B4), and what they were counted at. Present only when there are some; `micros` stays the priced floor. */
  heldUnknownEntries?: number;
  heldUnknownMicros?: number;
  /** ESTIMATE-PENDING: what the task's pending broker estimates hold (`recordPendingEstimate`), never spend and never shown as spent. Present only when above zero. ADMISSION-SAFETY: counted by `admittedTaskSpend` only. */
  estimateMicros?: number;
  updatedAt?: string;
}

/**
 * What a task has spent as a CAP reads it: the priced floor plus what its unpriced calls were counted at (the unknown-call hold), an estimate and never a final figure. `unknown` when some unpriced entry is not
 * covered by a hold (a marker, an unreadable report) or the currency is not dollars: the spend cannot be worked out. Unchanged for a task with no held calls.
 */
export function estimatedTaskSpend(cost: Pick<TaskCost, "micros" | "currency" | "unpricedEntries" | "heldUnknownEntries" | "heldUnknownMicros">): { micros: number; unknown: boolean; estimated: boolean } {
  const held = cost.heldUnknownEntries ?? 0;
  return { micros: cost.micros + (cost.heldUnknownMicros ?? 0), unknown: cost.unpricedEntries > held || (cost.currency !== undefined && cost.currency !== "USD"), estimated: held > 0 };
}

/**
 * ADMISSION-SAFETY (fresh money review of ESTIMATE-PENDING): what a task has spent as the decision whether MORE may be spent reads it: `estimatedTaskSpend` plus what is pending as a broker estimate (`pendingMicros`). A run whose
 * usage never arrived may have spent up to its estimate, so admission, the run-start check, the per-run stop and the reviewers' room hold it against the task's limit until its real figure is known. NEVER shown as spent:
 * every figure a person reads (`spentMicros` on a stop, the page, Admin, `costUsd`) stays `estimatedTaskSpend` (owner decision 4). Without this, each unknown run gave its hold back and the next run was admitted with the
 * whole room again, so repeated unreported runs were bounded only by the gateway (which holds a task to its own limit only while it is confirmed to read `tlim`).
 */
export function admittedTaskSpend(cost: Pick<TaskCost, "micros" | "currency" | "unpricedEntries" | "heldUnknownEntries" | "heldUnknownMicros" | "estimateMicros">): { micros: number; unknown: boolean; pendingMicros: number } {
  const spent = estimatedTaskSpend(cost);
  const pendingMicros = typeof cost.estimateMicros === "number" && natural(cost.estimateMicros) ? cost.estimateMicros : 0;
  return { micros: spent.micros + pendingMicros, unknown: spent.unknown, pendingMicros };
}

/** Explicit provisional accounting for engine fallbacks and calls with no recoverable usage. */
export interface UsageAccounting {
  status: "estimated" | "awaiting_usage";
  /** One unpriced entry can carry several missing calls from a session. */
  missingCalls?: number;
}

/** Internal learning extension; the pinned metering policy port stays unchanged. */
export type LearningMeterEntry = MeterEntry & {
  runUsage?: RunUsageCallV1; usageGranularity?: "call" | "session"; runUsageCalls?: RunUsageCallV1[];
  /** RUN-TRUEUP: an entry (in the task's partition, `ENTRY#<id>`) whose presence closes this usage: it is then not booked, in the same write (a run's true-up already holds the calls a late report describes). */
  closedBy?: string;
};
export interface CostLedger {
  /** Applies an authenticated charge receipt, replacing the earlier revision atomically. */
  applyChargeReceipt(receipt: unknown): Promise<ApplyChargeResult>;
  /** Records one usage. Telling it again (the same `entryId` for the same company, under any task) records nothing more and answers the first answer. */
  recordUsage(entry: LearningMeterEntry, accounting?: UsageAccounting): Promise<MeterResult & { counted: boolean }>;
  /** The task's total so far (zero when nothing was recorded). */
  taskCost(companyId: string, taskId: string): Promise<TaskCost>;
  /** What this usage would cost, without recording it. */
  price(usage: ModelUsage): Promise<Cost | null>;
  /** The company's spend on one UTC day (`yyyy-mm-dd`), as recorded through this ledger (zero when nothing was). */
  companyDayCost(companyId: string, day: string): Promise<CompanyDayCost>;
}

/**
 * ESTIMATE-PENDING (owner decision 4, 2026-12-15): a broker estimate is NEVER spend and NEVER counts against a task's limit. It is booked as its own entry (`estimatePending: true`) and added to the task's total as
 * `estimateMicros` / `estimateEntries` only: never to `micros`, `entries` or `unpricedEntries` (what every cap, the page's "spent" and Admin's per-task figure read), never to the company's day, and it draws no hold.
 * It stays pending until the run's real figures arrive (a late worker report, or the gateway's own record of the run), or the run is proven to have had no model key; `resolvePendingEstimate` then takes it out.
 */
export interface PendingEstimate { companyId: string; taskId: string; entryId: string; at: string; provider: string; modelId: string; micros: number }
/** How a pending estimate was taken out: the worker's report arrived, the gateway's own record was booked, the run was proven to have had no key, an audited repair (owner decision 5), or TE3's tier review give-ups (`no_gateway_record` $0, `run_unreadable` worst case as an estimate). */
export type EstimateResolution = "reported" | "gateway_actual" | "no_key" | "repair_no_key" | "no_gateway_record" | "run_unreadable";

/** Books a pending estimate once (the company's once-guard on the entry id, the same one every booking uses). */
export async function recordPendingEstimate(store: DocumentStore, input: PendingEstimate): Promise<{ counted: boolean }> {
  if (!natural(input.micros)) throw new Error("an estimate is a whole amount");
  const partition = costPartition(input.companyId, input.taskId);
  const onceKey = { pk: companyScoped(input.companyId, "COST_ENTRY"), sk: input.entryId };
  if (await store.get(onceKey) !== undefined) return { counted: false };
  const expiry = { [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(Date.parse(input.at) / 1000) + ENTRY_KEPT_SECONDS };
  const committed = await store.transact([
    {
      kind: "put", condition: when.absent(),
      item: { pk: partition, sk: `ENTRY#${input.entryId}`, entityType: "COST_ENTRY", companyId: input.companyId, taskId: input.taskId, entryId: input.entryId, at: input.at, provider: input.provider, modelId: input.modelId, tokensInput: 0, tokensOutput: 0, tokensCacheRead: 0, tokensCacheWrite: 0, source: "unknown", chargeStatus: "estimated", reason: "broker_estimate", estimatePending: true, estimateMicros: input.micros, currency: "USD", ...expiry },
    },
    { kind: "put", item: { ...onceKey, entityType: "COST_ENTRY_ONCE", taskId: input.taskId, source: "unknown", estimate: true, ...expiry }, condition: when.absent() },
    {
      kind: "update", key: { pk: partition, sk: "TOTAL" },
      ops: [
        { op: "setIfAbsent", path: ["entityType"], value: "COST_TOTAL" }, { op: "setIfAbsent", path: ["taskId"], value: input.taskId }, { op: "setIfAbsent", path: ["companyId"], value: input.companyId },
        // A total made by an estimate alone still reads as $0 spent with nothing unpriced (the caps' conditions read these).
        { op: "setIfAbsent", path: ["micros"], value: 0 }, { op: "setIfAbsent", path: ["entries"], value: 0 }, { op: "setIfAbsent", path: ["unpricedEntries"], value: 0 },
        { op: "add", path: ["estimateMicros"], amount: input.micros }, { op: "add", path: ["estimateEntries"], amount: 1 }, { op: "add", path: ["revision"], amount: 1 }, { op: "set", path: ["updatedAt"], value: input.at },
      ],
    },
  ]);
  if (committed.applied) return { counted: true };
  if (await store.get(onceKey) !== undefined) return { counted: false };
  throw new Error("the estimate could not be recorded");
}

/** Takes a pending estimate out of the task's total, once (the entry must still be pending): answers whether this call took it out. A read or write that fails throws. */
export async function resolvePendingEstimate(store: DocumentStore, input: { companyId: string; taskId: string; entryId: string; resolution: EstimateResolution; at: string }): Promise<boolean> {
  const partition = costPartition(input.companyId, input.taskId);
  const entry = await store.get({ pk: partition, sk: `ENTRY#${input.entryId}` });
  const micros = entry?.["estimateMicros"];
  if (entry?.["estimatePending"] !== true || typeof micros !== "number" || !natural(micros)) return false;
  const committed = await store.transact([
    { kind: "update", key: { pk: partition, sk: `ENTRY#${input.entryId}` }, condition: when.eq("estimatePending", true), ops: [{ op: "set", path: ["estimatePending"], value: false }, { op: "set", path: ["estimateResolution"], value: input.resolution }, { op: "set", path: ["resolvedAt"], value: input.at }] },
    { kind: "update", key: { pk: partition, sk: "TOTAL" }, condition: when.present(), ops: [{ op: "add", path: ["estimateMicros"], amount: -micros }, { op: "add", path: ["estimateEntries"], amount: -1 }, { op: "add", path: ["revision"], amount: 1 }, { op: "set", path: ["updatedAt"], value: input.at }] },
  ]);
  return committed.applied;
}

/** What a task's total holds as pending broker estimates (never spend), in micros; 0 when none or not readable as a whole amount. */
export const estimatePendingMicrosOf = (total: StoredDocument | undefined): number => { const micros = total?.["estimateMicros"]; return typeof micros === "number" && natural(micros) ? micros : 0; };

/** The company's spend on one UTC day. `uncountedEntries` above zero: some usage that day has no dollar figure, so `usdMicros` is a floor. */
export interface CompanyDayCost {
  day: string;
  usdMicros: number;
  entries: number;
  uncountedEntries: number;
}

/**
 * Spend holds (core/cost/holds.ts), on an install whose admission holds part of a company's day for work it admitted (a deployed install; the laptop keeps none). With them, every booked
 * dollar is also added to the day row's `loadMicros` (what a cap reads), and a task's booked dollars are drawn down from the task's own open hold, so the day counts them once.
 */
export interface LedgerHolds {
  /** The steps that draw `usdMicros` of the task's booked usage from its open hold, and how much they take off which day's holds. No hold, or nothing left in it: no steps. */
  drawdown(input: { companyId: string; taskId: string; total: StoredDocument | undefined; usdMicros: number }): Promise<{ items: TransactItem[]; day?: { day: string; micros: number } }>;
}

/** The UTC day of a time, as the company-day row names it. */
export const utcDayOf = (at: Date): string => at.toISOString().slice(0, 10);
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
export const companyDayKey = (companyId: string, day: string): { pk: string; sk: string } => {
  if (!DAY.test(day)) throw new Error("a day is yyyy-mm-dd");
  return { pk: companyScoped(companyId, "COST_DAY"), sk: `DAY#${day}` };
};

export const costPartition = (companyId: string, taskId: string): string => companyScoped(companyId, `COST#${taskId}`);

function emptyCost(taskId: string): TaskCost {
  return { taskId, currency: undefined, micros: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, entries: 0, unpricedEntries: 0 };
}

const natural = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

/** With holds: the day rows' changes for `micros` booked today (the load, less what the task's own hold gave: that part was on the load already; and the other day whose hold it drew). Without holds: none. */
function heldDayChanges(drawn: Awaited<ReturnType<LedgerHolds["drawdown"]>> | undefined, micros: number, today: string, companyId: string): { loadOps: UpdateOp[]; otherDay: TransactItem[] } {
  if (drawn === undefined) return { loadOps: [], otherDay: [] };
  const drawnToday = drawn.day !== undefined && drawn.day.day === today ? drawn.day.micros : 0;
  const loadOps: UpdateOp[] = [
    { op: "add", path: ["loadMicros"], amount: micros - drawnToday },
    ...(drawnToday > 0 ? [{ op: "add" as const, path: ["reservedMicros"] as const, amount: -drawnToday }] : []),
  ];
  const otherDay: TransactItem[] = drawn.day !== undefined && drawn.day.day !== today && drawn.day.micros > 0
    ? [{ kind: "update", key: companyDayKey(companyId, drawn.day.day), ops: [{ op: "add", path: ["reservedMicros"], amount: -drawn.day.micros }, { op: "add", path: ["loadMicros"], amount: -drawn.day.micros }], condition: when.present() }]
    : [];
  return { loadOps, otherDay };
}

/** RUN-TRUEUP: the write's condition that the entry closing a usage (`LearningMeterEntry.closedBy`) is still absent; none without one. */
const closedByChecks = (partition: string, closedBy: string | undefined): TransactItem[] =>
  closedBy === undefined ? [] : [{ kind: "check", key: { pk: partition, sk: `ENTRY#${closedBy}` }, condition: when.absent() }];
/** After a write that did not apply: whether the usage was counted already (its once-guard is there) or is closed (the entry of `closedByChecks` is there). */
const countedOrClosed = async (store: DocumentStore, onceKey: DocumentKey, partition: string, closedBy: string | undefined): Promise<boolean> =>
  await store.get(onceKey) !== undefined || (closedBy !== undefined && await store.get({ pk: partition, sk: `ENTRY#${closedBy}` }) !== undefined);

export function createCostLedger(deps: { store: DocumentStore; metering: Metering; now?: () => Date; holds?: LedgerHolds }): CostLedger {
  const now = deps.now ?? (() => new Date());

  async function recordUsage(entry: LearningMeterEntry, accounting?: UsageAccounting, attempt = 0): Promise<MeterResult & { counted: boolean }> {
    const calls = accounting?.missingCalls ?? 1;
    if (!natural(calls) || calls < 1 || (accounting?.missingCalls !== undefined && accounting.status !== "awaiting_usage")) throw new Error("invalid provisional usage");
    const tokens = entry.usage.tokens;
    // Learning metadata must never make an otherwise valid money booking exceed DynamoDB's item limit.
    const parsedCalls = entry.runUsageCalls?.slice(0, 2000).map((call) => RunUsageCallSchema.safeParse(call));
    const readableCalls = parsedCalls?.every((call) => call.success) ? parsedCalls.map((call) => call.data) : undefined;
    const runUsageCalls = readableCalls !== undefined && Buffer.byteLength(JSON.stringify(readableCalls)) <= 128_000 ? readableCalls : undefined;
    const parsedRunUsage = entry.runUsage === undefined ? undefined : RunUsageCallSchema.safeParse(entry.runUsage);
    const runUsage = parsedRunUsage?.success === true ? parsedRunUsage.data : undefined;
    if (entry.taskId === undefined || ![tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite].every(natural)) throw new Error("a usage names its task and counts its tokens in whole numbers");
    const partition = costPartition(entry.companyId, entry.taskId);
    const entryKey = { pk: partition, sk: `ENTRY#${entry.entryId}` };
    // One usage is one usage in the company: told again under another task it is still counted once.
    const onceKey = { pk: companyScoped(entry.companyId, "COST_ENTRY"), sk: entry.entryId };
    const earlier = await deps.store.get(onceKey);
    if (earlier !== undefined) {
      const cost = typeof earlier["micros"] === "number" && typeof earlier["currency"] === "string" ? { micros: earlier["micros"], currency: earlier["currency"] } : null;
      return { cost, source: earlier["source"] === "price-table" || earlier["source"] === "provider-reported" ? earlier["source"] : "unknown", counted: false };
    }
    // The adapter prices it (and may remember the entry itself); the ledger keeps the answer.
    const result = await deps.metering.record(entry);
    if (result.cost !== null && (!natural(result.cost.micros) || result.cost.currency === "")) throw new Error("the metering adapter answered a cost that is not a whole amount");
    if (accounting?.status === "awaiting_usage" && result.cost !== null) throw new Error("missing usage has no dollar amount");
    const at = now();
    const total = await deps.store.get({ pk: partition, sk: "TOTAL" });
    const currency = typeof total?.["currency"] === "string" ? total["currency"] : undefined;
    // One currency per task: a usage in another one is kept as an entry but cannot be added to the total, and counts as unpriced there.
    const adds = result.cost !== null && (currency === undefined || currency === result.cost.currency);
    // With holds: a call with no price (or still waiting for its usage) is counted on the day's load at the unknown-call hold, never as "cannot work out the day" (PRICING-REVIEW-1202 B4). Another currency is still unknown.
    const heldUnknown = heldUnknownCalls(deps.holds !== undefined, result.cost, calls, accounting?.missingCalls !== undefined || tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite > 0);
    const heldMicros = heldUnknown * UNKNOWN_CALL_HOLD_MICROS;
    const entryDoc: StoredDocument = {
      ...entryKey, entityType: "COST_ENTRY", companyId: entry.companyId, taskId: entry.taskId, entryId: entry.entryId, at: entry.at, provider: entry.usage.provider, modelId: entry.usage.modelId,
      tokensInput: tokens.input, tokensOutput: tokens.output, tokensCacheRead: tokens.cacheRead, tokensCacheWrite: tokens.cacheWrite, source: result.source, chargeStatus: accounting?.status ?? "estimated", reason: accounting?.status === "awaiting_usage" ? "missing_usage" : "legacy_unknown",
      ...(accounting?.missingCalls === undefined ? {} : { usageMissingCalls: accounting.missingCalls }),
      ...(runUsageCalls === undefined ? {} : { runUsageCalls: JSON.parse(JSON.stringify(runUsageCalls)) as JsonValue }),
      ...(runUsage === undefined ? {} : { runUsage: JSON.parse(JSON.stringify(runUsage)) as JsonValue }),
      ...(entry.usageGranularity === undefined ? {} : { usageGranularity: entry.usageGranularity }),
      ...heldEntryFields(heldMicros),
      ...(result.cost === null ? {} : { micros: result.cost.micros, currency: result.cost.currency }), [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(at.getTime() / 1000) + ENTRY_KEPT_SECONDS,
    };
    const usdMicros = result.cost !== null && result.cost.currency === "USD" ? result.cost.micros : 0;
    const today = utcDayOf(at);
    // With holds: the booked dollars (and the unknown calls' hold) join the day's load, less what they draw from the task's own hold (that part was on the load already). Without: the row is written as it always was.
    const drawn = deps.holds === undefined ? undefined : await deps.holds.drawdown({ companyId: entry.companyId, taskId: entry.taskId, total, usdMicros: usdMicros + heldMicros });
    const { loadOps, otherDay } = heldDayChanges(drawn, usdMicros + heldMicros, today, entry.companyId);
    const committed = await deps.store.transact([
      ...(drawn?.items ?? []),
      ...otherDay,
      // RUN-TRUEUP: a usage the run's true-up already holds is not booked (the caller leaves such a report out; this condition holds when the true-up lands while it is being written).
      ...closedByChecks(partition, entry.closedBy),
      { kind: "put", item: entryDoc, condition: when.absent() },
      { kind: "put", item: { ...onceKey, entityType: "COST_ENTRY_ONCE", taskId: entry.taskId, source: result.source, ...(result.cost === null ? {} : { micros: result.cost.micros, currency: result.cost.currency }), [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(at.getTime() / 1000) + ENTRY_KEPT_SECONDS }, condition: when.absent() },
      {
        kind: "update", key: { pk: partition, sk: "TOTAL" },
        ops: [
          { op: "setIfAbsent", path: ["entityType"], value: "COST_TOTAL" }, { op: "setIfAbsent", path: ["taskId"], value: entry.taskId }, { op: "setIfAbsent", path: ["companyId"], value: entry.companyId },
          ...(adds && currency === undefined ? [{ op: "set" as const, path: ["currency"] as const, value: result.cost!.currency }] : []),
          { op: "add", path: ["micros"], amount: adds ? result.cost!.micros : 0 },
          { op: "add", path: ["tokensInput"], amount: tokens.input }, { op: "add", path: ["tokensOutput"], amount: tokens.output },
          { op: "add", path: ["tokensCacheRead"], amount: tokens.cacheRead }, { op: "add", path: ["tokensCacheWrite"], amount: tokens.cacheWrite },
          { op: "add", path: ["revision"], amount: 1 }, { op: "add", path: ["entries"], amount: calls }, { op: "add", path: ["unpricedEntries"], amount: adds ? 0 : calls },
          ...(heldUnknown > 0 ? [{ op: "add" as const, path: ["heldUnknownEntries"] as const, amount: heldUnknown }, { op: "add" as const, path: ["heldUnknownMicros"] as const, amount: heldMicros }] : []),
          ...(accounting === undefined ? [] : [{ op: "add" as const, path: ["provisionalCalls"] as const, amount: calls }]), { op: "set", path: ["updatedAt"], value: at.toISOString() },
        ],
        // The total's currency was read above: the update holds only while it is still what that read saw.
        condition: currency === undefined ? when.notExists("currency") : when.eq("currency", currency),
      },
      // The company's day: only a dollar cost is added; any other usage is counted as one the figure leaves out. Written with no expiry, like the total.
      {
        kind: "update", key: companyDayKey(entry.companyId, today),
        ops: [
          { op: "setIfAbsent", path: ["entityType"], value: "COST_DAY" }, { op: "setIfAbsent", path: ["companyId"], value: entry.companyId }, { op: "setIfAbsent", path: ["day"], value: today },
          { op: "add", path: ["usdMicros"], amount: usdMicros },
          { op: "add", path: ["entries"], amount: calls }, ...noFigureOps(result.cost, heldUnknown, calls),
          ...loadOps,
        ],
      },
    ]);
    if (committed.applied) return { ...result, counted: true };
    // Lost to the same usage told at the same time (its entry is there now), to the first usage that fixed the currency, or to another booking that drew the same hold: tell the first case as
    // already counted, and ask again for the others.
    if (await countedOrClosed(deps.store, onceKey, partition, entry.closedBy)) return { ...result, counted: false };
    if (attempt >= 3) throw new Error("the cost of this usage could not be recorded");
    return recordUsage(entry, accounting, attempt + 1);
  }

  return {
    applyChargeReceipt: (receipt) => applyChargeReceipt(deps, receipt),
    price: (usage) => deps.metering.price(usage),
    recordUsage: (entry, accounting) => recordUsage(entry, accounting),
    async companyDayCost(companyId, day) {
      const row = await deps.store.get(companyDayKey(companyId, day));
      const number = (name: string): number => (row !== undefined && typeof row[name] === "number" && natural(row[name]) ? row[name] : 0);
      // A row whose figures do not read is no figure: every entry of it is counted as left out, so a cap reader holds back.
      const readable = row === undefined || ["usdMicros", "entries", "uncountedEntries"].every((name) => typeof row[name] === "number" && natural(row[name]));
      return readable ? { day, usdMicros: number("usdMicros"), entries: number("entries"), uncountedEntries: number("uncountedEntries") } : { day, usdMicros: number("usdMicros"), entries: 1, uncountedEntries: 1 };
    },
    async taskCost(companyId, taskId) {
      return taskCostFromTotal(taskId, await deps.store.get({ pk: costPartition(companyId, taskId), sk: "TOTAL" }));
    },
  };
}

/**
 * RUN-TRUEUP: the provider of a run's one true-up per model (`usage:<run>:trueup:<model>`): after the run has ended, the gateway's own figure for its calls on the model less what the run's session reports booked
 * for it. It is no usage (no tokens, no call): an adjustment, which can be below zero (a session priced above the gateway's figure, such as a model with no price row) as well as above it.
 */
export const TRUE_UP_PROVIDER = "rovara-gateway-trueup";
/** Whether a stored entry is a run's true-up (its `micros` may then be below zero). */
export const isTrueUpEntry = (entry: StoredDocument): boolean => entry["trueUp"] === true && entry["provider"] === TRUE_UP_PROVIDER;
export interface RunTrueUp {
  companyId: string; taskId: string; entryId: string; at: string; modelId: string; micros: number; /** The task total's `revision` the figure was worked out against. */ revision: number;
  /** The UTC days (`yyyy-mm-dd`) of the session entries the figure corrects: a credit goes back to today's company-day row only when every one of them is today (spend booked on an earlier day stays on that day, on the high side). */
  sessionDays?: readonly string[];
}

/** A credit's change to today's company-day row: only when every session entry it corrects is of today and the row holds that much (sessions booked on an earlier day keep that day's figure, on the high side, as a cap wants). */
async function creditDayItems(store: DocumentStore, companyId: string, today: string, credit: number, sessionDays: readonly string[] | undefined): Promise<TransactItem[]> {
  if (sessionDays === undefined || sessionDays.length === 0 || sessionDays.some((sessionDay) => sessionDay !== today)) return [];
  const key = companyDayKey(companyId, today);
  const row = await store.get(key);
  const holds = (name: string): boolean => typeof row?.[name] === "number" && row[name] >= credit;
  if (!holds("usdMicros")) return [];
  const load = row?.["loadMicros"] !== undefined;
  if (load && !holds("loadMicros")) return [];
  return [{
    kind: "update", key,
    ops: [{ op: "add", path: ["usdMicros"], amount: -credit }, ...(load ? [{ op: "add" as const, path: ["loadMicros"] as const, amount: -credit }] : [])],
    condition: load ? when.and(when.gte("usdMicros", credit), when.gte("loadMicros", credit)) : when.gte("usdMicros", credit),
  }];
}

/**
 * Books a run's true-up once (the company's once-guard on its entry id): the task's total, and the company's day, move by its signed amount. Only against the total it was worked out from (`revision`), so a booking
 * that landed in between makes the caller work it out again ("moved"), never count it twice; never below zero. Above zero it draws the task's hold as any booked dollar does; below zero it gives back what today's row holds.
 */
export async function recordRunTrueUp(deps: { store: DocumentStore; holds?: LedgerHolds; now?: () => Date }, input: RunTrueUp): Promise<"counted" | "already" | "moved"> {
  if (!Number.isSafeInteger(input.micros) || !natural(input.revision)) throw new Error("a true-up is a whole amount against a known total");
  const partition = costPartition(input.companyId, input.taskId);
  const onceKey = { pk: companyScoped(input.companyId, "COST_ENTRY"), sk: input.entryId };
  if (await deps.store.get(onceKey) !== undefined) return "already";
  const total = await deps.store.get({ pk: partition, sk: "TOTAL" });
  if (total?.["revision"] !== input.revision) return "moved";
  if (total["currency"] !== "USD" || typeof total["micros"] !== "number" || !natural(total["micros"] + input.micros)) throw new Error("the true-up does not fit the task's total");
  const at = (deps.now ?? (() => new Date()))();
  const today = utcDayOf(at);
  const credit = input.micros < 0;
  const drawn = credit || deps.holds === undefined ? undefined : await deps.holds.drawdown({ companyId: input.companyId, taskId: input.taskId, total, usdMicros: input.micros });
  const { loadOps, otherDay } = heldDayChanges(drawn, input.micros, today, input.companyId);
  const day: TransactItem[] = credit ? await creditDayItems(deps.store, input.companyId, today, -input.micros, input.sessionDays) : [{
    kind: "update", key: companyDayKey(input.companyId, today),
    ops: [{ op: "setIfAbsent", path: ["entityType"], value: "COST_DAY" }, { op: "setIfAbsent", path: ["companyId"], value: input.companyId }, { op: "setIfAbsent", path: ["day"], value: today }, { op: "add", path: ["usdMicros"], amount: input.micros }, ...loadOps],
  }];
  const expiry = { [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(at.getTime() / 1000) + ENTRY_KEPT_SECONDS };
  const committed = await deps.store.transact([
    ...(drawn?.items ?? []), ...otherDay,
    { kind: "put", item: { pk: partition, sk: `ENTRY#${input.entryId}`, entityType: "COST_ENTRY", companyId: input.companyId, taskId: input.taskId, entryId: input.entryId, at: input.at, provider: TRUE_UP_PROVIDER, modelId: input.modelId,
      tokensInput: 0, tokensOutput: 0, tokensCacheRead: 0, tokensCacheWrite: 0, source: "provider-reported", chargeStatus: "estimated", reason: "gateway_trueup", trueUp: true, micros: input.micros, currency: "USD", ...expiry }, condition: when.absent() },
    { kind: "put", item: { ...onceKey, entityType: "COST_ENTRY_ONCE", taskId: input.taskId, source: "provider-reported", micros: input.micros, currency: "USD", ...expiry }, condition: when.absent() },
    { kind: "update", key: { pk: partition, sk: "TOTAL" }, ops: [{ op: "add", path: ["micros"], amount: input.micros }, { op: "add", path: ["revision"], amount: 1 }, { op: "set", path: ["updatedAt"], value: at.toISOString() }], condition: when.and(when.eq("revision", input.revision), when.eq("currency", "USD")) },
    ...day,
  ]);
  if (committed.applied) return "counted";
  return await deps.store.get(onceKey) !== undefined ? "already" : "moved";
}

/** The total as dollars when it is in dollars; undefined for another currency (a surface then shows the currency, not a wrong "$"). */
export function costUsdOf(cost: Pick<TaskCost, "micros" | "currency" | "heldUnknownMicros">): number | undefined {
  if (cost.currency !== undefined && cost.currency !== "USD") return undefined;
  // The unpriced calls counted at the unknown-call hold are in it (an estimate: the caller's "N calls not priced" says so), the same figure the admission holds the task's cap to.
  return (cost.micros + (cost.heldUnknownMicros ?? 0)) / 1_000_000;
}

/** A cost as a person reads it: "$1.23", or "$1.23 so far, N calls not priced" when some call has no price. */
export function costLine(cost: TaskCost): string {
  const usd = costUsdOf(cost);
  const amount = usd === undefined ? `${(cost.micros / 1_000_000).toFixed(2)} ${cost.currency ?? ""}`.trim() : `$${usd.toFixed(2)}`;
  if (cost.unpricedEntries === 0) return amount;
  return `${amount} so far, ${String(cost.unpricedEntries)} ${cost.unpricedEntries === 1 ? "call" : "calls"} not priced`;
}

/** A task's cost from its stored `TOTAL` row (zero when there is none). The one reading of that row: the ledger's own `taskCost` and the cost report both use it. */
export function taskCostFromTotal(taskId: string, total: StoredDocument | undefined): TaskCost {
  if (total === undefined) return emptyCost(taskId);
  const number = (name: string): number => (typeof total[name] === "number" ? total[name] : 0);
  return {
    ...(typeof total["chargeEntries"] === "number" ? { chargeRevision: number("revision"), provisionalCalls: number("provisionalCalls"), legacyUnknownEntries: Math.max(0, number("entries") - number("chargeEntries")) } : {}),
    ...(typeof total["provisionalCalls"] === "number" ? { provisionalCalls: number("provisionalCalls") } : {}),
    taskId, currency: typeof total["currency"] === "string" ? total["currency"] : undefined, micros: number("micros"),
    tokens: { input: number("tokensInput"), output: number("tokensOutput"), cacheRead: number("tokensCacheRead"), cacheWrite: number("tokensCacheWrite") },
    entries: number("entries"), unpricedEntries: number("unpricedEntries"), ...(number("heldUnknownEntries") > 0 ? { heldUnknownEntries: number("heldUnknownEntries"), heldUnknownMicros: number("heldUnknownMicros") } : {}), ...(estimatePendingMicrosOf(total) > 0 ? { estimateMicros: estimatePendingMicrosOf(total) } : {}), ...(typeof total["updatedAt"] === "string" ? { updatedAt: total["updatedAt"] } : {}),
  };
}

export { readTaskMoney } from "./task-money.js";
