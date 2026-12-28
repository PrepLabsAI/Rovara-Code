// Rung 1 of the zero-setup ladder, the part that runs (owner decision 2026-12-10): the independent review of a test Rovara wrote in its own change, asked ONCE for the code of a task, kept, and read back by every page that
// words the proof. The rules are pure (`contracts/test-requirement-proof.ts`, `contracts/requirement-proof-rule.ts`); the reviewer is `test-review.ts`; the table reads the result through `ProofContext.testRules`.
//
// WHEN       `verifyPublishedChanges` calls `runTestReviews` once per candidate, after the code host's files are read and before the description is written, so the first description that carries a Proof table already
//            has the review (or the fixed words for why there is none). The merge sweep asks again for a verified code with no settled review (`changed-files.ts` `reviewOwedTests`, beta 1212): a publication that read no
//            test proof yet owed none, and nothing else ever asked.
// WHICH      ONE review per test check (owner 1212), asked for every requirement the check covers, named or inherited, and answered PER REQUIREMENT id (REVIEW PER REQUIREMENT 1214): each answer is kept under its own requirement's
//            key and answers for that requirement alone; only for a requirement the pure rule has taken as far as the review (a check carrying Rovara's own tests is linked to it, TESTPROOF measured the test failing on the original code, or passing there for a requirement to keep, the naming or refusal rule held):
//            a test that fails an earlier rule is never paid a review (`reviewVerdict` comes last). A requirement added or reworded later has no answer under its key, so it is asked; a row kept under older review rules
//            (`TEST_REVIEW_RULES_VERSION`) is read as nothing reviewed and asked again.
// WHO        A separate model call (`reviewRovaraTest`), on the model the checking stage's rule picks, through the install's `tierReviewCall`, metered by the install's `tierReviewMeter` and counted in the per-head and per-task caps
//            of reviewer calls (`tier-review-budget.ts`) exactly as the lighter flow's reviewers are. No review runs without a meter answer: an install with no `tierReviewMeter` has no review ("could not check"), never an unmetered one.
// FAIL CLOSED A reviewer that is not wired, a missing meter, a refusal, a limit, a timeout or an answer that does not read is recorded as `{ ran: false, failure }` and read as "could not check": never proven. A review that was paid for
//            (an answer, an answer that did not read, or a call sent and not answered in time) is kept in a row of its own and never asked again for the same code. A review that was NOT paid for (an outage, a missing model or reviewer, a refused model, a spending or
//            call limit) is asked again on the next verification of the same code, at most `TEST_REVIEW_ATTEMPTS_MAX` times for a test (the attempts are counted in the row); after that it stays "could not check". A proof the worker stamped with the rules version (`PROOF_RULES_VERSION`) and that has NO kept row (a read before the review ran, a throw before the
//            row was written, a row that does not read) is read by the table with the rules live and nothing reviewed: "review pending", never Proven (`proof-table.ts` `testRequirementInputOf`). Only a proof with no stamp (verified
//            before the rules) keeps the old reading.
import { createHash, randomUUID } from "node:crypto";
import { DEFAULT_PAGE_MEASURE_POLICY, REVIEW_RULES_SINCE, change, isTestPath, untrustedDoubtedCheckIds, untrustedDoubtsOf, type PlanDocument, keepShownByControl, ruleReadsAsKeep, testRequirementControlRunsOf, type PlanClaim, type TestRequirementControlRun, linkedTestItemsOf, PROOF_RULES_VERSION, readTestReviewVerdict, TEST_REVIEW_RULES_VERSION, testReviewKeyForRequirement, TestProofSchema, when, type ChangedTestSource, type TestRequirementItem, type DocumentKey, type StoredDocument, type TestReviewOutcome, type WorkflowSnapshot } from "@agentx/contracts";
import { runPackOfTask, withRunPack } from "./run-pack.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { log } from "../task-flow/support.js";
import { checkIdOfProofItem, doubtTextFor, failedOnOldChecksOf, keepReadingOf, planRuleCheckProves } from "../proof/proof-table.js";
import { proofParts, recordedCheckIdsOf, type ProofContext } from "../proof/proof-section.js";
import { answersThatCount, checkScopeOf, testFilesOfCheck, type CheckScope, type KeptReviewOutcome } from "../proof/check-test-files.js";
import { withoutChecks } from "../proof/settle-doubts.js";
import { withKeptTestProof } from "../proof/kept-test-proof.js";
import { pageMeasureReviewDigestOf, withKeptPageMeasureReviews } from "../proof/kept-page-measure-reviews.js";
import { PAGE_REVIEW_PROMPT_DIGEST } from "./page-check-review.js";
import { providedAwsServicesOf, withKeptTestServices } from "../proof/kept-test-services.js";
import type { ChangedFilesRead } from "../proof/pull-request-body.js";
import { REVIEW_PATCH_MAX_CHARS, REVIEW_TIMEOUT_MS } from "../decisions/tier-reviewer.js";
import { checkingModelOf, tierReviewTask, type CheckingModel, type TierMeterAnswer } from "./tier-review-calls.js";
import type { ReplyFormat } from "./review-reply-schemas.js";
import { REVIEWER_CALLS_PER_HEAD_MAX, REVIEWER_CALLS_PER_TASK_MAX, reserveReviewerCall } from "./tier-review-budget.js";
import { ANSWER_CUT, ANSWER_CUT_AGAIN, FORMAT_UNANSWERED, NOT_ANSWERED, reviewCallPromptBytes, reviewRovaraTest, SENT_UNANSWERED, STARTUP_UNCLEAR, type ReviewedRequirement, type TestReviewAnswers, type TestReviewInput, type TestReviewResults } from "./test-review.js";
import { PROSE_PATH, sourceHasStartupHook } from "./startup-coverage.js";
import { EMPTY_REVIEW_CONTEXT, REVIEW_CONTEXT_FILE_MAX_CHARS, REVIEW_CONTEXT_FILES_MAX, REVIEW_CONTEXT_MAX_CHARS, fileHeadOf, reviewContextOf, severalRepositoriesIn, type HeadFileReader, type ReviewContext, type ReviewContextFile } from "./test-review-context.js";
import { proofWithVisionAt } from "./vision-review.js";
import { kindReviewRequirementsOf } from "./kind-review.js";
import { kindReviewKeyFor } from "../proof/row-kind.js";
import { taskHasEnded } from "../proof/review-owed.js";
import { readUnavailable, watchUnavailable } from "../read-unavailable.js";
import { watchedReads } from "./watched-reads.js";
import { lookAtVerifiedRow, type VerifiedLook } from "./verified-files.js";
import { everyChangedRepositoryHasPullRequest, isSeveralRepositories, verifiedReadCovers } from "./repository-coverage.js";

/** Where the reviews of a candidate are kept. */
export const testReviewsKey = (workspace: DocumentKey, candidateDigest: string): DocumentKey => ({ ...workspace, sk: `TEST_REVIEWS#${candidateDigest}` });

/** The most characters of one test file, and of all of them, kept for the rules that read a test's text (naming, a refusal). */
const SOURCE_FILE_MAX_CHARS = 12_000;
const SOURCES_MAX_CHARS = 120_000;

/**
 * E2E-C W9: the failure kept for a review the merge sweep ended without an answer (its looks used up, or its time past: `changed-files.ts` `reviewOwedTests`). Final for the same code, and read like any review that could not run:
 * "Couldn't check: Rovara's test could not be reviewed", never "being reviewed" for good and never a pass. No call is made for it.
 */
export const TEST_REVIEW_GAVE_UP = "gave_up";

/**
 * E2E-C W9: the longest an owed review of Rovara's own test stays unsettled after the code was verified. Past it (or past `TEST_REVIEW_SWEEPS_MAX` looks) the sweep ends every review still owed with a final "couldn't check"
 * (`TEST_REVIEW_GAVE_UP`), so a requirement never reads "being reviewed" for good. Shorter than the Check's own limit (`ROVARA_CHECK_STALE_MS`, four hours), so the card says which requirements could not be checked.
 * (Defined here, the lower module, so the readers of the proof can end a hold at the same time with no import cycle; `changed-files.ts` re-exports it.)
 */
export const TEST_REVIEW_GIVE_UP_MS = 2 * 3_600_000;

/** How many times one requirement's review is asked for the same code when the asking fails without an answer. After this many it stays "could not check". */
export const TEST_REVIEW_ATTEMPTS_MAX = 3;

/** The failures that are final for the same code: the answer was paid for but did not read (`malformed`), or the code itself cannot be reviewed (nothing to read, too much to read), or a call was sent and not answered in time (`sent_unanswered`: it may be paid for). Every other failure is an outage before any request went out, a missing model or reviewer, a refused model or a limit: not paid for, so asked again. */
// Built on first use, not at load: test-review.ts reaches this module through an import cycle (tier-review-calls -> step-model -> changed-files), so at this module's load its constants can still be undefined, and a set
// built then held `undefined` in place of `sent_unanswered` and `not_answered` (a paid answer was then asked again; seen in a shared-module test run).
let finalFailures: ReadonlySet<string> | undefined;
const finalFailuresOf = (): ReadonlySet<string> => (finalFailures ??= new Set(["malformed", "empty", "too_large", SENT_UNANSWERED, STARTUP_UNCLEAR, NOT_ANSWERED, TEST_REVIEW_GAVE_UP, ANSWER_CUT_AGAIN]));

/**
 * A kept review that is never asked again: a review that ran, a paid failure, or any failure that has been asked `TEST_REVIEW_ATTEMPTS_MAX` times. OP-FIVE: a cut answer (`ANSWER_CUT`) is asked once more whatever outages came before it, so
 * the attempts do not settle it before one more; it ends by being cut again (`ANSWER_CUT_AGAIN`, final) or by the attempts one past the most (an outage after the cut keeps it a cut, so it cannot be asked for ever).
 */
export const reviewIsSettled = (outcome: TestReviewOutcome, attempts: number): boolean => outcome.ran || finalFailuresOf().has(outcome.failure) || attempts >= (outcome.failure === ANSWER_CUT ? TEST_REVIEW_ATTEMPTS_MAX + 1 : TEST_REVIEW_ATTEMPTS_MAX);

/**
 * OP-FIVE: what is kept for a requirement whose review gave `outcome`, after `earlier` (what was kept before). A cut answer after a cut answer is final (`ANSWER_CUT_AGAIN`); an outage or a not-set-up failure after a cut stays the cut
 * (the one re-ask is not used up by it, and a later cut is then the second: a paid answer is never bought a third time); anything else is as it came.
 */
export function outcomeAfterCut(earlier: TestReviewOutcome | undefined, answered: TestReviewOutcome): TestReviewOutcome {
  // OP-RULES 1227 (H2): a reply that did not read and was not asked again (`withUnreadableReasked`) is kept as the final `ANSWER_CUT_AGAIN`. A `malformed` already kept (by a server before this rule) stays final as it is: its text was never kept, so nobody can say it showed no "no".
  const outcome: TestReviewOutcome = !answered.ran && answered.failure === "malformed" ? { ran: false, failure: ANSWER_CUT_AGAIN } : answered;
  if (earlier === undefined || earlier.ran || earlier.failure !== ANSWER_CUT || outcome.ran) return outcome;
  if (outcome.failure === ANSWER_CUT) return { ran: false, failure: ANSWER_CUT_AGAIN };
  // OP-HOLD 1225 (hole 3): an outage, or an install that is not set up (`no_meter`, `no_model`, `no_reviewer`), is not an answer: it must not erase the kept cut, or a later cut reads as the first again and a third paid answer is bought.
  // Only a final failure replaces it.
  return finalFailuresOf().has(outcome.failure) ? outcome : earlier;
}

type KeptRules = NonNullable<ProofContext["testRules"]>;
/**
 * What the row keeps: the rules the table reads, and how many times each requirement's review was asked (a row without the count was asked once). `stale`: the row was kept under an older proof rules version than the proof it is read for
 * (ONE-PROOF-PATH P3, INTENT I-2c): its reviews judged another measurement, so none of them is read (the requirement reads "being reviewed") and every one is asked again; the first new answer clears the row (`keepReview`).
 */
export interface KeptRow { rules: KeptRules; attempts: Record<string, number>; stale?: true; /** The keys an asker noted as owed before it asked (`noteOwed`); a key here with no kept answer was owed and never answered. */ owed?: readonly string[] }
/** Whether the review kept for this requirement is settled: kept, and a review that ran, a paid failure, or one asked the most times. A requirement with no kept review is not settled. */
export const isSettledIn = (kept: KeptRow, claimId: string): boolean => { const outcome = kept.rules.reviews[claimId]; return outcome !== undefined && reviewIsSettled(outcome, kept.attempts[claimId] ?? 1); };
/**
 * Whether anything kept for this code is still owed another ask: a kept answer that is not settled, or a key an asker noted as owed and never answered (beta 1214: the pass that asked ran out before the answer was kept, and a row
 * whose kept answers were all settled read "settled", so the missing one was never asked again and the card said "Rovara is still checking the tests" for 8 hours).
 */
const hasUnsettled = (kept: KeptRow): boolean => Object.keys(kept.rules.reviews).some((claimId) => !isSettledIn(kept, claimId)) || (kept.owed ?? []).some((key) => kept.rules.reviews[key] === undefined);

/** The lines a patch adds, without the diff's own marks: what the change put into a test file, as text. */
export function addedTextOf(patch: string): string {
  return patch.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).map((line) => line.slice(1)).join("\n");
}

