// Owner 2026-12-27: a check the plan check doubted gives no proof itself, but it does not cancel a SEPARATE proof of the same requirement that passed its own review. The proof table decides it here, once per row, so every reader of the
// row (the record, the verdict, the task page, the merge) follows without a rule of its own: they all read `notProvenReason`. A mock and unconfirmed scripted replies are never set aside.
//
// The doubted check may say nothing about whether its own doubt is set aside. It can change how the OTHER checks read (the test names a requirement links to, a prediction or a review that makes the requirement one "to keep"), so the
// question is asked of the same table built from the plan WITHOUT the doubted checks (`withoutChecks`): the doubt is set aside only where that table proves the requirement too.
//
// A doubted check that passes is often weak itself (it passed on the old code too, could not load there, its own review failed or never ran), and the one rule reads the weakest check, so the row does not read proven beside it. It is
// decided the same way, and the row then takes that table's reading (`RowReading.instead`), so the weak check neither proves nor cancels. What such a check says of the CHANGE or of the requirement, not of itself, still holds the row
// (`speaksAgainst`, and a reviewer's other reading of the requirement's kind, which `withoutChecks` keeps).
import {
  PROOF_NOTES_MAX, keepShownByControl, proofNote, testRequirementControlRunsOf, testReviewKey, testReviewKeyForRequirement, testReviewPasses, type PlanClaim, type RequirementProofReason, type RequirementProofVerdict, type TestProof, type TestProofReason, type TestReviewOutcome, type UntrustedDoubt,
} from "@agentx/contracts";
import { checkIdOfProofItem, readinessIdsMatch } from "./readiness-ids.js";
import type { ProofEvidence, ProofResult, ProofRow, ProofTableInput } from "./proof-table.js";

/**
 * One plan check of a row as the table read it: its evidence, whether a doubt reaches it here (whatever its result), the reason its scripted replies carry (a doubt otherwise hides that one), whether they are open whatever the test proof
 * measured (the row's own reason is read only for a check that failed on the old code), and its caveat notes.
 */
export interface RowPass { checkId: string; item: ProofEvidence; doubted: boolean; replyReason: ProofEvidence["notProvenReason"]; repliesOpen?: boolean; notes?: readonly string[] }
/** What was decided for the rows already built (a part's row comes before its parent's): per requirement, the doubted checks that still hold it, and those set aside. */
export interface SettledDoubts { held: Map<string, ReadonlySet<string>>; aside: Map<string, ReadonlySet<string>> }
/** A table and the requirements in it that a reviewed proof of their own proves (`hasOwnReviewedProof`). */
export interface ReviewedTable { rows: readonly ProofRow[]; reviewedOwn: ReadonlySet<string> }

/** What was decided for a row: the note to add, or, where only its weak doubted checks kept it from proven, the row to show in place of the one read, with the parts that table left out of its decision. */
export interface RowReading {
  notes: string[];
  /** The doubted checks without which the row would only wait for the review of its other checks: that review is asked (`owedTestChecks`), or the separate proof would never get one. */
  reviewOwedWithout?: readonly string[];
  instead?: { row: ProofRow; leftOut: ReadonlySet<string> };
}

interface SettledRow {
  claimId: string;
  /** The table reads the row proven (a doubted check's own evidence never makes it so). */
  proven: boolean;
  /** The requirement and its parts. */
  covered: ReadonlySet<string>;
  /** The requirement and those above it: a check planned for one of these reaches the row directly, not through a part. */
  planned: readonly string[];
  proves: Readonly<Record<string, readonly string[]>>;
  /** All the row's evidence, in its order. */
  evidence: readonly ProofEvidence[];
  /** Why the one rule kept the row from proven, when it did. */
  reason?: RequirementProofReason | undefined;
  /** The result of a part, already decided. */
  resultOf: (claimId: string) => ProofResult | undefined;
}

/**
 * Whether a proof of this requirement's OWN passed its own independent review: a measured browser check (`pageMeasureProofOf` and its signed-in twin read Proven only when it failed before, passes now and the reviewer agrees), or a check
 * whose evidence is `proven` (never a doubted one's) and whose review for this requirement passed, shown that check's own test files (`answersThatCount` left every other answer out of the input). The one rule must prove the requirement too, so nothing weaker is hidden.
 */
