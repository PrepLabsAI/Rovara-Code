// The tool-use and structured-output check of a model a COMPANY can reach, made with the company's OWN key, role or endpoint (never Rovara's) and kept in the company's snapshot.
//
// One tiny request per model, the same request shape the agent route sends (model-catalog-probe.ts `probeRequest`), with one tool declared that has three typed fields and one enum, and a plain instruction to fill it
// (`STRUCTURED_TOOL`). The answer settles two facts at once: the model called a tool (`toolUse`), and it filled the shape with the right types and the asked values (`structuredOutput`: `tool`, else `none`).
// The provider's own enforcement (`strict`) is never claimed from this check; a source that lists it (OpenRouter's `structured_outputs`) says so itself.
//
// Rules: a model is checked once per version and again after a week; never without an exact price (the cost cap needs it); never above PROBE_MAX_COST_MICROS in the worst case for one request; at most `max` a run, dearest
// first within each maker (see `probeOrder`: the maker's dearest and cheapest first, then the models the Strong and Fast bands pick, so a Fast candidate is checked as well as a Strong one). The spend is the company's
// own, at its provider (a few cents at most for a whole run). An answer that says "no" to the company (403, 404) marks the model unavailable to it, until the next refresh asks again (a refused call is free; nothing is
// carried over); a 400 means the request did not suit the model, not that it cannot work: recorded as `unchecked` and asked again after a short wait; one that says "try later" (429, 5xx, no answer, a 200 that does not
// read) is recorded the same way with a shorter wait. EVERY request sent counts toward `max` and toward the company's day budget (`gate`: reserved at the model's worst case before the send and settled to what it
// cost after, like the catalog's ProbeSpend), so no answer, however it ends, is free of the cap. A model that already has facts keeps them through such an answer: only a real answer replaces a fact. A run stops
// when its abort signal fires or the day's budget is used up. Nothing here logs a key, an address or provider text.
import { callPriceMicros, reachableMessage, REACHABLE_PROBE_AGAIN_AFTER_MS, type ReachableModel, type ReachableReason, type StructuredFact, type ToolUseFact } from "@preplabsai/rovara-gateway-client/reachable-models";
import type { CheckReservation } from "./reachable-models-store.js";
import { PROBE_MAX_COST_MICROS, PROBE_MAX_PER_RUN, STRUCTURED_TOOL, classifyProbe, probeCostMicros, probeWorstCaseMicros, type ProbeKind, type ProbeRequest } from "./model-catalog-probe.js";
import { record } from "./model-gateway-token.js";
import type { JsonAnswer } from "./model-catalog-ports.js";

/** The error a stopped wait throws (named so a failure log can say its class). */
const abortError = (): Error => Object.assign(new Error("aborted"), { name: "AbortError" });
/** `work`, or an AbortError as soon as `signal` fires (the work itself is not cancelled here, its result is just no longer waited for). With no signal: `work`. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) { work.catch(() => undefined); return Promise.reject(abortError()); }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then((value) => { signal.removeEventListener("abort", onAbort); resolve(value); }, (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error instanceof Error ? error : new Error("check failed")); });
  });
}

/** What a tool call in an answer carries: the tool's name and the arguments as an object (undefined when they were not readable as one). */
export interface ToolCall { name: string; input: Record<string, unknown> | undefined }
const objectOf = (value: unknown): Record<string, unknown> | undefined => {
  if (typeof value === "string") { try { return record(JSON.parse(value) as unknown); } catch { return undefined; } }
  return record(value);
};
const blocks = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.map(record).filter((b): b is Record<string, unknown> => b !== undefined) : []);

/** The tool calls an answer holds, by the shape its provider speaks (the same four shapes `classifyProbe` reads). */
export function toolCallsOf(kind: ProbeKind, json: unknown): ToolCall[] {
  const body = record(json);
  if (body === undefined) return [];
  if (kind === "invoke" || kind === "anthropic") return blocks(body.content).filter((b) => b.type === "tool_use" && typeof b.name === "string").map((b) => ({ name: b.name as string, input: objectOf(b.input) }));
  if (kind === "converse") return blocks(record(body.output)?.message === undefined ? [] : record(record(body.output)?.message)?.content).flatMap((b) => { const t = record(b.toolUse); return t !== undefined && typeof t.name === "string" ? [{ name: t.name, input: objectOf(t.input) }] : []; });
  if (kind === "openai-responses") return blocks(body.output).filter((i) => i.type === "function_call" && typeof i.name === "string").map((i) => ({ name: i.name as string, input: objectOf(i.arguments) }));
  const choice = record(Array.isArray(body.choices) ? body.choices[0] : undefined);
  const calls = record(choice?.message)?.tool_calls;
  return Array.isArray(calls) ? calls.flatMap((c) => { const f = record(record(c)?.function); return f !== undefined && typeof f.name === "string" ? [{ name: f.name, input: objectOf(f.arguments) }] : []; }) : [];
}

