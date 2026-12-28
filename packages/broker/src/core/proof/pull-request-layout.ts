// Lane L4-C (design pr-redesign.md 2.2 and 2.7): the redesigned description's block, between the markers. A verdict (`prVerdictOf`, contracts) says the result, the risk and how many things need a person, in a heading and six lines; the
// things to check are numbered above the fold; everything else is one `<details>` drawer per section whose one-line summary already says its result. The verdict object decides what is said where; this module only lays it out.
//
// Rule T1 (design 4.2): a drawer never holds the only copy of bad news. Every exception is an ITEM of the verdict, printed above the first drawer, and every drawer's summary line is built by the verdict from counts and fixed words. The
// drawers' bodies may repeat an exception in their own tables with the same words. A test fails if an exception exists only inside a drawer (tests/unit/core-proof-pr-layout.test.ts).
//
// Shrink (design 2.7), level by level: 0 full; 1 and 2 the tables fold their passed rows (as before); 3 "What Rovara used" becomes a count and a link, and the requirement table folds its proven rows; 4 every drawer body becomes
// "Listed in the Rovara Check and on the task page"; 5 the list keeps its first 10 items. The quote, the heading, the six lines, the first 10 items, the markers and the closing line never shrink away.
// Free text never reaches a `<summary>`: summaries are the verdict's (fixed words and counts).
import { plainFindingText, EVAL_NOT_RUN_SENTENCES, type EvidencePack, TESTING_REASON_TEXT, isTestPath, prVerdictMarkdown, prVerdictOf, redactText, TESTING_LABEL_MAX, TESTING_RESULT_LABELS, weakeningLines, workflowSelectedChecks, type PrVerdict, type PrVerdictInput, type RiskAssessment, type TestingRow, type TestProof, type TestingView, type VerdictAcceptedFinding, type VerdictCheckRow, type VerdictNoEval, type VerdictRequirement, type VerdictSecondReview, type WorkflowSnapshot, workflowIsReviewOnly, workflowReviewsSawPartialDiff, madeFieldsOf } from "@agentx/contracts";
import { isStaticReaderCommand } from "../../developer/plan-quality.js";
import { nothingRanOf, rerunCheckRows, rerunFieldOf } from "./agent-rerun.js";
import { boundEvidence, runPackOf } from "./evidence-lines.js";
import { evidencePublicAiLines, evidenceV2Lines } from "./evidence-v2-lines.js";
import { inertLine } from "./inert-text.js";
import { reviewGateEntries } from "./review-model-lines.js";
import { setupDrawerSummary, setupFailureBlock, setupSectionLines } from "./setup-section.js";
import type { ProofParts } from "./proof-section.js";
import { proofCheckResults } from "./proof-section.js";
import { buildProofSummary } from "./proof-summary.js";
import { allAlreadyFailing, type ProofRow } from "./proof-table.js";
import { planIdsOfEvidence } from "./readiness-ids.js";
import { commandFieldsOf, plainText, testingTableLines } from "./testing-section.js";
import { skippedFactsOf } from "./test-result-items.js";
import { notComparedLines, weakeningFactsOf } from "./weakening-flags.js";
import type { ChangedFileEntry } from "./verification-report.js";
import type { LessonsUsedSection, PullRequestBodyContext } from "./pull-request-body.js";

/** The last shrink level of the block. */
export const LAYOUT_LEVEL_LAST = 5;
/** What a drawer says when its body was left out to keep the description within its limit. */
export const DRAWER_LEFT_OUT = "Listed in the Rovara Check and on the task page.";
/** At most this many things to check are listed (the verdict counts them all); the rest are counted. */
const ITEMS_LISTED = 20;
/** At the last shrink level the list keeps its first 10 things. */
const ITEMS_LISTED_LAST = 10;
const SAFE_LINK = /^https:\/\/[^\s()<>[\]\\]{1,500}$/u;
const DOCUMENT_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/iu;

