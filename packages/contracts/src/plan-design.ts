// G1204-186: the DESIGN document of a Full task. Before this member a design was the approved requirements' claim tree with "how it works" claims added under it, so the document a person reviews at the
// design gate restated the requirements and said nothing of the approach, the files, the trade-offs or the risks. A design now carries a `design` member next to the claims (the claims stay: the decisions, the
// proof and the coding plan that follows are tied to their numbers). The member is optional in the stored shape, so a design written before it reads, serves and renders exactly as it did; a NEW design is asked
// for it and the worker sends it back ONCE when it is missing (`designMissingParts`). That is the only try: the customer pays for it, and a design that still has no member is kept in the older shape, never failed (the broker does not
// hold a design to the member).
//   approach     2 to 5 plain sentences: how the change will work as a whole.
//   changes      one row per file or area: what changes there, and why. Paths are repository-relative (no `repo/<name>/` prefix).
//   interfaces   only when an interface or the data changes: what, and how.
//   alternatives at most 2 other ways considered, each with why it was not chosen.
//   risks        what could go wrong, each with what limits it.
//   covers       a map from each requirement it meets back to the requirement's number; never a copy of the requirement's words.
import { z } from "zod";
import { redactText } from "./redaction.js";

export const PLAN_DESIGN_CHANGES_MAX = 12;
export const PLAN_DESIGN_INTERFACES_MAX = 8;
export const PLAN_DESIGN_ALTERNATIVES_MAX = 2;
export const PLAN_DESIGN_RISKS_MAX = 6;
export const PLAN_DESIGN_COVERS_MAX = 30;

const text = (max: number) => z.string().trim().min(1).max(max);
/** A requirement's number: the number of a claim of the approved requirements (`1`, `2`), which the design keeps. */
const RequirementIdSchema = z.string().regex(/^[1-9][0-9]{0,2}(\.[1-9][0-9]{0,2}){0,2}$/u, "should be a number like 1, 1.1 or 1.1.1");

const WORKSPACE_ROOT_PREFIX = "/mnt/workspace/";
/**
 * A file or area as people say it: relative to the repository. A planner that read a file through the file tools names it `repo/<name>/src/x.ts` (or under `/mnt/workspace/`), the workspace's own layout; the prefix is dropped,
 * which names the same file. Text that does not start that way (an area such as "the sign-in screen") is kept as written.
 */
export function repositoryRelativeArea(value: string): string {
  const inside = value.startsWith(WORKSPACE_ROOT_PREFIX) ? value.slice(WORKSPACE_ROOT_PREFIX.length) : value;
  const match = /^repo\/[^/\s]+\/(.+)$/u.exec(inside);
  return match === null ? inside : match[1]!;
}
const AreaSchema = text(200).transform(repositoryRelativeArea).pipe(text(200));

export const PlanDesignSchema = z.object({
  approach: text(900),
  changes: z.array(z.object({ area: AreaSchema, change: text(300), why: text(300) }).strict()).min(1).max(PLAN_DESIGN_CHANGES_MAX),
  interfaces: z.array(z.object({ what: text(200), change: text(300) }).strict()).min(1).max(PLAN_DESIGN_INTERFACES_MAX).optional(),
  alternatives: z.array(z.object({ option: text(200), whyNot: text(300) }).strict()).min(1).max(PLAN_DESIGN_ALTERNATIVES_MAX).optional(),
  risks: z.array(z.object({ risk: text(200), mitigation: text(300) }).strict()).min(1).max(PLAN_DESIGN_RISKS_MAX).optional(),
  covers: z.array(z.object({ requirementId: RequirementIdSchema, how: text(200) }).strict()).min(1).max(PLAN_DESIGN_COVERS_MAX),
}).strict();
export type PlanDesign = z.infer<typeof PlanDesignSchema>;

/** The words said when a new design has no `design` member. */
export const PLAN_MISSING_DESIGN = "The design must have a `design` member: the approach, the changes (each file or area, what changes and why) and the requirements it covers.";

/** What a prompt that asks for the `design` member says, and the marker the worker looks for to hold the planner's answer to the same rule. */
export const PLAN_DESIGN_SENTENCE = "A design must carry a `design` member that is a real design, not the requirements again: the approach in 2 to 5 plain sentences, the changes (each file or area, what changes there and why), and the requirements it covers by number.";

/** Whether a planner's prompt asks for the `design` member. */
export const asksForDesignMember = (prompt: string): boolean => prompt.includes(PLAN_DESIGN_SENTENCE);

/** What a new design is missing, in the words to ask for it. Empty for anything but a design that has the member. */
export function designMissingParts(plan: { design?: PlanDesign | undefined }): string[] {
  return plan.design === undefined ? [PLAN_MISSING_DESIGN] : [];
}

/** Problems in how the design ties to the plan: every requirement it covers must be a claim of the plan. */
export function designIssues(plan: { design?: PlanDesign | undefined }, claimIds: ReadonlySet<string>): string[] {
  return (plan.design?.covers ?? []).filter((entry) => !claimIds.has(entry.requirementId)).map((entry) => `design: it covers requirement ${entry.requirementId}, which the plan does not have`);
}

const line = (value: string): string => redactText(value).replace(/\s+/gu, " ").trim();

/** The `## Design` section of the Markdown copy (what the coding worker and the reviewers read), or nothing for a plan with no design member. */
export function planDesignLines(design: PlanDesign | undefined): string[] {
  if (design === undefined) return [];
  return [
    "## Design",
    "### Approach",
    line(design.approach),
    "### Changes",
    ...design.changes.map((entry) => `- ${line(entry.area)}: ${line(entry.change)} (why: ${line(entry.why)})`),
    ...(design.interfaces === undefined ? [] : ["### Interfaces and data", ...design.interfaces.map((entry) => `- ${line(entry.what)}: ${line(entry.change)}`)]),
    ...(design.alternatives === undefined ? [] : ["### Alternatives considered", ...design.alternatives.map((entry) => `- ${line(entry.option)}: not chosen because ${line(entry.whyNot)}`)]),
    ...(design.risks === undefined ? [] : ["### Design risks", ...design.risks.map((entry) => `- ${line(entry.risk)}: ${line(entry.mitigation)}`)]),
    "### Requirements covered",
    ...design.covers.map((entry) => `- ${line(entry.requirementId)}: ${line(entry.how)}`),
  ];
}
