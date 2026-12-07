// The most the NEXT model call of a task can cost, for the pre-call spend check (LIMIT-001): a task is stopped with its limit's reason BEFORE a call that could carry it past the limit, instead of after the booking
// of a call that did. It is the worker governors' own estimate (`estimateNextTurnCents`: the whole context at the dearest input rate, plus the full output cap at the output rate) over the rates the gateway quotes
// the company's models at. A figure that cannot be had is undefined, and the check then does not run (the post-booking stop is the backstop either way).
import { NEXT_CALL_FIRST_INPUT_TOKENS, NEXT_CALL_MARGIN_TOKENS, NEXT_CALL_MAX_OUTPUT_TOKENS, estimateNextTurnCents, STAGE_IDS, type InvocationModelRoute, type DocumentStore, type TaskModelChange } from "@agentx/contracts";
import type { StageRates, TokenRates } from "../core/cost/token-profile.js";
import type { PreviewRateReader } from "./start-estimates-rate-read.js";
import { hostedPreviewContext } from "./start-estimates.js";
import { modelSelectionPolicyKey } from "../core/model-selection/policy-store.js";
import { previewRateReaderFromEnvironment } from "./start-estimates-rate-read.js";
import { companyEngineModelRoute, type EngineModelOfferedReader } from "./company-engine-model.js";
import { gatewayModelAccessFromEnvironment, gatewayModelRoute } from "./gateway-model-access.js";
import type { TokenSigner } from "../developer/tokens.js";

/** The context a call is bounded at when the broker does not know it: a first turn's size (the setup meter's own default, 20,000) plus the margin it adds for the turn's growth. */
export const NEXT_CALL_INPUT_TOKENS = NEXT_CALL_FIRST_INPUT_TOKENS + NEXT_CALL_MARGIN_TOKENS;
export { NEXT_CALL_MAX_OUTPUT_TOKENS };
const MICROS_PER_CENT = 10_000;
const MEMO_MS = 60_000;

/** What the next call of a company's task may cost at most, in micro-dollars; undefined when it cannot be worked out. */
/** `project` is the task's own project (its model choice and rates are the ones that apply), never a stand-in. */
/** `modelChange` is the task's own change of its models (when a person made one): the next call is bound on the model it names, so a dearer model is counted before the call. */
export type NextCallReader = (companyId: string, project: string, modelChange?: TaskModelChange) => Promise<number | undefined>;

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

/**
 * The reader over the gateway's rate quotes: the dearest bound among the models the company's stages run on today (a task may run any of them next). Remembered for a minute per company. Without a rate reader: none, and
 * a company whose stages have no quote reads as undefined (never a guess at a price).
 */
export function nextCallReaderOver(input: { store: DocumentStore; now: () => Date; rateQuote: PreviewRateReader | undefined; defaultRoute: (companyId: string) => Promise<InvocationModelRoute | undefined> }): NextCallReader | undefined {
  if (input.rateQuote === undefined) return undefined;
  const memo = new Map<string, { at: number; micros: number | undefined }>();
  return async (companyId, project, modelChange) => {
    // The memo is kept per the state of the broker's check of the company's models (when it was made, and whether it has run out): a bound read while the check was out of date is never served once it is made again, nor the other way round.
    const key = JSON.stringify([companyId, project, modelChange ?? null, await checkState(input.store, companyId, input.now().getTime())]);
    const held = memo.get(key);
    if (held !== undefined && input.now().getTime() - held.at < MEMO_MS) return held.micros;
    const context = await hostedPreviewContext({ store: input.store, companyId: companyId, project, now: input.now, rateQuote: input.rateQuote, defaultRoute: () => input.defaultRoute(companyId), ...(modelChange === undefined ? {} : { modelChange }) });
    // Every step that chooses a model counts: a step with no quote (unpriced, or refused) makes the bound unknown, it never drops out of the dearest.
    const bounds = STAGE_IDS.map((stage) => { const rates = context.stages[stage]?.rates; return rates === undefined ? undefined : nextCallMaxMicros(rates); });
    const micros = bounds.some((bound) => bound === undefined) ? undefined : Math.max(...(bounds as number[]));
    memo.set(key, { at: input.now().getTime(), micros });
    return micros;
  };
}

/** The reader as an install configures it: the gateway's rate quotes (signed with the task key) and the company's own engine model route. None where the gateway or the task key is not set up. */
export function nextCallReaderFromEnvironment(env: NodeJS.ProcessEnv, taskTokens: (() => { signer: TokenSigner; issuer: string } | undefined) | undefined, store: DocumentStore, now: () => Date, offered?: EngineModelOfferedReader): NextCallReader | undefined {
  const settings = gatewayModelAccessFromEnvironment(env);
  const install = settings === undefined ? undefined : gatewayModelRoute(settings);
  return nextCallReaderOver({
    store, now, rateQuote: previewRateReaderFromEnvironment(env, taskTokens),
    defaultRoute: async (companyId) => install === undefined ? undefined : companyEngineModelRoute({ store, companyId: companyId, install, ...(offered === undefined ? {} : { offered }), now: () => now().getTime() }).route(),
  });
}
