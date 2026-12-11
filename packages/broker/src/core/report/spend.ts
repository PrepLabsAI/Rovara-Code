// The cost report's spend split: one month's money by AI source and by step (the model gateway's counters, `CompanySpendRead`) as the admin Spending page shows it (`GET /v1/app/org/report/spend`), with the tasks
// started per project. Pure. A month, source or step is only ever what the gateway recorded; what it did not record is ONE `other` entry, flagged estimated with a note, so each list adds up to the month's total and nothing is
// guessed. A split that adds up to MORE than the total is unreadable (a throw), never trimmed.
import { COMPANY_SPEND_OTHER, type CompanySpendSplit } from "@preplabsai/rovara-code-api";
import type { CompanySpendRead } from "../../core-host/company-records-gateway.js";

/** The step names a person knows: the program's step ids and the workflow modes behind them, by the five the page lists. Any other name (a company's own step) stands as it is. */
const STEP_WORDS: Readonly<Record<string, string>> = {
  plan: "plan", plan_critique: "plan_check", plan_critic: "plan_check", plan_check: "plan_check", build: "build", implement: "build",
  review: "review", code_review: "review", security_review: "review", second_review: "review", feedback_review: "review", pull_request: "pr",
};
const NOTE_SOURCE = "Spend with no recorded source: calls made before the split was recorded, and answers and lessons AI.";
const NOTE_STEP = "Spend with no recorded step: calls made before the split was recorded, and answers and lessons AI.";
const usd = (micros: number): number => micros / 1_000_000;

/** One dimension: its figures by name (merged by `label`), largest first, and the leftover as `other`. */
function parts(figures: readonly { name: string; spentMicros: number; estimatedMicros: number }[], totalMicros: number, label: (name: string) => string, note: string): Array<{ name: string; spentUsd: number; estimated?: true; note?: string }> {
  const merged = new Map<string, { spent: number; estimated: number }>();
  for (const figure of figures) {
    const key = label(figure.name);
    const kept = merged.get(key) ?? { spent: 0, estimated: 0 };
    merged.set(key, { spent: kept.spent + figure.spentMicros, estimated: kept.estimated + figure.estimatedMicros });
  }
  const known = [...merged].reduce((sum, [, value]) => sum + value.spent, 0);
  if (known > totalMicros) throw new Error("spend split unreadable");
  const out = [...merged].sort((a, b) => b[1].spent - a[1].spent || (a[0] < b[0] ? -1 : 1)).map(([name, value]) => ({ name, spentUsd: usd(value.spent), ...(value.estimated > 0 ? { estimated: true as const } : {}) }));
  return known === totalMicros ? out : [...out, { name: COMPANY_SPEND_OTHER, spentUsd: usd(totalMicros - known), estimated: true as const, note }];
}

/** The page's answer for `month`: the gateway's counters and the tasks started per project. */
export function spendSplitOf(month: string, spend: CompanySpendRead, taskCounts: ReadonlyMap<string, number>): CompanySpendSplit {
  const sources = parts(spend.sources, spend.spentMicros, (name) => name, NOTE_SOURCE);
  const steps = parts(spend.steps, spend.spentMicros, (name) => STEP_WORDS[name] ?? name, NOTE_STEP);
  return {
    month, spentUsd: usd(spend.spentMicros),
    bySource: sources.map(({ name, ...rest }) => ({ source: name, ...rest })),
    byStep: steps.map(({ name, ...rest }) => ({ step: name, ...rest })),
    byProject: [...taskCounts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([project, taskCount]) => ({ project, taskCount })),
  };
}
