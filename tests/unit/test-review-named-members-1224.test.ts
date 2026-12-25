// NAMED MEMBERS 1224. A requirement said a RangeError is thrown "when min is greater than max or any argument is not a finite number". The test's only bad-max case was one where min was also greater than max, so the max check
// could be deleted and every test stayed green, yet the review passed the requirement. The reviewer now lists each named member with the line of the test that exercises it and says whether another rule gives the same result
// on that line (`masked`); Rovara reads the list itself (`membersAnswerOf`): a member needs one line that is really in the test and not masked.
// The reviewer here is SCRIPTED, so these cases show what Rovara does with an answer, never that the live model writes the list well (that needs a small paid comparison, named in the report of this change).
// Each case names the mutant it kills.
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { CHECK_GAPS, TestReviewVerdictSchema, readTestReviewVerdict, testReviewFailureWords, type TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import { testReviewKeyForRequirement } from "../../packages/contracts/src/test-requirement-proof.js";
import { replyForEach } from "../support/test-review-replies.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { looserRuleWithReview, reviewedKindsOf } from "../../packages/broker/src/core/proof/row-kind.js";
import { testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { strengthenNeedsOf } from "../../packages/broker/src/core/build-step/test-strengthening.js";
import { NAMED_MEMBER_RULES, membersAnswerOf, outcomeOfReply, reviewRovaraTest, testReviewPrompt, type TestReviewInput } from "../../packages/broker/src/core/build-step/test-review.js";
import type { CheckingModel, TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";

const now = "2026-12-24T15:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "demo-lib", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const CHECK = { id: "proposed-1", label: "Clamp tests pass", command: { cwd: "repo/demo-lib", executable: "node", args: ["--test", "test/clamp.test.js"], timeoutSeconds: 600 } };
const CLAMP = "clamp throws a RangeError when min is greater than max or any argument is not a finite number";
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Add clamp", why: [{ text: "Add a clamp function that rejects bad arguments, with tests.", author: "rv-1" }], notChanging: [], risks: [], decisions: [],
  claims: [{ id: "1", text: CLAMP }],
  checks: { proposed: [CHECK], proves: { "proposed-1": ["1"] }, expectOnBase: { "proposed-1": "fail" } },
} as unknown as PlanDocument;

// The test file as the code host gave its patch: one call per bad argument. The bad-max case ([1, 0, -Infinity]) has min greater than max, so the min > max rule throws there with or without a max check.
const MASKED_MAX_PATCH = [
  "@@ -0,0 +1,12 @@",
  "+import test from 'node:test';",
  "+import assert from 'node:assert/strict';",
  "+import { clamp } from '../src/clamp.js';",
  "+",
  "+test('clamp rejects bad arguments', () => {",
  "+  assert.throws(() => clamp(NaN, 0, 3), RangeError);",
  "+  assert.throws(() => clamp(1, NaN, 3), RangeError);",
  "+  assert.throws(() => clamp(1, 0, -Infinity), RangeError);",
  "+  assert.throws(() => clamp(5, 3, 1), RangeError);",
  "+});",
].join("\n");
const FINITE_MAX_PATCH = MASKED_MAX_PATCH.replace("clamp(1, 0, -Infinity)", "clamp(1, 0, NaN)");
const diffOf = (patch: string, path = "test/clamp.test.js"): string => `--- ${path}\n${patch}`;

const ANSWERS = {
  checks: { pass: true, reason: "asserts a RangeError for each bad argument and for min above max" },
  failsForRightReason: { pass: true, reason: "the old code has no clamp, and the test asserts the requirement's result" },
  real: { pass: true, reason: "real calls and real asserts" },
  conditions: [],
};
const LINE = { value: "assert.throws(() => clamp(NaN, 0, 3), RangeError);", min: "assert.throws(() => clamp(1, NaN, 3), RangeError);", maskedMax: "assert.throws(() => clamp(1, 0, -Infinity), RangeError);", finiteMax: "assert.throws(() => clamp(1, 0, NaN), RangeError);" };
const member = (name: string, line: string | null, masked = false) => ({ member: name, line, masked });

const MODEL: CheckingModel = { model: { provider: "p", modelId: "m" }, sameModelAsChecked: false };
function review(patch: string, reply: unknown, requirements: ReadonlyArray<{ id: string; text: string }> = [{ id: "1", text: CLAMP }]): TestReviewInput & { prompts: string[] } {
  const prompts: string[] = [];
  const call: TierReviewCall = async ({ prompt }) => { prompts.push(prompt); return (typeof reply === "function" ? (reply as (prompt: string) => string) : replyForEach(reply as Record<string, unknown>))(prompt); };
  return Object.assign({ call, model: MODEL, meter: async () => true as const, requirements, testDiff: diffOf(patch), results: { candidate: "passed", original: { verdict: "proves_change", reason: "new_code_missing_on_old" } } as const }, { prompts });
}
const failedWith = (outcome: TestReviewOutcome | undefined, gap: string, reason: RegExp) => {
  expect(outcome).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap } } });
  if (outcome?.ran === true) expect(outcome.verdict.checks.reason).toMatch(reason);
};

