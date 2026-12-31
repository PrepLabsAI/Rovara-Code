// The plan card of the task view (FABLE-ZERO-SETUP-AND-PLAN-UI-1210 section 3.7): the card for the document a task waits on (requirements, design or plan), built from the task's own stored document with no model call, and the one place
// that decides the risk word, the files, the money and the reader's standing on it. The web page, Slack, Linear and the pull request draw this shape and keep no plan wording of their own.
//
// Rules this file keeps:
//  - Only a document the task waits on now has a card; a task that moved on has none, so the card (an open approval) and an "Approved" badge cannot show together.
//  - A document that cannot be read, fails its digest, is not this task's own object or is Markdown (no structure to read) has no card. Never a guess.
//  - Source code is the read rule's (`paths`): a reader who may not read source sees how many files change, never their names (and no path in a risk reason).
//  - Money is the reader's (`money`): a reader who may not see the task's figures gets no cost, limit or minutes.
import {
  ACTION_WORDS, PROMPT_CHECK_ACTION_IDS, planCardWaitingOn, type AlsoApprovingGroup, approvalFieldAsInputField, doubtedCheckSentence, type PlanCardApprovalField, type PlanCardApprovalInput, redactText, untrustedDoubtedCheckIds, type DecisionRisk, type PlanCardKind, type PlanCardView, type PlanDocument, type PlanOneScreen, type PlanRiskWord, type RunEstimate, type TaskViewCore, type WorkflowArtifact, type WorkflowSnapshot,
} from "@agentx/contracts";
import { plainPointOf } from "../decisions/plain-point.js";
import { critiqueIsOfEarlierVersion } from "../../rovara-code/critique-lines.js";
import { isMadeOfPoint } from "../plan/doubt-points.js";
import { oneLineCut } from "../plan/own-check-points.js";
import { decidersSentence } from "./view-more.js";
import { readViewRepairing } from "./plan-card-repair.js";
import { plainLine } from "../decisions/text.js";
import { loadWorkflowDocument, type LoadedDocument } from "../../developer/plan-document-reader.js";
import { PlanCardRulesError, planOneScreenSalvaging } from "../../developer/plan-one-screen.js";
import { designCardFactsOf } from "../design-review/card-source.js";
import { gradeApprovalRisk } from "../design-review/decision.js";
import { NO_REVIEWER_CHECKED_WORDS, designNotRunLine } from "../design-review/not-run.js";
import { reviewCoverage } from "../decisions/design-facts.js";
import { planChangeFilesOf, planFactsOf } from "../decisions/plan-risk.js";
import { alsoApprovingOf, type PlanFakeLine } from "./also-approving.js";
import type { AutoRecord } from "../test-env/auto-services.js";
import { riskTierOf } from "../decisions/risk-tier.js";
import { currentDocumentType, planBlockingProblems } from "../decisions/workflow-subject.js";
import type { TaskRecord } from "../task-flow/records.js";

/** A stored document's reader (the same shape the spec read takes). */
export type PlanCardRead = (objectKey: string, maxBytes: number) => Promise<string | undefined>;

/** What the reader may see of the task's money: the limit the task is held to. Absent: no figure (the card says nothing about cost or time). */
export interface PlanCardMoney { limitUsd: number | undefined }

const RISK_WORD: Record<DecisionRisk, PlanRiskWord> = { low: "Low", medium: "Medium", high: "High" };

/** The tier's sentences name up to two files after a colon ("Touches sensitive paths: a.ts, b.ts."): without the proof of reading source the sentence stands and the files do not. */
const PATH_SENTENCES = [/^(Changes infrastructure, IAM or data files): .*\.$/u, /^(Touches sensitive paths): .*\.$/u, /^(Touches infrastructure, IAM or data): .*\.$/u];
const withoutPathsIn = (reason: string): string => { for (const pattern of PATH_SENTENCES) { const found = pattern.exec(reason); if (found !== null) return `${found[1]!}.`; } return reason; };
/** The `test_services` group for a reader who may not read source code: the migration line names a folder and a file, so it says only that one runs; every other line goes through `withoutPathsIn`. */
const MIGRATION_LINE = /^Runs before the checks, in a sealed round only, in /u;
export const groupWithoutPaths = (groups: AlsoApprovingGroup[]): AlsoApprovingGroup[] => groups.map((group) => group.kind !== "test_services" ? group : { ...group, lines: group.lines.map((text) => MIGRATION_LINE.test(text) ? "A database migration command runs before the checks, in a sealed round only." : withoutPathsIn(text)) });

