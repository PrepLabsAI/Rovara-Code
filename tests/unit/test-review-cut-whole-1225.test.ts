// OP-CUT 1225: a COMPLETE entry in a cut answer is read exactly as a whole reply holding it would be (`cutOutcomesOf` calls the normal reader's whole path). Each row is one requirement (its words, planned kind, doubt) and one entry,
// with what a person expects of it, written by hand: the entry is asked again only if a whole reply with it would let the requirement count. Every row is checked three ways: the hand expectation, the whole reply read by the normal
// reader (so the row is right), and the entry as the first of a cut answer (so the rule follows it). Dependencies, planned kinds, the doubt, empty and missing fields, a question closed with no `pass`, repeated keys.
import { describe, expect, it } from "vitest";
import { TierReviewAnswerCut } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { reviewCountsFor, reviewRovaraTest, type TestReviewInput } from "../../packages/broker/src/core/build-step/test-review.js";
import { PASSED } from "../support/cut-world-1225.js";

const SETUP = "process.env.QUEUE_URL = \"http://127.0.0.1:1\";";
const DIFF = ["--- test/notes.test.js", "@@ -0,0 +1,5 @@", "+test(\"stores the note when the queue is down\", async () => {", `+  ${SETUP}`, "+  await recordNote(clients, id, \"text\", queueUrl);", "+  expect(await readNote(id)).toBe(\"text\");", "+});"].join("\n");
const DEP = { text: "Notes are stored even when the queue is unreachable" };
const DOUBT = { doubt: "Does the test really take the queue away?" };
const J = JSON.stringify;
const entry = (over: Record<string, unknown> = {}): string => J({ id: "1", ...PASSED, ...over });
const dependency = [{ condition: "the queue is unreachable", line: SETUP }];
const yes = { pass: true, reason: "r" };

