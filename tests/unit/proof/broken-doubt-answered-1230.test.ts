// Owner 2026-12-30, rule 3 (live task R2): the plan check typed a doubt `broken` ("it will not run"); the check then ran 28 tests on the new code and passed, and its review passed. The run answers that doubt, and only that one.
import { describe, expect, it } from "vitest";
import type { PlanClaim, TestProof, UntrustedDoubt } from "@agentx/contracts";
import { untrustedPointDoubtsOf } from "../../../packages/broker/src/core/plan/doubt-points.js";
import type { ProofCheckResult, ProofTableInput } from "../../../packages/broker/src/core/proof/proof-table.js";
import { brokenAnswered } from "../../../packages/broker/src/core/proof/settle-doubts.js";
import { CODE, PASSES, askedIn, keyOf, notChangingIn, oldTestsOnly, provenOf, reviewOf, ruleWorldOf, type RuleCheck, type RuleTask } from "../../support/proof-rules-1230.js";

const claims: PlanClaim[] = [
  { id: "1", kind: "behaviour", text: "GET /orders?status=open returns only the open orders." },
  { id: "2", kind: "behaviour", text: "GET /orders?status=lost returns 400 with the error bad_status." },
];
const FILE = "test/orders-status.test.js";
type Point = NonNullable<RuleTask["points"]>[number];
const BROKEN: Point = { id: "p1", severity: "blocking", text: "The test runner is not installed in this folder, so the command will not start.", checkId: "proposed-1", doubt: "broken" };
const CHECK: RuleCheck = { id: "proposed-1", command: { executable: "vitest", args: ["run", FILE] }, proves: ["1", "2"], expect: "fail", items: [{ verdict: "proves_change", reason: "assertion_failed_on_old" }], testsRan: 28 };
const passed = (over: Record<string, ReturnType<typeof reviewOf>> = {}): RuleTask["reviews"] => ({ [keyOf("proposed-1", "1")]: reviewOf(true, { kind: "behaviour" }), [keyOf("proposed-1", "2")]: reviewOf(true, { kind: "behaviour" }), ...over });
const R2: RuleTask = { claims, checks: [CHECK], points: [BROKEN], reviews: passed(), tests: { [FILE]: "test('open', () => { assert.deepEqual(ids(list('open')), [1, 3]); });" } };
const withCheck = (over: Partial<RuleCheck>): RuleTask => ({ ...R2, checks: [{ ...CHECK, ...over }] });
const all = { 1: true, 2: true };
const none = { 1: false, 2: false };

describe("R2, end to end: the real asker and the real table", () => {
  it("both requirements are Proven after the check ran its 28 tests and its review passed (before: neither)", async () => {
    const asked = await askedIn({ ...R2, reviews: {} }, () => ({ kind: "behaviour" }));
    expect(asked.sent.flatMap((review) => review.requirements.map((entry) => entry.id))).toEqual(["1", "2"]);
    expect(provenOf(asked.task)).toEqual(all);
    // Before: a doubt typed `broken` was one of the whole check that only a person's trust lifted. So is one stored before this, for good.
    expect(provenOf({ ...asked.task, doubted: [{ checkId: "proposed-1", label: "check proposed-1", text: BROKEN.text, type: "broken" }] })).toEqual(none);
  });
  it("the review is still required, for each requirement", async () => {
    expect(provenOf({ ...R2, reviews: {} })).toEqual(none);
    expect(provenOf({ ...R2, reviews: passed({ [keyOf("proposed-1", "2")]: reviewOf(false, { kind: "behaviour" }) }) })).toEqual({ 1: true, 2: false });
    expect(provenOf({ ...R2, reviews: passed({ [keyOf("proposed-1", "2")]: { ran: false, failure: "no_model" } }) })).toEqual({ 1: true, 2: false });
    const refused = await askedIn({ ...R2, reviews: {} }, () => ({ ...PASSES, kind: "behaviour", real: { pass: false, reason: "It mocks the route." } }));
    expect(provenOf(refused.task)).toEqual(none);
  });
});

