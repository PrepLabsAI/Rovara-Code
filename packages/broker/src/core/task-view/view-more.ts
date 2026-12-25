// ONE-PLAN 1210 (mocks 12-11): the parts of the full task view that need more than the core's standing: who approved the plan, who may decide, what Merge asks of this reader, and Home's "needs you" reason with its one move. Pure: it reads
// nothing; the route resolves the facts (the proof, the reader's relation to the task, the merge risk) and passes them in. Every sentence is fixed words and the task's own names; nothing is model text. A member whose fact is not there is
// left out, never made up.
import {
  MERGE_PROOF_WORDS, MERGE_UNPROVEN_LISTED_MAX, NO_PROOF_RECORD_STANDING, actionableProof, approvalFieldAsInputField, consistentProof, mergeProofInputsOf, mergeProofStandingOf, proofSummaryLineOf, tickBasisOf, uncheckedCount, requirementShownState, type TaskViewMergeUnproven, pickJobWords, pickModelName, redactText, overrideNameOf, type ActionOffer, type ModelPick, type MergeHostHold, type ProofSummary, type TaskViewAcceptedFindings, type TaskViewApproval, type TaskViewCore, type TaskViewMergeApproval, type WorkflowSnapshot, type TaskViewNeeds, type TaskViewOverride, type TaskViewStep, type TaskRowProof, withMergeAsk,
} from "@agentx/contracts";
import { proofIsOfEarlierVersion } from "../proof/proof-section.js";
import { taskOwnerKey } from "../../developer/task-records.js";
import { personMergeView, type TaskStandings } from "../merge/merge-standing.js";
import { isFindingAccept, type OverrideRow } from "../task-flow/overrides.js";
import type { PlanDeciderBasis } from "../task-flow/plan-decider-basis.js";
import type { TaskRecord } from "../task-flow/records.js";

/** The reader, by the name the task page shows. */
export interface ViewReader { id: string; name: string }

/**
 * Who may decide the gate the task waits on, as one finished sentence: the person who asked (by name), a co-owner, a project maintainer or a company admin. The same words are the plan card's `approval.canApprove`, and the merge's: both gates
 * take the same four.
 */
export const decidersSentence = (askedBy: string | undefined): string => `${askedBy === undefined || askedBy === "" ? "The person who asked" : `${askedBy} (who asked)`}, a co-owner, a project maintainer or a company admin`;

/** "Approved by <name>": the person who approved the plan, once it is approved. The decision records the person's key on this task; it is named only when it is the asker's or the reader's own, the two keys this read can map to a name. */
export function approvedByOf(record: TaskRecord, reader: ViewReader | undefined): TaskViewApproval | undefined {
  const workflow = record.workflow;
  if (workflow === undefined || (workflow.stage === "PLAN_REVIEW" && workflow.state === "WAITING")) return undefined;
  const decision = [...workflow.decisions].reverse().find((entry) => entry.decision === "APPROVE" && entry.actorRole !== "AGENTX");
  if (decision === undefined) return undefined;
  const asker = decision.actorId === record.ownerKey || decision.actorId === workflow.ownerId;
  const own = reader !== undefined && decision.actorId === taskOwnerKey(reader.id, record.taskId);
  if (asker) return { by: { id: record.developerId, name: record.developerName }, at: decision.at };
  return own ? { by: { id: reader.id, name: reader.name }, at: decision.at } : undefined;
}

