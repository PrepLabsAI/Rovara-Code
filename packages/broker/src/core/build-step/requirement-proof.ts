// G1204-100, G1204-109: the requirement counts of a task's current code, from the SAME table the pull request description's "Proven" line is written from (`proofParts` over the same plan, proof context and host file list), so
// the task page's "criteria proven" and the description can never count with two rules. Read-only: it writes nothing, and a read that fails leaves it out (the evidence index then sends no counts and a client says nothing more).
import { NOT_PROVEN_WHY_WORDS, type EvidencePack, provenRequirementCount, redactText, repositoriesNeedingPullRequest, type NotCheckedItem, type ProofSummary, type VerdictRequirement, type WorkflowSnapshot } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { requirementsOf } from "../proof/pull-request-layout.js";
import { checkResultsNotInYet, proofCheckResults, proofParts, workflowStopped, type ProofContext } from "../proof/proof-section.js";
import { testProofLinesOf } from "../proof/proof-table.js";
import { alreadyFailingForResults, readableFailingTests } from "../proof/verification-result.js";
import { planIdsOfEvidence } from "../proof/readiness-ids.js";
import { baselineIdsFor } from "./failing-before.js";
import { buildProofSummary, type ProofBaseline } from "../proof/proof-summary.js";
import type { ChangedFilesRead } from "../proof/pull-request-body.js";
import { verifiedChangedFiles } from "./changed-files.js";
import { lookAtVerifiedRow } from "./verified-files.js";
import { contentOnlyAwaitsFileList } from "../proof/content-only.js";
import { promptChecksOfTask } from "../proof/prompt-checks-reader.js";
import { promptCheckLineOf, promptChecksViewOf } from "@agentx/contracts";
import { runPackOf } from "../proof/evidence-lines.js";
import { approvedCodingPlan, pageAssertionsOfTask, pageMeasureRunOfTask, signedInMeasureRowsOfTask, statePicturesOfTask, signedInRowsOfTask, browserNotRunOfTask, browserPicturesOfTask, proofContextWithBaseRuns, proofLedgerOfTask } from "./plan-input.js";
import { proofWithKeptTestRules } from "./test-review-run.js";
import { watchedReads } from "./watched-reads.js";
import { watchUnavailable } from "../read-unavailable.js";
import { createHash } from "node:crypto";
import { log } from "../task-flow/support.js";

/** What the evidence index sends: how many of the plan's requirements are proven, and each requirement's result in the words of the description's table (`proven`, `passed`, `failed`, `partly_tested`, `not_tested`). */
export interface RequirementProofSummary {
  total: number;
  proven: number;
  results: Array<{
    id: string; /** G1204-177: the requirement's own words (the plan's claim text, plain and cut), so a page never has to make a title up from the id ("Requirement 1.1.1"). */ title?: string; result: VerdictRequirement["result"]; basis?: "file_content";
    /** G1206: why a requirement that is not (fully) tested is not, in the table's fixed words ("its checks only read files; nothing ran the code", "a linked check or scenario did not run", "no check or scenario names it"). A page says THIS, never "no check covered it" beside a check that passed. */
    reason?: string;
  }>;
}

/** The requirement's words as a title: one plain line, cut; none when the plan's claim has no text. */
const TITLE_MAX = 200;
function titleOf(text: string): { title?: string } {
  const flat = redactText(text).replace(/\p{Cc}+/gu, " ").replace(/\s+/gu, " ").trim();
  const characters = Array.from(flat);
  return flat === "" ? {} : { title: characters.length > TITLE_MAX ? `${characters.slice(0, TITLE_MAX - 1).join("")}…` : flat };
}

