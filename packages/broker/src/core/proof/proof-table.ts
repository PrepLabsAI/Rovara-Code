// Playbook P1: the requirement-to-evidence table of a Rovara Code (version 2) pull request. One row per claim of the approved plan; its evidence is the plan's checks whose `proves` names the claim
// (a check that proves a child also covers its ancestors, as the plan self-check counts it) and the browser/API scenarios `scenarioProves` names. A pure function: it reads nothing, writes
// nothing and calls no model. Every string it returns is redacted and inert (shared inert-text helpers), because the claims, check labels and scenario titles are a model's words and the description is public to
// the repository's readers.
//
// A claim is NOT static-only when the plan self-check says so: `planQualityFindings` gives a `claim-static-only` finding for a claim proved only by checks that read files (`grep`, `cat`, `test`) and
// by no check or scenario that runs the code. That finding is the plan's own notion; this module asks it and does not guess. (The finding names at most 32 claims and only leaf claims; a parent is
// static-only when all its leaves are.)
import { ledgerVerdictReasonFor } from "./proof-ledger.js";
import { argWordsOf, insideRepository, namesTestFile, normalFolder, runsPartOfSuite, underFolder } from "./check-command.js";
import { answersThatCount, checkScopeOf, checksRunningNewTests, checksRunningSomeOf, testFilesOfCheck, type KeptReviewOutcome } from "./check-test-files.js";
import { brokenAnswered, noteReviewedProof, proofHidesNothing, settleDoubts, withoutChecks, type ReviewedTable, type RowPass, type SettledDoubts } from "./settle-doubts.js";
import { checkIdOfProofItem, readinessIdsMatch } from "./readiness-ids.js";
import type { VisionRowKind, VisionRowOutcome, VisionSignal } from "@agentx/contracts";
import { screenRuleApplies } from "./api-requirement.js";
import { textReviewedMark } from "./text-review-mark.js";
import { confirmedKindOf, detailReadAsPlacement, kindReviewKeyFor, looserRuleWithReview, reviewedKindsOf, tagOf, taggedOtherThan, type ReviewedKind } from "./row-kind.js";
import { SignedInMeasureChecksSchema, signedInMeasureRequirementProofOf, signedInUnitsOf, type SignedInMeasureCheck, type SignedInMeasureRequirementVerdict, type SignedInMeasureUnitRow, LEDGER_VERDICT_LABELS, type CouldntRunReason, type BrowserEvidenceNotRunReason, PROOF_NOTES_MAX, REVIEW_RULES_SINCE, caveatNotes, caveatSetsAside, isTestPath, proofNote, type CheckCaveat, provenByWordFor, type SignInMark, NOT_PROVEN_WHY_ORDER, fileTextRequirementFiles, type NotProvenWhy, AGENT_REPLIES_UNCONFIRMED_WORDS, AGENT_REPLIES_DISAGREED_WORDS, SCRIPTED_AI_PROOF_WORDS, type ReplyProvenance, type RealModelCheck, inertEvidenceText, TestProofSchema, asksForNewBehaviour, isKeepBehaviourRequirement, isRunRecordRequirement, isRunInclusionRequirement, placementPathsOf, PLACEMENT_PATHS_MAX, type PlacementFileState, type PlacementInput, type RunInclusionRun, isWholeSuiteRequirement, isSuitePassRequirement, isRefusalRequirement, isNotChangingReference, notChangingReference, requirementProofOf, requirementProofWords, simulatesSignIn, type ChangedTestSource, type RunRecordClaim, type RunRecordState, type EvidenceTrustClass, type PlanClaim, type PlanDocument, type RequirementEvidenceKind, type RequirementProofReason, type RequirementProofVerdict, type ScenarioProofInput, type ScenarioProofResult, type TestProof, type TestRequirementInput, type TestReviewOutcome, pageCheckProofOf, promptCheckProofOf, promptChecksDigestOf, PROMPT_PROOF_WORDS, PROMPT_PROVEN_LABEL, type PromptCheckProofVerdict, type PromptChecksArtifact, type PromptProofReason, type PromptProofResult, type PageAssertionOutcome, type PageCheckProofReason, type PageCheckProofResult, type PageCheckProofVerdict, signedInRequirementProofOf, signedInProofWords, pageMeasureProofOf, PageMeasureChecksSchema, PAGE_MEASURE_PROOF_WORDS, type PageMeasureCheck, type PageMeasurePolicy, type PageMeasureProofReason, type PageMeasureProofVerdict, type PageMeasureReviewVerdict, type PageMeasureRun, SIGNED_IN_NETWORK_NOTE, type SignedInRequirementVerdict, type SignedInUnitRow, PROVEN_BY_WORDS, docsFakeLabel, testRequirementControlRunsOf, controlKeptChecksOf, testReviewKeyForRequirement, testReviewPasses, type UntrustedDoubt } from "@agentx/contracts";
import { checkAlwaysPasses, isStaticReaderCommand, namesCodeStructure, planQualityFindings, readerArgumentsUnchecked, readsOneOf, textRequirementFiles } from "../../developer/plan-quality.js";
import { isTestSuiteRun } from "../build-step/check-results.js";
import type { ChangedFileEntry } from "./verification-report.js";
import { isTestConfigPath } from "./weakening-paths.js";
import { testProofPullRequestLines } from "../../developer/test-proof-lines.js";
import { commandNamesDocument, commandReadsDocument, documentsNamedBy } from "./content-only.js";
import { agentReplyStatuses, type AgentRepliesStatus } from "./agent-replies.js";
import { inertLine } from "./inert-text.js";
import { isPermissionClaim as isPermissionWords, isServerRefusalClaim, permissionKindOf } from "../../developer/plan-permission.js";

const CLAIM_TEXT_MAX = 300;
const LABEL_MAX = 120;
const TEST_PROOF_LINE_MAX = 300;

/** One check's recorded result for the current code, as the workflow holds it. `couldNotRun`: the command was broken, its program missing, or it never started: the code is not at fault. */
export interface ProofCheckResult {
  checkId: string;
  label?: string | undefined;
  status: "PASS" | "FAILED" | "UNKNOWN";
  couldNotRun?: boolean | undefined;
  /** It failed, and failed the same way on the unchanged code: not the change's failure. */
  alreadyFailing?: boolean | undefined;
  /** Why it could not run, in Rovara's own plain words. */
  reason?: string | undefined;
  /** General fakes: a Rovara-made fake answered an outside call of this check, so it is never Proven (the table reads it as a `made_by_rovara` dependency). */
  madeByRovara?: true | undefined;
  /** CLEAN-PROOF-2: what Rovara could not fully vouch for in this result (private packages from the task's workspace, a round not on a clean copy). Shown beside the check's evidence on every surface; it never changes the verdict. */
  proofNote?: string | undefined;
  /** With `madeByRovara`: an approved fake drafted from this service's public API docs answered (owner decision 12-13). */
  docsFake?: string | undefined;
  /** FALSE PROVEN 1213 (tests ran): at least how many tests the runner's own summary line said passed, read by the broker from the output Rovara's worker captured (`testsRanCountOf`); the second source, after the per-test report, for "the suite ran and tests passed". Absent: not known. */
  testsRan?: number | undefined;
}

/** A browser or API scenario's row (`E2EDisplayScenario`), cut to what the table reads. */
export interface ProofScenarioRow {
  scenarioId: string;
  title: string;
  kind?: "web" | "api" | undefined;
  status: "PASSED" | "FAILED" | "UNKNOWN";
}

/** `partly_tested`: some evidence, but a part of the claim (a child claim, or a linked check or scenario) is not tested. */
export type ProofResult = "proven" | "passed" | "failed" | "partly_tested" | "not_tested";
/** `proven`: a check that also fails on the original code (a test proof). `not_checked`: no result, or it could not run. */
export type ProofEvidenceState = "proven" | "passed" | "failed" | "not_checked";

export interface ProofEvidence {
  /** `page_check`: a signed-out browser page check (rung 2), judged by `pageCheckProofOf`. */
  kind: "check" | "scenario" | "page_check" | "signed_in" | "prompt_check";
  /** Inert and cut; a scenario's label is its title. */
  label: string;
  state: ProofEvidenceState;
  /** CLEAN-PROOF-2: the check's proof note, beside its label (the record and the pull request table put it next to the label, never cut). Only on check evidence. */
  note?: string;
  /** Present only for a passing check excluded from Proven by its dependency provenance. */
  /** The service of an approved fake drafted from its public API docs that answered this check (owner decision 12-13): the check counts like any other, labelled, and is never a test against the real service. */
  docsFake?: string;
  notProvenReason?: "made_by_rovara" | "agent_replies_unconfirmed" | "agent_replies_disagreed" | "doubted_by_plan_check";
  /**
   * Owner 2026-12-27: a passing check the plan check doubted, on a requirement a SEPARATE proof with its own passing review proves (`settleDoubts`). It proves nothing itself (never `proven`, never credited), and it no longer cancels that
   * proof: `notProvenReason` is absent. A mock and unconfirmed scripted replies are never set aside so.
   */
  doubtSetAside?: true;
  /** Owner 2026-12-30: a passing old check whose own review failed for this requirement to keep, on a row the change's own reviewed tests prove (`standsAsideForOwnTests`). It passed; it is never `proven` nor credited. */
  reviewSetAside?: true;
  /**
   * A check that failed the same way on the unchanged code (`not_checked`, never `failed`): it gives no verdict on this change, so a requirement it covers is "not proven (already failing before this change)", not failed. Not part of the task page's
   * view (its `state` is `not_checked`).
   */
  alreadyFailing?: true;
}

export interface ProofRow {
  claimId: string;
  /** A `passed` row only: why its passing check does not prove it (the row says so in plain words); absent when nothing more specific is known. */
  notProvenWhy?: NotProvenWhy;
  /** Every check of this row only reads files (nothing was run for it); the headline says the checks read files (2.9). */
  readOnly?: true;
  /** G1204-100/109: present on a proven row proven by a file-reading check alone, for a change with no runtime behaviour (see `docsOnly`): `file_content`. Such a row has no test that fails on the original code; the section says so in fixed words. */
  basis?: "file_content" | "tests_ran";
  /**
   * OP-RULES 1227 (H3, owner B): present on a `file_content` row whose requirement the planner tagged file-text AND the independent text review confirmed as file text and passed (`textReviewPassed`, read from the reviews kept for THIS
   * code): the summary then no longer lets the words' list overrule it (`requirementOf`, proof-summary.ts). Never set by anything else; absent: the words decide, as before. Not stored anywhere.
   */
  textReviewed?: true;
  /** The claim's text, inert and cut to 300 characters. */
  requirement: string;
  evidence: ProofEvidence[];
  result: ProofResult;
  /** Design review (DR12): the `§3.N` subsections of the approved design that name this requirement. Present only when there are some; absent when design review is off or no section names the claim. */
  designSections?: string[];
  /** Rung 1: what the one rule for a requirement's evidence (`requirementProofOf`: a test in the change, a browser scenario) decided for this requirement, present only when the rules ran (`ProofTableInput.testRules`) and evidence of those kinds is linked to it. The row's result is never better than it says (the weakest wins). */
  ruleVerdict?: ProofRuleVerdict;
  /**
   * The ONE caveat model (proof-notes.ts, PROOF-NOTES-CONTRACT-1213): fixed sentences beside the verdict that never change it: a page or signed-in check that could not run, a fake-answered check that failed, a check whose service could
   * not start, a prompt check with no key. Shown on every surface (the PR table, the record's `notes`, the one-line proof). Absent: none.
   */
  notes?: string[];
  /**
   * The structural twin of the note "implementation detail: does not decide the parent" (owner 2026-12-14): set ONLY where that note is set (`markDetails`: a leaf `isImplementationDetail` classifies, left out of its parent's decision by
   * `decidingParts`, not proven and not failed). The merge gate reads this flag, never the note's words (`mergeDecidingCounts`, proof-words.ts). Absent: the row decides as any other.
   */
  implementationDetail?: true;
  /** OP-HOLD 1225: the row is held as "being reviewed" because a requirement BELOW it still owes a review (`review-owed.ts`), not its own: the asker's own list of held rows (`testReviewHeldOf`) leaves it out. Absent: not held for a part. */
  reviewOwedBelow?: true;
  /** The doubted checks without which this row only waits for the review of its other checks (`settleDoubts`): the asker asks for it. */
  reviewOwedWithout?: readonly string[];
  /** BV9: the picture check's read of this row (`vision-lower.ts`), when one was kept: shown beside the pictures; it can only flag or lower the row, never raise it. Absent: no read. */
  vision?: { outcome: VisionRowOutcome; signal: VisionSignal; kind: VisionRowKind; words: string };
}

/** The rule's verdict on a requirement, as the row keeps it: the result, the fixed reason and its words, the kinds that proved it, the independent review it rests on (kept on the proof record) and whether the test simulates the sign-in. */
export interface ProofRuleVerdict {
  result: ScenarioProofResult;
  reason: RequirementProofReason;
  kind: RequirementEvidenceKind;
  provenBy: RequirementEvidenceKind[];
  /** The fixed sentence of the verdict (`requirementProofWords`): plain words, no test, claim or file text in it except the reviewer's own one line, cut. */
  words: string;
  review?: TestReviewOutcome | undefined;
  /** The requirement is about a role or a permission, so a test proves it with the sign-in simulated in the test, not a real session. */
  simulatedSignIn: boolean;
  /** A scenario the plan names for this requirement (or one under it) runs signed in (it carries a session path): its browser proof is a signed-in one. */
  scenarioSignedIn?: boolean;
  /** The signed-in check that proves it signed in through a Rovara stand-in for a hosted service (the mark, as data): it is then proven by the weaker `browser-signed-in-standin`. */
  signIn?: SignInMark | undefined;
  /** A placement row (`change` kind): the paths its words name, as data for "Proven: the change adds <path>" on every surface (`ProofRequirement.placedPaths`). */
  paths?: string[] | undefined;
}

/**
 * What the rule for a test Rovara wrote in its own change reads besides the table's own inputs (Rung 1, `contracts/test-requirement-proof.ts`). Present: the rule is live, a requirement carried by Rovara's own tests is Proven only when the test
 * fails on the original code, passes now, and the independent review passed. Absent (a table built before the review could be asked, or by an install without it): the table is exactly what it was.
 */
export interface ProofTestRules {
  /** The independent review of the test per requirement id (`reviewRovaraTest`); a requirement with no entry has not been asked (it reads "nobody has reviewed Rovara's test yet", never proven). */
  reviews: Readonly<Record<string, KeptReviewOutcome | undefined>>;
  /** The text the change added to its test files, for the rules that read the test (naming, a refusal). Absent for a file: it is read as having no text. */
  testSources: readonly ChangedTestSource[];
  /** The non-test files the change touched: a test is about the change when it imports one of them. */
  changedSources: readonly string[];
  /** The browser or API scenarios of the plan and what the base and candidate rounds said (`scenarioProofOf`'s input), when the task had a round with a baseline. Absent: scenarios are not judged by the rule here. */
  scenarios?: ScenarioProofInput | undefined;
}

/** What was not tested, in fixed words: `reason` is one of a short list, never model text. */
export interface NotTestedItem {
  kind: "claim" | "scenario" | "check";
  id: string;
  /** The claim's text, the scenario's title or the check's label, inert and cut. */
  text: string;
  reason: string;
}

/** G1204-68: the plan's "Not changing" items and how many of them a passing check covers (a check that proves `nc<N>`); `failed` counts the items a failing check covers. */
export interface NotChangingCounts {
  total: number;
  checked: number;
  failed: number;
}

export interface ProofTable {
  rows: ProofRow[];
  notTested: NotTestedItem[];
  /** The checks with none of the change's test files to be reviewed on: the asker never asks a review of one (`owedTestChecks`), unless it has kept tests to show. Absent: none. */
  nothingToReview?: readonly string[];
}

export interface ProofTableInput {
  plan: PlanDocument;
  /** The browser run took no picture for this code (its pack says why). A requirement a person judges from pictures, or one only a page check can prove, then reads "couldn't check: no pictures", not a fault of the test. Absent: as before. */
  noPictures?: boolean | undefined;
  /**
   * The task's change has no runtime behaviour: it only changes documents (`isContentOnlyChange`). No claim is "static-only" then (the plan self-check's rule, asked the same way), and a requirement whose passing evidence is only checks
   * that read files is PROVEN (`basis: "file_content"`): for a change that can run nothing, reading the file is the proof. A requirement with a check that runs something keeps the strict rule (it is "passed" until a test that fails on the
   * original code shows it proven). Absent or false: the strict rule for every requirement.
   */
  docsOnly?: boolean | undefined;
  /**
   * With `docsOnly`: the documents the change changed (the host's complete list). A check proves a requirement about the change's text only if it reads one of them; a check that reads other files says nothing about the
   * change, and never makes a requirement "proven by reading the file". Absent (the change was judged by its tier alone, no list): no check proves by reading (the strict rule).
   */
  changedDocuments?: readonly string[] | undefined;
  /**
   * What the plan's dry run found for each proposed check on the UNCHANGED code (`planSelfCheck.tried`): `passed`, `failed`, or `broken` (it could not run). A check absent here was not tried. Reading a file proves a requirement only for a check the plan
   * said fails on the unchanged code (`expectOnBase: "fail"`) and that a recorded dry run shows failed there; a check with no recorded run, one that passed or could not run there, or that the plan said passes there, is not shown to fail without the change and proves nothing.
   */
  checkBaseRuns?: Readonly<Record<string, "passed" | "failed" | "broken">> | undefined;
  /** The plan's proposed checks the task's owner removed from the task (the checks it no longer runs): listed as removed, not as checks that could not run. */
  droppedCheckIds?: readonly string[] | undefined;
  /** Proposed checks the plan check doubted that no person trusted (D3): they ran, and a passing one is shown as "ran and passed; the plan check doubted this check", never as proof. */
  doubtedCheckIds?: readonly string[] | undefined;
  /**
   * P3 (owner D1): the untrusted doubts with their scope (`untrustedDoubtsOf`). A doubt that names claims (a typed `cannot_prove`) holds back that check's passes only for those claims (and the requirements above and below them), and is
   * answered for a claim when the independent reviewer, shown the doubt, passed the claim and answered the doubt (`verdict.doubt.pass`); any other doubt holds back every claim of the check until a person trusts it, as before.
   * A check in `doubtedCheckIds` and not here is a whole-check doubt.
   */
  doubts?: readonly UntrustedDoubt[] | undefined;
  checkResults: readonly ProofCheckResult[];
  /** Dependencies actually used by these recorded check results, keyed by check id (not readiness index). Absent: legacy behaviour exactly. Dependency ids are never displayed. */
  checkDependencies?: ReadonlyMap<string, readonly { dependencyId: string; trust: EvidenceTrustClass; replies?: ReplyProvenance; /** The service of an APPROVED fake drafted from its public API docs (owner decision 12-13): added evidence, not a lesser one. */ docsFake?: string }[]> | undefined;
  /** What each check carries that a person should know (a fake answered, a service could not start, the clean proof run was not used, a prompt check could not run), keyed by the plan's check id. A check that could not run, or a fake- or AI-answered check that failed, is set aside when other evidence proved the requirement; its note is shown either way. */
  checkCaveats?: ReadonlyMap<string, readonly CheckCaveat[]> | undefined;
  realModelRun?: RealModelCheck | undefined;
  scenarioRows: readonly ProofScenarioRow[];
  /**
   * Rung 2: the verdicts of the plan's signed-out page checks (`pageCheckInputOf`), one per requirement a check is linked to. Each is evidence of kind `page_check` for the requirement (and the ones above it), and meets the other evidence by
   * the table's own rule, weakest first: a failure fails the requirement, one that could not run leaves it partly tested, and only a verdict of `proven` proves it. Absent: no page check was planned.
   */
  pageChecks?: readonly PageCheckProofVerdict[] | undefined;
  /**
   * BV4: the verdicts of the plan's MEASURE checks (typed browser assertions, `pageMeasureInputOf`), one per requirement a measure check is linked to. They are signed-out browser checks: evidence of kind `page_check`, and verdicts of the
   * rule's `page` kind, ranked by the same weakest-wins rule. Only `proven` proves, and it needs the measured old-code failure, the new-code pass, the live canary and the independent review (`pageMeasureProofOf`). Absent: none planned.
   */
  pageMeasures?: readonly PageMeasureProofVerdict[] | undefined;
  /** AI behaviour checks (`promptCheckInputOf`): the verdicts of the plan's old-versus-new prompt cases, one per requirement a `proves` case is linked to; evidence of kind `prompt_check`, ranked by the same weakest-wins rule. Absent: none planned. */
  promptChecks?: readonly PromptCheckProofVerdict[] | undefined;
  /** Notes beside the verdicts the prompt checks carry (the judge shares the app's vendor family; the answers came from a real model). They never change a verdict. */
  promptNotes?: readonly string[] | undefined;
  /**
   * Rung 3: the verdicts of the plan's signed-in browser checks (`signedInInputOf`), one per requirement a signed-in check or a signed-in scenario is planned for. Each is evidence of kind `signed_in`, ranked by the same weakest-wins rule;
   * a signed-in check that did not run reads "Couldn't check: <reason>", never Proven and never missing. Absent: nothing signed-in was planned.
   */
  signedIn?: readonly SignedInRequirementVerdict[] | undefined;
  /**
   * BVW2: the verdicts of the plan's signed-in MEASURE checks (`signedInMeasureInputOf`), one per requirement one is linked to. Evidence of the `signed_in` kind too, ranked by the same weakest-wins rule; Proven only through
   * `signedInMeasureProofOf` (both sides measured, the role contrast on the same route after the same steps, the canary and the independent review). Absent: none planned.
   */
  signedInMeasures?: readonly SignedInMeasureRequirementVerdict[] | undefined;
  /** Used only when its `candidateDigest` equals `candidateDigest`; otherwise ignored, as if absent. */
  testProof: TestProof | undefined;
  candidateDigest: string | undefined;
  /**
   * The check ids recorded with the check results the test proof belongs to (`workflow.verification.results[i].checkId`, in selection order, for the current code): what the worker's `readiness:<index>` ids in the proof stand for.
   * Absent or empty, or a different number than the proof's checks: the proof marks nothing proven.
   */
  recordedCheckIds?: readonly string[] | undefined;
  /**
   * The test files the change added tests to or updated, in the package of the code it changed (`changedTestFilesOf`, from the host's changed-file list). A passing run of the project's test suite, in a folder that holds one of them, proves
   * the requirements it is planned for (`basis: "tests_ran"`) only when the test proof MEASURED that those tests did not pass on the original code (`suiteProvesClaim`). Absent or none: a suite run proves no requirement by itself (a requirement
   * that says the tests pass is the run record's, Fable 1213B P0-1).
   */
  changedTestFiles?: readonly ChangedTestFile[] | undefined;
  /** Design review (DR12): claim id to the existing `§3.N` subsections of the approved design that name it (`designLinksByClaim`). Absent: rows are exactly as before. */
  designLinks?: ReadonlyMap<string, readonly string[]> | undefined;
  /** Rung 1: the rules for a test Rovara wrote in its own change, and the review they rest on. Absent: the table is exactly as it was. */
  testRules?: ProofTestRules | undefined;
  /** The changed test files each check ran (`check-test-files.ts`), by check id; a check that is not known has none here. Set by `buildProofTable` from the whole plan, so a table built without some checks reads the others' files the same way. */
  checkTestFiles?: Readonly<Record<string, readonly string[]>> | undefined;
  /** The checks with no changed test file to be reviewed on (`TestRequirementInput.checksWithNoTests`). */
  checksWithNoTests?: readonly string[] | undefined;
  /** The checks the plan check doubted, for any requirement (`TestRequirementInput.doubtedChecks`). */
  doubtedChecks?: readonly string[] | undefined;
  /** The requirements the doubts of each are about, answered or not (`TestRequirementInput.doubtedFor`). */
  doubtedFor?: Readonly<Record<string, readonly string[]>> | undefined;
  /** The checks known to have run some of the change's own test files (`TestRequirementInput.checksWithOwnTests`). */
  checksWithOwnTests?: readonly string[] | undefined;
  /** Those of them known to have run a test of the change (`TestRequirementInput.checksWithNewTests`). */
  checksWithNewTests?: readonly string[] | undefined;
  /**
   * FALSE PROVEN 1213: the change's files, the host's COMPLETE list (repository and path). A process requirement is shown by the project's whole-suite run only when the change edits no file that sets up how that suite runs (`SUITE_SETUP_FILE`):
   * otherwise the run may be of the change's own script, not the project's suite. Absent (the list is not known or not complete): it is never shown by the run.
   */
  changeFileList?: readonly { repository: string; path: string }[] | undefined;
  /** FALSE PROVEN 1213: the tests each check's per-test report shows PASSED (the evidence pack for this very code), keyed by the plan's check id. A whole-suite run with none here is never "shown by the run" (a script that only exits 0). */
  suiteTestsPassed?: ReadonlyMap<string, number> | undefined;
  /**
   * Fable 1213B P1-1: the test files the change WEAKENS (repository and path, either name of a rename): it deletes one, moves one out of the test paths, or adds a line that skips, xfails or focuses (`.only`) a test
   * (`testsWeakenedOf`). A whole-suite run in a folder that holds one never shows the suite passing: "the change removed or skipped tests". Absent or empty: none known.
   */
  weakenedTestFiles?: readonly { repository: string; path: string }[] | undefined;
  /**
   * DEEP-CHECK-1220 Issue 2: the per-test report each check kept for this very code (test id `file::name` and its status, from the evidence pack), keyed by the plan's check id. Read only for a run-inclusion requirement
   * (`isRunInclusionRequirement`): which tests of the project's own run came from a test file the change added. Absent for a check: it kept no per-test report.
   */
  suiteTestNames?: ReadonlyMap<string, readonly { name: string; status: string }[]> | undefined;
  /**
   * DEEP-CHECK-1220 Issue 2: the change's files with how it touches each (added, edited, removed), from the host's COMPLETE list only (`fileAdded` on the diff's own "new file" line). Read for a run-inclusion requirement (a test file the
   * change ADDED could have no test in the run on the unchanged code) and a placement requirement (`placement-proof.ts`). Absent: not known, and neither is ever Proven.
   */
  changeFileStates?: readonly { repository: string; path: string; state: PlacementFileState }[] | undefined;
}