describe("only the same check's own run on the new code answers it", () => {
  const blocked: Record<string, RuleTask> = {
    "no count of tests is known": { ...R2, checks: [(({ testsRan: _ran, ...rest }) => { void _ran; return rest; })(CHECK)] },
    "the runner's report counts none, whatever a printed line says": withCheck({ control: oldTestsOnly(0) }),
    "it failed": withCheck({ result: "FAILED" }),
    "it could not run": withCheck({ result: "UNKNOWN" }),
    "a test of it did not pass on the clean copy of the new code": withCheck({ items: [{ test: `${FILE}::open`, verdict: "proves_change", reason: "assertion_failed_on_old" }, { test: `${FILE}::lost`, verdict: "not_checked", reason: "not_passed_on_new" }] }),
    "the results are of older code": { ...R2, resultsOf: "0".repeat(64) },
  };
  for (const [name, task] of Object.entries(blocked)) it(`${name}: still blocked`, () => { expect(provenOf(task)).toEqual(none); });
  /** Reads the doubts of a task whose plan, or whose run, has another command under the same id. */
  const readWith = (command: Record<string, unknown>) => {
    const { workflow, proof } = ruleWorldOf(R2);
    const plan = proof.plan!;
    const changed = { ...plan, checks: { ...plan.checks!, proposed: plan.checks!.proposed.map((check) => ({ ...check, command: { ...check.command, ...command } })) } };
    return untrustedPointDoubtsOf(workflow, changed)[0]!.broken;
  };
  it("another command, or the same one in another folder, is not the check that was doubted; nor is one the plan does not have", () => {
    expect(readWith({})).toBe(true);
    expect(readWith({ args: ["run", "test/other.test.js"] })).toBeUndefined();
    expect(readWith({ executable: "jest" })).toBeUndefined();
    expect(readWith({ cwd: "app/other" })).toBeUndefined();
    const { workflow, proof } = ruleWorldOf(R2);
    expect(untrustedPointDoubtsOf(workflow, { checks: { ...proof.plan!.checks!, proposed: [] } })[0]!.broken).toBeUndefined();
    expect(untrustedPointDoubtsOf(workflow)[0]!.broken).toBeUndefined();
  });
  it("answered, it is still a doubt about everything the check proves: an old check that failed its review does not stand aside for it (rule 1)", () => {
    const keep: PlanClaim[] = [{ id: "1", kind: "keep", text: "The list of all orders stays as it is." }];
    const old: RuleCheck = { id: "proposed-2", command: { executable: "vitest", args: ["run", "test/orders.test.js"] }, proves: ["1"], control: oldTestsOnly(2) };
    const own: RuleCheck = { id: "proposed-1", command: CHECK.command, proves: ["1"], testsRan: 28 };
    const task = (oldPasses: boolean, points: Point[]): RuleTask => ({ ...R2, claims: keep, checks: [own, old], points, reviews: { [keyOf("proposed-1", "1")]: reviewOf(true), [keyOf("proposed-2", "1")]: reviewOf(oldPasses) } });
    expect([provenOf(task(true, [BROKEN])), provenOf(task(false, [])), provenOf(task(false, [BROKEN]))]).toEqual([{ 1: true }, { 1: true }, { 1: false }]);
  });
  it("another check that ran the same tests and passed does not answer it", () => {
    const silent: RuleCheck = (({ testsRan: _ran, ...rest }) => { void _ran; return rest; })(CHECK);
    const other: RuleCheck = { ...CHECK, id: "proposed-2", proves: ["1"] };
    // Requirement 1 has the other check's own reviewed proof; the doubted one still proves nothing for 2.
    expect(provenOf({ ...R2, checks: [silent, other], reviews: { ...passed(), [keyOf("proposed-2", "1")]: reviewOf(true, { kind: "behaviour" }) } })[2]).toBe(false);
  });
  it("in any language and with any runner: the count may come from the summary line, the control round, or the tests the report names", () => {
    const go = { executable: "go", args: ["test", "-run", "TestStatus", "./orders"] };
    const silent = (({ testsRan: _ran, ...rest }) => { void _ran; return rest; })(CHECK);
    expect(provenOf({ ...R2, tests: { "orders/status_test.go": "func TestStatus(t *testing.T) {}" }, checks: [{ ...silent, command: go, items: [{ test: "example.com/shop/orders::TestStatus", verdict: "proves_change", reason: "assertion_failed_on_old" }] }] })).toEqual(all);
    expect(provenOf({ ...R2, tests: { "tests/test_status.py": "def test_open(): assert ids('open') == [1, 3]" }, checks: [{ ...CHECK, command: { executable: "pytest", args: ["tests/test_status.py"] }, testsRan: 1 }] })).toEqual(all);
    expect(provenOf({ ...R2, checks: [{ ...silent, control: oldTestsOnly(3, { headPassedCount: 28 }) }] })).toEqual(all);
  });
});

