// Rung 1 of the zero-setup ladder, the part that runs (owner decision 2026-12-10): the independent review of a test Rovara wrote in its own change, asked ONCE for the code of a task, kept, and read back by every page that
// words the proof. The rules are pure (`contracts/test-requirement-proof.ts`, `contracts/requirement-proof-rule.ts`); the reviewer is `test-review.ts`; the table reads the result through `ProofContext.testRules`.
//
// WHEN       `verifyPublishedChanges` calls `runTestReviews` once per candidate, after the code host's files are read and before the description is written, so the first description that carries a Proof table already
//            has the review (or the fixed words for why there is none). The merge sweep asks again for a verified code with no settled review (`changed-files.ts` `reviewOwedTests`, beta 1212): a publication that read no
//            test proof yet owed none, and nothing else ever asked.
// WHICH      ONE review per test check (owner 1212), its verdict answering for every requirement the check covers, named or inherited; only for a requirement the pure rule has taken as far as the review (a check carrying Rovara's own tests is linked to it, TESTPROOF measured the test failing on the original code, or passing there for a requirement to keep, the naming or refusal rule held):
//            a test that fails an earlier rule is never paid a review (`reviewVerdict` comes last).
// WHO        A separate model call (`reviewRovaraTest`), on the model the checking stage's rule picks, through the install's `tierReviewCall`, metered by the install's `tierReviewMeter` and counted in the per-head and per-task caps
//            of reviewer calls (`tier-review-budget.ts`) exactly as the lighter flow's reviewers are. No review runs without a meter answer: an install with no `tierReviewMeter` has no review ("could not check"), never an unmetered one.
// FAIL CLOSED A reviewer that is not wired, a missing meter, a refusal, a limit, a timeout or an answer that does not read is recorded as `{ ran: false, failure }` and read as "could not check": never proven. A review that was paid for
//            (an answer, an answer that did not read, or a call sent and not answered in time) is kept in a row of its own and never asked again for the same code. A review that was NOT paid for (an outage, a missing model or reviewer, a refused model, a spending or
//            call limit) is asked again on the next verification of the same code, at most `TEST_REVIEW_ATTEMPTS_MAX` times for a test (the attempts are counted in the row); after that it stays "could not check". A proof the worker stamped with the rules version (`PROOF_RULES_VERSION`) and that has NO kept row (a read before the review ran, a throw before the
//            row was written, a row that does not read) is read by the table with the rules live and nothing reviewed: "review pending", never Proven (`proof-table.ts` `testRequirementInputOf`). Only a proof with no stamp (verified
//            before the rules) keeps the old reading.
import { randomUUID } from "node:crypto";
import { change, isTestPath, linkedTestItemsOf, PROOF_RULES_VERSION, readTestReviewVerdict, testReviewKey, testReviewKeyForRequirement, TestProofSchema, when, type ChangedTestSource, type TestRequirementItem, type DocumentKey, type StoredDocument, type TestReviewOutcome, type WorkflowSnapshot } from "@agentx/contracts";
import { workspaceKeys } from "../task-flow/workspace-location.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { log } from "../task-flow/support.js";
import { checkIdOfProofItem, keepReadingOf, planRuleCheckProves } from "../proof/proof-table.js";
import { proofParts, recordedCheckIdsOf, type ProofContext } from "../proof/proof-section.js";
import { withKeptTestProof } from "../proof/kept-test-proof.js";
import { providedAwsServicesOf, withKeptTestServices } from "../proof/kept-test-services.js";
import type { ChangedFilesRead } from "../proof/pull-request-body.js";
import { REVIEW_PATCH_MAX_CHARS, REVIEW_TIMEOUT_MS } from "../decisions/tier-reviewer.js";
import { checkingModelOf, tierReviewTask, type CheckingModel, type TierMeterAnswer } from "./tier-review-calls.js";
import { REVIEWER_CALLS_PER_HEAD_MAX, REVIEWER_CALLS_PER_TASK_MAX, reserveReviewerCall } from "./tier-review-budget.js";
import { reviewRovaraTest, SENT_UNANSWERED, STARTUP_UNCLEAR, type TestReviewResults } from "./test-review.js";
import { PROSE_PATH, sourceHasStartupHook } from "./startup-coverage.js";

/** Where the reviews of a candidate are kept. */
export const testReviewsKey = (workspace: DocumentKey, candidateDigest: string): DocumentKey => ({ ...workspace, sk: `TEST_REVIEWS#${candidateDigest}` });