/** What the layout is built from, all of it prepared by the description's builder. */
export interface LayoutInput {
  workflow: WorkflowSnapshot;
  context: PullRequestBodyContext;
  /** The risk of this code as the description shows it (`riskShown`). */
  risk: RiskAssessment | undefined;
  parts: ProofParts | undefined;
  /** `reviewLines(listed)`: the Reviews drawer's lines about the first reviews, with at most `listed` accepted findings named. */
  reviewLines: (listed: number) => string[];
  /** The lines the Checks drawer keeps from the old Tests section: the tested commit, tests added (when some), the test proof, the basis of the CI judgement. Already inert. */
  checksExtra: readonly string[];
  /** The tests the change added (paths, from the host's file list); undefined when the list was not read. */
  testsAdded: readonly string[] | undefined;
  /** The Reviews drawer's extra lines (reviewer models and the same-model note), already inert. */
  reviewExtra: readonly string[];
  linearCloseLine: string | undefined;
  /** L4-SC: the "Setup change" section (`setupChangeSection`, already inert), shown whole after the verdict list; absent or empty: nothing. */
  setupChange?: readonly string[];
  /** The date of the pull request (ISO), for the age of a recorded fake. */
  asOf: string;
}

const plainRows = (rows: readonly TestingRow[]): VerdictCheckRow[] => rows.map((row) => ({ label: row.label, status: row.status, ...(row.reason === undefined ? {} : { reason: row.reason }), ...(row.passedTests === undefined ? {} : { passedTests: row.passedTests }), ...(row.madeByRovara === true ? { madeByRovara: true as const } : {}), ...(row.detail === undefined ? {} : { detail: row.detail }) }));

/** Whether a selected check ran the project's code (not only read a file) and gave a result, or the builder's own tests were rerun: then the headline never says the checks only read files (2.9). */
function checksRanCodeOf(workflow: WorkflowSnapshot): boolean {
  if (workflow.verification?.reviewOnly === true && workflowIsReviewOnly(workflow.checkPolicy)) return rerunCheckRows(workflow, (command) => command).length > 0;
  const results = new Map(proofCheckResults(workflow).map((result) => [result.checkId, result.status]));
  return workflowSelectedChecks(workflow.checkPolicy).some((check) => !isStaticReaderCommand(check.command) && (results.get(check.id) === "PASS" || results.get(check.id) === "FAILED"));
}

/** The rows of the checks when the task has no Testing view: one per selected check, from the results recorded for this code. Words are the task's own, redacted and one line, NOT made inert here (the table and the verdict do that once, where they print). */
export function checkRowsOf(workflow: WorkflowSnapshot, pack?: EvidencePack): TestingRow[] {
  // No check was selected: the rows are the tests Rovara reran for the builder (none when it reran none).
  if (workflow.verification?.reviewOnly === true && workflowIsReviewOnly(workflow.checkPolicy)) return rerunCheckRows(workflow, (command) => plainText(command, TESTING_LABEL_MAX) || "A test command");
  const results = new Map(proofCheckResults(workflow).map((result) => [result.checkId, result]));
  // PRC (12-23): the per-test counts of a hosted description, which has no Testing view. The pack's checks are the worker's `readiness:<index>`; through the one mapping (`planIdsOfEvidence`) they stand for the plan's checks, WHOLE or not at all
  // (a pack that does not name exactly the recorded checks gives no count for any row). Only a passed row takes a count, the same `tests.passed` the Testing view prints; statuses and reasons are never read from the pack.
  const planIds = planIdsOfEvidence(workflow, pack?.checks);
  const passedOf = (checkId: string): { passedTests: number } | Record<string, never> => {
    const entry = pack?.checks.find((candidate) => planIds?.get(candidate.checkId) === checkId);
    // A count says only what was proven: the pack's own check must also read passed with no failed or errored test, else the row stays a bare "passed" (the recorded result is still the status).
    const passed = entry?.after === "passed" && entry.tests?.failed === 0 && entry.tests.errored === 0 ? entry.tests.passed : undefined;
    return passed === undefined ? {} : { passedTests: passed };
  };
  return workflowSelectedChecks(workflow.checkPolicy).map((check): TestingRow => {
    const label = plainText(check.label, TESTING_LABEL_MAX) || check.id;
    const cmd = commandFieldsOf(check.command);
    const result = results.get(check.id);
    if (result === undefined || result.status === "UNKNOWN") return { label, ...cmd, status: "not_run", reason: "check_not_run" };
    // CLEAN-PROOF-2: a result that ran carries its proof note into the row (the table says it beside the result).
    const note = result.proofNote === undefined ? {} : { proofNote: result.proofNote };
    if (result.status === "PASS") return { label, ...cmd, status: "passed", ...passedOf(check.id), ...madeFieldsOf(result), ...note };
    if (result.couldNotRun === true) return { label, ...cmd, status: "blocked", reason: "check_command_broken", ...(result.reason === undefined ? {} : { detail: plainText(result.reason, 160) }) };
    return result.alreadyFailing === true ? { label, ...cmd, status: "known_failing", reason: "known_failing_only", ...note } : { label, ...cmd, status: "failed", reason: "check_failed", ...note };
  });
}