/**
 * Why a card the page expected is not there, in plain words (`cardUnavailable` on the task view), instead of the page quietly showing the old action box. `code` is the reason code a log holds (never card text).
 */
export const CARD_UNAVAILABLE = {
  unread: { code: "document_unread", words: "The plan could not be read, so its summary card is not available. Read the full plan to decide." },
  markdown: { code: "document_not_structured", words: "This plan is written as a document, so it has no summary card. Read the full plan to decide." },
  rules: { code: "card_rule_failed", words: "A line of the plan did not fit the summary card, so the card is not available. Read the full plan to decide." },
  view: { code: "card_view_rule_failed", words: "The plan's summary card could not be put together for you, so it is not available. Read the full plan to decide." },
} as const;
export type PlanCardUnavailable = { code: string; words: string; rules?: readonly string[] };
/** What a card read answers: the card, or why there is none (a task that waits on no document has neither). `dropped`: the rules of the lines the card was kept without (it is shown, the rest of it intact). */
export interface PlanCardResult { card?: PlanOneScreen | undefined; unavailable?: PlanCardUnavailable | undefined; dropped?: readonly string[] | undefined }
/** Where a failed or salvaged card is told: one line with the rule codes and the task id, never a word of the card. */
export type PlanCardLog = (event: { event: "plan_card.unavailable" | "plan_card.line_dropped"; taskId: string; code: string; rules: readonly string[] }) => void;

/**
 * A reviewed design the planner revised after its review is stored as the template's Markdown (`designResolveOutcome`), so it has no structure of its own. Its card is made from what is still true of the task: the requirements the design covers
 * (the structured requirements, which a design revision does not change; else the last structured design's), with the revised design's own title and the files it names (`planChangeFilesOf`, the Markdown rule). What only the EARLIER design
 * said of its own scope (what it leaves alone, leaves out, or risks) is not shown: the revision may have changed it, and the card must not show the person a scope the approved document no longer has. The approval binds the revised
 * document's own digest. The risk word is never taken from this: it is the gate's own, from the Markdown itself. Undefined when the task has no structured document to take the requirements from.
 */
async function reviewedDesignBaseOf(read: PlanCardRead, task: TaskRecord, workflow: WorkflowSnapshot, markdown: Extract<LoadedDocument, { format: "markdown" }>): Promise<PlanDocument | undefined> {
  const own = `private/${task.ownerKey}/${task.workspaceId}/`;
  const structured = workflow.artifacts.filter((entry) => entry.format === "structured" && (entry.type === "design" || entry.type === "requirements") && entry.objectKey.startsWith(own));
  const base = structured.filter((entry) => entry.type === "requirements").at(-1) ?? structured.at(-1);
  const loaded = base === undefined ? undefined : await loadWorkflowDocument(read, base, {}).catch(() => undefined);
  if (loaded?.format !== "structured") return undefined;
  const heading = /^#[ \t]+(\S.*)$/mu.exec(markdown.markdown)?.[1];
  const files = planChangeFilesOf(markdown);
  const { notInPlan: _notInPlan, workBreakdown: _breakdown, ...requirements } = loaded.plan;
  void _notInPlan; void _breakdown;
  return { ...requirements, notChanging: [], risks: [], ...(heading === undefined || redactText(heading).trim() === "" ? {} : { title: redactText(heading).trim().slice(0, 80) }), filesChanged: files.length > 0 ? files : undefined };
}

