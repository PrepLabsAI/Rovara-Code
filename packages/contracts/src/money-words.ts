// The one set of words Rovara Code uses for money a person reads (PRICING-REVIEW-1202, PR2): an estimate ("usually about $1.00, up to $3.00") and what a task spent against its limit ("$4.98 spent of $5.00").
// Surfaces that say money (tools, a stop) import these instead of formatting their own. Words only: no figure here is computed or enforced.

/** Dollars as a person reads them in an estimate: two places ("$0.50", "$2.00"). */
export const usdWords = (usd: number): string => `$${usd.toFixed(2)}`;

/**
 * An estimate in the one wording every surface uses (the start box, the plan card, the plan tab, the tools; owner decision 1, and 2026-12-11: the same RANGE everywhere): "about $1.20 to $2.80" (the typical task and the 9-in-10 task), or
 * "about $3.00" when both are the same amount. The low amount is rounded to the nearest cent and the high amount UP, so the words never promise less than the estimate. A caller that knows only the high amount
 * says that one; it is given the low amount whenever the task's estimate has it. The plan card's cost row (`planCardCostRow`) and Start's words (`startQuoteWords`) call this function, so a plan that re-prices shows its new range in the same words.
 */
export const estimateWords = (typicalUsd: number | undefined, upToUsd: number): string => {
  const cents = (value: number, direction: "nearest" | "up"): string => {
    const hundredths = Math.round(value * 1e6) / 1e4;
    return usdWords((direction === "up" ? Math.ceil(hundredths) : Math.round(hundredths)) / 100);
  };
  const upTo = cents(upToUsd, "up");
  const typical = typicalUsd === undefined ? undefined : cents(Math.min(typicalUsd, upToUsd), "nearest");
  return typical === undefined || typical === upTo ? `about ${upTo}` : `about ${typical} to ${upTo}`;
};

/**
 * What Start says of a Full task, which commits only to its planning stages (owner decision 2026-12-03, price each task from its own plan): "Planning: up to about $0.60". The up-to amount is rounded UP to the cent, so the
 * words never promise less than the estimate. The rest of the task is priced from the plan once it exists (`planEstimateWords`).
 */
export const planningEstimateWords = (upToUsd: number): string => `Planning: up to ${estimateWords(undefined, upToUsd)}`;

/**
 * What the plan card says once the plan exists, for the work still to do (build, test and review) priced from the plan itself: "This plan: about $1.20 to $2.80", or "This plan: about $3.00" when both are the same amount.
 * The task's limit is what is already spent plus the up-to amount.
 */
export const planEstimateWords = (typicalUsd: number | undefined, upToUsd: number): string => `This plan: ${estimateWords(typicalUsd, upToUsd)}`;

/** A believable whole micro-dollar count (the same bound a stop's over-figure has: $1,000,000). */
export const isMoneyMicros = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000_000;

/** Micro-dollars as dollars to the NEAREST cent ("$0.02" for $0.0228): never rounded up, so a task is not said to have spent more than it did. */
const nearestCentWords = (micros: number): string => {
  const cents = Math.round(micros / 10_000);
  return `$${String(Math.floor(cents / 100))}.${String(cents % 100).padStart(2, "0")}`;
};

/** What the nearest cent cannot show: an amount of less than half a cent reads "$0.00", which says nothing happened. */
export const UNDER_A_CENT_WORDS = "under $0.01";

/** What a task spent, to the nearest cent ("$0.03"), or "under $0.01" when that would read "$0.00" (beta 2026-12-13: "about $0.00 spent of $0.10" read as a stop for no reason). Undefined when it is not a believable figure. */
export const spentAmountWords = (spentMicros: unknown): string | undefined =>
  !isMoneyMicros(spentMicros) ? undefined : Math.round(spentMicros / 10_000) === 0 ? UNDER_A_CENT_WORDS : nearestCentWords(spentMicros);

/** TODAY-SPEED 1214: what the next step would cost (an estimate), as the phrase a stop shows: "about $3.41" (nearest cent), or "under $0.01". Undefined when it is not a believable figure. */
export const nextStepAmountWords = (nextMicros: unknown): string | undefined =>
  !isMoneyMicros(nextMicros) ? undefined : Math.round(nextMicros / 10_000) === 0 ? UNDER_A_CENT_WORDS : `about ${nearestCentWords(nextMicros)}`;

