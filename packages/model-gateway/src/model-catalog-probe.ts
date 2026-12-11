// The tool-calling probe (Gate B): ONE tiny request per newly priced model, with one tool declared and a plain instruction to call it. It is the same request shape the agent route sends
// (the Anthropic body through toConverse / toChatCompletions, so a model that passes here takes the route's own translation), held to a few hundred output tokens and a cost cap.
//
// Rules: seeds are probed like any model (a seed stays offered while it waits and is held back only when its probe fails; gateway-model-catalog.ts); run once per model VERSION (a probe stands for the version it ran against; a new version is probed again; the same one is not unless an operator asks); never for a model
// without an exact price (the cost cap needs the price); never above PROBE_MAX_COST_MICROS for one request or the day's cap for all of them; the spend is Rovara's own and is written
// to the catalog record and the day's spend row (model-catalog-overlay.ts) before the next probe starts. A reasoning model may answer with reasoning blocks, readable or redacted: they
// are read for what they are (recorded as a fact) and never make the probe fail. A throttled or unreachable provider leaves the model unprobed for the next run (nothing recorded).
// This probes the FIRST turn only; a model that needs its reasoning sent back on a later tool turn is still on REASONING_CARRYOVER_MODEL (bedrock-converse.ts), which a later two-turn probe may replace.
import { bedrockConversePath, bedrockInvokePath, BEDROCK_CLAUDE_ID } from "./bedrock-transport.js";
import { BEDROCK_GLOBAL_CONVERSE_ID } from "@preplabsai/rovara-gateway-client/bedrock-model-ids";
import { toConverse } from "./bedrock-converse.js";
import { agentUpstreamRequest, OPENAI_RESPONSES_PATH } from "./agent-openai.js";
import { BEDROCK_ANTHROPIC_VERSION } from "./rovara-ai-call.js";
import { record, whole } from "./model-gateway-token.js";
import type { CatalogModel, CatalogProbe, CatalogSource, ProbeReason, ReasoningSeen } from "./gateway-model-catalog.js";
import type { JsonAnswer } from "./model-catalog-ports.js";
import type { OpenRouterPolicy } from "./openrouter-policy.js";

export const PROBE_TOOL = Object.freeze({ name: "probe_ok", description: "Records that the probe ran.", input_schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } });
export const PROBE_PROMPT = "Call the probe_ok tool with ok set to true. Do not write anything else.";
/** The most one probe may write (a reasoning model thinks first, so not a handful). */
export const PROBE_MAX_OUTPUT_TOKENS = 512;
/** Generous bound on the request's own input (the prompt, the tool and a provider's hidden wrapper). */
export const PROBE_INPUT_TOKENS_BOUND = 400;
/** The dearest one probe may cost in the worst case, in micro-dollars ($0.25), and the default for all of a day's probes ($2). */
export const PROBE_MAX_COST_MICROS = 250_000;
export const PROBE_DAILY_CAP_MICROS_DEFAULT = 2_000_000;
/** At most this many probes in one run (newly priced models and seeds, a few dozen at a time; the day's cap still bounds the spend). */
export const PROBE_MAX_PER_RUN = 30;
/** A refused or failed-to-answer probe is tried again after a week; a model that answered and failed the tool call is not (an operator asks again). */
export const PROBE_RETRY_AFTER_MS = 7 * 86_400_000;
const PROBE_RETRY_REASONS: readonly ProbeReason[] = ["refused", "provider_error"];

export type ProbeKind = "invoke" | "converse" | "openai" | "openai-responses" | "anthropic";
export interface ProbeRequest { kind: ProbeKind; /** The bedrock-runtime path (Bedrock kinds only), or the OpenAI path (Chat Completions or Responses, as the agent route would send the model). */ path?: string; body: Buffer }
const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
/**
 * The structured-output probe (a company's own source, reachable-models-probe.ts): the same one tool, but with three typed fields and one enum, and a plain instruction to fill them. A model that calls it with
 * every value of the right type and the asked value has shown it can fill a required shape; one that calls it wrongly has not. One request answers both questions (does it call a tool, does it fill the shape).
 */