/** At most this many checks are named in each of the short lists under the heading; the rest are counted (all are in the Checks drawer). */
const ENVIRONMENT_LISTED = 10;

/**
 * Owner, 2026-12-06: the checks that did not stop the task although they did not pass, said first, before anything else a reviewer reads. "Couldn't run" (the check and why: a program or a secret missing, a command that would
 * not start) and "Already failing before this change" (it failed on the unchanged code too). Labels are inert; the reason is Rovara's own words. Nothing when every check ran and none was already failing.
 */
export function environmentListLines(rows: readonly TestingRow[]): string[] {
  const named = (list: readonly TestingRow[], line: (row: TestingRow) => string): string[] => [...list.slice(0, ENVIRONMENT_LISTED).map((row) => `- ${line(row)}`), ...(list.length > ENVIRONMENT_LISTED ? [`- and ${list.length - ENVIRONMENT_LISTED} more, listed under Checks`] : [])];
  const couldNotRun = rows.filter((row) => row.status === "blocked" && (row.reason === "check_command_broken" || row.reason === "check_could_not_start"));
  const already = rows.filter((row) => row.status === "known_failing");
  return [
    ...(couldNotRun.length === 0 ? [] : ["**Couldn't run**", ...named(couldNotRun, (row) => `${inertLine(row.label, 80)}: ${row.detail === undefined ? TESTING_REASON_TEXT[row.reason!] : inertLine(row.detail, 160)}`), ""]),
    ...(already.length === 0 ? [] : ["**Already failing before this change**", ...named(already, (row) => inertLine(row.label, 80)), ""]),
  ];
}

/** The browser evidence lines' summary: how many pages were shown, and the lines that say something did not run, was not shown, kept no video or had console errors. */
function browserSummary(lines: readonly string[] | undefined): { pages: number; problems: string[] } | undefined {
  const kept = (lines ?? []).filter((line) => typeof line === "string" && line !== "" && !/[\r\n]/u.test(line));
  if (kept.length === 0) return undefined;
  const pages = kept.filter((line) => line.includes(": before and after screenshots")).length;
  const problems = kept.slice(1).filter((line) => /Not run|Not shown|Not kept|console error|not shown/u.test(line)).map((line) => line.replace(/^- /u, ""));
  return { pages, problems };
}

/**
 * A caller that passes only the second review's lines (`secondReviewLines`, which exist only for an `on` review that blocked or did not run) still has them above the fold: they are read back as that state, and a line that is
 * neither reading is a blocking review of unknown count (never silence). No lines: nothing (a second review that agreed is only ever said from the structured status).
 */
export function secondReviewFromLines(lines: readonly string[] | undefined): VerdictSecondReview | undefined {
  const kept = (lines ?? []).filter((line) => line !== "");
  if (kept.length === 0) return undefined;
  const first = kept[0]!;
  if (first.startsWith("Second review did not run")) return { state: "did_not_run", reasonLine: first };
  const named = /^Second review \((.*)\): (\d{1,3}) blocking findings?$/u.exec(first);
  const bullets = kept.slice(1).filter((line) => line.startsWith("- ")).map((line) => ({ text: line.slice(2) }));
  return { state: "blocking", count: named === null ? Math.max(1, bullets.length) : Number(named[2]), ...(named === null ? {} : { model: named[1]! }), findings: bullets };
}

/** The verdict of this code, and the lists the layout needs next to it. */
/**
 * L4-EVP: the change touched likely-AI code (the tier carries `eval_hint`: a prompt file or a prompt location the project confirmed; or `ai_code_touched`: a patch that names a model SDK) and no eval ran. Undefined: no AI code was touched, an
 * eval ran, the existing "prompt changed and no evaluation ran" item already says it, or the checks have not finished yet (an eval may still be asked for). Never silent otherwise, and advisory: this is a thing to check.
 */