function hasOwnReviewedProof(input: ProofTableInput, claimId: string, ruled: RequirementProofVerdict | undefined, passes: readonly RowPass[]): boolean {
  if (ruled?.result !== "proven") return false;
  const measured: ReadonlyArray<{ claimId: string; result: string }> = [...(input.pageMeasures ?? []), ...(input.signedInMeasures ?? [])];
  if (measured.some((verdict) => verdict.claimId === claimId && verdict.result === "proven")) return true;
  return passes.some(({ checkId, item }) => {
    const outcome = item.state === "proven" ? input.testRules?.reviews[testReviewKeyForRequirement(checkId, claimId)] : undefined;
    return outcome?.ran === true && testReviewPasses(outcome.verdict);
  });
}

/** Adds the requirement to `reviewed` when a proof of its own passed its own review (`hasOwnReviewedProof`). */
export function noteReviewedProof(reviewed: Set<string>, ...[input, claimId, ruled, passes]: Parameters<typeof hasOwnReviewedProof>): void {
  if (hasOwnReviewedProof(input, claimId, ruled, passes)) reviewed.add(claimId);
}

const without = <T>(record: Readonly<Record<string, T>> | undefined, drop: (key: string) => boolean): Record<string, T> => Object.fromEntries(Object.entries(record ?? {}).filter(([key]) => !drop(key)));

/** A list keyed by the worker's `readiness:<index>` ids (entries with a `checkId`, or the ids alone) as it would read had the removed checks never run: their entries gone, the rest numbered again over the checks that are left. */
function listWithout<T>(list: readonly T[], recorded: readonly string[], removed: ReadonlySet<string>): T[] {
  const left = recorded.filter((id) => !removed.has(id));
  return list.flatMap((entry) => {
    const id = typeof entry === "string" ? entry : (entry as { checkId?: unknown } | null)?.checkId;
    const planId = typeof id === "string" ? checkIdOfProofItem(id, recorded) : undefined;
    if (planId === undefined) return [entry];
    if (removed.has(planId)) return [];
    const checkId = `readiness:${String(left.indexOf(planId))}`;
    return [(typeof entry === "string" ? checkId : { ...entry, checkId }) as T];
  });
}

/** Every list of the test proof without the removed checks (`listWithout`). */
const proofWithout = (proof: TestProof, recorded: readonly string[], removed: ReadonlySet<string>): TestProof =>
  Object.fromEntries(Object.entries(proof).map(([key, value]) => [key, Array.isArray(value) ? listWithout<unknown>(value, recorded, removed) : value])) as TestProof;

/**
 * Whether a doubt may be decided beside this code's test proof (`bound`: the proof as the table reads it, undefined when it cannot). The rule ignores a proof it cannot read, or that does not name exactly the recorded checks, WHOLE: another
 * check's bad result is then hidden, and the doubted check may be the very one that hides it, so no doubt is set aside. With no proof, one of other code, or one that measured no test at all (no test changed, or the original code
 * could not be shown: the worker then keeps only its items for checks that run no test), there is no result to hide. One item that did not pass on the new code is a result.
 */
export function proofHidesNothing(input: ProofTableInput, bound: TestProof | undefined): boolean {
  if (input.testProof === undefined || input.testProof.candidateDigest !== input.candidateDigest) return true;
  return bound !== undefined && ((bound.status !== "checked" && bound.items.every((item) => item.verdict === "not_applicable")) || readinessIdsMatch(bound.items.map((item) => item.checkId), input.recordedCheckIds));
}

/** The test names only the removed checks reported. */
function testsOnlyOf(input: ProofTableInput, removed: ReadonlySet<string>): ReadonlySet<string> {
  const named = (own: boolean) => (input.testProof?.items ?? []).flatMap((item) => (item.test !== undefined && removed.has(checkIdOfProofItem(item.checkId, input.recordedCheckIds) ?? "") === own ? [item.test] : []));
  const others = new Set(named(false));
  return new Set(named(true).filter((test) => !others.has(test)));
}

const flatClaims = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flatClaims(claim.children ?? [])]);
const fileOfTest = (test: string): string => test.split("::")[0]!;

/**
 * The table's input as if the plan had never had these checks: their plan entries, results, dry runs, measurements, reviews and doubts, and the tests (names and sources) only they ran. One thing stays: a review of theirs that read a
 * requirement as another kind than its tag. That is said of the requirement, not of the check, and it only ever keeps the stricter rule (`disputedKind`).
 */