/** The most characters of one test file, and of all of them, kept for the rules that read a test's text (naming, a refusal). */
const SOURCE_FILE_MAX_CHARS = 12_000;
const SOURCES_MAX_CHARS = 120_000;

/** How many times one requirement's review is asked for the same code when the asking fails without an answer. After this many it stays "could not check". */
export const TEST_REVIEW_ATTEMPTS_MAX = 3;

/** The failures that are final for the same code: the answer was paid for but did not read (`malformed`), or the code itself cannot be reviewed (nothing to read, too much to read), or a call was sent and not answered in time (`sent_unanswered`: it may be paid for). Every other failure is an outage before any request went out, a missing model or reviewer, a refused model or a limit: not paid for, so asked again. */
const FINAL_FAILURES: ReadonlySet<string> = new Set(["malformed", "empty", "too_large", SENT_UNANSWERED, STARTUP_UNCLEAR]);

/** A kept review that is never asked again: a review that ran, a paid failure, or any failure that has been asked `TEST_REVIEW_ATTEMPTS_MAX` times. */
export const reviewIsSettled = (outcome: TestReviewOutcome, attempts: number): boolean => outcome.ran || FINAL_FAILURES.has(outcome.failure) || attempts >= TEST_REVIEW_ATTEMPTS_MAX;

type KeptRules = NonNullable<ProofContext["testRules"]>;
/**
 * What the row keeps: the rules the table reads, and how many times each requirement's review was asked (a row without the count was asked once). `stale`: the row was kept under an older proof rules version than the proof it is read for
 * (ONE-PROOF-PATH P3, INTENT I-2c): its reviews judged another measurement, so none of them is read (the requirement reads "being reviewed") and every one is asked again; the first new answer clears the row (`keepReview`).
 */
interface KeptRow { rules: KeptRules; attempts: Record<string, number>; stale?: true }
/** Whether the review kept for this requirement is settled: kept, and a review that ran, a paid failure, or one asked the most times. A requirement with no kept review is not settled. */
const isSettledIn = (kept: KeptRow, claimId: string): boolean => { const outcome = kept.rules.reviews[claimId]; return outcome !== undefined && reviewIsSettled(outcome, kept.attempts[claimId] ?? 1); };
/** Whether anything kept for this code is still owed another ask. */
const hasUnsettled = (kept: KeptRow): boolean => Object.keys(kept.rules.reviews).some((claimId) => !isSettledIn(kept, claimId));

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

const outcomeOf = (value: unknown): TestReviewOutcome | undefined => {
  if (value === null || typeof value !== "object") return undefined;
  const entry = value as { ran?: unknown; failure?: unknown; verdict?: unknown };
  if (entry.ran === false && typeof entry.failure === "string" && entry.failure !== "") return { ran: false, failure: entry.failure.slice(0, 40) };
  if (entry.ran === true) {
    const verdict = readTestReviewVerdict(entry.verdict);
    return verdict === undefined ? undefined : { ran: true, verdict };
  }
  return undefined;
};

/** The proof rules version a row was kept under (a row with none is older than every stamped proof). */
const rulesOfRow = (row: Record<string, unknown>): number => (typeof row["proofRules"] === "number" ? row["proofRules"] : 0);
/** The rules version a proof was measured under, or undefined when it has none or does not read (then no kept review is stale for it: the reading it always had). */
export const proofRulesOf = (testProof: unknown): number | undefined => { const parsed = TestProofSchema.safeParse(testProof); return parsed.success ? parsed.data.proofRules : undefined; };

/**
 * The row kept for this code, read back whole or not at all (a row that does not read is no row: the requirement then reads "nobody has reviewed Rovara's test yet"). Never throws. `proofRules`: the version of the proof the row is read
 * for; a row kept under an older one is `stale` (see `KeptRow`).
 */