export function noEvalOf(workflow: WorkflowSnapshot, ai: { eval: { label: string; notRunReason?: string | undefined }; promptWithoutEval?: boolean | undefined } | undefined, checksRead: boolean): VerdictNoEval | undefined {
  const reasons = workflow.flow?.tier?.reasons ?? [];
  const evalHint = reasons.some((reason) => reason.code === "eval_hint");
  if (!evalHint && !reasons.some((reason) => reason.code === "ai_code_touched")) return undefined;
  if (ai !== undefined) {
    if (ai.eval.label !== "Not run" || ai.promptWithoutEval === true) return undefined;
    const why = ai.eval.notRunReason;
    if (why === "no_eval_configured") return { reason: "no_eval_configured" };
    if (why === "not_connected" || why === "spend_not_approved" || why === "no_product_key") return { reason: "not_connected" };
    if (why === "no_changed_prompt_call") return { reason: "not_a_prompt_change" };
    return why === undefined || !Object.hasOwn(EVAL_NOT_RUN_SENTENCES, why) ? { reason: "other" } : { reason: "other", detail: EVAL_NOT_RUN_SENTENCES[why as keyof typeof EVAL_NOT_RUN_SENTENCES].replace(/^not run: /iu, "") };
  }
  // No eval result is recorded. A change with no prompt location or prompt file is never sent to the eval, so this is known at once; one that asks for it may still be waiting for the checks.
  if (!evalHint) return { reason: "not_a_prompt_change" };
  return checksRead ? { reason: "not_connected" } : undefined;
}

/** The task has a plan (its requirements may not be matched to checks): the verdict then says what is known instead of "no requirements". */
const planRecordedOf = (workflow: WorkflowSnapshot): Pick<PrVerdictInput, "planRecorded"> => ((workflow.artifacts ?? []).some((artifact) => artifact.type === "plan") ? { planRecorded: true } : {});

/** The Test setup drawer's words when nothing was recorded: a clean run needed no special setup; anything else keeps the plain "not recorded". */
const noSetupWords = (rows: readonly TestingRow[]): string => (rows.length > 0 && rows.every((row) => row.status === "passed") ? "No special test setup was needed." : "No test setup details were recorded for this code.");

/**
 * ONE-PLAN 1210: the proof record's rule is the only one (proof-summary.ts), and its FINAL status decides: a requirement the record counts as proven is proven (with the way it was proven), and a row the table marks proven that the record
 * does not (a browser check that asserts it failed, or a file read for a requirement about behaviour) is not proven here either, so the verdict's count, the table's words and the task page's count agree. Undefined: the record decides nothing about the row.
 */
function recordDecidedRowOf(row: ProofRow, parts: NonNullable<LayoutInput["parts"]>): VerdictRequirement | undefined {
  const fact = parts.provenIds?.get(row.claimId);
  const text = parts.claimTexts.get(row.claimId) ?? row.requirement;
  if (fact !== undefined) return { id: row.claimId, text, result: "proven" as const, provenBy: fact.method, ...(row.result === "proven" && row.readOnly === true ? { readOnly: true as const } : {}) };
  // OP-FIX-PROOFWORDS 1227: a downgraded row carries the record's own reason (`shown`), the one its table row and the task page give, never the default sentence of a pass that shows nothing.
  if (row.result === "proven" && parts.downgraded?.has(row.claimId) === true) return parts.downgraded.get(row.claimId)!.failed ? { id: row.claimId, text, result: "failed" as const } : { id: row.claimId, text, result: "passed" as const, ...shownOf(parts, row.claimId) };
  return undefined;
}

/** What the proof record says of a requirement it does not count as proven, as the verdict counts it (the reason made inert: it may carry a reviewer's line). */
function shownOf(parts: NonNullable<LayoutInput["parts"]>, claimId: string): Pick<VerdictRequirement, "shown"> {
  const fact = parts.reading?.get(claimId);
  if (fact === undefined || fact.state === "proven") return {};
  const reason = fact.reason === undefined ? undefined : inertLine(fact.reason, 300);
  // DEEP-CHECK 1220 Issue 3: the verdict keeps its four states; a requirement still being checked (a review on its way) is counted as it always was, with its own reason ("Rovara's test is being reviewed").
  return { shown: { state: fact.state === "checking" ? "could_not_check" : fact.state, ...(reason === undefined || reason === "" ? {} : { reason }) } };
}

