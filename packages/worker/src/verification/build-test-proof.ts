// FAIL BEFORE, PASS AFTER, as part of Build. When the builder finishes and the project's checks pass, the tests it added or changed are run once more against the
// code as it was before the change (test-proof.ts does the run, with the project's own test command; nothing here knows a language). A new test that passes there
// too proves nothing: the builder is told, in words that name the test, and has ONE extra turn (extension.ts). Whatever it still shows after that turn is recorded on
// the check report (`newTests`) and the task goes on. This file is only the reading of the comparison: which tests did not prove the change, what the builder is
// told, and what the report records. It runs nothing and imports no language or tool.
import { redactText, type CheckEntry, type CheckReport, type CommandRun, type TestProof, type TestProofItem } from "@agentx/contracts";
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

/** What the builder reads before its one extra turn: each test that passes on the old code too, by name, and what to do about it. */
export function newTestsFeedback(proof: TestProof): string {
  const unproven = unprovenTests(proof);
  const shown = unproven.slice(0, NEW_TESTS_NAMED_MAX);
  const lines = [
    "Rovara ran the tests you added or changed against the code as it was before your change, and some of them do not prove the change.",
    ...shown.map((item) => item.test === undefined
      ? `- Your new or changed tests in the check "${nameOf(item)}" pass on the old code too, so they don't prove the change.`
      : `- Your new test ${oneLine(item.test) || nameOf(item)} passes on the old code too, so it doesn't prove the change.`),
    ...(unproven.length > shown.length ? [`- And ${String(unproven.length - shown.length)} more.`] : []),
    "",
    "A test that proves a change fails on the old code and passes on the new. You have one more turn. Make each of these tests check the new behaviour so that it fails without your change, run the checks, and then finish.",
    "If a test that fails first is not possible for this change, say why in your final message. Never delete a test or weaken it to make this go away, and do not change the behaviour you were asked for. Rovara does not give another turn after this one.",
    "End your final message with the Rovara result line, as before.",
  ];
  return lines.join("\n");
}

/** The line on the task's timeline when the builder is given its one extra turn. */
export function newTestsTurnLine(count: number): string {
  return `New tests did not prove the change: ${String(count)} still pass${count === 1 ? "es" : ""} on the code as it was before. Rovara asked the builder for one more turn.`;
}

/** The line on the task's timeline when the tests still do not prove the change after that turn. Words match the pull request's. */
export const NEW_TESTS_STILL_UNPROVEN_LINE = "New tests did not prove the change: they still pass on the code as it was before, after the builder's one extra turn. The task goes on, and the pull request says so.";