/** The task's waiting document: the latest stored version of the document the workflow waits on, read from the task's own object folder and checked against its digest. `undefined` when the task does not wait on one; `{ unavailable }` when it does and it cannot be read. `designBase`: the structure a revised, reviewed design's card is made from (see `reviewedDesignBaseOf`). */
async function waitingDocumentOf(read: PlanCardRead, task: TaskRecord): Promise<{ kind: PlanCardKind; loaded: LoadedDocument; workflow: WorkflowSnapshot; artifact: WorkflowArtifact; designBase?: PlanDocument } | { unavailable: PlanCardUnavailable } | undefined> {
  const workflow = task.workflow;
  if (workflow === undefined || task.closedAt !== undefined || workflow.stage !== "PLAN_REVIEW" || workflow.state !== "WAITING") return undefined;
  const kind = currentDocumentType(workflow);
  const artifact = workflow.artifacts.filter((entry) => entry.type === kind).at(-1);
  if (artifact === undefined) return { unavailable: CARD_UNAVAILABLE.unread };
  const reviewedDesign = kind === "design" && workflow.designReview !== undefined;
  if (artifact.format !== "structured" && !reviewedDesign) return { unavailable: CARD_UNAVAILABLE.markdown };
  // Only this task's own stored documents are read: a pointer to any other object, on a bucket several companies share, is a document that does not read.
  if (!artifact.objectKey.startsWith(`private/${task.ownerKey}/${task.workspaceId}/`)) return { unavailable: CARD_UNAVAILABLE.unread };
  const loaded = await loadWorkflowDocument(read, artifact, {}).catch(() => undefined);
  if (loaded === undefined) return { unavailable: CARD_UNAVAILABLE.unread };
  if (loaded.format === "structured") return { kind, loaded, workflow, artifact };
  const designBase = reviewedDesign ? await reviewedDesignBaseOf(read, task, workflow, loaded).catch(() => undefined) : undefined;
  return designBase === undefined ? { unavailable: CARD_UNAVAILABLE.markdown } : { kind, loaded, workflow, artifact, designBase };
}

/** PROMPT-CHECKS: the waiting document as a structured PLAN (the registry's AI behaviour moves read their forms from it), or undefined. */
export async function waitingPlanDocumentOf(read: PlanCardRead, task: TaskRecord): Promise<PlanDocument | undefined> {
  const waiting = await waitingDocumentOf(read, task);
  return waiting === undefined || "unavailable" in waiting || waiting.kind !== "plan" || waiting.loaded.format !== "structured" ? undefined : waiting.loaded.plan;
}

/**
 * The tier word and its fixed-words reason for a document. The WORD is the approval gate's own, from the gate's own function and inputs (`gradeApprovalRisk`: the plan or design as loaded, the workflow, the request text and the task's high
 * estimate), so the card never says Low where the gate enforces High; this holds for a plan, a design and the requirements alike. The reason is the tier rule's first sentence, kept only when that rule reaches the same word (a reason that
 * does not explain the word would mislead).
 */
function riskOf(kind: PlanCardKind, loaded: LoadedDocument, workflow: WorkflowSnapshot, requestText: string | undefined, costHighUsd: number | undefined): { word: PlanRiskWord; reason: string | undefined } {
  const facts = planFactsOf(loaded, workflow);
  const word = RISK_WORD[gradeApprovalRisk({ loaded, workflow, requestText, ...(costHighUsd === undefined ? {} : { costHighUsd }) })];
  const tier = kind === "plan"
    ? riskTierOf("approve_plan", { plan: { files: facts.files, untestedClaims: facts.untestedClaims, unread: facts.unread, ...(facts.accessChange === true ? { accessChange: true } : {}), ...(facts.setupChange === true ? { setupChange: true } : {}), ...(costHighUsd === undefined ? {} : { costHighUsd }) } })
    : kind === "design" ? riskTierOf("approve_design", { design: { files: facts.files } }) : riskTierOf("approve_requirements", {});
  return { word, reason: RISK_WORD[tier.risk] === word ? tier.reasons[0] : undefined };
}