// The table-level reading of a stored answer (the three questions Rovara kept), over the same plan.
const stampedProof = {
  schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 100, proofRules: PROOF_RULES_VERSION,
  items: [{ checkId: "readiness:0", label: CHECK.label, granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" }],
} as never;
function workflowOf(): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: `00000000-0000-4000-8000-00000000000${role === "CRITIC" ? 1 : 2}`, candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "f8f2e898-559a-44d4-9bc1-f803845b8aef", ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [CHECK] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
}
const files = { files: [{ repository: "demo-lib", path: "src/clamp.js", added: 8, removed: 0 }, { repository: "demo-lib", path: "test/clamp.test.js", added: 9, removed: 0 }], complete: true };
const rowOf = (patch: string, outcome: TestReviewOutcome) => {
  const patched = [{ path: "test/clamp.test.js", status: "added", patch }];
  const context: ProofContext = { plan: PLAN, planOnly: true, testProof: stampedProof, checkBaseRuns: { "proposed-1": "failed" }, testRules: { reviews: { [testReviewKeyForRequirement("proposed-1", "1")]: outcome }, testSources: testSourcesOf(patched) } };
  return proofParts(workflowOf(), context, files)!.table.rows.find((row) => row.claimId === "1")!;
};

describe("the real case: the only bad-max case is one that min > max already throws on", () => {
  // Kills: a masked member counted as shown (the case the review passed before this change), and the reason not naming the member.
  it("a max whose only line is masked fails question 1 under its own gap, naming max; the row is not Proven", async () => {
    const reply = { ...ANSWERS, members: [member("value", LINE.value), member("min", LINE.min), member("max", LINE.maskedMax, true)] };
    const answers = await reviewRovaraTest(review(MASKED_MAX_PATCH, reply));
    failedWith(answers["1"], "member_masked", /^max: the only lines for it are decided by another rule too/u);
    const row = rowOf(MASKED_MAX_PATCH, answers["1"]!);
    expect(row.result).not.toBe("proven");
    const verdict = (answers["1"] as { verdict: Parameters<typeof testReviewFailureWords>[0] }).verdict;
    expect(testReviewFailureWords(verdict)).toBe("Not proven: Rovara's test didn't pass review (the test never shows a case the requirement names on its own, because another rule already gives the result)");
  });

  // Kills: the fix over-blocking, so the same requirement can never be Proven; the same test with a NaN max (no other rule throws there) passes and reads Proven.
  it("the same test with a [1, 0, NaN] case passes and the row is Proven", async () => {
    const reply = { ...ANSWERS, members: [member("value", LINE.value), member("min", LINE.min), member("max", LINE.finiteMax)] };
    const answers = await reviewRovaraTest(review(FINITE_MAX_PATCH, reply));
    expect(answers["1"]).toEqual({ ran: true, verdict: { checks: ANSWERS.checks, failsForRightReason: ANSWERS.failsForRightReason, real: ANSWERS.real } });
    expect(rowOf(FINITE_MAX_PATCH, answers["1"]!).result).toBe("proven");
  });

  // Kills: the member's masked line counted although another, unmasked line of the same member shows it (a member needs ONE line that is not masked).
  it("a member with a masked line and an unmasked one holds", async () => {
    const answers = await reviewRovaraTest(review(FINITE_MAX_PATCH, { ...ANSWERS, members: [member("max", "assert.throws(() => clamp(5, 3, 1), RangeError);", true), member("max", LINE.finiteMax)] }));
    expect(answers["1"]).toMatchObject({ ran: true, verdict: { checks: { pass: true } } });
  });

  // Kills: members grouped by the exact text of the name (the same member listed as "Max" and " max " read as two members, one of them with no unmasked line).
  it("the same member named with another case or spacing is one member", () => {
    expect(membersAnswerOf([member("Max  value", LINE.maskedMax, true), member(" max value ", LINE.finiteMax)], diffOf(MASKED_MAX_PATCH.replace("clamp(1, 0, -Infinity)", "clamp(1, 0, -Infinity);\n+  assert.throws(() => clamp(1, 0, NaN)")))).toEqual({ pass: true });
  });

  // Kills: masked read from the reviewer's order or as a property of the member, not of the entry: a member whose ONLY found line is unmasked but whose other entry is masked with no line.
  it("an entry that is masked with no line does not cancel an unmasked line of the same member", () => {
    expect(membersAnswerOf([member("max", null, true), member("max", LINE.finiteMax)], diffOf(FINITE_MAX_PATCH))).toEqual({ pass: true });
  });
});

describe("a member with no line, or a line the test does not hold", () => {
  // Kills: a null line accepted as the line that exercises the member.
  it("a member with line null fails under member_not_exercised, naming it", async () => {
    const answers = await reviewRovaraTest(review(MASKED_MAX_PATCH, { ...ANSWERS, members: [member("value", LINE.value), member("min", LINE.min), member("max", null)] }));
    failedWith(answers["1"], "member_not_exercised", /^max: no line in the test exercises it$/u);
  });

  // Kills: a quoted line the test does not hold (imagined, or from another file) accepted.
  it("a quoted line that is not in the test diff fails the member", async () => {
    const answers = await reviewRovaraTest(review(MASKED_MAX_PATCH, { ...ANSWERS, members: [member("value", LINE.value), member("min", LINE.min), member("max", LINE.finiteMax)] }));
    failedWith(answers["1"], "member_not_exercised", /^max: no line in the test exercises it$/u);
    expect(rowOf(MASKED_MAX_PATCH, answers["1"]!).result).not.toBe("proven");
  });

  // Kills: a masked line that is also not in the test read as "masked" (the milder gap) when it is really missing.
  it("a masked entry whose line is not in the test is not exercised, not merely masked", () => {
    expect(membersAnswerOf([member("max", LINE.finiteMax, true)], diffOf(MASKED_MAX_PATCH))).toMatchObject({ pass: false, gap: "member_not_exercised" });
  });

  // Kills: a comment that mentions the case accepted as the line that exercises it.
  it("a line that is only in a comment does not count", () => {
    const patch = ["@@ -0,0 +1,3 @@", "+// assert.throws(() => clamp(1, 0, NaN), RangeError);", "+test('x', () => {});", "+const note = 1; // assert.throws(() => clamp(1, 0, NaN), RangeError);"].join("\n");
    expect(membersAnswerOf([member("max", LINE.finiteMax)], diffOf(patch))).toMatchObject({ pass: false, gap: "member_not_exercised" });
  });

  // Kills: the minimum length of a quoted line dropped (a few characters match anything).
  it("a quoted line of a few characters does not count", () => {
    expect(membersAnswerOf([member("max", "NaN")], diffOf(FINITE_MAX_PATCH))).toMatchObject({ pass: false, gap: "member_not_exercised" });
    expect(membersAnswerOf([member("max", "  ")], diffOf(FINITE_MAX_PATCH))).toMatchObject({ pass: false, gap: "member_not_exercised" });
  });

  // Kills: a line removed by the change (a `-` line) counted as part of the test.
  it("a line the diff removes does not count", () => {
    const patch = ["@@ -1,2 +1,2 @@", "-  assert.throws(() => clamp(1, 0, NaN), RangeError);", "+  assert.throws(() => clamp(1, 0, 2), RangeError);"].join("\n");
    expect(membersAnswerOf([member("max", LINE.finiteMax)], diffOf(patch))).toMatchObject({ pass: false, gap: "member_not_exercised" });
  });
});

describe("roles and routes (nothing about numbers)", () => {
  const ROLES = "The report endpoint answers 403 for the editor, viewer and guest roles";
  const ROLE_PATCH = [
    "@@ -0,0 +1,9 @@",
    "+describe('report access', () => {",
    "+  it('refuses editor', async () => { expect((await getReport(asRole('editor'))).status).toBe(403); });",
    "+  it('refuses viewer', async () => { expect((await getReport(asRole('viewer'))).status).toBe(403); });",
    "+  it('allows admin', async () => { expect((await getReport(asRole('admin'))).status).toBe(200); });",
    "+});",
  ].join("\n");
  // Kills: the check shaped to numbers or to one kind of member: a role with no line must fail the same way.
  it("a role the test never uses fails, naming it; with its line, the requirement passes", async () => {
    const editor = member("editor", "it('refuses editor', async () => { expect((await getReport(asRole('editor'))).status).toBe(403); });");
    const viewer = member("viewer", "it('refuses viewer', async () => { expect((await getReport(asRole('viewer'))).status).toBe(403); });");
    const guestMissing = await reviewRovaraTest({ ...review(ROLE_PATCH, { ...ANSWERS, members: [editor, viewer, member("guest", null)] }, [{ id: "r", text: ROLES }]), testDiff: diffOf(ROLE_PATCH, "test/report.test.js") });
    failedWith(guestMissing["r"], "member_not_exercised", /^guest: no line in the test exercises it$/u);
    const withGuest = [...ROLE_PATCH.split("\n").slice(0, 4), "+  it('refuses guest', async () => { expect((await getReport(asRole('guest'))).status).toBe(403); });", ...ROLE_PATCH.split("\n").slice(4)].join("\n");
    const guest = member("guest", "it('refuses guest', async () => { expect((await getReport(asRole('guest'))).status).toBe(403); });");
    const passed = await reviewRovaraTest({ ...review(withGuest, { ...ANSWERS, members: [editor, viewer, guest] }, [{ id: "r", text: ROLES }]), testDiff: diffOf(withGuest, "test/report.test.js") });
    expect(passed["r"]).toMatchObject({ ran: true, verdict: { checks: { pass: true } } });
  });

  const ROUTES = "Every route under /admin answers 401 without a session: /admin/users, /admin/billing and /admin/audit";
  const ROUTE_PATCH = [
    "@@ -0,0 +1,6 @@",
    "+it('admin routes need a session', async () => {",
    "+  expect((await app.request('/admin/users')).status).toBe(401);",
    "+  expect((await app.request('/admin/billing')).status).toBe(401);",
    "+});",
  ].join("\n");
  // Kills: the route that is listed in the requirement and never requested passing because the other two did.
  it("a route the test never requests fails, naming it", async () => {
    const answers = await reviewRovaraTest({ ...review(ROUTE_PATCH, { ...ANSWERS, members: [member("/admin/users", "expect((await app.request('/admin/users')).status).toBe(401);"), member("/admin/billing", "expect((await app.request('/admin/billing')).status).toBe(401);"), member("/admin/audit", "expect((await app.request('/admin/audit')).status).toBe(401);")] }, [{ id: "r", text: ROUTES }]), testDiff: diffOf(ROUTE_PATCH, "test/admin.test.js") });
    failedWith(answers["r"], "member_not_exercised", /^\/admin\/audit: no line in the test exercises it$/u);
  });
});

describe("table-driven tests and multi-line case tables", () => {
  const TABLE_PATCH = [
    "@@ -0,0 +1,12 @@",
    "+const ROUTES = [",
    "+  ['/admin/users', 401],",
    "+  ['/admin/billing', 401],",
    "+  ['/admin/audit', 401],",
    "+];",
    "+for (const [path, status] of ROUTES) {",
    "+  it(`answers ${status} for ${path}`, async () => { expect((await app.request(path)).status).toBe(status); });",
    "+}",
  ].join("\n");
  const LOOP = "it(`answers ${status} for ${path}`, async () => { expect((await app.request(path)).status).toBe(status); });";
  // Kills: a line allowed to serve only ONE member (a flood of Not proven on every parametrized test).
  it("one table-driven line may serve several members", () => {
    const names = ["/admin/users", "/admin/billing", "/admin/audit"];
    expect(membersAnswerOf(names.map((name) => member(name, LOOP)), diffOf(TABLE_PATCH, "test/admin.test.js"))).toEqual({ pass: true });
  });

  // Kills: a multi-line table whose rows are quoted one by one failing, or the quote of the whole table (rows joined by newlines) failing.
  it("each row of a multi-line table of cases is a line, and the rows quoted together match", () => {
    const diff = diffOf(TABLE_PATCH, "test/admin.test.js");
    expect(membersAnswerOf([member("/admin/users", "['/admin/users', 401],"), member("/admin/billing", "['/admin/billing', 401],"), member("/admin/audit", "+  ['/admin/audit', 401],")], diff)).toEqual({ pass: true });
    expect(membersAnswerOf([member("/admin/users", "['/admin/users', 401],\n  ['/admin/billing', 401],"), member("/admin/audit", "  ['/admin/billing', 401],\n  ['/admin/audit', 401],\n];")], diff)).toEqual({ pass: true });
  });

  // Kills: a multi-line quote matched as separate pieces (two real lines that do not follow each other accepted as one quote).
  it("a multi-line quote must be lines that follow each other", () => {
    expect(membersAnswerOf([member("/admin/users", "['/admin/users', 401],\n  ['/admin/audit', 401],")], diffOf(TABLE_PATCH, "test/admin.test.js"))).toMatchObject({ pass: false, gap: "member_not_exercised" });
  });

  // Kills: a case table in another language (a Python parametrize decorator, a Go struct row) not read: the check is not shaped to one test framework.
  it("parametrize rows and table-test struct rows are lines like any other", () => {
    const py = ["@@ -0,0 +1,5 @@", "+@pytest.mark.parametrize(\"role\", [", "+    \"editor\",", "+    \"viewer\",", "+])"].join("\n");
    expect(membersAnswerOf([member("editor", "\"editor\","), member("viewer", "\"viewer\",")], diffOf(py, "tests/test_report.py"))).toEqual({ pass: true });
    const go = ["@@ -0,0 +1,3 @@", "+\t{name: \"png\", ext: \".png\", want: true},", "+\t{name: \"gif\", ext: \".gif\", want: true},"].join("\n");
    expect(membersAnswerOf([member("png", "{name: \"png\", ext: \".png\", want: true},"), member("gif", "{name: \"gif\", ext: \".gif\", want: true},")], diffOf(go, "report_test.go"))).toEqual({ pass: true });
  });
});

describe("an open-ended set and a requirement with one member list nothing", () => {
  // Kills: an empty list read as a failure (a flood of Not proven on "any string").
  it("an empty list is a real answer: the three questions stand", async () => {
    const answers = await reviewRovaraTest(review(FINITE_MAX_PATCH, { ...ANSWERS, members: [] }, [{ id: "1", text: "clamp returns the same string for any string" }]));
    expect(answers["1"]).toEqual({ ran: true, verdict: { checks: ANSWERS.checks, failsForRightReason: ANSWERS.failsForRightReason, real: ANSWERS.real } });
  });

  // Kills: Rovara reading the requirement's words to decide a verdict: the same reply reads the same under any wording, "any" or not.
  it("the verdict depends on the reply and the test, never on the requirement's words", async () => {
    for (const text of ["clamp returns the same string for any string", CLAMP, "each argument must be finite", "clamp is exported"]) {
      const listed = await reviewRovaraTest(review(MASKED_MAX_PATCH, { ...ANSWERS, members: [member("max", LINE.maskedMax, true)] }, [{ id: "1", text }]));
      expect(listed["1"], text).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "member_masked" } } });
      const none = await reviewRovaraTest(review(MASKED_MAX_PATCH, { ...ANSWERS, members: [] }, [{ id: "1", text }]));
      expect(none["1"], text).toMatchObject({ ran: true, verdict: { checks: { pass: true } } });
    }
  });

  // Kills: the prompt asking for every value of an open-ended set, or for a list for a single member.
  it("the reviewer is told an open-ended set and a single member list nothing, and that a line may serve several members", () => {
    const rules = testReviewPrompt(review(FINITE_MAX_PATCH, ANSWERS), "B").split("--- BEGIN UNTRUSTED DATA")[0]!;
    expect(rules).toMatch(/An open-ended set has no members to list: "any string", "any valid order" or "any positive number" name a whole kind of value, so list nothing for it and do not ask for every value/u);
    expect(rules).toMatch(/A requirement with one member lists nothing either, and when unsure whether a set is countable, list nothing/u);
    expect(rules).toMatch(/One line may serve several members only when it really holds all of them \(a loop over a table of cases, a parametrized test\)/u);
    expect(rules).toMatch(/Masked: set masked true when a DIFFERENT rule in the change or in the requirement would already give the same result on that line/u);
    expect(rules).toMatch(/"members": \[\{"member": string, "line": string or null, "masked": boolean\}\]/u);
  });
});

