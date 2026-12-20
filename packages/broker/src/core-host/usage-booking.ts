import { RunUsageCallSchema } from "@agentx/contracts";
import type { LearningMeterEntry } from "../core/cost/ledger.js";
// Usage booking on a deployed install (switch-on lane L8): every model usage a core task's worker reports is booked into the task's cost ledger, as the laptop's model proxy books each call
// (`meter` in local/app/app.ts). A worker reports one `usage` event per model session (a run, a reviewer, a part of a plan) through the callback layer (services/callbacks.ts `bookUsage`),
// and the batch is acknowledged only once its usage is booked: a booking that fails fails the batch, the worker sends it again, and the ledger counts each usage once.
//
// Never $0 for unknown usage: a model no price table knows is charged the cautious price (hosted metering); a cost the provider reported that is higher than the table's is charged instead;
// a report with no tokens and no cost is charged a small fixed amount (`EMPTY_REPORT_CHARGE_MICROS`); and a usage report that cannot be read (no model, token counts that are not whole
// numbers, a cost that is not a number) is booked as a usage with NO dollar figure, so the task's and
// the company's day figures say they are a floor and the admission refuses new spending for the rest of the day (`spend_unknown`).
//
// Usage events carry worker assertions only. Receipts require a separate authenticated gateway entry; none is wired in this release.
//
// RUN-TRUEUP (Batch TU): each session books its own reported cost. The gateway's own figure comes in ONCE per run, after the run has ended (`trueUpRun`): per model, the gateway's complete and final figure less
// what the run's sessions booked, as one entry (`usage:<run>:trueup:<model>`), above or below zero. The earlier per-session true-up read the run's whole figure on one session's final report, so a run with several
// sessions on one model counted the sessions that had not reported yet twice (E2E-C r16c8 R3).
import { createHash } from "node:crypto";
import type { DocumentStore, MeterEntry, Metering, ModelUsage, StoredDocument } from "@agentx/contracts";
import { workspaceKeys } from "../core/task-flow/workspace-location.js";
import { costPartition, isTrueUpEntry, recordRunTrueUp, type UsageAccounting } from "../core/cost/ledger.js";
import { createLedgerHolds } from "../core/cost/holds.js";
import { GATEWAY_ACTUAL_MODEL_ID, createHostedLedger, resolvedActualEntryId, unflushedEntryId, unreportedSettleEntryId } from "./hosted-modules.js";
import { usageModelKey, type GatewayRunActuals } from "./gateway-run-charges-http.js";

/** The worker's event type that carries a model session's usage (`TaskUsageTelemetry`). */
export const USAGE_EVENT_TYPE = "usage";
/** The provider name an unreadable usage report is booked under: the booking meter gives it no price, so it is never $0. */
export const UNREADABLE_USAGE_PROVIDER = "rovara-unreadable-usage";
/** A booking that loses a race on the task's total is tried this many times before the batch fails (the worker then sends it again). */
const BOOKING_ATTEMPTS = 5;
/** What a usage report with no tokens and no cost is charged ($0.25). */
export const EMPTY_REPORT_CHARGE_MICROS = 250_000;
export const NO_TASK_FOR_USAGE = "the usage of this operation names no task";
/** The entry id kind of a usage checkpoint (`usage-checkpoint:<operation>:<digest>`); a session's end report and an estimate are `usage:<operation>:...`. */
export const CHECKPOINT_ENTRY_PREFIX = "usage-checkpoint";


const natural = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

/** One usage as a reporter tells it. */
export interface UsageReport {
  companyId: string;
  taskId: string;
  /** Names this usage: telling it again books nothing more. */
  entryId: string;
  at: string;
  /** The reported payload (`TaskUsageTelemetry`): read here, never trusted for more than its numbers. */
  payload: unknown;
  /** The ledger holds a checkpoint of this report's run (a `final` zero then books $0; without one it is charged the floor). */
  checkpointsBooked?: boolean;
  /** The gateway's own actual cost of what this report covers, in USD micros (read from its receipts, never the worker's word): booked as it is, instead of the broker's table. */
  gatewayActualMicros?: number;
  /** RUN-TRUEUP: the run the report is of: a report of a model the run's true-up has booked is then not booked, even when the true-up lands while the report is being written. */
  runId?: string;
}

