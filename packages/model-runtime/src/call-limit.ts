// LIMIT-001, the check before EVERY model call: a task that has a limit (the model-access answer states it, with what the task had spent when it was asked) is stopped with its limit's reason, and the call is not made,
// when what it has spent plus the most this call can cost would pass the limit. The call's bound is the governors' own estimate (`estimateNextTurnCents`): the larger of the last call's whole context (the first call's: 20,000) plus a margin and the
// request's own size, at the dearest input rate, plus the output cap (the request's own when it asks for less) at the output rate. A limit smaller than one call therefore makes no call at all. What the task spent is the
// answer's figure plus what this runtime's calls have cost since that answer. Rates that are not known bound the call at $1 (never at nothing). A limit that was not stated leaves the call to the gateway and to the broker's post-booking stop (the backstop).
import { NEXT_CALL_FIRST_INPUT_TOKENS, NEXT_CALL_MARGIN_TOKENS, NEXT_CALL_MAX_OUTPUT_TOKENS, estimateNextTurnCents } from "@agentx/contracts";
import { ModelBudgetExhaustedError } from "./budget.js";

/** What the control plane says of the task's limit when it is asked for the task's model access: the cap the task is held to (micro-dollars), what it had spent then, and whether the cap is its project's own per-task limit. */
export interface TaskCallLimit { capMicros: number; spentMicros: number; project: boolean }
export type TaskCallLimitReader = () => Promise<TaskCallLimit | undefined>;

const MICROS_PER_CENT = 10_000;
/**
 * The bound of a call whose rates are not known (not finite, or all zero: a model no catalog or gateway prices): the broker's own hold for a call it cannot price ($1, `UNKNOWN_CALL_HOLD_MICROS`). Never "no bound": an
 * unpriced call is still held to the limit, conservatively.
 */
export const UNKNOWN_RATES_CALL_MICROS = 1_000_000;
/** Characters per token the request's own size is counted at: low (most text and code run 3.5 to 4), so the count is high, never low. */
const CHARS_PER_TOKEN = 3;
/** What one image in the request is counted at (a large image's tokens, roughly). */
const IMAGE_TOKENS = 1_600;
/** A model's rates, in dollars per million tokens (Pi's `Model.cost`), with any long-context bands (the gateway's `tiers`). */
interface Rates { input: number; output: number; cacheRead: number; cacheWrite: number; tiers?: ReadonlyArray<{ input: number; output: number; cacheRead: number; cacheWrite: number }> | undefined }
/** A call's usage as Pi reports it, with its cost in dollars. */
interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } }

/** The tokens the request about to be sent is at least counted at: its own serialized size (images at a fixed count). Unreadable: 0 (the last call's size then stands). */
export function requestTokensOf(context: unknown): number {
  if (context === undefined) return 0;
  let images = 0;
  try {
    const text = JSON.stringify(context, (_key, value: unknown) => {
      if (value !== null && typeof value === "object" && (value as { type?: unknown }).type === "image") { images += 1; return undefined; }
      return value;
    });
    return Math.ceil((text?.length ?? 0) / CHARS_PER_TOKEN) + images * IMAGE_TOKENS;
  } catch { return 0; }
}

/** The dearest input and output rates across the base and every long-context band; undefined when they are not finite non-negative numbers, or are all zero (not priced). */
function dearestRates(rates: Rates): { input: number; output: number } | undefined {
  const rows = [rates, ...(rates.tiers ?? [])];
  if (rows.some((row) => [row.input, row.output, row.cacheRead, row.cacheWrite].some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0))) return undefined;
  const input = Math.max(...rows.map((row) => Math.max(row.input, row.cacheRead, row.cacheWrite)));
  const output = Math.max(...rows.map((row) => row.output));
  if (input === 0 && output === 0) return undefined;
  return { input, output };
}

export class CallLimitGuard {
  private seen: TaskCallLimit | undefined;
  /** What this runtime's calls cost (micro-dollars) since the answer in `seen`. */
  private since = 0;
  /** The first answer's spend, and what this runtime's calls cost since it: the task has spent at least their sum, whatever a later answer (whose booking may lag) says. */
  private first: number | undefined;
  private own = 0;
  private lastTokens = NEXT_CALL_FIRST_INPUT_TOKENS;
  constructor(private readonly read: TaskCallLimitReader) {}

  /** A call ended: its cost counts against the limit (rounded UP to the micro-dollar), and its whole context sizes the next call's bound. */
  observe(usage: Usage): void {
    const micros = Math.ceil(usage.cost.total * 1_000_000 - 1e-6);
    if (Number.isFinite(micros) && micros > 0) { this.since += micros; this.own += micros; }
    const whole = usage.input + usage.cacheRead + usage.cacheWrite;
    if (whole > 0) this.lastTokens = whole + usage.output;
  }

  /** Throws the limit's stop when the call could pass it; returns otherwise (also when no limit is stated). Rates that are not known bound the call at `UNKNOWN_RATES_CALL_MICROS`, never at nothing. */
  async check(call: { rates: Rates; maxTokens?: number | undefined; context?: unknown }): Promise<void> {
    const limit = await this.read().catch(() => undefined);
    if (limit === undefined) return;
    if (limit !== this.seen) { this.seen = limit; this.since = 0; }
    this.first ??= limit.spentMicros;
    const spent = Math.max(limit.spentMicros + this.since, this.first + this.own);
    const rates = dearestRates(call.rates);
    const cents = rates === undefined ? Number.NaN : estimateNextTurnCents({
      inputTokens: Math.max(this.lastTokens + NEXT_CALL_MARGIN_TOKENS, requestTokensOf(call.context)),
      maxOutputTokens: Math.min(NEXT_CALL_MAX_OUTPUT_TOKENS, call.maxTokens ?? Number.POSITIVE_INFINITY),
      inputPerMTok: rates.input, outputPerMTok: rates.output,
    });
    const bound = Number.isFinite(cents) ? cents * MICROS_PER_CENT : UNKNOWN_RATES_CALL_MICROS;
    if (spent + bound > limit.capMicros) throw new ModelBudgetExhaustedError(limit.project ? "project_task" : "task", undefined, { spentMicros: spent, limitMicros: limit.capMicros });
  }
}