async function readKeptRow(deps: Pick<TaskFlowDeps, "store">, workspace: DocumentKey, candidateDigest: string, proofRules?: number): Promise<KeptRow | undefined> {
  try {
    const row = await deps.store.get(testReviewsKey(workspace, candidateDigest));
    if (row === undefined || row["candidateDigest"] !== candidateDigest || row["reviews"] === null || typeof row["reviews"] !== "object" || !Array.isArray(row["testSources"])) return undefined;
    const reviews: Record<string, TestReviewOutcome> = {};
    const counted = row["attempts"] !== null && typeof row["attempts"] === "object" ? row["attempts"] as Record<string, unknown> : {};
    const attempts: Record<string, number> = {};
    for (const [claimId, value] of Object.entries(row["reviews"] as Record<string, unknown>)) {
      const outcome = outcomeOf(value);
      if (outcome === undefined) return undefined;
      reviews[claimId] = outcome;
      const count = counted[claimId];
      attempts[claimId] = typeof count === "number" && Number.isInteger(count) && count >= 1 ? count : 1;
    }
    const testSources = (row["testSources"] as unknown[]).flatMap((entry): ChangedTestSource[] => {
      const source = entry as { path?: unknown; source?: unknown };
      return typeof source.path === "string" && typeof source.source === "string" ? [{ path: source.path, source: source.source }] : [];
    });
    if (proofRules !== undefined && rulesOfRow(row) < proofRules) return { rules: { reviews: {}, testSources }, attempts: {}, stale: true };
    return { rules: { reviews, testSources }, attempts };
  } catch {
    return undefined;
  }
}

/** Whether the reviews of this code are kept and settled (`settled`: none is owed another ask), kept with one still owed (`unsettled`), or not kept at all (`none`). Never throws. */
export async function testReviewsState(deps: Pick<TaskFlowDeps, "store">, workspace: DocumentKey, candidateDigest: string): Promise<"settled" | "unsettled" | "none"> {
  // A row kept under an older rules version than this code's may be stale for the proof the sweep holds: "unsettled", so the sweep reads the proof and asks again when it is (bounded by its own count of tries).
  const kept = await readKeptRow(deps, workspace, candidateDigest, PROOF_RULES_VERSION);
  if (kept?.stale === true) return "unsettled";
  return kept === undefined ? "none" : hasUnsettled(kept) ? "unsettled" : "settled";
}

/** The reviews kept for this code, read back whole or not at all. Never throws. */
export async function readKeptTestRules(deps: Pick<TaskFlowDeps, "store">, workspace: DocumentKey, candidateDigest: string, proofRules?: number): Promise<KeptRules | undefined> {
  return (await readKeptRow(deps, workspace, candidateDigest, proofRules))?.rules;
}

/** The proof context with the rules live for this code (the kept reviews and test text). With none kept it is unchanged: a stamped proof is then read with nothing reviewed by the table itself (fail closed), an unstamped one as it always was. */
export function withTestRules(proof: ProofContext | undefined, rules: KeptRules | undefined): ProofContext | undefined {
  return proof === undefined || rules === undefined ? proof : { ...proof, testRules: rules };
}

/** `proof` with this task's kept reviews for its current code, for every read that words the proof (the description, the verdict, the task page's counts). A read that fails leaves the context as it was. Never throws. */
export async function proofWithKeptTestRules(deps: Pick<TaskFlowDeps, "store" | "companyId"> & { artifacts?: TaskFlowDeps["artifacts"] }, task: Pick<TaskRecord, "workspaceId">, workflow: Pick<WorkflowSnapshot, "candidate"> & Partial<Pick<WorkflowSnapshot, "verification">>, proof: ProofContext | undefined): Promise<ProofContext | undefined> {
  const digest = workflow.candidate?.digest;
  if (proof === undefined || digest === undefined) return proof;
  try {
    const location = await workspaceKeys(deps, task.workspaceId);
    // Beta 1211: the worker's measurement of the change's new tests on the original code (`test-proof.json`), read back for this code; without it no test could prove a requirement and no review of Rovara's tests was asked.
    const measured = await withKeptTestProof(deps, { workspace: location.workspaceKey, workspaceId: task.workspaceId }, workflow, proof);
    // EMULATOR 1213: the test services of the run that checked this code (the review is told which ones Rovara provides; the pull request names them).
    const served = await withKeptTestServices({ store: deps.store, artifacts: deps.artifacts, companyId: deps.companyId }, { workspace: location.workspaceKey, workspaceId: task.workspaceId }, workflow, measured);
    return withTestRules(served, await readKeptTestRules(deps, location.workspaceKey, digest, proofRulesOf(measured?.testProof)));
  } catch {
    return proof;
  }
}

/**
 * The meter of a test review's call: the task's own meter first (`deps.tierReviewMeter`, priced with the exact prompt), then the count of reviewer calls for this code (`reserveReviewerCall`, per head and per task), as the tier
 * pass does. A refusal of either is the failure of the review, never a pass. The "head" the count is kept under is this code's digest, so a test review never uses the pull request heads' allowance.
 */
