// Playbook P1: the "### Proof" section of a Rovara Code (version 2) pull request description: a requirement-to-evidence table (Requirement | Evidence | Result), and "What wasn't tested". (The test-proof lines are in the Tests section, once; this table only uses the per-check verdicts to mark a row "proven".)
// `buildProofTable` (proof-table.ts) decides the rows and has already made every string inert and redacted; this module only lays them out in Markdown, in plain words, and shrinks them to fit.
//
// The shrink order, level by level (`proofSection(...)(level)`): 0 full evidence; 1 fewer and shorter evidence entries; 2 evidence as counts; 3 the same, and the proven and passed rows folded into one
// count line; 4 shorter requirement text and bullets without text. A failed row, a partly tested row and a not-tested item are listed at every level: they are what a reader must not miss.
import { type LedgerRow, DEFAULT_PAGE_MEASURE_POLICY, type PageMeasureRun, type PageMeasureReviewVerdict, type BrowserEvidenceNotRunReason, ALREADY_FAILING_WORDS, checkedNotProvenRowWords, proofShownWords, type ProofShownState, outsidePlanNote, PROVEN_BY_WORDS, provenByOfRuleKinds, provenByWordFor, isTestPath, TestProofSchema, workflowCheckResultBroken, workflowSelectedChecks, untrustedDoubtedCheckIds, type PlanClaim, type PlanDocument, type ProvenBy, type SignInMark, type TestProof, type WorkflowSnapshot, type PageAssertionOutcome, type SignedInUnitRow, type SignedInMeasureUnitRow, madeFieldsOf, type PromptChecksArtifact, promptCheckSectionLines } from "@agentx/contracts";
import { contentProofOf } from "./content-only.js";
import { couldntRunReasonsOf } from "./proof-ledger.js";
import { inertLine } from "./inert-text.js";
import { ASSERTION_FAILED_WORDS, buildProofSummary, type ProofAssertionInput, type ProofPictureInput, type ProofSummaryInput } from "./proof-summary.js";
import { pictureCoversOf, proofPicturesOf } from "./proof-pictures.js";
import { withVisionReads } from "./vision-lower.js";
import { taskHasEnded, withEndedReviews, withReviewsOwed } from "./review-owed.js";
import type { ProofStatePicture } from "./proof-pictures.js";
import type { EvidencePack, VisionReads } from "@agentx/contracts";
import type { ChangedFilesRead } from "./pull-request-body.js";
import { evidenceLines, runPackOf, type ProofEvidenceContext } from "./evidence-lines.js";
import type { KeptTestServices } from "./kept-test-services.js";
import { untrustedPointDoubtsOf } from "../plan/doubt-points.js";
import { allAlreadyFailing, signedInInputOf, signedInMeasureInputOf, buildProofTable, changedTestFilesOf, testsWeakenedOf, notChangingCounts, proofReasonLines, MOCK_PROOF_PREFIX, testProofQualifier, type ProofCheckResult, type ProofEvidence, type ProofResult, type ProofRow, type ProofScenarioRow, type ProofTable, type ProofTableInput, type ProofTestRules, checkIdOfProofItem, readinessIdsMatch, pageCheckInputOf, pageMeasureInputOf, promptCheckInputOf, placedFieldsOf } from "./proof-table.js";

/**
 * What the Proof section reads about design review, already resolved by the design-review code (port lane L9: `designProofLine` and `designLinksByClaim` over the approved design). `line` is the one
 * design line of the section (inert, counts and fixed words only); `linksFor` gives, for the plan's claim ids, the `§3.N` subsections of the APPROVED design that name each (a claim no section names is
 * absent). Absent from the context (design review off, or no approved design): the section is exactly what it was, byte for byte.
 */
export interface ProofDesignContext {
  line: string;
  linksFor(claimIds: readonly string[]): ReadonlyMap<string, readonly string[]>;
}