/** The label of a page check's evidence. A proven one says so in the one fixed phrase; any other says what it showed in a fixed short phrase (never a page's or a check's own words). */
export const PAGE_CHECK_PROVEN_LABEL = "Proven: browser check (signed out)";
const PAGE_CHECK_LABEL = "Browser check (signed out)";
const PAGE_CHECK_REASON_WORDS: Readonly<Record<PageCheckProofReason, string>> = {
  failed_before_passes_now: "failed before, passes now",
  candidate_failed: "fails on the change",
  candidate_not_run: "did not run on the change",
  passes_without_change: "passes without the change",
  negative_only: "only shows something is absent",
  does_not_name_requirement: "does not name the requirement",
  base_not_run: "did not run on the unchanged code",
  needs_sign_in: "the page needs sign-in",
  app_not_started: "Rovara could not start the app",
  no_page_to_open: "Rovara had no page to open for this check",
  // P1: a planned check no run took, with the ledger's reason.
  ...LEDGER_VERDICT_LABELS,
};
const PAGE_CHECK_STATE: Readonly<Record<PageCheckProofResult, ProofEvidenceState>> = { proven: "proven", checked_not_proven: "passed", failed: "failed", could_not_check: "not_checked" };

/** The page-check evidence of the requirements in `covered` (a requirement and the ones under it): one row per verdict, in the verdicts' order. */
function pageCheckEvidenceFor(verdicts: readonly PageCheckProofVerdict[] | undefined, covered: ReadonlySet<string>, setAside: (claimId: string, kind: "page") => boolean): ProofEvidence[] {
  // A check that could not run, beside other evidence that proved the requirement, is a note on the verdict, not evidence (the rule set it aside).
  return (verdicts ?? []).filter((verdict) => covered.has(verdict.claimId) && !(verdict.result === "could_not_check" && setAside(verdict.claimId, "page"))).map((verdict): ProofEvidence => ({
    kind: "page_check", label: verdict.result === "proven" ? PAGE_CHECK_PROVEN_LABEL : `${PAGE_CHECK_LABEL}: ${PAGE_CHECK_REASON_WORDS[verdict.reason]}`, state: PAGE_CHECK_STATE[verdict.result],
  }));
}

/**
 * Rung 2: the page-check part of `ProofTableInput` for a plan: its page checks judged by `pageCheckProofOf` over the verdicts the browser evidence run kept (`results`; undefined when it kept none, which reads "could not check"). Nothing for a plan
 * with no page check. A pure function.
 */
export function pageCheckInputOf(plan: Pick<PlanDocument, "claims" | "pageChecks">, results: readonly PageAssertionOutcome[] | undefined, browserNotRun?: BrowserEvidenceNotRunReason, ledger?: ReadonlyMap<string, CouldntRunReason>): { pageChecks?: readonly PageCheckProofVerdict[] } {
  const checks = plan.pageChecks ?? [];
  if (checks.length === 0) return {};
  const notRun = browserNotRun === "app_not_started" || browserNotRun === "no_page_to_open" ? browserNotRun : undefined;
  const judged = pageCheckProofOf({ checks, claims: flatClaims(plan.claims).map((claim) => ({ claimId: claim.id, text: claim.text })), results, notRun });
  // ONE-PROOF-PATH P1: a check no run took says why, from the ledger ("Couldn't check: the check was not run (<reason>)"); a verdict that has a real result keeps it, and this can only name a reason, never lift a verdict.
  const verdicts = results !== undefined ? judged : judged.map((verdict) => {
    const reason = verdict.reason === "candidate_not_run" ? ledgerVerdictReasonFor(ledger, verdict.checkIds) : undefined;
    return reason === undefined ? verdict : { ...verdict, reason };
  });
  return verdicts.length === 0 ? {} : { pageChecks: verdicts };
}

/** BV4: the label of a measure check's evidence. Proven says so in rung 2's one fixed phrase (it is a signed-out browser check); any other reading says what it showed in the measure rule's fixed words (never a page's or a check's own words). */
const PAGE_MEASURE_LABEL = "Browser check (measured)";
const pageMeasureLabelOf = (reason: PageMeasureProofReason): string => `${PAGE_MEASURE_LABEL}: ${PAGE_MEASURE_PROOF_WORDS[reason].replace(/^(?:Couldn't check|Not proven|Browser check): /u, "")}`;

/** The measure-check evidence of the requirements in `covered`: one row per verdict, in the verdicts' order. One that could not run beside other evidence that proved the requirement is set aside (a note), as a page check's is. */
function pageMeasureEvidenceFor(verdicts: readonly PageMeasureProofVerdict[] | undefined, covered: ReadonlySet<string>, setAside: (claimId: string, kind: "page") => boolean): ProofEvidence[] {
  return (verdicts ?? []).filter((verdict) => covered.has(verdict.claimId) && !(verdict.result === "could_not_check" && setAside(verdict.claimId, "page"))).map((verdict): ProofEvidence => ({
    kind: "page_check", label: verdict.result === "proven" ? PAGE_CHECK_PROVEN_LABEL : pageMeasureLabelOf(verdict.reason), state: PAGE_CHECK_STATE[verdict.result],
  }));
}

/** The plan's measure checks (`pageMeasures`), read through their schema: none when the plan has none, or a value that does not read (it then proves nothing; it can never be read as passing). */
export function planPageMeasuresOf(plan: object): PageMeasureCheck[] {
  const parsed = PageMeasureChecksSchema.safeParse((plan as { pageMeasures?: unknown }).pageMeasures);
  return parsed.success ? parsed.data : [];
}

export interface PageMeasureTableInput {
  /** The run's measured outcomes for this code, or undefined when no run took them (every linked requirement then reads "couldn't check"). */
  run: PageMeasureRun | undefined;
  /** The independent reviews (`reviewPageChecks`), or undefined when none were asked ("not reviewed": couldn't check). */
  reviews: readonly PageMeasureReviewVerdict[] | undefined;
  /** The builder's and the planner's model-call ids: their word never counts as a review. */
  notReviewers: readonly string[];
  policy: PageMeasurePolicy;
  browserNotRun?: BrowserEvidenceNotRunReason | undefined;
}

/**
 * BV4: the measure-check part of `ProofTableInput` for a plan: its measure checks judged by `pageMeasureProofOf` over the run's measured outcomes and the independent reviews. Nothing for a plan with no measure check. A pure function: a
 * missing run, a missing review or a run under other rules reads "couldn't check", never Proven.
 */
export function pageMeasureInputOf(plan: Pick<PlanDocument, "claims">, input: PageMeasureTableInput, ledger?: ReadonlyMap<string, CouldntRunReason>): { pageMeasures?: readonly PageMeasureProofVerdict[] } {
  const checks = planPageMeasuresOf(plan);
  if (checks.length === 0) return {};
  const notRun = input.browserNotRun === "app_not_started" || input.browserNotRun === "no_page_to_open" ? input.browserNotRun : undefined;
  const judged = pageMeasureProofOf({ checks, claims: flatClaims(plan.claims).map((claim) => ({ claimId: claim.id, text: claim.text })), run: input.run, notRun, reviews: input.reviews, notReviewers: input.notReviewers, policy: input.policy });
  // Deep check 12-20, issue 1b: a measure check no run took says why, from the ledger ("the check was not run (<reason>)": no recipe, the capture off), as a page check's does. "Did not run on the change" stays only for a check
  // that was sent and did not run. A verdict from a real run keeps its own reason: this can only name a reason, never lift a verdict.
  const verdicts = input.run !== undefined ? judged : judged.map((verdict) => {
    const reason = verdict.reason === "candidate_not_run" ? ledgerVerdictReasonFor(ledger, verdict.checkIds) : undefined;
    return reason === undefined ? verdict : { ...verdict, reason };
  });
  return verdicts.length === 0 ? {} : { pageMeasures: verdicts };
}

const PROMPT_CHECK_STATE: Readonly<Record<PromptProofResult, ProofEvidenceState>> = { proven: "proven", checked_not_proven: "passed", failed: "failed", could_not_check: "not_checked" };
const PROMPT_CHECK_LABEL = "Old vs new prompt";
const PROMPT_REASON_WORDS: Readonly<Partial<Record<PromptProofReason, string>>> = {
  changed_as_required: "old failed, new passed", candidate_failed: "fails on the change", already_true_before: "the old prompt already did this", unsteady_before: "the old prompt was unsteady", unsteady_after: "passed 2 of 3 runs on the change",
  changed_prompt_not_used: "the changed prompt was not used", guard_broke: "a behaviour that must not break did break", not_compared: "an input could not be compared", not_run: "did not run", not_the_approved_checks: "not for the approved checks",
};

/** The AI-behaviour evidence of the requirements in `covered`: one row per verdict. A run that could not happen, beside other evidence that settled the requirement, is a note on the verdict (the rule set it aside), not evidence that did not run. */
function promptCheckEvidenceFor(verdicts: readonly PromptCheckProofVerdict[] | undefined, covered: ReadonlySet<string>, setAside: (claimId: string, kind: "prompt") => boolean): ProofEvidence[] {
  return (verdicts ?? []).filter((verdict) => covered.has(verdict.claimId) && !(verdict.result === "could_not_check" && setAside(verdict.claimId, "prompt"))).map((verdict): ProofEvidence => ({
    kind: "prompt_check", label: verdict.result === "proven" ? PROMPT_PROVEN_LABEL : `${PROMPT_CHECK_LABEL}: ${PROMPT_REASON_WORDS[verdict.reason] ?? PROMPT_PROOF_WORDS[verdict.reason].replace(/^Couldn't check:\s*/u, "")}`, state: PROMPT_CHECK_STATE[verdict.result],
  }));
}

/**
 * AI behaviour checks: the prompt-check part of `ProofTableInput` for a plan: its `proves` cases judged by `promptCheckProofOf` over the artifact the CHECKS run saved (undefined when it saved none, which reads "could not check"; one that answers
 * other checks, by digest, reads "not for the approved checks"). Nothing for a plan with no prompt check. A pure function.
 */
export function promptCheckInputOf(plan: Pick<PlanDocument, "claims" | "promptChecks" | "promptRunner">, artifact: PromptChecksArtifact | undefined, ledger?: ReadonlyMap<string, CouldntRunReason>): { promptChecks?: readonly PromptCheckProofVerdict[]; promptNotes?: readonly string[] } {
  const checks = plan.promptChecks ?? [];
  if (checks.length === 0) return {};
  const judged = promptCheckProofOf({ checks, claims: flatClaims(plan.claims).map((claim) => ({ claimId: claim.id })), artifact, checksDigest: promptChecksDigestOf(checks, plan.promptRunner) });
  // ONE-PROOF-PATH P1: a check no run took says why (the ledger's reason); a verdict from a saved artifact keeps its own.
  const verdicts = artifact !== undefined ? judged : judged.map((verdict) => {
    const reason = verdict.reason === "not_run" ? ledgerVerdictReasonFor(ledger, verdict.caseIds) : undefined;
    return reason === undefined ? verdict : { ...verdict, reason };
  });
  // Notes (never a verdict): the judge of the same vendor family as the app is said so; the answers were a real model's.
  const notes = artifact?.outcome === "done" ? [...(artifact.judge?.sameFamily === true ? [`Judged by the same vendor family as your app's model`] : []), "This check ran against a real AI model"] : [];
  return verdicts.length === 0 ? {} : { promptChecks: verdicts, ...(notes.length === 0 ? {} : { promptNotes: notes }) };
}

/** The notes a prompt check that ran (not one that could not) adds beside the verdict of a requirement it covers (the requirement's `notes[]`, the one caveat model); a note never changes the verdict. */
function promptNotesOf(input: Pick<ProofTableInput, "promptChecks" | "promptNotes">, covered: ReadonlySet<string>): string[] {
  const ran = input.promptChecks?.some((entry) => covered.has(entry.claimId) && entry.result !== "could_not_check") === true;
  return ran ? [...(input.promptNotes ?? [])] : [];
}

/** The fixed phrase of a proven signed-in check: a stand-in sign-in says so, naming the service when the mark does. */
const signedInProvenLabel = (signIn: SignInMark | undefined): string => (signIn?.by === "standin" ? provenByWordFor("browser-signed-in-standin", [{ signIn }]) : PROVEN_BY_WORDS["browser-signed-in"]);
const SIGNED_IN_STATE: Readonly<Record<SignedInRequirementVerdict["result"], ProofEvidenceState>> = { proven: "proven", checked_not_proven: "passed", failed: "failed", could_not_check: "not_checked" };

const signedInEvidenceLabel = (verdict: SignedInRequirementVerdict): string => {
  const words = verdict.result === "proven" ? signedInProvenLabel(verdict.signIn) : signedInProofWords(verdict.reason);
  return verdict.result === "could_not_check" ? words : `${words}; ${SIGNED_IN_NETWORK_NOTE}`;
};

/** The signed-in evidence of the requirements in `covered`: one row per verdict. A proven one says so in the one fixed phrase; any other says what happened in the verdict's own fixed sentence ("Couldn't check: <reason>" when it did not run). A check that ran adds the network note: the app's outside traffic was limited by the gateway allow-list, not blocked (option A, owner 2026-12-12). */
function signedInEvidenceFor(verdicts: readonly SignedInRequirementVerdict[] | undefined, covered: ReadonlySet<string>, setAside: (claimId: string, kind: "signed_in") => boolean): ProofEvidence[] {
  return (verdicts ?? []).filter((verdict) => covered.has(verdict.claimId) && !(verdict.result === "could_not_check" && setAside(verdict.claimId, "signed_in"))).map((verdict): ProofEvidence => ({
    kind: "signed_in", label: signedInEvidenceLabel(verdict), state: SIGNED_IN_STATE[verdict.result],
  }));
}

/** The requirement ids the plan's signed-in scenarios prove: a scenario that names a session path is a signed-in one (the plan card's offer), whatever its proof says. A requirement is labelled by its OWN scenarios only, never by one that proves a requirement under it. */
function signedInScenarioClaimIds(plan: Pick<PlanDocument, "e2e" | "scenarioProves">): string[] {
  const signed = new Set((plan.e2e?.scenarios ?? []).filter((scenario) => scenario.sessionPath !== undefined).map((scenario) => scenario.scenarioId));
  return Object.entries(plan.scenarioProves ?? {}).filter(([scenarioId]) => signed.has(scenarioId)).flatMap(([, ids]) => [...ids]);
}

/**
 * Rung 3: the signed-in part of `ProofTableInput` for a plan: its signed-in checks judged by `signedInRequirementProofOf` over the rows the browser evidence run kept for exactly these checks (`rows`; undefined when it kept none, which reads "Could not
 * check"), plus a "Couldn't check" for each requirement a signed-in scenario was planned for and no signed-in check runs. Nothing for a plan with neither. A pure function.
 */
export function signedInInputOf(plan: Pick<PlanDocument, "claims" | "signedInChecks" | "e2e" | "scenarioProves">, rows: readonly SignedInUnitRow[] | undefined, ledger?: ReadonlyMap<string, CouldntRunReason>): { signedIn?: readonly SignedInRequirementVerdict[] } {
  const planned = signedInScenarioClaimIds(plan);
  if ((plan.signedInChecks ?? []).length === 0 && planned.length === 0) return {};
  const judged = signedInRequirementProofOf({ checks: plan.signedInChecks, claims: flatClaims(plan.claims).map((claim) => ({ claimId: claim.id, text: claim.text })), plannedClaimIds: planned, rows });
  // ONE-PROOF-PATH P1: a requirement whose signed-in check has no row at all says why no run took it (the ledger's reason); a verdict with a row keeps it.
  const verdicts = judged.map((verdict) => {
    if (verdict.reason !== "no_verdict" || rows?.some((row) => row.claimId === verdict.claimId) === true) return verdict;
    const reason = ledgerVerdictReasonFor(ledger, (plan.signedInChecks ?? []).filter((check) => check.proves.includes(verdict.claimId)).map((check) => check.id));
    return reason === undefined ? verdict : { ...verdict, reason };
  });
  return verdicts.length === 0 ? {} : { signedIn: verdicts };
}

/** BVW2: the plan's signed-in measure checks (`signedInMeasures`), read through their schema: none when the plan has none, or a value that does not read (it then proves nothing). */
export function planSignedInMeasuresOf(plan: object): SignedInMeasureCheck[] {
  const parsed = SignedInMeasureChecksSchema.safeParse((plan as { signedInMeasures?: unknown }).signedInMeasures);
  return parsed.success ? parsed.data : [];
}

export interface SignedInMeasureTableInput {
  /** The runner's rows for exactly this code and these checks, or undefined when none were kept (every linked requirement then reads "couldn't check"). */
  rows: readonly SignedInMeasureUnitRow[] | undefined;
  /** The independent `sm` reviews, or undefined when none were asked ("not reviewed": couldn't check). */
  reviews: readonly PageMeasureReviewVerdict[] | undefined;
  /** The builder's and the planner's model-call ids: their word never counts as a review. */
  notReviewers: readonly string[];
  policy: PageMeasurePolicy;
}

/**
 * BVW2: the signed-in measure part of `ProofTableInput` for a plan: its signed-in measure checks judged by `signedInMeasureRequirementProofOf` over the runner's rows and the independent reviews, units counted after the plan's
 * signed-in page units. Nothing for a plan with none. A pure function: no row, no review or a run under other rules reads "couldn't check", never Proven. A unit with no row says why no run took it (the ledger's reason).
 */
export function signedInMeasureInputOf(plan: Pick<PlanDocument, "claims" | "signedInChecks">, input: SignedInMeasureTableInput, ledger?: ReadonlyMap<string, CouldntRunReason>): { signedInMeasures?: readonly SignedInMeasureRequirementVerdict[] } {
  const checks = planSignedInMeasuresOf(plan);
  if (checks.length === 0) return {};
  const claims = flatClaims(plan.claims).map((claim) => ({ claimId: claim.id, text: claim.text }));
  const judged = signedInMeasureRequirementProofOf({ checks, claims, pageUnits: signedInUnitsOf(plan.signedInChecks, claims).length, rows: input.rows, reviews: input.reviews, notReviewers: input.notReviewers, policy: input.policy });
  const verdicts = judged.map((verdict): SignedInMeasureRequirementVerdict => {
    if (verdict.reason !== "measure_no_verdict") return verdict;
    const reason = ledgerVerdictReasonFor(ledger, checks.filter((check) => check.proves.includes(verdict.claimId)).map((check) => check.id));
    return reason === undefined ? verdict : { ...verdict, reason };
  });
  return verdicts.length === 0 ? {} : { signedInMeasures: verdicts };
}

/** BVW2: the label of a signed-in measure check's evidence: Proven in rung 3's one fixed phrase; anything else in the measure rule's fixed words. A check that ran adds the network note, as a signed-in check does. */
const SIGNED_IN_MEASURE_LABEL = "Browser check signed in (measured)";
const signedInMeasureEvidenceLabel = (verdict: SignedInMeasureRequirementVerdict): string => {
  const words = verdict.result === "proven" ? signedInProvenLabel(verdict.signIn) : `${SIGNED_IN_MEASURE_LABEL}: ${requirementProofWords({ kind: "signed_in", reason: verdict.reason, review: undefined }).replace(/^(?:Couldn't check|Not proven|Browser check|Proven)\s*[:·-]\s*/u, "")}`;
  return verdict.result === "could_not_check" ? words : `${words}; ${SIGNED_IN_NETWORK_NOTE}`;
};

/** BVW2: the signed-in measure evidence of the requirements in `covered`: one row per verdict. One that could not run beside other evidence that proved the requirement is set aside (a note), as a signed-in check's is. */
function signedInMeasureEvidenceFor(verdicts: readonly SignedInMeasureRequirementVerdict[] | undefined, covered: ReadonlySet<string>, setAside: (claimId: string, kind: "signed_in") => boolean): ProofEvidence[] {
  return (verdicts ?? []).filter((verdict) => covered.has(verdict.claimId) && !(verdict.result === "could_not_check" && setAside(verdict.claimId, "signed_in"))).map((verdict): ProofEvidence => ({
    kind: "signed_in", label: signedInMeasureEvidenceLabel(verdict), state: SIGNED_IN_STATE[verdict.result],
  }));
}

export { checkIdOfProofItem, readinessIdsMatch } from "./readiness-ids.js";

const proofMatchesRecorded = (proof: TestProof, recordedCheckIds: readonly string[] | undefined): boolean => readinessIdsMatch(proof.items.map((item) => item.checkId), recordedCheckIds);

export const NOT_TESTED_REASONS = {
  claimNothingLinked: "no check or scenario names it",
  claimNoProjectSuiteRun: "only the project's own run of its whole test suite can show it, and none is in the run record",
  claimPartLinkedDidNotRun: "a linked check or scenario did not run",
  claimStaticOnly: "its checks only read files; nothing ran the code",
  claimDidNotRun: "its checks or scenarios did not run",
  scenarioNotExercised: "it was not exercised",
  checkCouldNotRun: "it could not run",
  checkAlreadyFailing: "it was already failing before this change",
  claimAlreadyFailing: "its check was already failing before this change",
  checkDropped: "it was removed by the task owner",
} as const;

/** Why a plan check has no result: the owner removed it, it was already failing before the change, or it could not run. */
const notRunReason = (dropped: ReadonlySet<string>, checkId: string, alreadyFailing: boolean): string => (dropped.has(checkId) ? NOT_TESTED_REASONS.checkDropped : alreadyFailing ? NOT_TESTED_REASONS.checkAlreadyFailing : NOT_TESTED_REASONS.checkCouldNotRun);

/** Whether a recorded result is a failure that was there before the change (not a failure of the change): the check gives no verdict on it, whatever else it says. A command that could not run is `couldNotRun`, never this. */
export const failedBeforeTheChange = (result: Pick<ProofCheckResult, "status" | "couldNotRun" | "alreadyFailing"> | undefined): boolean => result !== undefined && result.status === "FAILED" && result.couldNotRun !== true && result.alreadyFailing === true;

/** The state a recorded check result gives: no result, a command that could not run and a failure that was already there before the change are "not checked" (no verdict on this change). */
function checkStateOfResult(result: ProofCheckResult | undefined): CheckState {
  if (result === undefined || result.couldNotRun === true || failedBeforeTheChange(result)) return "not_checked";
  return result.status === "PASS" ? "passed" : result.status === "FAILED" ? "failed" : "not_checked";
}

/** Why a requirement with no verdict was not tested, from what is linked to it. */
function claimNotTestedReason(evidence: readonly ProofEvidence[], staticOnly: boolean, wholeSuite = false): string {
  // Fable 1213B P0-1: "the tests pass" / "the suite is run" with no project run of the whole suite: the plan may have named a check of its own, which never shows it.
  if (evidence.length === 0) return wholeSuite ? NOT_TESTED_REASONS.claimNoProjectSuiteRun : NOT_TESTED_REASONS.claimNothingLinked;
  if (staticOnly) return NOT_TESTED_REASONS.claimStaticOnly;
  return allAlreadyFailing(evidence) ? NOT_TESTED_REASONS.claimAlreadyFailing : NOT_TESTED_REASONS.claimDidNotRun;
}

export function flatClaims(claims: readonly PlanClaim[]): PlanClaim[] {
  return claims.flatMap((claim) => [claim, ...flatClaims(claim.children ?? [])]);
}

export function leafIds(claim: PlanClaim): string[] {
  const children = claim.children ?? [];
  return children.length === 0 ? [claim.id] : children.flatMap(leafIds);
}

/** The claims the plan self-check says are proved only by checks that read files. A parent counts when all its leaves do. Anything the rules cannot read gives none. */
function staticOnlyClaimIds(plan: PlanDocument, docsOnly: boolean): Set<string> {
  let named: Set<string>;
  try {
    named = new Set(planQualityFindings(plan, { kind: "plan", needs: { docsOnly } }).filter((finding) => finding.code === "claim-static-only").flatMap((finding) => finding.claimIds ?? []));
  } catch {
    return new Set();
  }
  return new Set(flatClaims(plan.claims).filter((claim) => leafIds(claim).every((id) => named.has(id))).map((claim) => claim.id));
}