export function withoutChecks(input: ProofTableInput, removed: ReadonlySet<string>): ProofTableInput {
  const gone = (id: string) => removed.has(id);
  const { plan } = input;
  const recorded = input.recordedCheckIds ?? [];
  const proves = without(plan.checks?.proves, gone);
  const tests = testsOnlyOf(input, removed);
  const planned = new Set(Object.values(proves).flat());
  // A requirement whose every linked test was the removed checks': it has no link left. Where another check is planned for it the old names stay, so that check is never taken for the linked test it is not.
  const provesTests = Object.fromEntries(Object.entries(plan.provesTests ?? {}).flatMap(([claimId, names]) => {
    const left = names.filter((name) => !tests.has(name));
    return left.length > 0 ? [[claimId, left]] : planned.has(claimId) ? [[claimId, names]] : [];
  }));
  const keptFiles = new Set((input.testProof?.items ?? []).flatMap((item) => (item.test === undefined || tests.has(item.test) ? [] : [fileOfTest(item.test)])));
  const goneFiles = new Set([...tests].map(fileOfTest).filter((file) => !keptFiles.has(file)));
  const tags = new Map(flatClaims(plan.claims).map((claim) => [claim.id, claim.kind]));
  const disputes = (id: string, key: string): boolean => {
    const outcome: TestReviewOutcome | undefined = input.testRules?.reviews[key];
    const tag = tags.get(key.slice(testReviewKeyForRequirement(id, "").length));
    return tag !== undefined && outcome?.ran === true && outcome.verdict.kind !== undefined && outcome.verdict.kind !== tag;
  };
  const reviewOfGone = (key: string) => [...removed].some((id) => key === testReviewKey(id) || (key.startsWith(testReviewKeyForRequirement(id, "")) && !disputes(id, key)));
  return {
    ...input,
    plan: {
      ...plan,
      ...(plan.checks === undefined ? {} : { checks: { ...plan.checks, proposed: plan.checks.proposed.filter((check) => !gone(check.id)), proves, ...(plan.checks.expectOnBase === undefined ? {} : { expectOnBase: without(plan.checks.expectOnBase, gone) }) } }),
      ...(plan.provesTests === undefined ? {} : { provesTests }),
    },
    checkResults: input.checkResults.filter((result) => !gone(result.checkId)),
    ...(input.checkBaseRuns === undefined ? {} : { checkBaseRuns: without(input.checkBaseRuns, gone) }),
    ...(input.recordedCheckIds === undefined ? {} : { recordedCheckIds: recorded.filter((id) => !gone(id)) }),
    testProof: input.testProof === undefined ? undefined : proofWithout(input.testProof, recorded, removed),
    // The run against the real model is keyed by the same worker ids: left as it was, its answers would be read for another check.
    ...(input.realModelRun === undefined ? {} : { realModelRun: { ...input.realModelRun, items: listWithout(input.realModelRun.items, recorded, removed) } }),
    doubtedCheckIds: input.doubtedCheckIds?.filter((id) => !gone(id)),
    doubts: input.doubts?.filter((doubt) => !gone(doubt.checkId)),
    ...(input.testRules === undefined ? {} : { testRules: { ...input.testRules, reviews: without(input.testRules.reviews, reviewOfGone), testSources: input.testRules.testSources.filter((file) => !goneFiles.has(file.path)) } }),
  };
}

/** Whether a doubted check reaches the row only through its parts, and was set aside for one of them. */
function settledByParts(checkId: string, row: SettledRow, parts: readonly string[], settled: SettledDoubts): boolean {
  return !row.planned.some((id) => row.proves[checkId]?.includes(id) === true) && parts.some((id) => settled.aside.get(id)?.has(checkId) === true);
}

/** The reasons of a proof that behaviour stayed the same (a test that passed on the old code too). */
const UNCHANGED_REASONS: ReadonlySet<string | undefined> = new Set<RequirementProofReason>(["test_unchanged_passes_both", "test_unchanged_prediction_wrong"]);

/** The entries of a list of the test proof that are about this plan check. */
const entriesOf = <T extends { checkId: string }>(list: readonly T[] | undefined, checkId: string, recorded: readonly string[] | undefined): T[] => (list ?? []).filter((entry) => checkIdOfProofItem(entry.checkId, recorded) === checkId);

/**
 * What each reason a check's measurement can carry says when the check is doubted, for a check that passed on the new code. `aside`: nothing against the change or the requirement. `shows_change`: its tests did not pass on the old code, for
 * a cause that may be the old behaviour, so it speaks against a requirement shown UNCHANGED, and only against that. `holds`: it did not pass on the new code (the clean copy of the exact commit), or its result there was withheld.
 * A list of every reason: a new one does not compile until it is decided here, and one this code does not know holds (`itemSays`).
 */