/** What the Proof section needs beyond the workflow; absent, or without a plan with claims, the section is left out. */
export interface ProofContext {
  /** The owner-approved coding plan (a structured one). */
  plan?: PlanDocument | undefined;
  /** The rows of the task's browser and API round for this code, when it had one. */
  scenarioRows?: readonly ProofScenarioRow[] | undefined;
  /** Rung 2: the verdicts of the approved plan's page checks on the base code and on the change (ids and results only), as the browser evidence run kept them for this code. Absent: the run took none (a requirement a page check was planned for is then "could not check"). */
  pageAssertions?: readonly PageAssertionOutcome[] | undefined;
  /** The fixed reason the browser run took no picture for this code (`browserEvidence.notRunOf`), when its pack says one. Said beside the requirements a page check or pictures were planned for, instead of nothing. Absent: as before. */
  browserNotRun?: BrowserEvidenceNotRunReason | undefined;
  /**
   * BV4: the measured outcomes of the approved plan's measure checks (typed browser assertions) for this code, and the independent reviews of them (`reviewPageChecks`). Absent: none taken or asked, so a requirement a measure check
   * was planned for reads "couldn't check", never Proven. `pageMeasureNotReviewers` are the builder's and the planner's model-call ids, whose word never counts as a review.
   */
  pageMeasureRun?: PageMeasureRun | undefined;
  pageMeasureReviews?: readonly PageMeasureReviewVerdict[] | undefined;
  pageMeasureNotReviewers?: readonly string[] | undefined;
  /** Rung 3: the signed-in units' rows the browser evidence run kept for exactly this code and exactly the plan's signed-in checks. Absent: none (every signed-in check then reads "Couldn't check"). */
  signedInRows?: readonly SignedInUnitRow[] | undefined;
  /**
   * BVW2: the signed-in MEASURE units' rows the browser evidence run kept for exactly this code and exactly the plan's signed-in measure checks, and the independent `sm` reviews of them (kept in their own row, read by
   * `proofWithKeptTestRules`). Absent: none kept or asked, so every signed-in measure check reads "couldn't check". The reviewer ids that never count are `pageMeasureNotReviewers` (the same task's planning and coding runs).
   */
  signedInMeasureRows?: readonly SignedInMeasureUnitRow[] | undefined;
  signedInMeasureReviews?: readonly PageMeasureReviewVerdict[] | undefined;
  /** AI behaviour checks: the artifact the CHECKS run saved for exactly this code (`promptChecksOfTask`). Absent: none was saved (a requirement a prompt check was planned for then reads "could not check"). */
  promptChecks?: PromptChecksArtifact | undefined;
  /** ONE-PROOF-PATH P1: the completed ledger of the plan's checks for this code (`proofLedgerOfTask`): one row per planned check, ran or could not run with a fixed reason. A planned check that no run took reads "Couldn't check: the check was not run (<reason>)". Absent: as before. */
  ledger?: readonly LedgerRow[] | undefined;
  /** The pictures of the change's pages from the browser run, as the proof record carries them (`browserEvidence.picturesOf`). Absent: those the context's own `evidence.read` names, if any. A picture is evidence beside a requirement and never proves it. */
  pictures?: readonly ProofPictureInput[] | undefined;
  /**
   * PCV: the pictures the browser run took AFTER each measure check's steps, at that check's own screen size (one before and after pair per measure visit: a page, a screen size and a list of steps), from the pack of this code
   * (`browserEvidence.statePicturesOf`). Read ONLY by the picture check (`vision-review.ts`), which must judge the state the check measured, never the page as first loaded. Never shown as a page's pictures. Absent: none taken.
   */
  statePictures?: readonly ProofStatePicture[] | undefined;
  /** BV9: the picture check's kept reads for this code, per requirement id (`vision-review.ts`). Applied to the table once (`withVisionReads`): a read can flag or lower a row, never raise it. Absent: no read. */
  visionReads?: VisionReads | undefined;
  /** BV9P: the requirements with pictures whose picture check is still owed (no settled read yet): a proven one is held as "being checked" until the reviews pass ends it (`vision-lower.ts`). Absent: none owed. */
  visionOwed?: readonly string[] | undefined;
  /**
   * OP-HOLD 1225: the requirements whose test review or kind review will still be asked for this code (`test-review-run.ts` `reviewsStillOwed`, the asker's own reading): each, and every requirement above one that reads Proven, is held as
   * "being reviewed" (`review-owed.ts`). Set on EVERY read of the proof (also to none), so a proof object kept from an earlier read never carries a stale set. Absent: none.
   */
  testReviewOwed?: readonly string[] | undefined;
  /** OP-REPOS 1225: checks recorded after the reviews' earlier clock had ended (`test-review-run.ts` `lateChecksAfterEnd`): a requirement that reads Proven is not held for `testReviewOwed`. Set on every read; absent: held as always. */
  testReviewOwedKeepsProven?: true | undefined;
  /** OP-HOLD 1225 (hole 5): the task has ended (merged or closed: `review-owed.ts` `taskHasEnded`), so a test review never asked will never be: it reads "Couldn't check", never "being reviewed" (`withEndedReviews`). Set on every read; absent: not ended. */
  taskEnded?: true | undefined;
  /**
   * OP-HOLD 1225 (second review, rule A): the requirements whose review was never answered when the hold's bound ended with the code still unverified (the pull request exists, the verify never took): they read "Couldn't check" (the
   * existing fixed words) and so does every proven row above one, never "being reviewed" and never Proven. A later verify starts the review as usual and the reading may improve. Set on every read; absent: none.
   */
  testReviewNeverAsked?: readonly string[] | undefined;
  /** OP-HOLD 1225 (second review, rule B): a read of the proof's own records failed, so this context holds every requirement for the moment: it says nothing about what is owed, and no description is written from it. Set on every read; absent: none failed. */
  readsFailed?: true | undefined;
  /** OP-EVIDENCE-HOLD 1226: the cause of `readsFailed` was an INPUT of the proof that could not be read (the browser run's pictures, the page and measure verdicts, the plan's dry run); a read of the same context again keeps it (the inputs are not read again). */
  inputsFailed?: true | undefined;
  /** What the plan's dry run found for each proposed check on the unchanged code (see `ProofTableInput.checkBaseRuns`); absent when none was recorded. */
  checkBaseRuns?: ProofTableInput["checkBaseRuns"];
  /** The test proof read for this code; the table ignores it unless it is bound to the workflow's candidate digest. */
  testProof?: TestProof | undefined;
  /** Dependencies actually used by the workflow's recorded check results. Optional reader input; old writers need not supply it. */
  checkDependencies?: ProofTableInput["checkDependencies"];
  /** What each check carries that a person should know (the one caveat model, proof-notes.ts), by plan check id. */
  checkCaveats?: ProofTableInput["checkCaveats"];
  realModelRun?: ProofTableInput["realModelRun"];
  /** Proof and evidence P8: the evidence pack for this code and how much of it the pull request shows (see evidence-lines.ts). Used only when the pack is bound to the workflow's candidate digest. */
  evidence?: ProofEvidenceContext | undefined;
  /** FX4 item 4: the evidence pack kept for this code, for the readers of the worker's per-test report (the run-inclusion rule, the record's per-test comparison) on a hosted task. Never read by the description's evidence lines (`evidence` is). Use `runPackOf`. */
  runPack?: EvidencePack | undefined;
  /** EMULATOR 1213: the test services of the run that checked this code, read back from the broker's own dispatch record and the worker's usage record when no evidence pack names them (see kept-test-services.ts). The pack's own rows win. */
  testServices?: KeptTestServices | undefined;
  /** The description already had a Proof section but the inputs above could not be read in time (see proof-keep.ts): the section shows `PROOF_STALE_LINE` instead of the old table. Used instead of `plan`. */
  stale?: boolean | undefined;
  /** Design review (DR12): the approved design and how it was reviewed and approved. Absent (design review off, or no approved design): the section is exactly as it was, byte for byte. */
  design?: ProofDesignContext | undefined;
  /** ONE-PLAN 1210: the browser assertions the executor recorded for the requirements (see `ProofAssertionInput`); one counts only when it ran against this workflow's candidate build. Absent: no requirement is proven by a browser check. */
  assertions?: readonly ProofAssertionInput[] | undefined;
  /** The roles each requirement names, written into the approved plan: an assertion must hold for each (see `ProofSummaryInput.requirementRoles`). */
  assertionRoles?: ReadonlyMap<string, readonly string[]> | undefined;
  /** G1204-66: the context was made from the approved plan alone (no design review ran, so no test proof or evidence was read with it): the table lists the plan's requirements, and nothing else about the description changes. */
  planOnly?: true | undefined;
  /**
   * Rung 1 (owner 2026-12-10): the rules for a test Rovara wrote in its own change are live for this code, with the independent review of each test (`reviews`, by requirement id) and the text the change added to its test files.
   * Absent (a task verified before the rules, or a read that failed): the table is exactly as it was.
   */
  testRules?: Pick<ProofTestRules, "reviews" | "testSources" | "scenarios"> | undefined;
}