/** The text the change added to each of its test files, bounded. A file with no patch from the host has no text (the rules read it as naming nothing). */
export function testSourcesOf(files: ReadonlyArray<{ path: string; patch?: string | undefined; status?: string | undefined }>): ChangedTestSource[] {
  const sources: ChangedTestSource[] = [];
  let total = 0;
  for (const file of files) {
    if (!isTestPath(file.path) || file.status === "removed") continue;
    const source = addedTextOf(file.patch ?? "").slice(0, SOURCE_FILE_MAX_CHARS);
    if (total + source.length > SOURCES_MAX_CHARS) break;
    total += source.length;
    sources.push({ path: file.path, source });
  }
  return sources;
}

const outcomeOf = (value: unknown): KeptReviewOutcome | undefined => {
  if (value === null || typeof value !== "object") return undefined;
  const entry = value as { ran?: unknown; failure?: unknown; verdict?: unknown; scoped?: unknown };
  if (entry.ran === false && typeof entry.failure === "string" && entry.failure !== "") return { ran: false, failure: entry.failure.slice(0, 40) };
  if (entry.ran === true) {
    const verdict = readTestReviewVerdict(entry.verdict);
    return verdict === undefined ? undefined : { ran: true, verdict, ...(entry.scoped === true ? { scoped: true as const } : {}) };
  }
  return undefined;
};

/**
 * REVIEW PER REQUIREMENT (1214): the digest of the words a requirement was shown to the reviewer in. Kept beside each answer (`askedTexts`), so an answer is read only while the requirement still says what it said when it was
 * asked: a requirement whose words were edited since reads as not asked and is asked again, never answered by a review of its older words.
 */
export const requirementTextDigest = (text: string): string => createHash("sha256").update(`rovara-test-review-requirement/v1\n${text}`).digest("hex").slice(0, 32);
/** The requirement's id in a per-requirement key (`testReviewKeyForRequirement`): what follows the last `#claim:`; undefined for any other key. */
const claimIdOfKey = (key: string): string | undefined => { const at = key.lastIndexOf("#claim:"); return key.startsWith("check:") && at > 0 ? key.slice(at + "#claim:".length) : undefined; };
const flatClaims = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flatClaims(claim.children ?? [])]);
/** Each requirement's words in the plan, by id: what a kept answer is held against. */
export const claimTextsOf = (plan: { claims: readonly PlanClaim[] } | undefined): ReadonlyMap<string, string> | undefined => (plan === undefined ? undefined : new Map(flatClaims(plan.claims).map((claim) => [claim.id, claim.text])));

/** The proof rules version a row was kept under (a row with none is older than every stamped proof). */
const rulesOfRow = (row: Record<string, unknown>): number => (typeof row["proofRules"] === "number" ? row["proofRules"] : 0);
/** The review rules version a row was kept under (a row with none was kept by the per-check review, version 1). */
const reviewRulesOfRow = (row: Record<string, unknown>): number => (typeof row["reviewRules"] === "number" ? row["reviewRules"] : 1);
/** The rules version a proof was measured under, or undefined when it has none or does not read (then no kept review is stale for it: the reading it always had). */
export const proofRulesOf = (testProof: unknown): number | undefined => { const parsed = TestProofSchema.safeParse(testProof); return parsed.success ? parsed.data.proofRules : undefined; };

/**
 * The row kept for this code, read back whole or not at all (a row that does not read is no row: the requirement then reads "nobody has reviewed Rovara's test yet"). Never throws. `proofRules`: the version of the proof the row is read
 * for; a row kept under an older one is `stale` (see `KeptRow`). `texts`: the plan's words for each requirement; an answer kept for words that are not the requirement's words now (edited since, or not recorded) is left out, so
 * the requirement reads as not asked and is asked again.
 */
export async function readKeptRow(deps: Pick<TaskFlowDeps, "store">, workspace: DocumentKey, candidateDigest: string, proofRules?: number, texts?: ReadonlyMap<string, string>): Promise<KeptRow | undefined> {
  try {
    const row = await deps.store.get(testReviewsKey(workspace, candidateDigest));
    if (row === undefined || row["candidateDigest"] !== candidateDigest || row["reviews"] === null || typeof row["reviews"] !== "object" || !Array.isArray(row["testSources"])) return undefined;
    const answers = answersOfRow(row, texts);
    if (answers === undefined) return undefined;
    const { reviews, attempts } = answers;
    const testSources = (row["testSources"] as unknown[]).flatMap((entry): ChangedTestSource[] => {
      const source = entry as { path?: unknown; source?: unknown };
      return typeof source.path === "string" && typeof source.source === "string" ? [{ path: source.path, source: source.source }] : [];
    });
    // REVIEW PER REQUIREMENT (1214): a row kept under the per-check review answered requirements it was never shown; it is stale whatever the proof's stamp, so every requirement is asked again (never skipped).
    if ((proofRules !== undefined && rulesOfRow(row) < proofRules) || reviewRulesOfRow(row) < TEST_REVIEW_RULES_VERSION) return { rules: { reviews: {}, testSources }, attempts: {}, stale: true };
    const owed = Object.keys(mapOf(row["owed"]));
    return { rules: { reviews, testSources }, attempts, ...(owed.length === 0 ? {} : { owed }) };
  } catch {
    return undefined;
  }
}

const mapOf = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" ? value as Record<string, unknown> : {});
/** The kept answers of a row and how often each was asked, leaving out an answer asked for other words than the requirement has now; undefined when one does not read (the whole row is then no row). */
function answersOfRow(row: Record<string, unknown>, texts: ReadonlyMap<string, string> | undefined): { reviews: Record<string, KeptReviewOutcome>; attempts: Record<string, number> } | undefined {
  const reviews: Record<string, KeptReviewOutcome> = {};
  const attempts: Record<string, number> = {};
  const counted = mapOf(row["attempts"]);
  const asked = mapOf(row["askedTexts"]);
  for (const [key, value] of Object.entries(row["reviews"] as Record<string, unknown>)) {
    const outcome = outcomeOf(value);
    if (outcome === undefined) return undefined;
    if (texts !== undefined && !askedForTheseWords(key, asked[key], texts)) continue;
    const count = counted[key];
    attempts[key] = typeof count === "number" && Number.isInteger(count) && count >= 1 ? count : 1;
    reviews[key] = outcome;
  }
  return { reviews, attempts };
}

/** Which changed test files each check ran, for this task's plan and proof: the table's own reading of it (`proof-table.ts` `withCheckScope`). */
const scopeOf = (proof: ProofContext, workflow: Partial<WorkflowSnapshot> & Pick<WorkflowSnapshot, "candidate">): CheckScope | undefined =>
  proof.plan === undefined ? undefined : checkScopeOf({ plan: proof.plan, testProof: proof.testProof, candidateDigest: workflow.candidate?.digest, recordedCheckIds: recordedCheckIdsOf(workflow as WorkflowSnapshot), doubtedCheckIds: [...untrustedDoubtedCheckIds(workflow.checkPolicy), ...untrustedDoubtsOf(workflow.checkPolicy).map((doubt) => doubt.checkId)] });

/**
 * The row with the answers that count for the check they are kept under (`answersThatCount`): an answer of the time every review was shown every changed test file reads as not asked where it may rest on a file only a doubted check runs. Every reader and the asker
 * read the row through this, so an answer the table does not read is one the asker asks for. A mark stays on the answers left, for the table's own reading. In a change in several repositories the row's test text does not say which repository a
 * file is in, so no answer of that time counts.
 */
export function rowThatCounts(row: KeptRow | undefined, proof: ProofContext | undefined, workflow: Partial<WorkflowSnapshot> & Pick<WorkflowSnapshot, "candidate">): KeptRow | undefined {
  const scope = proof === undefined ? undefined : scopeOf(proof, workflow);
  if (row === undefined || scope === undefined) return row;
  const files = row.rules.testSources.map((file) => ({ path: file.path, text: file.source }));
  const counted = answersThatCount(row.rules.reviews, isSeveralRepositories(workflow) ? { ...scope, checks: new Map(), tests: new Map() } : scope, files);
  const counts = (key: string): boolean => counted[key] !== undefined;
  const left = <T>(record: Readonly<Record<string, T>>): Record<string, T> => Object.fromEntries(Object.entries(record).filter(([key]) => counts(key)));
  return { ...row, rules: { ...row.rules, reviews: left(row.rules.reviews) }, attempts: left(row.attempts) };
}

/** Whether a kept answer was asked for the words its requirement has now: the key names a requirement of the plan, and the digest kept with the answer is the digest of those words. Any other key (an older shape) is never read. */
function askedForTheseWords(key: string, digest: unknown, texts: ReadonlyMap<string, string>): boolean {
  const claimId = claimIdOfKey(key);
  const text = claimId === undefined ? undefined : texts.get(claimId);
  return text !== undefined && typeof digest === "string" && digest === requirementTextDigest(text);
}

/** Whether the reviews of this code are kept and settled (`settled`: none is owed another ask), kept with one still owed (`unsettled`), or not kept at all (`none`). Never throws. */
export async function testReviewsState(deps: Pick<TaskFlowDeps, "store">, workspace: DocumentKey, candidateDigest: string): Promise<"settled" | "unsettled" | "none"> {
  // A row kept under an older rules version than this code's may be stale for the proof the sweep holds: "unsettled", so the sweep reads the proof and asks again when it is (bounded by its own count of tries).
  const kept = await readKeptRow(deps, workspace, candidateDigest, PROOF_RULES_VERSION);
  if (kept?.stale === true) return "unsettled";
  if (kept === undefined) return "none";
  if (hasUnsettled(kept)) return "unsettled";
  // A claim still on the store is an ask that started and never finished (its asker stopped before it kept the answer and gave the claim back): a row kept before asks noted what they owed (`noteOwed`) says "settled" for it.
  return await askLeftUnfinished(deps, workspace, candidateDigest) ? "unsettled" : "settled";
}

/** Whether a review claim is still kept for this code (one held now, or one left by an asker that stopped). False when the read fails: the next sweep reads it again. */
async function askLeftUnfinished(deps: Pick<TaskFlowDeps, "store">, workspace: DocumentKey, candidateDigest: string): Promise<boolean> {
  try {
    const page = await deps.store.query({ pk: workspace.pk, sk: { op: "beginsWith", prefix: `TEST_REVIEW_CLAIM#${candidateDigest}#` }, limit: 1 });
    return page.items.length > 0;
  } catch {
    return false;
  }
}

/** The reviews kept for this code, read back whole or not at all. Never throws. */
export async function readKeptTestRules(deps: Pick<TaskFlowDeps, "store">, workspace: DocumentKey, candidateDigest: string, proofRules?: number, texts?: ReadonlyMap<string, string>): Promise<KeptRules | undefined> {
  return (await readKeptRow(deps, workspace, candidateDigest, proofRules, texts))?.rules;
}

/** The proof context with the rules live for this code (the kept reviews and test text). With none kept it is unchanged: a stamped proof is then read with nothing reviewed by the table itself (fail closed), an unstamped one as it always was. */
export function withTestRules(proof: ProofContext | undefined, rules: KeptRules | undefined): ProofContext | undefined {
  return proof === undefined || rules === undefined ? proof : { ...proof, testRules: rules };
}

/**
 * OP-HOLD 1225: whether a review of this code is, or will be, askable by the review pass (`changed-files.ts` `publishedAndOpen`'s gate, minus the one part that is only a matter of time): a version 1.1.0 task that is not closed
 * or merged, with no pull request that is merged or closed. No pull request yet (not published), or one still on the code before this (a push that has not landed), is NOT a reason to say nothing is owed: the
 * review is certain to be asked once the pull request holds this code and the files are verified, and until then the card must not read Ready. A BLOCKED task is asked all the same (the pass is not gated by the task's state).
 */
function reviewsCanBeAskedLater(task: AskedTask, workflow: Partial<WorkflowSnapshot>): boolean {
  return workflow.definitionVersion === "1.1.0" && !taskHasEnded(task, workflow);
}

/** The task fields the set of owed reviews reads beyond the ones every reader has. */
type AskedTask = Pick<TaskRecord, "workspaceId" | "ownerKey" | "taskId"> & { closedAt?: string | undefined };

/**
 * OP-HOLD 1225, the cheap half: the requirements any test review key of this code could still be asked for: a check the plan links to a requirement, measured by the proof (or, for a requirement to keep, shown by a control run),
 * with no settled answer kept under its key. Pure, no read, and a SUPERSET of what the asker asks (`owedTestChecks` asks only the requirements the table reads `review_not_asked`, through `testChecksOf`): empty means the
 * code never builds the table again for this. It is also what is known before the files are verified, when the asker's own reading (which needs the list) cannot be made yet.
 */
function testKeyClaimsOf(proof: ProofContext, workflow: Pick<WorkflowSnapshot, "candidate" | "checkPolicy" | "verification">, row: KeptRow | undefined): string[] {
  const parsed = TestProofSchema.safeParse(proof.testProof);
  if (proof.plan === undefined || !parsed.success || parsed.data.candidateDigest !== workflow.candidate?.digest) return [];
  const recorded = recordedCheckIdsOf(workflow as WorkflowSnapshot);
  const measured = new Set(parsed.data.items.filter((item) => item.verdict !== "not_applicable").flatMap((item) => { const checkId = checkIdOfProofItem(item.checkId, recorded); return checkId === undefined ? [] : [checkId]; }));
  const controlled = (parsed.data.controlRuns ?? []).length > 0;
  return [...new Set(Object.entries(planRuleCheckProves(proof.plan)).filter(([checkId]) => measured.has(checkId) || controlled).flatMap(([checkId, claimIds]) => claimIds.filter((claimId) => row === undefined || !isSettledIn(row, testReviewKeyForRequirement(checkId, claimId)))))];
}