/** The test proof when it parses and is bound to the current candidate digest; otherwise nothing. */
function boundTestProof(testProof: unknown, candidateDigest: string | undefined): TestProof | undefined {
  if (candidateDigest === undefined || testProof === undefined) return undefined;
  const parsed = TestProofSchema.safeParse(testProof);
  return parsed.success && parsed.data.candidateDigest === candidateDigest ? parsed.data : undefined;
}

const oneLine = (text: string, max: number) => inertLine(text, max);

export const FILE_CONTENT_PROOF_EXPLANATION = "Requirements about the text of a file (a document, a comment, a docstring) are proven when a check that reads the file passes: text has no behaviour to run.";
export const TESTS_RAN_PROOF_EXPLANATION = "Requirements proven by the project's tests are proven because the tests this change added or updated pass now and could not load or run on the original code (something they use was missing there); none was shown failing there on an assertion.";
export const MOCK_PROOF_PREFIX = "with a Rovara-made mock; not Proven: ";
export const MOCK_PROOF_EXPLANATION = "Checks passing with a Rovara-made mock are not Proven.";
export const DOCS_FAKE_PROOF_PREFIX = "against a Rovara-made fake built from public API docs: ";
export const DOCS_FAKE_PROOF_EXPLANATION = "Checks run against a Rovara-made fake built from a service's public API docs are extra evidence: they count like any other test when they fail without the change and pass with it, and they are never a test against the real service.";
export const DOUBTED_PROOF_PREFIX = "ran and passed; the plan check doubted this check: ";
export const DOUBTED_PROOF_EXPLANATION = "Checks the plan check doubted ran and passed, but are not Proven unless a person trusted them when approving the plan.";
export const AGENT_REPLIES_UNCONFIRMED_EXPLANATION = "Checks passing on scripted replies written in this task are not Proven until the real model agrees: check them.";
export const AGENT_REPLIES_DISAGREED_EXPLANATION = "Checks passing on scripted replies written in this task are not Proven: the real model did not agree.";
const REPLY_WORDS = { confirmed: SCRIPTED_AI_PROOF_WORDS, unconfirmed: AGENT_REPLIES_UNCONFIRMED_WORDS, disagreed: AGENT_REPLIES_DISAGREED_WORDS } as const;
type ProofProvenance = Pick<ProofTableInput, "recordedCheckIds" | "checkDependencies" | "realModelRun">;

/** Keep each reason once, including when rows are folded. All words are fixed. */
export function proofReasonLines(table: ProofTable): string[] {
  const reasons = new Set(table.rows.flatMap((row) => row.evidence.flatMap((item) => item.notProvenReason ?? [])));
  return [
    ...(table.rows.some((row) => row.basis === "file_content") ? [FILE_CONTENT_PROOF_EXPLANATION] : []),
    ...(table.rows.some((row) => row.basis === "tests_ran") ? [TESTS_RAN_PROOF_EXPLANATION] : []),
    ...(reasons.has("made_by_rovara") ? [MOCK_PROOF_EXPLANATION] : []),
    ...(table.rows.some((row) => row.evidence.some((item) => item.docsFake !== undefined)) ? [DOCS_FAKE_PROOF_EXPLANATION] : []),
    ...(reasons.has("doubted_by_plan_check") ? [DOUBTED_PROOF_EXPLANATION] : []),
    ...(reasons.has("agent_replies_unconfirmed") ? [AGENT_REPLIES_UNCONFIRMED_EXPLANATION] : []),
    ...(reasons.has("agent_replies_disagreed") ? [AGENT_REPLIES_DISAGREED_EXPLANATION] : []),
  ];
}

function mappedReplyStatuses(proof: TestProof | undefined, provenance: ProofProvenance): ReadonlyMap<string, AgentRepliesStatus> {
  // Ambiguous or incomplete recorded identities cannot attest the named workflow check.
  if (proof === undefined || !proofMatchesRecorded(proof, provenance.recordedCheckIds)) return new Map();
  if (new Set(provenance.recordedCheckIds).size !== provenance.recordedCheckIds?.length) return new Map();
  const statuses = agentReplyStatuses(proof, provenance.realModelRun);
  const mapped = new Map<string, AgentRepliesStatus>();
  for (const [id, value] of statuses) {
    const checkId = checkIdOfProofItem(id, provenance.recordedCheckIds);
    if (checkId !== undefined) mapped.set(checkId, value);
  }
  return mapped;
}

/** CLEAN-PROOF-2: the check's proof note as an evidence member, made inert (a package name's `@scope` never pings anyone). */
const noteOfResult = (result: Pick<ProofCheckResult, "proofNote"> | undefined): { note?: string } => (result?.proofNote === undefined ? {} : { note: inertEvidenceText(result.proofNote, 160) });

/** A check's state as evidence of a row: `proven` for a pass that proves it. On a row the rule has proven, a pass whose own review failed is one that stands aside for the change's own tests (`reviewSetAside`): never the proof. */
function checkStateFields(state: ProofEvidenceState, proves: boolean, ruleProved: boolean, review: TestReviewOutcome | undefined): Pick<ProofEvidence, "state" | "reviewSetAside"> {
  if (state !== "passed") return { state };
  if (ruleProved && review?.ran === true && !testReviewPasses(review.verdict)) return { state, reviewSetAside: true };
  return { state: proves ? "proven" : state };
}

/** A passing check the plan check doubted, for this requirement, that no person trusted and the reviewer did not answer (D3; P3 typed doubts, `doubtHoldsFor`). */
const isDoubtedPass = (state: ProofEvidenceState, doubtHolds: (checkId: string) => boolean, checkId: string): boolean => state === "passed" && doubtHolds(checkId);

/**
 * The claims a scoped doubt reaches from one row: the row's own claim, the requirements above it and the ones under it. A doubt that check C cannot show claim 1.1 also holds back C's evidence on requirement 1 (which 1.1 is part of)
 * and on 1.1.1 (a part of it). Nothing wider: a sibling 1.2 keeps C's proof.
 */
export function doubtReaches(doubt: Pick<UntrustedDoubt, "claimIds">, row: { claimId: string; ancestors: readonly string[]; covered: ReadonlySet<string> }): boolean {
  if (doubt.claimIds === undefined) return true;
  return doubt.claimIds.some((id) => id === row.claimId || row.ancestors.includes(id) || row.covered.has(id));
}

/**
 * Whether the reviewer answered a scoped doubt for this requirement (P3, owner D1): the review of THIS check for THIS requirement ran, passed all three questions, and answered the doubt it was shown with a pass. A review kept
 * before the doubt was shown has no answer: the doubt holds. Only a doubt that names claims can be answered so (an untyped or broken doubt waits for a person's trust).
 */
export function doubtAnsweredBy(reviews: Readonly<Record<string, TestReviewOutcome | undefined>> | undefined, checkId: string, claimId: string): boolean {
  const outcome = reviews?.[testReviewKeyForRequirement(checkId, claimId)];
  return outcome?.ran === true && testReviewPasses(outcome.verdict) && outcome.verdict.doubt?.pass === true;
}

/** The doubts as the table reads them: the scoped list (each read against the plan, `doubtInPlan`), and a whole-check doubt for every doubted id that is not in it (an older caller). */
const doubtsOfInput = (input: Pick<ProofTableInput, "doubts" | "doubtedCheckIds" | "plan">): UntrustedDoubt[] => {
  const scoped = (input.doubts ?? []).map((doubt) => doubtInPlan(input.plan, doubt));
  const known = new Set(scoped.map((doubt) => doubt.checkId));
  return [...scoped, ...(input.doubtedCheckIds ?? []).filter((checkId) => !known.has(checkId)).map((checkId) => ({ checkId, text: "" }))];
};

type DoubtPlan = Pick<PlanDocument, "claims" | "checks"> & Partial<Pick<PlanDocument, "notChanging">>;

/**
 * A scoped doubt read against the plan (P3 review): only the claims it names that the check carries (`checks.proves`), or that are above or below one it carries, scope it. A doubt left naming none of them (a claim id the plan does not
 * have, or one the check does not carry: the plan check named the wrong claim) is a doubt of the WHOLE check, the safe default, never a doubt of nothing. One point of the plan check (`point`, owner 2026-12-30) is so as soon as ONE of the
 * requirements it names is not there. An item of "Not changing" (`nc1`) is one the check carries when its `proves` lists it: such a doubt holds that item only (`notChangingCounts`).
 */
export function doubtInPlan(plan: DoubtPlan, doubt: UntrustedDoubt): UntrustedDoubt {
  if (doubt.claimIds === undefined) return doubt;
  const carried = plan.checks?.proves?.[doubt.checkId] ?? [];
  const items = plan.notChanging?.length ?? 0;
  const related = (named: string, claimId: string): boolean => (claimPathOf(plan.claims, claimId) ?? []).some((entry) => entry.id === named) || (claimPathOf(plan.claims, named) ?? []).some((entry) => entry.id === claimId);
  const kept = doubt.claimIds.filter((named) => (isNotChangingReference(named, items) ? carried.includes(named) : carried.some((claimId) => related(named, claimId))));
  const { claimIds: _named, ...whole } = doubt;
  void _named;
  return kept.length === 0 || (doubt.point === true && kept.length < doubt.claimIds.length) ? whole : { ...doubt, claimIds: kept };
}

/** The requirements these doubts reach, whether a reviewer has answered them or not: the ones they name with those above and below them, or every one. */
function claimsDoubted(plan: DoubtPlan, doubts: readonly UntrustedDoubt[]): string[] {
  const inPlan = doubts.map((doubt) => doubtInPlan(plan, doubt));
  const reached = (claims: readonly PlanClaim[], ancestors: readonly string[]): string[] => claims.flatMap((claim) => {
    const parts = claim.children ?? [];
    const row = { claimId: claim.id, ancestors, covered: new Set(flatClaims(parts).map((part) => part.id)) };
    return [...(inPlan.some((doubt) => doubtReaches(doubt, row)) ? [claim.id] : []), ...reached(parts, [...ancestors, claim.id])];
  });
  return reached(plan.claims, []);
}

/**
 * The plan-check doubts the reviewer of `checkId` for `claimId` is shown (P3, owner D1; every one of them, owner 2026-12-30): the text of each scoped (`cannot_prove`) doubt of that check that reaches the claim, the same ones the table holds
 * the row for. None when none does, or the only doubt is a whole-check one (the reviewer cannot answer those; a person's trust does).
 */
export function doubtTextsFor(plan: DoubtPlan, doubts: readonly UntrustedDoubt[], checkId: string, claimId: string): string[] {
  const path = claimPathOf(plan.claims, claimId);
  if (path === undefined) return [];
  const claim = path[path.length - 1]!;
  const row = { claimId, ancestors: path.slice(0, -1).map((entry) => entry.id), covered: new Set(flatClaims(claim.children ?? []).map((child) => child.id)) };
  return doubts.map((doubt) => doubtInPlan(plan, doubt)).filter((doubt) => doubt.checkId === checkId && doubt.claimIds !== undefined && doubtReaches(doubt, row)).map((doubt) => doubt.text);
}

/** The claims from the top of the plan down to `claimId` (the claim last); undefined when the plan has no such claim. */
function claimPathOf(claims: readonly PlanClaim[], claimId: string): PlanClaim[] | undefined {
  for (const claim of claims) {
    if (claim.id === claimId) return [claim];
    const inner = claimPathOf(claim.children ?? [], claimId);
    if (inner !== undefined) return [claim, ...inner];
  }
  return undefined;
}

/** Why a passing check is not Proven: a Rovara-made mock first, then the plan check's doubt, then the scripted replies. */
function notProvenReasonOf(madeByRovara: boolean, doubtedPass: boolean, replyReason: ProofEvidence["notProvenReason"]): ProofEvidence["notProvenReason"] {
  if (madeByRovara) return "made_by_rovara";
  return doubtedPass ? "doubted_by_plan_check" : replyReason;
}

/** Why a check's scripted replies keep it from Proven: none when it has none, or they count. */
const replyReasonOf = (replies: AgentRepliesStatus | undefined): ProofEvidence["notProvenReason"] => (replies === "unconfirmed" ? "agent_replies_unconfirmed" : replies === "disagreed" ? "agent_replies_disagreed" : undefined);

/** Owner decision 12-13: how a passing check's Rovara-made fakes read. `docsFake` (the service) only when EVERY fake that answered it is an approved one drafted from public API docs; `madeByRovara` for any other. */
function fakeReadingOf(dependencies: ProofTableInput["checkDependencies"] extends ReadonlyMap<string, infer Value> | undefined ? Value | undefined : never, passed: boolean): { madeByRovara: boolean; docsFake: string | undefined; field: { docsFake?: string } } {
  const made = (dependencies ?? []).filter((dependency) => dependency.trust === "made_by_rovara");
  const docsFake = passed && made.length > 0 && made.every((dependency) => dependency.docsFake !== undefined) ? made[0]!.docsFake : undefined;
  return { madeByRovara: passed && made.length > 0 && docsFake === undefined, docsFake, field: docsFake === undefined ? {} : { docsFake } };
}

/** The words a check's evidence row carries: its label, with the reason it is not Proven in front when it is not. */
function evidenceLabelOf(input: { madeByRovara: boolean; docsFake?: string | undefined; doubtedPass: boolean; replies: AgentRepliesStatus | undefined; label: string }): string {
  if (input.docsFake !== undefined && !input.doubtedPass && input.replies === undefined) return inertEvidenceText(`${docsFakeLabel(input.docsFake)}: ${input.label}`, LABEL_MAX);
  if (input.madeByRovara) return inertEvidenceText(`${MOCK_PROOF_PREFIX}${input.label}`, LABEL_MAX);
  if (input.doubtedPass) return inertEvidenceText(`${DOUBTED_PROOF_PREFIX}${input.label}`, LABEL_MAX);
  return input.replies === undefined ? oneLine(input.label, LABEL_MAX) : inertEvidenceText(`${REPLY_WORDS[input.replies]}: ${input.label}`, LABEL_MAX);
}

/** A row whose every check only reads files: nothing was run for it (the headline then says the checks read files, 2.9). */
function readOnlyField(evidence: readonly unknown[], checksUsed: readonly string[], staticChecks: ReadonlySet<string>): { readOnly?: true } {
  return evidence.length > 0 && evidence.length === checksUsed.length && checksUsed.every((checkId) => staticChecks.has(checkId)) ? { readOnly: true } : {};
}

function replyStatus(checkId: string, provenance: ProofProvenance, statuses: ReadonlyMap<string, AgentRepliesStatus>): AgentRepliesStatus | undefined {
  const dependencies = provenance.checkDependencies?.get(checkId);
  const replies = (dependencies ?? []).flatMap((dependency) => (dependency.replies === undefined ? [] : [dependency.replies as unknown]));
  if (replies.length === 0) return undefined;
  // The one reply-set rule (contracts, model-reply-provenance.ts): before_task counts by itself, task_made once the real model confirmed it, and independent (parked by DEC 192a) or any value this build does not know never does. Runtime callers
  // do not get to treat an unknown provenance as an ordinary pre-task reply, and one reply that cannot count keeps the whole check from being Proven.
  if (replies.some((value) => value !== "before_task" && value !== "task_made")) return "unconfirmed";
  if (!replies.includes("task_made")) return undefined;
  return statuses.get(checkId) ?? "unconfirmed";
}

/** Qualify aggregate old-code claims when any proving item maps to an explicitly Rovara-made dependency. No provenance leaves legacy words unchanged. */
export function testProofQualifier(testProof: unknown, candidateDigest: string | undefined, provenance: ProofProvenance = {}): string {
  const proof = boundTestProof(testProof, candidateDigest);
  const usesMock = proof?.items.some((item) => {
    const checkId = checkIdOfProofItem(item.checkId, provenance.recordedCheckIds);
    return item.verdict === "proves_change" && checkId !== undefined && provenance.checkDependencies?.get(checkId)?.some((dependency) => dependency.trust === "made_by_rovara" && dependency.docsFake === undefined) === true;
  });
  if (usesMock === true) return MOCK_PROOF_PREFIX;
  const usesDocsFake = proof?.items.some((item) => {
    const checkId = checkIdOfProofItem(item.checkId, provenance.recordedCheckIds);
    return item.verdict === "proves_change" && checkId !== undefined && provenance.checkDependencies?.get(checkId)?.some((dependency) => dependency.trust === "made_by_rovara" && dependency.docsFake !== undefined) === true;
  });
  if (usesDocsFake === true) return DOCS_FAKE_PROOF_PREFIX;
  const statuses = mappedReplyStatuses(proof, provenance);
  const replies = new Set((proof?.items ?? []).filter((item) => item.verdict === "proves_change").flatMap((item) => {
    const checkId = checkIdOfProofItem(item.checkId, provenance.recordedCheckIds);
    const status = checkId === undefined ? undefined : replyStatus(checkId, provenance, statuses);
    return status === undefined ? [] : [status];
  }));
  const status = replies.has("disagreed") ? "disagreed" : replies.has("unconfirmed") ? "unconfirmed" : replies.has("confirmed") ? "confirmed" : undefined;
  return status === undefined ? "" : `${REPLY_WORDS[status]}: `;
}

/**
 * The test-proof lines (#412's, from `testProofPullRequestLines`) for a proof bound to `candidateDigest`, made inert; none for any other proof. The pull request's Tests section lists them (once) and so does the task page's
 * proof block; the Proof table does not repeat them.
 */
export function testProofLinesOf(testProof: unknown, candidateDigest: string | undefined, provenance: ProofProvenance = {}): string[] {
  const proof = boundTestProof(testProof, candidateDigest);
  const qualifier = testProofQualifier(proof, candidateDigest, provenance);
  return proof === undefined ? [] : testProofPullRequestLines(proof, candidateDigest, (line) => inertLine(line, TEST_PROOF_LINE_MAX)).map((line) => `${qualifier}${line}`);
}

const PARTLY_IDS_MAX = 30;
/** Which part of a partly tested claim is missing, in fixed words and the plan's claim IDs (inert), within the contract's 100 characters. */
function partlyReason(childIds: readonly string[], linkedDidNotRun: boolean): string {
  const parts: string[] = [];
  if (childIds.length > 0) {
    let named = "";
    let count = 0;
    for (const id of childIds) {
      const next = `${named}${count === 0 ? "" : ", "}${oneLine(id, 20)}`;
      if (next.length > PARTLY_IDS_MAX) break;
      named = next;
      count += 1;
    }
    parts.push(count === 0 ? "part of it is not tested" : `part not tested: ${named}${count < childIds.length ? ` and ${childIds.length - count} more` : ""}`);
  }
  if (linkedDidNotRun) parts.push(NOT_TESTED_REASONS.claimPartLinkedDidNotRun);
  return parts.join("; ");
}

type CheckState = "passed" | "failed" | "not_checked";

/**
 * G1204-100/109: in a change with no runtime behaviour, a requirement all of whose evidence is passing file-reading checks (no scenario, no check that runs something, no mock or scripted reply behind one) is proven by them when one of
 * them is a reader (`readers`: it reads a changed document and is recorded failing on the unchanged code); a parent whose children are all proven is proven too. Anything failing or not run is never proven by reading.
 * Beta 1208g: for a requirement with no parts, the other checks only read files too (`staticChecks`) but need no base run of their own: a second reader with no record (`git grep ... HEAD`, which the dry run never tries) adds nothing and takes nothing away.
 */
function evidenceProves(contentOnly: boolean, evidence: readonly ProofEvidence[], checksUsed: readonly string[], checks: { readers: ReadonlySet<string>; staticChecks: ReadonlySet<string> }, childResults: ReadonlyArray<{ result: ProofResult }>): boolean {
  // A check that fails on the original code (a test proof) proves the requirement, whatever else stands beside it.
  if (evidence.some((item) => item.state === "proven")) return true;
  if (!contentOnly || evidence.some((item) => item.state === "failed" || item.state === "not_checked" || item.notProvenReason !== undefined)) return false;
  // A requirement with parts (children) keeps every check a reader: its children's checks are its evidence too, and one child not proven by reading must not be covered by another child's proof.
  const alsoReads = (checkId: string): boolean => childResults.length === 0 && checks.staticChecks.has(checkId);
  const readsOnly = evidence.length > 0 && evidence.length === checksUsed.length && checksUsed.some((checkId) => checks.readers.has(checkId))
    && checksUsed.every((checkId) => checks.readers.has(checkId) || alsoReads(checkId));
  return readsOnly || (childResults.length > 0 && childResults.every((entry) => entry.result === "proven"));
}

/** The files a text-only requirement names, by its WORDS alone (the reading of an untagged row): a leaf says comment, docstring or documentation line and names a file; a parent counts when every leaf under it does. Undefined for a requirement about behaviour. */
function wordTextFilesOf(claim: PlanClaim): string[] | undefined {
  const children = claim.children ?? [];
  const own = children.length === 0 ? textRequirementFiles(claim.text) : children.flatMap((child) => wordTextFilesOf(child) ?? []);
  return own.length > 0 && children.every((child) => wordTextFilesOf(child) !== undefined) ? [...new Set(own)] : undefined;
}

/**
 * The files a text-only requirement names, as its RULE reads it (Batch B2, P3 `row-kind.ts`): a row the reviewer CONFIRMED as file-text is one whatever its words (the files its words name, if any, are extra readers); an unconfirmed row
 * only when its tag says file-text (or it has none) AND its words name the file (`wordTextFilesOf`); a row a reviewer read as another kind never. A parent also needs every part under it to read so. A row tagged behaviour, keep or
 * detail is never proven by reading, whatever its words.
 */
function textFilesOf(claim: PlanClaim, reviewed: ReadonlyMap<string, ReviewedKind>): string[] | undefined {
  const words = wordTextFilesOf(claim);
  if (!looserRuleWithReview(claim, "file-text", words !== undefined, reviewed)) return undefined;
  return (claim.children ?? []).every((child) => textFilesOf(child, reviewed) !== undefined) ? words ?? [] : undefined;
}

/**
 * D4 (owner 2026-12-16, P3): a row the planner tagged file-text is proven by reading only after an independent read of the text the change added said it holds what the requirement asks (the kind review, `kind-review.ts`, kept
 * under `kindReviewKeyFor`): its review ran, read the row as file-text, and passed. A heading grep alone never proves "three question-and-answer bullets" any more. This is ON TOP of the reading rule (a reader that failed on the
 * unchanged code and passes now), never instead of it. An untagged row (an older plan) keeps the reading rule alone.
 */
export function textReviewPassed(claim: Pick<PlanClaim, "id" | "kind">, reviews: Readonly<Record<string, TestReviewOutcome | undefined>> | undefined, reviewed: ReadonlyMap<string, ReviewedKind>): boolean {
  const outcome = reviews?.[kindReviewKeyFor(claim.id)];
  return confirmedKindOf(claim, reviewed) === "file-text" && outcome?.ran === true && outcome.verdict.kind === "file-text" && outcome.verdict.checks.pass;
}

/**
 * A run of the test suite never reaches a requirement about a file's text, by its WORDS alone (as before the tag). Review 1216: the tag does not move a suite run in or out of a row's evidence, either way: a file-text tag taking the run
 * out would drop a FAILED run (or a non-reading check that kept a docs-only row from "proven by reading") from a row whose words keep it, and a behaviour tag bringing it in could add a pass. The evidence is the words'; the tag only
 * tightens the rules that read it.
 */
const suiteSkips = (claim: PlanClaim): boolean => wordTextFilesOf(claim) !== undefined;

/**
 * An implementation-detail requirement (owner 2026-12-14): a leaf that says how the code is written, not what it does, by the SAME classifier as the plan check's `implementation-claim-test-linked` (`namesCodeStructure`). Never one
 * about the text of a file (a comment, a docstring, a documentation line: reading the file is its proof), one that asks for a process, or any in a change with no runtime behaviour (there every requirement names a file).
 */
/**
 * The guards no detail reading may pass, whoever reads the row as a detail (the words, or a planner's `detail` tag the reviewer confirmed, P3): a requirement about access or safety (`ACCESS_OR_SAFETY`), permissions, or a refusal is
 * behaviour and always decides its parent. Combine review (controller decision): a confirmed tag can never take such a row out of its parent's decision; this only ever tightens.
 */
export const detailSafetyFloor = (claim: PlanClaim): boolean => !ACCESS_OR_SAFETY.test(claim.text) && !isPermissionWords(claim) && !isServerRefusalClaim(claim) && !isRefusalRequirement(claim.text);

export function isImplementationDetail(claim: PlanClaim, contentOnly: boolean): boolean {
  return !contentOnly && (claim.children ?? []).length === 0 && wordTextFilesOf(claim) === undefined && !isRunRecordRequirement(claim.text)
    && (namesCodeStructure(claim.text) || describesPlacementOrStyle(claim.text)) && !OBSERVABLE_BEHAVIOUR.test(claim.text)
    && detailSafetyFloor(claim) && !statesValue(claim.text)
    // Integration review 1214c: a requirement to KEEP behaviour ("src/app.js behaves as before", "The parseDuration function in src/duration.ts keeps working as before") is behaviour, whatever file or code name it carries. With
    // N4 its test failing on the unchanged code reads "not shown unchanged" (the behaviour changed): never left out of its parent's decision.
    && !isKeepBehaviourRequirement(claim.text);
}