/** The table's rules input from the context and the host's file list: the non-test files the change touched are what a test must import to be about the change. */
export function testRulesOf(proof: ProofContext | undefined, changedFiles: ChangedFilesRead | undefined): { testRules: ProofTestRules } | Record<string, never> {
  const rules = proof?.testRules;
  if (rules === undefined) return {};
  return { testRules: { ...rules, changedSources: (changedFiles?.files ?? []).filter((file) => !isTestPath(file.path)).map((file) => file.path) } };
}

/** The whole body of a Proof section whose table is out of date and could not be rebuilt in time. */
export const PROOF_STALE_LINE = "Proof is being updated for the latest change.";

/** The last shrink level (0 is the full section). */
export const PROOF_LEVEL_LAST = 4;

const RESULT_WORDS: Record<ProofResult, string> = { proven: `✅ ${PROVEN_BY_WORDS.test}`, passed: checkedNotProvenRowWords(), failed: "❌ Failed", partly_tested: "⚠ Not proven: part of it is not tested", not_tested: "⚠ Not proven: not tested" };
/** The Result cell: a row proven only by reading a file says so (G1204-100/109), so "proven" is never read as "a test failed on the old code". */
/** A row the rule kept from Proven says why, in the rule's own words. */
const ruledWords = (row: ProofRow): string | undefined => (row.result === "passed" && row.ruleVerdict !== undefined && row.ruleVerdict.result !== "proven" ? row.ruleVerdict.words : undefined);
/** A proven row says how: a test that simulates the sign-in, or a file read. */
const provenWordsOf = (row: ProofRow): string | undefined => {
  if (row.result !== "proven") return undefined;
  // THE one mapping (`provenByOfRuleKinds`): the kinds the rule says proved it, weakest label first; the same function the proof record uses, so the table and every surface say the same.
  if (row.ruleVerdict?.result === "proven") {
    const method = provenByOfRuleKinds(row.ruleVerdict.provenBy, { simulatedSignIn: row.ruleVerdict.simulatedSignIn, scenarioSignedIn: row.ruleVerdict.scenarioSignedIn, signedInStandIn: row.ruleVerdict.signIn?.by === "standin" });
    if (method !== "test") return `✅ ${provenByWordFor(method, [{ signIn: row.ruleVerdict.signIn, ...placedFieldsOf(row.ruleVerdict) }])}`;
    // A requirement to keep, proven by a test that passes before and after: still "Proven: test", and says what the test showed.
    if (row.ruleVerdict.reason === "test_unchanged_passes_both") return `✅ ${PROVEN_BY_WORDS.test} (behaviour unchanged, passes before and after)`;
    // The plan said the test would fail on the unchanged code; it passed there, and the requirement is that behaviour stays: said, never hidden.
    if (row.ruleVerdict.reason === "test_unchanged_prediction_wrong") return `✅ ${PROVEN_BY_WORDS.test} (behaviour unchanged, passes before and after; the plan expected it to fail before)`;
  }
  return row.basis === "file_content" ? `✅ ${PROVEN_BY_WORDS["file-read"]}` : undefined;
};
/** A row nothing tested says why when its checks were already failing or could not run. */
const notTestedWordsOf = (row: ProofRow): string | undefined => {
  if (row.result !== "not_tested") return undefined;
  if (allAlreadyFailing(row.evidence)) return `⚠ Not proven (${ALREADY_FAILING_WORDS})`;
  return row.evidence.length > 0 && row.evidence.every((item) => item.state === "not_checked") ? "⚠ Couldn't check: its check couldn't run" : undefined;
};
const checkedResultWords = (row: ProofRow): string => ruledWords(row) ?? provenWordsOf(row) ?? notTestedWordsOf(row)
  ?? (row.result === "passed" ? checkedNotProvenRowWords(row.evidence.find((item) => item.notProvenReason !== undefined)?.notProvenReason, row.notProvenWhy) : RESULT_WORDS[row.result]);
/** ONE-PLAN 1210: the words of a row the proof record promoted to proven (a browser check that asserts what the requirement names, run on the candidate build, held): it names the check; none for any other row. */
const promotedWords = (row: ProofRow, provenIds: ProvenFacts | undefined): string | undefined => {
  const fact = provenIds?.get(row.claimId);
  return row.result === "proven" || fact === undefined ? undefined : `✅ ${provenByWordFor(fact.method, [{ signIn: fact.signIn }])}${fact.labels.length === 0 ? "" : ` - ${fact.labels.slice(0, 2).map((label) => label.replace(/[|\r\n]/gu, " ")).join(", ")}`}`;
};
/** The words of a row the table marks proven but the proof record does not count as proven (a browser check that asserts it failed, or a file read for a requirement about behaviour): the record decides, so the row says what the record says. */
const downgradedWords = (row: ProofRow, downgraded: DowngradedFacts | undefined): string | undefined => {
  const fact = downgraded?.get(row.claimId);
  return fact === undefined ? undefined : `${fact.failed ? "❌" : "⚠"} not proven (${fact.why.replace(/[|\r\n]/gu, " ")})`;
};
/**
 * A row the record does not count as proven reads the record's own state and reason, the same words as the task page. A row whose table words already say exactly that keeps them (they carry the table's own mark); one that says
 * something else (an older sentence for the same row) says what the record says.
 */
const shownWords = (row: ProofRow, shown: ShownFacts | undefined): string | undefined => {
  const fact = row.result === "proven" ? undefined : shown?.get(row.claimId);
  // A failed row keeps the table's words (a check for it failed): its reason is the check's, shown beside it.
  // A row none of whose checks gave a verdict (could not run, already failing) keeps its own words: they name the check's state, which the record's reason repeats.
  if (fact === undefined || fact.state === "failed" || (row.evidence.length > 0 && row.evidence.every((item) => item.state === "not_checked"))) return undefined;
  const record = inertLine(proofShownWords(fact.state, fact.reason), 300).replace(/[|\r\n]/gu, " ");
  const own = checkedResultWords(row);
  const mark = /^(?:✅|❌|⚠) /u.exec(own)?.[0] ?? "";
  if (own.slice(mark.length).toLowerCase() === record.toLowerCase()) return undefined;
  return `${mark !== "" || fact.state === "could_not_check" || fact.state === "checking" ? "⚠ " : ""}${record}`;
};
const resultWords = (row: ProofRow, provenIds?: ProvenFacts, downgraded?: DowngradedFacts, shown?: ShownFacts): string => downgradedWords(row, downgraded) ?? promotedWords(row, provenIds) ?? shownWords(row, shown) ?? checkedResultWords(row);
const STATE_WORDS: Record<ProofEvidence["state"], string> = { proven: "passed, fails on the original code", passed: "passed", failed: "failed", not_checked: "not checked" };
/** One piece of evidence's state in words: a check that was already failing before the change says so, never "failed". */
const stateWordsOf = (item: ProofEvidence): string => (item.alreadyFailing === true ? ALREADY_FAILING_WORDS : STATE_WORDS[item.state]);