/** The report's call counts, when present: `usageMissingCalls` a whole number, `refusedBeforeStreamCalls` (#1395) a whole number above zero. */
const countsRead = (record: Record<string, unknown>): boolean => {
  const missing = record["usageMissingCalls"], refused = record["refusedBeforeStreamCalls"];
  return (missing === undefined || natural(missing)) && (refused === undefined || (natural(refused) && refused > 0));
};
/** #1395: a zero report (no tokens, no cost, no missing-usage call) of a session whose calls were all refused before any stream. */
const refusedBeforeStream = (record: Record<string, unknown>, tokens: number, reportedMicros: number | undefined): boolean =>
  tokens === 0 && reportedMicros === undefined && record["refusedBeforeStreamCalls"] !== undefined && record["usageMissingCalls"] === undefined;
/** The usage a payload reports, or undefined when it does not read as one (see the file comment). */
export function readUsagePayload(payload: unknown, options: { checkpointsBooked?: boolean } = {}): { usage: ModelUsage; reportedMicros?: number; estimated?: true } | undefined {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  const tokens = record["tokens"] as Record<string, unknown> | null | undefined;
  if (!text(record["provider"], 128) || !text(record["modelId"], 256) || tokens === null || typeof tokens !== "object" || Array.isArray(tokens)) return undefined;
  const { input, output, cacheRead, cacheWrite } = tokens;
  if (!natural(input) || !natural(output) || !natural(cacheRead) || !natural(cacheWrite)) return undefined;
  if (!countsRead(record)) return undefined;
  const cost = record["costUsd"];
  if (cost !== undefined && cost !== null && (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)) return undefined;
  const reportedMicros = typeof cost === "number" && cost > 0 ? Math.ceil(cost * 1_000_000) : undefined;
  // A report with no tokens and no cost (a session whose call failed before any token, or whose provider sent no usage) is charged a small fixed amount, never $0: the call may have been
  // billed. It is not taken as unreadable, which would stop the whole company for the day. The one exception is a session's `final` report when checkpoints of its run were BOOKED
  // (`checkpointsBooked`, read from the ledger, never the worker's word; per-run dollar stop): the run's spend is what they booked, never less. Without one, the floor stands:
  // the checkpoints told what it spent, and a zero end says only that nothing is left.
  // #1395: a zero report of a session whose every call the provider refused before any stream (the worker's missing-usage detector, the one place that rule lives): nothing was
  // spent, so it books $0 rather than the floor. It is still booked, so the run has its end report and its task's spend is known.
  if (refusedBeforeStream(record, input + output + cacheRead + cacheWrite, reportedMicros)) return { usage: { provider: record["provider"], modelId: record["modelId"], tokens: { input, output, cacheRead, cacheWrite } } };
  if (input + output + cacheRead + cacheWrite === 0 && reportedMicros === undefined && !(typeof record["usageMissingCalls"] === "number" && record["usageMissingCalls"] > 0) && !(record["final"] === true && options.checkpointsBooked === true)) {
    return { usage: { provider: record["provider"], modelId: record["modelId"], tokens: { input, output, cacheRead, cacheWrite } }, reportedMicros: EMPTY_REPORT_CHARGE_MICROS, estimated: true };
  }
  if (reportedMicros !== undefined && !Number.isSafeInteger(reportedMicros)) return undefined;
  return { usage: { provider: record["provider"], modelId: record["modelId"], tokens: { input, output, cacheRead, cacheWrite } }, ...(reportedMicros === undefined ? {} : { reportedMicros }) };
}

/** The meter bookings go through: the install's metering, except an unreadable report, which has no price. */
function bookingMeter(metering: Metering): Metering {
  return {
    price: (usage) => metering.price(usage),
    async record(entry) {
      if (entry.usage.provider === UNREADABLE_USAGE_PROVIDER) return { cost: null, source: "unknown" };
      return await metering.record(entry);
    },
  };
}