const ITEM_SAYS: Readonly<Record<TestProofReason, "aside" | "shows_change" | "holds">> = {
  passed_on_old: "aside", not_a_test_check: "aside",
  // It stopped at code the change added (or was not there to run): it never reached the old behaviour.
  new_code_missing_on_old: "aside", load_failure_on_old: "aside", test_missing_on_old: "aside",
  // The run on the OLD code gave no answer; the pass on the new code stands.
  timed_out: "aside", stopped: "aside", budget: "aside", infrastructure: "aside",
  assertion_failed_on_old: "shows_change", failed_on_old: "shows_change", needs_change_to_load: "shows_change", unrecognized_failure_on_old: "shows_change", old_code_does_not_build: "shows_change",
  not_passed_on_new: "holds", hidden_environment_in_work_tree: "holds",
};
const itemSays = (item: { reason: TestProofReason }): "aside" | "shows_change" | "holds" => ITEM_SAYS[item.reason] ?? "holds";

const itemsOfCheck = (input: ProofTableInput, checkId: string): TestProof["items"] => entriesOf(input.testProof?.items, checkId, input.recordedCheckIds);

/** What an item says of a test that ran and passed on the new code. */
const MEASURED_VERDICTS: ReadonlySet<string> = new Set(["proves_change", "does_not_prove", "could_not_run_on_old"]);

/**
 * Owner 2026-12-30: whether this very check ran on the new code, passed, and measured more than 0 tests: what answers a doubt typed `broken` ("it will not run"), once its review passed too (`brokenAnswered`). The results are of the task's
 * current code or there are none (`proofCheckResults`), and `bound` is the test proof of that code. How many tests passed: the runner's own report (the control round's count for this check on the new code, or a test it names), which a
 * printed line never outvotes, else the summary line the broker read from this run's output. A comparison that could not be read, or one test that did not pass on the new code, answers nothing.
 */
function ranItsTests(input: ProofTableInput, bound: TestProof | undefined, checkId: string): boolean {
  const result = input.checkResults.find((entry) => entry.checkId === checkId);
  if (result?.status !== "PASS" || result.couldNotRun === true || !proofHidesNothing(input, bound)) return false;
  const items = entriesOf(bound?.items, checkId, input.recordedCheckIds);
  if (items.some((item) => itemSays(item) === "holds")) return false;
  const counted = entriesOf(bound?.controlRuns, checkId, input.recordedCheckIds).flatMap((run) => (run.tests === "read" ? [run.headPassedCount] : []));
  if (counted.length > 0) return counted.every((count) => count > 0);
  return items.some((item) => item.test !== undefined && MEASURED_VERDICTS.has(item.verdict)) || (result.testsRan ?? 0) > 0;
}

/**
 * Whether a doubt typed exactly `broken` is answered for a requirement: the check ran its tests (`ranItsTests`), and the review of THIS check passed for the requirement, or, where the check is planned only for parts of it, for every one of
 * those parts. Any other doubt is never answered here.
 */
export function brokenAnswered(input: ProofTableInput, bound: TestProof | undefined, doubt: UntrustedDoubt, row: { claimId: string; ancestors: readonly string[]; covered: ReadonlySet<string> }): boolean {
  if (doubt.broken !== true || !ranItsTests(input, bound, doubt.checkId)) return false;
  const planned = input.plan.checks?.proves?.[doubt.checkId] ?? [];
  const own = [row.claimId, ...row.ancestors].some((id) => planned.includes(id));
  const asked = own ? [row.claimId] : planned.filter((id) => row.covered.has(id));
  return asked.length > 0 && asked.every((id) => { const review = input.testRules?.reviews[testReviewKeyForRequirement(doubt.checkId, id)]; return review?.ran === true && testReviewPasses(review.verdict); });
}

/** The command a plan check runs, and where (undefined: the plan does not list it). */
function runOf(input: ProofTableInput, checkId: string): string | undefined {
  const command = input.plan.checks?.proposed.find((check) => check.id === checkId)?.command;
  return command === undefined ? undefined : JSON.stringify([command.cwd, command.executable, command.args]);
}

/**
 * A test both the doubted check and another check of the row ran, that read differently on the old code, or that the doubted check's own reviewer did not accept: one test with two answers is no separate proof. The same command in the same
 * folder is the same run, so the same tests, unless both name their tests (the names then say which are shared).
 */