/** What Merge asks of this reader now: the counts and the inputs (`mergeProofInputsOf`), with the existing send-back offered beside a failed requirement. Present only while Merge is the move and the proof is a record. */
/** `noCi`: the repo has no CI, so a check that gave no verdict asks the tick too (`mergeProofStandingOf`). `countHeld`: the proof count waits on the code host's list of changed files; the inputs still show, the summary and the not-proven list wait with the count (review 1211). */
export function mergeApprovalOf(core: Pick<TaskViewCore, "action">, proof: ProofSummary | undefined, offers: readonly ActionOffer[], options: { countHeld?: boolean; noCi?: boolean; /** The task has no proof record at all: the merge asks the tick for that (`NO_PROOF_RECORD_STANDING`), so the page draws it. */ noRecord?: boolean | undefined; acceptedFindings?: TaskViewAcceptedFindings | undefined } = {}): TaskViewMergeApproval | undefined {
  if (core.action?.id !== "task.merge") return undefined;
  if (proof === undefined) {
    if (options.noRecord !== true) return undefined;
    const fields = mergeProofInputsOf(NO_PROOF_RECORD_STANDING);
    return { ...NO_PROOF_RECORD_STANDING, ...(options.acceptedFindings === undefined ? {} : { acceptedFindings: options.acceptedFindings }), fields, form: fields.map(approvalFieldAsInputField), tickBasis: tickBasisOf(NO_PROOF_RECORD_STANDING) };
  }
  // The merge's own count (`mergeProofStandingOf`): a failed check needs a reason like a failed requirement.
  const standing = mergeProofStandingOf(proof, { noCi: options.noCi });
  const fix = standing.failed > 0 ? offers.find((offer) => offer.id === "work.send-back") : undefined;
  const merged = mergeProofInputsOf(standing);
  // "Ask Rovara to fix" is the primary button beside a failed requirement (the merge ask table makes Merge the quiet one there): Code says so, the page does not guess.
  const inputs = { ...standing, ...(uncheckedCount(standing) === 0 ? {} : { tickBasis: tickBasisOf(standing) }), ...(options.acceptedFindings === undefined ? {} : { acceptedFindings: options.acceptedFindings }), fields: merged, ...(merged.length === 0 ? {} : { form: merged.map(approvalFieldAsInputField) }), ...(fix === undefined ? {} : { askToFix: { id: fix.id, label: MERGE_PROOF_WORDS.askToFix, allowed: true, kind: "primary" as const } }) };
  if (options.countHeld === true) return inputs;
  const notProven = mergeUnprovenOf(actionableProof(proof));
  // Beta 1211: the proof summary rides on the merge move, so "Ready to merge" is never drawn alone beside requirements that are not proven. It asks nothing: the inputs above stay the only gate.
  return { ...inputs, summary: proof.summary ?? proofSummaryLineOf(proof), ...(notProven.length === 0 ? {} : { notProven }) };
}

/**
 * A work-list row that waits to be merged (Home and the task lists): its core with the merge ask, and the proof's counts for the row's chips. Batch C C1: the ask and its one-press Merge are the task card's own
 * (`personMergeView` over the stored merge standing, `stored`), so Home, the card, the notice and the "Rovara" Check can never disagree; before a standing is stored for every open pull request, or while the Check is in
 * progress, the row says "Checking". The proof only gives the row's chips (`undefined`: it could not be read). `noCi` and `hostHold` are no longer read (the stored standing holds them); they stay in the type so a caller
 * need not change. A row that does not wait to be merged is returned as it is.
 */
export function mergeRowOf(core: TaskViewCore, proof: ProofSummary | undefined, options: { noCi?: boolean; hostHold?: MergeHostHold | undefined; pullRequestUrl?: string | undefined; stored?: TaskStandings | undefined; /** The task's pull requests (`workflow.pullRequests`): the held one's address for the host's reason, with no read. */ pullRequests?: ReadonlyArray<{ repositoryId: string; number: number; url?: string | undefined }> | undefined; /** The clock the Check's "could not finish in time" rule reads (default: now). */ nowMs?: number | undefined } = {}): { view: TaskViewCore; rowProof?: TaskRowProof } {
  if (core.wait?.code !== "READY_TO_MERGE") return { view: core };
  const view = withMergeAsk(core, personMergeView(options.stored, { pullRequestUrl: options.pullRequestUrl, pullRequests: options.pullRequests, nowMs: options.nowMs }).ask);
  return { view, ...(proof?.summary === undefined ? {} : { rowProof: { level: proof.level, counts: proof.summary.counts } }) };
}

/** CW 1220: the proof record as the task page is served it. While a fix round builds, the record is the PREVIOUS version's: the served copy says so (`earlierVersion`; never stored, never read by the merge or the Check). Otherwise the record as it is. */
export function servedProofOf(proof: ProofSummary | undefined, workflow: Pick<WorkflowSnapshot, "state" | "stage" | "candidate"> | undefined): ProofSummary | undefined {
  return proof !== undefined && workflow !== undefined && proofIsOfEarlierVersion(workflow) ? { ...proof, earlierVersion: true } : proof;
}

