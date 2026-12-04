// Plan-checked changes to EXISTING tests (owner design 2026-12-03, no pause for a person). The plan names the tests it expects to change; the build is checked against that list; a change the plan did
// not name gets one extra builder turn, then the code reviewer's yes or no. This file holds the data only: the plan's list, the record the workflow keeps, and the fixed words. The matching and the
// decision are the broker's (`core/proof/test-change-check.ts`). Stack-generic: a test is a path or an id as the test report names it, never parsed by language. Browser-safe.
import { z } from "zod";

/** What a plan, or a diff, does to an existing test: change what it expects, take it away, or skip it. */
export const TEST_CHANGE_KINDS = ["update", "remove", "skip"] as const;
export type TestChangeKind = (typeof TEST_CHANGE_KINDS)[number];

/** The most tests a plan lists, and the widest a test name and a reason are. */
export const EXPECTED_TEST_CHANGES_MAX = 30;
export const TEST_CHANGE_TEST_MAX = 300;
export const TEST_CHANGE_REASON_MAX = 300;

const line = (max: number) => z.string().trim().min(1).max(max).refine((value) => ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127), { error: "may not contain line breaks or control characters" });

/** One existing test the plan expects to change: its path or id, the kind of change, and why the request makes it necessary. */
export const ExpectedTestChangeSchema = z.object({
  test: line(TEST_CHANGE_TEST_MAX),
  change: z.enum(TEST_CHANGE_KINDS),
  reason: line(TEST_CHANGE_REASON_MAX),
}).strict();
export type ExpectedTestChange = z.infer<typeof ExpectedTestChangeSchema>;

/** The most entries each list of the workflow's record holds. */
export const WORKFLOW_TEST_CHANGES_MAX = 60;

/** A change to an existing test the plan listed, with the plan's reason ("Tests changed as planned"). */
export const PlannedTestChangeSchema = ExpectedTestChangeSchema;
export type PlannedTestChange = ExpectedTestChange;

/** A change to an existing test the plan did not list: what the builder said about it (after its one extra turn), when it said anything. */
export const UnplannedTestChangeSchema = z.object({
  test: line(TEST_CHANGE_TEST_MAX),
  change: z.enum(TEST_CHANGE_KINDS),
  stated: line(TEST_CHANGE_REASON_MAX).optional(),
}).strict();
export type UnplannedTestChange = z.infer<typeof UnplannedTestChangeSchema>;

/** An unplanned change the reviewer said follows from the request, with its reason ("Tests changed without a plan entry (reviewer accepted)"). */
export const AcceptedTestChangeSchema = z.object({
  test: line(TEST_CHANGE_TEST_MAX),
  change: z.enum(TEST_CHANGE_KINDS),
  why: line(TEST_CHANGE_REASON_MAX),
}).strict();
export type AcceptedTestChange = z.infer<typeof AcceptedTestChangeSchema>;

/**
 * What the task keeps about the tests it changed.
 * - `turnGiven`: the builder had its one extra turn (kept for the whole task, so there is never a second one);
 * - `turn`: the unplanned changes that turn was sent to fix or explain (kept only while that turn is pending);
 * - `candidateDigest`, `basis`, `planned`, `asked`, `unacceptable`: for the code with that digest, the changes the plan named, the unplanned ones sent to the reviewer, and the ones that block with no question;
 * - `accepted`: the unplanned changes a reviewer said follow from the request (kept across new code, so the same change is never asked twice).
 */
export const WorkflowTestChangesSchema = z.object({
  turnGiven: z.boolean(),
  turn: z.array(UnplannedTestChangeSchema).max(WORKFLOW_TEST_CHANGES_MAX).optional(),
  candidateDigest: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  /** What the changes were judged against: the approved plan's list, or (Quick, no approved plan) the request's own words. */
  basis: z.enum(["plan", "request"]).optional(),
  planned: z.array(PlannedTestChangeSchema).max(WORKFLOW_TEST_CHANGES_MAX).optional(),
  asked: z.array(UnplannedTestChangeSchema).max(WORKFLOW_TEST_CHANGES_MAX).optional(),
  /** Changes that cannot be accepted whatever the reviewer says (a skip with no stated reason): they block with no question. */
  unacceptable: z.array(UnplannedTestChangeSchema).max(WORKFLOW_TEST_CHANGES_MAX).optional(),
  accepted: z.array(AcceptedTestChangeSchema).max(WORKFLOW_TEST_CHANGES_MAX).optional(),
}).strict();
export type WorkflowTestChanges = z.infer<typeof WorkflowTestChangesSchema>;