/** The requirement table's rows as the verdict counts them; none when there is no table (no plan with claims, a table being updated, or no claim). */
export function requirementsOf(parts: LayoutInput["parts"]): VerdictRequirement[] | undefined {
  if (parts === undefined || parts.stale || parts.table.rows.length === 0) return undefined;
  // The plan's units: every numbered line (1, 1.1 and 2 are three requirements), the count the card, "covers all N" and the proof summary say.
  return parts.table.rows.map((row) => {
    const reason = row.evidence.find((item) => item.notProvenReason !== undefined)?.notProvenReason;
    const decided = recordDecidedRowOf(row, parts);
    if (decided !== undefined) return decided;
    // A requirement none of whose checks could run is "not proven (its check couldn't run)", never "not tested"; one whose only checks were already failing before the change is "not proven (already failing before this change)", never failed.
    const noVerdict = row.result === "not_tested" && row.evidence.length > 0 && row.evidence.every((item) => item.state === "not_checked");
    const alreadyFailing = noVerdict && allAlreadyFailing(row.evidence);
    return { id: row.claimId, text: parts.claimTexts.get(row.claimId) ?? row.requirement, result: row.result, ...(row.readOnly === true ? { readOnly: true as const } : {}), ...(reason === undefined ? {} : { notProvenReason: reason }), ...(noVerdict && !alreadyFailing ? { checkCouldNotRun: true as const } : {}), ...(alreadyFailing ? { checkAlreadyFailing: true as const } : {}), ...(noVerdict ? {} : shownOf(parts, row.claimId)) };
  });
}

/** G1204-68: the plan's "Not changing" counts, beside the requirements (none when the plan lists no such item). */
const notChangingOf = (parts: LayoutInput["parts"]): Pick<PrVerdictInput, "notChanging"> => (parts?.notChanging === undefined ? {} : { notChanging: parts.notChanging });

/**
 * The test proof the weakening note reads, given only when the description has a proof context with a test proof or with claims. A context made from the plan alone (`planOnly`, no design review) has no test proof to read, so it
 * adds no "could not compare" note: the description is as it was without it.
 */
function weakeningProofOf(proof: PullRequestBodyContext["proof"], candidateDigest: string | undefined): { testProof: TestProof | undefined; candidateDigest: string | undefined } | undefined {
  if (proof === undefined || (proof.testProof === undefined && (proof.planOnly === true || (proof.plan?.claims?.length ?? 0) === 0))) return undefined;
  return { testProof: proof.testProof, candidateDigest };
}