/** The summary of a table's rows; undefined when there is no table (no approved plan with claims, or one being updated). */
export function requirementSummaryOf(parts: ReturnType<typeof proofParts>): RequirementProofSummary | undefined {
  const requirements = requirementsOf(parts);
  if (requirements === undefined || parts === undefined) return undefined;
  const basisOf = new Map(parts.table.rows.map((row) => [row.claimId, row.basis]));
  // A requirement that is "checked, not proven" says why too (owner 2026-12-08), in the words of the description's row.
  const whyNot = new Map<string, string>([...parts.table.rows.flatMap((row) => (row.notProvenWhy === undefined ? [] : [[row.claimId, NOT_PROVEN_WHY_WORDS[row.notProvenWhy]] as const])), ...parts.table.notTested.filter((item) => item.kind === "claim").map((item) => [item.id, item.reason] as const)]);
  // Rung 1: a requirement the rule for a test in the change kept from Proven says why in the rule's own fixed words (a failed review names the reviewer's one line).
  for (const row of parts.table.rows) if (row.ruleVerdict !== undefined && row.ruleVerdict.result !== "proven") whyNot.set(row.claimId, row.ruleVerdict.words);
  // Beta 1211: a row the table proved that the proof record does not count (a file read for a requirement about behaviour, a browser assertion that failed) is sent as "passed" by `requirementsOf`; it says the record's own reason,
  // so a page never has to fill the gap with words of its own ("this kind of check can't prove it").
  for (const [claimId, fact] of parts.downgraded ?? []) whyNot.set(claimId, fact.why);
  // A requirement the proof record promoted to proven (a passed check covers it, or a picture of its page) says no reason it is not: only the table's own unproven rows carry one.
  const promoted = new Set(parts.table.rows.filter((row) => row.result !== "proven" && parts.provenIds?.has(row.claimId) === true).map((row) => row.claimId));
  return { ...provenRequirementCount(requirements), results: requirements.map((requirement) => ({ id: requirement.id, ...titleOf(requirement.text), result: requirement.notProvenReason === undefined || requirement.result !== "proven" ? requirement.result : "passed", ...(basisOf.get(requirement.id) !== "file_content" || requirement.result !== "proven" ? {} : { basis: "file_content" as const }), ...(whyNot.get(requirement.id) === undefined || promoted.has(requirement.id) ? {} : { reason: whyNot.get(requirement.id)! }) })) };
}

/** The requirement counts of the task's current code, or undefined (not a version 2 task, no candidate, no approved plan with claims, or a read that failed). Never throws. */
export async function requirementProofOf(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot | undefined): Promise<RequirementProofSummary | undefined> {
  try {
    const candidate = workflow?.candidate;
    if (workflow === undefined || workflow.definitionVersion !== "1.1.0" || candidate === undefined) return undefined;
    // No check result is recorded for this code yet (the checks are still running, or none could report): every requirement would read "not tested" beside checks that are passing, so no count is sent until the results are in.
    if (checkResultsNotInYet(workflow)) return undefined;
    const plan = await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined);
    // OP-HOLD 1225: the verified row is looked at ONCE; a look that FAILED is no count at all (the file list is unknown, so a requirement a page check proves would read Proven beside a list nobody read).
    const look = await lookAtVerifiedRow(deps, task.workspaceId, candidate.digest, workflow);
    if (look.state === "failed") return undefined;
    const proof = await proofWithKeptTestRules(deps, task, workflow, await proofContextWithBaseRuns(deps.artifacts, workflow, await deps.designReview?.proofContext?.(deps, task, workflow).catch(() => undefined), plan, await pageAssertionsOfTask(deps, task, candidate.digest, plan), await signedInRowsOfTask(deps, task, candidate.digest, plan), await promptChecksOfTask(deps, task, candidate.digest), await browserNotRunOfTask(deps, task, candidate.digest), await browserPicturesOfTask(deps, task, candidate.digest), await proofLedgerOfTask(deps, task, candidate.digest, plan), await pageMeasureRunOfTask(deps, task, candidate.digest, plan), await signedInMeasureRowsOfTask(deps, task, candidate.digest, plan), await statePicturesOfTask(deps, task, candidate.digest)), { verified: look });
    const files = look.state === "found" ? look.row.read : undefined;
    // A documents-only change whose changed files the code host has not given yet: the count would read 0 now and change once the list is in (beta 1211), so none is sent until then.
    if (contentOnlyAwaitsFileList(workflow, files)) return undefined;
    return requirementSummaryOf(proofParts(workflow, proof, files));
  } catch {
    return undefined;
  }
}