/** The requirements the record does not count as proven, in its order, each with its own state and reason (redacted again: the merge card is read by every decider). */
function mergeUnprovenOf(proof: ProofSummary): TaskViewMergeUnproven[] {
  return consistentProof(proof).requirements.flatMap((requirement): TaskViewMergeUnproven[] => {
    const state = requirementShownState(requirement);
    if (requirement.status === "proven" && state === "proven") return [];
    // DEEP-CHECK 1220 Issue 3 + CW 1220: the row's `state` stays one of the four (a row still being checked is `could_not_check`, as `proofMergeCounts` counts it, so Merge and an older reader do not move); `checking: true` says it is only being checked, so a reader that knows the flag draws "Checking: <reason>".
    return [{ id: requirement.id, text: redactText(requirement.text), state: state === "proven" ? "not_proven" : state === "checking" ? "could_not_check" : state, ...(state === "checking" ? { checking: true as const } : {}), ...(requirement.reason === undefined ? {} : { reason: redactText(requirement.reason) }), ...(requirement.reviewerWords === undefined ? {} : { reviewerWords: redactText(requirement.reviewerWords) }) }];
  }).slice(0, MERGE_UNPROVEN_LISTED_MAX);
}

/** Why a gate needs this reader, one fixed sentence per wait. */
const NEEDS_WORDS: Readonly<Record<string, string>> = {
  PLAN_APPROVAL: "The plan is waiting for your approval.",
  QUESTION: "Rovara has questions only you can answer.",
  REVIEW_FINDINGS: "A review found something for you to decide.",
  RISK_ACCEPT: "A risk needs your decision.",
  TASK_LIMIT_REACHED: "The task reached its limit and needs your go to continue.",
  READY_TO_MERGE: "The pull request is ready for you to merge.",
  TEAMMATE_REVIEW: "A teammate's review is waiting for you.",
  CHECKS_FAILING: "The pull request's checks are failing and nothing is fixing them.",
};

/** What Home says of a pull request the code host's own rules hold: nobody can merge it yet, and the item opens the task. */
export const MERGE_HOST_HELD_WORDS = "GitHub is holding the pull request until its rules are met.";

/** What Home says of a pull request that is not fully proven: it asks for a look, never a routine merge. */
export const MERGE_REVIEW_WORDS = "The pull request needs your review before it is merged.";

/** Why a gate needs this reader. A pull request is "ready for you to merge" only when the merge ask table says it is fully proven; anything else "needs your review" (never the routine words for unproven work). */
function needsReasonOf(stop: TaskViewCore["stop"], code: string | undefined, mergeOneTap: boolean | undefined, hostHeld: boolean | undefined): string | undefined {
  if (stop !== undefined) return `Stopped: ${stop.short ?? "it needs you"}.`;
  if (code === undefined) return undefined;
  if (code === "READY_TO_MERGE" && hostHeld === true) return MERGE_HOST_HELD_WORDS;
  return code === "READY_TO_MERGE" && mergeOneTap !== true ? MERGE_REVIEW_WORDS : NEEDS_WORDS[code];
}

/** The facts `needsOf` reads beyond the core. */
export interface NeedsFacts {
  taskId: string;
  /** How this reader may decide the plan (`planDeciderOf`), when the task waits on one. */
  planBasis?: PlanDeciderBasis | undefined;
  /** The merge's own risk level now, when Merge is the move. */
  mergeRisk?: "low" | "medium" | "high" | undefined;
  /** The merge ask table's answer (`mergeAskOf`): only a fully proven pull request may be merged in one press from Home. Absent or false: the item opens the task, where the proof is. */
  mergeOneTap?: boolean | undefined;
  /** The code host's own rules hold the pull request (the merge ask's `host_blocked`): Home says so rather than "needs your review". */
  mergeHostHeld?: boolean | undefined;
  offers: readonly ActionOffer[];
}

/** The path of the task page, the link a "needs you" item opens when its move is not one Home may press. */
export const taskPagePath = (taskId: string): string => `/app/tasks/${encodeURIComponent(taskId)}`;