/** Whether the arguments fill STRUCTURED_TOOL's shape exactly: the asked values, the right types, nothing missing. */
export const filledShape = (input: Record<string, unknown> | undefined): boolean => input !== undefined && input.ok === true && input.count === 3 && input.label === "beta";

export interface StructuredRead {
  toolUse: ToolUseFact; structuredOutput: StructuredFact;
  /** The provider said no to the request itself (403, 404): this company cannot use the model. */
  refused?: true;
  /** A 400: the request did not suit the model. Nothing about the model is settled (asked again soon); it costs nothing. */
  badRequest?: true;
  /** Nothing was learned (throttled, provider down, unreadable): ask again next run. */
  retry?: true;
  inputTokens: number; outputTokens: number; usageUnknown?: true;
}
/** One answer read for the two facts. Total: anything unreadable is `retry`, never a guess. */
export function classifyStructuredProbe(kind: ProbeKind, answer: JsonAnswer): StructuredRead {
  const base = classifyProbe(kind, answer);
  const usage = { inputTokens: base.inputTokens, outputTokens: base.outputTokens, ...(base.usageUnknown === true ? { usageUnknown: true as const } : {}) };
  if (base.retry === true || base.reason === "unreadable" || (answer.status >= 200 && answer.status < 300 ? false : base.reason !== "refused")) return { toolUse: "unchecked", structuredOutput: "unchecked", retry: true, ...usage };
  // 403 and 404: this company's credential cannot use the model. A 400 is the request not suiting the model (a parameter it does not take, a body the route built for another shape): that is not "the model cannot call
  // a tool", so no fact is recorded for seven days. It is `unchecked` and asked again after PROBE_BAD_REQUEST_RETRY_MS.
  if (answer.status === 400) return { toolUse: "unchecked", structuredOutput: "unchecked", badRequest: true, inputTokens: 0, outputTokens: 0 };
  if (answer.status < 200 || answer.status >= 300) return { toolUse: "unchecked", structuredOutput: "unchecked", refused: true, ...usage };
  const call = toolCallsOf(kind, answer.json).find((c) => c.name === STRUCTURED_TOOL.name);
  if (call === undefined) return { toolUse: "failed", structuredOutput: "none", ...usage };
  return { toolUse: "passed", structuredOutput: filledShape(call.input) ? "tool" : "none", ...usage };
}

export interface CompanyProbeOptions {
  /** The request for one model, as the agent route would send it (undefined: this model cannot be sent, it stays unchecked). */
  request(model: ReachableModel): ProbeRequest | undefined;
  /** Sends it with the company's own credential and answers as JSON. A throw means nothing was learned. */
  send(model: ReachableModel, request: ProbeRequest): Promise<JsonAnswer>;
  now(): number;
  /** The most checks one run makes (default PROBE_MAX_PER_RUN). */
  max?: number;
  maxCostMicros?: number;
  /** The model version each check stands for (default: the id). A new version is checked again. */
  versionOf?(model: ReachableModel): string;
  /** Why a refused model (403, 404) is unavailable, from the answer's own status and shape (default `key_cannot_use`). Fixed words only. */
  refusedReason?(model: ReachableModel, answer: JsonAnswer): ReachableReason;
  /** The refresh's abort signal: no check starts after it fires, and a check waited on is given up. */
  signal?: AbortSignal;
  /** The company's day of checks: a check is reserved before it is sent (at its worst case) and settled after. Absent: no day cap (tests of the checks alone). */
  gate?: ProbeGate;
}
/** The company's persisted day budget as a run sees it (the store's `reserveCheck` and `settleCheck`). */
export interface ProbeGate {
  /** Undefined: today's checks or money are used up. A throw means the budget could not be read: the run stops without a word to the company. */
  reserve(micros: number): Promise<CheckReservation | undefined>;
  settle(reservation: CheckReservation, delta: number): Promise<void>;
}
/** A model whose check answered 400 is asked again after this long (a day's refresh asks; an on-demand press within it does not). */
export const PROBE_BAD_REQUEST_RETRY_MS = 6 * 60 * 60_000;
/** A model whose check got no usable answer (throttled, the provider down, no answer, a 200 that does not read) is asked again after this long. */
export const PROBE_RETRY_AFTER_MS = 60 * 60_000;
/** A model a check refused (403, 404) is asked again after this long, unless a person presses Check again. */
export const PROBE_REFUSED_AGAIN_AFTER_MS = 24 * 60 * 60_000;
/** `ran`: requests sent (every one counts, whatever came back). `budgetOut`: the company's day budget was used up (some due checks were left for tomorrow). `gateDown`: the budget could not be read (the run stopped). */
export interface CompanyProbeOutcome { models: ReachableModel[]; ran: number; spentMicros: number; skipped: number; budgetOut: boolean; gateDown: boolean }

