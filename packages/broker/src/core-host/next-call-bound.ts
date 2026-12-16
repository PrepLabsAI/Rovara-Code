// The most the NEXT model call of a task can cost, for the pre-call spend check (LIMIT-001): a task is stopped with its limit's reason BEFORE a call that could carry it past the limit, instead of after the booking
// of a call that did. It is the worker governors' own estimate (`estimateNextTurnCents`: the whole context at the dearest input rate, plus the full output cap at the output rate) over the rates the gateway quotes
// the company's models at. A step with no quote is bounded at the dearest quoted model the company can use for that job (else the dearest in its price list), never left out. A figure that cannot be had at all is
// undefined, and the check then STOPS the run as unknown spend (an unknown spending bound fails closed; the post-booking stop is the backstop either way).
import { NEXT_CALL_FIRST_INPUT_TOKENS, NEXT_CALL_MARGIN_TOKENS, NEXT_CALL_MAX_OUTPUT_TOKENS, agentModelIdentity, agentModelName, estimateNextTurnCents, modelCompany, STAGE_IDS, type InvocationModelRoute, type DocumentStore, type StageId, type TaskModelChange } from "@agentx/contracts";
import type { StageRates, TokenRates } from "../core/cost/token-profile.js";
import { RATE_READ_FAILED, quoteOfRead, readStateOf, type PreviewRateReader } from "./start-estimates-rate-read.js";
import { hostedPreviewContext } from "./start-estimates.js";
import { modelSelectionPolicyKey, readModelSelectionPolicy } from "../core/model-selection/policy-store.js";
import { storedOfferedList } from "./stored-agent-model-choice.js";
import { previewRateReaderFromEnvironment } from "./start-estimates-rate-read.js";
import { companyEngineModelRoute, type EngineModelOfferedReader } from "./company-engine-model.js";
import { gatewayModelAccessFromEnvironment, gatewayModelRoute } from "./gateway-model-access.js";
import type { TaskKeyTokens } from "./offered-models-http.js";
import { GatewayReadFailedError } from "./gateway-read-retry.js";

/** The context a call is bounded at when the broker does not know it: a first turn's size (the setup meter's own default, 20,000) plus the margin it adds for the turn's growth. */
export const NEXT_CALL_INPUT_TOKENS = NEXT_CALL_FIRST_INPUT_TOKENS + NEXT_CALL_MARGIN_TOKENS;
export { NEXT_CALL_MAX_OUTPUT_TOKENS };
const MICROS_PER_CENT = 10_000;
const MEMO_MS = 60_000;
/** The fixed words of a bound whose rate quote got no answer from the gateway. */
export const NEXT_CALL_READ_FAILED = "the next call's cost could not be read";

/** What the next call of a company's task may cost at most, in micro-dollars; undefined when it cannot be worked out. */
/** `project` is the task's own project (its model choice and rates are the ones that apply), never a stand-in. */
/** `modelChange` is the task's own change of its models (when a person made one): the next call is bound on the model it names, so a dearer model is counted before the call. */
/** `taskId` is the task the bound is for (a reader that asks the broker names it; the broker's own reader does not need it). */
export type NextCallReader = (companyId: string, project: string, modelChange?: TaskModelChange, taskId?: string) => Promise<number | undefined>;

/** The rates a call of this many input tokens is charged: the base, or the dearest long-context band it is above. */
const ratesFor = (rates: StageRates, inputTokens: number): TokenRates =>
  [...(rates.longContext ?? [])].filter((band) => inputTokens > band.aboveInputTokens).sort((a, b) => a.aboveInputTokens - b.aboveInputTokens).at(-1)?.rates ?? rates;

/** The most one call can cost at these rates (rates are micro-dollars per million tokens), rounded up to the cent like the worker's estimate, in micro-dollars. */
export function nextCallMaxMicros(rates: StageRates, inputTokens = NEXT_CALL_INPUT_TOKENS, maxOutputTokens = NEXT_CALL_MAX_OUTPUT_TOKENS): number | undefined {
  const applied = ratesFor(rates, inputTokens);
  const cents = estimateNextTurnCents({ inputTokens, maxOutputTokens, inputPerMTok: Math.max(applied.input, applied.cacheRead, applied.cacheWrite) / 1_000_000, outputPerMTok: applied.output / 1_000_000 });
  return Number.isFinite(cents) ? cents * MICROS_PER_CENT : undefined;
}