function meterOf(deps: TaskFlowDeps, task: TaskRecord, checking: CheckingModel, candidateDigest: string, promptChars: number): (prompt: string) => Promise<TierMeterAnswer> {
  return async (prompt) => {
    // No meter, no review: unlike the lighter flow's reviewers, a test review is never made unmetered ("could not check").
    if (deps.tierReviewMeter === undefined) return "unavailable";
    const room = await deps.tierReviewMeter({ taskId: task.taskId, purpose: "code_review", model: checking.model, promptChars, prompt });
    if (room !== true) return room;
    const reserved = await reserveReviewerCall(deps, { taskId: task.taskId, head: `test-review-${candidateDigest}` });
    if (reserved === "ok") return true;
    if (reserved === "unreadable") return "unavailable";
    log(deps, { event: "test_review.call_limit", taskId: task.taskId, limit: reserved, max: reserved === "head" ? REVIEWER_CALLS_PER_HEAD_MAX : REVIEWER_CALLS_PER_TASK_MAX });
    return reserved === "task" ? "task_call_limit" : "call_limit";
  };
}

/**
 * The plan's checks the rule reads for a requirement: named for it, or a run of the test suite named for a requirement above it (`proof-table.ts` `planRuleCheckProves`, the same map the rule's `backedChecksOf` reads). Any
 * other check named for a parent is not this requirement's evidence, so it is never paid a review on this requirement's account.
 */
const linkedChecksOf = (proof: ProofContext, claimId: string): string[] =>
  proof.plan === undefined ? [] : Object.entries(planRuleCheckProves(proof.plan)).filter(([, claimIds]) => claimIds.includes(claimId)).map(([checkId]) => checkId);

/** What TESTPROOF measured for a requirement's checks, in the fixed codes the reviewer is shown (never command output). */
function resultsOf(proof: ProofContext, workflow: WorkflowSnapshot, checkIds: readonly string[], keeps: boolean, plannedToFail = false, linked?: readonly TestRequirementItem[]): TestReviewResults {
  const items = measuredItemsOf(proof, workflow).filter((item) => checkIds.includes(item.checkId));
  // A review of ONE requirement's linked tests reads those tests' own measurement, never another test's in the same check.
  const own = linked ?? items;
  const item = own.find((entry) => entry.verdict === "proves_change") ?? own[0];
  const changedTests = [...new Set(items.flatMap((entry) => (entry.granularity === "test" && entry.test !== undefined ? [entry.test] : [])))].slice(0, 20);
  const linkedTests = (linked ?? []).slice(0, 20).map((entry) => ({ test: entry.test ?? "", original: { verdict: entry.verdict, reason: entry.reason } }));
  return {
    candidate: "passed", ...(changedTests.length === 0 ? {} : { changedTests }), ...(linked === undefined ? {} : { linkedTests }),
    original: item === undefined ? { verdict: "not_checked", reason: "no_proof" } : { verdict: item.verdict, reason: item.reason }, ...(keeps ? { keepsBehaviour: true, ...(plannedToFail ? { plannedToFailOnOld: true as const } : {}) } : {}),
  };
}

/** TESTPROOF's items for this code under the plan's check ids (the rule's own reading of them: `proof-table.ts` `testRequirementInputOf`); none when the proof is not for this code. */
function measuredItemsOf(proof: ProofContext, workflow: WorkflowSnapshot): TestRequirementItem[] {
  const parsed = TestProofSchema.safeParse(proof.testProof);
  if (!parsed.success || parsed.data.candidateDigest !== workflow.candidate?.digest) return [];
  const recorded = recordedCheckIdsOf(workflow);
  return parsed.data.items.flatMap((item) => { const checkId = checkIdOfProofItem(item.checkId, recorded); return checkId === undefined ? [] : [{ checkId, verdict: item.verdict, reason: item.reason, granularity: item.granularity, ...(item.test === undefined ? {} : { test: item.test }) }]; });
}

/** The requirement's own linked tests in one check (per-test proof), or undefined when the check is read as a whole for it: the same function the rule reads (`linkedTestItemsOf`). */
const linkedTestsOf = (proof: ProofContext, workflow: WorkflowSnapshot, claimId: string, checkId: string): TestRequirementItem[] | undefined =>
  linkedTestItemsOf(proof.plan?.provesTests?.[claimId], measuredItemsOf(proof, workflow), checkId);