/**
 * The failing test ids of each failed check in the task's evidence pack (only where the pack names them whole), keyed by the plan's check id: what the record compares with the stored baseline's ids. FX4 item 2: the pack's checks are the
 * worker's `readiness:<index>`, mapped through the recorded results (`planIdsOfEvidence`); a pack that does not name exactly the recorded checks gives nothing. The ids are given only for a check the pack shows failing on the original
 * code too (`class: already_failing`, `before: failed`): the record then excuses it only when this task's own old-code run and the stored baseline both say so, never from the baseline alone.
 */
export function failingTestsOf(pack: EvidencePack | undefined, workflow: WorkflowSnapshot): Map<string, string[]> | undefined {
  if (pack === undefined) return undefined;
  const planIds = planIdsOfEvidence(workflow, pack.checks);
  if (planIds === undefined) return undefined;
  const entries = pack.checks.flatMap((check): Array<[string, string[]]> => {
    const planId = planIds.get(check.checkId);
    const names = check.after === "failed" && check.before === "failed" && check.class === "already_failing" ? readableFailingTests(check) : undefined;
    return planId === undefined || names === undefined ? [] : [[planId, names]];
  });
  return entries.length === 0 ? undefined : new Map(entries);
}

/**
 * ONE-PLAN 1210 (PLAN.md 5.5, milestone M4): the task's proof as ONE record (`ProofSummary`, Appendix A.4), from the same table, check results and pictures the description and the proof index are written from. The task view, Slack, Linear
 * and the description all render this record (contracts `proof-words.ts`), so they cannot disagree. `baseline` is the hook for the stored known-failing baseline (M6a: the parity lane's `ROVARA_VERIFICATION_RESULTS` store); `notChecked`
 * adds the gaps the profile and the run name (a capability that was missing). `setupFilesExcluded` is 0 until the setup base lane reports the count of setup files kept out of the change.
 */
export function proofSummaryOfParts(workflow: WorkflowSnapshot, parts: ReturnType<typeof proofParts>, proof: ProofContext | undefined, files: ChangedFilesRead | undefined, extra: { project?: string | undefined; baseline?: ProofBaseline | undefined; proofLink?: string | undefined; notChecked?: readonly NotCheckedItem[] | undefined; setupFilesExcluded?: number | undefined } = {}): ProofSummary {
  const changed = files?.files ?? [];
  // PROMPT-CHECKS (finish b): the one-line AI behaviour verdict rides on the record, so the done message in Slack and Linear says it with the proof line.
  const aiBehaviour = promptCheckLineOf(proof?.promptChecks);
  const summary = buildProofSummary({
    table: parts?.table ?? { rows: [], notTested: [] }, claimTexts: parts?.claimTexts, checkResults: proofCheckResults(workflow), scenarioRows: proof?.scenarioRows, pictures: parts?.pictures, ...parts?.assertionFacts,
    // DEEP-CHECK 1220 Issue 3: the one "not in yet" rule `requirementProofOf` reads too, so a requirement whose checks are still running reads Checking here, never Couldn't check.
    ...(checkResultsNotInYet(workflow) ? { checksPending: true } : {}), ...(workflowStopped(workflow) ? { stopped: true } : {}),
    baseline: extra.baseline, failingTests: failingTestsOf(runPackOf(proof, workflow.candidate?.digest), workflow), proofLink: extra.proofLink, notChecked: extra.notChecked,
    ...(files === undefined || workflow.candidate === undefined ? {} : {
      candidate: {
        // Only the repositories the change touched (the ones that get a pull request): a one-repository change in a project of three says "1 repository", not 3 (beta 12-13).
        repos: repositoriesNeedingPullRequest(workflow.candidate.repositories).map((repository) => repository.repositoryId), files: changed.length,
        plus: changed.reduce((total, file) => total + (file.added ?? 0), 0), minus: changed.reduce((total, file) => total + (file.removed ?? 0), 0), setupFilesExcluded: extra.setupFilesExcluded ?? 0,
      },
    }),
  });
  // The view contract's `proof.promptChecks`: the block without answers (every reader of the record may see it; the panel with answers is a signed-in source reader's, not served here yet).
  const block = promptChecksViewOf(proof?.promptChecks, {}, { withAnswers: false, ...(extra.project === undefined ? {} : { project: extra.project }) });
  // X11: the same test-proof lines the pull request says, so the page and the description read one fact.
  const testProofLines = testProofLinesOf(proof?.testProof, workflow.candidate?.digest).slice(0, 5).map((line) => line.slice(0, 300));
  return { ...summary, ...(aiBehaviour === undefined ? {} : { aiBehaviour: aiBehaviour.slice(0, 300) }), ...(testProofLines.length === 0 ? {} : { testProof: testProofLines }), ...(block === undefined ? {} : { promptChecks: block as unknown as ProofSummary["promptChecks"] }) };
}

