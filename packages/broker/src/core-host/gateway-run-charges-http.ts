// LOST-RUN-ACTUAL-SPEND: the model gateway's own record of one run's calls, read for the ACTUAL figure of a run whose usage never reached the broker (a lost run, a Stop the worker did not answer, a
// run that sent no report). Rovara counts only what was actually spent, and the gateway is where every call is settled.
//
//   GET <gateway origin>/v1/service/companies/<company>/runs/<operationId>/charges?task=<taskId>
//     ->  200 { version: 1, operationId, seen: boolean, complete: boolean, indexedSince: ISO time, receipts: [ChargeReceiptV1, ...] }      (GATEWAY-RUN-CHARGES-ROUTE; Cloud serves it)
//     ->  404 for a run the route does not know / 501 when the route is not served at all
//     ->  TE3: 404 {"error":{"type":"run_unknown"},"allHeldSince"} is the gateway's signed word that the route is served and has no record of the run (`RunUnknown`, read only by the wide reader)
//
// The contract the route must keep (the Code reader trusts it, so a $0 here is a final $0):
//   `seen`      true ONLY when the gateway has recorded at least one call for the run, or has positively recorded that the run made none. A run the gateway never saw (a call still in flight upstream, a run that did not
//               use the gateway) is 404 or `seen: false`; the reader treats `seen: false` as UNKNOWN, never as nothing spent.
//   `complete`  the gateway's own word that it holds no call of the run still open (every call it served is settled, or is its own estimate).
//   `indexedSince` when the gateway began indexing calls by run. A run that STARTED before it can read as complete with a smaller sum than it spent (its early calls were never indexed), so such a run is UNKNOWN to
//               the settler, never a final sum (`lost-run-actual.ts`). REQUIRED: a 200 with no `indexedSince`, or one that is not a time, does not read (unknown: the run could have spent before the index began).
//   `receipts`  one ChargeReceiptV1 per call.
// The read is signed with the install's task key like the gateway's other service reads (audience `rovara-model-gateway-run-charges`).
// Answers: a figure (`RunCharges`); `"not_served"` for 404/501 (the route does not exist or does not know the run: there is no actual to be had, so the settler counts as it did before this lane, at the grace); undefined for anything
// else (a failed, refused, slow or unreadable read): "no actual figure yet", the spend stays unreadable (fail closed) and, after the wait, is counted as the hold's room, marked an estimate.
//
// What comes back is reduced to ONE figure: the sum of the receipts' own amounts. A receipt that does not parse, that names another company, task or run, a currency other than USD, or an amount that is not
// available makes the whole read undefined: a figure is never taken from part of a record (rule 8: unknown top-level fields are ignored; each receipt is read by the shared strict reader).
import { OrgIdSchema, canonicalModelName, chargeValue, parseChargeReceiptV1 } from "@agentx/contracts";
import { readGatewayUrl } from "./gateway-model-access.js";
import type { OfferedModelsHttpInputs } from "./offered-models-http.js";
import { GatewayAnswerUnusableError, gatewayRequest, moneyReadDetailOf, readMoney, unusableStatus } from "./gateway-read-retry.js";

export const RUN_CHARGES_AUDIENCE = "rovara-model-gateway-run-charges";
const BODY_MAX_BYTES = 1_048_576;
const RECEIPTS_MAX = 500;
const ID = /^[A-Za-z0-9_.:-]{1,200}$/u;
const WORDS = "the run's charges could not be read";