export interface TestReviewRunInput {
  workflow: WorkflowSnapshot;
  proof: ProofContext | undefined;
  /** The files the code host lists, as the proof section reads them. */
  read: ChangedFilesRead;
  /** The same files with the host's patch text (the tier's files), for the test text and the diff the reviewer sees. */
  files: ReadonlyArray<{ path: string; patch?: string | undefined; status?: string | undefined }>;
}

/**
 * Asks the independent review for every requirement the pure rule has taken as far as it, once for the task's current code, and keeps the answers (and the text of the test files the rules read) in a row of their own. Idempotent:
 * a review that is already kept and settled (it ran, was paid for, or has been asked the most times) is not asked again; one that failed without an answer is asked on the next verification. Never throws. A reviewer, model or meter that fails is kept as `{ ran: false }` ("could not be reviewed"); whatever stops the row being written at all leaves it unwritten, and a proof
 * stamped with the rules version then reads "review pending", never proven (the next verification asks again). Logged by name only.
 */
export function runTestReviews(deps: TaskFlowDeps, task: TaskRecord, input: TestReviewRunInput): Promise<"reviewed" | "already" | "not_applicable" | "unavailable"> {
  return tierReviewTask.run({ taskId: task.taskId }, () => reviewsOf(deps, task, input));
}

/** The plan's checks linked to a requirement that carry Rovara's own tests: TESTPROOF has an item for the check that is not "not a test runner" (the rule's `backedChecksOf`). */
function testChecksOf(proof: ProofContext, workflow: WorkflowSnapshot, claimId: string): string[] {
  const parsed = TestProofSchema.safeParse(proof.testProof);
  if (!parsed.success || parsed.data.candidateDigest !== workflow.candidate?.digest) return [];
  const recorded = recordedCheckIdsOf(workflow);
  const measured = new Set(parsed.data.items.filter((item) => item.verdict !== "not_applicable").flatMap((item) => { const checkId = checkIdOfProofItem(item.checkId, recorded); return checkId === undefined ? [] : [checkId]; }));
  return linkedChecksOf(proof, claimId).filter((checkId) => measured.has(checkId));
}

/**
 * The test checks owed a review (none settled is kept for them), each with the requirements it covers that the rule says wait on it, in the plan's order, and whether EVERY one of them is a requirement the plan marks to keep
 * (`keepsBehaviour`: the reviewer is then told a pass before and after is the expected reading; one requirement that is not to keep and the reviewer judges the test as proof of a change).
 */
interface OwedReview {
  checkId: string; texts: string[]; keeps: boolean;
  /** Some requirement is read to keep only because the plan's "fail" prediction was measured wrong (`keepReadingOf` `predictionWrong`): the reviewer is told, and holds the test to the stricter reading. */ plannedToFail: boolean;
  /** Per-test proof: the review is of ONE requirement, and these are its own linked tests (with their own measurement). Absent: the review is of the whole check, for every requirement it covers. */
  linked?: TestRequirementItem[] | undefined;
}
/**
 * The reviews owed, keyed where each is kept: a requirement read from its own linked tests is owed a review of its own (`testReviewKeyForRequirement`, told exactly which tests are its proof); every other requirement shares its check's
 * review (`testReviewKey`), as before.
 */