describe("only a doubt typed exactly broken", () => {
  const { doubt: _doubt, ...untyped } = BROKEN; void _doubt;
  const others: Record<string, Point[]> = {
    "one that says the check cannot show the requirement": [{ ...BROKEN, doubt: "cannot_prove", claimIds: ["1", "2"] }],
    "one that says so of the whole check": [{ ...BROKEN, doubt: "cannot_prove" }],
    "one with no type, though its words say it will not run": [untyped],
    "one typed broken beside one with no type": [BROKEN, { ...untyped, id: "p2", text: "This is weak." }],
  };
  for (const [name, points] of Object.entries(others)) it(`${name} is not answered by the run`, () => { expect(provenOf({ ...R2, points })).toEqual(none); });
  it("beside a point about one requirement, the run answers the broken one and that requirement still waits for its own answer", () => {
    const points: Point[] = [BROKEN, { id: "p2", severity: "blocking", text: "No bad status is ever sent.", checkId: "proposed-1", doubt: "cannot_prove", claimIds: ["2"] }];
    expect(provenOf({ ...R2, points })).toEqual({ 1: true, 2: false });
    expect(provenOf({ ...R2, points, reviews: passed({ [keyOf("proposed-1", "2")]: reviewOf(true, { kind: "behaviour", doubt: true }) }) })).toEqual(all);
  });
  it("a record whose point cannot be found again, or a joined one stored before this, is not answered", () => {
    const stored = { checkId: "proposed-1", label: "check proposed-1", text: BROKEN.text };
    expect(provenOf({ ...R2, doubted: [{ ...stored, type: "broken", claimIds: ["point:4"] }] })).toEqual(none);
    expect(provenOf({ ...R2, doubted: [stored] })).toEqual(none);
  });
  it("the items of Not changing have no review: a run alone does not make them checked", () => {
    const nc: RuleTask = { ...R2, notChanging: ["The order list keeps its fields."], checks: [{ ...CHECK, proves: ["1", "2", "nc1"] }] };
    expect(provenOf(nc)).toEqual(all);
    expect(notChangingIn(nc)?.checked ?? 0).toBe(0);
  });
});

describe("a requirement with parts", () => {
  const nested: PlanClaim[] = [{ id: "1", kind: "behaviour", text: "Orders can be listed by status.", children: claims.map((claim) => ({ ...claim, id: `1.${claim.id}` })) }];
  const task = (proves: string[], reviewedIds: string[]): RuleTask => ({ ...R2, claims: nested, checks: [{ ...CHECK, proves }], reviews: Object.fromEntries(reviewedIds.map((id) => [keyOf("proposed-1", id), reviewOf(true, { kind: "behaviour" })])) });
  it("a check planned for the parts only: the doubt is answered above them when the review passed for every part it proves", () => {
    expect(provenOf(task(["1.1", "1.2"], ["1.1", "1.2"]))).toEqual({ 1: true, 1.1: true, 1.2: true });
    expect(provenOf(task(["1.1", "1.2"], ["1.1"]))).toEqual({ 1: false, 1.1: true, 1.2: false });
  });
  it("a check planned for the requirement itself needs that requirement's own review", () => {
    expect(provenOf(task(["1", "1.1", "1.2"], ["1.1", "1.2"]))[1]).toBe(false);
    expect(provenOf(task(["1", "1.1", "1.2"], ["1", "1.1", "1.2"]))).toEqual({ 1: true, 1.1: true, 1.2: true });
  });
});