const versionOf = (options: CompanyProbeOptions, model: ReachableModel): string => options.versionOf?.(model) ?? model.id;
/** Whether a model waits for its check: usable by this company so far, an exact price, and no fresh check of this version. */
export function checkDue(model: ReachableModel, version: string, nowMs: number): boolean {
  if (model.availability.state === "unavailable" || model.prices === undefined) return false;
  if (model.checkedAt === undefined || model.checkedVersion !== version) return true;
  // A check that answered 400 left the facts `unchecked` with its time: it waits a short while, not a week.
  if (model.toolUse === "unchecked") return nowMs - model.checkedAt >= PROBE_BAD_REQUEST_RETRY_MS || model.checkedAt > nowMs + 60_000;
  return nowMs - model.checkedAt >= REACHABLE_PROBE_AGAIN_AFTER_MS || model.checkedAt > nowMs + 60_000;
}

const maxOf = (rows: readonly { m: ReachableModel; i: number }[]): number => callPriceMicros(rows[0]!.m.prices!, rows[0]!.m);
type Entry = { m: ReachableModel; i: number };
/** One maker's due models in the order they are taken when only some can be: dearest, cheapest, the rule's Strong band pick, its Fast band pick (`first`), then the rest dearest first. */
function makerPicks(rows: readonly Entry[]): { first: Entry[]; rest: Entry[] } {
  const dear = [...rows].sort((a, b) => callPriceMicros(b.m.prices!, b.m) - callPriceMicros(a.m.prices!, a.m) || a.i - b.i);
  const top = dear[0]!;
  const band = (limit: number, of: number): Entry | undefined => dear.find((r) => callPriceMicros(r.m.prices!, r.m) * 100 <= of * limit);
  const strong = band(60, maxOf(dear)) ?? top;
  const fast = band(50, callPriceMicros(strong.m.prices!, strong.m));
  const picks = [top, dear[dear.length - 1]!, strong, ...(fast === undefined ? [] : [fast])];
  const first = picks.filter((r, at) => picks.indexOf(r) === at);
  return { first, rest: dear.filter((r) => !first.includes(r)) };
}
/**
 * The order the due models are checked in, when only some can be (the run's cap). Per maker (a model with no maker is grouped with its source): the dearest first (the Strong end), then the cheapest, then the model the
 * proposal rule would pick as Strong (the dearest at most 60% of the dearest) and as Fast (the dearest at most 50% of that), then the rest dearest first. The makers take turns, the one with the dearest model first, so a
 * run that can check only a few still checks a cheap model of each maker and not only the dearest of the first. A model the source's own list says takes no tools is left out (nothing to learn, a slot to waste).
 */