/** What approving the plan also approves: each lane's group (the Setup change section, the fakes a plan would use, the derived test services), with no folder or file name for a reader who may not read source code. */
function alsoGroupsOf(plan: PlanDocument, workflow: WorkflowSnapshot, kind: PlanCardKind, input: { paths: boolean; fakes?: readonly PlanFakeLine[] | undefined; autoServices?: AutoRecord | undefined }): AlsoApprovingGroup[] {
  const groups = alsoApprovingOf({ plan, workflow, autoServices: input.autoServices, ...(kind === "plan" && input.fakes !== undefined ? { fakes: input.fakes } : {}) });
  return input.paths ? groups : groupWithoutPaths(groups);
}

/** What a blocking point says when none of its words can be shown (a point of hidden characters only): Approve is off, and the person is told that and why, never a card that goes quiet on it. */
export const UNSAID_PROBLEM = "The plan check found a problem it did not put in words.";

/** The card for a loaded structured document, with no read and no clock: the same card whoever asks (the task view, a chat, a ticket, the pull request). `paths`: file names may be shown. `estimate` and `limitUsd`: the dollar figures, left out for a reader who may not see money. `costHighUsd`: the task's high estimate as the approval gate reads it, given to EVERY reader (it grades the risk word, which is the same for all; only the figures are hidden). Undefined when the document is Markdown or its card does not read. */
export function planCardOfDocument(loaded: LoadedDocument, workflow: WorkflowSnapshot, input: { kind?: PlanCardKind; requestText?: string | undefined; paths: boolean; estimate?: RunEstimate | undefined; limitUsd?: number | undefined; costHighUsd?: number | undefined; designBase?: PlanDocument | undefined; autoServices?: AutoRecord | undefined }): PlanOneScreen | undefined {
  return planCardResultOfDocument(loaded, workflow, input).card;
}

/**
 * The same card, with the reason when there is none. A card whose schema a line breaks is kept WITHOUT that line (the rest shows, "and N more" says so; `dropped` names the failed rules); a card that cannot be kept (its title, what was
 * asked or its risk breaks a rule, or the last requirement does) is `unavailable` with plain words, never a broken card and never a silent fallback. The rule codes never hold a word of the card.
 */
export function planCardResultOfDocument(loaded: LoadedDocument, workflow: WorkflowSnapshot, input: { kind?: PlanCardKind; requestText?: string | undefined; paths: boolean; estimate?: RunEstimate | undefined; limitUsd?: number | undefined; costHighUsd?: number | undefined; designBase?: PlanDocument | undefined; /** A plan card only: the pending fakes approving it also approves. */ fakes?: readonly PlanFakeLine[] | undefined; autoServices?: AutoRecord | undefined }): PlanCardResult {
  // A revised, reviewed design is Markdown: its card is made from `designBase` (the risk is still graded from the Markdown itself).
  const plan = loaded.format === "structured" ? loaded.plan : input.designBase;
  if (plan === undefined) return { unavailable: CARD_UNAVAILABLE.markdown };
  const kind = input.kind ?? currentDocumentType(workflow);
  try {
    const risk = riskOf(kind, loaded, workflow, input.requestText, input.costHighUsd);
    const reason = risk.reason === undefined ? undefined : redactText(input.paths ? risk.reason : withoutPathsIn(risk.reason));
    const problems = kind === "plan" ? planBlockingProblems(workflow).map((problem) => plainLine(redactText(input.paths ? problem : withoutPathsIn(problem)), 500) || UNSAID_PROBLEM) : [];
    const kept = planOneScreenSalvaging(plan, { kind, risk: risk.word, riskReason: reason, estimate: input.estimate, limitUsd: input.limitUsd, paths: input.paths, ...(problems.length === 0 ? {} : { problems }) });
    // What approving the plan also approves (its Setup change section, and each lane's group): one builder, shown on the card.
    const also = alsoGroupsOf(plan, workflow, kind, input);
    return { card: also.length === 0 ? kept.card : { ...kept.card, alsoApproving: also }, ...(kept.dropped.length === 0 ? {} : { dropped: kept.dropped }) };
  } catch (error) {
    // The schema refuses a card that does not read (a model's text can break one rule): no card, never a broken one, and the reason is said.
    const rules = error instanceof PlanCardRulesError ? error.rules : ["card:threw"];
    return { unavailable: { ...CARD_UNAVAILABLE.rules, rules } };
  }
}