/** The stored baseline (the nightly's failing tests and a maintainer's marks, while the four results are on) as the record compares it: each failed check's baseline ids. Undefined when there is none: the record then says it cannot tell. */
async function storedBaselineOf(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot): Promise<ProofBaseline | undefined> {
  const failed = proofCheckResults(workflow).filter((result) => result.status === "FAILED").map((result) => result.checkId);
  if (failed.length === 0) return undefined;
  const entries = await alreadyFailingForResults({ store: deps.store, now: () => (deps.now?.() ?? new Date()).getTime() }, { companyId: deps.companyId, project: task.project, taskId: task.taskId });
  return entries.length === 0 ? undefined : { knownFailingCheckIds: new Set(), failingTestsByCheck: new Map(failed.map((checkId) => [checkId, baselineIdsFor(checkId, entries)])) };
}

/**
 * Whether the task's proof COUNT waits on the code host's list of changed files (a documents-only change whose list is not in yet: `contentOnlyAwaitsFileList`). The task view then leaves out the count and the summary, never the merge
 * move or its inputs (review 1211). False when it cannot tell. Never throws.
 */
export async function proofCountAwaitsFileList(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot | undefined): Promise<boolean> {
  const candidate = workflow?.candidate;
  if (workflow === undefined || candidate === undefined) return false;
  try {
    return contentOnlyAwaitsFileList(workflow, await verifiedChangedFiles(deps, task.workspaceId, candidate.digest, workflow));
  } catch {
    return false;
  }
}

/** Whether the task has a proof record at all: a version 1.1.0 task with a candidate. Without one nothing can be read of its proof (the merge asks the person's tick for that, `NO_PROOF_RECORD_STANDING`). */
export const taskHasProofRecord = (workflow: WorkflowSnapshot | undefined): boolean => workflow !== undefined && workflow.definitionVersion === "1.1.0" && workflow.candidate !== undefined;

/**
 * What reading the task's proof gave (Batch C, C1): the record, none to read (not a version 2 task, or no candidate: the merge then asks the person's tick), or a read that could not be finished. The read is ALL OR NOTHING: a
 * part the record needs (the plan, the plan's dry run, the design review's context, the browser evidence, the kept test answers, the changed files, the stored baseline) that could not be read makes the whole read `unread`
 * with its reason, never a record with fewer proven rows. A part that does not exist (the call answers nothing) is not a failure.
 */
export type ProofRead = { kind: "read"; summary: ProofSummary } | { kind: "absent" } | { kind: "unread"; reason: string };

const errorNameOf = (error: unknown): string => (error instanceof Error ? error.name : "unknown");
/** Names a failed read in a reason: the call and the kind of error, at most three, never a message (a message may hold a name or a path). */
const reasonOf = (failures: ReadonlyArray<{ path: string; error: string }>): string => [...new Set(failures.map((failure) => `${failure.path}:${failure.error}`))].slice(0, 3).join(",");