export function verdictOfLayout(input: LayoutInput): PrVerdict {
  const { workflow, context } = input;
  const digest = workflow.candidate?.digest;
  const files: readonly ChangedFileEntry[] = context.changedFiles?.files ?? [];
  const pack = boundEvidence(context.proof?.evidence, digest);
  // Review only AND nothing reran: the one case that is "Not verified". A rerun of the builder's own tests is judged as the checks it is (rows below).
  const reviewOnly = nothingRanOf(workflow);
  const rows = context.testing?.rows ?? checkRowsOf(workflow, runPackOf(context.proof, digest));
  const parts = input.parts;
  const requirements = requirementsOf(parts);
  // Flags and weakened tests: the same facts the Evidence block and the old flags block used (the host's files and the pack's test parts), as words the contracts own.
  const weakeningProof = weakeningProofOf(context.proof, digest);
  const words = weakeningLines(weakeningFactsOf(files, pack));
  const notCompared = weakeningProof === undefined ? [] : notComparedLines(weakeningProof.testProof, weakeningProof.candidateDigest);
  const accepted: VerdictAcceptedFinding[] = (workflow.acceptedFindings ?? []).filter((finding) => finding.candidateDigest === digest).map((finding) => ({
    role: finding.role, text: redactText(plainFindingText(finding.text)), reason: redactText(finding.reason), ...(context.acceptedBy?.[finding.fingerprint] === undefined ? {} : { by: context.acceptedBy[finding.fingerprint]! }),
  }));
  const reviewWord = (role: "CRITIC" | "SECURITY") => ((workflow.reviews ?? []).some((review) => review.role === role && review.candidateDigest === digest && review.status === "FINDINGS") ? "passed_after_accepted" as const : "passed" as const);
  const gatedReviews = reviewGateEntries({ ...(workflow.candidate === undefined ? {} : { candidate: workflow.candidate }), ...(workflow.reviews === undefined ? {} : { reviews: workflow.reviews }) });
  const read = context.changedFiles;
  const tests = input.testsAdded;
  const flaky = pack?.checks.reduce((sum, check) => sum + (check.tests?.flakyOnRerunCount ?? 0), 0) ?? 0;
  const aiRead = context.proof?.evidence?.read;
  const packRead = aiRead !== undefined && aiRead.status === "v2" && digest !== undefined && aiRead.pack.candidate.digest === digest;
  const ai = packRead ? aiRead.pack.ai : undefined;
  const noEval = noEvalOf(workflow, ai, packRead);
  const risk = input.risk;
  // What was not tested beyond the requirement rows (design 2.1 rule 2: "not tested" is above the fold): a planned scenario or check the table lists, and a mocked service that no dependency row explains.
  const dependenciesKnown = (pack?.environment.dependencies?.length ?? 0) > 0;
  // A check with a recorded result that gave no verdict (it could not run, or was already failing) is already a row of the checks above ("Couldn't run", "Already failing"): it is said once there, never again as "not tested".
  // Only a result that is one of those rows is dropped here (a selected check): a result with no answer at all ("unknown"), or for a check the policy no longer lists, is no row of those lists, so it stays listed.
  const selectedIds = new Set(workflowSelectedChecks(workflow.checkPolicy).map((check) => check.id));
  const recordedCheckIds = new Set(proofCheckResults(workflow).filter((result) => selectedIds.has(result.checkId) && result.status === "FAILED" && (result.couldNotRun === true || result.alreadyFailing === true)).map((result) => result.checkId));
  const otherNotTested: Array<{ kind: "scenario" | "check" | "mocked_service"; text: string }> = [
    ...(parts?.table.notTested ?? []).flatMap((item) => (item.kind === "claim" || (item.kind === "check" && recordedCheckIds.has(item.id)) ? [] : [{ kind: item.kind, text: `${item.text} (${item.reason})` }])),
    ...(pack === undefined || dependenciesKnown ? [] : pack.notTested.filter((item) => item.kind === "mocked_service").map((item) => ({ kind: "mocked_service" as const, text: `${item.text === "" ? item.id : item.text} (${item.reason})` }))),
  ];
  const verdictInput: PrVerdictInput = {
    asOf: input.asOf,
    ...(context.testing === undefined ? {} : { testing: { result: context.testing.result, reasons: context.testing.reasons } }),
    checks: plainRows(rows),
    ...(checksRanCodeOf(workflow) ? { checksRanCode: true as const } : {}),
    ...((): Pick<PrVerdictInput, "testResult"> => { const facts = pack === undefined ? undefined : skippedFactsOf(pack.notTested); return facts === undefined ? {} : { testResult: facts }; })(),
    ...(reviewOnly ? { reviewOnly: { why: workflow.checkPolicy?.noneReason === undefined ? undefined : redactText(workflow.checkPolicy.noneReason) } } : {}),
    ...rerunFieldOf(workflow),
    ...(otherNotTested.length === 0 ? {} : { notTested: otherNotTested }),
    ...(requirements === undefined ? planRecordedOf(workflow) : { requirements, ...notChangingOf(parts) }), ...(parts?.stale === true ? { requirementsPending: true as const } : {}),
    // EMULATOR 1213: with no evidence pack for this code (a coding run that took no pictures keeps no raw evidence), the services the broker pinned and the worker's usage record named still say what the checks ran against.
    ...((): Pick<PrVerdictInput, "dependencies"> => { const known = pack?.environment.dependencies ?? context.proof?.testServices?.dependencies; return known === undefined ? {} : { dependencies: [...known] }; })(),
    ...(pack === undefined ? {} : { testedIn: pack.environment.tier }),
    ...(read === undefined ? {} : {
      changed: {
        source: "host" as const, files: read.files.length,
        ...(read.files.every((file) => file.added !== undefined && file.removed !== undefined) ? {} : { uncounted: read.files.filter((file) => file.added === undefined || file.removed === undefined).length }),
        added: read.files.reduce((total, file) => total + (file.added ?? 0), 0), removed: read.files.reduce((total, file) => total + (file.removed ?? 0), 0),
        complete: read.complete, ...(tests === undefined ? {} : { testsAdded: tests.length }),
        // A comment or whitespace change is not code (its patch was read whole): it needs no new test.
        codeChanged: read.files.some((file) => !isTestPath(file.path) && !DOCUMENT_FILE.test(file.path) && file.commentsOnly !== true),
      },
    }),
    risk: { level: risk?.level ?? "high", reasons: risk?.reasons ?? ["Rovara couldn't assess this change."], judged: read !== undefined && risk !== undefined },
    weakening: { weaker: words.weakening, flags: words.flags, notCompared },
    reviews: { code: reviewWord("CRITIC"), security: reviewWord("SECURITY"), accepted, partialDiff: workflowReviewsSawPartialDiff(workflow), sameModel: context.reviewSameModel === true,
      ...(gatedReviews.length === 0 ? {} : { notesOnly: gatedReviews }) },
    ...((): Pick<PrVerdictInput, "secondReview"> => { const second = context.secondReview ?? secondReviewFromLines(context.secondReviewLines); return second === undefined ? {} : { secondReview: second }; })(),
    ...(ai === undefined || (ai.eval.label as string) === "newer" ? {} : { evalCheck: { label: ai.eval.label === "No regression measured (eval)" ? "No regression measured" as const : ai.eval.label as "Improved on eval" | "Worse on eval" | "Not run", promptChanged: ai.promptWithoutEval === true } }),
    ...(noEval === undefined ? {} : { noEval }),
    ...(flaky > 0 ? { flakyReruns: flaky } : {}),
    ...(context.mergeOrderLines === undefined || context.mergeOrderLines.length === 0 ? {} : { mergeOrder: context.mergeOrderLines }),
    ...((): Pick<PrVerdictInput, "browser"> => { const summary = browserSummary(context.browserEvidenceLines); return summary === undefined ? {} : { browser: summary }; })(),
    ...((): Pick<PrVerdictInput, "used"> => { const used = context.lessonsUsed; return used === undefined || used.count <= 0 ? {} : { used: { lessons: used.count, wikiPages: 0 } }; })(),
  };
  // ONE-PLAN 1210 (PLAN.md 5.5): the description's Proven line ends with the proof record's checks sentence, the words the task page, Slack and Linear say.
  return prVerdictOf({ ...verdictInput, ...(parts === undefined ? {} : { proof: buildProofSummary({ table: parts.table, claimTexts: parts.claimTexts, checkResults: proofCheckResults(workflow), scenarioRows: context.proof?.scenarioRows, pictures: parts.pictures, ...parts.assertionFacts }) }) });
}

