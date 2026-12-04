// LIMIT-001, the check before EVERY model call: a task that has a limit (the model-access answer states it, with what the task had spent when it was asked) is stopped with its limit's reason, and the call is not made,
// when what it has spent plus the most this call can cost would pass the limit. The call's bound is the governors' own estimate (`estimateNextTurnCents`): the last call's whole context (the first call's size is not known:
// 20,000) plus a margin, at the dearest input rate, plus the output cap (the request's own when it asks for less) at the output rate. A limit smaller than one call therefore makes no call at all. What the task spent is the
// answer's figure plus what this runtime's calls have cost since that answer. A limit that was not stated, or a bound that cannot be worked out, leaves the call to the gateway and to the broker's post-booking stop (the backstop).
import { NEXT_CALL_FIRST_INPUT_TOKENS, NEXT_CALL_MARGIN_TOKENS, NEXT_CALL_MAX_OUTPUT_TOKENS, estimateNextTurnCents } from "@agentx/contracts";
import { ModelBudgetExhaustedError } from "./budget.js";

/** What the control plane says of the task's limit when it is asked for the task's model access: the cap the task is held to (micro-dollars), what it had spent then, and whether the cap is its project's own per-task limit. */
export interface TaskCallLimit { capMicros: number; spentMicros: number; project: boolean }
export type TaskCallLimitReader = () => Promise<TaskCallLimit | undefined>;

const MICROS_PER_CENT = 10_000;
/** A model's rates, in dollars per million tokens (Pi's `Model.cost`). */
interface Rates { input: number; output: number; cacheRead: number; cacheWrite: number }
/** A call's usage as Pi reports it, with its cost in dollars. */
interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } }

export class CallLimitGuard {
  private seen: TaskCallLimit | undefined;
  /** What this runtime's calls cost (micro-dollars) since the answer in `seen`. */
  private since = 0;
  private lastTokens = NEXT_CALL_FIRST_INPUT_TOKENS;
  constructor(private readonly read: TaskCallLimitReader) {}

  /** A call ended: its cost counts against the limit, and its whole context sizes the next call's bound. */
  observe(usage: Usage): void {
    const micros = Math.round(usage.cost.total * 1_000_000);
    if (Number.isFinite(micros) && micros > 0) this.since += micros;
    const whole = usage.input + usage.cacheRead + usage.cacheWrite;
    if (whole > 0) this.lastTokens = whole + usage.output;
  }

  /** Throws the limit's stop when the call could pass it; returns otherwise (also when no limit is stated or no bound can be worked out). */
  async check(call: { rates: Rates; maxTokens?: number | undefined }): Promise<void> {
    const limit = await this.read().catch(() => undefined);
    if (limit === undefined) return;
    if (limit !== this.seen) { this.seen = limit; this.since = 0; }
    const spent = limit.spentMicros + this.since;
    const cents = estimateNextTurnCents({
      inputTokens: this.lastTokens + NEXT_CALL_MARGIN_TOKENS,
      maxOutputTokens: Math.min(NEXT_CALL_MAX_OUTPUT_TOKENS, call.maxTokens ?? Number.POSITIVE_INFINITY),
      inputPerMTok: Math.max(call.rates.input, call.rates.cacheRead, call.rates.cacheWrite), outputPerMTok: call.rates.output,
    });
    if (!Number.isFinite(cents)) return;
    if (spent + cents * MICROS_PER_CENT > limit.capMicros) throw new ModelBudgetExhaustedError(limit.project ? "project_task" : "task", undefined, { spentMicros: spent, limitMicros: limit.capMicros });
  }
}
