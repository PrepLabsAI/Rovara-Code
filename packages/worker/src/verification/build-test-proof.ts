// FAIL BEFORE, PASS AFTER, as part of Build. When the builder finishes and the project's checks pass, the tests it added or changed are run once more against the
// code as it was before the change (test-proof.ts does the run, with the project's own test command; nothing here knows a language). A new test that passes there
// too proves nothing: the builder is told, in words that name the test, and has ONE extra turn (extension.ts). Whatever it still shows after that turn is recorded on
// the check report (`newTests`) and the task goes on. This file is only the reading of the comparison: which tests did not prove the change, what the builder is
// told, and what the report records. It runs nothing and imports no language or tool.
import { redactText, testMatchesLink, type PlannedTests, type CheckEntry, type CheckReport, type CommandRun, type TestProof, type TestProofItem } from "@agentx/contracts";
import type { CheckPlan } from "./checks.js";

export type NewTestsComparison =
  /** Nothing to compare: documentation or configuration only. (No new or changed test is the proof's own `no_changed_tests`.) */
  | { kind: "exempt" }
  /** `cleanReports`: only when the comparison was made on a clean proof round (clean-build-proof.ts): that round's own per-command reports (Rovara's, not the agent's); absent for a comparison made in the agent's sandbox. */
  | { kind: "compared"; proof: TestProof; cleanReports?: readonly CommandRun[] };

export interface NewTestsComparisonInput {
  plan: CheckPlan;
  /** The entries of the round on the candidate that just passed. */
  entries: readonly CheckEntry[];
  /** What is left of the check round's budget. */
  budgetMs: number;
  signal: AbortSignal;
}

/** The most tests (or checks) named to the builder and in the record. */
export const NEW_TESTS_NAMED_MAX = 5;
const NAME_MAX = 200;