/**
 * Q2 review 1214: a leaf that states a value or a quantity ("The constant is set to 30 in the same style as TIMEOUT", "MAX_RETRIES is 5", "the TIMEOUT constant defaults to 30 s", "waits 2 seconds", "at most three retries") says
 * what the code does, even when `namesCodeStructure` takes it for structure: never a detail. A sentence about a test is left out ("Tests use seeded orders 1001 (2999 cents, two items)": the test's own data), as its other guards hold.
 */
function statesValue(text: string): boolean {
  return !hasTestSubject(text.trim()) && STATES_VALUE.test(text);
}
/** A value or quantity: "set to", "value of", "defaults to", "equals", any number (30, 2.5, 60 s, 5%), a number word or "once"/"twice", and bounds ("at most", "up to", "maximum", "minimum"). */
const STATES_VALUE = /\b(?:set\s+to|value\s+of|defaults?\s+to|equals?|equal\s+to|at\s+(?:most|least)|up\s+to|no\s+more\s+than|maximum|minimum|max|min|once|twice|thrice|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen|hundred|thousand|million|one\s+(?:second|minute|hour|day|week|item|row|entry|record|attempt|retry|request|time|file|email))\b|(?<![\w.])\d+(?:[.,]\d+)?/iu;

/**
 * Placement, style and test-tidiness wordings (complete retest 1214, N1b) that `namesCodeStructure` misses because they name no file and no code word: "The method is added to the Strings class after reverse", "Tests are added
 * to the existing test class", "A new EchoControllerTest uses MockMvc in the same style as GreetingControllerTest", "The test clears the module cache and re-requires the module". Each needs a CODE thing as the sentence's subject
 * (a method, class, test, module ... or a CamelCase name), and none counts when the sentence names something a person sees (a page, a list, a field, a colour ...): "the list is shown in date order", "errors appear after the
 * field" and "the export page uses the same style as the import page" stay behaviour. `isImplementationDetail` still applies every behaviour guard on top (`OBSERVABLE_BEHAVIOUR`, `ACCESS_OR_SAFETY`, the permission and refusal readers), so this can only add details, never take a guarded row.
 */