/** The notes of a row beside its verdict ("the page check couldn't run: the app did not start"): fixed sentences, made inert for the table cell. Empty when the row has none. */
const notesOf = (row: ProofRow): string => (row.notes === undefined || row.notes.length === 0 ? "" : ` (${row.notes.map((note) => inertLine(note, 200).replace(/[|\r\n]/gu, " ")).join("; ")})`);

/** What `buildProofSummary` needs to judge browser assertions: the recorded assertions, the candidate and approved-plan digests they must carry, and the roles each requirement names. */
export type AssertionFacts = Pick<ProofSummaryInput, "assertions" | "candidateDigest" | "planDigest" | "requirementRoles" | "pictureCovers">;

/** The assertion facts of a workflow and its proof context: the candidate build and the latest plan artifact's digest (the plan the owner approved), which the assertions must be frozen with. */
export function assertionFactsOf(workflow: WorkflowSnapshot, proof: ProofContext | undefined): AssertionFacts {
  const pictureCovers = pictureCoversOf(proof?.plan, proofPicturesOf(proof, workflow.candidate?.digest));
  return { assertions: proof?.assertions, candidateDigest: workflow.candidate?.digest, planDigest: workflow.artifacts.filter((artifact) => artifact.type === "plan").at(-1)?.sha256, requirementRoles: proof?.assertionRoles, ...(pictureCovers === undefined ? {} : { pictureCovers }) };
}

/** The requirements the proof record counts as proven, each with HOW it was proven (`ProvenBy`) and the labels of the checks behind it. */
export type ProvenFacts = ReadonlyMap<string, { method: ProvenBy; labels: readonly string[]; signIn?: SignInMark | undefined }>;

/** The requirements whose table row says proven and whose proof record does not: the id with the record's own reason (and whether a check that asserts it failed). */
export type DowngradedFacts = ReadonlyMap<string, { why: string; failed: boolean }>;

/** The state and reason the proof record gives each requirement it does not count as proven, in the words the task page reads (`proofShownWords`): the pull request's rows and counts read the same facts, so the two cannot give different reasons. */
export type ShownFacts = ReadonlyMap<string, { state: ProofShownState; reason?: string | undefined }>;

/** What the proof record says of the requirements: which are proven (the one rule, `buildProofSummary`, that the table's words, the verdict's count and the task page's count all read), and which rows the table marks proven that the record does not (it decides). */
function recordFactsOf(table: ProofTable, claimTexts: ReadonlyMap<string, string>, pictures: readonly ProofPictureInput[], assertionFacts: AssertionFacts): { proven: ProvenFacts; downgraded: DowngradedFacts; shown: ShownFacts } {
  const summary = buildProofSummary({ table, claimTexts, checkResults: [], pictures, ...assertionFacts });
  const proven = summary.requirements.filter((requirement) => requirement.status === "proven");
  // Each proven requirement with the labels of the checks behind it (a picture is never one): the table says which check proved it.
  const facts: ProvenFacts = new Map(proven.map((requirement) => [requirement.id, { method: requirement.provenBy ?? "test", signIn: requirement.signIn, labels: requirement.evidence.filter((item) => item.kind !== "picture").map((item) => item.label) }]));
  const downgraded = new Map<string, { why: string; failed: boolean }>();
  for (const row of table.rows) {
    if (row.result !== "proven" || facts.has(row.claimId)) continue;
    // A requirement still being checked (a review on its way) is not a gap and has no "Not checked" line: its own reason says what it waits on.
    const why = summary.notChecked.find((gap) => gap.what.startsWith(`Requirement ${row.claimId}: `))?.why ?? summary.requirements.find((requirement) => requirement.id === row.claimId && requirement.state === "checking")?.reason ?? "the proof record does not count it as proven";
    downgraded.set(row.claimId, { why, failed: why === ASSERTION_FAILED_WORDS });
  }
  const shown: ShownFacts = new Map(summary.requirements.filter((requirement) => requirement.status !== "proven" && requirement.state !== undefined).map((requirement) => [requirement.id, { state: requirement.state!, reason: requirement.reason }]));
  return { proven: facts, downgraded, shown };
}

/** The "what wasn't tested" items of the table without a requirement the proof record counts as proven (a picture of its page proved it): a requirement is never both proven and listed as not tested. */
const notTestedWithout = (table: ProofTable, provenIds: ProvenFacts): ProofTable["notTested"] => table.notTested.filter((item) => !(item.kind === "claim" && provenIds.has(item.id)));

/** The plan's proposed checks the task's owner removed (a retry that kept only some of them): the proposed checks the task no longer selects. */
const droppedCheckIdsOf = (workflow: WorkflowSnapshot): string[] => {
  const policy = workflow.checkPolicy;
  return policy?.selectedProposedIds === undefined ? [] : policy.proposed.filter((check) => !policy.selectedProposedIds!.includes(check.id)).map((check) => check.id);
};

/** The check ids recorded with the workflow's check results for its current code, in the order the worker numbers its checks `readiness:<index>` (see `checkIdOfProofItem`); none when the results are for other code or there are none. */
export const recordedCheckIdsOf = (workflow: WorkflowSnapshot): string[] => proofCheckResults(workflow).map((result) => result.checkId);

/** The workflow's recorded check results as the table reads them. */
function recordedCheckResults(workflow: WorkflowSnapshot, recorded: NonNullable<WorkflowSnapshot["verification"]>): ProofCheckResult[] {
  const labels = new Map(workflowSelectedChecks(workflow.checkPolicy).map((check) => [check.id, check.label]));
  return recorded.results.map((result) => ({
    checkId: result.checkId, label: labels.get(result.checkId), status: result.status,
    couldNotRun: workflowCheckResultBroken(result) || result.neverStarted === true,
    ...(result.alreadyFailing === true ? { alreadyFailing: true } : {}), ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...madeFieldsOf(result),
    ...(result.proofNote === undefined ? {} : { proofNote: result.proofNote }),
    ...(result.testsRan === undefined ? {} : { testsRan: result.testsRan }),
  }));
}