/** The requirements whose test review the asker (`reviewsOf` -> `owedTestChecks`) will ask: its own function over the same table it reads (every key empty, so each requirement reads as the review is the next thing owed), less the keys settled. */
export function owedTestReviewIdsOf(proof: ProofContext, workflow: WorkflowSnapshot, read: ChangedFilesRead, row: KeptRow | undefined): string[] {
  // The table the asker reads is the one with NO hold applied (`testReviewOwed` cleared): it asks for what is owed, never for what is held.
  const live = withTestRules({ ...proof, testReviewOwed: undefined }, { reviews: {}, testSources: row?.rules.testSources ?? [] });
  const parts = live === undefined ? undefined : proofParts(workflow, live, read);
  if (live === undefined || parts === undefined) return [];
  return [...owedTestChecks(live, workflow, parts, row).values()].flatMap((entry) => entry.requirements.map((requirement) => requirement.id));
}

/** The requirements whose kind review the asker (`kindReviewsOf`) will ask: every tagged requirement with no settled answer under its key. */
export const owedKindReviewIdsOf = (proof: ProofContext, row: KeptRow | undefined): string[] =>
  kindReviewRequirementsOf(proof.plan?.claims ?? []).filter((requirement) => row === undefined || !isSettledIn(row, kindReviewKeyFor(requirement.id))).map((requirement) => requirement.id);

/** Every requirement id of the plan: what a read that failed holds (it cannot say which are owed, so none is shown as proven). */
const allRequirementIdsOf = (proof: ProofContext): string[] => flatClaims(proof.plan?.claims ?? []).map((claim) => claim.id);

/**
 * OP-HOLD 1225 (option H): THE one fact. The requirement ids whose test review or kind review is truly still going to be asked for this code, computed by the asker's own functions (`owedTestReviewIdsOf`, `owedKindReviewIdsOf`) over the
 * proof every surface reads, so a reader and the asker cannot disagree, and never guessed from the reason that won a row. A review that is CERTAIN to be asked later is owed now, so the card never reads Ready before it:
 *   - before the files are verified (no verified row), with no pull request yet, or with the pull request still on the code before this one: kind reviews need no list, and for tests what is known without it (`testKeyClaimsOf`,
 *     a superset, conservative) is owed, until the asker can ask and says exactly;
 *   - a look at the verified row that FAILED holds every requirement (fail closed: nothing is shown as proven on a read nobody could make).
 * Empty:
 *   - for a task the pass will never ask for (merged, closed, released, a pull request merged or closed: `reviewsCanBeAskedLater`);
 *   - for old code: no kept row and a proof with no rules stamp, which is read with no review at all (`testRequirementInputOf`);
 *   - for a key the plan no longer needs, or a settled one (an answer, a final failure, the attempts used: `isSettledIn`): the asker does not ask it;
 *   - once the sweep ended the code's reviews (`testReviewGaveUp`: the asker no longer asks), or `TEST_REVIEW_HOLD_MS` is past: counted from the verify when the code is verified (the asker's own clock), else from when the
 *     checks of this code were recorded (`workflow.verification.recordedAt`, the earliest time the code has), so a verify that never succeeds, a pull request never opened or one that never takes the push ends the hold too.
 *     A verified row with NO time of its own (an older row) is bounded as the asker is, by its looks (`testReviewGaveUp`).
 * `known`: the look at the verified row when the caller has already made it (no second read, whatever it found). The cheap checks come first: a code with every review settled reads nothing and builds nothing.
 */
export async function reviewsStillOwed(deps: Pick<TaskFlowDeps, "store" | "companyId"> & { now?: TaskFlowDeps["now"] | undefined }, task: AskedTask, workflow: Partial<WorkflowSnapshot> & Pick<WorkflowSnapshot, "candidate">, at: { proof: ProofContext; row: KeptRow | undefined; stamped: boolean; known?: VerifiedLook | undefined }): Promise<string[]> {
  return (await reviewsOwedState(deps, task, workflow, at)).owed;
}

/** What the reviews of this code are at this moment: `owed` (held as "being reviewed": they will be asked) and `neverAsked` (the hold's bound ended with the code never verified: they read "Couldn't check"). Never both. */
export interface ReviewsOwedState { owed: string[]; neverAsked: string[]; /** Late checks after the earlier clock ended (`lateChecksAfterEnd`): a requirement that reads Proven is not held for them. */ keepsProven?: true }
const NONE_OWED: ReviewsOwedState = { owed: [], neverAsked: [] };

/** `reviewsStillOwed`, with the one state the bound can leave a code in that is not "owed": see `holdOf`. */
export async function reviewsOwedState(deps: Pick<TaskFlowDeps, "store" | "companyId"> & { now?: TaskFlowDeps["now"] | undefined }, task: AskedTask, workflow: Partial<WorkflowSnapshot> & Pick<WorkflowSnapshot, "candidate">, at: { proof: ProofContext; row: KeptRow | undefined; stamped: boolean; known?: VerifiedLook | undefined }): Promise<ReviewsOwedState> {
  const digest = workflow.candidate?.digest;
  const { proof, row } = at;
  if (digest === undefined || proof.plan === undefined || !reviewsCanBeAskedLater(task, workflow)) return NONE_OWED;
  // Old code: no kept row and no rules stamp: the table reads no review at all, and nothing here changes that.
  if (row === undefined && !at.stamped) return NONE_OWED;
  const kinds = owedKindReviewIdsOf(proof, row);
  const testKeys = testKeyClaimsOf(proof, workflow, row);
  if (kinds.length === 0 && testKeys.length === 0) return NONE_OWED;
  const seen = at.known ?? await lookAtVerifiedRow(deps, task.workspaceId, digest, workflow);
  if (seen.state === "failed") return { owed: allRequirementIdsOf(proof), neverAsked: [] };
  const look = wholeChangeLook(seen, workflow);
  const hold = holdOf(deps, workflow, digest, look);
  if (hold === "ended") return NONE_OWED;
  // The pull request holds this code and its files are verified: the asker's own reading. Otherwise what is known without them.
  const pullRequests = workflow.pullRequests ?? [];
  const found = look.state === "found" ? look.row : undefined;
  const askable = found !== undefined && pullRequests.length > 0 && pullRequests.every((entry) => entry.candidateDigest === digest) && everyChangedRepositoryHasPullRequest(workflow);
  const tests = !askable ? testKeys : owedTestReviewIdsOf(proof, workflow as WorkflowSnapshot, found.read, row);
  return owedStateOf(hold, { tests, kinds, late: lateChecksAfterEnd(workflow, digest, found?.verifiedAt ?? Number.NaN) });
}

/** OP-ALLREPOS 1226: a list read from only some of a change's repositories is no list: the hold is counted as if none was verified (bounded by the checks' own time, then "Couldn't check"). Any other look is as it was. */
const wholeChangeLook = (look: VerifiedLook, workflow: Parameters<typeof verifiedReadCovers>[1]): VerifiedLook => (look.state === "found" && !verifiedReadCovers(look.row, workflow) ? { state: "missing" } : look);

/** The state the hold leaves the owed reviews in: held (`owed`), or never asked past the bound. Late checks after the earlier clock ended (`lateChecksAfterEnd`) restart the test reviews only, and hold no row that reads Proven. */
function owedStateOf(hold: "held" | "unasked", at: { tests: readonly string[]; kinds: readonly string[]; late: boolean }): ReviewsOwedState {
  const ids = [...new Set([...at.tests, ...(at.late ? [] : at.kinds)])];
  if (at.late && ids.length === 0) return NONE_OWED;
  return hold === "unasked" ? { owed: [], neverAsked: ids } : { owed: ids, neverAsked: [], ...(at.late ? { keepsProven: true as const } : {}) };
}

/**
 * OP-REPOS 1225: the time the reviews of this code are counted from, for the hold and for the asker's own limit alike (`changed-files.ts` `pastReviewTime`): the LATER of the code's verify (`verifiedAt`) and the time its checks were
 * recorded (`workflow.verification.recordedAt`), the latter only when that record is for THIS code. The reviews are of the tests the checks report, so checks recorded after the verify (a base merge, then checks rerun more than the
 * limit later) start the clock; counting from the verify alone ended them before they were reported, and they were never asked. A verify with no time of its own (an older row) has none: it is bounded by its looks, as before (NaN).
 */
export function reviewClockOf(workflow: Partial<Pick<WorkflowSnapshot, "verification">>, digest: string, verifiedAt: number): number {
  if (Number.isNaN(verifiedAt)) return Number.NaN;
  const recorded = workflow.verification?.candidateDigest === digest ? Date.parse(workflow.verification.recordedAt) : Number.NaN;
  return Number.isNaN(recorded) ? verifiedAt : Math.max(verifiedAt, recorded);
}

/**
 * OP-REPOS 1225: whether the checks recorded for this code came AFTER the earlier clock (from the verify) had ended (`TEST_REVIEW_HOLD_MS` past it): by then the card could already have read a requirement Proven and the task Ready. From the stored
 * times alone, so the reader and the asker always agree. The late clock then restarts the reviews of the tests the late checks report, as `reviewClockOf` says, but never the kind reviews, and a requirement that reads Proven stays held by nothing
 * (`ReviewsOwedState.keepsProven`): nothing that could have been shown as Ready is taken back, and nothing new reads Ready. Before the earlier clock ended, the later clock applies to everything.
 */
export function lateChecksAfterEnd(workflow: Partial<Pick<WorkflowSnapshot, "verification">>, digest: string, verifiedAt: number): boolean {
  if (Number.isNaN(verifiedAt)) return false;
  const recorded = workflow.verification?.candidateDigest === digest ? Date.parse(workflow.verification.recordedAt) : Number.NaN;
  return !Number.isNaN(recorded) && recorded > verifiedAt && recorded - verifiedAt >= TEST_REVIEW_HOLD_MS;
}

/**
 * Where the hold on the reviews of this code stands, by a time that already exists: `ended` (the sweep ended the code's reviews, `testReviewGaveUp`, or the sweep's own end plus the longest ask is past, `TEST_REVIEW_HOLD_MS`, from the
 * verify; or no checks were recorded for this code, so there is nothing honest to count from); `held` (before the bound); `unasked` (no verify took within the bound of the checks recorded for this code, whether its pull request was
 * never opened, never took the push or the host never answered: the reviews were never asked, so they read "Couldn't check" and never Proven or Ready, until a later verify starts them as usual). A verified row with NO time of its own (an older row) is bounded as the asker is, by its looks (`testReviewGaveUp`).
 */
function holdOf(deps: { now?: TaskFlowDeps["now"] | undefined }, workflow: Partial<WorkflowSnapshot>, digest: string, look: VerifiedLook): "held" | "ended" | "unasked" {
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  if (look.state === "found") {
    const from = reviewClockOf(workflow, digest, look.row.verifiedAt ?? Number.NaN);
    return look.row.gaveUp === true || (!Number.isNaN(from) && nowMs - from >= TEST_REVIEW_HOLD_MS) ? "ended" : "held";
  }
  const checked = workflow.verification?.candidateDigest === digest ? Date.parse(workflow.verification.recordedAt) : Number.NaN;
  if (Number.isNaN(checked)) return "ended";
  return nowMs - checked < TEST_REVIEW_HOLD_MS ? "held" : "unasked";
}

/**
 * The owed set on the context: always SET (an earlier context's value never survives the spread), and absent-valued (`undefined`) when nothing is owed, so a context nothing is owed for compares as it always did. `ended`
 * (hole 5): the task has ended, so a review never asked reads "Couldn't check" (`withEndedReviews`); set on every read too, and absent when the task is open.
 */
const withOwedReviews = (proof: ProofContext, state: ReviewsOwedState | readonly string[], ended = false, readsFailed = false, inputsFailed = false): ProofContext => {
  const { owed, neverAsked, keepsProven } = Array.isArray(state) ? { owed: state as readonly string[], neverAsked: [] as readonly string[], keepsProven: undefined } : state as ReviewsOwedState;
  return { ...proof, testReviewOwedKeepsProven: keepsProven === true && owed.length > 0 ? true : undefined, testReviewOwed: owed.length === 0 ? undefined : owed, testReviewNeverAsked: neverAsked.length === 0 ? undefined : neverAsked, taskEnded: ended ? true : undefined, readsFailed: readsFailed ? true : undefined, inputsFailed: inputsFailed ? true : undefined };
};

/**
 * What a read that FAILED does to the context: a failed read of the proof's own records holds every requirement (fail closed); OP-EVIDENCE-HOLD 1226: so does a failed read of an INPUT of the proof (the browser run's pictures, the
 * page and measure verdicts, the plan's dry run) holds them for a task that ended too (it then reads "Couldn't check"), because any of them may have lowered a requirement. Nothing failed: the owed state as it was read.
 */
