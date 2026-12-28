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
  PROOF_NOTES_MAX, proofNote, testReviewKey, testReviewKeyForRequirement, testReviewPasses, type PlanClaim, type RequirementProofReason, type RequirementProofVerdict, type TestProof, type TestReviewOutcome,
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
export interface RowReading { notes: string[]; instead?: { row: ProofRow; leftOut: ReadonlySet<string> } }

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
 * whose evidence is `proven` (never a doubted one's) and whose review for this requirement passed. The one rule must prove the requirement too, so nothing weaker is hidden.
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

/**
 * Every list of the test proof without the removed checks (`listWithout`). A proof that does not name exactly the recorded checks is about none of them, and stays so (no items): the removed check may be the very one it does not name, and
 * the ids left would then read as a match.
 */
const proofWithout = (proof: TestProof, recorded: readonly string[], removed: ReadonlySet<string>): TestProof =>
  !readinessIdsMatch(proof.items.map((item) => item.checkId), recorded) ? { ...proof, items: [] } : Object.fromEntries(Object.entries(proof).map(([key, value]) => [key, Array.isArray(value) ? listWithout<unknown>(value, recorded, removed) : value])) as TestProof;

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

/** A test both the doubted check and another check of the row ran, that read differently on the old code, or that the doubted check's own reviewer did not accept: one test with two answers is no separate proof. */
function sharesDisputedTest(input: ProofTableInput, checkId: string, claimId: string, others: readonly string[]): boolean {
  const items = (id: string) => entriesOf(input.testProof?.items, id, input.recordedCheckIds).filter((item) => item.test !== undefined);
  const review = input.testRules?.reviews[testReviewKeyForRequirement(checkId, claimId)];
  const refused = review?.ran === true && !testReviewPasses(review.verdict);
  const theirs = others.flatMap(items);
  return items(checkId).some((item) => theirs.some((other) => other.test === item.test && (refused || other.verdict !== item.verdict || other.reason !== item.reason)));
}

/** For a requirement the separate proof shows UNCHANGED: the doubted check was predicted to fail on the old code, or its tests did fail there (stopping at code the change added says nothing of the old behaviour). */
const saysItChanged = (input: ProofTableInput, checkId: string): boolean => input.plan.checks?.expectOnBase?.[checkId] === "fail"
  || entriesOf(input.testProof?.items, checkId, input.recordedCheckIds).some((item) => item.verdict === "proves_change" && item.reason !== "new_code_missing_on_old");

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
  const table = tableWithout !== undefined && mayBeSetAside(doubted) ? tableWithout(new Set(doubted.map((pass) => pass.checkId))) : undefined;
  const same = table?.rows.find((other) => other.claimId === row.claimId);
  const aside = table === undefined || same === undefined ? [] : liftedOf(input, passes, row, settled, table, same);
  const lifted = new Set(aside.map((pass) => pass.checkId));
  for (const { item } of aside) {
    delete item.notProvenReason;
    item.doubtSetAside = true;
  }
  settled.aside.set(row.claimId, lifted);
  settled.held.set(row.claimId, new Set(doubted.flatMap(({ checkId }) => (lifted.has(checkId) ? [] : [checkId]))));
  if (table === undefined || same === undefined || aside.length === 0) return { notes: [] };
  return row.proven ? { notes: [proofNote("doubted_not_counted")] } : { notes: [], instead: { row: rowFrom(same, row, aside), leftOut: leftOutIn(table) } };
}

/** Whether any doubt of the row can be set aside at all (else no table is built): there is one, and every doubted check passed on the new code. */
const mayBeSetAside = (doubted: readonly RowPass[]): boolean => doubted.length > 0 && doubted.every(({ item }) => item.state === "passed");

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

/** Whether nothing but the weakness of the doubted checks themselves keeps the row from proven: no open scripted reply, nothing they measured speaks against it (`speaksAgainst`), and no part reads worse here than in the table without them. */
function onlyWeak(input: ProofTableInput, passes: readonly RowPass[], row: SettledRow, table: ReviewedTable, same: ProofRow): boolean {
  if (row.reason === "test_keep_not_shown") return false;
  const doubted = passes.filter((pass) => pass.doubted);
  const others = passes.filter((pass) => !pass.doubted).map((pass) => pass.checkId);
  const unchanged = UNCHANGED_REASONS.has(same.ruleVerdict?.reason);
  if (doubted.some((pass) => pass.repliesOpen === true || speaksAgainst(input, pass.checkId, row.claimId, unchanged, others))) return false;
  return table.rows.every((part) => part.claimId === row.claimId || !row.covered.has(part.claimId) || part.result !== "proven" || row.resultOf(part.claimId) === "proven");
}
