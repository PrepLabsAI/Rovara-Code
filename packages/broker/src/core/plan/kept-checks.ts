// A revision never loses a check list that was readable (G1206). The planner's one revision of a plan can come back with checks Rovara cannot read (a malformed block, a check outside the project, a claim the plan does
// not have); the plan it replaced had a readable list, and keeping that list is better than a plan with no proof at all. A list over the cap is cut to its first checks by the reader itself (`checksCutFrom`);
// both are told to the owner in a plain note. Nothing here reads the planner's text beyond what the reader already accepted.
import { WORKFLOW_PROPOSED_CHECKS_MAX, WORKFLOW_PROPOSED_CHECKS_UNREADABLE, canonicalPlanJson, isNotChangingReference, planClaimIds, type PlanDocument, type WorkflowCheckProposal } from "@agentx/contracts";
import { planRevisionChecks, type PlanSelfCheckNote, type PlanSelfCheckState } from "../../developer/plan-self-check.js";

type StoredChecks = NonNullable<PlanDocument["checks"]>;

/** What a revision keeps of the plan it was asked for: the proposed checks and what they prove, never the project's own checks (those come from the policy each time). Undefined when the plan proposed none. */
export function checksToKeep(plan: PlanDocument): PlanSelfCheckState["lastReadable"] {
  const checks = plan.checks;
  if (checks === undefined || checks.proposed.length === 0) return undefined;
  return {
    proposed: checks.proposed, proves: checks.proves,
    ...(checks.expectOnBase === undefined ? {} : { expectOnBase: checks.expectOnBase }),
    ...(checks.noneReason === undefined ? {} : { noneReason: checks.noneReason }),
  };
}

/** The plan self-check state a revision is asked with: one more revision used, and the readable checks of the plan it replaces (when it had any). */
export function revisionState(artifactType: PlanSelfCheckState["artifactType"], version: number, used: number, lastReadable: PlanSelfCheckState["lastReadable"], runRevision?: number, sentBackKeepIds: readonly string[] = []): PlanSelfCheckState {
  return { artifactType, version, used: used + 1, ...(runRevision === undefined ? {} : { runRevision }), ...(lastReadable === undefined ? {} : { lastReadable }), ...(sentBackKeepIds.length === 0 ? {} : { sentBackKeepIds: sentBackKeepIds.slice(0, 32) }) };
}

/** The readable checks the plan before this revision had, when this answer is a revision (the first answer has none). */
export function earlierChecksOf(state: PlanSelfCheckState | undefined, artifactType: PlanSelfCheckState["artifactType"], version: number, used: number): PlanSelfCheckState["lastReadable"] {
  return used > 0 ? planRevisionChecks(state, artifactType, version) : undefined;
}

export interface ReadPlan { plan: PlanDocument; canonical: string; proposal: WorkflowCheckProposal | undefined; checksCutFrom?: number | undefined }

/**
 * The plan as read, with the earlier readable check list put back when the revision's own checks were unreadable. The earlier list keeps its checks and predictions; what it proves is limited to claims the
 * revised plan still has (a claim the revision dropped or renumbered is not credited). Unchanged when the checks were read or there is no earlier list.
 */
export function withEarlierChecks(read: ReadPlan, earlier: PlanSelfCheckState["lastReadable"]): ReadPlan & { notes: PlanSelfCheckNote[] } {
  const notes = cutNotes(read.checksCutFrom);
  const current = read.plan.checks;
  if (earlier === undefined || earlier.proposed.length === 0 || current === undefined || current.proposalNote !== WORKFLOW_PROPOSED_CHECKS_UNREADABLE) return { ...read, notes };
  const claimIds = new Set(planClaimIds(read.plan));
  const known = (id: string): boolean => claimIds.has(id) || isNotChangingReference(id, read.plan.notChanging.length);
  const proves = Object.fromEntries(earlier.proposed.map((check) => [check.id, (earlier.proves[check.id] ?? []).filter(known)]));
  const checks: StoredChecks = {
    proposed: earlier.proposed, proves,
    ...(earlier.expectOnBase === undefined ? {} : { expectOnBase: earlier.expectOnBase }),
    ...(earlier.noneReason === undefined ? {} : { noneReason: earlier.noneReason }),
    ...(current.alsoRun === undefined ? {} : { alsoRun: current.alsoRun }),
  };
  const plan: PlanDocument = { ...read.plan, checks };
  const count = earlier.proposed.length;
  return {
    plan, canonical: canonicalPlanJson(plan), proposal: { proposed: earlier.proposed, ...(earlier.noneReason === undefined ? {} : { noneReason: earlier.noneReason }) },
    notes: [{ code: "checks-kept", ownerSentence: `Rovara could not read the checks in the revised plan, so it kept the ${count === 1 ? "1 check" : `${String(count)} checks`} from the version before.` }],
  };
}

function cutNotes(from: number | undefined): PlanSelfCheckNote[] {
  return from === undefined ? [] : [{
    code: "checks-cut",
    ownerSentence: `The plan listed ${String(from)} checks and Rovara runs at most ${String(WORKFLOW_PROPOSED_CHECKS_MAX)}, so it kept the first ${String(WORKFLOW_PROPOSED_CHECKS_MAX)}. A claim only the others proved is not covered.`,
  }];
}