/** How the broker's check of the company's models stands now: when it was made, and whether it has run out. Unreadable or absent: null. */
async function checkState(store: Pick<DocumentStore, "get">, companyId: string, now: number): Promise<[number, boolean] | null> {
  const check = (await store.get(modelSelectionPolicyKey(companyId as never)).catch(() => undefined))?.["agentModelValidation"];
  if (typeof check !== "object" || check === null || Array.isArray(check)) return null;
  const { validatedAt, expiresAt } = check as { validatedAt?: unknown; expiresAt?: unknown };
  return typeof validatedAt === "number" && typeof expiresAt === "number" ? [validatedAt, expiresAt <= now] : null;
}

/** A read the bound depends on that failed (a quote, the company's model setting or its list): never "not priced" and never an empty list; the bound is then unknown. */
const FAILED = Symbol("read failed");

/** The model names a company's sources offered at its last check (whatever its age), the stand-in's only source of models. No check stored yet: none. A row that cannot be read, or a stored list that does not read: FAILED. */
async function offeredNamesOf(store: DocumentStore, companyId: string): Promise<string[] | typeof FAILED> {
  let row: Awaited<ReturnType<DocumentStore["get"]>>;
  try { row = await store.get(modelSelectionPolicyKey(companyId)); } catch { return FAILED; }
  if (row === undefined || row["agentModelValidation"] === undefined) return [];
  try { return ((await storedOfferedList({ store: { get: async () => row }, companyId: companyId })(companyId)) as { models: Array<{ model: string }> }).models.map((entry) => entry.model); } catch { return FAILED; }
}

/** The names a job may run on by the company's rules: its locked model alone, else the offered models of the AI companies it allows. Unreadable rules: FAILED (a lock cannot be ruled out). */
async function namesForJob(store: DocumentStore, companyId: string, stage: StageId, offered: readonly string[]): Promise<string[] | typeof FAILED> {
  try {
    const policy = await readModelSelectionPolicy(store, companyId);
    const setting = policy.stepOverrides[stage];
    if (setting?.locked === true && setting.model !== undefined) return [agentModelName(setting.model) ?? setting.model.modelId];
    const allowed = policy.rules.makersAllowed;
    return allowed === "all" ? [...offered] : offered.filter((name) => allowed.includes(modelCompany(agentModelIdentity(name))));
  } catch { return FAILED; }
}

/**
 * The most one call can cost over every step: the steps' own bounds, and for a step the gateway has no price for ("not priced") the dearest quoted model its job may run on, else the dearest the company's sources offer (and the install's
 * own model). Undefined where a step has no price and nothing at all is quoted, and wherever a quote read for a stand-in FAILED (the dearest of what could be read may be lower than the one that could not: the bound is unknown).
 * The same where the company's model setting or its stored list cannot be read (a lock or a dearer model cannot be ruled out). (A step's own failed read never reaches here: the reader answers unknown before it.)
 */