export function describesPlacementOrStyle(text: string): boolean {
  const plain = text.trim();
  if (VISIBLE_THING.test(plain) || !hasCodeSubject(plain)) return false;
  // A sentence about a test describes the test, not the product: the wider wordings hold, unless it also says what the test checks or what follows from it.
  // A style wording counts only for what the test uses ("uses MockMvc in the same style as ..."), never for what it does ("writes the file in the same style as ...").
  if (hasTestSubject(plain)) {
    return !TEST_SAYS_BEHAVIOUR.test(plain) && ([PLACED_IN_CODE, PLACED_NEXT_TO_NAME, TEST_TIDINESS, NAMED_TESTS_ADDED].some((pattern) => pattern.test(plain))
      || (TEST_USES.test(plain) && [SAME_STYLE_AS, LIKE_CODE_NAME].some((pattern) => pattern.test(plain))));
  }
  // Q2 review 1214: about product code ("The function writes the file in the same way as exportCsv", "The CacheModule expires entries after 60 seconds like RedisCache", "The method is added to the Strings class and handles null")
  // the WHOLE sentence must be the placement or the style, nothing beside it, and never an order that changes what runs (a handler, a middleware, a migration ... placed after another).
  return !ORDER_SENSITIVE.test(plain) && [CODE_PLACED_IN, CODE_PLACED_NEXT_TO, CODE_WRITTEN_LIKE].some((pattern) => pattern.test(plain));
}
const CODE_NOUN = /^(?:methods?|functions?|class(?:es)?|tests?|modules?|helpers?|handlers?|controllers?|constants?|imports?)$/iu;
/** A name in code in CamelCase (`EchoControllerTest`, GreetingController): case-sensitive on purpose, so a plain capitalised word ("Users") is not one. */
const CAMEL_NAME = /^`?[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+`?$/u;
const DETERMINER = /^(?:a|an|the|new|each|every|all|its|existing|extra|added)$/iu;
/** The subject is code: after determiners ("a", "the", "new" ...), the first or second word is a code noun or a CamelCase name ("The method", "The `isPalindrome` method", "A new EchoControllerTest", "Tests"). "Users are added to the class" has none. */
function hasCodeSubject(text: string): boolean {
  const words = text.split(/\s+/u).map((word) => word.replace(/[.,;:]+$/u, ""));
  const head = words.slice(words.findIndex((word) => !DETERMINER.test(word))).slice(0, 2);
  return head.some((word) => CODE_NOUN.test(word) || CAMEL_NAME.test(word));
}
/** Words of something a person sees or uses on a screen or in output: any of them keeps the sentence behaviour. Matched inside words too ("SettingsPage", "preview"), which errs toward behaviour. */
const VISIBLE_THING = /page|screen|button|view|menu|layout|\blooks?\b|colou?r|font|theme|\bcss\b|appearance|design|\blists?\b|\btables?\b|\bforms?\b|\bfields?\b|\blinks?\b|\bsections?\b|header|banner|\bcards?\b|dialog|message|\btabs?\b|\bicons?\b|\btext\b|\bdates?\b/iu;
const PLACED = String.raw`(?:is|are)\s+(?:added|placed|put|defined|declared|inserted|kept|moved|written)`;
/** "is added to the Strings class", "are added to the existing test class", "is defined in the same module". */
const PLACED_IN_CODE = new RegExp(String.raw`\b${PLACED}\s+(?:to|in|into|inside|within)\s+(?:the\s+)?(?:existing\s+|same\s+|new\s+)?(?:\S+\s+)?(?:class(?:es)?|files?|modules?|packages?|suites?)\b`, "iu");
/** "is added to the Strings class after reverse", "sits next to greet": placed beside ONE bare name that ends the sentence or clause. */
const PLACED_NEXT_TO_NAME = new RegExp(String.raw`(?:\b${PLACED}\b[^.;]*?\s|\bsits?\s+)(?:after|before|next\s+to|beside|below|above)\s+\x60?[A-Za-z_]\w*(?:\(\))?\x60?\s*(?:[.,;]|$)`, "iu");
/** "in the same style as GreetingControllerTest", "written like the existing greeting controller", "in the existing request style". */
const SAME_STYLE_AS = /\b(?:(?:in|with|following|matching)\s+the\s+same\s+(?:style|pattern|structure|way)\s+as|same\s+style\s+as|written\s+like|like\s+the\s+existing|in\s+the\s+existing\s+\S+\s+style|follows?\s+the\s+(?:existing\s+)?(?:style|pattern|conventions?)\s+of|mirrors?\s+the\s+existing)\b/iu;
/** "uses standalone MockMvc like GreetingControllerTest": like a CamelCase name in code (case-sensitive). */
const LIKE_CODE_NAME = /\b(?:like|mirrors?|Like|Mirrors?)\s+\x60?[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b/u;
/** "The test clears the module cache and re-requires the module", "the tests reset the mocks": test housekeeping, never behaviour. */
const TEST_TIDINESS = /^(?:(?:a|an|the|new|each|every|all|its)\s+)*tests?\s+(?:\S+\s+)?(?:clears?|resets?|re-?requires?|re-?imports?|re-?loads?|restores?|cleans?\s+up|tears?\s+down)\s+(?:the\s+)?(?:\S+\s+)?(?:module|cache|mocks?|stubs?|spies|state|env|environment|globals?|fixtures?|registry)\b/iu;
/** "Test methods testHoursOnly and testMinutesOnly are added": the names of new tests, not what they check. */
const NAMED_TESTS_ADDED = /^(?:(?:a|an|the|new)\s+)*test\s+(?:methods?|cases?)\s+\S.*\b(?:are|is)\s+added\s*(?:[.;]|$)/iu;
/** The subject is a test: "The test", "Tests", "Test methods", "A new EchoControllerTest". */
function hasTestSubject(text: string): boolean {
  const words = text.split(/\s+/u).map((word) => word.replace(/[.,;:]+$/u, ""));
  const head = words.slice(words.findIndex((word) => !DETERMINER.test(word))).slice(0, 2);
  return head.some((word) => /^tests?$/iu.test(word) || (CAMEL_NAME.test(word) && /Tests?\x60?$/u.test(word)));
}
/** A test sentence that says what is checked ("checks the counter is 0"), what follows from it ("so PORT defaults to 3000"), or that it passes, or adds another clause ("and the cache expires entries after 60 s"): behaviour. "so ... in other tests" (test isolation) is not. */
const TEST_SAYS_BEHAVIOUR = /\b(?:that|checks?|verif\w*|asserts?|expects?|covers?|confirms?|ensures?|proves?|defaults?|which|until|unless|when|if)\b|\band\s+(?:then\s+)?(?:pass(?:es)?|fails?)\b|\b(?:and|then|while)\s+(?:the|a|an|it|its|each|every|all|no)\b|\bwhile\b|\bso\s+(?![^.;]*\b(?:in|between|across)\s+(?:the\s+)?other\s+tests\b)/iu;
/** "Tests use ...", "A new EchoControllerTest uses ...": the verb right after the subject is use. */
const TEST_USES = /^(?:(?:a|an|the|new|each|every|all|its|existing|extra|added)\s+)*(?:\S+\s+)?uses?\b/iu;
/** An order that changes what runs: one of these placed after or before another is behaviour, not layout. */
const ORDER_SENSITIVE = /\b(?:handlers?|middlewares?|routers?|routes?|hooks?|interceptors?|filters?|plugins?|listeners?|migrations?|steps?|jobs?|tasks?|pipelines?|chains?|queues?|calls?|called|runs?|ran|executes?|executed|invoked?|triggered|fired)\b/iu;
/** The subject: up to five words, no conjunction ("The method", "The `isPalindrome` method", "A new StringUtils helper"). */
const SUBJECT = String.raw`^(?:(?!(?:and|or|so|then)\b)\S+\s+){1,5}?`;
const CODE_NAME = String.raw`\x60?[A-Za-z_]\w*(?:\(\))?\x60?`;
const NEXT_TO = String.raw`(?:after|before|next\s+to|beside|below|above)\s+${CODE_NAME}`;
const END = String.raw`\s*\.?$`;
/** The whole sentence: "The method is added to the Strings class", "... to the Strings class after reverse", "The constant is defined in the same module". */
const CODE_PLACED_IN = new RegExp(String.raw`${SUBJECT}${PLACED}\s+(?:to|in|into|inside|within)\s+(?:the\s+)?(?:existing\s+|same\s+|new\s+)?(?:\S+\s+)?(?:class(?:es)?|files?|modules?|packages?)(?:\s+${NEXT_TO})?${END}`, "iu");
/** The whole sentence: "The method is placed after reverse", "The isPalindrome method sits after reverse". */
const CODE_PLACED_NEXT_TO = new RegExp(String.raw`${SUBJECT}(?:${PLACED}|sits?)\s+${NEXT_TO}${END}`, "iu");
/** The whole sentence: "The function is written like the existing parseDate", "The class follows the pattern of Repository", "The helper mirrors the existing slugify helper". */
const CODE_WRITTEN_LIKE = new RegExp(String.raw`${SUBJECT}(?:(?:is|are)\s+(?:written|structured|organi[sz]ed|laid\s+out|formatted|implemented)\s+(?:like\s+(?:the\s+)?(?:existing\s+)?|(?:in|with|following|matching)\s+the\s+same\s+(?:style|pattern|structure|way)\s+as\s+(?:the\s+)?(?:existing\s+)?)|follows?\s+the\s+(?:existing\s+)?(?:style|pattern|conventions?)\s+of\s+(?:the\s+)?(?:existing\s+)?|mirrors?\s+the\s+existing\s+)${CODE_NAME}(?:\s+(?:class|method|function|helper|module|one))?${END}`, "iu");
/**
 * Words of something a person or caller sees (a return value, output, a response, a status code, a route, a mapping of inputs to outputs). `namesCodeStructure` matches any file path or "uses"/"maps" beside a code name, so
 * "src/app.js serves GET /health" or "the charmap maps `u` to `ue`" would read as details: a leaf with these words always decides its parent (it errs toward the old roll-up, never toward Proven).
 */
const OBSERVABLE_BEHAVIOUR = /\b(?:return(?:s|ed|ing)?|print(?:s|ed|ing)?|output(?:s|ted|ting)?|respond(?:s|ed|ing)?|serv(?:e|es|ed|ing)|show(?:s|n|ed|ing)?|display(?:s|ed|ing)?|render(?:s|ed|ing)?|reject(?:s|ed|ing)?|refus(?:e|es|ed|ing)|exit(?:s|ed|ing)?|throw(?:s|n|ing)?|threw|rais(?:e|es|ed|ing)|redirect(?:s|ed|ing)?|send(?:s|ing)?|sent|emit(?:s|ted|ting)?|get(?:s|ting)?|got|receiv(?:e|es|ed|ing)|becom(?:e|es|ing)|became|maps?\s+\S+\s+to)\b|\b[1-5]\d\d\b|\b(?:GET|POST|PUT|PATCH|DELETE)\s+\//iu;
/**
 * Merge-gate review 1214: a detail leaf no longer asks the merge tick, so a leaf that says who may do something, what is stopped, or how a secret or input is kept safe always decides (passive voice included: "a member is refused in
 * src/routes/x.ts", "requests without a token are denied by src/auth.ts", "passwords are hashed with bcrypt in src/hash.ts"). Errs toward deciding, never toward Ready.
 */
const ACCESS_OR_SAFETY = /\b(?:den(?:y|ies|ied|ying)|forbid\w*|block(?:s|ed|ing)?|prevent\w*|cannot|can't|can\s+not|must\s+not|may\s+not|never|not\s+allowed|allow(?:s|ed|ing)?|permit\w*|unauthori[sz]ed|authori[sz]\w*|authenticat\w*|permissions?|roles?|admins?|members?|owners?|passwords?|tokens?|secrets?|credentials?|hash(?:es|ed|ing)?|encrypt\w*|decrypt\w*|saniti[sz]\w*|escap(?:e|es|ed|ing)|validat\w*|invalid|errors?|fail(?:s|ed|ing|ure|ures)?|limit(?:s|ed|ing)?|enforc\w*)\b/iu;

/**
 * The parts that decide a parent (owner 2026-12-14): its behaviour parts. An implementation-detail part still reads on its own row, but it neither keeps the parent from Proven nor leaves it partly tested (a failed one still fails it:
 * the caller reads failures from every part). A parent whose parts are ALL implementation details keeps them all unless the rule proved the parent itself: leaving them out never makes Proven a parent with no proof of its own.
 */
export function decidingParts<T extends { child: PlanClaim }>(parts: readonly T[], isDetail: (claim: PlanClaim) => boolean, ownProven: boolean): readonly T[] {
  const behaviour = parts.filter((part) => !isDetail(part.child));
  return behaviour.length === parts.length || (behaviour.length === 0 && !ownProven) ? parts : behaviour;
}

/**
 * `decidingParts` for a plan whose rows may carry kind tags (Batch B2): a part decides when it decides by the tags OR by the words alone, so a part is left out only when both readings leave it out. With no tags the two readings are the same
 * and this is `decidingParts`. A tag can therefore never leave a part out that the words would keep in: the parent is never better than the words would read it (`row-kind.ts`).
 */
export function decidingByKind<T extends { child: PlanClaim }>(parts: readonly T[], isDetail: (claim: PlanClaim) => boolean, wordsDetail: (claim: PlanClaim) => boolean, ownProven: boolean): readonly T[] {
  const byTags = decidingParts(parts, isDetail, ownProven);
  const byWords = decidingParts(parts, wordsDetail, ownProven);
  return parts.filter((part) => byTags.includes(part) || byWords.includes(part));
}

/** The parts left out of a parent's decision (`decidingParts`) that are not proven and did not fail (a failure decides the parent): their rows say they do not decide it. */
export const leftOutNotProven = <T extends { result: ProofResult }>(parts: readonly T[], deciding: readonly T[]): T[] => parts.filter((part) => !deciding.includes(part) && part.result !== "proven" && part.result !== "failed");

/** `evidenceProves` for one claim: a text-only requirement (a comment, a docstring, a documentation line) is proven by a passing check that reads a file it names, in any change; anything else keeps the rule of its change. */
function evidenceProvesText(claim: PlanClaim, input: { contentOnly: boolean; evidence: readonly ProofEvidence[]; checksUsed: readonly string[]; readers: ReadonlySet<string>; staticChecks: ReadonlySet<string>; proposed: ReadonlyArray<{ id: string; command: Parameters<typeof isStaticReaderCommand>[0] }>; childResults: ReadonlyArray<{ result: ProofResult }>; reviewed: ReadonlyMap<string, ReviewedKind>; textReviewed: boolean }): boolean {
  const files = textFilesOf(claim, input.reviewed);
  // A row the reviewer confirmed as file-text may be carried by any of the plan's readers that failed on the unchanged code (`proposed` here is exactly those), whatever file its words name: the text review then says whether the
  // text the change added holds what it asks. An unconfirmed row keeps the readers of the files its words name.
  const confirmed = confirmedKindOf(claim, input.reviewed) === "file-text";
  const readers = files === undefined ? input.readers : new Set([...input.readers, ...input.proposed.filter((check) => confirmed || readsOneOf(check.command, files)).map((check) => check.id)]);
  // In a change with no runtime behaviour every row may be proven by reading, unless the planner tagged it as something other than file text (Batch B2: the tag picks the stricter rule on its own).
  const byReading = (input.contentOnly && !taggedOtherThan(claim, "file-text")) || files !== undefined;
  // D4: a row tagged file-text is proven by reading only with a passing text review besides (`textReviewPassed`); a proof by a test that failed on the original code is not reading and keeps its own rule.
  const proves = evidenceProves(byReading, input.evidence, input.checksUsed, { readers, staticChecks: input.staticChecks }, input.childResults);
  return proves && (tagOf(claim) !== "file-text" || input.textReviewed || input.evidence.some((item) => item.state === "proven"));
}

/**
 * What the plan and its dry run say a check does on the UNCHANGED code. `failsWithoutChange`: the plan said it fails there (`expectOnBase: "fail"`) AND a recorded dry run on the unchanged code shows it failed (owner 2026-12-08): only such a reader proves by reading.
 * The prediction alone proves nothing. With no recorded run (the plan check was off, the dry run timed out or never ran, the record could not be written, or the checks were carried into a revision whose own record has none) the check is not shown to fail without the change.
 * `passesWithoutChange`: the plan said it passes there, or it did pass: the row says "this check also passes without the change". A check with no prediction is neither.
 */
function baseRulesOf(plan: PlanDocument, baseRuns: ProofTableInput["checkBaseRuns"]): { failsWithoutChange: (checkId: string) => boolean; passesWithoutChange: (checkId: string) => boolean } {
  const expected = plan.checks?.expectOnBase ?? {};
  return {
    failsWithoutChange: (checkId) => expected[checkId] === "fail" && baseRuns?.[checkId] === "failed",
    passesWithoutChange: (checkId) => expected[checkId] === "pass" || baseRuns?.[checkId] === "passed",
  };
}

/** A check that only reads files and names one of the changed documents, or a folder holding one, or reads one through a glob (none when the documents are unknown). */
const readsChangedDocument = (command: Parameters<typeof isStaticReaderCommand>[0], documents: readonly string[]): boolean =>
  documents.length > 0 && isStaticReaderCommand(command) && (commandNamesDocument(command, documents) || commandReadsDocument(command, documents, documents));

/**
 * Why the passing checks of a requirement that is "checked, not proven" do not prove it (owner 2026-12-08), from the check's command and the requirement's words, never from model text: a check that always passes; a reader that also passes without the change; a check that runs code
 * for a requirement about the text of a file; or a check that reads a file other than the changed one. Anything else: it passed, but nothing shows it fails without the change.
 */
function whyNotProven(claim: PlanClaim, input: { checks: ReadonlyArray<{ id: string; command: Parameters<typeof isStaticReaderCommand>[0] }>; documents: readonly string[]; namedDocuments: readonly string[]; passesWithoutChange: (checkId: string) => boolean; reviewed: ReadonlyMap<string, ReviewedKind> }): NotProvenWhy {
  const files = textFilesOf(claim, input.reviewed) ?? [];
  const named = fileTextRequirementFiles(claim.text);
  const isText = files.length > 0 || named.length > 0;
  const reasons = new Set<NotProvenWhy>(input.checks.map((check): NotProvenWhy => {
    if (checkAlwaysPasses(check.command)) return "always_passes";
    if (!isStaticReaderCommand(check.command)) return isText ? "runs_code_text" : "no_failing_run";
    // A check that reads files in a change that is more than documents is "not tested" (its checks only read files), never "checked, not proven": here it reads the wrong file, or the right one beside a check that does not.
    // A reader of the right file that the plan said passes on the unchanged code, or that did pass there, also passes without the change: reading it shows nothing. Without either, only "nothing shows it fails without the change".
    if (readsOneOf(check.command, [...files, ...named]) || readsChangedDocument(check.command, input.namedDocuments)) return input.passesWithoutChange(check.id) ? "passes_without_change" : "no_failing_run";
    return input.documents.length > 0 || isText ? "other_file" : "no_failing_run";
  }));
  return NOT_PROVEN_WHY_ORDER.find((why) => reasons.has(why)) ?? "no_failing_run";
}

/** The row's `basis`: a row proven by reading alone, or by a passing run of the project's tests, with no test that fails on the original code behind it. */
const basisOf = (result: ProofResult, byReading: boolean, hasTestProof: boolean, bySuite: boolean): Pick<ProofRow, "basis"> => {
  if (result !== "proven" || hasTestProof) return {};
  return byReading ? { basis: "file_content" } : bySuite ? { basis: "tests_ran" } : {};
};

/** The requirements above a claim whose checks it may inherit: a check that reads a changed document in a change with no runtime behaviour, or a run of the project's test suite (it runs the tests of the criteria under its requirement). */
const inheritFrom = (contentOnly: boolean, readers: ReadonlySet<string>, checkId: string, ancestors: readonly string[], isSuite: boolean): readonly string[] => ((contentOnly && readers.has(checkId)) || isSuite ? ancestors : []);

/** Whether a check planned for `planned` covers a claim: it names the claim or one under it (`covered`), or, for a check allowed to (`inheritFrom`: the claim's ancestors), a requirement above it. */
const checkCoversClaim = (planned: readonly string[], covered: ReadonlySet<string>, inheritFrom: readonly string[]): boolean => planned.some((id) => covered.has(id) || inheritFrom.includes(id));

/** Every piece of evidence of a requirement is a check that was already failing before the change (so none of them gives a verdict on it). */
export const allAlreadyFailing = (evidence: readonly ProofEvidence[]): boolean => evidence.length > 0 && evidence.every((item) => item.state === "not_checked" && item.alreadyFailing === true);

/** A test file the change added tests to or updated, with the repository the code host names it in; `sole`: the change touched no other repository, so which repository a suite ran in cannot matter. */
export interface ChangedTestFile { repository: string; path: string; sole: boolean }

/** The folders that hold the packages of a monorepo (`packages/*`), and the folders a package keeps its code or tests in. */
const PACKAGE_DIRS = new Set(["packages", "apps", "libs", "services", "modules", "crates", "plugins"]);
const SOURCE_OR_TEST_DIRS = new Set(["src", "lib", "test", "tests", "__tests__", "spec", "specs", "source", "e2e"]);
/**
 * The package a file belongs to, from its path alone (the changed-file list holds no manifests): the folders before its first code or test folder (`packages/core/src/a.ts` and `packages/core/test/a.test.ts`: `packages/core`;
 * `packages/web/ui/src/a.ts`: `packages/web/ui`; `tools/cli/test/a.test.ts`: `tools/cli`; `module-a/src/test/java/A.java`: `module-a`). With no such folder, a file under a monorepo's packages folder belongs to `packages/<name>`;
 * anything else (a single-package repository's `src`, `test` or root files) is the repository's own: `""`. A package folder's own name never ends the search (`packages/test/src/a.ts` is `packages/test`).
 */
export function packageRootOf(path: string): string {
  const parts = path.replace(/^(?:\.\/)+/u, "").split("/").slice(0, -1);
  const from = parts.length >= 2 && PACKAGE_DIRS.has(parts[0]!) ? 2 : 0;
  const at = parts.findIndex((part, index) => index >= from && SOURCE_OR_TEST_DIRS.has(part));
  if (at >= 0) return parts.slice(0, at).join("/");
  return from === 2 ? `${parts[0]}/${parts[1]}` : "";
}

/**
 * The test files a change added tests to or updated (a test path with lines added that the change does not delete from or skip), in the package of code the change also changed: a test in a package whose code the change left alone is no
 * test of this change. A test outside any package folder (a top-level `tests`) counts for code changed anywhere in its repository. A change that touched no code (tests alone) has none. Paths as the code host names them (relative to the repository).
 */
export function changedTestFilesOf(files: readonly ChangedFileEntry[] | undefined): ChangedTestFile[] {
  const all = files ?? [];
  const code = all.filter((file) => !isTestPath(file.path) && (file.added ?? 0) + (file.removed ?? 0) > 0).map((file) => ({ repository: file.repository, path: file.path.replace(/^(?:\.\/)+/u, "") }));
  const brought = (file: ChangedFileEntry): boolean => isTestPath(file.path) && (file.added ?? 0) > 0 && file.testsRemoved !== true && file.testsSkipped !== true;
  // The test's package holds changed code: a changed file under the test's package folder (any changed file of the repository for a test that belongs to the repository itself).
  const sameCode = (file: ChangedFileEntry): boolean => { const root = packageRootOf(file.path); return code.some((entry) => entry.repository === file.repository && (root === "" || entry.path.startsWith(`${root}/`))); };
  const sole = new Set(all.map((file) => file.repository)).size <= 1;
  return all.filter((file) => brought(file) && sameCode(file)).map((file) => ({ repository: file.repository, path: file.path, sole }));
}

/**
 * Fable 1213B P1-1: the test files a change WEAKENS, under either name of a rename: it deletes one or moves it out of the test paths (`testFileDeleted`), takes a test definition out (`testNamesRemoved`), or adds a line that skips, xfails or focuses
 * a test (`testsSkipped`: `.skip`, `xit`, `pytest.mark.xfail`, `.only`...). Read from the host's diff; the input of `ProofTableInput.weakenedTestFiles`.
 */
export function testsWeakenedOf(files: readonly ChangedFileEntry[] | undefined): { repository: string; path: string }[] {
  const weakens = (file: ChangedFileEntry): boolean => file.testFileDeleted === true || file.testsSkipped === true || (file.testNamesRemoved ?? []).length > 0;
  return (files ?? []).filter(weakens).flatMap((file) => [file.path, ...(file.renamedFrom === undefined ? [] : [file.renamedFrom])].map((path) => ({ repository: file.repository, path })));
}

// A requirement that is ONLY "the tests pass" is `isSuitePassRequirement` (contracts, test-requirement-proof.ts): the run record judges it, like "the suite is run" (`isWholeSuiteRequirement`). Re-exported for the callers that read it here.
export { isSuitePassRequirement };

const samePlannedPath = (left: string, right: string): boolean => { const a = normalFolder(left); const b = normalFolder(right); return a !== "" && b !== "" && (a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)); };

/**
 * The changed test files that count for a test-suite run in `cwd`: in that folder (the same package), in that repository, and, when the plan lists test files it changes, one of them. A plan that lists none counts any test the change brought.
 * An unplanned change to an existing test is the test-change gate's to judge; this only reads what the suite ran.
 */
function testsRunBy(plan: PlanDocument, cwd: string, changed: readonly ChangedTestFile[]): ChangedTestFile[] {
  const planned = [...(plan.filesChanged ?? []), ...(plan.expectedTestChanges ?? []).map((entry) => entry.test)].filter((path) => isTestPath(path));
  const folder = insideRepository(cwd);
  // With changes in more than one repository, the suite's own repository (`repo/<name>`) is the one whose tests it ran.
  const repositoryName = /^repo\/([^/]+)/u.exec(normalFolder(cwd))?.[1];
  return changed.filter((file) => underFolder(normalFolder(file.path), folder) && (file.sole || (repositoryName !== undefined && file.repository.split("/").pop() === repositoryName))
    && (planned.length === 0 || planned.some((entry) => samePlannedPath(entry, file.path))));
}

/** The test proof's items when it is the recorded checks' own (it names exactly their `readiness:<index>` ids); none otherwise. */
const proofItemsOf = (proof: TestProof | undefined, recorded: readonly string[] | undefined): TestProof["items"] => (proof !== undefined && proofMatchesRecorded(proof, recorded) ? proof.items : []);
/** The recorded check ids the test proof gives this verdict. */
const checksWith = (items: TestProof["items"], recorded: readonly string[] | undefined, verdict: TestProof["items"][number]["verdict"], reasons?: ReadonlySet<TestProof["items"][number]["reason"]>): Set<string> =>
  new Set(items.filter((item) => item.verdict === verdict && (reasons === undefined || reasons.has(item.reason))).flatMap((item) => checkIdOfProofItem(item.checkId, recorded) ?? []));
/**
 * The reasons of a `could_not_run_on_old` verdict that MEASURE that the new tests needed the new code: the original code could not load or compile what they use (a missing file, export or symbol: `load_failure_on_old`), or a new test
 * did not run there at all (`test_missing_on_old`, from the check's own report). A failure the worker could not tell (`unrecognized_failure_on_old`: a crash, a port in use, a flaky environment) is no measurement of the code and proves nothing.
 */
const NEEDED_NEW_CODE_REASONS: ReadonlySet<TestProof["items"][number]["reason"]> = new Set(["load_failure_on_old", "test_missing_on_old"]);

/**
 * A requirement the plan marks to KEEP (the plan card's "Passes today, must keep passing", `PlanBaseExpectation` keeps_passing): every check that proves it is predicted `pass` on the unchanged code and none `fail`. For it a test that passes
 * before and after is the proof that behaviour is unchanged (beta 1212: a refactor's characterization test read "the test also passes without the change" on every row).
 */
export function keepsBehaviour(plan: PlanDocument, checkProves: Readonly<Record<string, readonly string[]>>, claimId: string, passedOnOld?: ReadonlySet<string>, failedOnOld?: ReadonlySet<string>): boolean {
  return keepReadingOf(plan, checkProves, claimId, passedOnOld, failedOnOld).keeps;
}

/** The recorded checks the test proof measured FAILING on the unchanged code with none of their tests passing there (`keepReadingOf` `failedOnOld`): a check read per test with one test that passed there is not one. */
export function failedOnOldChecksOf(items: TestProof["items"], recorded: readonly string[] | undefined): Set<string> {
  const passed = checksWith(items, recorded, "does_not_prove", new Set(["passed_on_old"]));
  return new Set([...checksWith(items, recorded, "proves_change")].filter((checkId) => !passed.has(checkId)));
}

/**
 * `keepsBehaviour` with the reason: `predictionWrong` when the plan predicted a linked check would FAIL on the unchanged code, the requirement says behaviour stays the same (`isKeepBehaviourRequirement`, or a Not changing entry), and the test proof
 * MEASURED every such check passing there (`passedOnOld`: the checks the proof says passed on the unchanged code). The measurement is the fact; the prediction was a planning error (a characterization test of a refactor passes before and after), so the
 * requirement is read as one to keep, and still needs the rung-1 review. A check that failed there, a requirement that asks for something new, or no measurement at all never reads this way: an ordinary "fail" prediction that passed on the old code
 * stays "the test also passes without the change".
 * The other way round (beta E2E 1215, cells W1, W4, X3): the plan predicted `pass` for a check of NEW behaviour because a name filter (`node --test --test-name-pattern=slugify`, `cargo test -- tests::truncate_`) matches no test on the
 * unchanged code, and the requirement's words never say behaviour stays ("Callers can turn text into a slug"). When the test proof MEASURED a linked check failing there with none of its tests passing (`failedOnOld`), the "passes today"
 * prediction was wrong, so that requirement is not one to keep: it reads as any other (failed before, passes now, then the review). A requirement whose words say behaviour stays, or a Not changing entry, keeps its keep reading whatever was measured.
 */
export function keepReadingOf(plan: PlanDocument, checkProves: Readonly<Record<string, readonly string[]>>, claimId: string, passedOnOld?: ReadonlySet<string>, failedOnOld?: ReadonlySet<string>): { keeps: boolean; predictionWrong: boolean } {
  const linked = Object.entries(checkProves).filter(([, claimIds]) => claimIds.includes(claimId)).map(([checkId]) => ({ checkId, expected: plan.checks?.expectOnBase?.[checkId] }));
  const predicted = linked.map((entry) => entry.expected);
  // A requirement that asks for something new (`asksForNewBehaviour`) is never one to keep, whatever the plan predicted (Fable 1213 A5): "passes today" alone is no keep reading. A Not changing entry always is one to keep.
  const claim = flatClaims(plan.claims).find((entry) => entry.id === claimId);
  const text = claim?.text;
  const asksNew = notChangingReference(claimId) === undefined && text !== undefined && asksForNewBehaviour(text);
  const words = wordKeepReadingOf(plan, linked, claimId, asksNew, passedOnOld, failedOnOld);
  const tag = tagOf(claim);
  if (tag === undefined) return words;
  // Where a linked check FAILED on the unchanged code, reading the row as one to keep is the stricter reading (its behaviour was not shown unchanged), so either reading makes it one (Batch B2).
  // Anywhere else the keep reading is the looser one (a pass before and after may prove it). P3 (owner D3, C3d): the planner's keep tag alone picks it here (every linked check predicted to pass, none to fail), no word list
  // vetoes it ("keep working as they do NOW" read as asking for something new): the reviewer is told the row is one to keep and answers its kind, and the table keeps a Proven of this reading only where the reviewer read it as keep
  // too (`ruleVerdictsOf`, over the words' strict reading). So a tag still never makes a row Proven that the words would not unless the independent reviewer confirms it.
  const measuredFailing = failedOnOld !== undefined && linked.some((entry) => failedOnOld.has(entry.checkId));
  const tagKeeps = tag === "keep" && predicted.includes("pass") && !predicted.includes("fail");
  const keeps = measuredFailing ? tag === "keep" || words.keeps : tagKeeps;
  return { keeps, predictionWrong: keeps && words.predictionWrong };
}

/** `keepReadingOf` by the plan's predictions, the measurement and the row's WORDS: the reading of an untagged row, and the second key of a tagged one. */
function wordKeepReadingOf(plan: PlanDocument, linked: ReadonlyArray<{ checkId: string; expected: "pass" | "fail" | undefined }>, claimId: string, asksNew: boolean, passedOnOld?: ReadonlySet<string>, failedOnOld?: ReadonlySet<string>): { keeps: boolean; predictionWrong: boolean } {
  const predicted = linked.map((entry) => entry.expected);
  if (predicted.includes("pass") && !predicted.includes("fail")) {
    const measuredFailing = failedOnOld !== undefined && linked.some((entry) => failedOnOld.has(entry.checkId)) && !keepWordsOf(plan, claimId);
    return { keeps: !asksNew && !measuredFailing, predictionWrong: false };
  }
  const failing = linked.filter((entry) => entry.expected === "fail");
  const wrong = passedOnOld !== undefined && failing.length > 0 && failing.every((entry) => passedOnOld.has(entry.checkId)) && keepWordsOf(plan, claimId);
  return wrong ? { keeps: true, predictionWrong: true } : { keeps: false, predictionWrong: false };
}

/** Whether the requirement (or one above it) says behaviour stays as it is; a Not changing entry always does. The word reading of an untagged row, and the second key of a tagged one (Batch B2). */
export function keepWordsOf(plan: PlanDocument, claimId: string): boolean {
  if (notChangingReference(claimId) !== undefined) return true;
  const walk = (claims: readonly PlanClaim[], above: boolean): boolean | undefined => {
    for (const claim of claims) {
      // A sub-requirement of a requirement to keep is one too, unless its own words ask for something new (a weak test of the new part must never read as the keep case).
      const says = isKeepBehaviourRequirement(claim.text) || (above && !asksForNewBehaviour(claim.text));
      if (claim.id === claimId) return says;
      const inner = walk(claim.children ?? [], says);
      if (inner !== undefined) return inner;
    }
    return undefined;
  };
  return walk(plan.claims, false) === true;
}

/** A requirement to keep that the rule has proven by Rovara's own reviewed test (`provenBy` test): only then does a pass before and after count as its proof. */
const reviewedKeep = (plan: PlanDocument, checkProves: Readonly<Record<string, readonly string[]>>, ruled: ReadonlyMap<string, RequirementProofVerdict>, claimId: string, measured: { passedOnOld: ReadonlySet<string>; failedOnOld: ReadonlySet<string> }): boolean =>
  keepsBehaviour(plan, checkProves, claimId, measured.passedOnOld, measured.failedOnOld) && ruled.get(claimId)?.provenBy.includes("test") === true;

/** The checks the test proof says prove a requirement: those that failed on the unchanged code and, for a requirement to keep, those that passed there. */
const provingChecksOf = (failedBefore: ReadonlySet<string>, passedBefore: ReadonlySet<string>, keeps: boolean): ReadonlySet<string> => (keeps ? new Set([...failedBefore, ...passedBefore]) : failedBefore);

/** What decides whether a passing run of the project's test suite proves a requirement. */
interface SuiteFacts {
  /** The plan's runs of the test suite (a check whose command the plan does not list is never taken for one), each with the folder it runs in. */
  checks: ReadonlyMap<string, string>;
  changedTests: readonly ChangedTestFile[];
  /** The checks whose new tests the test proof MEASURED not to pass on the original code: they could not load or run there (a missing file or symbol, `NEEDED_NEW_CODE_REASONS`), so they needed the new code. A check with no test proof,
   * one the proof could not compare (not checked, not a test runner), one that failed there in a way the worker could not tell, or one it showed passing on the original code, is not here: what was not measured is not assumed. */
  neededNewCode: ReadonlySet<string>;
}
/** The plan's runs of the test suite, each with the folder it runs in (`SuiteFacts.checks`). */
const suiteRunsOf = (plan: PlanDocument): ReadonlyMap<string, string> => new Map([...(plan.checks?.proposed ?? []), ...(plan.checks?.alsoRun ?? [])].filter((check) => isTestSuiteRun(check)).map((check) => [check.id, check.command.cwd] as const));
/**
 * The plan's runs of the project's WHOLE test suite: the project's own verified checks (`alsoRun`, set by Rovara from Get ready, never by the planner) that run tests, name no test file and filter nothing. A check the plan PROPOSED is never one,
 * whatever its command or kind (a planner could propose `true` with kind `test`).
 */
export const wholeSuiteRunsOf = (plan: PlanDocument): ReadonlySet<string> => new Set((plan.checks?.alsoRun ?? []).filter((check) => isTestSuiteRun(check) && !namesTestFile(check) && !runsPartOfSuite(check)).map((check) => check.id));
/**
 * A file that sets up how a test suite runs: its scripts, its runner's config, its collection hooks. A change that edits one in the suite's folder (or above it, or below it) may have changed what the project's suite command runs (a `test`
 * script turned into `exit 0` or into one test file), so the run no longer shows the project's whole suite.
 */
const SUITE_SETUP_FILE = /(?:^|\/)(?:package\.json|pyproject\.toml|setup\.cfg|setup\.py|tox\.ini|pytest\.ini|conftest\.py|noxfile\.py|GNUmakefile|[Mm]akefile|[Jj]ustfile|Taskfile\.ya?ml|(?:vitest|jest|karma|playwright|cypress|vite|ava|mocha)\.(?:config|workspace|setup)\.[cm]?[jt]s|jest\.config\.json|\.mocharc(?:\.\w+)?|\.rspec|phpunit\.xml(?:\.dist)?|composer\.json|Cargo\.toml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|pom\.xml|Rakefile|deno\.jsonc?|bunfig\.toml|turbo\.json|nx\.json|project\.json|pnpm-workspace\.yaml|lerna\.json|\.nycrc(?:\.\w+)?)$/u;
/** Helper files a runner loads before every test, where a test can be excluded or switched off (RSpec, Minitest and ExUnit helpers, ExUnit's `mix.exs`, a .NET run-settings file). */
const SUITE_HELPER_FILE = /(?:^|\/)(?:(?:spec|rails|test)_helper\.rb|test_helper\.exs|mix\.exs|[^/]*\.runsettings)$/u;
/**
 * The files the suite's own command names, relative to its folder (`./scripts/test.sh`, `jest -c jest.ci.js`, `vitest --config=vitest.config.unit.ts`, `python runtests.py`): a change that edits one edits the suite itself
 * (review 2160: `scripts/test.sh` turned into `exit 0` read "Shown by the run"). A word that is not a file is never a changed path, so it adds nothing.
 */
const commandFilesOf = (folder: string, command: { executable?: string; args?: readonly string[] }): Set<string> =>
  new Set(argWordsOf([command.executable ?? "", ...(command.args ?? [])]).flatMap((word) => word.split("=")).filter((word) => /[./]/u.test(word) && !word.startsWith("-")).map((word) => normalFolder(folder === "" ? word : `${folder}/${word}`)));
/**
 * The change edits a file that sets up the suite a check in `cwd` runs: in the check's repository, in its folder, above it or below it. A setup file is one of `SUITE_SETUP_FILE`, a test runner's or coverage tool's own config
 * (`isTestConfigPath`: `vitest.config.unit.ts`, `setupTests.ts`, `karma.conf.js`, `jasmine.json`, `.coveragerc`...), a runner's helper (`SUITE_HELPER_FILE`), or a file the suite's command names.
 */
function editsSuiteSetup(command: { cwd: string; executable?: string; args?: readonly string[] }, changed: readonly { repository: string; path: string }[]): boolean {
  const { cwd } = command;
  const folder = insideRepository(cwd);
  const repositoryName = /^repo\/([^/]+)/u.exec(normalFolder(cwd))?.[1];
  const named = commandFilesOf(folder, command);
  return changed.some((file) => {
    if (!SUITE_SETUP_FILE.test(file.path) && !isTestConfigPath(file.path) && !SUITE_HELPER_FILE.test(file.path) && !named.has(normalFolder(file.path))) return false;
    if (repositoryName !== undefined && file.repository.split("/").pop() !== repositoryName) return false;
    const path = normalFolder(file.path);
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    return underFolder(path, folder) || underFolder(folder, dir);
  });
}
/** The change weakens the suite a check in `cwd` runs: a test file in the check's repository and folder that it deletes, moves out of the test paths, or adds a skip, xfail or focus to (`weakenedTestFiles`). */
function weakensSuiteFiles(cwd: string, weakened: readonly { repository: string; path: string }[]): boolean {
  const folder = insideRepository(cwd);
  const repositoryName = /^repo\/([^/]+)/u.exec(normalFolder(cwd))?.[1];
  return weakened.some((file) => (repositoryName === undefined || file.repository.split("/").pop() === repositoryName) && underFolder(normalFolder(file.path), folder));
}
/** The test proof's run on the original code shows this very check lost tests it ran there, or skips more of the tests the change did not touch (TE-B3 `weakening`): fewer tests run now than on the unchanged code. */
const proofShowsWeakened = (checkId: string, proof: TestProof | undefined, recorded: readonly string[] | undefined): boolean =>
  proof !== undefined && proofMatchesRecorded(proof, recorded) && (proof.weakening ?? []).some((entry) => checkIdOfProofItem(entry.checkId, recorded) === checkId && (entry.absentOnNewCount > 0 || entry.skippedAfter > entry.skippedBefore));
type RunRecordFacts = Pick<ProofTableInput, "changeFileList" | "suiteTestsPassed" | "weakenedTestFiles" | "recordedCheckIds" | "suiteTestNames" | "changeFileStates">;
/**
 * What the run record says of one whole-suite run (`RunRecordState`): a failure that was already there is said as such, never "could not run". A pass after the change WEAKENED the suite (Fable 1213B P1-1: a test file deleted, a skip added,
 * fewer tests than on the original code) is `weakened`, whatever else is known, so a suite made green by taking its failing tests out never reads Proven.
 */
function runStateOf(check: { id: string; command: { cwd: string; executable?: string; args?: readonly string[] } }, result: ProofCheckResult | undefined, input: RunRecordFacts, proof: TestProof | undefined): RunRecordState {
  if (result === undefined || result.couldNotRun === true) return "not_run";
  if (failedBeforeTheChange(result)) return "failed_before";
  if (result.status === "FAILED") return "failed";
  if (result.status !== "PASS") return "not_run";
  if (weakensSuiteFiles(check.command.cwd, input.weakenedTestFiles ?? []) || proofShowsWeakened(check.id, proof, input.recordedCheckIds)) return "weakened";
  if (input.changeFileList === undefined) return "setup_unknown";
  if (editsSuiteSetup(check.command, input.changeFileList)) return "setup_changed";
  // The per-test report when there is one (its 0 is never outvoted by a summary line, which a test can print); the runner's own summary line only when there is no report.
  const reported = input.suiteTestsPassed?.get(check.id);
  return (reported ?? result.testsRan ?? 0) > 0 ? "passed" : "no_tests_shown";
}
/** The requirements the run record judges (a process, or "the tests pass") with the runs of the project's whole suite the task's record holds: the input of the run-record rule. Empty when the plan has none. */
function runRecordClaimsOf(input: Pick<ProofTableInput, "plan" | "checkResults"> & RunRecordFacts, proof: TestProof | undefined): RunRecordClaim[] {
  const claims = flatClaims(input.plan.claims).filter((claim) => isRunRecordRequirement(claim.text));
  if (claims.length === 0) return [];
  const results = new Map(input.checkResults.map((result) => [result.checkId, result]));
  const whole = wholeSuiteRunsOf(input.plan);
  const wholeChecks = [...(input.plan.checks?.proposed ?? []), ...(input.plan.checks?.alsoRun ?? [])].filter((check) => whole.has(check.id));
  const runs = wholeChecks.map((check) => runStateOf(check, results.get(check.id), input, proof));
  return claims.map((claim) => ({ claimId: claim.id, suiteRun: isWholeSuiteRequirement(claim.text), ...(isSuitePassRequirement(claim.text) ? { suitePass: true } : {}), runs,
    ...(isRunInclusionRequirement(claim.text) ? { inclusion: inclusionFactsOf(claim, wholeChecks, input, proof) } : {}) }));
}

/**
 * R7 (DEEP-CHECK-1220 Issue 2): the test files the change ADDED (repository and path), and of those the ones the requirement names when it names a test file ("the tests in test/clamp.test.js run as part of npm test"). From the complete
 * list only: an unknown list adds nothing, so the rule reads Couldn't check.
 */
function addedTestFilesFor(text: string, states: RunRecordFacts["changeFileStates"]): { repository: string; path: string }[] {
  const added = (states ?? []).filter((file) => file.state === "added" && isTestPath(file.path));
  const named = placementPathsOf(text).filter((path) => isTestPath(path));
  return named.length === 0 ? added : added.filter((file) => named.includes(normalFolder(file.path)));
}
/**
 * Review TP-2309 follow-up 2 (owner 12-20): the test files the plan TIES to a requirement, as paths from the repository root: the test files named by the commands of the checks the plan links to it or to a part of it (`proves`: the beta
 * plan's `node --test test/clamp.test.js` for "the clamp tests run as part of npm test"), the files of the tests it names for them (`provesTests`), and the test paths its parts' own words name ("The tests are in test/clamp.test.js").
 */
function tiedTestFilesOf(claim: PlanClaim, plan: PlanDocument): ReadonlySet<string> {
  const ids = new Set(flatClaims([claim]).map((entry) => entry.id));
  const tied = new Set<string>();
  for (const [folder, word] of [...linkedCheckWordsOf(ids, plan), ...[...ids].flatMap((id) => (plan.provesTests?.[id] ?? []).map((test) => ["", test] as const)),
    ...flatClaims(claim.children ?? []).flatMap((part) => placementPathsOf(part.text).map((path) => ["", path] as const))]) {
    const path = normalFolder(word.replace(/::.*$/u, "").replace(/:\d+$/u, ""));
    if (path !== "" && isTestPath(path)) tied.add(normalFolder(folder === "" ? path : `${folder}/${path}`));
  }
  return tied;
}
/** Every argument word of the checks the plan links (`proves`) to one of `ids`, with the check's folder inside its repository. */
function linkedCheckWordsOf(ids: ReadonlySet<string>, plan: PlanDocument): Array<readonly [string, string]> {
  const checks = new Map([...(plan.checks?.proposed ?? []), ...(plan.checks?.alsoRun ?? [])].map((check) => [check.id, check] as const));
  return Object.entries(plan.checks?.proves ?? {}).filter(([, claimIds]) => claimIds.some((id) => ids.has(id))).flatMap(([checkId]) => {
    const check = checks.get(checkId);
    return check === undefined ? [] : argWordsOf(check.command.args).map((word) => [insideRepository(check.command.cwd), word] as const);
  });
}
/**
 * The added test files a run-inclusion requirement is about (R7): the ones its words name; else, when the change adds ONE test file, that file; else (several, none named) only those the plan ties to it (`tiedTestFilesOf`), so the clamp
 * file never shows "the negative tests run in npm test". `untied`: the change adds several, the words name none and the plan ties none, so nothing says which file the requirement is about.
 */
function inclusionFilesFor(claim: PlanClaim, plan: PlanDocument, states: RunRecordFacts["changeFileStates"]): { files: { repository: string; path: string }[]; untied: boolean } {
  const files = addedTestFilesFor(claim.text, states);
  if (files.length <= 1 || placementPathsOf(claim.text).some((path) => isTestPath(path))) return { files, untied: false };
  const tied = tiedTestFilesOf(claim, plan);
  const kept = files.filter((file) => tied.has(normalFolder(file.path)));
  return { files: kept, untied: kept.length === 0 };
}
/**
 * The file part of a test id (`file::name`), when it names a test FILE: a test path with an extension. node:test's JUnit class `test` names none, nor does Go's package path or a Java class (`com/acme/FooTest`), so such a report is
 * "no file names" (Couldn't check), never a report that names files and shows none of the new one (Not proven).
 */
const testFileOfId = (id: string): string | undefined => {
  const at = id.indexOf("::");
  const file = at > 0 ? normalFolder(id.slice(0, at)) : "";
  return /\.[A-Za-z0-9]+$/u.test(file.slice(file.lastIndexOf("/") + 1)) && isTestPath(file) ? file : undefined;
};
/**
 * A report's file is the added file, EXACTLY: the same path from the repository root, from the check's own folder, or from the workspace root (`repo/<name>/<path>`), in the check's own repository. The worker writes a test id relative to
 * the check's folder or the workspace root (`test-ids.ts` `relativeFile`), so an absolute path is a file outside the workspace and never the added one. Never a path that only ENDS like it (review TP-2309: an existing
 * `packages/a/test/clamp.test.js` passing read as the added root `test/clamp.test.js` running).
 */
function reportFileIsAdded(file: string, cwd: string, added: { repository: string; path: string }): boolean {
  const repositoryName = /^repo\/([^/]+)/u.exec(normalFolder(cwd))?.[1];
  if (repositoryName !== undefined && added.repository.split("/").pop() !== repositoryName) return false;
  const path = normalFolder(added.path);
  const folder = insideRepository(cwd);
  return file === path || (folder !== "" && `${folder}/${file}` === path) || (repositoryName !== undefined && file === `repo/${repositoryName}/${path}`);
}
/** What one whole-suite run's per-test report shows of the added test files (`RunInclusionRun`). */
function inclusionRunOf(check: { id: string; command: { cwd: string } }, added: readonly { repository: string; path: string }[], input: RunRecordFacts, proof: TestProof | undefined): RunInclusionRun {
  const names = input.suiteTestNames?.get(check.id);
  const control = (proof?.controlRuns ?? []).find((run) => run.command === "check" && run.tests === "read" && proof !== undefined && proofMatchesRecorded(proof, input.recordedCheckIds) && checkIdOfProofItem(run.checkId, input.recordedCheckIds) === check.id);
  const moreThanBefore = control === undefined ? {} : { moreThanBefore: control.headPassedCount > control.controlPassedCount };
  if (names === undefined || names.length === 0) return { report: "no_report", newFilePassed: 0, ...moreThanBefore };
  const files = names.map((entry) => ({ file: testFileOfId(entry.name), status: entry.status }));
  if (files.every((entry) => entry.file === undefined)) return { report: "no_file_names", newFilePassed: 0, ...moreThanBefore };
  const newFilePassed = files.filter((entry) => entry.status === "passed" && entry.file !== undefined && added.some((file) => reportFileIsAdded(entry.file!, check.command.cwd, file))).length;
  return { report: "read", newFilePassed, ...moreThanBefore };
}
function inclusionFactsOf(claim: PlanClaim, wholeChecks: readonly { id: string; command: { cwd: string } }[], input: RunRecordFacts & Pick<ProofTableInput, "plan">, proof: TestProof | undefined): NonNullable<RunRecordClaim["inclusion"]> {
  const all = addedTestFilesFor(claim.text, input.changeFileStates);
  const { files, untied } = inclusionFilesFor(claim, input.plan, input.changeFileStates);
  return { addedTestFiles: all.length, ...(untied ? { untied: true } : {}), runs: wholeChecks.map((check) => inclusionRunOf(check, files, input, proof)) };
}

/** A process requirement leaves out a test planned for it when some check linked to it (or a part of it) is not one of the plan's whole-suite runs. */
function testPlannedForProcess(processClaim: boolean, checkOrder: readonly string[], wholeSuiteRuns: ReadonlySet<string>, proves: Readonly<Record<string, readonly string[]>>, covered: ReadonlySet<string>): boolean {
  return processClaim && checkOrder.some((checkId) => !wholeSuiteRuns.has(checkId) && (proves[checkId] ?? []).some((id) => covered.has(id)));
}
/**
 * The checks that can be evidence of a requirement: all of the plan's, but for a run-record requirement only the runs of the whole suite (a test of the code, or a check the plan proposed, is no evidence of it) and any other linked check
 * that FAILED: its pass proves nothing, but a failure is never hidden (Fable 1213B: a planner's `npm test` that failed keeps "All tests pass" failed, never "not tested").
 */
const checksOfClaim = (processClaim: boolean, checkOrder: readonly string[], wholeSuiteRuns: ReadonlySet<string>, failed: (checkId: string) => boolean): readonly string[] => processClaim ? checkOrder.filter((checkId) => wholeSuiteRuns.has(checkId) || failed(checkId)) : checkOrder;
/** What a process requirement's row is (undefined for any other requirement), before its parts: proven only by the run record's rule, otherwise passed when a run passed. */
const processBaseOf = (processClaim: boolean, ruled: RequirementProofVerdict | undefined, passed: boolean): ProofResult | undefined => !processClaim ? undefined : ruled?.kind === "run" && ruled.result === "proven" ? "proven" : passed ? "passed" : "not_tested";
/** What a placement row is (undefined for any other row): its file-list verdict alone (`placement-proof.ts`); a verdict that is not Proven reads checked, not proven, with the rule's own reason. */
const placementBaseOf = (ruled: RequirementProofVerdict | undefined): ProofResult | undefined => (ruled?.kind !== "change" ? undefined : ruled.result === "proven" ? "proven" : "passed");
/** DEEP-CHECK-1220 Issue 2d: a placement row's paths, and whether the change edits (not adds) one, for "Proven: the change adds <path>" (`provenByWordFor`). Empty for any other row. */
export const placedFieldsOf = (verdict: Pick<ProofRuleVerdict, "kind" | "reason" | "paths">): { placedPaths?: string[]; placedEdited?: true } =>
  verdict.kind !== "change" || verdict.paths === undefined || verdict.paths.length === 0 ? {} : { placedPaths: verdict.paths, ...(verdict.reason === "placement_edited" ? { placedEdited: true as const } : {}) };
/** A row only a rule of Rovara's own record reads (a run-record requirement, a placement row): its base result, or undefined for any other row. */
const ruleOnlyBaseOf = (processClaim: boolean, ruled: RequirementProofVerdict | undefined, passed: boolean): ProofResult | undefined => processBaseOf(processClaim, ruled, passed) ?? placementBaseOf(ruled);
/** A proven placement row's one piece of evidence: the change's own list of files. None for any other row. */
const placementEvidenceOf = (ruled: RequirementProofVerdict | undefined): ProofEvidence[] => (ruled?.kind === "change" && ruled.result === "proven" ? [{ kind: "check", label: PLACEMENT_EVIDENCE_LABEL, state: "proven" }] : []);
/** The label of a proven placement row's evidence: the change's own file list, never a check. */
export const PLACEMENT_EVIDENCE_LABEL = "The change's list of files";
/** The runs of the whole suite are a process requirement's evidence even when the plan did not name them for it (they are the process it asks for): added to `checksUsed`, `evidence` and `notes` in place. */
function addProcessEvidence(part: { processClaim: boolean; claim: PlanClaim; wholeSuiteRuns: ReadonlySet<string>; checksUsed: string[]; evidence: ProofEvidence[]; notes: string[]; leftOutTest: boolean; labelOf: (checkId: string) => string; stateOf: (checkId: string) => ProofEvidenceState }): void {
  const { processClaim, claim, wholeSuiteRuns, checksUsed, evidence, notes, leftOutTest, labelOf, stateOf } = part;
  if (!processClaim) return;
  for (const checkId of isWholeSuiteRequirement(claim.text) || isRunInclusionRequirement(claim.text) ? wholeSuiteRuns : []) {
    if (checksUsed.includes(checkId)) continue;
    checksUsed.push(checkId);
    evidence.push({ kind: "check", label: labelOf(checkId), state: stateOf(checkId) });
  }
  // A run of the suite shows the process; it is not "a test that fails without the change".
  for (const item of evidence) if (item.state === "proven") item.state = "passed";
  if (leftOutTest) notes.push(proofNote(isSuitePassRequirement(claim.text) ? "suite_pass_not_by_check" : "process_not_by_test"));
}

function suiteFactsOf(input: ProofTableInput, proof: TestProof | undefined): SuiteFacts {
  const items = proofItemsOf(proof, input.recordedCheckIds);
  return { checks: suiteRunsOf(input.plan), changedTests: input.changedTestFiles ?? [], neededNewCode: checksWith(items, input.recordedCheckIds, "could_not_run_on_old", NEEDED_NEW_CODE_REASONS) };
}
/**
 * Whether a passing run of the test suite proves the claim. A requirement that says only that the tests pass is never read here: the run record judges it (Fable 1213B P0-1; such a claim reaches this only with the plan's whole-suite runs, and its
 * row is the run record's). Any other needs the change's own tests behind the run (a changed test in the package and repository
 * the run covers, `testsRunBy`) AND the test proof's measurement that they did not pass on the original code (`neededNewCode`); a proof that shows them passing there too (`does_not_prove`), or none, proves nothing: the row reads "checked, not proven".
 * (A check the proof shows failing on an assertion on the original code is already proven by it, not here.) `passedClean`: the run passed, was not already failing, and stands on no Rovara-made mock or unconfirmed scripted reply.
 */
function suiteProvesClaim(facts: SuiteFacts, plan: PlanDocument, checkId: string, claim: PlanClaim, passedClean: boolean, provenance: ProofProvenance, statuses: ReadonlyMap<string, AgentRepliesStatus>): boolean {
  const cwd = facts.checks.get(checkId);
  // A run on scripted replies the task wrote and the real model did not confirm proves nothing (the reply status is read for every suite run, not only one the test proof shows failing on the old code).
  const replies = replyStatus(checkId, provenance, statuses);
  if (!passedClean || cwd === undefined || !suiteRunCovers(facts, checkId, claim) || replies === "unconfirmed" || replies === "disagreed" || aboutTheWholeSuite(claim.text)) return false;
  return facts.neededNewCode.has(checkId) && testsRunBy(plan, cwd, facts.changedTests).length > 0;
}
/**
 * Review 2160: a requirement about the project's existing tests, the suite, CI or regressions in other words than `isSuitePassRequirement` ("All existing tests continue to pass", "No regressions", "CI is green", "All tests are passing"),
 * or one about the existing behaviour as a whole ("Existing behaviour is unchanged"). New tests that could not load on the original code say nothing of those, so the `tests_ran` reading never proves one (a planner's passing suite check made them Proven after the change deleted
 * old tests). Such a row reads "checked, not proven" unless the run record or a measured test proves it.
 */
const WHOLE_SUITE_WORDS = /\b(?:all|existing|other|old|whole|full|entire|remaining)\s+(?:[\w-]+\s+){0,2}(?:tests?|specs?|suites?)\b|\b(?:tests?|specs?|suites?|ci|builds?)\b[^.;]{0,40}\b(?:pass(?:es|ed|ing)?|green|succeed\w*)\b|\bregress\w*|\bnothing\s+(?:else\s+)?(?:breaks?|broke)\b|\b(?:breaks?|broken|breaking)\b[^.;]{0,20}\b(?:existing|other|tests?)\b|\b(?:existing|other|current|previous)\s+behaviou?rs?\b|\bci\b/iu;
const aboutTheWholeSuite = (text: string): boolean => WHOLE_SUITE_WORDS.test(text);
/** Whether a run of the test suite is evidence for the claim at all: a requirement about the text of a file is not run by any test (reading the file is its proof), so a suite planned for its parent does not reach it. */
const suiteRunCovers = (facts: SuiteFacts, checkId: string, claim: PlanClaim): boolean => facts.checks.has(checkId) && !suiteSkips(claim);

/**
 * Rung 1: the input of the rule for a test Rovara wrote in its own change, read from the table's input and the test proof bound to this code. BINDING: TESTPROOF's measurement on the original code (`proof.items`, `proof.weakening`) is the
 * only thing that says a test failed there; a check's own pass proves nothing by itself. A check that could not run or was already failing is "not run" for the rule. Undefined when the rules are not live (`testRules` absent).
 */
/**
 * The plan's `checks.proves` as the table reads it: a run of the test suite planned for a requirement is evidence of every requirement under it too (`evaluate` gives the check to a claim through `inheritFrom` and
 * `suiteRunCovers`), so it carries the rule for each of them. Beta 1212 (fx-db-app, GET /version): the rule saw only the ids the plan named, so the parent read "nobody has reviewed Rovara's test yet" while its parts,
 * given the same unreviewed test by the table, read Proven. One rule for every row: a part is decided by the rule exactly as if the plan had named it.
 */
export function ruleCheckProves(plan: PlanDocument, suite: Pick<SuiteFacts, "checks">): Record<string, string[]> {
  const byId = new Map(flatClaims(plan.claims).map((claim) => [claim.id, claim]));
  const proves: Record<string, string[]> = {};
  for (const [checkId, claimIds] of Object.entries(plan.checks?.proves ?? {})) {
    const inherited = suite.checks.has(checkId) ? claimIds.flatMap((id) => flatClaims(byId.get(id)?.children ?? [])).filter((claim) => !suiteSkips(claim)).map((claim) => claim.id) : [];
    proves[checkId] = [...new Set([...claimIds, ...inherited])];
  }
  return proves;
}

/** `ruleCheckProves` from the plan alone (the suite runs are the plan's own): the checks the rule reads for each requirement, for a caller with no table input (the test review asks only these). */
export const planRuleCheckProves = (plan: PlanDocument): Record<string, string[]> => ruleCheckProves(plan, { checks: suiteRunsOf(plan) });

/** The rule's keep fields from the reading; `predictionWrong` only when it holds; `keepTagged` when the reading is the planner's keep tag (`keepTag`), so the rule does not put the words' veto back (P3, C3d). */
const keepFieldsOf = (reading: { keeps: boolean; predictionWrong: boolean }, keepTag = false): { keepsBehaviour: boolean; predictionWrong?: true; keepTagged?: true } =>
  ({ keepsBehaviour: reading.keeps, ...(reading.predictionWrong ? { predictionWrong: true as const } : {}), ...(reading.keeps && keepTag ? { keepTagged: true as const } : {}) });

/**
 * Whether pictures are the ONLY evidence the plan intends for a requirement: it says a person judges it from pictures (`noCheck` kind `appearance`) or a page check of its own proves it, AND no check of the plan names it directly
 * (`checks.proves`) and no test is linked to it (`provesTests`). A test the plan itself pointed at the requirement is intended evidence, so its own reading ("the test does not name what the requirement names") is never hidden
 * behind "no pictures"; a test that only inherits the requirement from a parent is not.
 */
export function judgedOnlyFromPictures(plan: Pick<PlanDocument, "noCheck" | "pageChecks" | "checks" | "provesTests">, claimId: string): boolean {
  const pictures = plan.noCheck?.[claimId]?.kind === "appearance" || (plan.pageChecks ?? []).some((check) => check.proves.includes(claimId)) || planPageMeasuresOf(plan).some((check) => check.proves.includes(claimId));
  if (!pictures) return false;
  const namedByACheck = Object.values(plan.checks?.proves ?? {}).some((claimIds) => claimIds.includes(claimId));
  return !namedByACheck && (plan.provesTests?.[claimId] ?? []).length === 0;
}

/** The requirements whose own page check read Proven: failed before, passes now (the only page verdict that proves; `candidate_not_run`, `base_not_run`, `passes_without_change`, `negative_only` and the rest never count). */
export const pageProvenClaimIdsOf = (verdicts: readonly PageCheckProofVerdict[] | undefined, measures?: readonly PageMeasureProofVerdict[]): ReadonlySet<string> =>
  new Set([...(verdicts ?? []), ...(measures ?? [])].filter((verdict) => verdict.result === "proven" && verdict.reason === "failed_before_passes_now").map((verdict) => verdict.claimId));

/** `keepPlan`: the plan whose rows' keep reading the claims carry (default the plan itself; `ruleVerdictsOf` passes the plan without its kind tags for the words' second reading). */
/**
 * DEEP-CHECK-1220 Issue 2d (owner 12-20): the rows the planner tagged placement AND the independent kind review read as placement (`confirmedKindOf`, owner D3). Only these are judged by the change's file list: a tag the reviewer did
 * not confirm (or disputed) keeps the row's other reading, so a behaviour row tagged placement is never Proven by a file being in the change.
 */
function confirmedPlacementIdsOf(input: Pick<ProofTableInput, "plan" | "testRules">): ReadonlySet<string> {
  const reviewed = reviewedKindsOf(input.testRules?.reviews);
  return new Set(flatClaims(input.plan.claims).filter((claim) => tagOf(claim) === "placement" && confirmedKindOf(claim, reviewed) === "placement").map((claim) => claim.id));
}
/** A path written from the workspace root: `repo/<name>/<path>`, where the name is the project's own name for the repository, which is also what the change's file list calls it (`repository`). */
const WORKSPACE_PATH = /^repo\/([^/]+)\/(.+)$/u;
/**
 * Whether the change's file list shows the file a path names as added, and nothing else of it. A workspace path is looked up as it is written and, in the repository it names only, from that repository's root. Any doubt is "no": a file edited or
 * removed under either reading, another repository's file, or a repository that has a `repo/<name>/` folder of its own in the change. Used only to hold a parent (`placementContradicted`), never as a proof.
 */
function shownAdded(path: string, states: NonNullable<ProofTableInput["changeFileStates"]>): boolean {
  const files = states.map((file) => ({ repository: file.repository.split("/").pop(), path: normalFolder(file.path), state: file.state }));
  const written = files.filter((file) => file.path === path);
  const [, name, inside] = WORKSPACE_PATH.exec(path) ?? [];
  const inRepository = name === undefined ? [] : files.filter((file) => file.repository === name && file.path === inside);
  const found = [...written, ...inRepository];
  if (found.length === 0 || found.some((file) => file.state !== "added")) return false;
  return written.length > 0 || !files.some((file) => file.path.startsWith(`repo/${name!}/`));
}
/** Words that say the file was there before: a file the list shows as added contradicts them. */
const EXISTING_FILE = /\bexisting\s+(?:[\w-]+\s+){0,2}(?:files?|modules?)\b/iu;
/**
 * DEEP-CHECK-PROOF-DROP-1224 F2 (review of #2334, B): the change's file list says a detail read as a placement is wrong: a file its words name was only edited, was removed, or is not in the change. Such a row decides its parent, as a
 * disputed one does. A list that is not known and words that name no path say nothing either way. This never proves anything: a file being added does not show that the code the row names is in it.
 */
function placementContradicted(claim: PlanClaim, states: ProofTableInput["changeFileStates"]): boolean {
  if (states === undefined) return false;
  const paths = placementPathsOf(claim.text);
  // Paths the reader leaves out (a sixth one, or one that climbs with `../`) were never looked up, so nothing says the list holds them: the row decides.
  if (paths.length >= PLACEMENT_PATHS_MAX || /(?<![\w.])\.\.\//u.test(claim.text)) return true;
  return paths.some((path) => !shownAdded(path, states) || EXISTING_FILE.test(claim.text));
}
/** The placement rule's input (`placementProofOf`): the confirmed placement rows and the change's file list by exact path (undefined when the complete list is not known). Undefined when the plan has no confirmed placement row. */
function placementInputOf(input: ProofTableInput): PlacementInput | undefined {
  const placed = confirmedPlacementIdsOf(input);
  if (placed.size === 0) return undefined;
  const claims = flatClaims(input.plan.claims).filter((claim) => placed.has(claim.id)).map((claim) => ({ claimId: claim.id, text: claim.text }));
  return { claims, changedFiles: changedFilesOf(input) };
}
/** The change's file list by exact path; undefined when the complete list is not known. */
function changedFilesOf(input: Pick<ProofTableInput, "changeFileStates">): ReadonlyMap<string, PlacementFileState> | undefined {
  if (input.changeFileStates === undefined) return undefined;
  const changedFiles = new Map<string, PlacementFileState>();
  // A path two repositories both hold reads as the weaker state (removed, then edited, then added), so it is never better than either.
  const rank: Readonly<Record<PlacementFileState, number>> = { removed: 0, edited: 1, added: 2 };
  for (const file of input.changeFileStates) {
    const path = normalFolder(file.path);
    const was = changedFiles.get(path);
    if (was === undefined || rank[file.state] < rank[was]) changedFiles.set(path, file.state);
  }
  return changedFiles;
}

export function testRequirementInputOf(input: ProofTableInput, proof: TestProof | undefined, keepPlan: PlanDocument = input.plan): TestRequirementInput | undefined {
  // FAIL CLOSED: a proof written under the rules (stamped) with no kept review (not asked yet, or it could not be kept) has the rules live with nothing reviewed: a requirement a Rovara-written test carries reads "review pending",
  // never Proven. Only a proof with no stamp (verified before the rules) keeps the old reading.
  const stamped = proof?.proofRules !== undefined && proof.proofRules >= REVIEW_RULES_SINCE;
  const rules = input.testRules ?? (stamped ? { reviews: {}, testSources: [], changedSources: [] } satisfies ProofTestRules : undefined);
  if (rules === undefined) return undefined;
  const recorded = input.recordedCheckIds;
  const matching = proof !== undefined && proofMatchesRecorded(proof, recorded);
  const sourced = new Set(rules.testSources.map((file) => file.path));
  const checkProves = ruleCheckProves(input.plan, suiteFactsOf(input, proof));
  const passedOnOld = checksWith(proofItemsOf(proof, recorded), recorded, "does_not_prove", new Set(["passed_on_old"]));
  const failedOnOld = failedOnOldChecksOf(proofItemsOf(proof, recorded), recorded);
  // Issue 8a: the requirements a page check of their OWN proved on Rovara's run (each verdict is for a requirement the check's `proves` names; a parent or child of it gets nothing here).
  const pageProven = pageProvenClaimIdsOf(input.pageChecks, input.pageMeasures);
  // DEEP-CHECK-1220 Issue 2d: a placement row the kind review confirmed is judged by the change's file list (`placementInputOf`), not by a test a parent's check carries (beta 12-20: 3.1 was read by the review of its parent's test). A check the
  // plan names for the row ITSELF still speaks (the weakest wins), so a failing or unreviewed test linked to it keeps it from Proven (and the plan check sends that mapping back).
  const directlyLinked = new Set(Object.values(input.plan.checks?.proves ?? {}).flat());
  const placed = new Set([...confirmedPlacementIdsOf(input)].filter((id) => !directlyLinked.has(id)));
  return {
    claims: flatClaims(input.plan.claims).map((claim) => {
      const sentence = input.plan.proofInWords?.[claim.id];
      return { claimId: claim.id, text: claim.text, visual: screenRuleApplies(claim.text, sentence, input.testRules?.testSources ?? []), ...(judgedOnlyFromPictures(input.plan, claim.id) ? { judgedFromPictures: true } : {}), ...(pageProven.has(claim.id) ? { pageProven: true } : {}), refusal: isRefusalRequirement(claim.text, sentence), process: isRunRecordRequirement(claim.text) || placed.has(claim.id), ...keepFieldsOf(keepReadingOf(keepPlan, checkProves, claim.id, passedOnOld, failedOnOld), tagOf(flatClaims(keepPlan.claims).find((entry) => entry.id === claim.id)) === "keep") };
    }),
    checkProves,
    checkResults: input.checkResults.map((result) => ({ checkId: result.checkId, status: result.couldNotRun === true || failedBeforeTheChange(result) ? "UNKNOWN" as const : result.status })),
    proofItems: (matching ? proof.items : []).flatMap((item) => { const checkId = checkIdOfProofItem(item.checkId, recorded); return checkId === undefined ? [] : [{ checkId, verdict: item.verdict, reason: item.reason, granularity: item.granularity, ...(item.test === undefined ? {} : { test: item.test }) }]; }),
    ...(input.plan.provesTests === undefined ? {} : { testLinks: input.plan.provesTests }),
    weakening: (matching ? proof.weakening ?? [] : []).flatMap((entry) => { const checkId = checkIdOfProofItem(entry.checkId, recorded); return checkId === undefined ? [] : [{ checkId, skippedBefore: entry.skippedBefore, skippedAfter: entry.skippedAfter, absentOnNewCount: entry.absentOnNewCount }]; }),
    changedTests: [...rules.testSources, ...(input.changedTestFiles ?? []).filter((file) => !sourced.has(file.path)).map((file) => ({ path: file.path, source: "" }))],
    changedSources: rules.changedSources,
    ...(input.checkTestFiles === undefined ? {} : { checkTestFiles: input.checkTestFiles }),
    ...(input.checksWithNoTests === undefined ? {} : { checksWithNoTests: input.checksWithNoTests }),
    doubtedChecks: input.doubtedChecks, doubtedFor: input.doubtedFor,
    checksWithOwnTests: input.checksWithOwnTests, checksWithNewTests: input.checksWithNewTests,
    reviews: rules.reviews,
    ...(input.testRules === undefined ? { reviewPending: true } : {}),
    ...(input.noPictures === true ? { noPictures: true } : {}),
    // Batch P (P2, C3b): the control runs, under the plan's check ids (read only for a requirement to keep).
    ...(matching && proof.controlRuns !== undefined ? { controlRuns: testRequirementControlRunsOf(proof.controlRuns, (checkId) => checkIdOfProofItem(checkId, recorded)) } : {}),
  };
}

/** The one rule's verdict (`requirementProofOf`, the weakest evidence wins) per requirement that evidence of a kind it judges is linked to (rung 1: a test in the change, a scenario; rung 2: a signed-out page check); none when no kind is live. */
export function ruleVerdictsOf(input: ProofTableInput, proof: TestProof | undefined): ReadonlyMap<string, RequirementProofVerdict> {
  const read = ruleVerdictsRead(input, proof);
  const filled = withMissingChecks(proof, input.recordedCheckIds);
  if (filled === undefined) return read;
  const whole = ruleVerdictsRead(input, filled);
  return new Map([...read].map(([claimId, verdict]) => { const other = whole.get(claimId); return [claimId, verdict.result === "proven" && other !== undefined && other.result !== "proven" ? other : verdict] as const; }));
}

/**
 * A proof that says something of some recorded checks and nothing of the others, with the others as not checked; undefined for any other proof. The rule ignores such a proof WHOLE, so a bad result it holds went unseen and a requirement could
 * read Proven beside it: it is Proven only where the filled reading proves it too. The filled reading alone would make rows Proven that never were, so it only ever lowers. A proof whose items are all of checks that run no test hides nothing.
 */
function withMissingChecks(proof: TestProof | undefined, recorded: readonly string[] | undefined): TestProof | undefined {
  if (proof === undefined || recorded === undefined || proof.items.every((item) => item.verdict === "not_applicable") || proofMatchesRecorded(proof, recorded)) return undefined;
  const named = new Set(proof.items.map((item) => item.checkId));
  const missing = recorded.map((_, index) => `readiness:${String(index)}`).filter((checkId) => !named.has(checkId));
  return { ...proof, items: [...proof.items, ...missing.map((checkId) => ({ checkId, label: checkId, granularity: "check" as const, verdict: "not_checked" as const, reason: "infrastructure" as const }))] };
}

function ruleVerdictsRead(input: ProofTableInput, proof: TestProof | undefined): ReadonlyMap<string, RequirementProofVerdict> {
  const tagged = ruleVerdictsWith(input, proof, input.plan);
  if (!flatClaims(input.plan.claims).some((claim) => tagOf(claim) !== undefined)) return tagged;
  // Batch B2, review 1216: a requirement to keep and one of new behaviour are proven by OPPOSITE measurements (a test that passed on the unchanged code, or one that failed there), so no single keep reading is the stricter one for
  // every measurement (a check read per test can hold both). The rule therefore reads a tagged plan twice, with the tags' keep reading and with the words' alone.
  // P3 (owner D3): the tags' reading stands alone where the independent reviewer read the requirement as the planner tagged it (`confirmedKindOf`); anywhere else a requirement is Proven only where BOTH readings prove it, so a tag the
  // reviewer did not confirm never makes a row Proven that the words would not. Both readings rest on the same measurement and the same review: a confirmed kind only picks which measured fact proves the row.
  const words = ruleVerdictsWith(input, proof, withoutKinds(input.plan));
  const reviewed = reviewedKindsOf(input.testRules?.reviews);
  const byId = new Map(flatClaims(input.plan.claims).map((claim) => [claim.id, claim]));
  return new Map([...tagged].map(([claimId, verdict]) => {
    const other = words.get(claimId);
    const claim = byId.get(claimId);
    const confirmed = claim !== undefined && confirmedKindOf(claim, reviewed) !== undefined;
    return [claimId, verdict.result === "proven" && other !== undefined && other.result !== "proven" && !confirmed ? other : verdict] as const;
  }));
}

/** The plan with no kind tags: the words' reading of every row. */
const withoutKinds = (plan: PlanDocument): PlanDocument => {
  const strip = (claims: readonly PlanClaim[]): PlanClaim[] => claims.map((claim) => {
    const rest: PlanClaim = { ...claim };
    delete rest.kind;
    delete rest.kindReason;
    return { ...rest, ...(claim.children === undefined ? {} : { children: strip(claim.children) }) };
  });
  return { ...plan, claims: strip(plan.claims) };
};

/** Rung 3's verdicts, and (BVW2) the plan's signed-in measure checks', which are the same `signed_in` kind with their own reasons: the rule's `signedIn` input (an empty list when there are none). */
function signedInRuleInputOf(input: Pick<ProofTableInput, "signedIn" | "signedInMeasures">): Array<{ claimId: string; result: SignedInRequirementVerdict["result"]; reason: SignedInRequirementVerdict["reason"] | SignedInMeasureRequirementVerdict["reason"]; signIn: SignInMark | undefined }> {
  return [...(input.signedIn ?? []), ...(input.signedInMeasures ?? [])].map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, signIn: verdict.signIn }));
}