// ---- drawers

const details = (summary: string, body: readonly string[]): string[] => ["<details>", `<summary>${summary}</summary>`, "", ...body, "", "</details>", ""];

/** The "What Rovara used" drawer's lines: the lessons (titles and "not helpful" links only where the repository is known to be private: `entries` is empty otherwise), or a count and the one link. */
export function usedDrawerLines(used: LessonsUsedSection | undefined, limit: number): string[] {
  if (used === undefined || used.count <= 0) return [];
  const noun = used.count === 1 ? "lesson" : "lessons";
  const link = SAFE_LINK.test(used.taskUrl) ? used.taskUrl : undefined;
  if (used.entries.length === 0 || limit <= 0) return [`Rovara used ${used.count} ${noun} from this project's record.${link === undefined ? "" : ` Review them, or tell Rovara one did not help, on the [task page](${link}).`}`];
  const shown = used.entries.slice(0, limit).map((entry) => `${entry.number === undefined ? "-" : `${String(entry.number)}.`} ${inertLine(entry.title, 100)}${SAFE_LINK.test(entry.notHelpfulUrl) ? ` ([not helpful](${entry.notHelpfulUrl}))` : ""}`);
  const byComment = used.entries.some((entry) => entry.number !== undefined && !SAFE_LINK.test(entry.notHelpfulUrl));
  return [`Rovara used ${used.count} ${noun} from this project's record. ${byComment ? "Comment `/rovara lesson <number> wrong` to tell Rovara one did not help." : "Tell Rovara when one did not help."}`, "", ...shown, ...(used.count > shown.length ? [`and ${used.count - shown.length} more`] : [])];
}