/** The card for the document the task waits on, or undefined when there is none to show. `paths`: the reader may read source code. `money`: the reader may see the task's money (undefined: nothing about cost or time is shown). */
export async function planCardOf(read: PlanCardRead, task: TaskRecord, input: { paths: boolean; money: PlanCardMoney | undefined; autoServices?: AutoRecord | undefined }): Promise<PlanOneScreen | undefined> {
  return (await planCardResultOf(read, task, input)).card;
}

/** The same, with why there is no card when the task waits on a document and none can be made, and the log of a card that was kept without a line or not made (`log`: one line with the task id and the rule codes). */
export async function planCardResultOf(read: PlanCardRead, task: TaskRecord, input: { paths: boolean; money: PlanCardMoney | undefined; log?: PlanCardLog | undefined; /** FAKES-PROD: the pending fakes of the task's project drafted no later than `before` (the plan's own time). Absent, or a read that fails: no fakes group. */ fakes?: ((project: string, before: string) => Promise<readonly PlanFakeLine[]>) | undefined; autoServices?: AutoRecord | undefined }): Promise<PlanCardResult> {
  const waiting = await waitingDocumentOf(read, task);
  if (waiting === undefined) return {};
  const told = (result: PlanCardResult): PlanCardResult => {
    const taskId = typeof task["taskId"] === "string" ? task["taskId"] : "";
    try {
      if (result.unavailable !== undefined) input.log?.({ event: "plan_card.unavailable", taskId, code: result.unavailable.code, rules: result.unavailable.rules ?? [] });
      else if (result.dropped !== undefined) input.log?.({ event: "plan_card.line_dropped", taskId, code: CARD_UNAVAILABLE.rules.code, rules: result.dropped });
    } catch { /* a log never fails the read */ }
    return result;
  };
  if ("unavailable" in waiting) return told({ unavailable: waiting.unavailable });
  const runEstimate = (task as { runEstimate?: RunEstimate }).runEstimate;
  // The gate grades with the task's high estimate whoever reads (`decisions.ts riskOf`): the word never depends on who may see money, only the figures do.
  const costHighUsd = typeof runEstimate?.highUsd === "number" ? runEstimate.highUsd : undefined;
  const fakes = waiting.kind === "plan" && input.fakes !== undefined ? await input.fakes(task.project, waiting.artifact.createdAt).catch(() => undefined) : undefined;
  return told(planCardResultOfDocument(waiting.loaded, waiting.workflow, { kind: waiting.kind, requestText: typeof task["requestText"] === "string" ? task["requestText"] : undefined, paths: input.paths, costHighUsd, designBase: waiting.designBase, fakes, autoServices: input.autoServices,
    estimate: input.money === undefined ? undefined : runEstimate, limitUsd: input.money?.limitUsd }));
}

/** The check's one-line result from the lines it shows (JOURNEY-CODE): the blocking ones are problems, every other line is a note; a check with only notes has "No blocking problems". The one sentence every surface prints. */
export function planCheckVerdictOf(lines: ReadonlyArray<{ blocking: boolean }>, doubted = 0, /** How many of the lines say so: two points can be about one doubted check. */ said = doubted): string {
  const blocking = lines.filter((line) => line.blocking).length;
  const notes = lines.length - blocking;
  const count = (n: number, one: string, many: string): string => `${String(n)} ${n === 1 ? one : many}`;
  if (blocking > 0) return `${count(blocking, "blocking problem", "blocking problems")} found${notes === 0 ? "" : `, and ${count(notes, "note", "notes")}`}.`;
  // S2 gap 2 (1213): after the last check a blocking point about one of Rovara's own checks is kept as a note and the check is DOUBTED (`own-check-points.ts`). The one-line result must not say "No blocking problems" over those: the check's
  // own verdict was to revise, so it says how many checks are doubted and what that means.
  if (doubted > 0) return `${count(doubted, "doubted check", "doubted checks")} (${doubted === 1 ? "it runs" : "they run"}, but ${doubted === 1 ? "counts" : "count"} as proof only if you trust ${doubted === 1 ? "it" : "them"})${notes - said > 0 ? `, and ${count(notes - said, "other note", "other notes")}` : ""}.`;
  return notes === 0 ? "No problems found." : `No blocking problems, ${count(notes, "note", "notes")}.`;
}