function ruleVerdictsWith(input: ProofTableInput, proof: TestProof | undefined, keepPlan: PlanDocument): ReadonlyMap<string, RequirementProofVerdict> {
  const tests = testRequirementInputOf(input, proof, keepPlan);
  // Rung 2: the plan's signed-out page checks are evidence of the `page` kind of the same rule, ranked by the same weakest-wins order; with no test rules live they are the only kind it judges.
  // BV4: the plan's measure checks are signed-out browser checks too: the same `page` kind, with their own reasons.
  const pageVerdicts = [...(input.pageChecks ?? []), ...(input.pageMeasures ?? [])];
  const pages = pageVerdicts.length === 0 ? undefined : pageVerdicts.map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason }));
  // Rung 3: the plan's signed-in checks are evidence of the `signed_in` kind of the same rule, ranked by the same weakest-wins order.
  const signedIn = signedInRuleInputOf(input);
  // AI behaviour checks: evidence of the `prompt` kind of the same rule.
  const prompts = input.promptChecks?.map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason }));
  // A requirement that asks for a process, or says only that the tests pass, is judged by the run record alone (`runRecordProofOf`): the rule's one kind that can show it.
  const runs = runRecordClaimsOf(input, proof);
  // DEEP-CHECK-1220 Issue 2d: confirmed placement rows, read from the change's file list (`placement-proof.ts`).
  const placements = placementInputOf(input);
  if (tests === undefined && runs.length === 0 && placements === undefined && ![pages, signedIn, prompts].some((list) => (list?.length ?? 0) > 0)) return new Map();
  return new Map(requirementProofOf({ ...(tests === undefined ? {} : { tests }), ...(runs.length === 0 ? {} : { runs }), ...(placements === undefined ? {} : { placements }), ...(input.testRules?.scenarios === undefined ? {} : { scenarios: input.testRules.scenarios }), ...(pages === undefined || pages.length === 0 ? {} : { pages }), ...(signedIn === undefined || signedIn.length === 0 ? {} : { signedIn }), ...((prompts ?? []).length === 0 ? {} : { prompts }) }).map((verdict) => [verdict.claimId, verdict] as const));
}

