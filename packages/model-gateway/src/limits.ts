import type { Fit, MeterItem, ReserveResult } from "./meter.js";

/**
 * The one place a refusal's limit is chosen (W-STOP) and the one cap arithmetic both meters use. It only compares numbers: which rows a call is held to, and their caps, come from the caller.
 */

/** Narrowest first. Equal headroom names the earlier one here, whatever order the failures arrive in. `upkeep` is its own rank, after `project`, which is the order the meters have always listed their rows in. */
const TIE_ORDER: readonly MeterItem[] = ["task", "person", "project", "upkeep", "company", "allowance"];

/**
 * AI-ALLOWANCE 1214: the cap a row's sticky overrun latch may be set at. The one-time Rovara AI allowance row has none: it is never reset (no month), so a latch would stop the company's Rovara AI for good, even after
 * Rovara's operator raised the allowance. Without one the row past its cap still refuses every next call by the cap check alone (committed above the cap), and a raise above what was spent frees it.
 */
export const latchableCap = (item: string, cap: number | undefined): number | undefined => item === "allowance" ? undefined : cap;
/** The cap a settle may latch the row at: none for a spend-first hold (the next call is stopped by the one-micro fit, and a raised limit frees the row at once). */
export const latchCap = (fit: Fit | undefined, cap: number | undefined): number | undefined => fit === "spend-first" ? undefined : cap;
/**
 * Whether a settle that takes a row's spend from `before` to `after` sets the sticky overrun latch: only a reserve-first settle whose OWN spend crosses the cap, or one landing on a row that is already latched (which keeps
 * the latch shared). A row past its cap only because a spend-first call went over (`latched` false) is stopped by the one-micro fit and freed by raising the limit, so a reserve-first settle landing on it does not latch it.
 */
export const latches = (fit: Fit | undefined, cap: number | undefined, before: number, after: number, latched: boolean): boolean => { const limit = latchCap(fit, cap); return limit !== undefined && after > limit && (latched || before <= limit); };
/** What the TASK's own row had spent and its cap (micro-dollars) when it refused a call on its own spend (not held by other calls, and a cap above $0), or none: the figures a person sees with the stop. */
export const taskFiguresOf = (item: MeterItem, held: boolean, limit: { item: MeterItem; spentMicros: number; capMicros: number } | undefined): { spentMicros: number; limitMicros: number } | undefined =>
  item === "task" && !held && limit?.item === "task" && limit.capMicros > 0 ? { spentMicros: limit.spentMicros, limitMicros: limit.capMicros } : undefined;
export interface CapFailure { item: MeterItem; held: boolean; headroomMicros: number; /** What the row has spent and its cap (P10): a refusal after spending says by how much it went over, from these two, never from `headroomMicros` (which counts other calls' open holds). */ spentMicros: number; capMicros: number }

/**
 * Whether one row stops a call: `undefined` when it passes (or has no cap), `"busy"` when the row's total with this call is not a safe integer (the caller answers busy, as before), else the failure.
 * `estimateMicros` is the amount the call must still fit: its hold for a reserve-first call, ONE micro for a spend-first call (the customer's own key, checked after it runs: only a row already at or over its cap stops it).
 * The predicate is exactly the stored-money one (`cap - estimate < 0 || committed > cap - estimate`), which cannot overflow where `committed + estimate > cap` could. `held`: the row would pass on settled spend alone, so only other calls' open holds stop it.
 */
export function check(item: MeterItem, cap: number | undefined, row: { committed: number; spentMicros: number }, estimateMicros: number): CapFailure | "busy" | undefined {
  if (!Number.isSafeInteger(row.committed + estimateMicros)) return "busy";
  if (cap === undefined || !(cap - estimateMicros < 0 || row.committed > cap - estimateMicros)) return undefined;
  return { item, held: row.spentMicros <= cap - estimateMicros, headroomMicros: cap - (row.committed + estimateMicros), spentMicros: row.spentMicros, capMicros: cap };
}

/**
 * Which failing row a refusal names (W-STOP): among rows that fail on SPEND (`held` false) the one with the LEAST headroom; ties go to the narrowest (`TIE_ORDER`). A row that fails only because other calls' holds are open (`held` true) is
 * the temporary answer and never wins over a spend failure; with no spend failure the held row with the least headroom is named.
 */
export function binding(failures: readonly CapFailure[]): Extract<ReserveResult, { reason: "cap" | "overrun" }> | undefined {
  let best: CapFailure | undefined;
  for (const failure of failures) {
    const better = best === undefined || (best.held && !failure.held) || (best.held === failure.held && (failure.headroomMicros < best.headroomMicros || (failure.headroomMicros === best.headroomMicros && TIE_ORDER.indexOf(failure.item) < TIE_ORDER.indexOf(best.item))));
    if (better) best = failure;
  }
  return best === undefined ? undefined : { ok: false, reason: "cap", item: best.item, held: best.held, limit: { item: best.item, headroomMicros: best.headroomMicros, spentMicros: best.spentMicros, capMicros: best.capMicros } };
}