async function withStandIns(input: { store: DocumentStore; defaultRoute: (companyId: string) => Promise<InvocationModelRoute | undefined>; rateQuote: PreviewRateReader }, companyId: string, bounds: ReadonlyArray<number | undefined>, jobs: readonly StageId[] = STAGE_IDS): Promise<number | undefined> {
  const known = bounds.filter((bound): bound is number => bound !== undefined);
  if (known.length === bounds.length) return Math.max(...known);
  const offered = await offeredNamesOf(input.store, companyId);
  if (offered === FAILED) return undefined;
  const alias = (await input.defaultRoute(companyId).catch(() => undefined))?.alias;
  // A model's bound: a number (quoted), undefined (the gateway has no price for it), or FAILED (its quote could not be read).
  const quoted = new Map<string, Promise<number | undefined | typeof FAILED>>();
  const boundOf = (name: string): Promise<number | undefined | typeof FAILED> => {
    let pending = quoted.get(name);
    if (pending === undefined) {
      pending = input.rateQuote(companyId, name).then((read) => { const state = readStateOf(read); const quote = quoteOfRead(read); return state === "read_failed" ? FAILED : quote === undefined ? undefined : nextCallMaxMicros(quote.rates); }, () => FAILED);
      quoted.set(name, pending);
    }
    return pending;
  };
  const dearest = async (names: readonly string[]): Promise<number | undefined | typeof FAILED> => {
    const reads = await Promise.all(names.map(boundOf));
    if (reads.includes(FAILED)) return FAILED;
    const found = reads.filter((bound): bound is number => typeof bound === "number");
    return found.length === 0 ? undefined : Math.max(...found);
  };
  let every: Promise<number | undefined | typeof FAILED> | undefined;
  const everyDearest = (): Promise<number | undefined | typeof FAILED> => (every ??= dearest([...new Set([...offered, ...(alias === undefined ? [] : [alias])])]));
  const standIns: number[] = [];
  for (const [index, stage] of jobs.entries()) {
    if (bounds[index] !== undefined) continue;
    const names = await namesForJob(input.store, companyId, stage, offered);
    const own = names === FAILED ? FAILED : await dearest(names);
    const standIn = own === undefined ? await everyDearest() : own;
    if (standIn === undefined || standIn === FAILED) return undefined;
    standIns.push(standIn);
  }
  return Math.max(...known, ...standIns);
}

/**
 * The company's Strong model when a step of its setup may move to it on evidence (step-up on, or Lowest cost's security review of a High risk change): no step's choice reads it until that evidence is in, so the bound counts it
 * as one more call a task may make next (a build that steps up). No setup, or no Strong that a step can move to: undefined. A setting that cannot be read: FAILED (a dearer Strong cannot be ruled out).
 */
async function stepUpStrongOf(store: DocumentStore, companyId: string): Promise<string | undefined | typeof FAILED> {
  try {
    const setup = (await readModelSelectionPolicy(store, companyId)).setup;
    const strong = setup?.slots?.strong;
    if (setup === undefined || strong === undefined || (!setup.stepUp && setup.pattern !== "lowest_cost")) return undefined;
    return agentModelName(strong) ?? strong.modelId;
  } catch { return FAILED; }
}

/** The Strong model's own bound (`stepUpStrongOf`): undefined with no Strong to move to, `{ bound: undefined }` when the gateway has no price for it (stood in for like an unpriced step), FAILED when it could not be read. */
async function stepUpStrongBound(store: DocumentStore, rateQuote: PreviewRateReader, companyId: string): Promise<{ bound: number | undefined } | undefined | typeof FAILED> {
  const strong = await stepUpStrongOf(store, companyId);
  if (strong === undefined || strong === FAILED) return strong;
  const read = await rateQuote(companyId, strong).catch(() => RATE_READ_FAILED);
  if (readStateOf(read) === "read_failed") return FAILED;
  const quote = quoteOfRead(read);
  return { bound: quote === undefined ? undefined : nextCallMaxMicros(quote.rates) };
}

/** How many companies' projects the memo holds at most (the latest reading of each is kept; the oldest goes first). */
const MEMO_MAX_ENTRIES = 256;

/**
 * The reader over the gateway's rate quotes: the dearest bound among the models the company's stages run on today (a task may run any of them next). Remembered for a minute: the latest reading of each company and project
 * (the memo is bounded, and a reading that could not be had is never remembered). Without a rate reader: none. A step the gateway has no price for ("not priced") is bounded at the dearest quoted model the company can use for that job, else
 * at the dearest in its price list (every model its sources offer), never a guess at a price and never dropped from the dearest; where nothing at all is quoted the bound is undefined, which the check treats as unknown spend. A step whose
 * quote could not be READ (the gateway answered a failure, or timed out) is no "not priced" step: the bound is unknown, and so is the run's spend (the owner's rule: an unknown spend bound fails closed).
 */