export function probeOrder(due: readonly Entry[]): Entry[] {
  const groups = new Map<string, Entry[]>();
  for (const entry of due) {
    if (entry.m.toolUse === "failed") continue;
    const key = entry.m.maker ?? `source:${entry.m.source}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const lists = [...groups.entries()].map(([key, rows]) => ({ key, ...makerPicks(rows) })).sort((a, b) => maxOf(b.first) - maxOf(a.first) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  // Rounds: every maker's first pick, then every maker's second, and so on; the rest of each maker's models follow, dearest first.
  const ordered: Entry[] = [];
  for (const part of ["first", "rest"] as const) {
    const depth = Math.max(0, ...lists.map((l) => l[part].length));
    for (let at = 0; at < depth; at++) for (const l of lists) if (l[part][at] !== undefined) ordered.push(l[part][at]!);
  }
  return ordered;
}

/** The request for one model, or undefined when it must not be sent: a worst case over the cost cap, or a model the source cannot build a request for. */
function requestFor(m: ReachableModel, options: CompanyProbeOptions): ProbeRequest | undefined {
  if (probeWorstCaseMicros(m.prices!) > (options.maxCostMicros ?? PROBE_MAX_COST_MICROS)) return undefined;
  return options.request(m);
}

/** The model after a check that taught nothing about it (a 400, or no usable answer): its facts stand, its time moves so it is asked again after `waitMs` (checkDue's own wait for it, not a week). */
function recordWait(m: ReachableModel, options: CompanyProbeOptions, waitMs: number): ReachableModel {
  const full = m.toolUse === "unchecked" ? PROBE_BAD_REQUEST_RETRY_MS : REACHABLE_PROBE_AGAIN_AFTER_MS;
  return { ...m, checkedAt: options.now() - Math.max(0, full - waitMs), checkedVersion: versionOf(options, m) };
}

/** The model after one check: a refused one unavailable to this company, a 400 still unchecked (with the time, for the short retry), else the facts the answer showed. */
function recordRead(m: ReachableModel, read: StructuredRead, answer: JsonAnswer, options: CompanyProbeOptions): ReachableModel {
  const stamp = { checkedAt: options.now(), checkedVersion: versionOf(options, m) };
  if (read.refused === true) {
    const reason = options.refusedReason?.(m, answer) ?? "key_cannot_use";
    return { ...m, availability: { state: "unavailable", reason, message: reachableMessage(reason, { model: m.displayName ?? m.name }) }, toolUse: "unchecked", structuredOutput: "unchecked", ...stamp };
  }
  if (read.badRequest === true) return recordWait(m, options, PROBE_BAD_REQUEST_RETRY_MS);
  return { ...m, availability: m.availability.state === "unchecked" ? { state: "ready" } : m.availability, toolUse: read.toolUse, structuredOutput: m.structuredOutput === "strict" && read.structuredOutput !== "none" ? "strict" : read.structuredOutput, ...stamp };
}

/** What a request may have cost: nothing came back (it may have been billed: the worst case), a throttle or a refusal (nothing), a 200 that does not read (billed, unknown: the worst case), else the reported tokens. */
function costOf(answer: JsonAnswer | undefined, read: StructuredRead | undefined, price: NonNullable<ReachableModel["prices"]>): number {
  const worst = probeWorstCaseMicros(price);
  if (answer === undefined || read === undefined) return worst;
  if (read.retry === true) return answer.status >= 200 && answer.status < 300 ? worst : 0;
  return read.refused === true || read.badRequest === true ? 0 : Math.min(worst, probeCostMicros(read, price));
}

/** What one check sent: the model after it, what it may have cost, and whether the day's budget was out or could not be read (then nothing was sent). */
type OneCheck = { sent: true; model: ReachableModel; cost: number } | { sent: false; budgetOut: boolean; gateDown: boolean };

/** One check: reserve at the worst case, send, read, settle to what it cost. From the send on, the request counts toward the run's cap and the day's budget however it ends. */
async function checkOne(m: ReachableModel, request: ProbeRequest, options: CompanyProbeOptions): Promise<OneCheck> {
  const price = m.prices!;
  const worst = probeWorstCaseMicros(price);
  let hold: CheckReservation | undefined;
  if (options.gate !== undefined) {
    try { hold = await options.gate.reserve(worst); } catch { return { sent: false, budgetOut: false, gateDown: true }; }
    if (hold === undefined) return { sent: false, budgetOut: true, gateDown: false };
  }
  let answer: JsonAnswer | undefined;
  try { answer = await untilAborted(options.send(m, request), options.signal); } catch { answer = undefined; }
  const read = answer === undefined ? undefined : classifyStructuredProbe(request.kind, answer);
  const cost = costOf(answer, read, m.prices!);
  if (hold !== undefined) await options.gate!.settle(hold, cost - worst).catch(() => undefined);
  const model = answer === undefined || read === undefined || read.retry === true ? recordWait(m, options, PROBE_RETRY_AFTER_MS) : recordRead(m, read, answer, options);
  return { sent: true, model, cost };
}

/** Checks the models that are due, one at a time, in `probeOrder`, at most `max` requests, and none after the abort signal fires or the day's budget is used up. Returns every model, the checked ones with their facts (a refused one marked unavailable to this company). */
export async function runCompanyProbes(models: readonly ReachableModel[], options: CompanyProbeOptions): Promise<CompanyProbeOutcome> {
  const out = new Map(models.map((m, i) => [i, m]));
  const order = probeOrder(models.map((m, i) => ({ m, i })).filter(({ m }) => checkDue(m, versionOf(options, m), options.now())));
  let ran = 0; let spent = 0; let skipped = 0; let budgetOut = false; let gateDown = false;
  for (const { m, i } of order) {
    const request: ProbeRequest | undefined = options.signal?.aborted === true || ran >= (options.max ?? PROBE_MAX_PER_RUN) || budgetOut || gateDown ? undefined : requestFor(m, options);
    const made: OneCheck | undefined = request === undefined ? undefined : await checkOne(m, request, options);
    if (made === undefined || !made.sent) { skipped++; budgetOut ||= made?.budgetOut === true; gateDown ||= made?.gateDown === true; continue; }
    ran++; spent += made.cost;
    out.set(i, made.model);
  }
  return { models: [...out.values()], ran, spentMicros: spent, skipped, budgetOut, gateDown };
}
