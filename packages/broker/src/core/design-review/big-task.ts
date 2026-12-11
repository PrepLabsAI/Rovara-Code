// Design review stage: is this a BIG task? The default for a project that has not chosen a mode of its own (owner 2026-12-11: design review runs by itself on large or high-risk tasks; a project may turn it Off or Always in How we work).
// Pure, and read from closed things only: Understand's closed reading (its path and its design reason codes, never its free note) and the change tier's estimate of the files and words the request itself names. No model
// word decides it, and nothing here can turn a review OFF: a task that is not big is simply not given one by default (`design first` still asks for one).
//
// The signals, each an EXISTING classifier (the design is written BEFORE the plan, so the plan's own size and risk, its requirement count and its work breakdown do not exist yet at this point; these are what does):
//   design_needed    Understand says the change needs decisions a reviewer should see (the same reading `auto` mode has always used).
//   high_risk_reason Understand names a high-risk area: the contract's one list, `DESIGN_REVIEW_HIGH_RISK_REASONS` (data model, sign-in, money, personal data, several repositories or services, infrastructure), the list that makes a design card high risk.
//   full_path        Understand chose the Full path, or a person did: the change spans more than one area or needs a design decision.
//   risky_change     the change tier estimates the files and words the request names as `risky` (a sensitive, infrastructure, hook or instruction path).
import { DESIGN_REVIEW_HIGH_RISK_REASONS, type IntentAssessment } from "@agentx/contracts";
import { estimateTier } from "../decisions/change-tier.js";
import { namedPaths } from "../task-flow/stage-selection.js";

export const BIG_TASK_REASONS = ["design_needed", "high_risk_reason", "full_path", "risky_change"] as const;
export type BigTaskReason = (typeof BIG_TASK_REASONS)[number];

/** Why this ready reading is a big task, in the table's order; empty when it is not one (and for a reading that is not `ready`). */
export function bigTaskReasons(input: { assessment: IntentAssessment; requestText?: string | undefined; at: string }): BigTaskReason[] {
  const { assessment } = input;
  if (assessment.kind !== "ready") return [];
  const design = assessment.design;
  const risky = namedPaths(input.requestText, assessment);
  return [
    ...(design?.needed === true ? ["design_needed" as const] : []),
    ...(design !== undefined && design.reasons.some((reason) => DESIGN_REVIEW_HIGH_RISK_REASONS.includes(reason)) ? ["high_risk_reason" as const] : []),
    ...(assessment.path === "FULL" ? ["full_path" as const] : []),
    // With no file named the estimate is "standard" (nothing is known), never risky: only a named sensitive path or an infrastructure, hook or instruction file makes it risky.
    ...(risky.length > 0 && estimateTier({ plannedPaths: risky, requestText: input.requestText }, { at: input.at }).level === "risky" ? ["risky_change" as const] : []),
  ];
}

/** Whether a ready reading is a big task. */
export const isBigTask = (input: Parameters<typeof bigTaskReasons>[0]): boolean => bigTaskReasons(input).length > 0;