function withReadsHeld(proof: ProofContext, input: { storeReads: { failed: boolean; threw: boolean }; inputsFailed: boolean; ended: boolean; state: ReviewsOwedState }): ProofContext {
  const { storeReads, inputsFailed, ended, state } = input;
  // OP-HOLD 1225 skipped a failed read for a task that ended (a hold read "being reviewed" for good there, with nothing to ask). It now holds an ended task too, in the words of an ended task ("Couldn't check", `withEndedReviews`) and for that read only:
  // a kept disagreement the failed read would have shown must never leave a row Proven. A task that ended with every read WORKING is not held (its owed state is `NONE_OWED`, as before).
  const storeHeld = storeReads.failed || storeReads.threw;
  const holdAll = storeReads.failed || inputsFailed;
  return withOwedReviews(proof, holdAll ? { owed: allRequirementIdsOf(proof), neverAsked: [] } : state, ended, storeHeld || inputsFailed, inputsFailed);
}

/** Runs a reader of the kept proof so that a read it says it could not make (`readUnavailable`) is a failed read of this proof (`failed`), and still tells the reader above it (the task view's all-or-nothing read). */
async function unreadableAsFailed<T>(failed: string[], read: () => Promise<T>): Promise<T> {
  const said: string[] = [];
  const value = await watchUnavailable((source) => { said.push(source); }, read);
  for (const source of said) { failed.push(source); readUnavailable(source); }
  return value;
}

/** `proof` with this task's kept reviews for its current code, for every read that words the proof (the description, the verdict, the task page's counts). A read that fails leaves the context as it was. Never throws. */
export async function proofWithKeptTestRules(deps: Pick<TaskFlowDeps, "store" | "companyId"> & { now?: TaskFlowDeps["now"] | undefined; artifacts?: TaskFlowDeps["artifacts"]; evidencePackOf?: TaskFlowDeps["evidencePackOf"] }, task: AskedTask, workflow: Pick<WorkflowSnapshot, "candidate"> & Partial<WorkflowSnapshot>, given: ProofContext | undefined, known?: { verified?: VerifiedLook | undefined; inputsFailed?: true | undefined }): Promise<ProofContext | undefined> {
  const digest = workflow.candidate?.digest;
  if (given === undefined) return given;
  const ended = taskHasEnded(task, workflow);
  if (digest === undefined) return withOwedReviews(given, [], ended);
  // OP-HOLD 1225: every read of the store below is watched, whoever swallows its failure (a reader that "leaves its input out", the kept row read that says "no row"): a read that failed is never "nothing is owed".
  const failed: string[] = [];
  // OP-EVIDENCE-HOLD 1226 (round 3): the artifacts the kept readers go through (the worker's `test-proof.json`, the services' usage record) are watched too, whoever the caller is: an object that could not be READ is a failed read, a proof never made (no object) is not.
  const guarded = { ...deps, store: watchedReads(deps.store, (path) => { failed.push(path); }), ...(deps.artifacts === undefined ? {} : { artifacts: watchedReads(deps.artifacts, (path) => { failed.push(path); }) }) };
  try {
    // FX4 item 4: the evidence pack kept for this code rides on the context, so the run-inclusion rule and the record's per-test comparison read the worker's per-test report on hosted tasks too (one loader, `runPackOfTask`).
    // Review FX4: a load that fails is no pack, and ONLY no pack: it must not drop the kept reviews, measures and picture reads below (the catch at the end returns the context without them, so a page check's Proven row
    // would lose the picture check's hold or lowering). The task view's all-or-nothing read still sees the failure (`watchedReads` reports it before this catch).
    const proof = withRunPack(given, await runPackOfTask(deps, task, digest).catch(() => undefined)) ?? given;
    const location = await workspaceKeys(guarded, task.workspaceId);
    // Beta 1211: the worker's measurement of the change's new tests on the original code (`test-proof.json`), read back for this code; without it no test could prove a requirement and no review of Rovara's tests was asked.
    const measured = await unreadableAsFailed(failed, () => withKeptTestProof(guarded, { workspace: location.workspaceKey, workspaceId: task.workspaceId }, workflow, proof));
    // EMULATOR 1213: the test services of the run that checked this code (the review is told which ones Rovara provides; the pull request names them).
    const served = await unreadableAsFailed(failed, () => withKeptTestServices({ store: guarded.store, artifacts: guarded.artifacts, companyId: deps.companyId }, { workspace: location.workspaceKey, workspaceId: task.workspaceId }, workflow, measured));
    // Each kept answer is read only for the words its requirement still has (`requirementTextDigest`). The whole row is read ONCE: its answers ride on the context, and the set of owed reviews is read from the same row below.
    const row = rowThatCounts(await answersOfWholeChange(guarded, task, workflow, known, await readKeptRow(guarded, location.workspaceKey, digest, proofRulesOf(measured?.testProof), claimTextsOf(proof.plan))), measured, workflow);
    const reviewed = withTestRules(served, row?.rules);
    // BV (wiring item 5): the independent reviews of the plan's measure checks kept for this code, with the models that may never be their reviewer.
    const withMeasures = await withKeptPageMeasureReviews(guarded, task, workflow, reviewed, { measuresDigest: proof.plan === undefined ? undefined : pageMeasureReviewDigestOf(proof.plan), policyId: DEFAULT_PAGE_MEASURE_POLICY.id, ...(ended ? {} : { promptDigest: PAGE_REVIEW_PROMPT_DIGEST }) });
    // BV9: the picture check of this code rides on the same context (its kept reads, and the rows whose read is still owed), so every read of the proof sees it; it can only flag, hold or lower a row.
    const seen = await proofWithVisionAt(guarded.store, location.workspaceKey, digest, withMeasures);
    // OP-HOLD 1225: the reviews still owed, read from the context every surface reads (the asker reads the same one), on every read. A read that FAILS holds every requirement (fail closed): it is never "nothing is owed".
    if (seen === undefined) return seen;
    let threw = false;
    const state = ended ? NONE_OWED : await reviewsOwedState(guarded, task, workflow, { proof: seen, row, stamped: (proofRulesOf(measured?.testProof) ?? 0) >= REVIEW_RULES_SINCE, known: known?.verified }).catch(() => { threw = true; return { owed: allRequirementIdsOf(seen), neverAsked: [] }; });
    return withReadsHeld(seen, { storeReads: { failed: failed.length > 0, threw }, inputsFailed: known?.inputsFailed === true || given?.inputsFailed === true, ended, state });
  } catch {
    // The proof's own reads failed (the kept reviews, the test proof, the pictures): what the reviews say is not known, so no requirement reads as proven, and the next good read says what is owed.
    return withReadsHeld(given, { storeReads: { failed: true, threw: false }, inputsFailed: known?.inputsFailed === true || given?.inputsFailed === true, ended, state: NONE_OWED });
  }
}

/**
 * OP-ALLREPOS 1226: the answers kept for a change in SEVERAL repositories are read only while the list they were judged on covers every one of them. A row kept by an earlier release from the first repository's pull request alone is
 * not read (its answers were final for a half), so its requirements are asked again once the whole change is verified (`verifyPublishedChanges`). A change in one repository reads its row as it always did, with no extra read.
 */
async function answersOfWholeChange(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: AskedTask, workflow: Partial<WorkflowSnapshot> & Pick<WorkflowSnapshot, "candidate">, known: { verified?: VerifiedLook | undefined } | undefined, row: KeptRow | undefined): Promise<KeptRow | undefined> {
  if (row === undefined || !isSeveralRepositories(workflow) || workflow.candidate === undefined) return row;
  const look = known?.verified ?? await lookAtVerifiedRow(deps, task.workspaceId, workflow.candidate.digest, workflow);
  // "Missing" (no row, or a list of some of the repositories: a reader that looked with the workflow reads that as missing) and a half list both mean the answers were judged on part of the change: none is read as final.
  // Not "no row": with a proof that has no rules stamp, no row reads as the time before the review rules (Proven with no review). An empty STALE row reads as asked again, as `readKeptRow` leaves one.
  return look.state === "found" && verifiedReadCovers(look.row, workflow) ? row : { rules: { ...row.rules, reviews: {} }, attempts: {}, stale: true };
}

/**
 * OP-FIVE: the re-ask after a cut answer uses spare calls only. It is refused once its version has used HALF of the per-head count (the other half is for the first asks, a retry that is counted twice, the kind and page reviews),
 * or its task all but the calls one version's merge reviews can use (`REVIEWER_CALLS_PER_HEAD_MAX - 2`: the floor's questions or the grown tier's two reviews, each retried: the budget's own figure for an honest head). Counted with the
 * re-ask's own calls, so it cannot cross either mark. The caps themselves (16 and 50) are the budget's, unchanged.
 */
export const CUT_REASK_HEAD_CALLS_MAX = REVIEWER_CALLS_PER_HEAD_MAX / 2;
export const CUT_REASK_TASK_CALLS_MAX = REVIEWER_CALLS_PER_TASK_MAX - (REVIEWER_CALLS_PER_HEAD_MAX - 2);

/**
 * The meter of a test review's call: the task's own meter first (`deps.tierReviewMeter`, priced with the exact prompt), then the count of reviewer calls for this code (`reserveReviewerCall`, per head and per task), as the tier
 * pass does. A refusal of either is the failure of the review, never a pass. The "head" the count is kept under is this code's digest, so a test review never uses the pull request heads' allowance.
 */
export function meterOf(deps: TaskFlowDeps, task: TaskRecord, checking: CheckingModel, candidateDigest: string, promptChars: number, marks?: { perHead: number; perTask: number }): (prompt: string, format?: ReplyFormat) => Promise<TierMeterAnswer> {
  return async (prompt, format) => {
    // No meter, no review: unlike the lighter flow's reviewers, a test review is never made unmetered ("could not check").
    if (deps.tierReviewMeter === undefined) return "unavailable";
    const room = await deps.tierReviewMeter({ taskId: task.taskId, purpose: "code_review", model: checking.model, promptChars, prompt, ...(format === undefined ? {} : { format }) });
    if (room !== true) return room;
    const reserved = await reserveReviewerCall(deps, { taskId: task.taskId, head: `test-review-${candidateDigest}` }, marks ?? {});
    if (reserved === "ok") return true;
    if (reserved === "unreadable") return "unavailable";
    log(deps, { event: "test_review.call_limit", taskId: task.taskId, limit: reserved, max: reserved === "head" ? marks?.perHead ?? REVIEWER_CALLS_PER_HEAD_MAX : marks?.perTask ?? REVIEWER_CALLS_PER_TASK_MAX });
    return reserved === "task" ? "task_call_limit" : "call_limit";
  };
}

/**
 * The plan's checks the rule reads for a requirement: named for it, or a run of the test suite named for a requirement above it (`proof-table.ts` `planRuleCheckProves`, the same map the rule's `backedChecksOf` reads). Any
 * other check named for a parent is not this requirement's evidence, so it is never paid a review on this requirement's account.
 */
const linkedChecksOf = (proof: ProofContext, claimId: string): string[] =>
  proof.plan === undefined ? [] : Object.entries(planRuleCheckProves(proof.plan)).filter(([, claimIds]) => claimIds.includes(claimId)).map(([checkId]) => checkId);

/** What TESTPROOF measured for a requirement's checks, in the fixed codes the reviewer is shown (never command output). `keptTests`: the tests a control run showed a requirement to keep by (C3a), sent as they are. */
function resultsOf(proof: ProofContext, workflow: WorkflowSnapshot, checkIds: readonly string[], linked?: readonly TestRequirementItem[], keptTests?: readonly string[]): TestReviewResults {
  const items = measuredItemsOf(proof, workflow).filter((item) => checkIds.includes(item.checkId));
  // A review of ONE requirement's linked tests reads those tests' own measurement, never another test's in the same check.
  const own = linked ?? items;
  const item = own.find((entry) => entry.verdict === "proves_change") ?? own[0];
  const changedTests = [...new Set(items.flatMap((entry) => (entry.granularity === "test" && entry.test !== undefined ? [entry.test] : [])))].slice(0, 20);
  const linkedTests = (linked ?? []).slice(0, 20).map((entry) => ({ test: entry.test ?? "", original: { verdict: entry.verdict, reason: entry.reason } }));
  return {
    candidate: "passed", ...(changedTests.length === 0 ? {} : { changedTests }), ...(linked === undefined ? {} : { linkedTests }), ...(keptTests === undefined || keptTests.length === 0 ? {} : { keptTests: keptTests.slice(0, KEPT_TESTS_SHOWN_MAX) }),
    original: item === undefined ? { verdict: "not_checked", reason: "no_proof" } : { verdict: item.verdict, reason: item.reason },
  };
}

/** TESTPROOF's items for this code under the plan's check ids (the rule's own reading of them: `proof-table.ts` `testRequirementInputOf`); none when the proof is not for this code. */
function measuredItemsOf(proof: ProofContext, workflow: WorkflowSnapshot): TestRequirementItem[] {
  const parsed = TestProofSchema.safeParse(proof.testProof);
  if (!parsed.success || parsed.data.candidateDigest !== workflow.candidate?.digest) return [];
  const recorded = recordedCheckIdsOf(workflow);
  return parsed.data.items.flatMap((item) => { const checkId = checkIdOfProofItem(item.checkId, recorded); return checkId === undefined ? [] : [{ checkId, verdict: item.verdict, reason: item.reason, granularity: item.granularity, ...(item.test === undefined ? {} : { test: item.test }) }]; });
}