export const STRUCTURED_TOOL = Object.freeze({ name: "probe_record", description: "Records one probe result.", input_schema: { type: "object", properties: { ok: { type: "boolean" }, count: { type: "integer" }, label: { type: "string", enum: ["alpha", "beta"] } }, required: ["ok", "count", "label"] } });
export const STRUCTURED_PROMPT = 'Call the probe_record tool with ok set to true, count set to 3 and label set to "beta". Do not write anything else.';
export type ProbeShape = "tool" | "structured";
const anthropicBody = (model: string | undefined, shape: ProbeShape = "tool") => {
  const tool = shape === "tool" ? PROBE_TOOL : STRUCTURED_TOOL;
  return { ...(model === undefined ? {} : { model }), max_tokens: PROBE_MAX_OUTPUT_TOKENS, messages: [{ role: "user", content: shape === "tool" ? PROBE_PROMPT : STRUCTURED_PROMPT }], tools: [{ name: tool.name, description: tool.description, input_schema: tool.input_schema }] };
};

/** The OpenAI and OpenRouter probes: the agent route's own upstream request for the model (a model the route could not send gives none). */
function chatProbe(source: "openai" | "openrouter", model: Pick<CatalogModel, "name" | "id">, openRouterPolicy: OpenRouterPolicy | undefined, shape: ProbeShape): ProbeRequest | undefined {
  if (source === "openai") {
    // The same choice the agent route makes (agentUpstreamRequest): the GPT-6 line and the Responses-only models are probed on /v1/responses, every other model on Chat Completions.
    const sent = agentUpstreamRequest({ ...anthropicBody(model.id, shape), stream: false }, model.id, PROBE_MAX_OUTPUT_TOKENS, "openai");
    return sent === undefined ? undefined : { kind: sent.path === OPENAI_RESPONSES_PATH ? "openai-responses" : "openai", path: sent.path, body: json(sent.body) };
  }
  // The agent route's own OpenRouter body (Chat Completions with the model's own price ceiling, so a probe can never cost more than its listed price allows); a model with no policy is not probed.
  const sent = openRouterPolicy === undefined ? undefined : agentUpstreamRequest({ ...anthropicBody(model.id, shape), stream: false }, model.id, PROBE_MAX_OUTPUT_TOKENS, "openrouter", openRouterPolicy);
  return sent === undefined ? undefined : { kind: "openai", body: json(sent.body) };
}

/** The probe request for a model, as the route would send it; undefined for a model the route could not send (a malformed id). */
export function probeRequest(source: CatalogSource, model: Pick<CatalogModel, "name" | "id">, openRouterPolicy?: OpenRouterPolicy, shape: ProbeShape = "tool"): ProbeRequest | undefined {
  try {
    if (source === "rovara" && BEDROCK_CLAUDE_ID.test(model.id)) return { kind: "invoke", path: bedrockInvokePath(model.id, false), body: json({ anthropic_version: BEDROCK_ANTHROPIC_VERSION, ...anthropicBody(undefined, shape) }) };
    if (source === "rovara") {
      const converse = toConverse(anthropicBody(undefined, shape), PROBE_MAX_OUTPUT_TOKENS);
      // A company's own Bedrock may allow a non-Claude `global.` profile (reachable-models-sources.ts); Rovara's own list never names one, so for it this changes nothing.
      return converse === undefined ? undefined : { kind: "converse", path: bedrockConversePath(model.id, false, BEDROCK_GLOBAL_CONVERSE_ID.test(model.id)), body: json(converse) };
    }
    if (source === "openai" || source === "openrouter") return chatProbe(source, model, openRouterPolicy, shape);
    return { kind: "anthropic", body: json(anthropicBody(model.id, shape)) };
  } catch { return undefined; }
}

export interface ProbeRead { passed: boolean; reason?: ProbeReason; inputTokens: number; outputTokens: number; reasoning: ReasoningSeen; /** True when nothing was learned about the model (throttled, provider down): leave it unprobed. */ retry?: boolean; /** True when the provider reported no usable token counts: the cost is the worst case. */ usageUnknown?: boolean }
const blocks = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.map(record).filter((b): b is Record<string, unknown> => b !== undefined) : []);
const count = (value: unknown): number | undefined => (whole(value) ? value : undefined);
const worse = (a: ReasoningSeen, b: ReasoningSeen): ReasoningSeen => (a === "redacted" || b === "redacted" ? "redacted" : a === "text" || b === "text" ? "text" : "none");