/**
 * The plan check's result for this version of the plan, as lines: each point (the critic's own text, redacted and on one line) with whether it blocks the build. Nothing when nobody checked the plan, or when the check was of an earlier version
 * (its points are about a plan that was revised since). The check records no time, so `ranAt` is never given.
 */
export function planCheckOf(workflow: WorkflowSnapshot | undefined): PlanCardView["planCheck"] | undefined {
  if (workflow !== undefined && currentDocumentType(workflow) === "design") return designCheckOf(workflow);
  const critique = workflow?.critique;
  if (workflow === undefined || critique === undefined || critiqueIsOfEarlierVersion(critique) || currentDocumentType(workflow) !== "plan") return undefined;
  // The points the check made BLOCKING about one of Rovara's own checks are notes by now and recorded as doubted (`checkPolicy.doubted`, `own-check-points.ts`): the card says them in the doubt's own sentence (the one the plan card's
  // points use) and counts them apart, so it never reads "No blocking problems" over a check the plan check wanted revised.
  const policy = workflow.checkPolicy;
  const doubts = new Map((policy?.doubted ?? []).map((entry) => [entry.text, entry] as const));
  const untrusted = new Set(untrustedDoubtedCheckIds(policy));
  const marked = (critique.critiques.at(-1)?.points ?? []).slice(0, 8).map((point, index) => {
    // The record says which points it is made of (`doubt-points.ts`); one stored before that is found by its words.
    const made = (policy?.doubted ?? []).find((entry) => isMadeOfPoint(entry, index) === true);
    const doubt = point.severity === "blocking" ? undefined : made === undefined ? doubts.get(oneLineCut(point.text, 500)) : { ...made, text: point.text };
    const trusted = doubt !== undefined && !untrusted.has(doubt.checkId);
    // A doubted check's sentence is framed from its label and point redacted ON THEIR OWN: redacting the framed sentence read `tests pass": Check` as a password pair (beta 1215d W10: "[REDACTED]" in the line, and 205 characters
    // over the line's 200, so the whole card was lost to `planCheck.lines.#.text:too_big`). The cut comes last either way.
    const text = doubt === undefined ? redactText(plainPointOf(point.text, 200, { aboutCheck: point.checkId !== undefined }).text) : doubtedCheckSentence({ label: redactText(doubt.label), text: redactText(doubt.text) }, trusted, 200);
    return { blocking: point.severity === "blocking", doubted: doubt === undefined || trusted ? undefined : doubt.checkId, text: plainLine(text, 200) };
  }).map((line) => (line.text === "" && line.blocking ? { ...line, text: UNSAID_PROBLEM } : line)).filter((line) => line.text !== "");
  const lines = marked.map((line) => ({ text: line.text, blocking: line.blocking }));
  return lines.length === 0 ? undefined : { lines, verdict: planCheckVerdictOf(lines, new Set(marked.flatMap((line) => line.doubted ?? [])).size, marked.filter((line) => line.doubted !== undefined).length) };
}

/**
 * The design card's check, as lines in the plan check's own shape (mock frame 04, "Design check"): what the design review found, from the stored review alone (`designCardFactsOf`, never a model's say-so). Each open blocker is a
 * blocking line (an open blocker needs a one-line reason to approve; it never removes Approve here), each open major and each place where the planner and a reviewer differ is a note, and a review that ran with nothing open says so in
 * one line. A review that did not run says so in the one fixed line (`designNotRunLine`); nothing is shown while no review ran or is still running (an earlier design's findings are not carried over). Never throws.
 */