function sharesDisputedTest(input: ProofTableInput, checkId: string, claimId: string, others: readonly string[]): boolean {
  const review = input.testRules?.reviews[testReviewKeyForRequirement(checkId, claimId)];
  const refused = review?.ran === true && !testReviewPasses(review.verdict);
  const items = itemsOfCheck(input, checkId);
  const run = runOf(input, checkId);
  const named = (list: TestProof["items"]) => list.length > 0 && list.every((item) => item.test !== undefined);
  return others.some((other) => {
    const theirs = itemsOfCheck(input, other);
    const sameRun = run !== undefined && runOf(input, other) === run && !(named(items) && named(theirs));
    return items.some((item) => theirs.some((one) => (sameRun || (item.test !== undefined && one.test === item.test)) && (refused || one.verdict !== item.verdict || one.reason !== item.reason)));
  });
}

/** For a requirement the separate proof shows UNCHANGED: the doubted check was predicted to fail on the old code, or its tests did not pass there (`ITEM_SAYS`). */
const saysItChanged = (input: ProofTableInput, checkId: string): boolean =>
  input.plan.checks?.expectOnBase?.[checkId] === "fail" || itemsOfCheck(input, checkId).some((item) => itemSays(item) === "shows_change");

/** The one rule's reasons once it reached the independent review of the row's tests. */
const REVIEW_REASONS: ReadonlySet<string | undefined> = new Set<RequirementProofReason>(["review_failed", "review_not_checked", "review_not_set_up"]);

/**
 * Whether the rule still waits for a review: some check's was never asked (the row then stays "being reviewed" and is asked for, `owedTestChecks`), or this doubted check's was not, behind another check's answer. It ends as it always did: an
 * answer, or the failure the review pass keeps when it gives up (`endHeldTestReviews`), and the rule here then decides. A check with nothing to review is never asked, so it is not waited for: only its kept tests are, for a requirement to keep.
 */
function awaitsReview(input: ProofTableInput, row: SettledRow, checkId: string, unchanged: boolean): boolean {
  if (row.reason === "review_not_asked") return true;
  if (input.checksWithNoTests?.includes(checkId) === true && !(unchanged && keepShownByControl(testRequirementControlRunsOf(input.testProof?.controlRuns, (id) => checkIdOfProofItem(id, input.recordedCheckIds)), checkId, input.plan.provesTests?.[row.claimId])?.shown === true)) return false;
  return REVIEW_REASONS.has(row.reason) && input.testRules?.reviews[testReviewKeyForRequirement(checkId, row.claimId)] === undefined
    && row.planned.some((id) => row.proves[checkId]?.includes(id) === true) && itemsOfCheck(input, checkId).some((item) => item.verdict !== "not_applicable");
}

/**
 * Whether a weak doubted check measured something against the change or the requirement, which no separate proof answers: the change weakened its existing tests, a test that passed on the old code fails now, the requirement is one to keep
 * and it shows a change (`saysItChanged`), or its own test is the separate proof's test (`sharesDisputedTest`).
 */
function speaksAgainst(input: ProofTableInput, checkId: string, claimId: string, unchanged: boolean, others: readonly string[]): boolean {
  const { testProof: proof, recordedCheckIds: recorded } = input;
  return entriesOf(proof?.weakening, checkId, recorded).some((entry) => entry.skippedAfter > entry.skippedBefore || entry.absentOnNewCount > 0)
    || entriesOf(proof?.controlRuns, checkId, recorded).some((run) => (run.regressedCount ?? 0) > 0)
    || (unchanged && saysItChanged(input, checkId))
    || sharesDisputedTest(input, checkId, claimId, others);
}

/**
 * Sets aside the doubted checks of a row that need not hold it, and returns the note that says so (none when nothing was) or the row to show instead. `tableWithout` is the table built without the given checks (absent: no doubt is decided
 * here). A doubt that still holds a part holds every requirement above it, one that is not set aside keeps the row from Proven, as before, and a doubted check that did anything but pass on the new code keeps all of them.
 */