describe("a missing or malformed list fails closed", () => {
  const bad: Array<[string, unknown]> = [
    ["missing", undefined], ["null", null], ["an object", { member: "max" }], ["a string", "max"],
    ["an entry that is not an object", ["max"]], ["an entry with no member", [{ line: LINE.value, masked: false }]], ["an empty member name", [member("  ", LINE.value)]],
    ["a masked that is not a boolean", [{ member: "max", line: LINE.value, masked: "no" }]], ["a missing masked", [{ member: "max", line: LINE.value }]],
    ["a line that is not a string or null", [{ member: "max", line: 3, masked: false }]], ["a missing line", [{ member: "max", masked: false }]],
    ["more than 16 entries", Array.from({ length: 17 }, (_, index) => member(`m${index}`, LINE.value))],
  ];
  // Kills: any of these shapes read as "nothing to list" (a pass), or accepted as a list.
  for (const [name, members] of bad) {
    it(`${name}: not checked (malformed), never a pass`, async () => {
      const reply = members === undefined ? ANSWERS : { ...ANSWERS, members };
      expect(await reviewRovaraTest(review(FINITE_MAX_PATCH, reply))).toEqual({ "1": { ran: false, failure: "malformed" } });
    });
  }
  // Kills: the limit moved (16 entries read as too many).
  it("16 entries is the most it reads", () => {
    expect(membersAnswerOf(Array.from({ length: 16 }, () => member("max", LINE.finiteMax)), diffOf(FINITE_MAX_PATCH))).toEqual({ pass: true });
  });
  // Kills: a malformed list still counted when the reviewer also failed a question.
  it("a reply whose members do not read is malformed even when a question failed", () => {
    expect(outcomeOfReply({ ...ANSWERS, checks: { pass: false, reason: "no" }, members: "x" }, diffOf(FINITE_MAX_PATCH))).toEqual({ ran: false, failure: "malformed" });
  });
});

