// The one copy, in the shared client package: the model gateway (whose image holds only this package and its own) and Code (the broker) both import it.
// Retirement is DATA, never a typed table: a model's last day comes from its provider's own list where the list gives one (Bedrock's lifecycle times, OpenRouter's expiration date) or from one dated
// entry an operator made from the vendor's own page (model-gateway catalog `retire`). The gateway sends it on the wire (`retiring` on a model still offered, `retired` for one already shut down, in
// the offered-models answer), so a company still set to a retired model gets an explained switch suggestion, never a bare "not available". This module only reads and words one such row.
export interface RetiredModelRow {
  readonly model: string;
  /** The first day the provider no longer serves the model (UTC midnight, `YYYY-MM-DD`). */
  readonly on: string;
  /** The replacement the provider (or the operator, from the provider's page) named, a model name the gateway offers. */
  readonly replacement?: string | undefined;
}
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/u;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;

/** The first moment (ms, UTC) of a `YYYY-MM-DD` day, or undefined when it is not a real day. */
export function retirementDayMs(day: string): number | undefined {
  const m = DAY.exec(day);
  if (m === null) return undefined;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(ms).toISOString().slice(0, 10) === day ? ms : undefined;
}
/** "11 December 2026" for `2026-12-11`; the day text itself when it is not a real day. */
export function retirementDayWords(day: string): string {
  const ms = retirementDayMs(day);
  if (ms === undefined) return day;
  const d = new Date(ms);
  return `${String(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]!} ${String(d.getUTCFullYear())}`;
}
/** Whole days from `nowMs` to the day, rounded up; 0 on and after it. Undefined for a day that is not real. */
export function daysUntilRetirement(day: string, nowMs: number): number | undefined {
  const ms = retirementDayMs(day);
  return ms === undefined ? undefined : Math.max(0, Math.ceil((ms - nowMs) / 86_400_000));
}
/** Whether the provider has switched the model off by `nowMs` (a retiring model is still served until its day). */
export function modelShutDown(row: Pick<RetiredModelRow, "on">, nowMs: number): boolean {
  const ms = retirementDayMs(row.on);
  return ms !== undefined && nowMs >= ms;
}
/** The row of a model name among the retired rows an offered-models answer carried (never a prototype key). */
export function retiredRowOf(rows: readonly RetiredModelRow[] | undefined, name: string): RetiredModelRow | undefined {
  return rows?.find((row) => row.model === name);
}

/** The words for a saved model that is retired or retiring: what happened or will, and the one switch to make. */
export function retiredModelWords(row: RetiredModelRow, nowMs: number): string {
  const when = modelShutDown(row, nowMs) ? `was shut down by its maker on ${retirementDayWords(row.on)}` : `will be shut down by its maker on ${retirementDayWords(row.on)}`;
  return `${row.model} ${when}. Switch to ${row.replacement ?? "another model"} in Company settings, AI and spending.`;
}
