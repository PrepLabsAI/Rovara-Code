// The one set of words Rovara Code uses for money a person reads (PRICING-REVIEW-1202, PR2): an estimate ("about $1.00 to $3.00") and what a task spent against its limit ("$4.98 spent of $5.00").
// Surfaces that say money (tools, a stop) import these instead of formatting their own. Words only: no figure here is computed or enforced.
import { formatUsdMicros } from "./model-egress/cost.js";

/** Dollars as a person reads them in an estimate: two places ("$0.50", "$2.00"). */
export const usdWords = (usd: number): string => `$${usd.toFixed(2)}`;

/** "about $1.00 to $3.00", or "about $1.00" when both ends read the same. */
export const estimateWords = (lowUsd: number, highUsd: number): string =>
  lowUsd === highUsd ? `about ${usdWords(highUsd)}` : `about ${usdWords(lowUsd)} to ${usdWords(highUsd)}`;

/** A believable whole micro-dollar count (the same bound a stop's over-figure has: $1,000,000). */
export const isMoneyMicros = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000_000;

/** What a task spent against its own limit, as one phrase: "$4.98 spent of $5.00" (both rounded UP to the cent). Undefined when either figure is not a believable whole micro-dollar count, or the limit is $0 (no AI is not a limit that was reached). */
export const spentOfLimitWords = (spentMicros: unknown, limitMicros: unknown): string | undefined =>
  isMoneyMicros(spentMicros) && isMoneyMicros(limitMicros) && limitMicros > 0 ? `${formatUsdMicros(spentMicros)} spent of ${formatUsdMicros(limitMicros)}` : undefined;

/** Puts a phrase in brackets after the first sentence of a stop's words ("Stopped: this task reached its own spending limit ($4.98 spent of $5.00). A project admin..."). Words with no later sentence take it at the end. */
export const withFigureWords = (words: string, figure: string | undefined): string => {
  if (figure === undefined) return words;
  const end = words.indexOf(". ");
  return end < 0 ? `${words.replace(/\.$/u, "")} (${figure}).` : `${words.slice(0, end)} (${figure})${words.slice(end)}`;
};