describe("two requirements in one call, only one fails", () => {
  const TWO = [{ id: "a", text: CLAMP }, { id: "b", text: "clamp returns the value when it is inside the range" }];
  // Kills: one requirement's list read for another (a failure sinking the other, or the pass leaking to the failed one).
  it("the one with a masked member fails and the other keeps its own answer", async () => {
    const call = (prompt: string): string => {
      const asked = JSON.parse(prompt.split("\n")[prompt.split("\n").findIndex((line) => line.startsWith("--- BEGIN UNTRUSTED DATA")) + 1]!) as { requirements: Array<{ id: string }> };
      return JSON.stringify({ answers: asked.requirements.map(({ id }) => ({ id, ...ANSWERS, members: id === "a" ? [member("max", LINE.maskedMax, true)] : [] })) });
    };
    const answers = await reviewRovaraTest(review(MASKED_MAX_PATCH, call, TWO));
    failedWith(answers["a"], "member_masked", /^max: /u);
    expect(answers["b"]).toMatchObject({ ran: true, verdict: { checks: { pass: true } } });
    expect(answers["b"]).not.toHaveProperty("verdict.checks.gap");
  });
  // Kills: the two answers' lists merged: a member listed under "a" must not be satisfied by a line listed under "b".
  it("a list is read for its own requirement only", async () => {
    const call = (prompt: string): string => {
      const asked = JSON.parse(prompt.split("\n")[prompt.split("\n").findIndex((line) => line.startsWith("--- BEGIN UNTRUSTED DATA")) + 1]!) as { requirements: Array<{ id: string }> };
      return JSON.stringify({ answers: asked.requirements.map(({ id }) => ({ id, ...ANSWERS, members: id === "a" ? [member("max", null)] : [member("max", LINE.finiteMax)] })) });
    };
    const answers = await reviewRovaraTest(review(FINITE_MAX_PATCH, call, TWO));
    failedWith(answers["a"], "member_not_exercised", /^max: /u);
    expect(answers["b"]).toMatchObject({ ran: true, verdict: { checks: { pass: true } } });
  });
});