/** Results from weakest to strongest: a requirement is never better than the weakest reading of it (the table's own, the rule's). */
const WEAKEST_FIRST: readonly ProofResult[] = ["failed", "not_tested", "partly_tested", "passed", "proven"];
const weakerOf = (left: ProofResult, right: ProofResult): ProofResult => (WEAKEST_FIRST.indexOf(left) <= WEAKEST_FIRST.indexOf(right) ? left : right);
/** The rule's reading as a table result: only a reviewed test that failed on the original code and passes now is proven; a failure fails; every other reading is "checked, not proven" (it never reads as tested and clean). */
const resultOfRule = (verdict: Pick<RequirementProofVerdict, "result">): ProofResult => (verdict.result === "proven" ? "proven" : verdict.result === "failed" ? "failed" : "passed");
/**
 * What a row shows of the rule: its own reading, unless the rule did not hold the requirement back itself and a part did, then the weakest part's (a failure, then checked-not-proven, then could-not-check), so a parent says the part's reason
 * and never the generic "it passed, but nothing shows it would fail".
 */
const WEAKEST_RULE_FIRST: readonly RequirementProofVerdict["result"][] = ["failed", "checked_not_proven", "could_not_check"];
function shownRuleVerdict(own: ProofRuleVerdict | undefined, parts: ReadonlyArray<{ claimId: string; verdict: ProofRuleVerdict | undefined }>): ProofRuleVerdict | undefined {
  if (own !== undefined && own.result !== "proven") return own;
  const part = WEAKEST_RULE_FIRST.flatMap((result) => parts.filter((entry) => entry.verdict?.result === result))[0];
  // Issue 8c: the row names the part that holds it back, so a row whose own evidence passed (a proven page check) never reads as if that evidence failed.
  return part?.verdict === undefined ? own : { ...part.verdict, words: heldByPartWords(part.claimId, part.verdict.words) };
}