/** The proof's control runs (C3b) under the plan's check ids, as the rule reads them (`proof-table.ts` `testRequirementInputOf`); none when the proof is not for this code. */
function controlRunsOf(proof: ProofContext, workflow: WorkflowSnapshot): TestRequirementControlRun[] {
  const parsed = TestProofSchema.safeParse(proof.testProof);
  if (!parsed.success || parsed.data.candidateDigest !== workflow.candidate?.digest) return [];
  const recorded = recordedCheckIdsOf(workflow);
  return testRequirementControlRunsOf(parsed.data.controlRuns, (checkId) => checkIdOfProofItem(checkId, recorded));
}

/** C3a/C3b: the tests a trusted control run shows a requirement to keep by on one check (`keepShownByControl`, with the requirement's own links: the very reading of the rule), or undefined when there are none. */
const keptTestsOf = (proof: ProofContext, workflow: WorkflowSnapshot, claimId: string, checkId: string): string[] | undefined => {
  const reading = keepShownByControl(controlRunsOf(proof, workflow), checkId, proof.plan?.provesTests?.[claimId]);
  return reading?.shown === true ? reading.tests : undefined;
};

/** The most kept test ids the reviewer is shown for one review (as `changedTests` and `linkedTests`). */
const KEPT_TESTS_SHOWN_MAX = 20;

/** The requirement's own linked tests in one check (per-test proof), or undefined when the check is read as a whole for it: the same function the rule reads (`linkedTestItemsOf`). */
const linkedTestsOf = (proof: ProofContext, workflow: WorkflowSnapshot, claimId: string, checkId: string): TestRequirementItem[] | undefined =>
  linkedTestItemsOf(proof.plan?.provesTests?.[claimId], measuredItemsOf(proof, workflow), checkId);

export interface TestReviewRunInput {
  workflow: WorkflowSnapshot;
  /** OP-REPOS 1225: the checks were recorded after the earlier clock ended (`lateChecksAfterEnd`): the kind reviews are not asked again for this code. */
  kindsEnded?: true | undefined;
  proof: ProofContext | undefined;
  /** The files the code host lists, as the proof section reads them. */
  read: ChangedFilesRead;
  /** The same files with the host's patch text (the tier's files), for the test text and the diff the reviewer sees. */
  files: ReadonlyArray<{ repository?: string | undefined; path: string; patch?: string | undefined; status?: string | undefined }>;
  /** Fix 4 (1214): reads a file at the head Rovara checked, for the whole test files and the files they read (`test-review-context.ts`). Absent: the reviewer sees the diff alone. */
  readHeadFile?: HeadFileReader | undefined;
  /**
   * The store a deployed pass is built on, before the pass bounds it to its time (`aws/core-job-pass.ts`). A review's claim, its call count, the owed keys and its kept answers are written to it, as the tier reviews' are
   * (`runTierChecks`): a model call outlasts the pass's bound, and every write after it was refused (beta 1214, `test_review.not_kept PassBudgetExhausted`), so the paid answer was thrown away, the claim stayed, and the next pass
   * paid again, seven times for one task. Absent: the deps' own store.
   */
  paidStore?: TaskFlowDeps["store"] | undefined;
  /** When the pass ends (ms since the epoch): a review is not started with less than `TEST_REVIEW_START_MIN_MS` left (the next pass asks it). Absent: no end is known. */
  endsAt?: number | undefined;
  /** W9: the sweep ends every review still owed: each is kept as `TEST_REVIEW_GAVE_UP` (final), with no call and no time needed. Absent: the reviews are asked. */
  giveUp?: true | undefined;
  /** OP-FIVE: another review of this code (the kind review, a measure review, the picture check) is still owed: a re-ask after a cut answer waits (`changed-files.ts` reads it for the pass). It never holds a first ask. */
  othersOwed?: true | undefined;
  /** Batch TR: told when a review was not started because the pass's time left could not cover its call (`reviewCallFits`), so the review pass gives the task the first claim at the start of its next pass. */
  onNeedsTime?: (() => void) | undefined;
}

/**
 * L4 (review of Lane R): the time a pass keeps back, at the end of a review call, to keep the answer, give the claim back, move the due row and wake the merge row. The call is cut at the pass's end less this, so a slow call is cancelled
 * by the pass itself (it stays owed and is asked again) and never by the function's hard stop (which left its claim to go stale, and the review was paid for again about five minutes later).
 */
export const TEST_REVIEW_COMMIT_MARGIN_MS = 3_000;
/** The least a review call is given: under this it cannot answer, so it is not started (the next pass asks it). */
export const TEST_REVIEW_CALL_MIN_MS = 2_000;

/** The least time a pass must have left to start a review (a model call): one started later outlasts the pass, and the host that runs it may stop before its answer is kept. */
export const TEST_REVIEW_START_MIN_MS = 10_000;

/**
 * Batch TR (E2E-C r16c7): how long a review call is expected to take, from the size of its prompt. The call is non-streaming (no byte comes back until the whole answer, up to 4,096 tokens, is written), so its time is mostly its
 * answer's length, plus the reading of its prompt. Measured on beta through the gateway (Haiku 5.5, no throttling): prompts of 17.2 KB and 18.6 KB answered in 14.4 s and 9.4 s, and one of 26.4 KB was cut at 13 s three passes running.
 * The estimate sits at the slow end of that (a call likely to be cut is never started: it would hold an estimate and settle at nothing): 9 s plus 0.6 s a KB, so 17.2 KB 19.1 s and 26.4 KB 24.5 s.
 */
export const TEST_REVIEW_CALL_BASE_MS = 9_000;
export const TEST_REVIEW_CALL_MS_PER_KB = 600;
/**
 * The most a review call is estimated at. A look that starts at the start of a pass (the first claim a review that needed more time is given, `test-review-pass.ts`) still has this much for its call (the pass's 50 s less a look's
 * reads and the commit margin), so a review with a very large prompt is started at the start of a pass, never put off for good. Its call keeps its own cap (the time left less the margin).
 */
export const TEST_REVIEW_CALL_ESTIMATE_MAX_MS = 35_000;

/** The time a review call with a prompt of `promptBytes` is expected to take (`TEST_REVIEW_CALL_BASE_MS`, `TEST_REVIEW_CALL_MS_PER_KB`), never under `TEST_REVIEW_CALL_MIN_MS` nor over `TEST_REVIEW_CALL_ESTIMATE_MAX_MS`. */
export function reviewCallEstimateMs(promptBytes: number): number {
  const estimate = TEST_REVIEW_CALL_BASE_MS + Math.ceil((Math.max(0, promptBytes) / 1024) * TEST_REVIEW_CALL_MS_PER_KB);
  return Math.min(TEST_REVIEW_CALL_ESTIMATE_MAX_MS, Math.max(TEST_REVIEW_CALL_MIN_MS, estimate));
}

/** Whether a pass that ends at `endsAt` gives a call of `estimateMs` the time to finish: the call's own cap (the time left less `TEST_REVIEW_COMMIT_MARGIN_MS`) covers it. A pass with no end known always does. */
export const reviewCallFits = (endsAt: number | undefined, nowMs: number, estimateMs: number): boolean => endsAt === undefined || endsAt - nowMs - TEST_REVIEW_COMMIT_MARGIN_MS >= estimateMs;

/**
 * What a run of the reviews did. `waiting`: an owed review was not asked and kept by this pass, and is asked by a later one: another asker holds its claim, the pass had too little time left to start it, or the pass's
 * allowance ran out before it was kept. It is not a try of the sweep's (`TEST_REVIEW_SWEEPS_MAX`): a review that is owed is never given up because a pass was short.
 */
export type TestReviewRunOutcome = "reviewed" | "already" | "waiting" | "not_applicable" | "unavailable";

/**
 * Asks the independent review for every requirement the pure rule has taken as far as it, once for the task's current code, and keeps the answers (and the text of the test files the rules read) in a row of their own. Idempotent:
 * a review that is already kept and settled (it ran, was paid for, or has been asked the most times) is not asked again; one that failed without an answer is asked on the next verification. Never throws. A reviewer, model or meter that fails is kept as `{ ran: false }` ("could not be reviewed"); whatever stops the row being written at all leaves it unwritten, and a proof
 * stamped with the rules version then reads "review pending", never proven (the next verification asks again). Logged by name only.
 */
export function runTestReviews(deps: TaskFlowDeps, task: TaskRecord, input: TestReviewRunInput): Promise<TestReviewRunOutcome> {
  return tierReviewTask.run({ taskId: task.taskId }, () => reviewsOf(deps, task, input));
}

/**
 * The plan's checks linked to a requirement that carry Rovara's own tests: TESTPROOF has an item for the check that is not "not a test runner" (the rule's `backedChecksOf`). For a requirement to keep (`keeps`), also a check a trusted
 * control run shows it by (C3c: a run of the project's suite with no new test in it), as the rule reads it.
 */
function testChecksOf(proof: ProofContext, workflow: WorkflowSnapshot, claimId: string, keeps = false): string[] {
  const parsed = TestProofSchema.safeParse(proof.testProof);
  if (!parsed.success || parsed.data.candidateDigest !== workflow.candidate?.digest) return [];
  const recorded = recordedCheckIdsOf(workflow);
  const measured = new Set(parsed.data.items.filter((item) => item.verdict !== "not_applicable").flatMap((item) => { const checkId = checkIdOfProofItem(item.checkId, recorded); return checkId === undefined ? [] : [checkId]; }));
  return linkedChecksOf(proof, claimId).filter((checkId) => measured.has(checkId) || (keeps && keptTestsOf(proof, workflow, claimId, checkId) !== undefined));
}

/**
 * One review owed: a test check, with the requirements it covers that the rule says wait on it and that have no settled answer under their own key, in the plan's order. Each requirement carries how the plan reads it
 * (`keepsBehaviour`, and `plannedToFailOnOld` when the plan's "fail" prediction was measured wrong: `keepReadingOf` `predictionWrong`), so the reviewer judges each on its own reading.
 */
interface OwedReview {
  checkId: string;
  requirements: ReviewedRequirement[];
  /** Per-test proof: the review is of ONE requirement, and these are its own linked tests (with their own measurement). Absent: the review is of the whole check, for every requirement listed. */
  linked?: TestRequirementItem[] | undefined;
  /** C3a: the tests a control run showed a requirement to keep by on this check (passed in C and in H), shown to the reviewer with their source. A requirement with links to its own tests is reviewed on its own (`own`) with ITS kept tests. */
  keptTests?: string[] | undefined;
  own?: true | undefined;
}
/**
 * The reviews owed, by where their claim is taken: a requirement read from its own linked tests is owed a review of its own (told exactly which tests are its proof); every other requirement is asked in its check's review.
 * Either way each answer is kept under the requirement's own key (`testReviewKeyForRequirement`), and a requirement with a settled answer there is not asked again.
 */