function owedTestChecks(proof: ProofContext, workflow: WorkflowSnapshot, parts: ReturnType<typeof proofParts>, kept: KeptRow | undefined): Map<string, OwedReview> {
  const owed = new Map<string, OwedReview>();
  const keepsOf = keepReader(proof, workflow);
  for (const row of parts?.table.rows ?? []) {
    if (row.ruleVerdict?.kind !== "test" || row.ruleVerdict.reason !== "review_not_asked") continue;
    const text = parts?.claimTexts.get(row.claimId) ?? row.requirement;
    for (const checkId of testChecksOf(proof, workflow, row.claimId)) {
      const linked = linkedTestsOf(proof, workflow, row.claimId, checkId);
      const key = linked === undefined ? testReviewKey(checkId) : testReviewKeyForRequirement(checkId, row.claimId);
      if (kept === undefined || !isSettledIn(kept, key)) addOwed(owed, key, { checkId, text, reading: keepsOf(row.claimId), linked });
    }
  }
  return owed;
}
/** Whether the plan marks a requirement to keep (`proof-table.ts` `keepsBehaviour`, over the same check map the rule reads, and the checks TESTPROOF measured passing on the unchanged code, as the rule reads them). */
const keepReader = (proof: ProofContext, workflow: WorkflowSnapshot): ((claimId: string) => { keeps: boolean; predictionWrong: boolean }) => {
  const plan = proof.plan;
  if (plan === undefined) return () => ({ keeps: false, predictionWrong: false });
  const proves = planRuleCheckProves(plan);
  const parsed = TestProofSchema.safeParse(proof.testProof);
  const recorded = recordedCheckIdsOf(workflow);
  const passedOnOld = new Set(parsed.success && parsed.data.candidateDigest === workflow.candidate?.digest
    ? parsed.data.items.filter((item) => item.verdict === "does_not_prove" && item.reason === "passed_on_old").flatMap((item) => checkIdOfProofItem(item.checkId, recorded) ?? []) : []);
  return (claimId) => keepReadingOf(plan, proves, claimId, passedOnOld);
};
const addOwed = (owed: Map<string, OwedReview>, key: string, entry: { checkId: string; text: string; reading: { keeps: boolean; predictionWrong: boolean }; linked: TestRequirementItem[] | undefined }): void => {
  const before = owed.get(key);
  owed.set(key, { checkId: entry.checkId, texts: [...(before?.texts ?? []), entry.text], keeps: (before?.keeps ?? true) && entry.reading.keeps, plannedToFail: (before?.plannedToFail ?? false) || entry.reading.predictionWrong, ...(entry.linked === undefined ? {} : { linked: entry.linked }) });
};

/** The most characters of the requirements one test is shown against. */
const REQUIREMENTS_MAX_CHARS = 4_000;

/** How long a claim on one test's review holds: longer than a review call may take (its deadline, with the meter's reads before it). A claim older than this was left by an asker that stopped; it may be taken again. */
export const TEST_REVIEW_CLAIM_STALE_MS = 2 * REVIEW_TIMEOUT_MS + 60_000;
/** Where the claim on one test's review for this code is kept: only the asker holding it asks (and pays). */
export const testReviewClaimKey = (workspace: DocumentKey, candidateDigest: string, checkId: string): DocumentKey => ({ ...workspace, sk: `TEST_REVIEW_CLAIM#${candidateDigest}#${checkId}` });

/** Takes the claim on one test's review (a condition write: none kept, or one gone stale); the token to give it back, or undefined when another asker holds it. */
async function claimReview(deps: TaskFlowDeps, key: DocumentKey, taskId: string): Promise<string | undefined> {
  const at = (deps.now?.() ?? new Date()).getTime();
  const token = randomUUID();
  const item: StoredDocument = { ...key, entityType: "TEST_REVIEW_CLAIM", taskId, token, claimedAt: at };
  // A claim is short-lived: the store may sweep it a day later (one left by an asker that stopped is stale long before).
  const ttl = deps.store.ttlAttribute;
  if (ttl !== undefined) item[ttl] = Math.floor(at / 1000) + 86_400;
  const written = await deps.store.put({ item, condition: when.or(when.absent(), when.lt("claimedAt", at - TEST_REVIEW_CLAIM_STALE_MS)) });
  return written.applied ? token : undefined;
}

/** Gives a claim back (only the one this asker holds), so a review that failed unpaid may be asked by the next verification. */
const releaseClaim = (deps: TaskFlowDeps, key: DocumentKey, token: string): Promise<unknown> => deps.store.delete({ key, condition: when.eq("token", token) }).catch(() => undefined);

/** How many reviews this pass asked and kept, and how many it left to another asker that held the claim. */
interface AskedReviews { asked: number; lost: number }

/**
 * The independent review of each test check the rule says is owed one, ONCE per check (owner 1212): it is a review of Rovara's TEST, so one verdict answers for every requirement that check covers, named or inherited, and
 * the per-code cap of reviewer calls counts tests, not requirements. The reviewer is shown every owed requirement the test covers. A check whose kept review is settled is not asked again.
 * ONE ASKER: the publication and the merge sweep (or two sweeps) may reach the same code at once. Each review is asked only under a claim (`claimReview`, a condition write keyed by code and check), the kept row is read again
 * after the claim is taken (a review kept meanwhile is not asked again), and each answer is written into the row by its own key, so one asker never writes over another's.
 */