/** What the gateway's record of one run comes to. */
export interface RunCharges {
  /** The gateway holds no call of the run still open: nothing more will be added. */
  complete: boolean;
  /** The sum of the receipts' amounts, in USD micros. */
  actualMicros: number;
  /** Every receipt is final (none is the gateway's own estimate or awaits its usage). */
  final: boolean;
  calls: number;
  /** The sum and finality of the receipts of each model (by `usageModelKey` of the receipt's model): the gateway's actual figure per model, for the usage booking. */
  byModel?: ReadonlyMap<string, { micros: number; final: boolean }>;
  /** Each receipt's own time (when the gateway took the call: `occurredAt`), amount and status, in the record's order (`tier-review-estimate.ts` reads a tier review call's own run: every receipt in it is that call's). */
  receipts?: ReadonlyArray<{ occurredAtMs: number; micros: number; status: "final" | "estimated" | "awaiting_usage" }>;
  /** When the gateway began indexing calls by run (ms since the epoch); a run created before it is unknown. */
  indexedSinceMs: number;
}
export type GatewayRunChargesReader = (companyId: string, taskId: string, operationId: string) => Promise<RunCharges | "not_served" | undefined>;
/**
 * TE3: the gateway's signed word that the route IS served and holds no record of the run for this company and task (its 404 `run_unknown`): every hold of a call that began after `allHeldSinceMs` is indexed under its run in
 * the hold's own transaction, so such a call with no record was never held. A plain 404 (an older gateway, a load balancer, no route) stays "not_served": nothing is proven by it.
 */
export interface RunUnknown { allHeldSinceMs: number }
/** TE3: the gateway's route answered its own "run_unreadable" 503: it has a record of the run that it cannot read whole (a review session's hold with no run receipt, too many calls, a store that did not answer). */
export interface RunUnreadable { runUnreadable: true }
/** The reader that also tells those two apart (the tier review settle, `tier-review-estimate.ts`); every other reader takes the narrow answer (`narrowRunReader`). */
export type GatewayRunReader = (companyId: string, taskId: string, operationId: string) => Promise<RunCharges | RunUnknown | RunUnreadable | "not_served" | undefined>;
export const isRunUnknown = (answer: unknown): answer is RunUnknown => typeof answer === "object" && answer !== null && typeof (answer as Partial<RunUnknown>).allHeldSinceMs === "number";
export const isRunUnreadable = (answer: unknown): answer is RunUnreadable => typeof answer === "object" && answer !== null && (answer as Partial<RunUnreadable>).runUnreadable === true;
/** The narrow reader over the wide one: "run unknown" reads as "not_served" and "unreadable" as no answer, exactly what this reader answered before TE3. */
export function narrowRunReader(reader: GatewayRunReader): GatewayRunChargesReader {
  return async (companyId, taskId, operationId) => {
    const answer = await reader(companyId, taskId, operationId);
    return isRunUnknown(answer) ? "not_served" : isRunUnreadable(answer) ? undefined : answer;
  };
}

/** One name for a model across the worker's report and the gateway's receipt (`us.amazon.ergo-1.0` and `amazon.ergo-1.0` read the same; an id both sides spell alike always matches). */
export const usageModelKey = (modelId: string): string => canonicalModelName({ provider: "amazon-bedrock", modelId });

/** The sum of the receipts' amounts and whether every one is final, in all and per model; undefined when any receipt does not read, names another company, task or run, is not USD or has no amount. */
function sumReceipts(receipts: readonly unknown[], expected: { companyId: string; taskId: string; operationId: string }): { actualMicros: number; final: boolean; byModel: ReadonlyMap<string, { micros: number; final: boolean }>; receipts: NonNullable<RunCharges["receipts"]> } | undefined {
  let actualMicros = 0;
  let final = true;
  const byModel = new Map<string, { micros: number; final: boolean }>();
  const calls: Array<NonNullable<RunCharges["receipts"]>[number]> = [];
  for (const raw of receipts) {
    const receipt = parseChargeReceiptV1(raw);
    if (receipt === undefined || receipt.companyId !== expected.companyId || receipt.taskId !== expected.taskId || receipt.operationId !== expected.operationId || receipt.currency !== "USD") return undefined;
    const amount = chargeValue(receipt.amountMicros);
    if (amount === undefined) return undefined;
    actualMicros += amount;
    if (!Number.isSafeInteger(actualMicros)) return undefined;
    if (receipt.status !== "final") final = false;
    const key = usageModelKey(receipt.model.modelId);
    const kept = byModel.get(key) ?? { micros: 0, final: true };
    byModel.set(key, { micros: kept.micros + amount, final: kept.final && receipt.status === "final" });
    calls.push({ occurredAtMs: Date.parse(receipt.occurredAt), micros: amount, status: receipt.status });
  }
  return { actualMicros, final, byModel, receipts: calls };
}