export function designCheckOf(workflow: WorkflowSnapshot): PlanCardView["planCheck"] | undefined {
  const review = workflow.designReview;
  if (review === undefined || workflow.reviewPhase !== "DESIGN") return undefined;
  const line = (text: string, blocking: boolean) => ({ text: redactText(plainPointOf(text, 200).text), blocking });
  const notRun = designNotRunLine(review);
  if (notRun !== undefined) return { lines: [line(notRun, false)], verdict: "The design check did not run." };
  if (review.status !== "done" && review.status !== "stopped_at_cap") return undefined;
  const facts = designCardFactsOf(review, []);
  const coverage = reviewCoverage(facts.reviewers);
  const lines = [
    ...facts.blockers.map((blocker) => line(`${blocker.section}: ${blocker.text}`, true)),
    ...(facts.majors === 0 ? [] : [line(`${String(facts.majors)} open major ${facts.majors === 1 ? "finding" : "findings"} the planner did not settle.`, false)]),
    ...facts.disagreements.map((entry) => line(`The planner and a reviewer differ at ${entry.section}: ${entry.text}`, false)),
    ...(review.status === "stopped_at_cap" ? [line("The review stopped at its cost limit.", false)] : []),
    // "In part" is for a review some of whose reviewers were checked: when none could be, it says what the design panel says ("No reviewer could be checked."), never "0 of 3 ... ran only in part".
    ...(coverage === "partial" ? [line(`${String(facts.reviewers.verified)} of ${String(facts.reviewers.planned)} reviewers could be checked, so the review ran only in part.`, false)] : []),
    ...(coverage === "none" ? [line(NO_REVIEWER_CHECKED_WORDS, false)] : []),
  ].filter((entry) => entry.text !== "").slice(0, 8);
  if (lines.length > 0) return { lines, verdict: planCheckVerdictOf(lines) };
  return facts.reviewers.verified > 0 ? { lines: [line(`${String(facts.reviewers.verified)} fresh ${facts.reviewers.verified === 1 ? "reviewer" : "reviewers"} read the design and found no open problems.`, false)], verdict: "No problems found." } : undefined;
}

/** The three AI behaviour moves as view actions (their forms are described at the press from the waiting plan, so `needsDialog`). */
function promptCheckGroupActions(binding: NonNullable<TaskViewCore["action"]>["binding"]): TaskViewCore["secondary"] {
  return PROMPT_CHECK_ACTION_IDS.map((id) => ({ id, label: ACTION_WORDS[id].label, allowed: true, needsDialog: true, ...(binding === undefined ? {} : { binding }) }));
}

/** What the view layer adds to a card beyond the reader's own state: the plan check's lines, who may decide, and whether Approve is offered while blocking problems stand. */
export interface PlanCardMore { workflow?: WorkflowSnapshot | undefined; askedBy?: string | undefined }

/** Whose approval the card waits on, in one sentence ("Waiting on Dana to approve. You can read the plan."): the person, else the role, else the plain "someone". */
function waitingOnSentence(wait: TaskViewCore["wait"]): string {
  // A person's name is theirs, not Rovara's: one plain line (no hidden or control character, no address), as the card's own lines are.
  const who = plainLine(redactText(wait?.who?.name ?? wait?.role ?? ""), 100);
  return planCardWaitingOn(who === "" ? "someone" : who);
}

/**
 * The card as the task view serves it: the card and where this reader stands on it. Only while the view waits on an approval of the document (`PLAN_APPROVAL`: the one wait code of a plan, a design and the requirements); in any other state, the
 * card is not served, so the page cannot draw an open approval beside an "Approved" badge. A reader who may decide gets `needs_you` (the buttons are the view's own `action` and `secondary`); everyone else gets the sentence and no button.
 */
