// Owner 2026-12-27: a check the plan check doubted gives no proof itself, but it does not cancel a SEPARATE proof of the same requirement that passed its own review. The proof table decides it here, once per row, so every reader of the
// row (the record, the verdict, the task page, the merge) follows without a rule of its own: they all read `notProvenReason`. A mock and unconfirmed scripted replies are never set aside.
//
// The doubted check may say nothing about whether its own doubt is set aside. It can change how the OTHER checks read (the test names a requirement links to, a prediction or a review that makes the requirement one "to keep"), so the
// question is asked of the same table built from the plan WITHOUT the doubted checks (`withoutChecks`): the doubt is set aside only where that table proves the requirement too.
import { proofNote, testReviewKey, testReviewKeyForRequirement, testReviewPasses, type RequirementProofVerdict, type TestProof } from "@agentx/contracts";
import { checkIdOfProofItem } from "./readiness-ids.js";
import type { ProofEvidence, ProofRow, ProofTableInput } from "./proof-table.js";

/** One plan check of a row as the table read it: its evidence, whether a doubt holds its pass back, and the reason its scripted replies carry (a doubt otherwise hides that one). */
export interface RowPass { checkId: string; item: ProofEvidence; doubted: boolean; replyReason: ProofEvidence["notProvenReason"] }
/** What was decided for the rows already built (a part's row comes before its parent's): per requirement, the doubted checks that still hold it, and those set aside. */
export interface SettledDoubts { held: Map<string, ReadonlySet<string>>; aside: Map<string, ReadonlySet<string>> }
/** A table and the requirements in it that a reviewed proof of their own proves (`hasOwnReviewedProof`). */
export interface ReviewedTable { rows: readonly ProofRow[]; reviewedOwn: ReadonlySet<string> }

interface SettledRow {
  claimId: string;
  /** The table reads the row proven (a doubted check's own evidence never makes it so). */
  proven: boolean;
  /** The requirement and its parts. */
  covered: ReadonlySet<string>;
  /** The requirement and those above it: a check planned for one of these reaches the row directly, not through a part. */
  planned: readonly string[];
  proves: Readonly<Record<string, readonly string[]>>;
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

/** Every list of the test proof without the removed checks (`listWithout`). */
const proofWithout = (proof: TestProof, recorded: readonly string[], removed: ReadonlySet<string>): TestProof =>
  Object.fromEntries(Object.entries(proof).map(([key, value]) => [key, Array.isArray(value) ? listWithout<unknown>(value, recorded, removed) : value])) as TestProof;

/** The test names only the removed checks reported. */
function testsOnlyOf(input: ProofTableInput, removed: ReadonlySet<string>): ReadonlySet<string> {
  const named = (own: boolean) => (input.testProof?.items ?? []).flatMap((item) => (item.test !== undefined && removed.has(checkIdOfProofItem(item.checkId, input.recordedCheckIds) ?? "") === own ? [item.test] : []));
  const others = new Set(named(false));
  return new Set(named(true).filter((test) => !others.has(test)));
}

const fileOfTest = (test: string): string => test.split("::")[0]!;

/** The table's input as if the plan had never had these checks: their plan entries, results, dry runs, measurements, reviews and doubts, and the tests (names and sources) only they ran. */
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
  const reviewOfGone = (key: string) => [...removed].some((id) => key === testReviewKey(id) || key.startsWith(testReviewKeyForRequirement(id, "")));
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

/**
 * Sets aside the doubted checks of a row that need not hold it, and returns the note that says so (none when nothing was). `tableWithout` is the table built without the given checks (absent: no doubt is decided here). A doubt that still holds a part holds every requirement
 * above it, and one that is not set aside keeps the row from Proven, as before.
 */
export function settleDoubts(passes: readonly RowPass[], row: SettledRow, settled: SettledDoubts, tableWithout: ((checkIds: ReadonlySet<string>) => ReviewedTable) | undefined): string[] {
  const doubted = passes.filter((pass) => pass.doubted);
  const aside = tableWithout !== undefined && row.proven && doubted.length > 0 ? liftedOf(doubted, row, settled, tableWithout) : [];
  const lifted = new Set(aside.map((pass) => pass.checkId));
  for (const { item } of aside) {
    delete item.notProvenReason;
    item.doubtSetAside = true;
  }
  settled.aside.set(row.claimId, lifted);
  settled.held.set(row.claimId, new Set(doubted.flatMap(({ checkId }) => (lifted.has(checkId) ? [] : [checkId]))));
  return aside.length === 0 ? [] : [proofNote("doubted_not_counted")];
}

function liftedOf(doubted: readonly RowPass[], row: SettledRow, settled: SettledDoubts, tableWithout: (checkIds: ReadonlySet<string>) => ReviewedTable): RowPass[] {
  const table = tableWithout(new Set(doubted.map((pass) => pass.checkId)));
  const same = table.rows.find((other) => other.claimId === row.claimId);
  if (same?.result !== "proven" || same.evidence.some((item) => item.notProvenReason !== undefined)) return [];
  const parts = [...row.covered].filter((id) => id !== row.claimId);
  return doubted.filter(({ checkId, item, replyReason }) =>
    item.notProvenReason === "doubted_by_plan_check" && replyReason === undefined && !parts.some((id) => settled.held.get(id)?.has(checkId) === true)
    && (table.reviewedOwn.has(row.claimId) || settledByParts(checkId, row, parts, settled)));
}