/** The part's words with the part named: "Not proven: in part 1.1, the test does not name what the requirement names". */
export function heldByPartWords(partId: string, words: string): string {
  const label = /^(Not proven|Couldn't check|Failed): /u.exec(words);
  const rest = label === null ? words : words.slice(label[0].length);
  // A part that was itself held back by one of ITS parts already names the deepest one: kept as it is.
  if (/^in part /iu.test(rest)) return words;
  if (label === null) return `In part ${partId}: ${words}`;
  // A plain leading word reads lower case after the comma; a name ("Rovara") keeps its capital.
  const lead = /^(?:The|A|An|This|That|No|It|Its|One|Every|Some|Nothing)\b/u.test(rest) ? `${rest.charAt(0).toLowerCase()}${rest.slice(1)}` : rest;
  return `${label[1]}: in part ${partId}, ${lead}`;
}

/** The scenarios the plan says prove this requirement (or one under it), as evidence of the requirement. */
function scenarioEvidenceOf(scenarioProves: Readonly<Record<string, readonly string[]>>, covered: ReadonlySet<string>, stateOf: (scenarioId: string) => CheckState, titleOf: (scenarioId: string) => string): ProofEvidence[] {
  return Object.entries(scenarioProves).filter(([, ids]) => ids.some((id) => covered.has(id))).map(([scenarioId]) => ({ kind: "scenario" as const, label: oneLine(titleOf(scenarioId), LABEL_MAX), state: stateOf(scenarioId) }));
}

/** The rule's verdict as the row keeps it (its fixed words, the kinds that proved it, whether the test simulates the sign-in). */
/** A requirement the plan's permission split names (a sign-in rule or a server refusal): only these may read "sign-in simulated". */
const isPermissionClaim = (plan: Parameters<typeof permissionKindOf>[0], claim: Parameters<typeof permissionKindOf>[1]): boolean => permissionKindOf(plan, claim) !== undefined || isServerRefusalClaim(claim);

function ruleVerdictOf(ruled: RequirementProofVerdict | undefined, claimText: string, scenarioSignedIn: boolean, permissionClaim: boolean): ProofRuleVerdict | undefined {
  if (ruled === undefined) return undefined;
  return { result: ruled.result, reason: ruled.reason, kind: ruled.kind, provenBy: ruled.provenBy, words: requirementProofWords(ruled), ...(ruled.review === undefined ? {} : { review: ruled.review }), simulatedSignIn: permissionClaim && simulatesSignIn(claimText), ...(scenarioSignedIn ? { scenarioSignedIn: true } : {}), ...(ruled.signIn === undefined ? {} : { signIn: ruled.signIn }), ...(ruled.paths === undefined ? {} : { paths: ruled.paths }) };
}

/** The verdicts of the parts that held a requirement back, only when they did (the row then says the part's reason). */
const partVerdictsOf = (heldBack: boolean, verdicts: ReadonlyArray<{ claimId: string; verdict: ProofRuleVerdict | undefined }>): ReadonlyArray<{ claimId: string; verdict: ProofRuleVerdict | undefined }> => (heldBack ? verdicts : []);

/** The table's reading under the rule: never better than the rule's own reading of the requirement. */
const underRuleOf = (older: ProofResult, ruled: RequirementProofVerdict | undefined): ProofResult => (ruled === undefined ? older : weakerOf(older, resultOfRule(ruled)));

/** A requirement is never better than its weakest part (Fable 1213 A2): with a part that is not proven, "proven" reads "passed". */
const notBetterThanPartsOf = (result: ProofResult, parts: ReadonlyArray<{ result: ProofResult }>): ProofResult => (result === "proven" && parts.some((part) => part.result !== "proven") ? "passed" : result);

/**
 * One check's caveats as notes, and whether the check may be set aside (it could not run, or a fake- or AI-answered check failed): a failed check with a `made_by_rovara` dependency is a failed fake, found here. `countedNotes` are the
 * notes for when the check is NOT set aside after all (nothing else proved the requirement): a failed fake then counts, so its note never says "does not count".
 */
function caveatReadingOf(input: Pick<ProofTableInput, "checkCaveats" | "checkDependencies">, checkId: string, state: CheckState): { notes: string[]; countedNotes: string[]; setAside: boolean } {
  const fakeFailed = state === "failed" && input.checkDependencies?.get(checkId)?.some((dependency) => dependency.trust === "made_by_rovara") === true;
  const caveats: CheckCaveat[] = [...(input.checkCaveats?.get(checkId) ?? []), ...(fakeFailed ? [{ kind: "fake" as const, failed: true }] : [])];
  return { notes: caveatNotes(caveats), countedNotes: caveatNotes(caveats.map((caveat) => ({ ...caveat, failed: undefined }))), setAside: state !== "passed" && caveats.some((caveat) => caveatSetsAside(caveat, state)) };
}

/** Puts the set-aside checks where they belong: kept aside (only their notes), or back as evidence with the notes of a check that counts. */
function settleSetAside(asides: ReadonlyArray<{ evidence: ProofEvidence; notes: string[]; countedNotes: string[] }>, keptAside: boolean, into: { evidence: ProofEvidence[]; notes: string[] }): void {
  for (const aside of asides) {
    into.notes.push(...(keptAside ? aside.notes : aside.countedNotes));
    if (!keptAside) into.evidence.push(aside.evidence);
  }
}

/**
 * Whether the evidence that was NOT set aside proves the requirement on its own: some of it proves, none of it failed, and the rule (when it judged the requirement) says Proven. Only then do checks set aside for a caveat stay aside
 * (owner 2026-12-13: a check that could not run, or a fake-answered failure, never lowers a requirement a REAL test proved). Anything less, and they count as they always did: a failed fake fails, a check that did not run is "couldn't check".
 */
const provenWithoutSetAside = (evidence: readonly ProofEvidence[], ruled: RequirementProofVerdict | undefined): boolean =>
  evidence.some((item) => item.state === "proven") && !evidence.some((item) => item.state === "failed") && (ruled === undefined || ruled.result === "proven");

const notesField = (notes: string[] | undefined): { notes?: string[] } => (notes === undefined ? {} : { notes });

/** The row's notes: the caveats of its checks and the page or signed-in checks the rule set aside, distinct, at most `PROOF_NOTES_MAX`; undefined when none. */
function rowNotesOf(caveatNotesOfChecks: readonly string[], ruled: RequirementProofVerdict | undefined): string[] | undefined {
  const all = [...new Set([...(ruled?.couldNotRun ?? []).map((entry) => entry.note), ...caveatNotesOfChecks, ...(ruled?.matchedByReviewer === true ? [proofNote("matched_by_reviewer")] : [])])].slice(0, PROOF_NOTES_MAX);
  return all.length === 0 ? undefined : all;
}

/** The row's `designSections` member: only when some section names the requirement. */
const designSectionsField = (sections: readonly string[] | undefined): { designSections?: string[] } => (sections === undefined || sections.length === 0 ? {} : { designSections: [...sections] });

/** The requirement's entry in "what wasn't tested": none for a requirement that was tested. */
function claimGapOf(id: string, text: string, result: ProofResult, reason: string): NotTestedItem | undefined {
  return result === "not_tested" || result === "partly_tested" ? { kind: "claim", id, text, reason } : undefined;
}

/** P2 (C3b/C3c), moved out of `buildProofTable` for its size: the checks that passed on the unchanged code, and those a trusted control run shows a requirement to keep by (passed in C and in H). */
function keptBeforeOf(proof: TestProof | undefined, recorded: readonly string[] | undefined, passedBefore: ReadonlySet<string>): ReadonlySet<string> {
  const runs = proof !== undefined && proofMatchesRecorded(proof, recorded) ? testRequirementControlRunsOf(proof.controlRuns, (checkId) => checkIdOfProofItem(checkId, recorded)) : [];
  return new Set([...passedBefore, ...controlKeptChecksOf(runs)]);
}

/** Whether the change added this file, from the complete list only; a path that several repositories have must be new in each. */
const isAddedFile = (path: string, states: ProofTableInput["changeFileStates"]): boolean => {
  const found = (states ?? []).filter((state) => state.path === path);
  return found.length > 0 && found.every((state) => state.state === "added");
};
/**
 * The checks whose two runs were both read, and whether they MEASURED a test of the change: the check's own command passed on the old code with its old tests, none of them fails now, no fewer are skipped, and more tests pass now than did.
 * Every such run of a check must say so. A run that could not be read, or of another command, says nothing. It is no measurement of the change's tests where the skips were not compared, or where the change edits a file that sets up which
 * tests run (a wider `include`): the tests that are more may then be old ones.
 */
function moreTestsPassOf(input: ProofTableInput): Map<string, boolean> {
  const bound = boundTestProof(input.testProof, input.candidateDigest);
  const proof = bound !== undefined && proofMatchesRecorded(bound, input.recordedCheckIds) ? bound : undefined;
  const idOf = (checkId: string): string | undefined => checkIdOfProofItem(checkId, input.recordedCheckIds);
  const skips = new Map((proof?.weakening ?? []).flatMap((entry) => { const checkId = idOf(entry.checkId); return checkId === undefined ? [] : [[checkId, entry.skippedAfter >= entry.skippedBefore] as const]; }));
  const setUpChanged = input.changeFileList?.some(({ path }) => SUITE_SETUP_FILE.test(path) || SUITE_HELPER_FILE.test(path) || isTestConfigPath(path)) !== false;
  const found = new Map<string, boolean>();
  for (const run of proof?.controlRuns ?? []) {
    const checkId = idOf(run.checkId);
    if (checkId === undefined || run.tests !== "read" || run.command !== "check") continue;
    found.set(checkId, found.get(checkId) !== false && run.after === "passed" && run.controlFailedCount === 0 && run.regressedCount === 0 && skips.get(checkId) === true && !setUpChanged && run.headPassedCount > run.controlPassedCount);
  }
  return found;
}

/** The input with the reviews that count for the check they are kept under, and the changed test files each check ran. Decided once, from the whole plan, before any table is built. */
function withCheckScope(input: ProofTableInput): ProofTableInput {
  const rules = input.testRules;
  if (rules === undefined) return input;
  const doubts = doubtsOfInput(input);
  const scope = checkScopeOf({ ...input, doubtedCheckIds: doubts.map((doubt) => doubt.checkId) });
  const repositoryOf = new Map((input.changedTestFiles ?? []).map((file) => [file.path, file.repository]));
  const sources = rules.testSources.map((file) => ({ repository: repositoryOf.get(file.path), path: file.path, text: file.source }));
  const files = [...sources, ...(input.changedTestFiles ?? []).filter((file) => !rules.testSources.some((source) => source.path === file.path)).map((file) => ({ repository: file.repository, path: file.path }))];
  const ranBy = [...new Set([...scope.checks.keys(), ...Object.keys(input.plan.checks?.proves ?? {})])].map((checkId) => [checkId, testFilesOfCheck(scope, checkId, files)?.map((file) => file.path)] as const);
  return {
    ...input, testRules: { ...rules, reviews: answersThatCount(rules.reviews, scope, sources) },
    checkTestFiles: Object.fromEntries(ranBy.flatMap(([checkId, own]) => (own === undefined ? [] : [[checkId, own]]))),
    // With no test text at all there is nothing a check's own files could be told from.
    ...(sources.length === 0 ? {} : { checksWithNoTests: ranBy.filter(([, own]) => (own ?? []).length === 0).map(([checkId]) => checkId) }),
    doubtedChecks: [...scope.doubted], doubtedFor: Object.fromEntries([...scope.doubted].map((checkId) => [checkId, claimsDoubted(input.plan, doubts.filter((doubt) => doubt.checkId === checkId))])),
    checksWithOwnTests: checksRunningSomeOf(scope, files), checksWithNewTests: checksRunningNewTests(scope, files, (file) => isAddedFile(file.path, input.changeFileStates), moreTestsPassOf(input), new Set(input.checkResults.flatMap((result) => (result.status === "PASS" && (result.testsRan ?? 0) > 0 ? [result.checkId] : [])))),
  };
}

export function buildProofTable(input: ProofTableInput): ProofTable {
  const scoped = withCheckScope(input);
  const { rows, notTested } = reviewedTableOf(scoped);
  return { rows, notTested, ...(scoped.checksWithNoTests === undefined || scoped.checksWithNoTests.length === 0 ? {} : { nothingToReview: scoped.checksWithNoTests }) };
}

/** The tables without a set of checks, each built once (`settleDoubts` asks for the same set for most rows); none where no doubt is decided. */
function tablesWithout(input: ProofTableInput, settles: boolean): ((checkIds: ReadonlySet<string>) => ReviewedTable) | undefined {
  if (!settles) return undefined;
  const built = new Map<string, ReviewedTable>();
  return (checkIds) => {
    const key = JSON.stringify([...checkIds].sort());
    const table = built.get(key) ?? reviewedTableOf(withoutChecks(input, checkIds), false);
    built.set(key, table);
    return table;
  };
}

/**
 * The table, and which requirements a reviewed proof of their own proves. `settles` false (a table built without some doubted checks, to decide those checks' doubts): the doubts of the checks left are not decided in it. They hold other rows,
 * never the row it is built for, and deciding them there would build a table for every order the doubts can be taken in.
 */
function reviewedTableOf(input: ProofTableInput, settles = true): ProofTable & ReviewedTable {
  const { plan } = input;
  const proof = boundTestProof(input.testProof, input.candidateDigest);
  const proposed = plan.checks?.proposed ?? [];
  const proves = plan.checks?.proves ?? {};
  const labelOfCheck = new Map<string, string>();
  for (const result of input.checkResults) if (result.label !== undefined) labelOfCheck.set(result.checkId, result.label);
  for (const check of proposed) labelOfCheck.set(check.id, check.label);
  const resultOf = new Map(input.checkResults.map((result) => [result.checkId, result]));
  // A failure that was already there before the change is no verdict on the change: it is "not checked", like a command that could not run (the requirement it covers is not proven, never failed).
  const stateOfCheck = (checkId: string): CheckState => checkStateOfResult(resultOf.get(checkId));
  const provesChange = checksWith(proofItemsOf(proof, input.recordedCheckIds), input.recordedCheckIds, "proves_change");
  // For a requirement to keep, the test proof's measurement that a check also passed on the unchanged code is the proof (`keepsBehaviour`).
  const passedBefore = checksWith(proofItemsOf(proof, input.recordedCheckIds), input.recordedCheckIds, "does_not_prove", new Set(["passed_on_old"]));
  // Batch P (P2, C3b/C3c): a check a trusted control run shows a requirement to keep by (passed in C and in H) is one that passed on the unchanged code too; it proves only a requirement the rule PROVED to keep (`reviewedKeep`, after the review).
  const keptBefore = keptBeforeOf(proof, input.recordedCheckIds, passedBefore);
  const failedBefore = failedOnOldChecksOf(proofItemsOf(proof, input.recordedCheckIds), input.recordedCheckIds);
  const replyStatuses = mappedReplyStatuses(proof, input);
  const checkOrder = [...new Set([...proposed.map((check) => check.id), ...Object.keys(proves)])];
  const suite = suiteFactsOf(input, proof);
  const ruleProves = ruleCheckProves(plan, suite);
  // Rung 1: with the rules live, a requirement a Rovara-written test carries is decided by `testRequirementProofOf` (the weakest of it and the older reading wins), and one that is not Proven stops its parents from being Proven.
  const ruleVerdicts = ruleVerdictsOf(input, proof);
  // A requirement the rule kept from Proven, with the reading that kept it: its own, or the weakest of its parts'. A parent held back by a part says the part's reason, never the generic "it passed, but nothing shows...".
  const weakenedClaims = new Map<string, ProofRuleVerdict>();

  const rowOfScenario = new Map(input.scenarioRows.map((row) => [row.scenarioId, row]));
  const scenarioProves = plan.scenarioProves ?? {};
  const scenarioState = (scenarioId: string): CheckState => {
    const row = rowOfScenario.get(scenarioId);
    return row === undefined ? "not_checked" : row.status === "PASSED" ? "passed" : row.status === "FAILED" ? "failed" : "not_checked";
  };
  const titleOfScenario = (scenarioId: string) => rowOfScenario.get(scenarioId)?.title ?? scenarioId.replace(/[-_]+/gu, " ");

  const wholeSuiteRuns = wholeSuiteRunsOf(plan);
  const staticOnly = staticOnlyClaimIds(plan, input.docsOnly === true);
  // The plan's checks that only read files (`grep`, `cat`, `test`) a changed document: the evidence a change with no runtime behaviour is proven by. A check the plan does not list (no command known) is never taken for a reader, and
  // without the host's list of changed documents none is (a check could be reading a file the change never touched).
  // Reading proves only a check that fails without the change: the plan said it does (`expectOnBase: "fail"`) AND the plan's dry run recorded it failing on the unchanged code (no record: not proven). A reader that also passes there is no proof of the change.
  const { failsWithoutChange, passesWithoutChange } = baseRulesOf(plan, input.checkBaseRuns);
  // A check whose file or text the reader rule cannot see (a hand-written shell script given them as its arguments, an empty argument) is never proof by reading, whatever it predicted.
  const readingProofs = proposed.filter((check) => failsWithoutChange(check.id) && !readerArgumentsUnchecked(check.command));
  const readers = new Set(readingProofs.filter((check) => readsChangedDocument(check.command, input.changedDocuments ?? [])).map((check) => check.id));
  // A reader carries a requirement's proof only when it reads a changed document THE REQUIREMENT NAMES (its own words, else those of the nearest requirement above it that names one; never a quoted text): a failing CHANGELOG
  // check never proves "README.md ends with ...". No document named: no reader.
  const textOfClaim = new Map(flatClaims(plan.claims).map((claim) => [claim.id, claim.text]));
  const namedDocumentsOf = (claim: PlanClaim, ancestors: readonly string[]): string[] => documentsNamedBy([claim.text, ...[...ancestors].reverse().map((id) => textOfClaim.get(id) ?? "")], input.changedDocuments ?? []);
  const readersOf = (claim: PlanClaim, ancestors: readonly string[]): ReadonlySet<string> => {
    const named = namedDocumentsOf(claim, ancestors);
    // By name only: a check over a folder (`grep -r ... .`, `rg ... docs/`) may pass beside the proof, never carry it.
    return new Set(readingProofs.filter((check) => readers.has(check.id) && commandReadsDocument(check.command, named, input.changedDocuments ?? [])).map((check) => check.id));
  };
  const contentOnly = input.docsOnly === true;
  const staticChecks = new Set(proposed.filter((check) => isStaticReaderCommand(check.command)).map((check) => check.id));
  const dropped = new Set(input.droppedCheckIds);
  const doubts = doubtsOfInput(input);
  // P3 (owner D3): what the independent reviewers read each requirement's kind as (test reviews and the kind review): a confirmed tag decides the row's rule, a disputed one keeps the strict rule.
  const reviews = input.testRules?.reviews;
  const reviewed = reviewedKindsOf(reviews);
  // P3 (owner D1): a doubt holds back check C's pass on this row when it reaches the row (`doubtReaches`) and, for a doubt that names claims, the reviewer of C for this requirement did not answer it; one typed `broken` is answered by C's own run (`brokenAnswered`).
  const doubtHoldsFor = (claimId: string, ancestors: readonly string[], covered: ReadonlySet<string>) => (checkId: string): boolean =>
    doubts.some((doubt) => doubt.checkId === checkId && doubtReaches(doubt, { claimId, ancestors, covered }) && !(doubt.claimIds !== undefined ? doubtAnsweredBy(reviews, checkId, claimId) : brokenAnswered(input, proof, doubt, { claimId, ancestors, covered })));
  const settledDoubts: SettledDoubts = { held: new Map(), aside: new Map() };
  const tableWithout = tablesWithout(input, settles && proofHidesNothing(input, proof));
  const boundInput: ProofTableInput = { ...input, testProof: proof };
  const reviewedOwn = new Set<string>();
  const rows: ProofRow[] = [];
  const notTested: NotTestedItem[] = [];
  // P3 (owner D3): a detail the reviewer confirmed (tag detail, reviewer detail) is one whatever its words; a disputed one never; an unconfirmed tagged row by its tag AND its words (Batch B2), an untagged row by its words alone.
  // A confirmed detail counts as a detail in the words' reading too, so `decidingByKind` (left out only when both readings leave it out) leaves it out.
  // Combine review: the safety floor (`detailSafetyFloor`) holds for a confirmed detail too, so an access, safety, permission or refusal row always decides.
  const confirmedDetail = (claim: PlanClaim): boolean => confirmedKindOf(claim, reviewed) === "detail" && detailSafetyFloor(claim);
  const wordsDetail = (claim: PlanClaim): boolean => confirmedDetail(claim) || isImplementationDetail(claim, contentOnly);
  // F2: a detail read as a placement that the change's file list contradicts decides its parent too (`placementContradicted`).
  const isDetail = (claim: PlanClaim): boolean => looserRuleWithReview(claim, "detail", isImplementationDetail(claim, contentOnly), reviewed) && detailSafetyFloor(claim)
    && !(detailReadAsPlacement(claim, reviewed) && placementContradicted(claim, input.changeFileStates));
  // A part is left out of its parent's decision only when the tags AND the words both leave it out: a part tagged behaviour beside word details never turns the words' "every part decides" (all parts details) into leaving the others out.
  const decidingOf = <T extends { child: PlanClaim }>(parts: readonly T[], ownProof: boolean): readonly T[] =>
    // F2 (delta review of #2334): a detail read as a placement leaves only a parent its OWN measured, reviewed proof decides. A parent read from its parts, or with no proof of its own, keeps it, as the disputed row it was.
    decidingByKind(parts, (claim) => isDetail(claim) && (ownProof || !detailReadAsPlacement(claim, reviewed)), wordsDetail, ownProof);
  // The rule proved the requirement itself (not from its parts).
  const ownProven = (claimId: string): boolean => ruleVerdicts.get(claimId)?.result === "proven";
  // A part left out of its parent's decision says so on its own row (computed leaves first, so the row is already there).
  const markDetails = (parts: ReadonlyArray<{ child: PlanClaim }>): void => {
    for (const { child } of parts) {
      const index = rows.findIndex((row) => row.claimId === child.id);
      const row = rows[index];
      if (row === undefined) continue;
      const notes = [...new Set([...(row.notes ?? []), proofNote("implementation_detail")])].slice(0, PROOF_NOTES_MAX);
      // The flag only where the row says so: a note cut for room leaves the row deciding (never a silent exemption).
      // F2 (review of #2334, C): a detail read as a placement leaves its parent's decision alone but no reviewer confirmed it as a detail, so it has no flag: not proven, it still asks for the merge tick.
      rows[index] = { ...row, notes, ...(notes.includes(proofNote("implementation_detail")) && !detailReadAsPlacement(child, reviewed) ? { implementationDetail: true as const } : {}) };
    }
  };

  // A requirement counted as "checked, not proven" says why in the row (the checks of the plan that passed for it; a project check whose command the plan does not list says nothing more).
  // The input of `evidenceProvesText` for one row (all but whether its text review passed).
  const textInputOf = (claim: PlanClaim, ancestors: readonly string[], evidence: readonly ProofEvidence[], checksUsed: readonly string[], childResults: ReadonlyArray<{ result: ProofResult }>) =>
    ({ contentOnly, evidence, checksUsed, readers: readersOf(claim, ancestors), staticChecks, proposed: readingProofs, childResults, reviewed });
  const whyNotProvenOf = (claim: PlanClaim, ancestors: readonly string[], result: ProofResult, ruleSaidNo: boolean, evidence: readonly ProofEvidence[], checksUsed: readonly string[], childResults: ReadonlyArray<{ result: ProofResult }>): NotProvenWhy | undefined => {
    if (result !== "passed" || ruleSaidNo || evidence.some((item) => item.notProvenReason !== undefined)) return undefined;
    const passing = proposed.filter((check) => checksUsed.includes(check.id) && stateOfCheck(check.id) === "passed");
    // D4: a row tagged file-text that reading would have proven but no passing text review stands behind says so (`text_not_confirmed`).
    if (tagOf(claim) === "file-text" && !textReviewPassed(claim, reviews, reviewed) && evidenceProvesText(claim, { ...textInputOf(claim, ancestors, evidence, checksUsed, childResults), textReviewed: true })) return "text_not_confirmed";
    const why = passing.length === 0 ? undefined : whyNotProven(claim, { checks: passing, documents: input.changedDocuments ?? [], namedDocuments: namedDocumentsOf(claim, ancestors), passesWithoutChange, reviewed });
    // `no_failing_run` is what the row says when nothing more is known, so it is not recorded.
    return why === "no_failing_run" ? undefined : why;
  };
  // The page and signed-in checks the rule set aside for a requirement (they could not run and other evidence settled it): they are a note on its verdict, never evidence that did not run (owner 2026-12-13).
  const setAside = (claimId: string, kind: "page" | "signed_in" | "prompt"): boolean => ruleVerdicts.get(claimId)?.couldNotRun?.some((entry) => entry.kind === kind) === true;
  // A requirement with parts and no test of its own among the new ones (an umbrella: "not added or changed") reads from its parts, never from those words: Proven when every part is, else the weakest part (beta 1213 X7).
  const verdictFromParts = (claim: PlanClaim): RequirementProofVerdict | undefined => {
    const own = ruleVerdicts.get(claim.id);
    const children = claim.children ?? [];
    if (children.length === 0 || own?.reason !== "test_not_among_new") return own;
    // Its behaviour parts only (`decidingParts`): an umbrella has no proof of its own, so one whose parts are all implementation details reads them all.
    // A placement part (the change's file list) says only where a file is: it never stands in for its parent's behaviour (review TP-2309). With only such parts the parent keeps its own verdict.
    const parts = decidingOf(children.map((child) => ({ child })), false).map((part) => verdictFromParts(part.child)).filter((part) => part?.kind !== "change");
    if (parts.length === 0) return own;
    const judged = parts.flatMap((part) => (part === undefined ? [] : [part]));
    const weakest = WEAKEST_RULE_FIRST.flatMap((result) => judged.filter((part) => part.result === result))[0];
    const read = weakest ?? (judged.length === parts.length ? judged[0] : undefined);
    return read === undefined ? undefined : { ...read, claimId: claim.id };
  };
  // A claim's result is no better than its weakest part: computed from the leaves up, so a parent reads the results of its children. Each claim is listed in `notTested` once; its children are listed on their own.
  const evaluate = (claim: PlanClaim, ancestors: readonly string[] = []): ProofResult => {
    const childResults = (claim.children ?? []).map((child) => ({ child, result: evaluate(child, [...ancestors, claim.id]) }));
    // The claim's own ID and its descendants': a proof of a child also covers its ancestors, never the reverse.
    const covered = new Set([claim.id, ...flatClaims(claim.children ?? []).map((child) => child.id)]);
    const evidence: ProofEvidence[] = [];
    const checksUsed: string[] = [];
    const notes: string[] = [];
    const passes: RowPass[] = [];
    const doubtHolds = doubtHoldsFor(claim.id, ancestors, covered);
    const setAsideChecks: Array<{ evidence: ProofEvidence; notes: string[]; countedNotes: string[] }> = [];
    const ruled = verdictFromParts(claim);
    // A pass before and after proves a requirement to keep only where the rule has proven it by Rovara's own test, after the independent review (T6): a suite that merely passed both times, with no reviewed test, never does.
    const proving = provingChecksOf(provesChange, keptBefore, reviewedKeep(plan, ruleProves, ruleVerdicts, claim.id, { passedOnOld: passedBefore, failedOnOld: failedBefore }));
    // The passing runs of the project's test suite that prove this claim (`suiteProvesClaim`). A requirement about the text of a file is never one of them: reading the file is its proof, so a suite run planned for its parent does not reach it.
    let suiteProves = false;
    // A requirement that asks for a process (run and report the suite) or says only that the tests pass: a test of the code, or any check the plan proposed, is no evidence of it; only the project's runs of the whole suite are (the run
    // record, `runRecordProofOf`). A linked check is left out and says so.
    const processClaim = isRunRecordRequirement(claim.text);
    const leftOutTest = testPlannedForProcess(processClaim, checkOrder, wholeSuiteRuns, proves, covered);
    for (const checkId of checksOfClaim(processClaim, checkOrder, wholeSuiteRuns, (id) => stateOfCheck(id) === "failed")) {
      // A check planned for a requirement covers the criteria under it, but only in a change with no runtime behaviour and only a check that reads a changed document: a criterion about behaviour never borrows its parent's pass.
      if (!checkCoversClaim(proves[checkId] ?? [], covered, inheritFrom(contentOnly, readers, checkId, ancestors, suiteRunCovers(suite, checkId, claim)))) continue;
      checksUsed.push(checkId);
      const state = stateOfCheck(checkId);
      // The caveat model: the check's caveats are notes on this requirement; one that could not run (or a fake answered and failed) is set aside, never lowering what other evidence proved (owner 2026-12-13).
      const caveat = caveatReadingOf(input, checkId, state);
      if (caveat.setAside) {
        const left: ProofEvidence = { kind: "check", label: labelOfCheck.get(checkId) ?? checkId, state };
        setAsideChecks.push({ evidence: left, notes: caveat.notes, countedNotes: caveat.countedNotes });
        passes.push({ checkId, item: left, doubted: doubtHolds(checkId), replyReason: undefined });
        continue;
      }
      notes.push(...caveat.notes);
      // Owner decision 12-13: when EVERY Rovara-made fake that answered the check is an approved one drafted from public API docs, it is added evidence (it can be Proven, labelled); any other keeps the old rule.
      const { madeByRovara, docsFake, field: docsField } = fakeReadingOf(input.checkDependencies?.get(checkId), state === "passed");
      const replies = state === "passed" && provesChange.has(checkId) ? replyStatus(checkId, input, replyStatuses) : undefined;
      const replyReason = replyReasonOf(replies);
      const doubtedPass = isDoubtedPass(state, doubtHolds, checkId);
      const reason = notProvenReasonOf(madeByRovara, doubtedPass, replyReason);
      const label = labelOfCheck.get(checkId) ?? checkId;
      if (suiteProvesClaim(suite, plan, checkId, claim, state === "passed" && reason === undefined, input, replyStatuses)) suiteProves = true;
      const item: ProofEvidence = {
        kind: "check",
        label: evidenceLabelOf({ madeByRovara, docsFake, doubtedPass, replies, label }),
        ...docsField,
        ...checkStateFields(state, proving.has(checkId) && reason === undefined, ownProven(claim.id), reviews?.[testReviewKeyForRequirement(checkId, claim.id)]),
        ...(reason === undefined ? {} : { notProvenReason: reason }),
        ...(failedBeforeTheChange(resultOf.get(checkId)) ? { alreadyFailing: true as const } : {}),
        ...noteOfResult(resultOf.get(checkId)),
      };
      evidence.push(item);
      passes.push({ checkId, item, doubted: doubtHolds(checkId), replyReason, repliesOpen: replyReasonOf(replyStatus(checkId, input, replyStatuses)) !== undefined, notes: caveat.notes });
    }
    // The runs of the whole suite are this requirement's evidence even when the plan did not name them for it (they are the process it asks for).
    addProcessEvidence({ processClaim, claim, wholeSuiteRuns, checksUsed, evidence, notes, leftOutTest, labelOf: (checkId) => labelOfCheck.get(checkId) ?? checkId, stateOf: stateOfCheck });
    evidence.push(...scenarioEvidenceOf(scenarioProves, covered, scenarioState, titleOfScenario));
    // Rung 2: a signed-out page check linked to this requirement or one under it.
    evidence.push(...pageCheckEvidenceFor(input.pageChecks, covered, setAside));
    // BV4: a measure check (a typed browser assertion) linked to this requirement or one under it.
    evidence.push(...pageMeasureEvidenceFor(input.pageMeasures, covered, setAside));
    // Rung 3: a signed-in browser check (or a signed-in scenario that has none to run) linked to this requirement or one under it.
    evidence.push(...signedInEvidenceFor(input.signedIn, covered, setAside));
    // BVW2: a signed-in measure check linked to this requirement or one under it.
    evidence.push(...signedInMeasureEvidenceFor(input.signedInMeasures, covered, setAside));
    // AI behaviour checks: old and new prompt on the plan's inputs, linked to this requirement or one under it.
    evidence.push(...promptCheckEvidenceFor(input.promptChecks, covered, setAside));
    notes.push(...promptNotesOf(input, covered));
    // Checks set aside for their caveat stay aside only when the rest of the evidence proves the requirement; otherwise they read as they always did (did not run: couldn't check; a failed fake: failed).
    settleSetAside(setAsideChecks, provenWithoutSetAside(evidence, ruled), { evidence, notes });
    const has = (state: ProofEvidenceState) => evidence.some((item) => item.state === state);
    // A requirement about the text of a file (a comment, a docstring, a documentation line), whatever file: a passing check that reads that file proves it, like a document's text. Behaviour keeps the strict rule.
    const provenOnEvidence = evidenceProvesText(claim, { ...textInputOf(claim, ancestors, evidence, checksUsed, childResults), textReviewed: textReviewPassed(claim, reviews, reviewed) });
    // A failure is never hidden by a proof beside it.
    const ordinaryBase: ProofResult = provenOnEvidence || suiteProves ? "proven"
      : evidence.length > 0 && staticOnly.has(claim.id) ? "not_tested"
        : has("passed") ? "passed" : "not_tested";
    // DEEP-CHECK-1220 Issue 2d: a proven placement row names its evidence, the change's own list of files (never a check that ran).
    evidence.push(...placementEvidenceOf(ruled));
    const base: ProofResult = has("failed") || childResults.some((entry) => entry.result === "failed") ? "failed" : ruleOnlyBaseOf(processClaim, ruled, has("passed")) ?? ordinaryBase;
    // Some evidence is not enough to call the whole claim tested: a child that is not (fully) tested, or a linked check or scenario that did not run, leaves it partly tested.
    // Only the behaviour parts decide (owner 2026-12-14, `decidingParts`); the parent needs its own proof when every part is an implementation detail.
    const deciding = decidingOf(childResults, ownProven(claim.id));
    const partChildren = deciding.filter((entry) => entry.result === "not_tested" || entry.result === "partly_tested");
    const linkedDidNotRun = has("not_checked");
    const older: ProofResult = (base === "proven" || base === "passed") && (partChildren.length > 0 || linkedDidNotRun) ? "partly_tested" : base;
    const underRule = underRuleOf(older, ruled);
    // A requirement with a part that the rule kept from Proven is no better than that part, and says the part's reason.
    const heldBack = deciding.filter((entry) => weakenedClaims.has(entry.child.id));
    // A parent is never better than its weakest part (Fable 1213 A2): a part that is not proven (held back by the rule, or one a plain lint or suite pass only "passed") keeps the parent from Proven.
    const result = notBetterThanPartsOf(underRule, deciding);
    // A part left out that is not proven (and did not fail: a failure decides the parent) says it does not decide it.
    markDetails(leftOutNotProven(childResults, deciding));
    const ruleVerdict = shownRuleVerdict(ruleVerdictOf(ruled, claim.text, signedInScenarioClaimIds(input.plan).includes(claim.id), isPermissionClaim(plan, claim)), partVerdictsOf(result !== underRule, heldBack.map((entry) => ({ claimId: entry.child.id, verdict: weakenedClaims.get(entry.child.id) }))));
    noteReviewedProof(reviewedOwn, input, claim.id, ruleVerdicts.get(claim.id), passes);
    const settledRow = settleDoubts(boundInput, passes, { claimId: claim.id, proven: result === "proven", covered, planned: [claim.id, ...ancestors], proves, evidence, reason: ruled?.reason, resultOf: (id) => rows.find((row) => row.claimId === id)?.result }, settledDoubts, tableWithout);
    // Only its weak doubted checks kept the row from Proven: it reads as the table without them does, and so do the parts that table left out of its decision.
    if (settledRow.instead !== undefined) {
      const { row, leftOut } = settledRow.instead;
      markDetails(leftOutNotProven(childResults, childResults.filter(({ child }) => !leftOut.has(child.id))));
      rows.push(row);
      return row.result;
    }
    notes.push(...settledRow.notes);
    const heldByRule = ruleVerdict !== undefined && ruleVerdict.result !== "proven";
    if (heldByRule) weakenedClaims.set(claim.id, ruleVerdict);
    const requirement = oneLine(claim.text, CLAIM_TEXT_MAX);
    const rowNotes = rowNotesOf(notes, ruled);
    const designSections = input.designLinks?.get(claim.id);
    // A requirement counted as "checked, not proven" says why in the row (the checks of the plan that passed for it; a project check whose command the plan does not list says nothing more).
    const notProvenWhy = whyNotProvenOf(claim, ancestors, result, heldByRule, evidence, checksUsed, childResults);
    // A requirement the rule proves is proven by a test that failed on the original code: never "the tests could not load there".
    const basis = ruled?.result === "proven" ? {} : basisOf(result, provenOnEvidence, has("proven"), suiteProves);
    rows.push({ claimId: claim.id, ...(notProvenWhy === undefined ? {} : { notProvenWhy }), ...basis, ...textReviewedMark(basis.basis, textReviewPassed(claim, reviews, reviewed)), ...readOnlyField(evidence, checksUsed, staticChecks), requirement, evidence, result, ...designSectionsField(designSections), ...(ruleVerdict === undefined ? {} : { ruleVerdict }), ...(settledRow.reviewOwedWithout === undefined ? {} : { reviewOwedWithout: settledRow.reviewOwedWithout }), ...notesField(rowNotes) });
    const gap = claimGapOf(claim.id, requirement, result, result === "not_tested" ? claimNotTestedReason(evidence, staticOnly.has(claim.id), isWholeSuiteRequirement(claim.text)) : partlyReason(partChildren.map((entry) => entry.child.id), linkedDidNotRun));
    if (gap !== undefined) notTested.push(gap);
    return result;
  };
  for (const claim of plan.claims) evaluate(claim);
  // Rows and not-tested items read in the plan's order (a parent before its children), though they were computed leaves first. Only claims are in `notTested` so far.
  const order = new Map(flatClaims(plan.claims).map((claim, index) => [claim.id, index]));
  const byPlan = (left: string, right: string) => (order.get(left) ?? 0) - (order.get(right) ?? 0);
  rows.sort((left, right) => byPlan(left.claimId, right.claimId));
  notTested.sort((left, right) => byPlan(left.id, right.id));

  // Scenarios the plan declares that were skipped or not exercised on this code: no row, or a row that could not tell.
  for (const scenario of plan.e2e?.scenarios ?? []) {
    if (scenarioState(scenario.scenarioId) === "not_checked") notTested.push({ kind: "scenario", id: oneLine(scenario.scenarioId, 60), text: oneLine(titleOfScenario(scenario.scenarioId), LABEL_MAX), reason: NOT_TESTED_REASONS.scenarioNotExercised });
  }
  for (const scenarioId of Object.keys(scenarioProves)) {
    if ((plan.e2e?.scenarios ?? []).some((scenario) => scenario.scenarioId === scenarioId)) continue;
    if (scenarioState(scenarioId) === "not_checked") notTested.push({ kind: "scenario", id: oneLine(scenarioId, 60), text: oneLine(titleOfScenario(scenarioId), LABEL_MAX), reason: NOT_TESTED_REASONS.scenarioNotExercised });
  }
  // Checks that could not run: the plan's proposed checks and every other result, none recorded or one that says it could not run.
  for (const checkId of [...new Set([...checkOrder, ...input.checkResults.map((result) => result.checkId)])]) {
    if (stateOfCheck(checkId) === "not_checked") notTested.push({ kind: "check", id: oneLine(checkId, 60), text: oneLine(labelOfCheck.get(checkId) ?? checkId, LABEL_MAX), reason: notRunReason(dropped, checkId, failedBeforeTheChange(resultOf.get(checkId))) });
  }

  return { rows, notTested, reviewedOwn };
}

/**
 * How many of the plan's "Not changing" items a check proves (`nc1`, `nc2`, ... count the entries from 1): checked (every check that covers it passed), or failed (one that covers it failed). The table's rows are the plan's claims only, so these are counted
 * beside them and the description says both. Undefined when the plan lists none. A pass of a check no person trusted does not count for an item a point of the plan check doubts it shows (`doubts`: naming the item, or the whole check); a doubt
 * stored before points were kept apart changes nothing here, as before.
 */
export function notChangingCounts(input: Pick<ProofTableInput, "plan" | "checkResults" | "doubts">): NotChangingCounts | undefined {
  const total = input.plan.notChanging?.length ?? 0;
  if (total === 0) return undefined;
  const proves = input.plan.checks?.proves ?? {};
  const doubts = (input.doubts ?? []).map((doubt) => doubtInPlan(input.plan, doubt));
  const doubted = (checkId: string, id: string): boolean => doubts.some((doubt) => doubt.checkId === checkId && (doubt.claimIds === undefined ? doubt.point === true : doubt.claimIds.includes(id)));
  const stateOf = (checkId: string): CheckState => checkStateOfResult(input.checkResults.find((entry) => entry.checkId === checkId));
  const counts: NotChangingCounts = { total, checked: 0, failed: 0 };
  for (let index = 1; index <= total; index += 1) {
    const id = `nc${String(index)}`;
    const states = Object.keys(proves).filter((checkId) => proves[checkId]!.includes(id)).flatMap((checkId) => { const state = stateOf(checkId); return state === "passed" && doubted(checkId, id) ? [] : [state]; });
    if (states.includes("failed")) counts.failed += 1;
    // Checked only when every check that covers it passed: one that did not run leaves the item unclaimed, as a claim with such a check is "partly tested".
    else if (states.includes("passed") && !states.includes("not_checked")) counts.checked += 1;
  }
  return counts;
}