export interface UsageBooking {
  /** Books one report; true when it was counted now, false when it was counted before. */
  bookUsageReport(report: UsageReport): Promise<boolean>;
  /** Books the `usage` events of one worker batch of a core operation, in order. Throws (fixed words) when they cannot all be booked. */
  bookOperationEvents(operation: { id: string; workspaceId: string; companyId: string; createdAt?: string | undefined }, events: ReadonlyArray<{ type: string; timestamp: string; payload: unknown }>): Promise<{ booked: number; unreadable: number }>;
  /**
   * RUN-TRUEUP: called once the run has ended (its result, or a late report of an ended run), when every session has reported: for each model the gateway holds a complete, final figure for, books that figure less
   * what the run's session reports booked, once (`usage:<run>:trueup:<model>`). Nothing for a run whose figure our own settlement holds (a lost or unreported run), with an unreadable report, or with no gateway figure yet.
   * Answers the models trued up now. Throws only when the ledger cannot be read or written.
   */
  trueUpRun(operation: { id: string; workspaceId: string; companyId: string; createdAt?: string | undefined; usageUnflushed?: boolean | undefined }): Promise<{ trued: string[] }>;
}

/**
 * The usage events still to book for the run. A run already settled at the gateway's actual figure (`usage:<run>:settled`, modelId `gateway-actual`, LOST-RUN-ACTUAL-SPEND) holds everything the run spent: a worker's late
 * report describes the same calls and is acknowledged, not booked (booking it would count them twice).
 */
async function usagesNotYetSettled<T extends { payload: unknown }>(store: DocumentStore, operation: { id: string; companyId: string }, taskId: string, usages: readonly T[]): Promise<readonly T[]> {
  const [settled, resolved] = await Promise.all([unreportedSettleEntryId(operation.id), resolvedActualEntryId(operation.id)].map((id) => store.get({ pk: costPartition(operation.companyId, taskId), sk: `ENTRY#${id}` })));
  // ESTIMATE-PENDING: the same for a run whose pending estimate was taken out by the gateway's actual figure (`usage:<run>:resolved`).
  if (settled?.["modelId"] === GATEWAY_ACTUAL_MODEL_ID || resolved !== undefined) return [];
  // RUN-TRUEUP: so is a late report of a model the run's true-up already brought to the gateway's figure (the figure was complete: it holds those calls).
  const trued = await trueUpModelsOf(store, operation, taskId);
  return trued.size === 0 ? usages : usages.filter((event) => !truedUp(event.payload, trued));
}
/** Whether a report is of a model the run's true-up already covers. */
const truedUp = (payload: unknown, trued: ReadonlySet<string>): boolean => {
  const read = readUsagePayload(payload);
  return read !== undefined && trued.has(usageModelKey(read.usage.modelId));
};

/** RUN-TRUEUP: the entry id of a run's one true-up for a model (`usageModelKey`): written once, so a retried or repeated true-up books nothing more. */
export const trueUpEntryId = (operationId: string, modelKey: string): string => `usage:${operationId}:trueup:${modelKey}`;
/** The most pages of a run's own entries the true-up reads; more is an error (never a partial sum). */
const RUN_ENTRY_PAGES_MAX = 20;
/** How many times a true-up is worked out again when a booking lands while it is being worked out (the ledger answers "moved"). */
const TRUE_UP_ROUNDS = 10;

/** The models of a run already trued up (a worker's report of one of them that arrives later describes calls the true-up already brought to the gateway's figure). */
async function trueUpModelsOf(store: DocumentStore, run: { companyId: string; id: string }, taskId: string): Promise<ReadonlySet<string>> {
  const found = await store.query({ pk: costPartition(run.companyId, taskId), sk: { op: "beginsWith", prefix: `ENTRY#${trueUpEntryId(run.id, "")}` } });
  return new Set(found.items.flatMap((item) => (typeof item["modelId"] === "string" ? [item["modelId"]] : [])));
}