/** The block's lines at a shrink level (0 is the full block): heading, six lines, the list, the drawers, the Fixes line. */
export function layoutBlockLines(input: LayoutInput, level: number): { verdict: PrVerdict; lines: string[] } {
  const verdict = verdictOfLayout(input);
  const { context, parts } = input;
  const at = Math.min(LAYOUT_LEVEL_LAST, Math.max(0, level));
  const tableLevel = Math.min(at, 4);
  const render = parts?.render(tableLevel);
  const bodyOf = (lines: readonly string[]): string[] => (at >= 4 ? [DRAWER_LEFT_OUT] : [...lines]);

  const { six, list } = prVerdictMarkdown(verdict, at >= LAYOUT_LEVEL_LAST ? ITEMS_LISTED_LAST : ITEMS_LISTED);

  // Requirements and proof
  const hasRequirements = parts !== undefined && (parts.stale || parts.table.rows.length > 0);
  const requirementsBody = render === undefined ? [] : [...render.requirements, ...(render.notTested.length > 0 && hasRequirements ? ["", "What wasn't tested:", ...render.notTested] : [])];
  // Checks
  const rows = context.testing?.rows ?? checkRowsOf(input.workflow, runPackOf(context.proof, input.workflow.candidate?.digest));
  const view: TestingView | undefined = context.testing;
  const resultLine = view === undefined ? [] : [`Result: ${TESTING_RESULT_LABELS[view.result]}.`, ""];
  const evidenceOpen = ((): string[] => {
    // A private repository with a version 2 evidence writer keeps the shared renderer's block (its first line, where the checks ran, the sandbox caveat, the checks) under Checks, without its heading (the drawer is the heading). A public one keeps the counts-only AI lines.
    if (context.evidenceWriter !== 2) return [];
    const block = context.repositoryKnownPrivate === true ? evidenceV2Lines(context.proof?.evidence, input.workflow.candidate?.digest, context.changedFiles?.files, tableLevel) : evidencePublicAiLines(context.proof?.evidence, input.workflow.candidate?.digest);
    return block === undefined ? [] : block.slice(1).filter((line, index, all) => !(index === all.length - 1 && line === ""));
  })();
  const checksBody = [...resultLine, ...testingTableLines(rows, tableLevel), ...(input.checksExtra.length === 0 ? [] : ["", ...input.checksExtra]), ...(render === undefined || render.checksEvidence.length === 0 ? [] : ["", ...render.checksEvidence.map((line) => `- ${line}`)]), ...(evidenceOpen.length === 0 ? [] : ["", ...evidenceOpen])];
  // Test setup
  const setupLines = [...setupSectionLines(context), ...(render === undefined ? [] : render.setupEvidence.map((line) => `- ${line}`)), ...setupFailureBlock(context.setupFailure, context.repositoryKnownPrivate)];
  const setupNotTested = render !== undefined && render.notTested.length > 0 && !hasRequirements ? ["", "What wasn't tested:", ...render.notTested] : [];
  const setupBody = setupLines.length + setupNotTested.length === 0 ? [noSetupWords(rows)] : [...setupLines, ...setupNotTested];
  // Reviews
  const reviewsBody = [...input.reviewLines(at >= 3 ? 3 : 20), ...input.reviewExtra, ...(context.secondReview?.state === "agreed" ? ["Second review: no blocking finding."] : []), ...(context.secondReviewLines ?? [])];
  const screenshots = verdict.drawers.screenshots === undefined ? [] : context.browserEvidenceLines?.filter((line) => typeof line === "string" && line !== "" && !/[\r\n]/u.test(line)) ?? [];
  const used = usedDrawerLines(context.lessonsUsed, at >= 3 ? 0 : 10);

  const drawers = [
    ...(verdict.drawers.requirements === undefined ? [] : details(verdict.drawers.requirements, bodyOf(requirementsBody.length === 0 ? ["No requirement table was recorded."] : requirementsBody))),
    // A task whose AI evaluation got worse keeps the AI evidence (the label, the counts, the question that broke a safety rule) in the drawer even at the last shrink level: it is bad news with detail the list above cannot hold.
    ...details(verdict.drawers.checks, at >= 4 && verdict.items.some((item) => item.kind === "eval_worse") && evidenceOpen.length > 0 ? [DRAWER_LEFT_OUT, "", ...evidenceOpen] : bodyOf(checksBody.length === 0 ? ["No checks were recorded for this code."] : checksBody)),
    // The step that stopped the task's own setup is in the summary line, so it shows with the drawer closed (and stays at every shrink level); its output is in the drawer.
    ...details(setupDrawerSummary(verdict.drawers.setup, context.setupFailure), bodyOf(setupBody)),
    ...details(verdict.drawers.reviews, bodyOf(reviewsBody)),
    ...(verdict.drawers.screenshots === undefined ? [] : details(verdict.drawers.screenshots, bodyOf(screenshots))),
    ...(verdict.drawers.used === undefined ? [] : details(verdict.drawers.used, bodyOf(used))),
  ];
  const environment = environmentListLines(rows);
  const lines = [`## ${verdict.heading}`, "", ...environment, ...six, "", ...list, ...(input.setupChange ?? []), ...drawers, ...(input.linearCloseLine === undefined ? [] : [input.linearCloseLine])];
  return { verdict, lines };
}