/** The check results recorded for the workflow's current code; none for results recorded for other code or a review-only task. */
export function proofCheckResults(workflow: WorkflowSnapshot): ProofCheckResult[] {
  const digest = workflow.candidate?.digest;
  const recorded = digest !== undefined && workflow.verification?.candidateDigest === digest ? workflow.verification : undefined;
  return recorded === undefined ? [] : recordedCheckResults(workflow, recorded);
}

/** A blocked, closed or merged task waits on nothing more: a check result or a review it never got is final (Couldn't check), never "Checking" forever. */
export const workflowStopped = (workflow: Pick<WorkflowSnapshot, "state" | "stage">): boolean => workflow.state === "BLOCKED" || workflow.stage === "CLOSED" || workflow.stage === "MERGED";

/**
 * DEEP-CHECK 1220 Issue 3: THE one rule for "the check results of the task's current code are not in yet". The checks of the candidate are still running: a candidate exists, no result is recorded for it, the task is not review only, and
 * the workflow has not stopped (a blocked, closed or merged task waits on nothing more, so what did not run is final: Couldn't check). The requirement counts (`requirementProofOf`) send nothing then, and the proof record
 * (`readProofOfTask`) reads such requirements as Checking, never Couldn't check.
 */
export function checkResultsNotInYet(workflow: WorkflowSnapshot): boolean {
  if (workflow.candidate === undefined || workflowStopped(workflow)) return false;
  return proofCheckResults(workflow).length === 0 && workflow.verification?.reviewOnly !== true;
}

/**
 * CW 1220: the proof record of this task is of an EARLIER version: a candidate exists, but a fix round is building its replacement (the stage is before Verify) and the task has not stopped. The counts and rows are the previous version's; the
 * task page says so (`ProofSummary.earlierVersion`) instead of showing them as where the task stands. A stopped task keeps showing what it last had.
 */
export function proofIsOfEarlierVersion(workflow: Pick<WorkflowSnapshot, "state" | "stage" | "candidate">): boolean {
  return workflow.candidate !== undefined && !workflowStopped(workflow) && (workflow.stage === "UNDERSTAND" || workflow.stage === "PLAN" || workflow.stage === "PLAN_CRITIQUE" || workflow.stage === "PLAN_REVIEW" || workflow.stage === "IMPLEMENT");
}

/** The results recorded for code that is no longer the candidate (the task page shows them, labelled as earlier); none when the results are for the current code or there are none. */
export function earlierProofCheckResults(workflow: WorkflowSnapshot): ProofCheckResult[] {
  const recorded = workflow.verification;
  return recorded === undefined || recorded.candidateDigest === workflow.candidate?.digest ? [] : recordedCheckResults(workflow, recorded);
}

const flatClaimIds = (claims: readonly PlanClaim[]): string[] => claims.flatMap((claim) => [claim.id, ...flatClaimIds(claim.children ?? [])]);