/** What one answer shows, over a reading of its blocks: the first tool name called and the reasoning seen. Redacted reasoning is a fact, not an error. */
interface Seen { tools: string[]; reasoning: ReasoningSeen }
function seenAnthropic(content: unknown): Seen {
  const seen: Seen = { tools: [], reasoning: "none" };
  for (const b of blocks(content)) {
    if (b.type === "tool_use" && typeof b.name === "string") seen.tools.push(b.name);
    else if (b.type === "thinking") seen.reasoning = worse(seen.reasoning, "text");
    else if (b.type === "redacted_thinking") seen.reasoning = worse(seen.reasoning, "redacted");
  }
  return seen;
}
function seenConverse(content: unknown): Seen {
  const seen: Seen = { tools: [], reasoning: "none" };
  for (const b of blocks(content)) {
    const tool = record(b.toolUse);
    if (tool !== undefined && typeof tool.name === "string") seen.tools.push(tool.name);
    const reasoning = record(b.reasoningContent);
    if (reasoning !== undefined) seen.reasoning = worse(seen.reasoning, reasoning.redactedContent !== undefined && reasoning.reasoningText === undefined ? "redacted" : "text");
  }
  return seen;
}
function verdict(seen: Seen, stop: unknown, usage: { input: number | undefined; output: number | undefined }): ProbeRead {
  const base = { inputTokens: usage.input ?? 0, outputTokens: usage.output ?? 0, reasoning: seen.reasoning, ...(usage.input === undefined || usage.output === undefined ? { usageUnknown: true as const } : {}) };
  if (seen.tools.includes(PROBE_TOOL.name)) return { passed: true, ...base };
  if (seen.tools.length > 0) return { passed: false, reason: "wrong_tool", ...base };
  if (stop === "max_tokens" || stop === "length") return { passed: false, reason: "stopped_early", ...base };
  if (stop === "content_filtered" || stop === "guardrail_intervened" || stop === "content_filter" || stop === "refusal") return { passed: false, reason: "refused", ...base };
  return { passed: false, reason: "no_tool_call", ...base };
}
const UNREADABLE: ProbeRead = { passed: false, reason: "unreadable", inputTokens: 0, outputTokens: 0, reasoning: "none", usageUnknown: true };
function statusRead(status: number): ProbeRead | undefined {
  if (status >= 200 && status < 300) return undefined;
  const transient = status === 408 || status === 429 || status >= 500;
  return { passed: false, reason: status === 400 || status === 403 || status === 404 ? "refused" : "provider_error", inputTokens: 0, outputTokens: 0, reasoning: "none", ...(transient ? { retry: true as const } : {}) };
}

/** A whole Responses answer read for the probe: its `function_call` items (the tools called), its `reasoning` items, the incomplete reason (a cut-off is `max_tokens`), and the usage. */
function classifyResponses(body: Record<string, unknown>): ProbeRead {
  const output = Array.isArray(body.output) ? body.output : undefined;
  if (output === undefined) return UNREADABLE;
  const seen: Seen = { tools: [], reasoning: "none" };
  let refused = false;
  for (const item of blocks(output)) {
    if (item.type === "function_call" && typeof item.name === "string") seen.tools.push(item.name);
    else if (item.type === "reasoning") seen.reasoning = worse(seen.reasoning, "redacted");
    else if (item.type === "message" && blocks(item.content).some((part) => part.type === "refusal")) refused = true;
  }
  const usage = record(body.usage);
  return verdict(seen, responsesStop(body, refused), { input: count(usage?.input_tokens), output: count(usage?.output_tokens) });
}
/** A Responses answer's end in the words `verdict` reads: a cut-off is `max_tokens` (a filtered one `content_filter`), a refusal item `refusal`, anything else a plain stop. */
function responsesStop(body: Record<string, unknown>, refused: boolean): string {
  if (body.status === "incomplete") return record(body.incomplete_details)?.reason === "content_filter" ? "content_filter" : "max_tokens";
  if (refused) return "refusal";
  return body.status === "failed" ? "error" : "stop";
}