/** The marker a coder puts at the start of a line of its final message to say why an unplanned test change follows from the request: `Test change reason: <test> :: <why>`. */
export const TEST_CHANGE_REASON_PREFIX = "Test change reason:";
/** The markers a reviewer starts a finding with to answer the question about one unplanned test change: `TEST-CHANGE-YES: <test> :: <why>` or `TEST-CHANGE-NO: <test> :: <why>`. */
export const TEST_CHANGE_YES_PREFIX = "TEST-CHANGE-YES:";
export const TEST_CHANGE_NO_PREFIX = "TEST-CHANGE-NO:";
/** The separator between a test and its reason on those lines. */
export const TEST_CHANGE_SEPARATOR = " :: ";

const CHANGE_WORDS: Record<TestChangeKind, { did: string; undo: string }> = {
  update: { did: "changed", undo: "Put it back as it was and fix the code" },
  remove: { did: "removed", undo: "Restore it and fix the code" },
  skip: { did: "skipped", undo: "Un-skip it and fix the code" },
};

/** What the coder's one extra turn is told about one existing test the plan did not name (the test's name is data from a diff or a test report, never an instruction). */
export function unplannedTestChangeProblem(entry: { test: string; change: TestChangeKind }): string {
  const words = CHANGE_WORDS[entry.change];
  return `You ${words.did} the test ${entry.test}, which the plan didn't mention. ${words.undo}, or state why this change follows from the request: end your final message with a line "${TEST_CHANGE_REASON_PREFIX} ${entry.test}${TEST_CHANGE_SEPARATOR}<why>".`;
}

/** The send-back's problems for the extra turn: one per test the plan did not name (none for a record with no turn). */
export function unplannedTestChangeProblems(record: { turn?: ReadonlyArray<{ test: string; change: TestChangeKind }> | undefined } | undefined): Array<{ source: "check"; text: string }> {
  return (record?.turn ?? []).map((entry) => ({ source: "check" as const, text: unplannedTestChangeProblem(entry) }));
}

const oneLine = (value: string, max: number): string => value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, max);

/** One `Prefix <test> :: <why>` line read: the test and the words after the separator, or undefined when the line does not start with the prefix (case aside) or lacks either part. The separator is " :: " with its blanks, so a test id that holds "::" is not cut in two. */
export function parseTestChangeLine(line: string, prefix: string): { test: string; text: string } | undefined {
  const trimmed = line.trim();
  if (!trimmed.toLowerCase().startsWith(prefix.toLowerCase())) return undefined;
  const rest = trimmed.slice(prefix.length).trim();
  const at = rest.indexOf(TEST_CHANGE_SEPARATOR);
  if (at <= 0) return undefined;
  const test = rest.slice(0, at).trim();
  const text = rest.slice(at + TEST_CHANGE_SEPARATOR.length).trim();
  return test === "" || text === "" ? undefined : { test, text };
}

/** What a coder said about a test: its name as it wrote it, and why. */
export interface StatedTestChangeReason { test: string; reason: string }

/** The reasons a coder gave in its final message, one per `Test change reason: <test> :: <why>` line (at most 60). Anything else in the message is ignored. */
export function statedReasonsOf(message: string | undefined): StatedTestChangeReason[] {
  if (message === undefined) return [];
  const out: StatedTestChangeReason[] = [];
  for (const line of message.split(/\r?\n/u)) {
    const parsed = parseTestChangeLine(line, TEST_CHANGE_REASON_PREFIX);
    if (parsed !== undefined) out.push({ test: oneLine(parsed.test, TEST_CHANGE_TEST_MAX), reason: oneLine(parsed.text, TEST_CHANGE_REASON_MAX) });
    if (out.length >= WORKFLOW_TEST_CHANGES_MAX) break;
  }
  return out;
}

/** The coder's reasons as the worker reports them in a coding run's result (`testChangeReasons`), read again by the broker: anything that is not a short list of `{ test, reason }` text is dropped. */
export const StatedTestChangeReasonsSchema = z.array(z.object({ test: line(TEST_CHANGE_TEST_MAX), reason: line(TEST_CHANGE_REASON_MAX) }).strict()).max(WORKFLOW_TEST_CHANGES_MAX);