export function nextCallReaderOver(input: { store: DocumentStore; now: () => Date; rateQuote: PreviewRateReader | undefined; defaultRoute: (companyId: string) => Promise<InvocationModelRoute | undefined> }): NextCallReader | undefined {
  const quoteOf = input.rateQuote;
  if (quoteOf === undefined) return undefined;
  const memo = new Map<string, { key: string; at: number; micros: number }>();
  return async (companyId, project, modelChange) => {
    // MONEY-READ: a quote that could not be had because the gateway gave NO answer (after the shared client's retry) makes the bound a read failure (`GatewayReadFailedError`), which the run-start gate asks again for
    // when the run is redelivered; any other bound that cannot be had stays undefined (unknown spend, stopped at once).
    let noAnswer = false;
    const rateQuote: PreviewRateReader = async (company, model) => { const read = await quoteOf(company, model); if (read !== undefined && "state" in read && read.state === "read_failed" && "transient" in read && read.transient === true) noAnswer = true; return read; };
    const unknown = (): undefined => { memo.delete(JSON.stringify([companyId, project])); if (noAnswer) throw new GatewayReadFailedError(NEXT_CALL_READ_FAILED, { reason: "rate_quote" }); return undefined; };
    // The memo is kept per the state of the broker's check of the company's models (when it was made, and whether it has run out): a bound read while the check was out of date is never served once it is made again, nor the other way round.
    const key = JSON.stringify([companyId, project, modelChange ?? null, await checkState(input.store, companyId, input.now().getTime())]);
    const slot = JSON.stringify([companyId, project]);
    const held = memo.get(slot);
    if (held !== undefined && held.key === key && input.now().getTime() - held.at < MEMO_MS) return held.micros;
    let failedRead = false;
    const context = await hostedPreviewContext({ store: input.store, companyId: companyId, project, now: input.now, rateQuote, onRateRead: (_stage, state) => { if (state === "read_failed") failedRead = true; }, defaultRoute: () => input.defaultRoute(companyId), ...(modelChange === undefined ? {} : { modelChange }) });
    if (failedRead) return unknown();
    const bounds = STAGE_IDS.map((stage) => { const rates = context.stages[stage]?.rates; return rates === undefined ? undefined : nextCallMaxMicros(rates); });
    // A step that may move to the company's Strong model counts it too (as a build would run it): a failed read of it is unknown, an unpriced one is stood in for like any unpriced step.
    const strong = await stepUpStrongBound(input.store, rateQuote, companyId);
    if (strong === FAILED) return unknown();
    const micros = await withStandIns({ ...input, rateQuote }, companyId, strong === undefined ? bounds : [...bounds, strong.bound], strong === undefined ? STAGE_IDS : [...STAGE_IDS, "build"]);
    if (micros === undefined) return unknown();
    memo.delete(slot);
    memo.set(slot, { key, at: input.now().getTime(), micros });
    if (memo.size > MEMO_MAX_ENTRIES) memo.delete(memo.keys().next().value as string);
    return micros;
  };
}

/** The reader as an install configures it: the gateway's rate quotes (signed with the task key) and the company's own engine model route. None where the gateway or the task key is not set up. */
export function nextCallReaderFromEnvironment(env: NodeJS.ProcessEnv, taskTokens: (() => TaskKeyTokens | undefined) | undefined, store: DocumentStore, now: () => Date, offered?: EngineModelOfferedReader, onNoSigner?: (companyId: string) => void): NextCallReader | undefined {
  const settings = gatewayModelAccessFromEnvironment(env);
  const install = settings === undefined ? undefined : gatewayModelRoute(settings);
  return nextCallReaderOver({
    store, now, rateQuote: previewRateReaderFromEnvironment(env, taskTokens, onNoSigner),
    defaultRoute: async (companyId) => install === undefined ? undefined : companyEngineModelRoute({ store, companyId: companyId, install, ...(offered === undefined ? {} : { offered }), now: () => now().getTime() }).route(),
  });
}
