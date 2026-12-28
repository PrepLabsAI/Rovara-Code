// Plan-checked changes to EXISTING tests (owner design 2026-12-03, no pause for a person). The plan names the tests it expects to change; the build is checked against that list; a change the plan did
// not name gets one extra builder turn, then the code reviewer's yes or no. This file holds the data only: the plan's list, the record the workflow keeps, and the fixed words. The matching and the
// decision are the broker's (`core/proof/test-change-check.ts`). Stack-generic: a test is a path or an id as the test report names it, never parsed by language. Browser-safe.
import { z } from "zod";
import { NOT_FIXED_LEAD } from "./finding-restatement.js";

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

// ---- the code reviewer's answer to the question about a changed test: read tolerantly, and said in plain words

/** One answer read from a reviewer's finding: the test it names, yes or no, and why. */
export interface TestChangeAnswerLine { follows: boolean; test: string; why: string }

/** The words an older build stored for "the reviewer said nothing": kept only so a record made by it is still said plainly. */
const LEGACY_SILENCE_WHY = "the reviewer did not answer";
const MARKUP_EDGE = /^[\s*_`"'\u201c\u201d\u2018\u2019]+|[\s*_`"'\u201c\u201d\u2018\u2019]+$/gu;

/** A finding's text on one line, without the bullet, quote or emphasis a model puts before the marker. */
const answerLineOf = (text: string): string => text.replace(/\s+/gu, " ").trim().replace(/^(?:(?:[-*+>\u2022]|\d{1,2}[.)])\s+)?[*_`"'\u201c\u2018]*/u, "");

/** The marker a text starts with (case aside), the answer it stands for, and the words after the marker. */
function markerOf(text: string): { follows: boolean; rest: string } | undefined {
  const line = answerLineOf(text);
  for (const [prefix, follows] of [[TEST_CHANGE_YES_PREFIX, true], [TEST_CHANGE_NO_PREFIX, false]] as const) {
    if (line.toLowerCase().startsWith(prefix.toLowerCase())) return { follows, rest: line.slice(prefix.length).replace(/^[\s*_`"'\u201c\u2018]+/u, "") };
  }
  return undefined;
}

/**
 * The answer a reviewer's finding gives: `TEST-CHANGE-YES|NO: <test> :: <why>`, as the question asks, or the same with what a model adds around it: a bullet, bold, backticks or quotes around the marker or the test, and
 * line breaks. The test and the reason must both be there (a yes with no reason is no answer); nothing else is loosened: the test is matched against the ones asked by the caller, as before.
 */
export function readTestChangeAnswer(text: string): TestChangeAnswerLine | undefined {
  const marker = markerOf(text);
  if (marker === undefined) return undefined;
  const parsed = parseTestChangeLine(`${marker.follows ? TEST_CHANGE_YES_PREFIX : TEST_CHANGE_NO_PREFIX} ${marker.rest}`, marker.follows ? TEST_CHANGE_YES_PREFIX : TEST_CHANGE_NO_PREFIX);
  if (parsed === undefined) return undefined;
  const test = parsed.test.replace(MARKUP_EDGE, "");
  const why = parsed.text.replace(MARKUP_EDGE, "");
  return test === "" || why === "" ? undefined : { follows: marker.follows, test, why };
}

/** The words after a marker that names only a test (a no with no reason), or undefined when the text has no marker. */
export function testChangeMarkerRest(text: string): { follows: boolean; rest: string } | undefined {
  const marker = markerOf(text);
  return marker === undefined ? undefined : { follows: marker.follows, rest: marker.rest.replace(MARKUP_EDGE, "") };
}

const KIND_NOUN: Record<TestChangeKind, string> = { update: "changed", remove: "removed", skip: "skipped" };
const sentence = (text: string): string => (/[.!?]$/u.test(text) ? text : `${text}.`);
const named = (test: string): string => `\`${test.replace(/`/gu, "'")}\``;

/**
 * An answer said as a plain sentence for a person (the marker is for the reviewer and the broker only): a yes says the change follows from the request, a no names the test and the reason. `change` is the kind of
 * change when it is known ("the changed test", "the removed test"). A no that only says the reviewer gave no answer (what an older build stored) says that Rovara could not check.
 */
export function testChangeAnswerWords(answer: TestChangeAnswerLine, change?: TestChangeKind): string {
  const noun = change === undefined ? "changed" : KIND_NOUN[change];
  if (!answer.follows && answer.why.toLowerCase() === LEGACY_SILENCE_WHY) return `Rovara could not check whether the ${noun} test ${named(answer.test)} still tests the same thing: the code review gave no answer to that question.`;
  return answer.follows
    ? sentence(`The ${noun} test ${named(answer.test)} follows from the request: ${answer.why}`)
    : sentence(`The ${noun} test ${named(answer.test)} does not follow from the request: ${answer.why}`);
}

/**
 * A reviewer's finding text as a person reads it: an answer to the test-change question (also after the "Not fixed from the last review round" lead) is said as a plain sentence; any other text is returned as it is. For
 * every place that shows a stored finding, so a record made before the marker was kept out of the stored text still reads plainly.
 */
export function plainFindingText(text: string): string {
  const lead = text.startsWith(NOT_FIXED_LEAD) ? NOT_FIXED_LEAD : "";
  const body = text.slice(lead.length);
  const answer = readTestChangeAnswer(body);
  if (answer !== undefined) return `${lead}${testChangeAnswerWords(answer)}`;
  const loose = testChangeMarkerRest(body);
  return loose === undefined ? text : `${lead}${loose.follows ? "The code review's note on a changed test" : "The code review did not accept a changed test"}: ${loose.rest}`;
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