/** A limit to the nearest cent ("$0.10"); undefined when it is not a believable figure or is $0 (no AI is not a limit that was reached). */
export const limitAmountWords = (limitMicros: unknown): string | undefined => (isMoneyMicros(limitMicros) && limitMicros > 0 ? nearestCentWords(limitMicros) : undefined);

/**
 * What a task spent against its own limit, as one phrase: "about $4.98 spent of $5.00". Both are to the nearest cent (a task that spent $0.0228 against a $0.01 limit says "about $0.02 spent of $0.01", never $0.03), and
 * the spend is "about": the cent is a rounding of the real figure. Spend under half a cent says "under $0.01 spent of $0.10", never "$0.00". Undefined when either figure is not a believable whole micro-dollar count, or the limit is $0 (no AI is not a limit that was reached).
 */
export const spentOfLimitWords = (spentMicros: unknown, limitMicros: unknown): string | undefined => {
  const spent = spentAmountWords(spentMicros), limit = limitAmountWords(limitMicros);
  return spent === undefined || limit === undefined ? undefined : `${spent === UNDER_A_CENT_WORDS ? "" : "about "}${spent} spent of ${limit}`;
};

/** The shares of a task's own spending limit that are warned about, once each, on the way to the stop (owner decision D7, 2026-12-10). Ascending. */
export const SPEND_WARNING_PERCENTS = [75, 90] as const;
export type SpendWarningPercent = (typeof SPEND_WARNING_PERCENTS)[number];
/**
 * The highest warning share a task's spend has reached, or undefined below the first (or when a figure is not believable, or the limit is $0). A task AT its limit is the stop's, not a warning: the share
 * must be under 100%, so the stop's own words are the only ones said there.
 */
export const spendWarningReached = (spentMicros: unknown, limitMicros: unknown): SpendWarningPercent | undefined => {
  if (!isMoneyMicros(spentMicros) || !isMoneyMicros(limitMicros) || limitMicros <= 0 || spentMicros >= limitMicros) return undefined;
  let reached: SpendWarningPercent | undefined;
  for (const percent of SPEND_WARNING_PERCENTS) if (spentMicros * 100 >= limitMicros * percent) reached = percent;
  return reached;
};
/** The line a task says when its spend reaches a warning share: the share, and the figures to the nearest cent. */
export const spendWarningWords = (percent: SpendWarningPercent, spentMicros: unknown, limitMicros: unknown): string => {
  const figure = spentOfLimitWords(spentMicros, limitMicros);
  return `Heads up: this task has used ${String(percent)}% of its spending limit${figure === undefined ? "" : ` (${figure})`}.`;
};

/** Puts a phrase in brackets after the first sentence of a stop's words ("Stopped: this task reached its own spending limit ($4.98 spent of $5.00). A project admin..."). Words with no later sentence take it at the end. */
export const withFigureWords = (words: string, figure: string | undefined): string => {
  if (figure === undefined) return words;
  const end = words.indexOf(". ");
  return end < 0 ? `${words.replace(/\.$/u, "")} (${figure}).` : `${words.slice(0, end)} (${figure})${words.slice(end)}`;
};

/**
 * The card a task waits on when it reached its limit (owner decision 2026-12-06, "Keep going"): the question names the amount for a person who may see money, and only says more is asked for to anyone else. The stop's own words
 * (`budgetExhaustedWords("keep_going")`) name this card by its title.
 */
export const KEEP_GOING_TITLE = "Keep going?";
/** The card of a task at the company's per-task maximum (D4: nobody goes past it): said plainly, and only Close is offered. */
export const KEEP_GOING_NO_ROOM = "This task is at the company's limit for one task.";
/** What a paused task says when its limit or the company's maximum could not be read just now: neither "no room" nor "keep going", only that a second look is needed. */
export const KEEP_GOING_UNREADABLE = "Rovara couldn't read this task's limit just now. Try again.";
export const keepGoingQuestion = (moreUsd?: number): string => (moreUsd === undefined ? `${KEEP_GOING_TITLE} This task reached its limit.` : `${KEEP_GOING_TITLE} This task reached its limit. Add ${usdWords(moreUsd)} more?`);