/** One answer read for the probe, by the shape the provider speaks. Total over anything the provider sends: an answer that cannot be read is `unreadable`, never a throw. */
export function classifyProbe(kind: ProbeKind, answer: JsonAnswer): ProbeRead {
  const failed = statusRead(answer.status);
  if (failed !== undefined) return failed;
  const body = record(answer.json);
  if (body === undefined) return UNREADABLE;
  if (kind === "invoke" || kind === "anthropic") {
    const usage = record(body.usage);
    return verdict(seenAnthropic(body.content), body.stop_reason, { input: count(usage?.input_tokens), output: count(usage?.output_tokens) });
  }
  if (kind === "converse") {
    const usage = record(body.usage);
    return verdict(seenConverse(record(record(body.output)?.message)?.content), body.stopReason, { input: count(usage?.inputTokens), output: count(usage?.outputTokens) });
  }
  if (kind === "openai-responses") return classifyResponses(body);
  const choice = record(Array.isArray(body.choices) ? body.choices[0] : undefined);
  const message = record(choice?.message);
  const calls = Array.isArray(message?.tool_calls) ? message.tool_calls.map((c) => record(record(c)?.function)?.name).filter((n): n is string => typeof n === "string") : [];
  const usage = record(body.usage);
  const hidden = count(record(usage?.completion_tokens_details)?.reasoning_tokens) ?? 0;
  if (choice === undefined) return UNREADABLE;
  return verdict({ tools: calls, reasoning: hidden > 0 ? "redacted" : "none" }, choice.finish_reason, { input: count(usage?.prompt_tokens), output: count(usage?.completion_tokens) });
}

const MICROS_PER_MTOK = 1_000_000n;
/** Micro-dollars for tokens at a rate in micro-dollars per million tokens, rounded up (never below what was spent). */
export const tokensCostMicros = (tokens: number, microsPerMTok: number): number => Number((BigInt(tokens) * BigInt(microsPerMTok) + MICROS_PER_MTOK - 1n) / MICROS_PER_MTOK);
/** The most one probe of a priced model can cost: the input bound and the whole output allowance, at the model's own rates. */
export const probeWorstCaseMicros = (price: { inputMicrosPerMTok: number; outputMicrosPerMTok: number }): number =>
  tokensCostMicros(PROBE_INPUT_TOKENS_BOUND, price.inputMicrosPerMTok) + tokensCostMicros(PROBE_MAX_OUTPUT_TOKENS, price.outputMicrosPerMTok);
/** What the probe cost: the reported tokens at the model's rates, or the worst case when the provider reported none. */
export function probeCostMicros(read: Pick<ProbeRead, "inputTokens" | "outputTokens" | "usageUnknown">, price: { inputMicrosPerMTok: number; outputMicrosPerMTok: number }): number {
  if (read.usageUnknown === true) return probeWorstCaseMicros(price);
  return tokensCostMicros(read.inputTokens, price.inputMicrosPerMTok) + tokensCostMicros(read.outputTokens, price.outputMicrosPerMTok);
}

/** The day's probe budget (model-catalog-overlay.ts): reserve the worst case before a probe, settle to what it cost after. */
export interface ProbeSpend {
  /** True when `micros` was added to today's spend and stays within the cap (atomically); false when it would pass the cap. */
  reserve(micros: number, capMicros: number): Promise<boolean>;
  /** Adds `delta` (negative: gives back) to today's spend after the probe. */
  settle(delta: number): Promise<void>;
}
export interface ProbeOptions {
  source: CatalogSource;
  /** Sends one probe request and answers as JSON (the provider's port). */
  send(request: ProbeRequest): Promise<JsonAnswer>;
  spend: ProbeSpend;
  now: () => number;
  dailyCapMicros: number;
  maxCostMicros?: number;
  maxProbes?: number;
  /** Models an operator asked to probe again: probed even when this version already ran. */
  forced?: ReadonlySet<string>;
  /** OpenRouter only: the model's own policy (price ceiling, answer limit) from the live list; a model it names none for is left waiting, never probed. */
  openRouterPolicy?: (name: string) => OpenRouterPolicy | undefined;
}
export interface ProbeOutcome { models: CatalogModel[]; ran: number; passed: number; failed: number; spentMicros: number; skipped: number }