async function askOwedReviews(deps: TaskFlowDeps, task: TaskRecord, input: TestReviewRunInput, parts: ReturnType<typeof proofParts>, digest: string, kept: KeptRow | undefined): Promise<AskedReviews> {
  const { workflow, proof } = input;
  const done: AskedReviews = { asked: 0, lost: 0 };
  if (proof === undefined) return done;
  const owed = owedTestChecks(proof, workflow, parts, kept);
  if (owed.size === 0) return done;
  const location = await workspaceKeys(deps, task.workspaceId);
  const checking = await checkingModelOf(deps, task.workspaceId).catch(() => undefined);
  const call = deps.tierReviewCall;
  const testDiff = input.files.filter((file) => isTestPath(file.path) && file.status !== "removed" && (file.patch ?? "") !== "").map((file) => `--- ${file.path}\n${file.patch}`).join("\n").slice(0, REVIEW_PATCH_MAX_CHARS + 1);
  const ask: OneReviewInput = { proof, workflow, digest, workspace: location.workspaceKey, checking, call, testDiff, testSources: testSourcesOf(input.files), providedServices: providedAwsServicesOf(proof.testServices), codeHasStartup: sourceHasStartupHook(input.files.filter((file) => !isTestPath(file.path) && !PROSE_PATH.test(file.path) && file.status !== "removed").map((file) => file.patch ?? "")) };
  for (const [key, owedReview] of owed) {
    const result = await askOneReview(deps, task, ask, key, owedReview);
    if (result === "lost") done.lost += 1;
    if (result === "asked") done.asked += 1;
  }
  return done;
}

interface OneReviewInput { proof: ProofContext; workflow: WorkflowSnapshot; digest: string; workspace: DocumentKey; checking: CheckingModel | undefined; call: TaskFlowDeps["tierReviewCall"]; testDiff: string; testSources: ChangedTestSource[]; /** The changed source holds a startup hook (`startup-coverage.ts`). */ codeHasStartup: boolean; /** EMULATOR 1213: the AWS services Rovara local AWS provided to the checks. */ providedServices: string[] }

/** One test's review, under its claim: "lost" when another asker holds it, "settled" when a review was kept meanwhile, "asked" when this pass asked and kept it. The claim is always given back. */
async function askOneReview(deps: TaskFlowDeps, task: TaskRecord, input: OneReviewInput, key: string, owedReview: OwedReview): Promise<"lost" | "settled" | "asked"> {
  const { proof, workflow, digest, workspace, checking, call, testDiff } = input;
  const { checkId } = owedReview;
  // A check's shared review keeps its claim under the check id (as before); a requirement's own review under its own key.
  const claim = testReviewClaimKey(workspace, digest, owedReview.linked === undefined ? checkId : key);
  const token = await claimReview(deps, claim, task.taskId);
  if (token === undefined) return "lost";
  try {
    const fresh = await readKeptRow(deps, workspace, digest, proofRulesOf(proof.testProof));
    if (fresh !== undefined && isSettledIn(fresh, key)) return "settled";
    const requirement = owedReview.texts.map((text) => `- ${text}`).join("\n").slice(0, REQUIREMENTS_MAX_CHARS);
    // Anything that stops a review (no reviewer, no meter, no model, a throw) is kept as such: every requirement the test covers says why in words, and the task never waits on it. A test review is never made unmetered.
    const outcome: TestReviewOutcome = call === undefined ? { ran: false, failure: "no_reviewer" } : deps.tierReviewMeter === undefined ? { ran: false, failure: "no_meter" } : checking === undefined ? { ran: false, failure: "no_model" }
      : await reviewRovaraTest({ call, model: checking, requirement, testDiff, codeHasStartup: input.codeHasStartup, providedServices: input.providedServices, results: resultsOf(proof, workflow, [checkId], owedReview.keeps, owedReview.plannedToFail, owedReview.linked), meter: meterOf(deps, task, checking, digest, testDiff.length) }).catch((): TestReviewOutcome => ({ ran: false, failure: "review_error" }));
    await keepReview(deps, workspace, digest, { key, outcome, attempts: (fresh?.attempts[key] ?? 0) + 1, testSources: input.testSources, ...(fresh?.stale === true ? { stale: true } : {}) });
    return "asked";
  } finally {
    await releaseClaim(deps, claim, token);
  }
}

const json = (value: unknown): never => JSON.parse(JSON.stringify(value)) as never;