/** Every entry the ledger holds for one run (its session reports, checkpoints, true-ups and our own settlements), every page. */
async function runEntriesOf(store: DocumentStore, run: { companyId: string; id: string }, taskId: string): Promise<StoredDocument[]> {
  const found: StoredDocument[] = [];
  for (const prefix of [`ENTRY#usage:${run.id}:`, `ENTRY#${CHECKPOINT_ENTRY_PREFIX}:${run.id}:`]) {
    let cursor: string | undefined;
    let pages = 0;
    do {
      if ((pages += 1) > RUN_ENTRY_PAGES_MAX) throw new Error("the run's entries could not be read in full");
      const page = await store.query({ pk: costPartition(run.companyId, taskId), sk: { op: "beginsWith", prefix }, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
      found.push(...page.items);
      cursor = page.cursor;
    } while (cursor !== undefined);
  }
  return found;
}

/** What the true-up of a run is worked out from: the task total's revision, what the session reports booked per model, and the models already trued up. */
interface TrueUpBasis { revision: number; booked: ReadonlyMap<string, number>; trued: ReadonlySet<string>; /** The UTC days of each model's session entries. */ days: ReadonlyMap<string, ReadonlySet<string>> }

/** Adds one session entry (a report or a checkpoint) to the per-model sums; false when the entry cannot be counted against the gateway's figure (no model, or no dollar figure: an unknown stays unknown). */
function addSessionEntry(entry: StoredDocument, booked: Map<string, number>, unknown: Set<string>, days: Map<string, Set<string>>): boolean {
  if (entry["provider"] === UNREADABLE_USAGE_PROVIDER || typeof entry["modelId"] !== "string") return false;
  const key = usageModelKey(entry["modelId"]);
  days.set(key, (days.get(key) ?? new Set<string>()).add(textOf(entry["at"]).slice(0, 10)));
  if (entry["currency"] === "USD" && typeof entry["micros"] === "number" && Number.isSafeInteger(entry["micros"])) booked.set(key, (booked.get(key) ?? 0) + entry["micros"]);
  else unknown.add(key);
  return true;
}

/**
 * The basis of a run's true-up, or undefined when the run is not one to true up: the gateway's authenticated receipts or one of our own settlements (a lost or unreported run, LOST-RUN-ACTUAL-SPEND) already
 * hold its figure, a report could not be read (its calls are of no known model), or no session report is booked.
 */
async function trueUpBasisOf(store: DocumentStore, run: { companyId: string; id: string }, taskId: string): Promise<TrueUpBasis | undefined> {
  // The total first: a booking that lands after this read moves its revision, so the figure is worked out again.
  const revision = (await store.get({ pk: costPartition(run.companyId, taskId), sk: "TOTAL" }))?.["revision"];
  if (typeof revision !== "number") return undefined;
  if ((await store.query({ pk: costPartition(run.companyId, taskId), sk: { op: "beginsWith", prefix: `ENTRY#usage-charge:${run.id}:` }, limit: 1 })).items.length > 0) return undefined;
  const sums = sessionSumsOf(await runEntriesOf(store, run, taskId), new Set([unreportedSettleEntryId(run.id), unflushedEntryId(run.id), resolvedActualEntryId(run.id)]));
  return sums === undefined || sums.booked.size === 0 ? undefined : { revision, ...sums };
}

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");
/** What a run's session entries booked per model (a model with an entry of no dollar figure left out), and the models already trued up; undefined when one of `own` settlements, or an unreadable report, is among them. */
function sessionSumsOf(entries: readonly StoredDocument[], own: ReadonlySet<string>): Pick<TrueUpBasis, "booked" | "trued" | "days"> | undefined {
  const booked = new Map<string, number>();
  const unknown = new Set<string>();
  const trued = new Set<string>();
  const days = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (own.has(textOf(entry["entryId"])) || entry["estimatePending"] !== undefined) return undefined;
    if (isTrueUpEntry(entry)) trued.add(textOf(entry["modelId"]));
    else if (!addSessionEntry(entry, booked, unknown, days)) return undefined;
  }
  for (const key of unknown) booked.delete(key);
  return { booked, trued, days };
}

/** RUN-TRUEUP: a report of a run is closed by the run's true-up of its model (`LearningMeterEntry.closedBy`), as a field to spread into its entry. */
const closedByOf = (read: { usage: ModelUsage } | undefined, runId: string | undefined): { closedBy?: string } =>
  read === undefined || runId === undefined ? {} : { closedBy: trueUpEntryId(runId, usageModelKey(read.usage.modelId)) };

/** The task an operation's workspace points at, or undefined. */
async function taskOfOperation(store: DocumentStore, operation: { companyId: string; workspaceId: string }): Promise<string | undefined> {
  const taskId = (await store.get((await workspaceKeys({ store, companyId: operation.companyId }, operation.workspaceId)).taskPointerKey()))?.["taskId"];
  return typeof taskId === "string" && taskId !== "" ? taskId : undefined;
}

export function createUsageBooking(deps: { store: DocumentStore; metering: Metering; now?: () => Date; /** The gateway's actual figures per run (see `GatewayRunActuals`). Absent: usage is priced by the meter alone. */ gatewayActuals?: GatewayRunActuals | undefined }): UsageBooking {
  const ledger = createHostedLedger({ store: deps.store, metering: bookingMeter(deps.metering), ...(deps.now === undefined ? {} : { now: deps.now }) });

  async function bookUsageReport(report: UsageReport): Promise<boolean> {
    // Never apply receipts from a worker, even when their schema and scope look valid. In particular
    // they cannot finalize charges or apply signed revisions. Keep booking the aggregate tokens.
    const read = readUsagePayload(report.payload, { checkpointsBooked: report.checkpointsBooked === true });
    const payloadCalls = (report.payload as { calls?: unknown } | null)?.calls;
    const parsedCalls = Array.isArray(payloadCalls) && payloadCalls.length <= 2000 ? payloadCalls.map((call: unknown) => RunUsageCallSchema.safeParse(call)) : undefined;
    const runUsageCalls = parsedCalls?.every((call) => call.success) ? parsedCalls.map((call) => call.data) : undefined;
    const entry: LearningMeterEntry & { gatewayActualCost?: { micros: number; currency: string } } = {
      ...(runUsageCalls === undefined ? {} : { runUsageCalls }),
      companyId: report.companyId, entryId: report.entryId, at: report.at, taskId: report.taskId,
      usage: read?.usage ?? { provider: UNREADABLE_USAGE_PROVIDER, modelId: "unreadable", tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      ...(read?.reportedMicros === undefined ? {} : { reportedCost: { micros: read.reportedMicros, currency: "USD" } }),
      ...(read === undefined || report.gatewayActualMicros === undefined ? {} : { gatewayActualCost: { micros: report.gatewayActualMicros, currency: "USD" } }),
      ...closedByOf(read, report.runId),
    };
    const missing = read === undefined ? 0 : (report.payload as { usageMissingCalls?: number }).usageMissingCalls ?? 0;
    const record = async (value: MeterEntry, accounting?: UsageAccounting): Promise<boolean> => {
      let last: unknown;
      for (let attempt = 0; attempt < BOOKING_ATTEMPTS; attempt += 1) {
        try { return (await ledger.recordUsage(value, accounting)).counted; } catch (error) { last = error; }
      }
      throw last instanceof Error ? last : new Error("the usage could not be booked");
    };
    // Missing calls have no recoverable R here. Count them without inventing dollars, independently
    // of the priced token total in the same event. Stable ids make a partial/retried batch safe.
    const hasAggregate = missing === 0 || read === undefined || read.reportedMicros !== undefined || Object.values(read.usage.tokens).some(n => n > 0);
    let counted = hasAggregate && await record(entry, read?.estimated ? { status: "estimated" } : undefined);
    if (missing > 0) {
      const pending = await record({ ...entry, entryId: `${entry.entryId}:missing`, usage: { provider: UNREADABLE_USAGE_PROVIDER, modelId: "missing-usage", tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } }, { status: "awaiting_usage", missingCalls: missing });
      counted = pending || counted;
    }
    return counted;
  }

  return {
    bookUsageReport,
    async bookOperationEvents(operation, events) {
      const usages = events.filter((event) => event.type === USAGE_EVENT_TYPE);
      if (usages.length === 0) return { booked: 0, unreadable: 0 };
      const taskId = await taskOfOperation(deps.store, operation);
      if (taskId === undefined) throw new Error(NO_TASK_FOR_USAGE);
      // LOST-RUN-ACTUAL-SPEND: a run already settled at the gateway's actual figure (`usage:<run>:settled`, modelId `gateway-actual`) holds everything the run spent: a worker's late report describes the same calls and is
      // acknowledged, not booked (booking it would count them twice); so is a late report of a model the run's true-up covers (RUN-TRUEUP).
      let booked = 0;
      let unreadable = 0;
      for (const event of await usagesNotYetSettled(deps.store, operation, taskId, usages)) {
        // The same event sent again (a retried batch) has the same time and payload, so the same entry id: it is counted once.
        const digest = createHash("sha256").update(`${event.timestamp}\n${JSON.stringify(event.payload) ?? "null"}`).digest("hex").slice(0, 40);
        const at = typeof event.timestamp === "string" && !Number.isNaN(Date.parse(event.timestamp)) ? new Date(Date.parse(event.timestamp)).toISOString() : (deps.now?.() ?? new Date()).toISOString();
        if (readUsagePayload(event.payload) === undefined) unreadable += 1;
        // A checkpoint (the spend so far of a session still going) has an entry id of its own kind, so a run is never taken as reported in full by its checkpoints alone (`runsOwed`).
        const checkpoint = (event.payload as { checkpoint?: unknown } | null)?.checkpoint === true;
        // A `final` report counts on the run's checkpoints only when the ledger holds one (booked before it, in this batch or an earlier one).
        const final = (event.payload as { final?: unknown } | null)?.final === true;
        const checkpointsBooked = final && (await deps.store.query({ pk: costPartition(operation.companyId, taskId), sk: { op: "beginsWith", prefix: `ENTRY#${CHECKPOINT_ENTRY_PREFIX}:${operation.id}:` }, limit: 1 })).items.length > 0;
        // Each session books its own reported cost; the gateway's figure for the run comes in once, after the run has ended (`trueUpRun`).
        const entryId = `${checkpoint ? CHECKPOINT_ENTRY_PREFIX : "usage"}:${operation.id}:${digest}`;
        if (await bookUsageReport({ companyId: operation.companyId, taskId, entryId, at, payload: event.payload, checkpointsBooked, runId: operation.id })) booked += 1;
      }
      return { booked, unreadable };
    },
    async trueUpRun(operation) {
      const trued: string[] = [];
      // A run marked unflushed (stopped or closed before its usage arrived) is the lost-run settle's to settle from the gateway's figure: truing it up too could race that settle's own sum.
      const reader = operation.usageUnflushed === true ? undefined : deps.gatewayActuals;
      if (reader === undefined) return { trued };
      const taskId = await taskOfOperation(deps.store, operation);
      if (taskId === undefined) return { trued };
      const actuals = await reader({ id: operation.id, companyId: operation.companyId, taskId, createdAt: operation.createdAt }).catch(() => undefined);
      if (actuals === undefined) return { trued };
      const holds = createLedgerHolds(deps.store);
      for (let round = 0; round < TRUE_UP_ROUNDS; round += 1) {
        const basis = await trueUpBasisOf(deps.store, operation, taskId);
        // One model at a time, each against the total it was worked out from: a model the gateway has no final figure for, or one already trued up, is left as it is.
        const due = basis === undefined ? undefined : [...basis.booked].find(([key]) => !basis.trued.has(key) && actuals.has(key));
        if (basis === undefined || due === undefined) return { trued };
        const [key, sessions] = due;
        // The gateway's figure less the sessions' own: above zero (calls the worker did not price in full) or below (a session priced above it, such as a model with no price row). The model's total is the gateway's figure, never below zero.
        const answer = await recordRunTrueUp({ store: deps.store, holds, ...(deps.now === undefined ? {} : { now: deps.now }) }, {
          companyId: operation.companyId, taskId, entryId: trueUpEntryId(operation.id, key), at: (deps.now?.() ?? new Date()).toISOString(), modelId: key, micros: actuals.get(key)! - sessions, revision: basis.revision, sessionDays: [...basis.days.get(key)!],
        });
        if (answer === "counted") trued.push(key);
      }
      throw new Error("the run's true-up could not be booked");
    },
  };
}