/**
 * Whether a model is waiting for a probe: priced, no probe for its current version (or an operator asked again), and either still listed or a seed (a seed the list does not show may still be
 * served by name, so its check still matters).
 */
export function probeDue(model: CatalogModel, forced?: ReadonlySet<string>, now?: number): boolean {
  if (model.price === undefined || (model.goneAt !== undefined && model.origin !== "seed")) return false;
  // An operator's request is answered first. Otherwise, when Bedrock says this account cannot call the model (no access, no quota) a probe would only be refused and costs a request; it is read again when the verdict lifts.
  if (forced?.has(model.name) === true) return true;
  if (model.access !== undefined) return false;
  if (forced?.has(model.name) === true || model.probe === undefined || model.probe.version !== model.version) return true;
  // A probe the provider refused (the account cannot call the model yet, for example a quota still at zero) is tried again a week later, so the model comes back by itself the day access is granted.
  return now !== undefined && !model.probe.passed && PROBE_RETRY_REASONS.includes(model.probe.reason ?? "unreadable") && now - model.probe.at >= PROBE_RETRY_AFTER_MS;
}
const recordOf = (model: CatalogModel, read: ProbeRead, cost: number, options: Pick<ProbeOptions, "now" | "forced">): CatalogProbe => ({
  version: model.version, at: options.now(), passed: read.passed, by: options.forced?.has(model.name) === true ? "operator" : "auto", ...(read.reason === undefined ? {} : { reason: read.reason }),
  inputTokens: read.inputTokens, outputTokens: read.outputTokens, costMicros: cost, reasoning: read.reasoning,
});

/** One model: reserve, send, read, settle. Undefined: nothing was learned (over the day's cap, throttled, or the provider could not be reached) and the model stays waiting. */
async function probeOne(model: CatalogModel, options: ProbeOptions): Promise<{ probe: CatalogProbe; cost: number } | "later"> {
  const price = model.price!;
  const worst = probeWorstCaseMicros(price);
  if (worst > (options.maxCostMicros ?? PROBE_MAX_COST_MICROS)) return { probe: recordOf(model, { passed: false, reason: "over_cost_cap", inputTokens: 0, outputTokens: 0, reasoning: "none" }, 0, options), cost: 0 };
  if (options.source === "openrouter" && options.openRouterPolicy?.(model.name) === undefined) return "later";
  const request = probeRequest(options.source, model, options.openRouterPolicy?.(model.name));
  if (request === undefined) return { probe: recordOf(model, UNREADABLE, 0, options), cost: 0 };
  if (!await options.spend.reserve(worst, options.dailyCapMicros)) return "later";
  let read: ProbeRead;
  try { read = classifyProbe(request.kind, await options.send(request)); } catch { await options.spend.settle(-worst).catch(() => undefined); return "later"; }
  if (read.retry === true) { await options.spend.settle(-worst).catch(() => undefined); return "later"; }
  const cost = Math.min(worst, probeCostMicros(read, price));
  await options.spend.settle(cost - worst);
  return { probe: recordOf(model, read, cost, options), cost };
}

/** Probes the models that are due, one at a time, at most `maxProbes`. Returns the catalog's models with each new probe recorded. */
export async function runProbes(models: readonly CatalogModel[], options: ProbeOptions): Promise<ProbeOutcome> {
  const out = new Map(models.map((m) => [m.name, m]));
  const outcome = { ran: 0, passed: 0, failed: 0, spentMicros: 0, skipped: 0 };
  // Seeds first: a seed is what companies already use (offered while it waits for its check), so a run's limited probes settle those names before any newly discovered model.
  const order = [...models.filter((m) => m.origin === "seed"), ...models.filter((m) => m.origin !== "seed")];
  for (const model of order) {
    if (!probeDue(model, options.forced, options.now())) continue;
    if (outcome.ran >= (options.maxProbes ?? PROBE_MAX_PER_RUN)) { outcome.skipped++; continue; }
    const result = await probeOne(model, options);
    if (result === "later") { outcome.skipped++; continue; }
    outcome.ran++; outcome.spentMicros += result.cost;
    if (result.probe.passed) outcome.passed++; else outcome.failed++;
    out.set(model.name, { ...model, probe: result.probe });
  }
  return { models: [...out.values()], ...outcome };
}
