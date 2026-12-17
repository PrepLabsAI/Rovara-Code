// What a person reads about the plan check, under the plan. Kept apart from the critic's model choice so the message wording can use it without the model routing.
import { plainPointOf } from "../core/decisions/plain-point.js";
import { CRITIC_NOT_CHECKED_LINE, CRITIC_STOPPED_AT_LIMIT_LINE, CRITIC_STOPPED_AT_SPENDING_LIMIT_LINE, reviewGateFor, reviewGateLine, type WorkflowCritique } from "@agentx/contracts";

export { CRITIC_NOT_CHECKED_LINE, CRITIC_STOPPED_AT_LIMIT_LINE, CRITIC_STOPPED_AT_SPENDING_LIMIT_LINE };

/** The line the plan view shows when the project allows only one model, so the same one wrote and checked the plan. */
export const sameModelNote = (project: string): string => `This plan was checked by the same model that wrote it, because ${project} allows only one model.`;
/** The line the plan view shows when the one revision the check asked for could not be paid for, so the plan is shown as it was written. */
export const notRevisedLine = (limit: "planning" | "other" | undefined): string =>
  `I couldn't revise this plan for the second model's points, because ${limit === "planning" ? "the planning limit" : "a spending limit"} was reached first. It is shown as it was.`;

/** The plan was revised after the latest check and the revised plan was not checked again: the latest check's points are about an earlier version. */
export const critiqueIsOfEarlierVersion = (critique: Pick<WorkflowCritique, "revisions" | "notRevised" | "critiques">): boolean =>
  critique.revisions > 0 && critique.notRevised !== true && critique.critiques.length <= critique.revisions;

/** The blocking points of the latest check that still stand for the plan a person is shown: none when the plan was revised for them since. */
export function standingBlockingTexts(critique: WorkflowCritique | undefined): string[] {
  if (critique === undefined || critiqueIsOfEarlierVersion(critique)) return [];
  return (critique.critiques.at(-1)?.points ?? []).filter((point) => point.severity === "blocking").map((point) => point.text);
}

/** How many blocking points stand: the card's problem count, and the same list that locks Approve (`planBlockingProblems`). */
export const standingBlockingPoints = (critique: WorkflowCritique | undefined): number => standingBlockingTexts(critique).length;

/**
 * The plain sentence for a plan check whose model is not rated to block (none when it is), the same words every surface uses. Read from the critique's own model; nothing extra is stored. A gated check is written
 * with every blocking point turned into a note (`gatedPlanCheck`), so a check that still holds a blocking point was recorded by a build without the gate: it keeps its original meaning and gets no gate line.
 */
const gateLinesOf = (check: { model: Parameters<typeof reviewGateLine>[1]; points: ReadonlyArray<{ severity: string }> }): string[] => {
  if (check.points.some((point) => point.severity === "blocking")) return [];
  const gate = reviewGateFor(check.model, "plan_check");
  return gate === undefined ? [] : [reviewGateLine(gate, check.model)];
};

/**
 * The lines a person reads about the plan check, under the plan: the same-model note, how many problems the second model found (and what they were), and when the check stopped short.
 * Every point is the critic's text, redacted and on one line; the person decides what to make of it.
 */
export function critiqueLines(critique: WorkflowCritique | undefined, project: string): string[] {
  if (critique === undefined) return [];
  const lines: string[] = [];
  if (critique.sameModelAsPlanner === true) lines.push(sameModelNote(project));
  if (critique.status === "stopped_at_limit") lines.push(critique.limit === "other" ? CRITIC_STOPPED_AT_SPENDING_LIMIT_LINE : CRITIC_STOPPED_AT_LIMIT_LINE);
  const latest = critique.critiques.at(-1);
  if (latest === undefined) {
    if (critique.status === "done") lines.push(CRITIC_NOT_CHECKED_LINE);
    return lines;
  }
  // No silent weak gate: the check's model is not rated to block, so its points are notes; said first, in the words every surface uses.
  lines.push(...gateLinesOf(latest));
  // The plan was revised after this check and the revised plan was not checked again: the points below are about the earlier version, and are said to be.
  const earlierVersion = critiqueIsOfEarlierVersion(critique);
  const blocking = latest.points.filter((point) => point.severity === "blocking").length;
  const revised = critique.revisions > 0 && critique.notRevised !== true && !earlierVersion ? " I revised the plan once after its first check." : "";
  if (earlierVersion) {
    lines.push("A second model checked an earlier version of this plan. The plan was revised after that check, and the revised plan was not checked again.");
    for (const point of latest.points) lines.push(`${point.severity === "blocking" ? "Earlier problem" : "Earlier note"}: ${plainPointOf(point.text, 500, { aboutCheck: point.checkId !== undefined }).text}`);
    return lines;
  }
  lines.push(latest.points.length === 0 ? `A second model checked this plan and found nothing to change.${revised}`
    : `A second model checked this plan${blocking === 0 ? "" : ` and found ${blocking === 1 ? "a problem" : `${blocking} problems`} it thinks should be fixed`}.${revised}`);
  if (critique.notRevised === true) lines.push(notRevisedLine(critique.limit));
  for (const point of latest.points) lines.push(`${point.severity === "blocking" ? "Problem" : "Note"}: ${plainPointOf(point.text, 500, { aboutCheck: point.checkId !== undefined }).text}`);
  return lines;
}