const cut = (text: string, max: number) => {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max - 1).join("")}…`;
};
/** A table cell: one line, and a pipe cannot add a column. */
const cell = (text: string) => text.replaceAll("|", "¦");
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The folded rows, counted by the ONE rule (owner 2026-12-11): every numbered line of the plan (1, 1.1 and 2 are three) is a requirement, everywhere a count is said (the verdict's "Proven" line, the card's "covers all N", the proof summary). */
const foldedWords = (folded: ReadonlyArray<{ claimId: string }>): string => plural(folded.length, "more requirement");

function evidenceCell(row: ProofRow, level: number): string {
  const design = row.designSections === undefined ? undefined : `design ${row.designSections.join(", ")}`;
  const own = evidenceCellOf(row, level);
  return design === undefined ? own : `${design}; ${own}`;
}

function evidenceCellOf(row: ProofRow, level: number): string {
  if (row.evidence.length === 0) return "none";
  const entry = (item: ProofEvidence, max: number) => {
    const label = level === 1 && item.notProvenReason === "made_by_rovara" ? item.label.replace(MOCK_PROOF_PREFIX, "Rovara mock: ") : item.label;
    // A page check that proves the requirement says so in its one fixed phrase, with no state beside it.
    if ((item.kind === "page_check" || item.kind === "signed_in" || item.kind === "prompt_check") && item.state === "proven") return cut(label, max);
    // CLEAN-PROOF-2: the check's proof note is said whole beside its label at every level that lists the check (the label is what gets cut, never the note).
    return `${item.kind === "scenario" ? "Scenario: " : ""}${cut(label, max)} (${stateWordsOf(item)}${item.note === undefined ? "" : `; ${cell(item.note)}`})`;
  };
  if (level === 0) return row.evidence.slice(0, 4).map((item) => entry(item, 80)).join("; ") + (row.evidence.length > 4 ? ` and ${row.evidence.length - 4} more` : "");
  if (level === 1) return row.evidence.slice(0, 2).map((item) => entry(item, 40)).join("; ") + (row.evidence.length > 2 ? ` and ${row.evidence.length - 2} more` : "");
  const checks = row.evidence.filter((item) => item.kind === "check").length;
  const pages = row.evidence.filter((item) => item.kind === "page_check" || item.kind === "signed_in" || item.kind === "prompt_check").length;
  const scenarios = row.evidence.length - checks - pages;
  // CLEAN-PROOF-2: even the shortest form says that a check carries a note, so a shrunk table never reads cleaner than the record.
  const noted = row.evidence.some((item) => item.note !== undefined) ? "; a check carries a proof note (see the Proof tab)" : "";
  return [...(checks > 0 ? [plural(checks, "check")] : []), ...(pages > 0 ? [plural(pages, "browser check")] : []), ...(scenarios > 0 ? [plural(scenarios, "scenario")] : [])].join(", ") + noted;
}

/** The names of the tests the broker's own TestProof, bound to this code's digest, says fail on the original code (per-test verdicts only); undefined when there is no such proof or it has no per-test verdicts. */
export function provenTestNames(testProof: unknown, candidateDigest: string | undefined): ReadonlySet<string> | undefined {
  if (candidateDigest === undefined || testProof === undefined) return undefined;
  const parsed = TestProofSchema.safeParse(testProof);
  if (!parsed.success || parsed.data.candidateDigest !== candidateDigest) return undefined;
  const items = parsed.data.items.filter((item) => item.granularity === "test" && item.test !== undefined);
  return items.length === 0 ? undefined : new Set(items.filter((item) => item.verdict === "proves_change").map((item) => item.test!));
}

/**
 * The section's builder, or undefined when there is no approved plan with claims (the section is then left out and the description is exactly as it was). The table is computed once; call the
 * returned function with a shrink level (0..PROOF_LEVEL_LAST) for the lines at that level, without the blank line that separates the section from Tests.
 */
/** The reasons some evidence is not Proven, then the note about files outside the plan, each followed by a blank line. */
function pushReasonLines(lines: string[], table: ProofTable, workflow: WorkflowSnapshot): void {
  for (const reason of [...proofReasonLines(table), outsidePlanNote(workflow.flow)]) if (reason !== "") lines.push(reason, "");
}

/**
 * FX3 item 1: the pack's checks keyed by the plan's check id. The worker's `readiness:<index>` ids are mapped through the recorded results (`checkIdOfProofItem`); none is returned unless the pack names exactly the recorded checks. A check whose id
 * maps to no recorded check, or that is named twice (two reports for one check: which is the run?), is dropped, never guessed: the table then reads "no report", never Proven.
 */
function packChecksByRecordedId<T extends { checkId: string }>(checks: readonly T[], recordedCheckIds: readonly string[]): [string, T][] {
  if (!readinessIdsMatch(checks.map((check) => check.checkId), recordedCheckIds)) return [];
  const mapped = checks.flatMap((check) => { const id = checkIdOfProofItem(check.checkId, recordedCheckIds); return id === undefined ? [] : [[id, check] as [string, T]]; });
  const counts = new Map<string, number>();
  for (const [id] of mapped) counts.set(id, (counts.get(id) ?? 0) + 1);
  return mapped.filter(([id]) => counts.get(id) === 1);
}

/**
 * FALSE PROVEN 1213: what the run-record rule needs to show a process or suite-pass requirement by the project's whole-suite run: the change's complete file list (a change to how the suite runs is never shown by it), the tests each check's
 * per-test report shows passed, from the evidence pack for this very code (a run with no test in its report is never shown by it), and the test files the change deletes or skips (Fable 1213B P1-1: a weakened suite is never shown by it). Each is absent when it is not known, and the rule then reads Couldn't check.
 */
function runRecordFactsOf(workflow: WorkflowSnapshot, proof: ProofContext | undefined, changedFiles: ChangedFilesRead | undefined): Pick<ProofTableInput, "changeFileList" | "suiteTestsPassed" | "weakenedTestFiles" | "suiteTestNames" | "changeFileStates"> {
  const pack = runPackOf(proof, workflow.candidate?.digest);
  // FX3 item 1: the worker writes the pack's checks as `readiness:<index>`, while the table looks a run up by the plan's check id (`required-1`, `proposed-3`). The pack's checks are read through the recorded results (`checkIdOfProofItem`),
  // the same mapping the test proof uses, and only when the pack names exactly the recorded checks (`readinessIdsMatch`): a pack for other results, or an id that maps to no recorded check, is left out and the rule reads "no report".
  const byPlanId = packChecksByRecordedId(pack?.checks ?? [], recordedCheckIdsOf(workflow));
  const passed = new Map(byPlanId.flatMap(([id, check]) => (check.tests === undefined ? [] : [[id, check.tests.passed] as const])));
  // DEEP-CHECK-1220 Issue 2: each check's per-test report for this very code (a name the pack marks `unlisted` is no test id and is left out), for a run-inclusion requirement.
  const names = new Map(byPlanId.flatMap(([id, check]) => (check.tests === undefined ? [] : [[id, (check.tests.names ?? []).filter((name) => name.unlisted !== true).map((name) => ({ name: name.name, status: name.status }))] as const])));
  // Fable 1213B P1-1: the test files the change deletes or skips, read even from an incomplete list (a weakening it shows is a weakening).
  const weakened = testsWeakenedOf(changedFiles?.files);
  return { ...(weakened.length === 0 ? {} : { weakenedTestFiles: weakened }), ...(changedFiles?.complete === true ? { changeFileList: changedFiles.files.flatMap((file) => [file.path, ...(file.renamedFrom === undefined ? [] : [file.renamedFrom])].map((path) => ({ repository: file.repository, path }))) } : {}), ...(passed.size === 0 ? {} : { suiteTestsPassed: passed }), ...(names.size === 0 ? {} : { suiteTestNames: names }), ...changeFileStatesOf(changedFiles) };
}

/**
 * DEEP-CHECK-1220 Issue 2: how the change touches each file (added: the diff's own "new file" line, `fileAdded`; removed: a deleted file; else edited), from the COMPLETE list only. A renamed file is edited under its new name and removed
 * under its old one. Absent when the list is not complete: a run-inclusion or placement requirement is then never Proven.
 */
function changeFileStatesOf(changedFiles: ChangedFilesRead | undefined): Pick<ProofTableInput, "changeFileStates"> {
  if (changedFiles?.complete !== true) return {};
  return { changeFileStates: changedFiles.files.flatMap((file) => [
    { repository: file.repository, path: file.path, state: file.fileDeleted === true ? "removed" as const : file.fileAdded === true ? "added" as const : "edited" as const },
    ...(file.renamedFrom === undefined ? [] : [{ repository: file.repository, path: file.renamedFrom, state: "removed" as const }]),
  ]) };
}

/** The proof table of an approved plan: the one read of the workflow's checks, scenarios and kept evidence that the description's section and the drawers both use. */
function proofTableOf(workflow: WorkflowSnapshot, proof: ProofContext | undefined, changedFiles: ChangedFilesRead | undefined, plan: PlanDocument, designLinks: ProofTableInput["designLinks"]): ProofTable {
  // BV9: the picture check flags rows and may lower a proven one (or hold it while the check is owed), never raises one; every surface reads this one table.
  return withEndedReviews(withReviewsOwed(withVisionReads(buildProofTable({
    plan, ...contentProofOf(workflow, changedFiles), droppedCheckIds: droppedCheckIdsOf(workflow), doubtedCheckIds: untrustedDoubtedCheckIds(workflow.checkPolicy), doubts: untrustedPointDoubtsOf(workflow, plan), changedTestFiles: changedTestFilesOf(changedFiles?.files), checkResults: proofCheckResults(workflow), scenarioRows: proof?.scenarioRows ?? [], testProof: proof?.testProof, candidateDigest: workflow.candidate?.digest, recordedCheckIds: recordedCheckIdsOf(workflow),
    checkDependencies: proof?.checkDependencies, ...(proof?.checkCaveats === undefined ? {} : { checkCaveats: proof.checkCaveats }), realModelRun: proof?.realModelRun, checkBaseRuns: proof?.checkBaseRuns,
    ...pageCheckInputOf(plan, proof?.pageAssertions, proof?.browserNotRun, couldntRunReasonsOf(proof?.ledger ?? [])), ...pageMeasureInputOf(plan, { run: proof?.pageMeasureRun, reviews: proof?.pageMeasureReviews, notReviewers: proof?.pageMeasureNotReviewers ?? [], policy: DEFAULT_PAGE_MEASURE_POLICY, browserNotRun: proof?.browserNotRun }, couldntRunReasonsOf(proof?.ledger ?? [])), ...(proof?.browserNotRun === undefined ? {} : { noPictures: true }), ...signedInInputOf(plan, proof?.signedInRows, couldntRunReasonsOf(proof?.ledger ?? [])), ...signedInMeasureInputOf(plan, { rows: proof?.signedInMeasureRows, reviews: proof?.signedInMeasureReviews, notReviewers: proof?.pageMeasureNotReviewers ?? [], policy: DEFAULT_PAGE_MEASURE_POLICY }, couldntRunReasonsOf(proof?.ledger ?? [])), ...promptCheckInputOf(plan, proof?.promptChecks, couldntRunReasonsOf(proof?.ledger ?? [])),
    ...(designLinks === undefined ? {} : { designLinks }), ...testRulesOf(proof, changedFiles), ...runRecordFactsOf(workflow, proof, changedFiles),
  }), proof?.visionReads, plan, proof?.visionOwed), plan, proof?.testReviewOwed ?? proof?.testReviewNeverAsked, proof?.testReviewOwedKeepsProven === true), proof?.taskEnded === true || proof?.testReviewNeverAsked !== undefined || taskHasEnded({}, workflow), proof?.taskEnded === true || taskHasEnded({}, workflow));
}

const requirementMaxOf = (level: number): number => (level >= 4 ? 60 : level >= 3 ? 120 : level >= 2 ? 160 : level === 1 ? 200 : 300);

/** The rows left out at the shrink levels that fold passing rows (never a failed, partly tested or downgraded one), and the rows shown. */
function foldedAndShown(table: ProofTable, level: number, downgraded: DowngradedFacts): { folded: ProofRow[]; shown: ProofRow[] } {
  const folded = level >= 3 ? table.rows.filter((row) => (row.result === "proven" || row.result === "passed") && !downgraded.has(row.claimId)) : [];
  return { folded, shown: table.rows.filter((row) => !folded.includes(row)) };
}

/** The requirement table's lines (none when no row is shown). */
function tableLines(shown: readonly ProofRow[], level: number, provenIds: ProvenFacts, downgraded: DowngradedFacts, reading: ShownFacts): string[] {
  if (shown.length === 0) return [];
  return ["| Requirement | Evidence | Result |", "| --- | --- | --- |",
    ...shown.map((row) => `| ${cell(`${row.claimId}: ${cut(row.requirement, requirementMaxOf(level))}`)} | ${cell(evidenceCell(row, level))} | ${resultWords(row, provenIds, downgraded, reading)}${notesOf(row)} |`)];
}

/** The line that says how many passing rows were left out to keep the description short (none when none were). */
function foldedLines(folded: readonly ProofRow[]): string[] {
  if (folded.length === 0) return [];
  const proven = folded.filter((row) => row.result === "proven" && row.basis === undefined).length;
  return ["", `${foldedWords(folded)} proven or passed${proven > 0 ? ` (${proven} also fail${proven === 1 ? "s" : ""} on the original code)` : ""}; their rows are left out to keep this description short.`];
}

/** One "What wasn't tested" bullet. Level 4 names the item by its ID only; the others by its words, cut. */
function notTestedBullet(item: ProofTable["notTested"][number], level: number): string {
  const noun = item.kind === "claim" ? "Requirement" : item.kind === "scenario" ? "Scenario" : "Check";
  const name = level >= 4 ? item.id : item.kind === "claim" ? `${item.id}: ${cut(item.text, level >= 2 ? 80 : 120)}` : cut(item.text, 80);
  return `- ${noun} ${name} (${item.reason})`;
}

export function proofSection(workflow: WorkflowSnapshot, proof: ProofContext | undefined, resultLabel?: string, changedFiles?: ChangedFilesRead): ((level: number) => string[]) | undefined {
  if (proof?.stale === true) return () => ["### Proof", "", PROOF_STALE_LINE];
  const plan = proof?.plan;
  if (plan === undefined || !Array.isArray(plan.claims) || plan.claims.length === 0) return undefined;
  // Design review (DR12): links to sections that exist in the APPROVED design only; with no design context the table is built exactly as before.
  const design = proof?.design;
  const designLinks = design === undefined ? undefined : design.linksFor(flatClaimIds(plan.claims));
  const table = proofTableOf(workflow, proof, changedFiles, plan, designLinks);
  const { proven: provenIds, downgraded, shown: reading } = recordFactsOf(table, new Map(flatClaims(plan.claims).map((claim) => [claim.id, claim.text])), proofPicturesOf(proof, workflow.candidate?.digest), assertionFactsOf(workflow, proof));
  const notTestedItems = notTestedWithout(table, provenIds);
  return (level) => {
    const { folded, shown } = foldedAndShown(table, level, downgraded);
    // Setup and test health SH18: with the four results on, the table starts with the result (one of four fixed words), the same as the Testing section's heading.
    const lines = ["### Proof", "", ...(resultLabel === undefined ? [] : [`Result: ${resultLabel}`, ""]), ...(design === undefined ? [] : [design.line, ""])];
    // Keep the reason even when evidence labels or whole passing rows are shortened away.
    pushReasonLines(lines, table, workflow);
    lines.push(...tableLines(shown, level, provenIds, downgraded, reading), ...foldedLines(folded));
    // Proof and evidence P8: counts per kind and coverage (levels 0 and 1 only), then Environment, what was not run and the link, then the mocked and not-selected items under "What wasn't tested".
    const evidence = evidenceLines(proof?.evidence, workflow.candidate?.digest, level, { proven: provenTestNames(proof?.testProof, workflow.candidate?.digest), testProofQualifier: testProofQualifier(proof?.testProof, workflow.candidate?.digest, { recordedCheckIds: recordedCheckIdsOf(workflow), checkDependencies: proof?.checkDependencies, realModelRun: proof?.realModelRun }), alreadyListed: new Set(notTestedItems.map((item) => `${item.kind}:${item.id}`)) });
    if (evidence.lines.length > 0) lines.push("", ...evidence.lines.map((line) => `- ${line}`));
    if (notTestedItems.length > 0 || evidence.notTested.length > 0) {
      lines.push("", "What wasn't tested:", ...evidence.notTested, ...notTestedItems.map((item) => notTestedBullet(item, level)));
    }
    return lines;
  };
}

/**
 * L4-C: the Proof section's parts for the redesigned description (design pr-redesign.md 2.2): the requirement table and the not-tested bullets for the "Requirements and proof" drawer, and the evidence lines split for
 * the "Checks" and "Test setup" drawers. The table is computed once; `render(level)` shrinks with the same levels as `proofSection` (0..PROOF_LEVEL_LAST), never dropping a failed row, a partly tested row or a not-tested
 * item. `claimTexts` has each requirement's own words (raw: the verdict object makes them inert), `table` the rows the verdict counts. Undefined when there is no approved plan with claims; `stale` when the section's reads
 * could not be made in time (the drawer then says it is being updated).
 */
export interface ProofParts {
  table: ReturnType<typeof buildProofTable>;
  /** G1204-68: the plan's "Not changing" items and how many a check covers; absent when the plan lists none. */
  notChanging?: ReturnType<typeof notChangingCounts>;
  claimTexts: ReadonlyMap<string, string>;
  stale: boolean;
  /** ONE-PLAN 1210 (proof record): the pictures of the change's pages from the browser run, as the record carries them. A picture is evidence beside a requirement and never proves it. */
  pictures?: readonly ProofPictureInput[];
  /** What `buildProofSummary` needs to judge the recorded browser assertions (see `assertionFactsOf`). */
  assertionFacts?: AssertionFacts;
  /** The requirements the proof record counts as proven (`buildProofSummary`): the table's words, the verdict's count and the task page's count all read this one set. */
  provenIds?: ProvenFacts;
  /** The rows the table marks proven that the proof record does not count as proven (the record decides: the table's words and the verdict's count read this too). */
  downgraded?: DowngradedFacts;
  /** What the proof record says of every requirement it does not count as proven (state and reason): the table's rows and the verdict's counts read it. */
  reading?: ShownFacts;
  render(level: number): { requirements: string[]; notTested: string[]; checksEvidence: string[]; setupEvidence: string[] };
}

/** The "AI behaviour checks" section (counts and fixed words only) after the evidence lines of the checks drawer. */
const withPromptLines = (lines: string[], proof: ProofContext | undefined): string[] => { const section = promptCheckSectionLines(proof?.promptChecks); return section.length === 0 ? lines : [...lines, ...(lines.length === 0 ? [] : [""]), ...section]; };

const flatClaims = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flatClaims(claim.children ?? [])]);

export function proofParts(workflow: WorkflowSnapshot, proof: ProofContext | undefined, changedFiles?: ChangedFilesRead): ProofParts | undefined {
  const plan = proof?.plan;
  const planned = plan !== undefined && Array.isArray(plan.claims) && plan.claims.length > 0;
  const evidenceFor = (level: number, alreadyListed?: ReadonlySet<string>) => evidenceLines(proof?.evidence, workflow.candidate?.digest, level, {
    proven: provenTestNames(proof?.testProof, workflow.candidate?.digest),
    testProofQualifier: testProofQualifier(proof?.testProof, workflow.candidate?.digest, { recordedCheckIds: recordedCheckIdsOf(workflow), checkDependencies: proof?.checkDependencies, realModelRun: proof?.realModelRun }),
    ...(alreadyListed === undefined ? {} : { alreadyListed }),
  });
  if (proof?.stale === true) return { table: { rows: [], notTested: [] }, claimTexts: new Map(), stale: true, render: (level) => ({ requirements: [PROOF_STALE_LINE], notTested: [], checksEvidence: evidenceFor(level).checks, setupEvidence: evidenceFor(level).setup }) };
  if (!planned) {
    // No requirements to speak of: the evidence still has lines for the Checks and Test setup drawers.
    if (proof?.evidence === undefined) return undefined;
    return { table: { rows: [], notTested: [] }, claimTexts: new Map(), stale: false, render: (level) => { const evidence = evidenceFor(level); return { requirements: [], notTested: evidence.notTested, checksEvidence: withPromptLines(evidence.checks, proof), setupEvidence: evidence.setup }; } };
  }
  const design = proof?.design;
  const designLinks = design === undefined ? undefined : design.linksFor(flatClaimIds(plan.claims));
  const table = proofTableOf(workflow, proof, changedFiles, plan, designLinks);
  const claimTexts = new Map(flatClaims(plan.claims).map((claim) => [claim.id, claim.text]));
  // The one rule for "proven" (proof-summary.ts): the table's words, the verdict's count and the task page's count all read these ids.
  const pictures = proofPicturesOf(proof, workflow.candidate?.digest);
  const { proven: provenIds, downgraded, shown: reading } = recordFactsOf(table, claimTexts, pictures, assertionFactsOf(workflow, proof));
  const notTestedItems = notTestedWithout(table, provenIds);
  return {
    table, claimTexts, pictures, provenIds, downgraded, reading, stale: false, assertionFacts: assertionFactsOf(workflow, proof), notChanging: notChangingCounts({ plan, checkResults: proofCheckResults(workflow), doubts: untrustedPointDoubtsOf(workflow) }),
    render(level) {
      const { folded, shown } = foldedAndShown(table, level, downgraded);
      const lines: string[] = [...(design === undefined ? [] : [design.line, ""])];
      pushReasonLines(lines, table, workflow);
      lines.push(...tableLines(shown, level, provenIds, downgraded, reading), ...foldedLines(folded));
      const evidence = evidenceFor(level, new Set(notTestedItems.map((item) => `${item.kind}:${item.id}`)));
      const notTested = [...evidence.notTested, ...notTestedItems.map((item) => notTestedBullet(item, level))];
      return { requirements: lines, notTested, checksEvidence: withPromptLines(evidence.checks, proof), setupEvidence: evidence.setup };
    },
  };
}