type Req = Partial<TestReviewInput["requirements"][number]>;
/** What else the review was given: the code has a startup hook; the kept tests that were shown. */
interface Extra { codeHasStartup?: boolean; providedServices?: string[]; keptTests?: string[]; keptTestFiles?: Array<{ path: string; text: string }> }
const STARTS = { text: "The service starts up when the queue is unreachable" };
const KEPT = { keptTests: ["test/legacy.test.js"], keptTestFiles: [{ path: "test/legacy.test.js", text: "test(\"legacy\", () => {\n  expect(legacyThing()).toBe(1);\n});\n" }] };
const legacyMember = { member: "legacy", line: "expect(legacyThing()).toBe(1);", masked: false };
const ROWS: Array<[string, Req, string, boolean, Extra?]> = [
  ["plain, everything passes", {}, entry(), true],
  ["plain, the kind is left out", {}, entry({ kind: undefined }), true],
  ["plain, a question is false", {}, entry({ real: { pass: false, reason: "r" } }), false],
  ["plain, a question is missing", {}, J({ id: "1", checks: yes, failsForRightReason: yes, conditions: [], members: [] }), false],
  ["plain, a question closed with no pass", {}, entry({ checks: {} }), false],
  ["plain, a pass that is a string", {}, entry({ checks: { pass: "true", reason: "r" } }), false],
  ["plain, the conditions are left out", {}, J({ id: "1", checks: yes, failsForRightReason: yes, real: yes, members: [] }), false],
  ["plain, the members are left out", {}, J({ id: "1", checks: yes, failsForRightReason: yes, real: yes, conditions: [] }), false],
  ["plain, only an id", {}, J({ id: "1" }), false],
  ["plain, an empty entry but for the id and its reason", {}, J({ id: "1", checks: { pass: true, reason: "" } }), false],
  ["plain, a condition whose line is not in the test", {}, entry({ conditions: [{ condition: "a note exists", line: "await somethingElse(entirely)" }] }), false],
  ["plain, a member that is masked", {}, entry({ members: [{ member: "name", line: "expect(x)", masked: true }] }), false],
  ["plain, `checks` written twice, a no then a yes: the whole reading keeps the last", {}, `{"id":"1","checks":{"pass":false,"reason":"r"},"checks":{"pass":true,"reason":"r"},"failsForRightReason":${J(yes)},"real":${J(yes)},"conditions":[],"members":[]}`, true],
  ["plain, `checks` written twice, a yes then a no", {}, `{"id":"1","checks":{"pass":true,"reason":"r"},"checks":{"pass":false,"reason":"r"},"failsForRightReason":${J(yes)},"real":${J(yes)},"conditions":[],"members":[]}`, false],
  ["plain, `pass` written twice inside a question, a yes then a no", {}, `{"id":"1","checks":{"pass":true,"pass":false,"reason":"r"},"failsForRightReason":${J(yes)},"real":${J(yes)},"conditions":[],"members":[]}`, false],
  ["a dependency, an empty list of conditions", DEP, entry({ conditions: [] }), false],
  ["a dependency, the conditions left out", DEP, J({ id: "1", checks: yes, failsForRightReason: yes, real: yes, members: [] }), false],
  ["a dependency, a condition with a line that sets it up", DEP, entry({ conditions: dependency }), true],
  ["a dependency, a condition whose line does not set it up", DEP, entry({ conditions: [{ condition: "the queue is unreachable", line: "await recordNote(clients, id, \"text\", queueUrl);" }] }), false],
  ["a dependency, null for the line", DEP, entry({ conditions: [{ condition: "the queue is unreachable", line: null }] }), false],
  ["planned keep, read as keep", { plannedKind: "keep" }, entry({ kind: "keep" }), true],
  ["planned keep, read as behaviour", { plannedKind: "keep" }, entry({ kind: "behaviour" }), false],
  // An unconfirmed planned keep is Proven only where the words' reading proves it too, which one entry cannot tell: stopped (`kindLetsRowCount`).
  ["planned keep, the kind left out", { plannedKind: "keep" }, entry(), false],
  ["planned keep, an unknown kind", { plannedKind: "keep" }, entry({ kind: "something-else" }), false],
  ["planned behaviour, the kind left out", { plannedKind: "behaviour" }, entry(), true],
  ["planned behaviour, read as keep", { plannedKind: "behaviour" }, entry({ kind: "keep" }), false],
  ["planned detail, read as placement (not a dispute)", { plannedKind: "detail" }, entry({ kind: "placement" }), true],
  ["planned placement, read as detail", { plannedKind: "placement" }, entry({ kind: "detail" }), false],
  ["planned keep with a dependency, read as behaviour and the list empty", { ...DEP, plannedKind: "keep" }, entry({ kind: "behaviour", conditions: [] }), false],
  ["a doubt, answered yes", DOUBT, entry({ doubt: yes }), true],
  ["a doubt, answered no", DOUBT, entry({ doubt: { pass: false, reason: "r" } }), false],
  ["a doubt, not answered", DOUBT, entry(), false],
  ["a doubt nobody asked, answered no (dropped by the reader)", {}, entry({ doubt: { pass: false, reason: "r" } }), true],
  ["a doubt, answered yes, and a kind that disputes the tag", { ...DOUBT, plannedKind: "keep" }, entry({ doubt: yes, kind: "detail" }), false],
  ["a startup requirement over code with a startup hook, the test never starts it", STARTS, entry({ conditions: dependency }), false, { codeHasStartup: true }],
  ["the same requirement over code with no startup hook", STARTS, entry({ conditions: dependency }), true, { codeHasStartup: false }],
  ["a condition that only says a service Rovara provides is there, with that service provided", {}, entry({ conditions: [{ condition: "the SQS queue is running", line: "the queue is running" }] }), true, { providedServices: ["sqs"] }],
  ["the same condition when Rovara provided nothing", {}, entry({ conditions: [{ condition: "the SQS queue is running", line: "the queue is running" }] }), false],
  ["a member whose line is only in a kept test file, the requirement keeps behaviour those tests show", { keepsBehaviour: true, shownByKeptTests: true }, entry({ members: [legacyMember] }), true, KEPT],
  ["the same member, for a requirement the kept tests do not show", {}, entry({ members: [legacyMember] }), false, KEPT],
];

async function readBoth(requirement: Req, text: string, extra: Extra = {}) {
  const input = {
    model: { model: { provider: "p", modelId: "m" }, sameModelAsChecked: false }, meter: async () => true as const, requirements: [{ id: "1", text: "The note is stored", ...requirement }],
    testDiff: DIFF, results: { candidate: "passed" as const, original: { verdict: "proves_change", reason: "new_code_missing_on_old" }, ...(extra.keptTests === undefined ? {} : { keptTests: extra.keptTests }) },
    ...(extra.codeHasStartup === undefined ? {} : { codeHasStartup: extra.codeHasStartup }), ...(extra.providedServices === undefined ? {} : { providedServices: extra.providedServices }), ...(extra.keptTestFiles === undefined ? {} : { keptTestFiles: extra.keptTestFiles }),
  };
  const cut = (await reviewRovaraTest({ ...input, call: async () => { throw new TierReviewAnswerCut(`{"answers":[${text},`); } }))["1"];
  const whole = (await reviewRovaraTest({ ...input, call: async () => `{"answers":[${text}]}` }))["1"];
  const counts = reviewCountsFor({ id: "1", text: "The note is stored", ...requirement }, whole);
  return { askedAgain: cut?.ran === false && cut.failure === "answer_cut", counts };
}

describe("a complete entry in a cut answer, against the whole reading", () => {
  it.each(ROWS)("%s", async (_label, requirement, text, want, extra) => {
    const got = await readBoth(requirement, text, extra);
    expect(got.counts, "the row's expectation is what the normal reader does with a whole reply").toBe(want);
    expect(got.askedAgain).toBe(want);
  });
});