export function planCardViewOf(card: PlanOneScreen | undefined, core: Pick<TaskViewCore, "status" | "wait" | "action">, fields?: readonly PlanCardApprovalInput[], more?: PlanCardMore): PlanCardView | undefined {
  return planCardViewResultOf(card, core, fields, more).card;
}

/** A field as it is SERVED in `approval.fields`: only the keys the contract the readers hold knows (the length a text takes goes in the form's own `max`, never here). */
function servedField(field: PlanCardApprovalInput): PlanCardApprovalField {
  const { maxChars: _limit, ...served } = field;
  void _limit;
  return served;
}

/** Where the reader stands on the card: whether they may decide, who may, and whether Approve is offered (not while a blocking plan-check problem stands: the door refuses it too, and "Ask for changes" is). */
function approvalOf(core: Pick<TaskViewCore, "wait">, mayDecide: boolean, fields: readonly PlanCardApprovalInput[] | undefined, more: PlanCardMore | undefined) {
  const blocked = planBlockingProblems(more?.workflow).length > 0;
  // Who may decide is said on both states (a reader who may not decide reads who can); a name is one plain line, whatever characters it holds.
  const asked = more?.askedBy === undefined ? undefined : plainLine(redactText(more.askedBy), 80);
  return { ...(mayDecide ? { state: "needs_you", ...(fields === undefined || fields.length === 0 ? {} : { fields: fields.map(servedField), form: fields.map(approvalFieldAsInputField) }) } : { state: "waiting_on", waitingOn: waitingOnSentence(core.wait) }), canApprove: redactText(decidersSentence(asked)), ...(blocked ? { approveOffered: false } : {}) };
}

/** PROMPT-CHECKS: the AI behaviour group's own moves, for a reader who may decide the plan, bound to the plan version this card shows (the binding of the view's plan action); nobody else is served them. */
function alsoApprovingFor(card: PlanOneScreen, core: Pick<TaskViewCore, "action">, mayDecide: boolean): PlanOneScreen["alsoApproving"] {
  return card.alsoApproving?.map((group) => {
    const { actions: _drop, ...plain } = group; void _drop;
    return group.kind === "prompt_checks" && mayDecide && core.action?.binding !== undefined ? { ...plain, actions: promptCheckGroupActions(core.action.binding) } : plain;
  });
}

/**
 * The same, with the rule codes when the view of the card does not read (the card itself was fine): never a silent fallback. A string of the members this layer adds (the plan check's lines, the reader's inputs, the sentence of who may decide)
 * that breaks one rule is repaired by that rule's own words and told in `repaired` (rule codes, never a word of the card), so one odd character in a person's name or a check's label never costs the person the whole card (`plan-card-repair.ts`).
 */
export function planCardViewResultOf(card: PlanOneScreen | undefined, core: Pick<TaskViewCore, "status" | "wait" | "action">, fields?: readonly PlanCardApprovalInput[], more?: PlanCardMore): { card?: PlanCardView; unavailable?: PlanCardUnavailable; repaired?: readonly string[] } {
  if (card === undefined || core.wait?.code !== "PLAN_APPROVAL") return {};
  // A reader who may decide holds the plan's button: "Needs you" (the asker, a co-owner) or "waiting" on the asker, with "You can also decide" (a maintainer, an admin). A reader who may not has no action at all.
  const mayDecide = (core.status === "needs_you" || core.status === "waiting") && core.action?.allowed === true;
  const planCheck = planCheckOf(more?.workflow);
  const approval = approvalOf(core, mayDecide, fields, more);
  const alsoApproving = alsoApprovingFor(card, core, mayDecide);
  const read = readViewRepairing({ ...card, ...(alsoApproving === undefined ? {} : { alsoApproving }), ...(planCheck === undefined ? {} : { planCheck }), approval });
  return { ...(read.view === undefined ? { unavailable: { ...CARD_UNAVAILABLE.view, rules: read.rules ?? [] } } : { card: read.view }), ...(read.repaired.length === 0 ? {} : { repaired: read.repaired }) };
}