function owedTestChecks(proof: ProofContext, workflow: WorkflowSnapshot, parts: ReturnType<typeof proofParts>, kept: KeptRow | undefined): Map<string, OwedReview> {
  const owed = new Map<string, OwedReview>();
  const readings = keepReadings(proof, workflow);
  // P3: the planner's kind tag (the reviewer answers its own reading) and a scoped plan-check doubt about this check for this requirement (the reviewer must answer it).
  const tags = new Map(flatClaims(proof.plan?.claims ?? []).map((claim) => [claim.id, claim.kind]));
  const doubts = untrustedDoubtsOf(workflow.checkPolicy);
  // A check with nothing to show the reviewer is never asked, and nothing is kept for it: the rule reads it without an answer (`checksToReview`).
  const nothing = new Set(parts?.table.nothingToReview);
  const hasTestsToShow = (checkId: string, claimId: string, keeps: boolean): boolean => !nothing.has(checkId) || (keeps && keptTestsOf(proof, workflow, claimId, checkId) !== undefined);
  for (const row of parts?.table.rows ?? []) {
    // A row whose doubted checks are weak reads their weakness, never that its other checks wait for a review: it is owed one where the table without them waits for it (`settleDoubts`), and those checks are not asked for it.
    const without = row.reviewOwedWithout ?? [];
    if (without.length === 0 && (row.ruleVerdict?.kind !== "test" || row.ruleVerdict.reason !== "review_not_asked")) continue;
    const text = parts?.claimTexts.get(row.claimId) ?? row.requirement;
    const reading = readings(without)(row.claimId);
    const requirement = reviewedRequirementOf(row.claimId, text, reading, tags.get(row.claimId));
    // Kept tests and suite-only keep checks only for a requirement the RULE reads as one to keep (`ruleReadsAsKeep`, the rule's own guard, with the planner's keep tag as the table gives it): otherwise the rule reads the check
    // from the change's tests and must never take a review of the old ones.
    const ruleKeeps = ruleKeepsOf(reading.keeps, text, tags.get(row.claimId));
    for (const checkId of testChecksOf(proof, workflow, row.claimId, ruleKeeps).filter((id) => !without.includes(id) && hasTestsToShow(id, row.claimId, ruleKeeps))) {
      if (kept !== undefined && isSettledIn(kept, testReviewKeyForRequirement(checkId, row.claimId))) continue;
      addOwedFor(owed, { proof, workflow, checkId, requirement: withDoubtOf(proof, doubts, checkId, requirement), keeps: ruleKeeps });
    }
  }
  return owed;
}
/** The keep reading of the plan, or of the plan without some checks (as the table built without them reads it), each made once. */
function keepReadings(proof: ProofContext, workflow: WorkflowSnapshot): (without: readonly string[]) => ReturnType<typeof keepReader> {
  const made = new Map<string, ReturnType<typeof keepReader>>();
  const whole = { plan: proof.plan, testProof: proof.testProof, recordedCheckIds: recordedCheckIdsOf(workflow) };
  return (without) => {
    const key = without.join("\n");
    const parsed = TestProofSchema.safeParse(proof.testProof);
    const reader = made.get(key) ?? keepReader(without.length === 0 || proof.plan === undefined ? whole : withoutChecks({ ...whole, plan: proof.plan, testProof: parsed.success ? parsed.data : undefined, checkResults: [], scenarioRows: [], candidateDigest: workflow.candidate?.digest }, new Set(without)), workflow.candidate?.digest);
    made.set(key, reader);
    return reader;
  };
}
/** `ruleReadsAsKeep` for a row of the table: the plan's keep reading, its words and the planner's keep tag as the table gives it (`proof-table.ts` `keepFieldsOf`). */
const ruleKeepsOf = (keeps: boolean, text: string, tag: PlanClaim["kind"]): boolean => ruleReadsAsKeep({ keepsBehaviour: keeps, text, ...(keeps && tag === "keep" ? { keepTagged: true as const } : {}) });
/** One requirement's review on one check, owed where it belongs (moved out of `owedTestChecks` for its size). */
function addOwedFor(owed: Map<string, OwedReview>, at: { proof: ProofContext; workflow: WorkflowSnapshot; checkId: string; requirement: ReviewedRequirement; keeps: boolean }): void {
  const { proof, workflow, checkId, requirement } = at;
  // C3a: a requirement to keep that a control run shows on this check is reviewed on the tests that run measured (the rule reads that check from it, never from the change's new tests), not on the change's added lines alone.
  const keptTests = at.keeps ? keptTestsOf(proof, workflow, requirement.id, checkId) : undefined;
  if (keptTests !== undefined) { addOwed(owed, checkId, { ...requirement, shownByKeptTests: true }, undefined, { keptTests, own: (proof.plan?.provesTests?.[requirement.id] ?? []).length > 0 }); return; }
  addOwed(owed, checkId, requirement, linkedTestsOf(proof, workflow, requirement.id, checkId));
}
/** P3: the requirement with the scoped plan-check doubt about this check for it (`doubtTextFor`), when there is one: the reviewer must answer it. */
const withDoubtOf = (proof: ProofContext, doubts: ReturnType<typeof untrustedDoubtsOf>, checkId: string, requirement: ReviewedRequirement): ReviewedRequirement => {
  const doubt = proof.plan === undefined ? undefined : doubtTextFor(proof.plan, doubts, checkId, requirement.id);
  return doubt === undefined ? requirement : { ...requirement, doubt };
};
/** A requirement as the reviewer is shown it, with how the plan reads it. */
const reviewedRequirementOf = (id: string, text: string, reading: { keeps: boolean; predictionWrong: boolean }, plannedKind?: PlanClaim["kind"]): ReviewedRequirement =>
  ({ id, text, ...(reading.keeps ? { keepsBehaviour: true, ...(reading.predictionWrong ? { plannedToFailOnOld: true as const } : {}) } : {}), ...(plannedKind === undefined ? {} : { plannedKind }) });
/** Adds a requirement to its check's review (or, read from its own linked tests or its own kept tests, to a review of its own), once. A check's review carries every kept test any requirement in it was shown by. */
function addOwed(owed: Map<string, OwedReview>, checkId: string, requirement: ReviewedRequirement, linked: TestRequirementItem[] | undefined, kept?: { keptTests: string[]; own: boolean }): void {
  const own = linked !== undefined || kept?.own === true;
  const group = own ? testReviewKeyForRequirement(checkId, requirement.id) : `check:${checkId}`;
  const before = owed.get(group);
  if (before?.requirements.some((entry) => entry.id === requirement.id) === true) return;
  const keptTests = [...new Set([...(before?.keptTests ?? []), ...(kept?.keptTests ?? [])])];
  owed.set(group, { checkId, requirements: [...(before?.requirements ?? []), requirement], ...(linked === undefined ? {} : { linked }), ...(keptTests.length === 0 ? {} : { keptTests }), ...(own && linked === undefined ? { own: true as const } : {}) });
}

