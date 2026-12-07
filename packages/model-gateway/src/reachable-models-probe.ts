// The tool-use and structured-output check of a model a COMPANY can reach, made with the company's OWN key, role or endpoint (never Rovara's) and kept in the company's snapshot.
//
// One tiny request per model, the same request shape the agent route sends (model-catalog-probe.ts `probeRequest`), with one tool declared that has three typed fields and one enum, and a plain instruction to fill it
// (`STRUCTURED_TOOL`). The answer settles two facts at once: the model called a tool (`toolUse`), and it filled the shape with the right types and the asked values (`structuredOutput`: `tool`, else `none`).
// The provider's own enforcement (`strict`) is never claimed from this check; a source that lists it (OpenRouter's `structured_outputs`) says so itself.
//
// Rules: a model is checked once per version and again after a week; never without an exact price (the cost cap needs it); never above PROBE_MAX_COST_MICROS in the worst case for one request; at most `max` a run, dearest
// first (the rule's Strong and Fast sit at the dear end). The spend is the company's own, at its provider (a few cents at most for a whole run). An answer that says "no" (400, 403, 404) marks the model unavailable to this
// company; one that says "try later" (429, 5xx, no answer) records nothing, so the next run asks again. Nothing here logs a key, an address or provider text.
import { callPriceMicros, reachableMessage, REACHABLE_PROBE_AGAIN_AFTER_MS, type ReachableModel, type ReachableReason, type StructuredFact, type ToolUseFact } from "@preplabsai/rovara-gateway-client/reachable-models";
import { PROBE_MAX_COST_MICROS, PROBE_MAX_PER_RUN, STRUCTURED_TOOL, classifyProbe, probeCostMicros, probeWorstCaseMicros, type ProbeKind, type ProbeRequest } from "./model-catalog-probe.js";
import { record } from "./model-gateway-token.js";
import type { JsonAnswer } from "./model-catalog-ports.js";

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
  /** The provider said no to the request itself (400, 403, 404): this company cannot use the model. */
  refused?: true;
  /** Nothing was learned (throttled, provider down, unreadable): ask again next run. */
  retry?: true;
  inputTokens: number; outputTokens: number; usageUnknown?: true;
}
/** One answer read for the two facts. Total: anything unreadable is `retry`, never a guess. */
export function classifyStructuredProbe(kind: ProbeKind, answer: JsonAnswer): StructuredRead {
  const base = classifyProbe(kind, answer);
  const usage = { inputTokens: base.inputTokens, outputTokens: base.outputTokens, ...(base.usageUnknown === true ? { usageUnknown: true as const } : {}) };
  if (base.retry === true || base.reason === "unreadable" || (answer.status >= 200 && answer.status < 300 ? false : base.reason !== "refused")) return { toolUse: "unchecked", structuredOutput: "unchecked", retry: true, ...usage };
  // 403 and 404: this company's credential cannot use the model. A 400 is the model not taking the request (no tool support, say): it answered, and it did not call a tool.
  if (answer.status === 400) return { toolUse: "failed", structuredOutput: "none", ...usage };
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
}
export interface CompanyProbeOutcome { models: ReachableModel[]; ran: number; spentMicros: number; skipped: number }

const versionOf = (options: CompanyProbeOptions, model: ReachableModel): string => options.versionOf?.(model) ?? model.id;
/** Whether a model waits for its check: usable by this company so far, an exact price, and no fresh check of this version. */
export function checkDue(model: ReachableModel, version: string, nowMs: number): boolean {
  if (model.availability.state === "unavailable" || model.prices === undefined) return false;
  if (model.checkedAt === undefined || model.checkedVersion !== version || model.toolUse === "unchecked") return true;
  return nowMs - model.checkedAt >= REACHABLE_PROBE_AGAIN_AFTER_MS || model.checkedAt > nowMs + 60_000;
}

/** Checks the models that are due, one at a time, dearest first, at most `max`. Returns every model, the checked ones with their facts (a refused one marked unavailable to this company). */
export async function runCompanyProbes(models: readonly ReachableModel[], options: CompanyProbeOptions): Promise<CompanyProbeOutcome> {
  const out = new Map(models.map((m, i) => [i, m]));
  const order = models.map((m, i) => ({ m, i })).filter(({ m }) => checkDue(m, versionOf(options, m), options.now()))
    .sort((a, b) => callPriceMicros(b.m.prices!) - callPriceMicros(a.m.prices!) || a.i - b.i);
  let ran = 0; let spent = 0; let skipped = 0;
  for (const { m, i } of order) {
    if (ran >= (options.max ?? PROBE_MAX_PER_RUN)) { skipped++; continue; }
    const price = m.prices!;
    if (probeWorstCaseMicros(price) > (options.maxCostMicros ?? PROBE_MAX_COST_MICROS)) { skipped++; continue; }
    const request = options.request(m);
    if (request === undefined) { skipped++; continue; }
    let read: StructuredRead; let answer: JsonAnswer;
    try { answer = await options.send(m, request); read = classifyStructuredProbe(request.kind, answer); } catch { skipped++; continue; }
    if (read.retry === true) { skipped++; continue; }
    ran++; spent += read.refused === true ? 0 : probeCostMicros(read, price);
    const at = options.now();
    if (read.refused === true) {
      const reason = options.refusedReason?.(m, answer) ?? "key_cannot_use";
      out.set(i, { ...m, availability: { state: "unavailable", reason, message: reachableMessage(reason, { model: m.displayName ?? m.name }) }, toolUse: "unchecked", structuredOutput: "unchecked", checkedAt: at, checkedVersion: versionOf(options, m) });
    }
    else out.set(i, { ...m, availability: m.availability.state === "unchecked" ? { state: "ready" } : m.availability, toolUse: read.toolUse, structuredOutput: m.structuredOutput === "strict" && read.structuredOutput !== "none" ? "strict" : read.structuredOutput, checkedAt: at, checkedVersion: versionOf(options, m) });
  }
  return { models: [...out.values()], ran, spentMicros: spent, skipped };
}