/**
 * Home's "needs you" item for this reader (owner 2026-12-11). Only while the status is Needs you. A waiting PLAN appears only for the person who asked and the task's co-owners: a project maintainer or a company admin can still decide
 * it from the task page, but it is not put in their Home. The main move is carried as its action id only when it is low risk and this reader holds the offer (a plan approve whose risk is routine; a merge whose level is low), the same offers
 * the one action door judges; otherwise the item carries the link that opens the task.
 */
export function needsOf(core: Pick<TaskViewCore, "status" | "wait" | "stop" | "action">, facts: NeedsFacts): TaskViewNeeds | undefined {
  if (core.status !== "needs_you") return undefined;
  const code = core.wait?.code;
  if (code === "PLAN_APPROVAL" && facts.planBasis !== "task-owner") return undefined;
  const reason = needsReasonOf(core.stop, code, facts.mergeOneTap, facts.mergeHostHeld);
  if (reason === undefined) return undefined;
  const move = core.action;
  const offer = move === undefined || !move.allowed ? undefined : facts.offers.find((entry) => entry.id === move.id);
  const low = offer !== undefined && ((move!.id === "plan.approve" && offer.risk === "routine") || (move!.id === "task.merge" && facts.mergeRisk === "low" && facts.mergeOneTap === true));
  return low ? { reason, actionId: offer.id, actionLabel: offer.label } : { reason, href: taskPagePath(facts.taskId), ...questionChoices(core.wait) };
}

/** The choices of a question row, when the gate asks exactly one question that has two to four fixed options. A free-text question, or several questions at once, has none: Home then only opens the task. */
function questionChoices(wait: TaskViewCore["wait"]): Pick<TaskViewNeeds, "options" | "questionId"> {
  const questions = wait?.code === "QUESTION" ? wait.questions ?? [] : [];
  const only = questions.length === 1 ? questions[0] : undefined;
  const options = only?.options ?? [];
  return only === undefined || options.length < 2 || options.length > 4 ? {} : { questionId: only.id, options: options.map((option) => ({ id: option.id, label: option.label })) };
}

/**
 * The overrides of a task as the page shows them ("Approved anyway by <name>: <reason>", "Hold released by <name>: <reason>"), oldest first: the kind, the name the person had when they pressed, the time and the reason, redacted again here
 * (a reason is redacted when it is kept, and never trusted from a row). No finding, no digest and no person id. The caller passes them only to a reader of the task view; none: nothing is added.
 */
export function viewOverridesOf(rows: readonly OverrideRow[]): TaskViewOverride[] | undefined {
  // The newest 20 (still oldest first): accepted findings can be many (up to 20 a press, K4), and they must never push a later "Approved anyway" or security accept off the page.
  const shown = rows.slice(-20).map((row): TaskViewOverride => ({ kind: row.kind, by: overrideNameOf(redactText(row.name)), at: row.at, reason: redactText(row.reason) }));
  return shown.length === 0 ? undefined : shown;
}

/**
 * K4: the review findings accepted for THIS code, from the override rows, for the merge card ("1 security finding was accepted by Abhi. Read the reason."): how many, how many are security findings and who accepted them (up to three names, in the order they accepted).
 * A finding accepted for other code is not this code's. None: nothing is added.
 */
export function acceptedFindingsOf(rows: readonly OverrideRow[], candidateDigest: string | undefined): TaskViewAcceptedFindings | undefined {
  const mine = candidateDigest === undefined ? [] : rows.filter((row) => isFindingAccept(row) && row.candidateDigest === candidateDigest);
  if (mine.length === 0) return undefined;
  const by = [...new Set(mine.map((row) => overrideNameOf(redactText(row.name))))].slice(0, 3);
  return { count: mine.length, security: mine.filter((row) => row.kind === "security_finding_accept").length, by };
}

/** The model each step ran on, one per job in the order the page shows them: the newest recorded pick of each job (`picksOfTask`), the model named as the pull request names it. Nothing when the task recorded none. */
export const viewStepsOf = (picks: readonly ModelPick[]): TaskViewStep[] | undefined =>
  picks.length === 0 ? undefined : picks.map((pick) => ({ job: pick.job, label: pickJobWords(pick.job), model: pickModelName(pick) }));