describe("how the finding is kept and shown", () => {
  // Kills: the reviewer's own words (or its own gap) reaching the sentence; and the member name reaching a page (only the record's reason holds it).
  it("the sentence is fixed for each gap, holds no member or test text, and a gap in the reviewer's reply is dropped", async () => {
    const forged = { ...ANSWERS, checks: { ...ANSWERS.checks, gap: "member_masked" }, members: [member("max", LINE.finiteMax)] };
    expect((await reviewRovaraTest(review(FINITE_MAX_PATCH, forged)))["1"]).toEqual({ ran: true, verdict: { checks: ANSWERS.checks, failsForRightReason: ANSWERS.failsForRightReason, real: ANSWERS.real } });
    expect(CHECK_GAPS).toEqual(expect.arrayContaining(["member_not_exercised", "member_masked"]));
    const base = { checks: { pass: false, reason: "secret member name max" }, failsForRightReason: { pass: true, reason: "" }, real: { pass: true, reason: "" } };
    expect(testReviewFailureWords({ ...base, checks: { ...base.checks, gap: "member_not_exercised" } })).toBe("Not proven: Rovara's test didn't pass review (the test never exercises every case the requirement names)");
    expect(testReviewFailureWords({ ...base, checks: { ...base.checks, gap: "member_masked" } })).toBe("Not proven: Rovara's test didn't pass review (the test never shows a case the requirement names on its own, because another rule already gives the result)");
  });

  // Kills: a reviewer that already failed question 1 losing its own reason when Rovara finds a member gap too (as for a condition), or the gap not set.
  it("a reviewer's own failed question 1 keeps its reason and gains the gap", () => {
    const outcome = outcomeOfReply({ ...ANSWERS, checks: { pass: false, reason: "the max case is masked" }, members: [member("max", LINE.maskedMax, true)] }, diffOf(MASKED_MAX_PATCH));
    expect(outcome).toMatchObject({ ran: true, verdict: { checks: { pass: false, reason: "the max case is masked", gap: "member_masked" } } });
  });

  // Kills: the order of findings changed: a condition the test does not create is the first finding, ahead of a member.
  it("a condition the test does not create is reported ahead of a member", () => {
    const outcome = outcomeOfReply({ ...ANSWERS, conditions: [{ condition: "the database is unreachable", line: null }], members: [member("max", null)] }, diffOf(MASKED_MAX_PATCH));
    expect(outcome).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "condition_not_created" } } });
  });

  // Kills: a member finding hidden behind an unclear startup reading ("not checked"), so the builder is never told which case is missing.
  it("a member that is plainly missing is reported even when the startup reading is unclear", () => {
    const dependency = "The answer does not depend on the database being reachable or configured.";
    const unclearDiff = diffOf(["@@ -0,0 +1,3 @@", "+monkeypatch.delenv(\"DATABASE_URL\", raising=False)", "+response = client.get(\"/health\")"].join("\n"));
    const conditions = [{ condition: "DATABASE_URL is not configured", line: "monkeypatch.delenv(\"DATABASE_URL\", raising=False)" }];
    expect(outcomeOfReply({ ...ANSWERS, conditions, members: [] }, unclearDiff, dependency, true)).toEqual({ ran: false, failure: "startup_unclear" });
    expect(outcomeOfReply({ ...ANSWERS, conditions, members: [member("max", null)] }, unclearDiff, dependency, true)).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "member_not_exercised" } } });
  });

  // Kills: the builder's strengthening request not naming the member (the round would be told nothing about which case is missing).
  it("the strengthening round gets the member's own reason", async () => {
    const answers = await reviewRovaraTest(review(MASKED_MAX_PATCH, { ...ANSWERS, members: [member("max", LINE.maskedMax, true)] }));
    const needs = strengthenNeedsOf({ [testReviewKeyForRequirement("proposed-1", "1")]: answers["1"] }, new Map([["1", CLAMP]]));
    expect(needs).toEqual([{ claimId: "1", text: CLAMP, reason: "max: the only lines for it are decided by another rule too, so the test does not show it" }]);
  });
});