/** The figure of a body, or undefined when any part of it does not read (see the file comment). Pure. */
export function readRunCharges(body: unknown, expected: { companyId: string; taskId: string; operationId: string }): RunCharges | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;
  const receipts = record["receipts"];
  if (record["version"] !== 1 || record["operationId"] !== expected.operationId || typeof record["complete"] !== "boolean" || typeof record["seen"] !== "boolean" || !Array.isArray(receipts) || receipts.length > RECEIPTS_MAX) return undefined;
  // A run the gateway never saw is unknown: neither a final $0 (an empty record) nor a figure.
  if (record["seen"] !== true) return undefined;
  const sum = sumReceipts(receipts as unknown[], expected);
  const since = record["indexedSince"];
  if (sum === undefined || typeof since !== "string" || !Number.isFinite(Date.parse(since))) return undefined;
  return { complete: record["complete"], ...sum, calls: receipts.length, indexedSinceMs: Date.parse(since) };
}

/** The time after which a "run unknown" 404 says every hold is in the run index (ms), or undefined when the answer is not that one (any other 404 proves nothing). */
function runUnknownSince(answer: { status: number; errorType?: string; body?: unknown }): number | undefined {
  if (answer.status !== 404 || answer.errorType !== "run_unknown" || answer.body === null || typeof answer.body !== "object") return undefined;
  const since = (answer.body as { allHeldSince?: unknown }).allHeldSince;
  const ms = typeof since === "string" ? Date.parse(since) : Number.NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

type RunReaderInput = Omit<OfferedModelsHttpInputs, "signer" | "issuer"> & { signing: () => { signer: OfferedModelsHttpInputs["signer"]; issuer: string } | undefined };

/**
 * The wide reader over the gateway's route (TE3). A "run unknown" 404 is `RunUnknown`; any other 404, or a 501, is "not_served"; the route's own 503 after the retry is `RunUnreadable`; a read that fails otherwise, is refused,
 * is slow or does not read answers undefined. Never cached: a figure is read when it is needed. MONEY-READ: the shared client (one try held to its time, one quick retry of a read that FAILED, why logged).
 */
export function gatewayRunReader(input: RunReaderInput): GatewayRunReader {
  return async (companyId, taskId, operationId) => {
    if (!OrgIdSchema.safeParse(companyId).success || !ID.test(taskId) || !ID.test(operationId)) return undefined;
    const signing = input.signing();
    if (signing === undefined) return undefined;
    try {
      return await readMoney("run_charges", { timeoutMs: input.timeoutMs, pauseMs: input.retryPauseMs, log: input.log, words: WORDS }, async ({ signal }): Promise<RunCharges | RunUnknown | "not_served"> => {
        const answer = await gatewayRequest({ inputs: { ...input, ...signing }, companyId, audience: RUN_CHARGES_AUDIENCE, path: `/v1/service/companies/${companyId}/runs/${encodeURIComponent(operationId)}/charges?${new URLSearchParams({ task: taskId }).toString()}`, maxBytes: BODY_MAX_BYTES, words: WORDS, answerStatuses: [404, 501] }, signal);
        const unknownSince = runUnknownSince(answer);
        if (unknownSince !== undefined) return { allHeldSinceMs: unknownSince };
        if (answer.status === 404 || answer.status === 501) return "not_served";
        if (answer.status !== 200) throw unusableStatus(WORDS, answer);
        const charges = readRunCharges(answer.body, { companyId, taskId, operationId });
        if (charges === undefined) throw new GatewayAnswerUnusableError(WORDS, { reason: "unread_record", status: 200 });
        return charges;
      });
    } catch (error) {
      // The route's own "run_unreadable" 503 (its fixed `error.type`), still so after the retry: the gateway has a record of the run it cannot read whole. A draining gateway's or a load balancer's 503 carries no such code and stays unknown.
      const detail = moneyReadDetailOf(error);
      return detail.status === 503 && detail.bodyReason === "run_unreadable" ? { runUnreadable: true } : undefined;
    }
  };
}

/** The reader over the gateway's route: the wide reader's answer, narrowed to what every lost-run reader takes (a 404 or 501 is "not_served"; anything else that is not a figure is undefined). */
export function gatewayRunChargesReader(input: RunReaderInput): GatewayRunChargesReader {
  return narrowRunReader(gatewayRunReader(input));
}

/** The reader for a root: the gateway's origin from the environment and the task-key signer it already holds; undefined where either is missing (no reader: the settler counts what it can without the gateway). */
export function gatewayRunChargesReaderFromEnvironment(env: NodeJS.ProcessEnv, tokens: (() => { signer: OfferedModelsHttpInputs["signer"]; issuer: string } | undefined) | undefined, fetchImpl?: typeof fetch): GatewayRunChargesReader | undefined {
  const wide = gatewayRunReaderFromEnvironment(env, tokens, fetchImpl);
  return wide === undefined ? undefined : narrowRunReader(wide);
}
/** Both readers for a root over one wide reader (TE3): `wide` for the tier review settle, `narrow` for every lost-run reader; both undefined where the origin or the signer is missing. */
export function gatewayRunReadersFromEnvironment(env: NodeJS.ProcessEnv, tokens: (() => { signer: OfferedModelsHttpInputs["signer"]; issuer: string } | undefined) | undefined): { wide?: GatewayRunReader; narrow?: GatewayRunChargesReader } {
  const wide = gatewayRunReaderFromEnvironment(env, tokens);
  return wide === undefined ? {} : { wide, narrow: narrowRunReader(wide) };
}
/** The wide reader for a root (TE3, the tier review settle): as above, undefined where the origin or the signer is missing. */
export function gatewayRunReaderFromEnvironment(env: NodeJS.ProcessEnv, tokens: (() => { signer: OfferedModelsHttpInputs["signer"]; issuer: string } | undefined) | undefined, fetchImpl?: typeof fetch): GatewayRunReader | undefined {
  const url = readGatewayUrl(env);
  if (typeof url !== "string" || tokens === undefined) return undefined;
  return gatewayRunReader({ gatewayUrl: url, signing: tokens, ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }) });
}

/**
 * The gateway's actual figures for one run, by model (`usageModelKey`): what the usage booking prefers to its own price table. Only a record the gateway calls complete, that the run's own start is inside
 * its index (`indexedSince`), and in which every receipt of the model is final; a model with any estimate in it has no figure (the booking then prices as before). Anything unread: undefined.
 */
export type GatewayRunActuals = (run: { id: string; companyId: string; taskId: string; createdAt?: string | undefined }) => Promise<ReadonlyMap<string, number> | undefined>;
export function gatewayRunActualsFrom(reader: GatewayRunChargesReader): GatewayRunActuals {
  return async (run) => {
    const answer = await reader(run.companyId, run.taskId, run.id).catch(() => undefined);
    if (answer === undefined || answer === "not_served" || !answer.complete || answer.byModel === undefined) return undefined;
    const created = run.createdAt === undefined ? Number.NaN : Date.parse(run.createdAt);
    if (!Number.isFinite(created) || created < answer.indexedSinceMs) return undefined;
    return new Map([...answer.byModel].flatMap(([key, figure]) => (figure.final ? [[key, figure.micros] as const] : [])));
  };
}