/** The proof record of the task's current code, all or nothing (`ProofRead`). Never throws. */
export async function readProofOfTask(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot | undefined, extra: Parameters<typeof proofSummaryOfParts>[4] = {}): Promise<ProofRead> {
  const candidate = workflow?.candidate;
  if (workflow === undefined || !taskHasProofRecord(workflow) || candidate === undefined) return { kind: "absent" };
  const failures: Array<{ path: string; error: string }> = [];
  const watched = watchedReads(deps, (path, error) => { failures.push({ path, error: errorNameOf(error) }); });
  // A reader that keeps its own `catch` still says when it could not READ a part (`readUnavailable`): that is a failure of the read too.
  return await watchUnavailable((source) => { failures.push({ path: source, error: "unavailable" }); }, async () => {
  try {
    const plan = await approvedCodingPlan(watched.artifacts, workflow).catch(() => undefined);
    // The look is made on the plain store and names its own failure here (a read that did not answer is a failure of the whole read, all or nothing).
    const look = await lookAtVerifiedRow(deps, task.workspaceId, candidate.digest, workflow);
    if (look.state === "failed") failures.push({ path: "verified_files", error: "unreadable" });
    const proof = await proofWithKeptTestRules(watched, task, workflow, await proofContextWithBaseRuns(watched.artifacts, workflow, await watched.designReview?.proofContext?.(watched, task, workflow).catch(() => undefined), plan, await pageAssertionsOfTask(watched, task, candidate.digest, plan), await signedInRowsOfTask(watched, task, candidate.digest, plan), await promptChecksOfTask(watched, task, candidate.digest), await browserNotRunOfTask(watched, task, candidate.digest), await browserPicturesOfTask(watched, task, candidate.digest), await proofLedgerOfTask(watched, task, candidate.digest, plan), await pageMeasureRunOfTask(watched, task, candidate.digest, plan), await signedInMeasureRowsOfTask(watched, task, candidate.digest, plan), await statePicturesOfTask(watched, task, candidate.digest)), { verified: look });
    const files = look.state === "found" ? look.row.read : undefined;
    const baseline = extra.baseline ?? await storedBaselineOf(watched, task, workflow);
    const summary = proofSummaryOfParts(workflow, proofParts(workflow, proof, files), proof, files, { project: task.project, ...extra, baseline });
    if (failures.length > 0) return unreadProof(deps, task, reasonOf(failures));
    return { kind: "read", summary };
  } catch (error) {
    return unreadProof(deps, task, failures.length > 0 ? reasonOf(failures) : `read:${errorNameOf(error)}`);
  }
  });
}

/**
 * What the known-failing baseline says for this task's failed checks, as one hash: part of the stored proof's key, so a mark added or removed (or a new nightly) is another proof at once. Empty where no check failed (the
 * baseline is not read for a proof then). Undefined where the baseline could not be read: nothing is kept or read from the store then. Never throws.
 */
export async function proofBaselineKeyOf(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot): Promise<string | undefined> {
  if (!proofCheckResults(workflow).some((result) => result.status === "FAILED")) return "";
  let unavailable = false;
  try {
    const baseline = await watchUnavailable(() => { unavailable = true; }, () => storedBaselineOf(deps, task, workflow));
    if (unavailable) return undefined;
    if (baseline === undefined) return "none";
    const entries = [...(baseline.failingTestsByCheck ?? [])].map(([checkId, ids]) => [checkId, [...ids].sort()] as const).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return createHash("sha256").update(JSON.stringify([entries, [...(baseline.knownFailingCheckIds ?? [])].sort()])).digest("hex");
  } catch {
    return undefined;
  }
}

function unreadProof(deps: TaskFlowDeps, task: TaskRecord, reason: string): ProofRead {
  log(deps, { event: "build_step.proof_unread", taskId: task.taskId, reason });
  return { kind: "unread", reason };
}

/** The proof record of the task's current code; undefined (not a version 2 task, no candidate, or a read that could not be finished: `readProofOfTask`). Never throws. */
export async function proofSummaryOfTask(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot | undefined, extra: Parameters<typeof proofSummaryOfParts>[4] = {}): Promise<ProofSummary | undefined> {
  const read = await readProofOfTask(deps, task, workflow, extra);
  return read.kind === "read" ? read.summary : undefined;
}