// The table holds most of these rows for another reason too; here each condition of the answer stands alone.
describe("each condition of the answer, alone", () => {
  const doubt: UntrustedDoubt = { checkId: "proposed-1", text: BROKEN.text, point: true, broken: true };
  const at = (claimId: string, ancestors: string[] = [], covered: string[] = [claimId]) => ({ claimId, ancestors, covered: new Set(covered) });
  interface Facts { result?: Partial<ProofCheckResult>; items?: unknown[]; controlRuns?: unknown[]; proves?: string[]; reviews?: RuleTask["reviews"]; bound?: "none"; recorded?: string[] }
  const answered = (facts: Facts = {}, row = at("1"), asked = doubt): boolean => {
    const { proof } = ruleWorldOf(R2);
    const testProof = { ...(proof.testProof as TestProof), items: facts.items ?? (proof.testProof as TestProof).items, controlRuns: facts.controlRuns ?? [] } as TestProof;
    const plan = { ...proof.plan!, checks: { ...proof.plan!.checks!, proves: { "proposed-1": facts.proves ?? ["1", "2"] } } };
    const input = { plan, checkResults: [{ checkId: "proposed-1", status: "PASS", testsRan: 28, ...facts.result }], scenarioRows: [], testProof, candidateDigest: CODE.digest, recordedCheckIds: facts.recorded ?? ["proposed-1"], testRules: { reviews: facts.reviews ?? passed(), testSources: [], changedSources: [] } } as ProofTableInput;
    return brokenAnswered(input, facts.bound === "none" ? undefined : testProof, asked, row);
  };
  const silent = { testsRan: undefined };
  const named = (over: Record<string, unknown>) => ({ checkId: "readiness:0", label: "c", granularity: "test", test: `${FILE}::open`, verdict: "proves_change", reason: "assertion_failed_on_old", ...over });
  const run = (over: Record<string, unknown>) => ({ checkId: "readiness:0", ...oldTestsOnly(2), ...over });
  it("all of them hold", () => { expect(answered()).toBe(true); });
  const no: Record<string, Facts> = {
    "the check failed": { result: { status: "FAILED" } },
    "its result is not known": { result: { status: "UNKNOWN" } },
    "it could not run, though it is recorded as passed": { result: { couldNotRun: true } },
    "the measurements of this code cannot be read": { bound: "none" },
    "the measurements name other checks than the recorded ones": { recorded: ["proposed-1", "proposed-2"] },
    "a measured test did not pass on the new code": { items: [named({ verdict: "not_checked", reason: "not_passed_on_new" })] },
    "its result on the new code was withheld": { items: [named({ verdict: "not_checked", reason: "hidden_environment_in_work_tree" })] },
    "no count": { result: silent },
    "a count of 0": { result: { testsRan: 0 } },
    "a named test nothing was measured of": { result: silent, items: [named({ verdict: "not_checked", reason: "budget" })] },
    "a control round whose reports were not read": { result: silent, controlRuns: [run({ tests: "report_cut" })] },
    "its review never ran": { reviews: {} },
    "its review failed": { reviews: passed({ [keyOf("proposed-1", "1")]: reviewOf(false) }) },
    "its review could not run": { reviews: passed({ [keyOf("proposed-1", "1")]: { ran: false, failure: "no_model" } }) },
    "another check's review passed": { reviews: { [keyOf("proposed-2", "1")]: reviewOf(true) } },
  };
  for (const [name, facts] of Object.entries(no)) it(`not when ${name}`, () => { expect(answered(facts)).toBe(false); });
  it("a control round's count, or a named test, is a count", () => {
    expect(answered({ result: silent, controlRuns: [run({})] })).toBe(true);
    expect(answered({ result: silent, items: [named({})] })).toBe(true);
    expect(answered({ controlRuns: [run({ headPassedCount: 0 })] })).toBe(false);
  });
  it("not when the doubt is not marked broken", () => { expect(answered({}, at("1"), { checkId: "proposed-1", text: "t", point: true })).toBe(false); });
  it("above the parts it is planned for, every one of them has a passed review; a check that proves none of them answers nothing", () => {
    const parent = at("1", [], ["1", "1.1", "1.2"]);
    const reviews = (ids: string[]) => Object.fromEntries(ids.map((id) => [keyOf("proposed-1", id), reviewOf(true)]));
    expect(answered({ proves: ["1.1", "1.2"], reviews: reviews(["1.1", "1.2"]) }, parent)).toBe(true);
    expect(answered({ proves: ["1.1", "1.2"], reviews: reviews(["1.1"]) }, parent)).toBe(false);
    expect(answered({ proves: ["2"], reviews: reviews(["2"]) }, parent)).toBe(false);
    expect(answered({ proves: ["1", "1.1"], reviews: reviews(["1.1"]) }, parent)).toBe(false);
    expect(answered({ proves: ["1"], reviews: reviews(["1"]) }, at("1.1", ["1"]))).toBe(false);
    expect(answered({ proves: ["1"], reviews: reviews(["1.1"]) }, at("1.1", ["1"]))).toBe(true);
  });
});
