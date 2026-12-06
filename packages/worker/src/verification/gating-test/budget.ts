// The cost caps of MODEL-SYSTEM-FINAL-DESIGN 4.2, in micro-dollars (1 dollar = 1,000,000). Rovara pays for every call, so a run never starts a call it could not afford in the worst case:
//   one model's run   5 dollars     one invocation (all its models)   30 dollars     all runs of one UTC day   30 dollars
// A call is priced before it is sent at its worst case (the estimated input at the model's input price, plus the most it may write at the output price) and charged after at what it used.
export const GATING_CAPS_DEFAULT = Object.freeze({ perModelMicros: 5_000_000, perRunMicros: 30_000_000, perDayMicros: 30_000_000 });
export interface GatingCaps { perModelMicros: number; perRunMicros: number; perDayMicros: number }
export type CapName = "model" | "run" | "day";

export interface Prices { inputUsdPerMillion: number; outputUsdPerMillion: number }

/** Micro-dollars for a number of tokens: dollars per million tokens times tokens is micro-dollars. Rounded up. */
export const costMicros = (prices: Prices, inputTokens: number, outputTokens: number): number => Math.ceil(inputTokens * prices.inputUsdPerMillion + outputTokens * prices.outputUsdPerMillion);

/** A cautious token count for a request's bytes (two bytes a token). */
export const estimateTokens = (bytes: number): number => Math.ceil(bytes / 2);

/** What this invocation and this day have spent so far; `forModel` starts one model's own count. */
export class Budget {
  private run = 0;
  constructor(readonly caps: GatingCaps, private readonly spentEarlierToday: number) {}
  get runSpent(): number { return this.run; }
  forModel(): ModelBudget { return new ModelBudget(this); }
  /** The cap a call of this worst-case cost would break, or undefined when it fits. */
  breaks(modelSpent: number, worst: number): CapName | undefined {
    if (modelSpent + worst > this.caps.perModelMicros) return "model";
    if (this.run + worst > this.caps.perRunMicros) return "run";
    if (this.spentEarlierToday + this.run + worst > this.caps.perDayMicros) return "day";
    return undefined;
  }
  charge(micros: number): void { this.run += micros; }
}

export class ModelBudget {
  private spent = 0;
  constructor(private readonly parent: Budget) {}
  get modelSpent(): number { return this.spent; }
  breaks(worst: number): CapName | undefined { return this.parent.breaks(this.spent, worst); }
  charge(micros: number): void { this.spent += micros; this.parent.charge(micros); }
}