export function settleDoubts(input: ProofTableInput, passes: readonly RowPass[], row: SettledRow, settled: SettledDoubts, tableWithout: ((checkIds: ReadonlySet<string>) => ReviewedTable) | undefined): RowReading {
  const doubted = passes.filter((pass) => pass.doubted);
  const table = tableWithout !== undefined && mayBeSetAside(input, doubted) ? tableWithout(new Set(doubted.map((pass) => pass.checkId))) : undefined;
  const same = table?.rows.find((other) => other.claimId === row.claimId);
  const aside = table === undefined || same === undefined ? [] : liftedOf(input, passes, row, settled, table, same);
  const lifted = new Set(aside.map((pass) => pass.checkId));
  for (const { item } of aside) {
    delete item.notProvenReason;
    item.doubtSetAside = true;
  }
  settled.aside.set(row.claimId, lifted);
  settled.held.set(row.claimId, new Set(doubted.flatMap(({ checkId }) => (lifted.has(checkId) ? [] : [checkId]))));
  if (table === undefined || same === undefined || aside.length === 0) return { notes: [], ...(row.reason !== "review_not_asked" && same?.ruleVerdict?.kind === "test" && same.ruleVerdict.reason === "review_not_asked" ? { reviewOwedWithout: doubted.map((pass) => pass.checkId) } : {}) };
  return row.proven ? { notes: [proofNote("doubted_not_counted")] } : { notes: [], instead: { row: rowFrom(same, row, aside), leftOut: leftOutIn(table) } };
}

/** Whether any doubt of the row can be set aside at all (else no table is built): there is one, and every doubted check passed on the new code, also where the comparison ran it again (`ITEM_SAYS`). */
const mayBeSetAside = (input: ProofTableInput, doubted: readonly RowPass[]): boolean =>
  doubted.length > 0 && doubted.every(({ checkId, item }) => item.state === "passed" && !itemsOfCheck(input, checkId).some((measured) => itemSays(measured) === "holds"));

/** The parts that table left out of their parent's decision (their rows say so). */
const leftOutIn = (table: ReviewedTable): ReadonlySet<string> => new Set(table.rows.filter((other) => other.notes?.includes(proofNote("implementation_detail")) === true).map((other) => other.claimId));

/** The row of the table without the doubted checks, with those checks shown in their place as passed and not counted. */
function rowFrom(same: ProofRow, row: SettledRow, aside: readonly RowPass[]): ProofRow {
  const evidence = [...same.evidence];
  for (const { item } of aside) evidence.splice(row.evidence.indexOf(item), 0, item);
  const notes = [...new Set([...(same.notes ?? []), ...aside.flatMap((pass) => pass.notes ?? [])])].slice(0, PROOF_NOTES_MAX - 1);
  return { ...same, evidence, notes: [...notes, proofNote("doubted_not_counted")] };
}

function liftedOf(input: ProofTableInput, passes: readonly RowPass[], row: SettledRow, settled: SettledDoubts, table: ReviewedTable, same: ProofRow): RowPass[] {
  if (same.result !== "proven" || same.evidence.some((item) => item.notProvenReason !== undefined)) return [];
  const doubted = passes.filter((pass) => pass.doubted);
  const parts = [...row.covered].filter((id) => id !== row.claimId);
  const free = doubted.filter(({ checkId, item, replyReason }) =>
    item.notProvenReason === "doubted_by_plan_check" && replyReason === undefined && !parts.some((id) => settled.held.get(id)?.has(checkId) === true)
    && (table.reviewedOwn.has(row.claimId) || settledByParts(checkId, row, parts, settled)));
  return row.proven || (free.length === doubted.length && onlyWeak(input, passes, row, table, same)) ? free : [];
}

/** Whether nothing but the weakness of the doubted checks themselves keeps the row from proven: no open scripted reply, no review still to come (`awaitsReview`), nothing they measured speaks against it (`speaksAgainst`), and no part reads worse here than in the table without them. */
function onlyWeak(input: ProofTableInput, passes: readonly RowPass[], row: SettledRow, table: ReviewedTable, same: ProofRow): boolean {
  if (row.reason === "test_keep_not_shown") return false;
  const doubted = passes.filter((pass) => pass.doubted);
  const others = passes.filter((pass) => !pass.doubted).map((pass) => pass.checkId);
  const unchanged = UNCHANGED_REASONS.has(same.ruleVerdict?.reason);
  if (doubted.some((pass) => pass.repliesOpen === true || awaitsReview(input, row, pass.checkId, unchanged) || speaksAgainst(input, pass.checkId, row.claimId, unchanged, others))) return false;
  return table.rows.every((part) => part.claimId === row.claimId || !row.covered.has(part.claimId) || part.result !== "proven" || row.resultOf(part.claimId) === "proven");
}