/** The test file a test id names (`file::name`), when it names one that is a test file; a Go package or a JUnit class names none (the reviewer then has the id alone). */
const keptTestFileOf = (testId: string): string | undefined => {
  const at = testId.indexOf("::");
  const file = at < 0 ? "" : testId.slice(0, at).trim().replace(/^\.\//u, "");
  return file !== "" && isTestPath(file) ? file : undefined;
};

/**
 * C3a: the source of the test files the kept tests are in, read at the head Rovara checked (P1 keeps only tests in files the change did not touch, so they read the same at the base), bounded as the review's other context is
 * (`test-review-context.ts`: per file, in all, and in files). Best effort and never a gate: a file the host does not give, or a read that fails, is left out, and the reviewer judges the test by its id (and fails question 1 if it cannot tell).
 */
export async function keptTestFilesOf(testIds: readonly string[], read: HeadFileReader | undefined, repository: string | undefined, repositories?: readonly string[]): Promise<ReviewContextFile[]> {
  if (read === undefined) return [];
  const files: ReviewContextFile[] = [];
  let budget = REVIEW_CONTEXT_MAX_CHARS;
  // OP-ALLREPOS 1226: a test id names a file but not its repository; in a change in several repositories the file is looked for in each of them (never only the first's) and each one found is named with its repository.
  const places = repositories ?? [repository];
  const wanted = [...new Set(testIds.flatMap((testId) => keptTestFileOf(testId) ?? []))].flatMap((path) => places.map((place) => ({ path, place })));
  for (const { path, place } of wanted) {
    if (files.length >= REVIEW_CONTEXT_FILES_MAX || budget <= 0) break;
    const text = await read(place, path).catch(() => undefined);
    if (text === undefined || text.includes("\u0000")) continue;
    const kept = text.slice(0, Math.min(REVIEW_CONTEXT_FILE_MAX_CHARS, budget));
    budget -= kept.length;
    files.push(repositories === undefined || place === undefined ? { path, text: kept } : { repository: place, path, text: kept });
  }
  return files;
}
/** Whether the plan marks a requirement to keep (`proof-table.ts` `keepsBehaviour`, over the same check map the rule reads, and the checks TESTPROOF measured passing on the unchanged code, as the rule reads them). */
const keepReader = ({ plan, testProof, recordedCheckIds: recorded }: { plan?: PlanDocument | undefined; testProof?: unknown; recordedCheckIds?: readonly string[] | undefined }, digest: string | undefined): ((claimId: string) => { keeps: boolean; predictionWrong: boolean }) => {
  if (plan === undefined) return () => ({ keeps: false, predictionWrong: false });
  const proves = planRuleCheckProves(plan);
  const parsed = TestProofSchema.safeParse(testProof);
  const items = parsed.success && parsed.data.candidateDigest === digest ? parsed.data.items : [];
  const passedOnOld = new Set(items.filter((item) => item.verdict === "does_not_prove" && item.reason === "passed_on_old").flatMap((item) => checkIdOfProofItem(item.checkId, recorded) ?? []));
  // The same measurement the rule reads: a "pass" prediction a linked check was measured failing on the unchanged code is no keep reading for a requirement whose words do not say so (E2E 1215 W1, W4, X3).
  const failedOnOld = failedOnOldChecksOf(items, recorded);
  return (claimId) => keepReadingOf(plan, proves, claimId, passedOnOld, failedOnOld);
};

/** How long a claim on one test's review holds: longer than a review call may take (its deadline, with the meter's reads before it). A claim older than this was left by an asker that stopped; it may be taken again. */
export const TEST_REVIEW_CLAIM_STALE_MS = 2 * REVIEW_TIMEOUT_MS + 60_000;

/**
 * OP-HOLD 1225: the longest the reader holds a review it says is owed, counted from the same time the asker's own end is (`TEST_REVIEW_GIVE_UP_MS` from the verify): the asker's end PLUS the longest one ask can take
 * (`TEST_REVIEW_CLAIM_STALE_MS`: a claim older than that was left by an asker that stopped), so an ask started a moment before the asker's end and landing after it is still held for. The asker's own limit is unchanged.
 */
export const TEST_REVIEW_HOLD_MS = TEST_REVIEW_GIVE_UP_MS + TEST_REVIEW_CLAIM_STALE_MS;
/** Where the claim on one test's review for this code is kept: only the asker holding it asks (and pays). */
export const testReviewClaimKey = (workspace: DocumentKey, candidateDigest: string, checkId: string): DocumentKey => ({ ...workspace, sk: `TEST_REVIEW_CLAIM#${candidateDigest}#${checkId}` });

/**
 * OP 1228: whether the next ask of an item goes out plain (no reply format), from what is kept and the claim alone, so a restart or a second server reads the same: the item's earlier ask carried the format and got no answer
 * (`FORMAT_UNANSWERED`); or it has been asked `TEST_REVIEW_ATTEMPTS_MAX - 1` times (its last allowed ask is always plain, so an item can never use its attempts up on the format alone); or its claim was taken over from an asker that never
 * ended (a function frozen or cut in the middle of its call: nothing was kept, and the format may be why). `attempts`: as kept (`undefined`: none counted: a row kept without the count was asked once, which is under the line).
 */
export const formatOffFor = (earlier: TestReviewOutcome | undefined, attempts: number | undefined, tookOver: boolean): boolean =>
  tookOver || (attempts ?? 0) >= TEST_REVIEW_ATTEMPTS_MAX - 1 || (earlier?.ran === false && earlier.failure === FORMAT_UNANSWERED);

/** The review input that asks plain (`TestReviewInput.formatOff`), or nothing. */
const plainWhen = (formatOff: boolean): { formatOff?: true } => (formatOff ? { formatOff: true } : {});

/** `formatOffFor` for a review of several kept keys: plain when ANY of them calls for it (one call asks them together). */
export const formatOffForAny = (fresh: KeptRow | undefined, keys: readonly string[], tookOver: boolean): boolean => keys.some((key) => formatOffFor(fresh?.rules.reviews[key], fresh?.attempts[key], tookOver));

/** Takes the claim on one test's review (a condition write: none kept, or one gone stale); the token to give it back, or undefined when another asker holds it. */
export async function claimReview(deps: TaskFlowDeps, key: DocumentKey, taskId: string): Promise<string | undefined> {
  return (await claimReviewNoting(deps, key, taskId))?.token;
}

/** `claimReview`, and whether the claim replaced one an asker left behind (`tookOver`: a claim that is given back is gone, so one still there was left by an asker that never ended; the store answers with the replaced document, nothing new is kept). */
export async function claimReviewNoting(deps: TaskFlowDeps, key: DocumentKey, taskId: string): Promise<{ token: string; tookOver: boolean } | undefined> {
  const at = (deps.now?.() ?? new Date()).getTime();
  const token = randomUUID();
  const item: StoredDocument = { ...key, entityType: "TEST_REVIEW_CLAIM", taskId, token, claimedAt: at };
  // A claim is short-lived: the store may sweep it a day later (one left by an asker that stopped is stale long before).
  const ttl = deps.store.ttlAttribute;
  if (ttl !== undefined) item[ttl] = Math.floor(at / 1000) + 86_400;
  const written = await deps.store.put({ item, condition: when.or(when.absent(), when.lt("claimedAt", at - TEST_REVIEW_CLAIM_STALE_MS)), return: "old" });
  return written.applied ? { token, tookOver: written.item !== undefined } : undefined;
}

/** Gives a claim back (only the one this asker holds), so a review that failed unpaid may be asked by the next verification. */
export const releaseClaim = (deps: TaskFlowDeps, key: DocumentKey, token: string): Promise<unknown> => deps.store.delete({ key, condition: when.eq("token", token) }).catch(() => undefined);

/** OP 1228: keeps the claim as one an asker left behind (already stale, so the next asker takes it at once and reads a takeover); only the one this asker holds. */
const leaveClaimLeft = (deps: TaskFlowDeps, key: DocumentKey, token: string): Promise<unknown> => deps.store.update({ key, ops: [change.set(["claimedAt"], 0)], condition: when.eq("token", token) }).catch(() => undefined);

/** How many reviews this pass asked and kept, how many it left to another asker that held the claim, and how many it did not start for want of time (`TEST_REVIEW_START_MIN_MS`). */
interface AskedReviews { asked: number; lost: number; deferred: number }

/**
 * The independent review of each test check the rule says is owed one, ONCE per check (owner 1212), answered per requirement (1214): the reviewer is shown every owed requirement the test covers, whole, and answers each by
 * its id; each answer is kept under its own requirement's key. A requirement whose kept answer is settled is not asked again.
 * ONE ASKER: the publication and the merge sweep (or two sweeps) may reach the same code at once. Each review is asked only under a claim (`claimReview`, a condition write keyed by code and check), the kept row is read again
 * after the claim is taken (a review kept meanwhile is not asked again), and each answer is written into the row by its own key, so one asker never writes over another's.
 */
async function askOwedReviews(deps: TaskFlowDeps, task: TaskRecord, input: TestReviewRunInput, parts: ReturnType<typeof proofParts>, digest: string, kept: KeptRow | undefined): Promise<AskedReviews> {
  const { workflow, proof } = input;
  const done: AskedReviews = { asked: 0, lost: 0, deferred: 0 };
  if (proof === undefined) return done;
  const owed = owedTestChecks(proof, workflow, parts, kept);
  if (owed.size === 0) return done;
  const location = await workspaceKeys(deps, task.workspaceId);
  // What a review writes goes to the store the pass is built on (`paidStore`): a paid answer is kept, and its claim given back, even when the call outlasted the pass.
  const paying: TaskFlowDeps = input.paidStore === undefined ? deps : { ...deps, store: input.paidStore };
  const checking = await checkingModelOf(deps, task.workspaceId).catch(() => undefined);
  const call = deps.tierReviewCall;
  // OP-ALLREPOS 1226: a change in several repositories names each file's repository (the same path can be two files); a change in one is shown exactly as it always was.
  const several = severalRepositoriesIn(input.files);
  const shownTo = reviewedFilesReader(input, proof, several);
  const ask: OneReviewInput = { othersOwed: input.othersOwed === true || [...owed.values()].some((review) => cutBeforeOf(kept, review.checkId, review.requirements).size < review.requirements.length), proof, workflow, digest, workspace: location.workspaceKey, checking, call, shownTo, giveUp: input.giveUp, read: input.readHeadFile, repository: input.files[0]?.repository, ...(several ? { repositories: [...new Set(input.files.flatMap((file) => file.repository ?? []))] } : {}), testSources: sourcesFor(input, kept), providedServices: providedAwsServicesOf(proof.testServices), codeHasStartup: sourceHasStartupHook(input.files.filter((file) => !isTestPath(file.path) && !PROSE_PATH.test(file.path) && file.status !== "removed").map((file) => file.patch ?? "")) };
  // A stale row is cleared before the owed keys are noted (its answers, counts and owed keys judged another measurement and none of them is read): cleared after, in `keepReview`, it would drop the keys this pass just noted,
  // and a pass that stopped part-way would leave a row that reads "settled" with a requirement never answered.
  if (kept?.stale === true) await clearStaleRow(paying, location.workspaceKey, digest);
  // Noted before the first ask: a pass that stops part-way leaves the rest owed on the row, and the sweep asks them (`hasUnsettled`).
  await noteOwed(paying, location.workspaceKey, digest, ask.testSources, [...owed.values()].flatMap((entry) => entry.requirements.map((requirement) => testReviewKeyForRequirement(entry.checkId, requirement.id))));
  for (const [key, owedReview] of owed) {
    if (input.giveUp !== true && !timeToStartReview(deps, input.endsAt)) { done.deferred += 1; continue; }
    const result = await askOneReview(paying, task, ask, key, owedReview, input.giveUp === true ? undefined : input.endsAt);
    // "late": the pass's time ran out before the call could start (nothing asked, nothing paid): put off like a review with no time to start.
    const counted = { lost: "lost", asked: "asked", late: "deferred", settled: undefined }[result] as keyof AskedReviews | undefined;
    if (counted !== undefined) done[counted] += 1;
  }
  // Batch TR: a review the pass's time could not cover gets the first claim at the start of the next pass.
  if (done.deferred > 0) input.onNeedsTime?.();
  return done;
}

interface OneReviewInput { /** OP-FIVE: something besides a re-ask after a cut answer is owed for this code (another requirement or check, or `TestReviewRunInput.othersOwed`). */ othersOwed: boolean; giveUp?: true | undefined; proof: ProofContext; workflow: WorkflowSnapshot; digest: string; workspace: DocumentKey; checking: CheckingModel | undefined; call: TaskFlowDeps["tierReviewCall"]; shownTo: (checkId: string) => Promise<ShownTests>; /** The head reader and the change's repository, for the kept tests' files (C3a). */ read?: HeadFileReader | undefined; repository?: string | undefined; /** OP-ALLREPOS 1226: every repository of a change in several (the kept tests are looked for in each). */ repositories?: readonly string[]; testSources: ChangedTestSource[]; /** The changed source holds a startup hook (`startup-coverage.ts`). */ codeHasStartup: boolean; /** EMULATOR 1213: the AWS services Rovara local AWS provided to the checks. */ providedServices: string[] }

/** The changed tests one check's review is shown: its own (`testDiff`, with their whole files in `context`), and other changed tests that can only count against a requirement. */
interface ShownTests { testDiff: string; otherTestDiff: string; context: ReviewContext }

/**
 * What the review of each check is shown (live task W5): the changed test files that check ran, and what those files import or read, never another check's. Every other changed test file is still shown, marked as
 * counting against only: a test weakened, or moved into a file another check runs, is never lost sight of. A new file only a DOUBTED check runs is not shown.
 * Read once per check and pass, only for a review that is asked; a file two checks need is read from the host once.
 */
function reviewedFilesReader(input: TestReviewRunInput, proof: ProofContext, several: boolean): (checkId: string) => Promise<ShownTests> {
  const scope = scopeOf(proof, input.workflow);
  const files = input.files.filter((file) => isTestPath(file.path) && file.status !== "removed").map((file) => ({ ...file, text: addedTextOf(file.patch ?? "") }));
  const ranBy = (checkId: string): typeof files => (scope === undefined ? undefined : testFilesOfCheck(scope, checkId, files)) ?? [];
  // A new file only a doubted check runs is kept from every other check's review altogether.
  const doubted = (checkId: string): boolean => scope?.doubted.has(checkId) === true;
  const checkIds = [...(scope?.checks.keys() ?? [])];
  const byOthers = new Set(checkIds.filter((checkId) => !doubted(checkId)).flatMap(ranBy));
  const onlyDoubted = new Set(checkIds.filter(doubted).flatMap(ranBy).filter((file) => file.status === "added" && !byOthers.has(file)));
  const diffOf = (shown: typeof files): string => shown.filter((file) => (file.patch ?? "") !== "").map((file) => `${fileHeadOf(file, several)}\n${file.patch}`).join("\n").slice(0, REVIEW_PATCH_MAX_CHARS + 1);
  const readHeadFile = readOnce(input.readHeadFile);
  const made = new Map<string, Promise<ShownTests>>();
  const shownTo = async (checkId: string): Promise<ShownTests> => {
    const own = ranBy(checkId);
    const context = await reviewContextOf(own, readHeadFile);
    // A changed file the check's tests read by a path their added lines do not show (`context` follows their whole text) is theirs too.
    const read = new Set(context.readFiles.map((file) => `${file.repository ?? ""}\n${file.path}`));
    const theirs = files.filter((file) => own.includes(file) || read.has(`${several ? file.repository ?? "" : ""}\n${file.path}`));
    const testDiff = diffOf(theirs);
    const others = files.filter((file) => !theirs.includes(file) && !onlyDoubted.has(file));
    const all = diffOf(others);
    // Too much to read with the new files of other checks: those are left out first (they are asked about in those checks' own reviews), so they never make this one unreadable.
    return { testDiff, otherTestDiff: testDiff.length + all.length > REVIEW_PATCH_MAX_CHARS ? diffOf(others.filter((file) => file.status !== "added" || !byOthers.has(file))) : all, context };
  };
  return (checkId) => { const shown = made.get(checkId) ?? shownTo(checkId); made.set(checkId, shown); return shown; };
}

/** A head reader that asks the host for each file once, whatever it answered. */
function readOnce(read: HeadFileReader | undefined): HeadFileReader | undefined {
  if (read === undefined) return undefined;
  const asked = new Map<string, ReturnType<HeadFileReader>>();
  return (repository, path) => { const key = `${repository ?? ""}\n${path}`; const answer = asked.get(key) ?? read(repository, path); asked.set(key, answer); return answer; };
}

/** Why a review cannot be asked now, or undefined when it can: given up on (D2, W9) first, then no reviewer, no meter, no model. */
const reviewStopOf = (deps: Pick<TaskFlowDeps, "tierReviewMeter">, input: Pick<OneReviewInput, "giveUp" | "call" | "checking">): TestReviewOutcome | undefined =>
  input.giveUp === true ? { ran: false, failure: TEST_REVIEW_GAVE_UP } : input.call === undefined ? { ran: false, failure: "no_reviewer" } : deps.tierReviewMeter === undefined ? { ran: false, failure: "no_meter" } : input.checking === undefined ? { ran: false, failure: "no_model" } : undefined;

const NOTHING_SHOWN: ShownTests = { testDiff: "", otherTestDiff: "", context: EMPTY_REVIEW_CONTEXT };

/** What a review is shown, read only when it is asked. */
const shownWhen = async (asked: boolean, input: OneReviewInput, checkId: string): Promise<ShownTests> => (asked ? input.shownTo(checkId) : NOTHING_SHOWN);

/** One test's review, under its claim: "lost" when another asker holds it, "settled" when every answer was kept meanwhile, "late" when the pass's time ran out before the call could start (nothing was asked or paid), "asked" when this pass asked and kept the answers. The claim is always given back. */
async function askOneReview(deps: TaskFlowDeps, task: TaskRecord, input: OneReviewInput, key: string, owedReview: OwedReview, endsAt: number | undefined): Promise<"lost" | "settled" | "asked" | "late"> {
  const { proof, digest, workspace } = input;
  const { checkId } = owedReview;
  // A check's review keeps its claim under the check id (as before); a requirement's own review under its own key.
  const claim = testReviewClaimKey(workspace, digest, owedReview.linked === undefined && owedReview.own !== true ? checkId : key);
  const claimed = await claimReviewNoting(deps, claim, task.taskId);
  if (claimed === undefined) return "lost";
  const { token, tookOver } = claimed;
  // OP 1228: a claim taken over that ends with its requirements still owed and unasked (no time left, a cut one held) is left as the next asker's takeover too (`leaveClaimLeft`): given back, the next ask would carry the format again.
  let leftOwed = false;
  try {
    const whole = await readKeptRow(deps, workspace, digest, proofRulesOf(proof.testProof), claimTextsOf(proof.plan));
    const fresh = rowThatCounts(whole, proof, input.workflow);
    // Only the requirements still owed an answer are asked (another asker may have kept some meanwhile).
    const requirements = owedReview.requirements.filter((requirement) => fresh === undefined || !isSettledIn(fresh, testReviewKeyForRequirement(checkId, requirement.id)));
    if (requirements.length === 0) return "settled";
    // OP-FIVE: a requirement whose answer was cut waits while anything else of this code is owed (the sweep's end, `giveUp`, never waits: it keeps them as "couldn't check" with no call). Nothing is kept for a held one: it is asked
    // on a later pass, and every other review ends (its attempts, its own time), so the wait does too.
    const cut = cutBeforeOf(fresh, checkId, requirements);
    const asking = cut.size > 0 && input.giveUp !== true && input.othersOwed ? requirements.filter((requirement) => !cut.has(requirement.id)) : requirements;
    leftOwed = tookOver;
    if (asking.length === 0) return "settled";
    const plain = formatOffForAny(fresh, asking.map((requirement) => testReviewKeyForRequirement(checkId, requirement.id)), tookOver);
    const answers = await answersOf(deps, task, input, owedReview, asking, endsAt, cutBeforeOf(fresh, checkId, asking), plain);
    if (answers === undefined) return "late";
    leftOwed = false;
    // Kept by the ids this review was given and nothing else: an answer for any other id never reaches the row.
    const kept = asking.map((requirement) => {
      const outcomeKey = testReviewKeyForRequirement(checkId, requirement.id);
      const outcome = outcomeAfterCut(fresh?.rules.reviews[outcomeKey], answers[requirement.id] ?? { ran: false, failure: NOT_ANSWERED });
      return { key: outcomeKey, outcome: outcome.ran ? { ...outcome, scoped: true as const } : outcome, attempts: (fresh?.attempts[outcomeKey] ?? 0) + 1, asked: requirementTextDigest(requirement.text) };
    }).filter(({ key: outcomeKey, outcome }) => outcome.ran || outcome.failure !== "empty" || whole?.rules.reviews[outcomeKey]?.ran !== true);
    // Nothing to read now is never written over an answer that ran (one of another reading of which files the check ran).
    if (kept.length === 0) return "settled";
    // M1: written only while this asker still holds the claim: one that outlasted it (a call that ran past the claim's life) must not write over the answers of the asker that took it over.
    if (!(await keepReview(deps, workspace, digest, { answers: kept, testSources: input.testSources, ...(fresh?.stale === true ? { stale: true } : {}) }, { key: claim, token }))) return "lost";
    logFirstCuts(deps, task, asking.map((requirement) => ({ earlier: fresh?.rules.reviews[testReviewKeyForRequirement(checkId, requirement.id)], answer: answers[requirement.id] })));
    return "asked";
  } finally {
    await (leftOwed ? leaveClaimLeft(deps, claim, token) : releaseClaim(deps, claim, token));
  }
}

/** OP-CUT 1225: one line per review whose answer was cut for the first time, after the keep: how many requirements were stopped (final "couldn't check") and how many are asked again. Fixed words and numbers. */
function logFirstCuts(deps: TaskFlowDeps, task: TaskRecord, results: ReadonlyArray<{ earlier: TestReviewOutcome | undefined; answer: TestReviewOutcome | undefined }>): void {
  const first = results.filter(({ earlier, answer }) => answer?.ran === false && !(earlier?.ran === false && earlier.failure === ANSWER_CUT));
  const stopped = first.filter(({ answer }) => answer?.ran === false && answer.failure === ANSWER_CUT_AGAIN).length;
  const askAgain = first.filter(({ answer }) => answer?.ran === false && answer.failure === ANSWER_CUT).length;
  if (stopped + askAgain > 0) log(deps, { event: "test_review.cut", taskId: task.taskId, stopped, askAgain });
}

/** OP-FIVE: the ids among `requirements` whose kept answer on this check is a cut one: they are asked in calls of at most `REQUIREMENTS_PER_CALL_SMALL`. */
const cutBeforeOf = (fresh: KeptRow | undefined, checkId: string, requirements: readonly ReviewedRequirement[]): ReadonlySet<string> =>
  new Set(requirements.filter((requirement) => { const earlier = fresh?.rules.reviews[testReviewKeyForRequirement(checkId, requirement.id)]; return earlier?.ran === false && earlier.failure === ANSWER_CUT; }).map((requirement) => requirement.id));

/**
 * One review's answers: asked of the reviewer, or, when anything stops the review, the reason for every requirement asked (`askOneReview`). The call is given the pass's remaining time less `TEST_REVIEW_COMMIT_MARGIN_MS` (L4):
 * a call that cannot finish by then is cancelled and kept as `cut_short` (asked again, counted in the requirement's attempts), and one that has under `TEST_REVIEW_CALL_MIN_MS` is not made at all (undefined: nothing is kept).
 */
async function answersOf(deps: TaskFlowDeps, task: TaskRecord, input: OneReviewInput, owedReview: OwedReview, requirements: readonly ReviewedRequirement[], endsAt: number | undefined, afterCut: ReadonlySet<string>, formatOff: boolean): Promise<TestReviewAnswers | undefined> {
  const { proof, workflow, digest, checking, call } = input;
  const { checkId } = owedReview;
  // Anything that stops a review (no reviewer, no meter, no model, a throw) is kept as such for every requirement asked: each says why in words, and the task never waits on it. A test review is never made unmetered.
  // D2 (W9): a review given up on is kept as such first, before anything is read or asked (`reviewStopOf`).
  const stopped = reviewStopOf(deps, input);
  // C3a: the kept tests' own files, read only for a review that will be asked (never when it was given up on or cannot be asked).
  const keptTestFiles = owedReview.keptTests === undefined || stopped !== undefined ? [] : await keptTestFilesOf(owedReview.keptTests, input.read, input.repository, input.repositories);
  const { testDiff, otherTestDiff, context } = await shownWhen(stopped === undefined, input, checkId);
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const callMs = endsAt === undefined ? undefined : Math.min(REVIEW_TIMEOUT_MS, endsAt - nowMs - TEST_REVIEW_COMMIT_MARGIN_MS);
  if (stopped === undefined && callMs !== undefined && callMs < TEST_REVIEW_CALL_MIN_MS) return undefined;
  if (stopped !== undefined || call === undefined || checking === undefined) return Object.fromEntries(requirements.map((requirement) => [requirement.id, stopped ?? { ran: false, failure: "no_reviewer" }]));
  const review: Omit<TestReviewInput, "call" | "meter"> = { model: checking, requirements, ...(afterCut.size === 0 ? {} : { afterCut }), ...plainWhen(formatOff), testDiff, otherTestDiff, ...(callMs === undefined ? {} : { timeoutMs: callMs, ...(callMs < REVIEW_TIMEOUT_MS ? { cutByPassEnd: true as const } : {}) }), context, ...(keptTestFiles.length === 0 ? {} : { keptTestFiles }), ...(input.repositories === undefined ? {} : { severalRepositories: true as const }), codeHasStartup: input.codeHasStartup, providedServices: input.providedServices, onUnreadable: (note) => { log(deps, { event: "test_review.unreadable", taskId: task.taskId, ...note }); }, results: resultsOf(proof, workflow, [checkId], owedReview.linked, owedReview.keptTests) };
  // Batch TR: a call the time left cannot cover (its estimate from the prompt it would send) is not started: nothing is metered, held or paid, and the next pass asks it (the first claim at its start).
  if (!callFitsPass(review, endsAt, nowMs)) return undefined;
  const promptChars = testDiff.length + otherTestDiff.length + contextChars(context) + keptTestFiles.reduce((total, file) => total + file.text.length, 0);
  return await reviewRovaraTest({ ...review, call, meter: meterOf(deps, task, checking, digest, promptChars), meterAfterCut: meterOf(deps, task, checking, digest, promptChars, { perHead: CUT_REASK_HEAD_CALLS_MAX, perTask: CUT_REASK_TASK_CALLS_MAX }) })
    .catch((): TestReviewAnswers => Object.fromEntries(requirements.map((requirement) => [requirement.id, { ran: false, failure: "review_error" }])));
}

/** Batch TR: whether the pass's time left covers the estimate of the call this review would make (a review that makes no call always fits). */
function callFitsPass(review: Omit<TestReviewInput, "call" | "meter">, endsAt: number | undefined, nowMs: number): boolean {
  if (endsAt === undefined) return true;
  const bytes = reviewCallPromptBytes(review);
  return bytes === undefined || reviewCallFits(endsAt, nowMs, reviewCallEstimateMs(bytes));
}

/** Whether a pass that ends at `endsAt` has the time to start a review (`TEST_REVIEW_START_MIN_MS`); a pass with no end known always has. */
const timeToStartReview = (deps: Pick<TaskFlowDeps, "now">, endsAt: number | undefined): boolean => endsAt === undefined || endsAt - (deps.now?.() ?? new Date()).getTime() >= TEST_REVIEW_START_MIN_MS;

/** Notes on the row for this code the keys this pass owes an answer for, before it asks any (the row is made when there is none). An owed key the row already notes is left as it is. */
export async function noteOwed(deps: TaskFlowDeps, workspace: DocumentKey, digest: string, testSources: ChangedTestSource[], keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  await ensureRow(deps, workspace, digest, testSources);
  await deps.store.update({ key: testReviewsKey(workspace, digest), ops: keys.map((key) => change.set(["owed", key], true)), condition: when.present() });
}

const contextChars = (context: ReviewContext): number => [...context.testFiles, ...context.readFiles].reduce((total, file) => total + file.text.length, 0);

const json = (value: unknown): never => JSON.parse(JSON.stringify(value)) as never;

/** Makes sure the row for this code exists (with the test text the rules read), without touching one that does. */
export async function ensureRow(deps: TaskFlowDeps, workspace: DocumentKey, digest: string, testSources: ChangedTestSource[]): Promise<void> {
  const key = testReviewsKey(workspace, digest);
  const created = await deps.store.put({ item: { ...key, entityType: "TEST_REVIEWS", proofRules: PROOF_RULES_VERSION, reviewRules: TEST_REVIEW_RULES_VERSION, candidateDigest: digest, reviewedAt: (deps.now?.() ?? new Date()).toISOString(), reviews: {}, attempts: {}, askedTexts: {}, owed: {}, testSources: json(testSources) }, condition: when.absent() });
  // A row kept before the count (or the owed keys) existed has no `attempts` (`owed`): give it one, so an answer can be written under it by key.
  if (!created.applied) await deps.store.update({ key, ops: [change.setIfAbsent("attempts", {}), change.setIfAbsent("askedTexts", {}), change.setIfAbsent("owed", {})], condition: when.present() });
}

/**
 * Writes the answers of one review into the row for this code, each by its own requirement's key (and its attempts), leaving every other kept answer as it is. A `stale` row (kept under older proof or review rules) is cleared
 * first, only while it is still older than these rules, so no review of the older kind is read under the new stamp; another asker's newer answer is never cleared.
 */
export async function keepReview(deps: TaskFlowDeps, workspace: DocumentKey, digest: string, input: { answers: ReadonlyArray<{ key: string; outcome: KeptReviewOutcome; attempts: number; asked: string }>; testSources: ChangedTestSource[]; stale?: true }, claim?: { key: DocumentKey; token: string }): Promise<boolean> {
  await ensureRow(deps, workspace, digest, input.testSources);
  if (input.stale === true) await clearStaleRow(deps, workspace, digest);
  const key = testReviewsKey(workspace, digest);
  const ops = [
    ...input.answers.flatMap((answer) => [change.set(["reviews", answer.key], json(answer.outcome)), change.set(["attempts", answer.key], answer.attempts), change.set(["askedTexts", answer.key], answer.asked)]),
    change.set("testSources", json(input.testSources)), change.set("proofRules", PROOF_RULES_VERSION), change.set("reviewRules", TEST_REVIEW_RULES_VERSION), change.set("reviewedAt", (deps.now?.() ?? new Date()).toISOString()),
  ];
  // With a claim, the same write also requires that the claim is still this asker's (one transaction, no read): false when it is not, and nothing was written.
  if (claim === undefined) { await deps.store.update({ key, ops, condition: when.present() }); return true; }
  return (await deps.store.transact([{ kind: "update", key, ops, condition: when.present() }, { kind: "check", key: claim.key, condition: when.eq("token", claim.token) }])).applied;
}

/**
 * Clears a row kept under older proof or review rules (its reviews, their counts and the keys noted as owed: a requirement owed under the older rules may have left the plan, and its key would keep the row "unsettled" for good),
 * stamped with these rules; a row already at these rules (another asker cleared it and wrote) is left as it is.
 */
export async function clearStaleRow(deps: TaskFlowDeps, workspace: DocumentKey, digest: string): Promise<void> {
  const key = testReviewsKey(workspace, digest);
  const ops = [change.set("reviews", {}), change.set("attempts", {}), change.set("askedTexts", {}), change.set("owed", {}), change.set("proofRules", PROOF_RULES_VERSION), change.set("reviewRules", TEST_REVIEW_RULES_VERSION)];
  const older = when.or(when.lt("proofRules", PROOF_RULES_VERSION), when.notExists("proofRules"), when.lt("reviewRules", TEST_REVIEW_RULES_VERSION), when.notExists("reviewRules"));
  await deps.store.update({ key, ops, condition: when.and(when.present(), older) });
}

/** Clears the keys noted as owed on a row when one of them has no answer and the rule owes none (the requirement left the plan): it would keep the row "unsettled" for good. Never throws. */
async function letGoOfUnowedKeys(store: TaskFlowDeps["store"], key: DocumentKey, kept: KeptRow): Promise<void> {
  if (!(kept.owed ?? []).some((owedKey) => kept.rules.reviews[owedKey] === undefined)) return;
  await store.update({ key, ops: [change.set("owed", {})], condition: when.present() }).catch(() => undefined);
}

/** The test text the rules read: from the files given; W9: when the sweep ends the reviews with no diff to read, the text the row kept for this same code (never an empty text that would change a rule's reading). */
const sourcesFor = (input: TestReviewRunInput, kept: KeptRow | undefined): ChangedTestSource[] => {
  const given = testSourcesOf(input.files);
  return input.giveUp === true && given.length === 0 ? [...(kept?.rules.testSources ?? [])] : given;
};

async function reviewsOf(deps: TaskFlowDeps, task: TaskRecord, input: TestReviewRunInput): Promise<TestReviewRunOutcome> {
  const { workflow, proof, read } = input;
  const digest = workflow.candidate?.digest;
  if (proof === undefined || digest === undefined || proof.plan === undefined) return "not_applicable";
  try {
    const location = await workspaceKeys(deps, task.workspaceId);
    // A settled row is not a reason to stop here (1214): a requirement added to the plan, or reworded, since the row was kept has no answer for its words and is owed one (`owedTestChecks`).
    const whole = await readKeptRow(deps, location.workspaceKey, digest, proofRulesOf(proof.testProof), claimTextsOf(proof.plan));
    const kept = rowThatCounts(whole, proof, workflow);
    const testSources = sourcesFor(input, kept);
    const live: KeptRules = { reviews: {}, testSources };
    // The asker reads the table with NO hold applied (`testReviewOwed` cleared): it asks for what is owed, and never for what the hold made look owed (the same reading `owedTestReviewIdsOf` takes).
    const parts = proofParts(workflow, withTestRules({ ...proof, testReviewOwed: undefined }, live), read);
    // No requirement is carried by a test of Rovara's own (a run-record verdict is no test): the rules have nothing to say, so nothing is asked and nothing is kept (every read of the proof is then what it was).
    if (!(parts?.table.rows ?? []).some((row) => row.ruleVerdict !== undefined && row.ruleVerdict.kind !== "page" && row.ruleVerdict.kind !== "signed_in" && row.ruleVerdict.kind !== "run")) return "not_applicable";
    const asked = await askOwedReviews(deps, task, input, parts, digest, kept);
    if (asked.asked > 0) return "reviewed";
    // Another asker holds an owed one (it writes it, or its claim goes stale and a later pass asks), or the pass had no time to start one: a later pass asks.
    // W9: said, so a review that keeps waiting is visible (another asker held it, or the pass was short).
    if (asked.lost > 0 || asked.deferred > 0) { log(deps, { event: "test_review.waiting", taskId: task.taskId, lost: asked.lost, deferred: asked.deferred }); return "waiting"; }
    // What was kept and unsettled is no longer owed a review by the rule (the plan or proof moved on): a key noted as owed for a requirement that left the plan is let go, so the row does not read "unsettled" for good.
    if (whole !== undefined) {
      await letGoOfUnowedKeys(input.paidStore ?? deps.store, testReviewsKey(location.workspaceKey, digest), whole);
      return "already";
    }
    // Nothing owed a review: the row still keeps the test text, so the rules that read it are judged.
    await ensureRow(deps, location.workspaceKey, digest, testSources);
    return "reviewed";
  } catch (error) {
    log(deps, { event: "test_review.not_kept", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    // The pass's own allowance ran out (`PassBudgetExhausted`): not a failure of the review, which the next pass asks.
    return error instanceof Error && error.name === "PassBudgetExhausted" ? "waiting" : "unavailable";
  }
}