/** Makes sure the row for this code exists (with the test text the rules read), without touching one that does. */
async function ensureRow(deps: TaskFlowDeps, workspace: DocumentKey, digest: string, testSources: ChangedTestSource[]): Promise<void> {
  const key = testReviewsKey(workspace, digest);
  const created = await deps.store.put({ item: { ...key, entityType: "TEST_REVIEWS", proofRules: PROOF_RULES_VERSION, candidateDigest: digest, reviewedAt: (deps.now?.() ?? new Date()).toISOString(), reviews: {}, attempts: {}, testSources: json(testSources) }, condition: when.absent() });
  // A row kept before the count existed has no `attempts`: give it one, so an answer can be written under it by key.
  if (!created.applied) await deps.store.update({ key, ops: [change.setIfAbsent("attempts", {})], condition: when.present() });
}

/**
 * Writes one review into the row for this code by its own key (and its attempts), leaving every other kept review as it is. A `stale` row (kept under older rules) is cleared first, only while it is still older than these rules, so no
 * review of the older measurement is read under the new stamp; another asker's newer answer is never cleared.
 */
async function keepReview(deps: TaskFlowDeps, workspace: DocumentKey, digest: string, input: { key: string; outcome: TestReviewOutcome; attempts: number; testSources: ChangedTestSource[]; stale?: true }): Promise<void> {
  await ensureRow(deps, workspace, digest, input.testSources);
  if (input.stale === true) await clearStaleRow(deps, workspace, digest);
  await deps.store.update({
    key: testReviewsKey(workspace, digest),
    ops: [change.set(["reviews", input.key], json(input.outcome)), change.set(["attempts", input.key], input.attempts), change.set("testSources", json(input.testSources)), change.set("proofRules", PROOF_RULES_VERSION), change.set("reviewedAt", (deps.now?.() ?? new Date()).toISOString())],
    condition: when.present(),
  });
}

/** Clears a row kept under older proof rules (its reviews and their counts), stamped with these rules; a row already at these rules (another asker cleared it and wrote) is left as it is. */
async function clearStaleRow(deps: TaskFlowDeps, workspace: DocumentKey, digest: string): Promise<void> {
  const key = testReviewsKey(workspace, digest);
  const ops = [change.set("reviews", {}), change.set("attempts", {}), change.set("proofRules", PROOF_RULES_VERSION)];
  await deps.store.update({ key, ops, condition: when.and(when.present(), when.or(when.lt("proofRules", PROOF_RULES_VERSION), when.notExists("proofRules"))) });
}

async function reviewsOf(deps: TaskFlowDeps, task: TaskRecord, input: TestReviewRunInput): Promise<"reviewed" | "already" | "not_applicable" | "unavailable"> {
  const { workflow, proof, read } = input;
  const digest = workflow.candidate?.digest;
  if (proof === undefined || digest === undefined || proof.plan === undefined) return "not_applicable";
  try {
    const location = await workspaceKeys(deps, task.workspaceId);
    const kept = await readKeptRow(deps, location.workspaceKey, digest, proofRulesOf(proof.testProof));
    if (kept !== undefined && kept.stale !== true && !hasUnsettled(kept)) return "already";
    const testSources = testSourcesOf(input.files);
    const live: KeptRules = { reviews: {}, testSources };
    const parts = proofParts(workflow, withTestRules(proof, live), read);
    // No requirement is carried by a test of Rovara's own (a run-record verdict is no test): the rules have nothing to say, so nothing is asked and nothing is kept (every read of the proof is then what it was).
    if (!(parts?.table.rows ?? []).some((row) => row.ruleVerdict !== undefined && row.ruleVerdict.kind !== "page" && row.ruleVerdict.kind !== "signed_in" && row.ruleVerdict.kind !== "run")) return "not_applicable";
    const asked = await askOwedReviews(deps, task, input, parts, digest, kept);
    if (asked.asked > 0) return "reviewed";
    // What was kept and unsettled is no longer owed a review by the rule (the plan or proof moved on), or another asker holds every owed one (it writes them): nothing to write here.
    if (kept !== undefined || asked.lost > 0) return "already";
    // Nothing owed a review: the row still keeps the test text, so the rules that read it are judged.
    await ensureRow(deps, location.workspaceKey, digest, testSources);
    return "reviewed";
  } catch (error) {
    log(deps, { event: "test_review.not_kept", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return "unavailable";
  }
}