/** The one line a model-written name becomes: redacted, one line, no markup characters, within the record's limit. */
function oneLine(text: string): string {
  return redactText(text).replace(/[<>`]/gu, "").replace(/\s+/gu, " ").trim().slice(0, NAME_MAX);
}

/** What one item that does not prove the change is called: the test's name when the report named it, otherwise the check's label. */
function nameOf(item: TestProofItem): string {
  return oneLine(item.test === undefined ? item.label : `${item.label}: ${item.test}`) || "a new test";
}

/** The tests (or, with no per-test report, the checks) that also pass on the code as it was before the change. */
export function unprovenTests(proof: TestProof): TestProofItem[] {
  return proof.status === "checked" ? proof.items.filter((item) => item.verdict === "does_not_prove") : [];
}

/**
 * The tests that pass on both codes, by what the builder is asked about them. `kept`: tests of a requirement that KEEPS behaviour: passing on both is what they are for, so they are never asked to fail on the old code. A test is one
 * when the plan names it for such a requirement and for no other, or when this run writes tests for no other kind. `asked`: every other one, as before (a test the plan does not name, and a check with no per-test report, too).
 */
export function testsAskedToFail(proof: TestProof, planned?: PlannedTests): { asked: TestProofItem[]; kept: TestProofItem[] } {
  const unproven = unprovenTests(proof);
  // A link to a whole file names no test: a new test of new behaviour can be in that file too, so such a link alone never excuses one (`itself`).
  const named = (item: TestProofItem, keep: boolean, itself = false): boolean => item.test !== undefined && (planned?.requirements ?? []).some((entry) => entry.keep === keep
    && entry.tests.some((link) => testMatchesLink(item.test!, link) && !(itself && testMatchesLink(`${item.test!.split("::")[0]!}::\0`, link))));
  const isKept = (item: TestProofItem): boolean => !named(item, false) && (planned?.onlyKeep === true || named(item, true, true));
  return { asked: unproven.filter((item) => !isKept(item)), kept: unproven.filter(isKept) };
}

/**
 * What the report records about a comparison that ran: `proved` when something fails on the old code and passes now and nothing passes on both, `did_not_prove` when any
 * test passes on both, `not_checked` when the old code's run could not tell (a load failure, a timeout, a stop). Nothing when no comparison was made.
 */
export function newTestsRecord(proof: TestProof, extraTurn: "not_needed" | "given"): NonNullable<CheckReport["newTests"]> | undefined {
  if (proof.status === "no_changed_tests") return undefined;
  const unproven = unprovenTests(proof);
  if (unproven.length > 0) return { outcome: "did_not_prove", extraTurn, unproven: unproven.slice(0, NEW_TESTS_NAMED_MAX).map(nameOf) };
  const proved = proof.status === "checked" && proof.items.some((item) => item.verdict === "proves_change");
  // A proof that checked nothing about tests (no test check among the passing checks) says nothing either way.
  if (!proved && proof.items.every((item) => item.verdict === "not_applicable")) return undefined;
  return { outcome: proved ? "proved" : "not_checked", extraTurn, unproven: [] };
}

/** What the builder reads before its one extra turn: each test that passes on the old code too, by name, and what to do about it. With requirements that keep behaviour in the plan, it says that the rule is not for their tests. */
export function newTestsFeedback(proof: TestProof, planned?: PlannedTests): string {
  const unproven = testsAskedToFail(proof, planned).asked;
  const keeps = (planned?.requirements ?? []).filter((entry) => entry.keep).map((entry) => oneLine(entry.id));
  const shown = unproven.slice(0, NEW_TESTS_NAMED_MAX);
  const lines = [
    "Rovara ran the tests you added or changed against the code as it was before your change, and some of them do not prove the change.",
    ...shown.map((item) => item.test === undefined
      ? `- Your new or changed tests in the check "${nameOf(item)}" pass on the old code too, so they don't prove the change.`
      : `- Your new test ${oneLine(item.test) || nameOf(item)} passes on the old code too, so it doesn't prove the change.`),
    ...(unproven.length > shown.length ? [`- And ${String(unproven.length - shown.length)} more.`] : []),
    "",
    "A test that proves a change fails on the old code and passes on the new. You have one more turn. Make each of these tests check the new behaviour so that it fails without your change, run the checks, and then finish.",
    ...(keeps.length === 0 ? [] : [`This is for the tests of new behaviour only. ${keeps.length === 1 ? `Requirement ${keeps[0]!} keeps` : `Requirements ${keeps.join(", ")} keep`} behaviour as it was: a test for ${keeps.length === 1 ? "it" : "one of them"} must pass on the old code and on the new, so if a test named above is one, leave it as it is and say so in your final message.`]),
    "If a test that fails first is not possible for this change, say why in your final message. Never delete a test or weaken it to make this go away, and do not change the behaviour you were asked for. Rovara does not give another turn after this one.",
    "End your final message with the Rovara result line, as before.",
  ];
  return lines.join("\n");
}

/** The line on the task's timeline when the builder is given its one extra turn. */
export function newTestsTurnLine(count: number): string {
  return `New tests did not prove the change: ${String(count)} still pass${count === 1 ? "es" : ""} on the code as it was before. Rovara asked the builder for one more turn.`;
}

/** The line on the task's timeline when every test that passes on both codes is for a requirement that keeps behaviour. */
export function keptTestsLine(count: number): string {
  return `${String(count)} new ${count === 1 ? "test passes" : "tests pass"} on the code as it was before and on the new code, as ${count === 1 ? "a test" : "tests"} of behaviour that stays the same should. Rovara did not ask the builder to change ${count === 1 ? "it" : "them"}.`;
}

/** The line on the task's timeline when the tests still do not prove the change after that turn. Words match the pull request's. */
export const NEW_TESTS_STILL_UNPROVEN_LINE = "New tests did not prove the change: they still pass on the code as it was before, after the builder's one extra turn. The task goes on, and the pull request says so.";