describe("rows kept before this change", () => {
  // Kills: a kept row (verdict with no gap, or with an older gap) no longer reading, or reading differently: stored verdicts hold no list, only the three answers and, for Rovara's own finding, the gap code.
  it("an old kept verdict without a member still reads, and a Proven row stays Proven", () => {
    const old = { checks: { pass: true, reason: "ok" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" } };
    expect(readTestReviewVerdict(old)).toEqual(old);
    expect(TestReviewVerdictSchema.safeParse({ ...old, checks: { pass: false, reason: "no", gap: "startup_not_run" } }).success).toBe(true);
    expect(rowOf(FINITE_MAX_PATCH, { ran: true, verdict: old }).result).toBe("proven");
  });
  // Kills: a stored verdict that carries a members list (the list is read once and not kept) being refused or kept.
  it("a verdict that carries a list of members is not a verdict (the list is Rovara's to read, not the record's to keep)", () => {
    expect(readTestReviewVerdict({ checks: { pass: true, reason: "ok" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" }, members: [] })).toBeUndefined();
  });
  // Kills: the new finding stored where an older reader cannot read it as a failed question 1: its sentence needs the gap code.
  it("a kept row with a member gap reads Not proven with the fixed sentence", () => {
    const kept: TestReviewOutcome = { ran: true, verdict: { checks: { pass: false, reason: "max: no line in the test exercises it", gap: "member_not_exercised" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" } } };
    const row = rowOf(FINITE_MAX_PATCH, kept);
    expect(row.result).not.toBe("proven");
    expect(row.ruleVerdict).toMatchObject({ words: "Not proven: Rovara's test didn't pass review (the test never exercises every case the requirement names)" });
  });
});

describe("the size of the prompt and of the reply", () => {
  // Kills: the rules growing unnoticed. Measured: the fixed part of the prompt was about 11.3 KB before this change and is about 13.6 KB with it (the rules 2 KB, the reply shape 0.35 KB); a call is estimated at 0.6 s a KB.
  it("the member rules are under 2.5 KB and the whole fixed prompt under 14.3 KB", () => {
    const prompt = testReviewPrompt(review(FINITE_MAX_PATCH, ANSWERS), "B");
    expect(Buffer.byteLength(NAMED_MEMBER_RULES.join("\n"))).toBeLessThan(2_500);
    expect(Buffer.byteLength(prompt.split("--- BEGIN UNTRUSTED DATA")[0]!)).toBeLessThan(14_300);
  });
  // Kills: the lists making a usual call's reply longer than the 4,096 tokens a review may answer (`hosted-tier-review.ts` MAX_OUTPUT_TOKENS): a cut reply does not read and is kept as "not checked" for the same code.
  // A usual call: ten requirements at about 170 tokens each (three one-line reasons, the kind, empty lists) and three of them with a list of the 8 members the prompt allows, about 50 tokens an entry (name, a line cut at 80 characters, the flag).
  // Worst case Rovara reads (16 entries for each of ten requirements) is 10 x (170 + 16 x 50) = 9,700 tokens: it can cut a reply, and then every requirement of the call reads "not checked", never a pass.
  it("a usual call fits the ceiling, the worst case does not (so the reply that is cut fails closed)", async () => {
    const ceiling = 4_096, answer = 170, entry = 50, allowed = 8, readMax = 16;
    expect(10 * answer + 3 * allowed * entry).toBeLessThan(ceiling);
    expect(10 * (answer + readMax * entry)).toBeGreaterThan(ceiling);
    // The reply that is cut is not JSON: every requirement of the call is malformed.
    const cut = '{"answers": [{"id": "1", "checks": {"pass": true, "reason": "ok"}, "members": [{"member": "max", "line": "assert.throws(';
    expect(await reviewRovaraTest(review(FINITE_MAX_PATCH, () => cut))).toEqual({ "1": { ran: false, failure: "malformed" } });
  });
});

describe("review of the member check: nothing reads better than before, and one round is told everything", () => {
  const DEPENDENCY = "The answer does not depend on the database being reachable or configured.";
  const unclearDiff = diffOf(["@@ -0,0 +1,3 @@", "+monkeypatch.delenv(\"DATABASE_URL\", raising=False)", "+response = client.get(\"/health\")"].join("\n"));
  const conditions = [{ condition: "DATABASE_URL is not configured", line: "monkeypatch.delenv(\"DATABASE_URL\", raising=False)" }];
  // Kills: an answer that was "not checked" (unclear startup, so no kind was kept) now confirming the planner's kind tag because a member is missing: a confirmed detail leaves its parent's decision, so the parent could turn Proven.
  it("a member finding over an unclear startup keeps no kind, so it confirms no looser rule", () => {
    const outcome = outcomeOfReply({ ...ANSWERS, kind: "detail", conditions, members: [member("max", null)] }, unclearDiff, DEPENDENCY, true);
    expect(outcome).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "member_not_exercised" } } });
    expect(outcome).not.toHaveProperty("verdict.kind");
    const key = testReviewKeyForRequirement("proposed-1", "1");
    expect(looserRuleWithReview({ id: "1", kind: "detail" }, "detail", false, reviewedKindsOf({ [key]: outcome }))).toBe(false);
    // With the startup reading clear the kind is the reviewer's, as before.
    expect(outcomeOfReply({ ...ANSWERS, kind: "keep", members: [member("max", null)] }, diffOf(MASKED_MAX_PATCH))).toMatchObject({ ran: true, verdict: { kind: "keep" } });
  });

  // Kills: only the first missing member named: the builder has ONE strengthening round, and a second missing member it was never told of leaves the row Not proven.
  it("the reason names every member the test does not show, the missing ones and the masked ones", () => {
    const answer = membersAnswerOf([member("value", LINE.value), member("max", LINE.maskedMax, true), member("min", null), member("step", null)], diffOf(MASKED_MAX_PATCH));
    expect(answer).toEqual({ pass: false, gap: "member_masked", reason: "max: the only lines for it are decided by another rule too, so the test does not show it; min, step: no line in the test exercises it" });
  });

  // Kills: a long list of names pushing the words that say what is wrong out of the kept reason (160 characters).
  it("a long list of members is cut short with a count, and the reason still says what is wrong", () => {
    const names = Array.from({ length: 8 }, (_, index) => `${"/admin/reports/".repeat(4)}${index}`);
    const outcome = outcomeOfReply({ ...ANSWERS, members: names.map((name) => member(name, null)) }, diffOf(MASKED_MAX_PATCH));
    expect(outcome).toMatchObject({ ran: true, verdict: { checks: { pass: false, reason: expect.stringMatching(/ and 6 more: no line in the test exercises it$/u) as string } } });
  });

  // Kills: the prompt asking for every line of every member (8 members with three lines each are 24 entries: over the 16 Rovara reads, so a good answer was malformed and final), and silence on more than 8 members.
  it("the reviewer is asked for one entry a member, to list the unshown ones first past 8, and never to shorten a quote with dots", () => {
    const rules = NAMED_MEMBER_RULES.join("\n");
    expect(rules).not.toMatch(/List every line you find/u);
    expect(rules).toMatch(/Give each member ONE entry: a line that is not masked when it has one, else a masked one, else null/u);
    expect(rules).toMatch(/when the requirement names more, judge them all and list first those with no line or only masked lines/u);
    expect(rules).toMatch(/one unbroken piece .* never with "\.\.\."/u);
    expect(rules).toMatch(/a row of under 6 characters together with the row next to it/u);
  });

  // Kills: a failure on the old code read as a sign that the line is not masked (every case fails there when the module does not exist).
  it("the reviewer is told that failing on old code with no such module says nothing about masking", () => {
    expect(NAMED_MEMBER_RULES.join("\n")).toMatch(/Judge it on the new code only: when the test failed on the old code because the function, route or module did not exist there, every case failed there, and that says nothing about masking/u);
  });

  // Kills: a cut piece of a long line, or short rows quoted together, not matched as the rules above promise.
  it("an unbroken piece of a long line matches; one with dots does not; short rows quoted together match", () => {
    const long = "expect(await callTheEndpointWithRole({ role: 'editor', path: '/reports/annual', method: 'GET' })).toHaveProperty('status', 403);";
    const diff = diffOf(`@@ -0,0 +1,1 @@\n+  ${long}`);
    expect(membersAnswerOf([member("editor", long.slice(0, 80))], diff)).toEqual({ pass: true });
    expect(membersAnswerOf([member("editor", long.slice(20, 90))], diff)).toEqual({ pass: true });
    expect(membersAnswerOf([member("editor", `${long.slice(0, 77)}...`)], diff)).toMatchObject({ pass: false, gap: "member_not_exercised" });
    const rows = diffOf(["@@ -0,0 +1,4 @@", "+@pytest.mark.parametrize(\"ext\", [", "+    \"js\",", "+    \"ts\",", "+])"].join("\n"), "tests/test_ext.py");
    expect(membersAnswerOf([member("js", "\"js\",\n\"ts\","), member("ts", "\"js\",\n\"ts\",")], rows)).toEqual({ pass: true });
  });
});
