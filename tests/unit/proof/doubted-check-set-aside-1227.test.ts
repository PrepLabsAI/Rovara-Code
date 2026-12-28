// Owner 2026-12-27 (seen on beta): a page change was measured in the browser (failed before, passes now, the independent reviewer agreed) and still read "Not proven", because a text check beside it was doubted by the plan check.
// The rule: a doubted check proves nothing itself, and it does not cancel a SEPARATE proof of the same requirement that passed its own review. Mocks and unconfirmed scripted replies stay as strict as they were. The property at the
// end is the safety constraint: the doubted check never makes a requirement Proven that would not be Proven with that check taken out of the plan.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, PROOF_RULES_VERSION, PageMeasureCheckSchema, TestProofReasonSchema, mergeAskOf, mergeProofInputsOf, mergeProofRefusal, mergeProofStandingOf, testReviewKeyForRequirement, type PageMeasureReviewVerdict, type PlanClaim, type PlanDocument, type RequirementKind, type SignedInMeasureCheck, type SignedInMeasureUnitRow, type TestProofReason,
} from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { proofParts, type ProofContext } from "../../../packages/broker/src/core/proof/proof-section.js";
import { rowCountsAsProven, buildProofSummary } from "../../../packages/broker/src/core/proof/proof-summary.js";
import type { ProofRow, ProofTableInput } from "../../../packages/broker/src/core/proof/proof-table.js";
import { withoutChecks } from "../../../packages/broker/src/core/proof/settle-doubts.js";
import { requirementSummaryOf } from "../../../packages/broker/src/core/build-step/requirement-proof.js";
import { REVIEW_PATCH_MAX_CHARS } from "../../../packages/broker/src/core/decisions/tier-reviewer.js";
import { endHeldTestReviews, testReviewHeldOf } from "../../../packages/broker/src/core/build-step/owed-reviews.js";
import { ensureRow, keepReview, owedTestReviewIdsOf, requirementTextDigest, rowThatCounts, readKeptTestRules, runTestReviews, testSourcesOf, withTestRules } from "../../../packages/broker/src/core/build-step/test-review-run.js";
import { asKeptNow, promptRequirements, replyForEach } from "../../support/test-review-replies.js";
import { workspaceKeys } from "../../../packages/broker/src/core/task-flow/workspace-location.js";
import { ORG } from "../../support/service-host.js";
import { MemoryDocumentStore } from "../../../packages/broker/src/ports/memory-document-store.js";

const now = "2026-12-27T21:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const NOTE = "a check the plan check doubted also passed; it is not counted as proof";
/** The doubted check of every case: a second test run beside whatever proves the requirement. */
const DOUBTED = { id: "proposed-1", label: "the heading text test", command: { cwd: "app", executable: "vitest", args: ["run", "test/text.test.js", "--reporter=json", "--outputFile=a.json"], timeoutSeconds: 60 } };
const TEST = { id: "proposed-2", label: "the order tests", command: { cwd: "app", executable: "vitest", args: ["run", "test/orders.test.js", "--reporter=json", "--outputFile=b.json"], timeoutSeconds: 60 } };
const DOUBTED_TEST = "test/text.test.js::summary";
const GOOD_TEST = "test/orders.test.js::summary";
/** A third check, for the cases that need one: another requirement's, or a second doubted one. */
const THIRD = { id: "proposed-3", label: "the third test", command: { cwd: "app", executable: "vitest", args: ["run", "test/third.test.js", "--reporter=json", "--outputFile=c.json"], timeoutSeconds: 60 } };
const THIRD_TEST = "test/third.test.js::summary";
const policy = DEFAULT_PAGE_MEASURE_POLICY;
const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const review = (pass: boolean, doubt?: boolean, kind?: RequirementKind): TestReviewOutcome => ({ ran: true, verdict: { checks: answer(pass), failsForRightReason: answer(true), real: answer(true), ...(kind === undefined ? {} : { kind }), ...(doubt === undefined ? {} : { doubt: answer(doubt) }) } });
const flat = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flat(claim.children ?? [])]);
type Doubt = NonNullable<NonNullable<WorkflowSnapshot["checkPolicy"]>["doubted"]>[number];

interface Case {
  claims?: PlanClaim[];
  /** The doubted check in the plan: what it proves (default: every requirement); null leaves it out of the plan. */
  doubtedProves?: readonly string[] | null;
  /** The doubt itself (default: a cannot_prove on every requirement); null: nothing doubted it. */
  doubt?: Partial<Doubt> | null;
  /** Its own review: passed (default), failed, never asked (`missing`) or never ran (`not_run`). */
  doubtedReview?: boolean | "missing" | "not_run";
  /** The third check: what it proves, whether the plan check doubted it too, and whether the test proof has an item for it (without one the whole proof names other checks than the recorded ones). */
  third?: { proves: readonly string[]; doubted?: boolean; unmeasured?: boolean };
  /** The doubted check's measurement by its reason alone (over `doubtedMeasured`), read for the whole check; null: the test proof has no item for it. */
  doubtedReason?: TestProofReason | null;
  /** The doubted check runs the separate test's own command in the same folder, and neither names its tests. */
  sameCommand?: boolean | "in another folder";
  /** The doubted check is a setup step (an install): it runs no test. */
  setupStep?: boolean;
  /** The requirements measured signed in (an admin and a member, after a typed click), each reviewed. */
  signedIn?: readonly string[];
  /** The doubted check reports the separate test itself, not a test of its own. */
  sameTest?: boolean;
  /** The doubted check runs one script, so the requirements under the one it is planned for are not given it (a run of the suite is). */
  doubtedScript?: boolean;
  /** More parts of the test proof (weakening, control runs), under the worker's ids (`readiness:0` is the doubted check). */
  proofParts?: Record<string, unknown>;
  /** The separate test: what it proves; absent, there is none. Its review per requirement: true, false or none kept. */
  testProves?: readonly string[];
  testReview?: Readonly<Record<string, boolean | undefined>> | boolean;
  testMeasured?: "failed_on_old" | "passed_on_old";
  /** The requirements measured in the browser, and the reviewer's word on them. */
  measured?: readonly string[];
  measureReview?: "agrees" | "disagrees" | "none";
  measureCanFail?: boolean;
  /** The test names each requirement links to, where they are not simply every planned check's own. */
  links?: Readonly<Record<string, readonly ("doubted" | "test")[]>>;
  /** What the plan predicted on the old code (default: fails), per check. `none`: the plan said nothing. */
  predicts?: { doubted?: "pass" | "fail"; test?: "pass" | "fail" | "none" };
  doubtedMeasured?: "failed_on_old" | "passed_on_old" | "not_loaded" | "new_code_missing";
  /** The kind each check's reviewer read. */
  kinds?: { doubted?: RequirementKind; test?: RequirementKind };
  /** A requirement with a signed-out page check (which has no independent review). */
  pageCheckOf?: string;
  extra?: Partial<ProofContext>;
  /** The change's files, where they are not the default ones. */
  changedFiles?: NonNullable<Parameters<typeof proofParts>[2]>;
  results?: Readonly<Record<string, "PASS" | "FAILED">>;
}

const verdictOfReason = (reason: TestProofReason): string => reason === "passed_on_old" ? "does_not_prove" : reason === "not_a_test_check" ? "not_applicable"
  : ["timed_out", "stopped", "budget", "infrastructure", "not_passed_on_new", "hidden_environment_in_work_tree"].includes(reason) ? "not_checked"
    : ["load_failure_on_old", "test_missing_on_old", "unrecognized_failure_on_old", "old_code_does_not_build"].includes(reason) ? "could_not_run_on_old" : "proves_change";

/** Signed-in measures of these requirements: the admin opens the dialog by a click (failed before, passes now), the member never sees it, and the reviewer agreed. */
function signedInOf(ids: readonly string[]): { checks: SignedInMeasureCheck[]; rows: SignedInMeasureUnitRow[]; reviews: PageMeasureReviewVerdict[] } {
  const dialog = { role: "dialog", name: "Orders" } as const;
  const steps = [{ do: "click" as const, target: { role: "button", name: "Open orders" } as const }];
  const checks = ids.flatMap((id, index): SignedInMeasureCheck[] => [
    { id: `sm${index * 2 + 1}`, role: "admin", proves: [id], route: "/orders", steps, expect: [{ kind: "visible", by: dialog }, { kind: "hidden", by: { text: "Access denied" } }] },
    { id: `sm${index * 2 + 2}`, role: "member", proves: [id], route: "/orders", steps, expect: [{ kind: "visible", by: { role: "heading", name: "Shop" } }, { kind: "hidden", by: dialog }] },
  ]);
  const absent = { viewport: { width: 1280, height: 720 }, side: { result: "pass" as const, reads: [{ type: "absent" as const, what: "element" as const }, { type: "absent" as const, what: "element" as const }] } };
  const read = (value: boolean) => ({ viewport: { width: 1280, height: 720 }, side: { result: value ? "pass" as const : "fail" as const, reads: [{ type: "flag" as const, value }, { type: "flag" as const, value }] } });
  const side = (index: number, opened: boolean) => ({ app: "ready" as const, policyId: policy.id, egressAttempts: 0, roles: {
    admin: { signIn: "ok" as const, measures: { [`sm${index * 2 + 1}.1`]: read(opened), [`sm${index * 2 + 1}.2`]: absent } }, member: { signIn: "ok" as const, measures: { [`sm${index * 2 + 2}.1`]: read(true), [`sm${index * 2 + 2}.2`]: absent } } } });
  return {
    checks,
    rows: ids.map((claimId, index) => ({ claimId, status: "ran", sessionPath: "a", signIn: { by: "app" }, sides: { base: side(index, false), candidate: side(index, true) } }) as unknown as SignedInMeasureUnitRow),
    reviews: ids.map((claimId, index) => ({ status: "reviewed", claimId, reviewerId: "page-check-review:x/y", policyId: policy.id, verdict: "agrees", checkIds: [`sm${index * 2 + 1}`, `sm${index * 2 + 2}`] })),
  };
}

const doubtedCommandOf = (o: Case) => o.sameCommand === true ? TEST.command : o.sameCommand === "in another folder" ? { ...TEST.command, cwd: "app/other" } : o.setupStep === true ? { ...DOUBTED.command, executable: "npm", args: ["ci"] } : o.doubtedScript === true ? { ...DOUBTED.command, executable: "node", args: ["scripts/check-text.js"] } : DOUBTED.command;

function worldOf(o: Case): { workflow: WorkflowSnapshot; proof: ProofContext; files: NonNullable<Parameters<typeof proofParts>[2]> } {
  const claims = o.claims ?? [{ id: "1", text: "GET /orders/:id/summary returns the order's total." }];
  const ids = flat(claims).map((claim) => claim.id);
  const hasDoubted = o.doubtedProves !== null;
  const proposed = [...(hasDoubted ? [{ ...DOUBTED, command: doubtedCommandOf(o) }] : []), ...(o.testProves === undefined ? [] : [TEST]), ...(o.third === undefined ? [] : [THIRD])];
  const doubtedTest = o.sameTest === true ? GOOD_TEST : DOUBTED_TEST;
  const measures = (o.measured ?? []).map((id, index) => PageMeasureCheckSchema.parse({ id: `pm${index + 1}`, proves: [id], route: "/", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }] }));
  const signedIn = signedInOf(o.signedIn ?? []);
  const reason = o.setupStep === true ? "not_a_test_check" : o.doubtedReason;
  const plan = {
    schemaVersion: 1, title: "Orders", why: [{ text: "Callers need it.", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims,
    checks: {
      proposed, proves: { ...(hasDoubted ? { "proposed-1": [...(o.doubtedProves ?? ids)] } : {}), ...(o.testProves === undefined ? {} : { "proposed-2": [...o.testProves] }), ...(o.third === undefined ? {} : { "proposed-3": [...o.third.proves] }) },
      expectOnBase: Object.fromEntries(proposed.flatMap((check) => { const said = check.id === "proposed-1" ? o.predicts?.doubted ?? "fail" : o.predicts?.test ?? "fail"; return said === "none" ? [] : [[check.id, said]]; })),
    },
    provesTests: Object.fromEntries(ids.map((id) => [id, o.links?.[id] !== undefined ? o.links[id].flatMap((from) => (from === "doubted" ? (hasDoubted ? [DOUBTED_TEST] : []) : [GOOD_TEST])) : [...(hasDoubted && (o.doubtedProves ?? ids).includes(id) ? [doubtedTest] : []), ...(o.testProves?.includes(id) === true ? [GOOD_TEST] : []), ...(o.third?.proves.includes(id) === true ? [THIRD_TEST] : [])]])),
    ...(measures.length === 0 ? {} : { pageMeasures: measures }), ...(signedIn.checks.length === 0 ? {} : { signedInMeasures: signedIn.checks }),
    ...(o.pageCheckOf === undefined ? {} : { pageChecks: [{ id: "pc1", route: "/", proves: [o.pageCheckOf], expect: [{ kind: "visible", by: { text: "Orders" } }] }] }),
  } as PlanDocument;
  const doubted: Doubt[] = o.doubt === null || !hasDoubted ? [] : [{ checkId: "proposed-1", label: DOUBTED.label, text: "It reads the page's text only.", type: "cannot_prove", claimIds: ids.slice(0, 20), ...o.doubt }];
  if (o.third?.doubted === true) doubted.push({ checkId: "proposed-3", label: THIRD.label, text: "It cannot show it.", type: "cannot_prove", claimIds: [...o.third.proves] });
  const reviewed = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  const workflow = WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: randomUUID(), ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }), ...(Object.values(o.results ?? {}).includes("FAILED") ? { stage: "VERIFY", state: "RUNNING" } : { stage: "PULL_REQUEST", state: "READY" }), candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed, ...(doubted.length === 0 ? {} : { doubted }) },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: proposed.length === 0 ? [{ checkId: "lint", status: "PASS" }] : proposed.map((check) => ({ checkId: check.id, status: o.results?.[check.id] ?? "PASS" })) },
    reviews: [reviewed("CRITIC"), reviewed("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
  const items = proposed.flatMap((check, index) => {
    if ((check.id === "proposed-3" && o.third?.unmeasured === true) || (check.id === "proposed-1" && reason === null)) return [];
    if (check.id === "proposed-1" && reason !== undefined && reason !== null) return [{ checkId: `readiness:${index}`, label: check.label, granularity: "check", verdict: verdictOfReason(reason), reason }];
    if (check.id === "proposed-1" && o.doubtedMeasured === "not_loaded") return [{ checkId: `readiness:${index}`, label: check.label, granularity: "test", test: doubtedTest, verdict: "could_not_run_on_old", reason: "load_failure_on_old" }];
    if (check.id === "proposed-1" && o.doubtedMeasured === "new_code_missing") return [{ checkId: `readiness:${index}`, label: check.label, granularity: "test", test: doubtedTest, verdict: "proves_change", reason: "new_code_missing_on_old" }];
    const failedOnOld = check.id === "proposed-1" ? o.doubtedMeasured !== "passed_on_old" : check.id === "proposed-3" || (o.testMeasured ?? "failed_on_old") === "failed_on_old";
    if (o.sameCommand !== undefined && check.id !== "proposed-3") return [{ checkId: `readiness:${index}`, label: check.label, granularity: "check", verdict: failedOnOld ? "proves_change" : "does_not_prove", reason: failedOnOld ? "assertion_failed_on_old" : "passed_on_old" }];
    return [{ checkId: `readiness:${index}`, label: check.label, granularity: "test", test: check.id === "proposed-1" ? doubtedTest : check.id === "proposed-2" ? GOOD_TEST : THIRD_TEST, verdict: failedOnOld ? "proves_change" : "does_not_prove", reason: failedOnOld ? "assertion_failed_on_old" : "passed_on_old" }];
  });
  const doubtedReview = o.doubtedReview === "missing" ? undefined : o.doubtedReview === "not_run" ? { ran: false as const, failure: "no_reviewer" } : review(o.doubtedReview ?? true, false, o.kinds?.doubted);
  const testReviewOf = (id: string) => (typeof o.testReview === "object" ? o.testReview[id] : o.testReview ?? true);
  const reviews = Object.fromEntries(ids.flatMap((id) => {
    const own = o.testProves === undefined ? undefined : testReviewOf(id);
    return [...(hasDoubted && doubtedReview !== undefined ? [[testReviewKeyForRequirement("proposed-1", id), doubtedReview]] : []), ...(o.third?.proves.includes(id) === true ? [[testReviewKeyForRequirement("proposed-3", id), review(true)]] : []), ...(own === undefined ? [] : [[testReviewKeyForRequirement("proposed-2", id), review(own, undefined, o.kinds?.test)]])];
  })) as Record<string, TestReviewOutcome>;
  const patched = [DOUBTED_TEST, GOOD_TEST, ...(o.third === undefined ? [] : [THIRD_TEST])].map((name) => ({ path: name.split("::")[0]!, status: "modified", patch: "@@ -1 +1,2 @@\n+test(\"summary\", () => { assert.equal(summary(1).total, 30); });" }));
  const flag = (value: boolean) => ({ type: "flag" as const, value });
  const shown = (value: boolean) => ({ result: value ? "pass" as const : "fail" as const, reads: [flag(value), flag(value)] as const });
  const measureReviews: PageMeasureReviewVerdict[] = o.measureReview === "none" ? [] : measures.map((check, index) => ({ status: "reviewed" as const, claimId: o.measured![index]!, reviewerId: "page-check-review:x/y", policyId: policy.id, verdict: o.measureReview === "disagrees" ? "disagrees" : "agrees", checkIds: [check.id] }));
  const proof = {
    plan, planOnly: true, checkBaseRuns: Object.fromEntries(proposed.map((check) => [check.id, (check.id === "proposed-1" ? o.doubtedMeasured : o.testMeasured) === "passed_on_old" ? "passed" : "failed"])),
    testProof: { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 2, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items, ...o.proofParts },
    testRules: { reviews: asKeptNow(reviews), testSources: testSourcesOf(patched) },
    ...(measures.length === 0 ? {} : {
      pageMeasureRun: { schemaVersion: "page-measure-run/v1", policyId: policy.id, outcomes: measures.map((check) => ({ id: `${check.id}.1`, viewport: { width: 1280, height: 720 }, before: shown(o.measureCanFail === false), after: shown(true) })) },
      pageMeasureReviews: measureReviews,
    }),
    ...(signedIn.checks.length === 0 ? {} : { signedInMeasureRows: signedIn.rows, signedInMeasureReviews: signedIn.reviews }),
    ...o.extra,
  } as unknown as ProofContext;
  const files = { files: [{ repository: "app", path: "src/orders.js", added: 6, removed: 1 }, { repository: "app", path: "test/orders.test.js", added: 9, removed: 0 }, { repository: "app", path: "test/text.test.js", added: 9, removed: 0 }], complete: true };
  return { workflow, proof, files: o.changedFiles ?? files };
}
const partsOf = (o: Case) => { const { workflow, proof, files } = worldOf(o); return proofParts(workflow, proof, files)!; };
const rowsOf = (o: Case): ProofRow[] => partsOf(o).table.rows;
const rowOf = (o: Case, id = "1"): ProofRow => rowsOf(o).find((row) => row.claimId === id)!;
const counts = (o: Case, id = "1"): boolean => rowCountsAsProven(rowOf(o, id));
/** The doubted check of a row, as the evidence lists it. */
const doubtedItem = (row: ProofRow) => row.evidence.find((item) => item.kind === "check" && item.label.includes(DOUBTED.label));

/** What every reader of a table says: the rows, the pull request text, the record, the merge card. */
const readersOf = (o: Case) => {
  const parts = partsOf(o);
  const record = buildProofSummary({ table: parts.table, checkResults: Object.keys({ "proposed-1": 1, ...(o.testProves === undefined ? {} : { "proposed-2": 1 }) }).map((checkId) => ({ checkId, label: checkId, status: o.results?.[checkId] ?? "PASS" as const })), pictures: [] });
  const standing = mergeProofStandingOf(record);
  const ids = parts.table.rows.map((row) => row.claimId);
  const lines = parts.render(0).requirements;
  return { rows: parts.table.rows.map(rowCountsAsProven), text: ids.map((id) => /✅ Proven/u.test(lines.find((line) => line.includes(`${id}: `))!)), record: record.requirements.map((entry) => entry.status === "proven"), card: mergeAskOf(record).state, inputs: mergeProofInputsOf(standing).length, refusal: mergeProofRefusal(standing, {})?.kind, all: lines.join("\n") };
};

describe("a separate reviewed proof is not cancelled by a doubted check", () => {
  it("the beta case: a measured page change the reviewer agreed with counts, and every reader says the same", () => {
    const o: Case = { measured: ["1"] };
    const row = rowOf(o);
    expect(row.result).toBe("proven");
    expect(rowCountsAsProven(row)).toBe(true);
    const item = doubtedItem(row)!;
    expect(item).toMatchObject({ state: "passed", doubtSetAside: true });
    expect(item.notProvenReason).toBeUndefined();
    expect(row.notes).toContain(NOTE);
    const parts = partsOf(o);
    expect(requirementSummaryOf(parts)).toMatchObject({ total: 1, proven: 1 });
    const record = buildProofSummary({ table: parts.table, checkResults: [], pictures: [] });
    expect(record.requirements[0]).toMatchObject({ status: "proven" });
    // The doubted check is never credited as what proved it.
    expect(JSON.stringify(record.requirements[0]!.evidence)).not.toContain(DOUBTED.label);
    expect(parts.render(0).requirements.join("\n")).toMatch(/✅ Proven/u);
  });
  it("a separate test that failed before and passed its own review counts", () => {
    expect(counts({ testProves: ["1"] })).toBe(true);
    expect(rowOf({ testProves: ["1"] }).notes).toContain(NOTE);
  });
  it("whatever the doubt's type: scoped, whole check, or broken", () => {
    for (const doubt of [{}, { type: undefined, claimIds: undefined }, { type: "broken" as const, claimIds: undefined }]) {
      expect(counts({ measured: ["1"], doubt }), JSON.stringify(doubt)).toBe(true);
      expect(counts({ testProves: ["1"], doubt }), JSON.stringify(doubt)).toBe(true);
      expect(counts({ doubt }), JSON.stringify(doubt)).toBe(false);
    }
  });
});

describe("what stays strict", () => {
  it("the doubted check alone proves nothing, also with a passing review of its own", () => {
    const row = rowOf({});
    expect(rowCountsAsProven(row)).toBe(false);
    expect(doubtedItem(row)).toMatchObject({ notProvenReason: "doubted_by_plan_check" });
    expect(row.notes ?? []).not.toContain(NOTE);
    // The same plan with nothing doubted is Proven: the case is not empty.
    expect(counts({ doubt: null })).toBe(true);
  });
  it("a measure that was not reviewed, was disagreed with, or passed before too", () => {
    for (const o of [{ measureReview: "none" }, { measureReview: "disagrees" }, { measureCanFail: false }] as const) expect(counts({ measured: ["1"], ...o }), JSON.stringify(o)).toBe(false);
  });
  it("a separate test whose review failed or is missing, or that passed before too", () => {
    for (const o of [{ testReview: false }, { testReview: { "1": undefined } }, { testMeasured: "passed_on_old" }] as const) expect(counts({ testProves: ["1"], ...o }), JSON.stringify(o)).toBe(false);
  });
  it("a doubted check that is also answered by a Rovara-made mock, and a separate mocked test beside a reviewed proof", () => {
    const mock = (id: string) => ({ checkDependencies: new Map([[id, [{ dependencyId: "stripe", trust: "made_by_rovara" as const }]]]) }) as Partial<ProofContext>;
    const both = rowOf({ measured: ["1"], extra: mock("proposed-1") });
    expect(rowCountsAsProven(both)).toBe(false);
    expect(doubtedItem(both)?.doubtSetAside).toBeUndefined();
    expect(counts({ measured: ["1"], testProves: ["1"], extra: mock("proposed-2") })).toBe(false);
  });
  it("a doubted check that failed still fails the requirement", () => {
    expect(rowOf({ measured: ["1"], results: { "proposed-1": "FAILED" } }).result).toBe("failed");
  });
  it("a proof of ANOTHER requirement lifts nothing here", () => {
    const claims = [{ id: "1", text: "GET /orders/:id/summary returns the order's total." }, { id: "2", text: "GET /orders/:id/summary returns the item count." }];
    const o: Case = { claims, measured: ["2"] };
    expect(counts(o, "2")).toBe(true);
    expect(counts(o, "1")).toBe(false);
  });
});

describe("the doubted check never helps set its own doubt aside (review of the first version)", () => {
  /** Not Proven with the doubted check, and not without it: nothing the doubted check says decides. */
  const neither = (o: Case, id = "1") => {
    expect(counts({ ...o, doubtedProves: null }, id), "without the doubted check").toBe(false);
    expect(counts(o, id), "with it").toBe(false);
  };
  // Kills: the only linked test is the doubted check's, and the row credits another test with it.
  it("the requirement links only the doubted check's test", () => {
    expect(counts({ testProves: ["1"], links: { "1": ["doubted"] } })).toBe(false);
  });
  // Kills: the doubted check's prediction makes the requirement one to keep, so a test that never failed on the old code proves it.
  it("its prediction makes the requirement one to keep", () => {
    neither({ testProves: ["1"], predicts: { doubted: "pass", test: "none" }, doubtedMeasured: "passed_on_old", testMeasured: "passed_on_old" });
  });
  // Kills: only the doubted check's reviewer read the requirement as one to keep.
  it("its review alone confirms the keep tag", () => {
    const claims: PlanClaim[] = [{ id: "1", text: "The order summary keeps working as it does now.", kind: "keep" }];
    const o: Case = { claims, testProves: ["1"], predicts: { doubted: "pass", test: "pass" }, doubtedMeasured: "passed_on_old", testMeasured: "passed_on_old", kinds: { doubted: "keep" } };
    neither(o);
    // Not empty: with the other check's own reviewer reading it as one to keep, it is Proven beside the doubted check.
    expect(counts({ ...o, kinds: { doubted: "keep", test: "keep" } })).toBe(true);
  });
  it("scripted replies nobody confirmed stay strict, on the doubted check and on the separate test", () => {
    const replies = (checkId: string) => ({ checkDependencies: new Map([[checkId, [{ dependencyId: "model", trust: "scripted", replies: "task_made" }]]]) }) as unknown as Partial<ProofContext>;
    const row = rowOf({ measured: ["1"], extra: replies("proposed-1") });
    expect(rowCountsAsProven(row)).toBe(false);
    expect(doubtedItem(row)?.doubtSetAside).toBeUndefined();
    expect(counts({ measured: ["1"], testProves: ["1"], extra: replies("proposed-2") })).toBe(false);
    // Not empty: the same two rows are Proven with no scripted replies.
    expect(counts({ measured: ["1"] }) && counts({ measured: ["1"], testProves: ["1"] })).toBe(true);
  });
});

// Review 2 of the rule: `settleDoubts` acted only where the row already read proven, and the one rule reads the WEAKEST linked check, so a doubted check that was itself weak still cancelled the separate proof.
describe("a doubted check that is itself weak does not cancel a separate reviewed proof", () => {
  const WEAK: Readonly<Record<string, Case>> = {
    "it passed on the old code too": { doubtedMeasured: "passed_on_old" },
    "its own review failed": { doubtedReview: false },
    "its own review never ran": { doubtedReview: "not_run" },
    "its test could not be loaded on the old code": { doubtedMeasured: "not_loaded" },
  };
  const SEPARATE: Readonly<Record<string, Case>> = { "a measured page change": { measured: ["1"] }, "a separate test": { testProves: ["1"] } };
  for (const [weak, shape] of Object.entries(WEAK)) {
    for (const [name, separate] of Object.entries(SEPARATE)) {
      it(`${weak}, beside ${name}: Proven, and every reader says the same`, () => {
        const o: Case = { ...shape, ...separate };
        const parts = partsOf(o);
        const row = parts.table.rows[0]!;
        expect(row.result).toBe("proven");
        expect(rowCountsAsProven(row)).toBe(true);
        expect(row.ruleVerdict).toMatchObject({ result: "proven" });
        // The doubted check is still shown, in its place, as one that passed and is not counted.
        expect(row.evidence[0]).toMatchObject({ state: "passed", doubtSetAside: true });
        expect(row.evidence[0]!.label).toContain(DOUBTED.label);
        expect(row.evidence[0]!.notProvenReason).toBeUndefined();
        expect(row.evidence).toHaveLength(2);
        expect(row.notes).toEqual([NOTE]);
        expect(requirementSummaryOf(parts)).toMatchObject({ total: 1, proven: 1 });
        const record = buildProofSummary({ table: parts.table, checkResults: [], pictures: [] });
        expect(record.requirements[0]).toMatchObject({ status: "proven" });
        expect(JSON.stringify(record.requirements[0]!.evidence)).not.toContain(DOUBTED.label);
        expect(parts.render(0).requirements.join("\n")).toMatch(/✅ Proven/u);
        expect(parts.table.notTested).toEqual([]);
      });
    }
    it(`${weak}: strict with no separate proof, an unreviewed one, a mock, scripted replies or a failure`, () => {
      const extra = (dependency: Record<string, unknown>) => ({ checkDependencies: new Map([["proposed-1", [dependency]]]) }) as unknown as Partial<ProofContext>;
      const strict: Readonly<Record<string, Case>> = {
        "no separate proof": {}, "an unreviewed measure": { measured: ["1"], measureReview: "none" }, "a measure the reviewer refused": { measured: ["1"], measureReview: "disagrees" },
        "a separate test with a failed review": { testProves: ["1"], testReview: false }, "a separate test with no review": { testProves: ["1"], testReview: { "1": undefined } }, "a separate test that passed before too": { testProves: ["1"], testMeasured: "passed_on_old" },
        "an unreviewed page check": { pageCheckOf: "1", extra: { pageAssertions: [{ id: "pc1.1", before: "fail", after: "pass" }] } as unknown as Partial<ProofContext> },
        "a mock": { measured: ["1"], extra: extra({ dependencyId: "stripe", trust: "made_by_rovara" }) }, "scripted replies": { measured: ["1"], extra: extra({ dependencyId: "model", trust: "scripted", replies: "task_made" }) },
        "it failed on the new code": { measured: ["1"], results: { "proposed-1": "FAILED" } },
      };
      for (const [name, o] of Object.entries(strict)) {
        const row = rowOf({ ...shape, ...o });
        expect(rowCountsAsProven(row), name).toBe(false);
        expect(doubtedItem(row)?.doubtSetAside, name).toBeUndefined();
        expect(row.notes ?? [], name).not.toContain(NOTE);
      }
      expect(rowOf({ ...shape, measured: ["1"], results: { "proposed-1": "FAILED" } }).result).toBe("failed");
    });
  }

  const TWO: PlanClaim[] = [{ id: "1", text: "GET /orders/:id/summary returns the order's total." }, { id: "2", text: "GET /orders/999 returns 404 with error not_found." }];
  it("a proof that does not name every recorded check hides a result, so no doubt is set aside beside it", () => {
    const o: Case = { claims: TWO, doubtedProves: ["1"], doubt: { claimIds: ["1"] }, measured: ["1"] };
    for (const unmeasured of [false, true]) expect(counts({ ...o, third: { proves: ["2"], unmeasured } }), String(unmeasured)).toBe(!unmeasured);
    // The doubted check is the one with no item: the other check's own bad result (it passed on the old code too) is read again without it.
    const hidden: Case = { measured: ["1"], testProves: ["1"], testMeasured: "passed_on_old" };
    expect(counts({ ...hidden, doubtedProves: null })).toBe(false);
    for (const more of [{ doubtedReason: null }, {}] as const) expect(counts({ ...hidden, ...more })).toBe(false);
    expect(counts({ ...hidden, testMeasured: "failed_on_old", doubtedReason: null })).toBe(false);
  });
  it("a proof that cannot be read holds, and one that measured nothing, or is of other code, does not", () => {
    const proofOf = (over: Record<string, unknown>): Case => ({ measured: ["1"], proofParts: over });
    // A reason this code does not know (a newer worker's).
    expect(counts(proofOf({ items: [{ checkId: "readiness:0", label: "t", granularity: "check", verdict: "not_checked", reason: "a_new_reason" }] }))).toBe(false);
    expect(counts(proofOf({ items: [] }))).toBe(false);
    expect(counts(proofOf({ items: [], status: "no_changed_tests", note: "no_changed_tests" }))).toBe(true);
    expect(counts(proofOf({ items: [], status: "not_checked", note: "original_code_unavailable" }))).toBe(true);
    // The worker keeps its items for checks that run no test there: they hide nothing. One item that did not pass on the new code is a result.
    const part = (verdict: string, reason: string) => ({ checkId: "readiness:0", label: "t", granularity: "check", verdict, reason });
    for (const note of ["original_code_unavailable", "stopped"]) {
      const partial = (items: unknown[]) => counts({ ...proofOf({ items, status: "not_checked", note }), testProves: ["2"], claims: [{ id: "1", text: "The heading reads Orders." }, { id: "2", text: "Totals are sorted." }], doubtedProves: ["1"], doubt: { claimIds: ["1"] } });
      expect(partial([part("not_applicable", "not_a_test_check")]), note).toBe(true);
      expect(partial([part("not_checked", "not_passed_on_new")]), note).toBe(false);
      // The other check's, in a proof that says nothing of the doubted one: hidden, so nothing is set aside.
      expect(partial([{ ...part("not_checked", "not_passed_on_new"), checkId: "readiness:1" }]), note).toBe(false);
    }
    expect(counts(proofOf({ candidateDigest: "b".repeat(64), items: [{ checkId: "readiness:0", label: "t", granularity: "check", verdict: "not_checked", reason: "not_passed_on_new" }] }))).toBe(true);
    expect(counts({ measured: ["1"], extra: { testProof: undefined } })).toBe(true);
  });
  it("two doubted checks: both weak are set aside, and one that failed keeps both", () => {
    const o: Case = { doubtedMeasured: "passed_on_old", measured: ["1"], third: { proves: ["1"], doubted: true } };
    expect(rowOf(o).evidence.filter((item) => item.doubtSetAside === true)).toHaveLength(2);
    expect(counts(o)).toBe(true);
    const failed = rowOf({ ...o, results: { "proposed-3": "FAILED" } });
    expect(failed.result).toBe("failed");
    expect(failed.evidence.some((item) => item.doubtSetAside === true)).toBe(false);
  });
  it("beside a second doubted check that rests on a mock, neither is set aside", () => {
    const row = rowOf({ doubtedMeasured: "passed_on_old", measured: ["1"], third: { proves: ["1"], doubted: true }, extra: { checkDependencies: new Map([["proposed-3", [{ dependencyId: "stripe", trust: "made_by_rovara" }]]]) } as unknown as Partial<ProofContext> });
    expect(rowCountsAsProven(row)).toBe(false);
    expect(row.evidence.some((item) => item.doubtSetAside === true)).toBe(false);
  });
  it("the caveats of every check stay on the row, and the doubt's own note is never the one cut", () => {
    const caveats = (checkId: string, details: readonly string[]) => ({ checkCaveats: new Map([[checkId, details.map((detail) => ({ kind: "not_clean", detail }))]]) }) as unknown as Partial<ProofContext>;
    const o: Case = { doubtedMeasured: "passed_on_old", testProves: ["1"] };
    expect(rowOf({ ...o, extra: caveats("proposed-1", ["a"]) }).notes).toEqual(["the clean proof run could not be used: a", NOTE]);
    const full = rowOf({ ...o, extra: caveats("proposed-2", ["a", "b", "c", "d", "e"]) }).notes!;
    expect(full).toHaveLength(5);
    expect(full).toContain(NOTE);
  });
  it("one that did not pass on the new code keeps the other's doubt, also where its failure is set aside for its caveat", () => {
    const o: Case = { measured: ["1"], third: { proves: ["1"], doubted: true, unmeasured: true }, results: { "proposed-3": "FAILED" }, extra: { checkCaveats: new Map([["proposed-3", [{ kind: "fake", failed: true }]]]) } as unknown as Partial<ProofContext> };
    const row = rowOf(o);
    expect(row.evidence.some((item) => item.doubtSetAside === true)).toBe(false);
    expect(rowCountsAsProven(row)).toBe(false);
  });

  describe("what it says of the change, or of the requirement, still holds the row", () => {
    const weak: Case = { doubtedMeasured: "passed_on_old", testProves: ["1"] };
    const KEEP: PlanClaim[] = [{ id: "1", text: "The order summary keeps working as it does now.", kind: "keep" }];
    const keep: Case = { claims: KEEP, testProves: ["1"], predicts: { doubted: "pass", test: "pass" }, doubtedMeasured: "passed_on_old", testMeasured: "passed_on_old", kinds: { test: "keep" }, doubtedReview: false };
    const run = (more: Record<string, unknown>) => ({ controlRuns: [{ checkId: "readiness:0", command: "check", after: "passed", exitCode: 0, tests: "read", keptPassed: [], keptPassedCount: 0, controlPassedCount: 1, headPassedCount: 1, controlFailed: [], controlFailedCount: 0, regressedCount: 0, ...more }] });
    it("not empty: the same cases with nothing said are Proven", () => {
      expect(counts(weak)).toBe(true);
      expect(counts({ ...weak, proofParts: run({}) })).toBe(true);
      expect(counts(keep)).toBe(true);
      expect(counts({ ...keep, proofParts: run({}) })).toBe(true);
    });
    it("the change weakened its existing tests", () => {
      for (const lost of [{ skippedBefore: 0, skippedAfter: 1, absentOnNew: [], absentOnNewCount: 0 }, { skippedBefore: 0, skippedAfter: 0, absentOnNew: ["test/text.test.js::old"], absentOnNewCount: 1 }]) {
        expect(counts({ ...weak, proofParts: { weakening: [{ checkId: "readiness:0", ...lost }] } })).toBe(false);
      }
      expect(counts({ ...weak, proofParts: { weakening: [{ checkId: "readiness:0", skippedBefore: 1, skippedAfter: 1, absentOnNew: [], absentOnNewCount: 0 }] } })).toBe(true);
    });
    it("a test of it that passed on the old code fails now", () => { expect(counts({ ...weak, proofParts: run({ regressedCount: 1 }) })).toBe(false); });
    it("a requirement to keep: predicted to fail, failing on the old code, or the old code's own tests failing there", () => {
      expect(counts({ ...keep, predicts: { doubted: "fail", test: "pass" } })).toBe(false);
      expect(counts({ ...keep, doubtedMeasured: "failed_on_old" })).toBe(false);
      // Its test stopped at code the change added, so it never reached the old behaviour: it says nothing of it.
      expect(counts({ ...keep, doubtedMeasured: "new_code_missing" })).toBe(true);
      // An untagged one: the failure on the old code makes it a requirement of new behaviour, which a test that passed there does not show.
      const untagged: Case = { testProves: ["1"], testMeasured: "passed_on_old", predicts: { doubted: "pass", test: "pass" } };
      expect(counts({ ...untagged, doubtedMeasured: "passed_on_old" })).toBe(true);
      expect(counts({ ...untagged, doubtedMeasured: "failed_on_old" })).toBe(false);
      expect(counts({ ...keep, proofParts: run({ after: "failed", exitCode: 1, controlFailed: ["test/text.test.js::old"], controlFailedCount: 1 }) })).toBe(false);
      // A new requirement the measure proves, where the tag says keep and the doubted check failed on the old code.
      expect(counts({ claims: KEEP, predicts: { doubted: "pass" }, measured: ["1"], doubtedMeasured: "failed_on_old", doubtedReview: false })).toBe(false);
    });
    it("an untagged requirement the plan expected it to fail for is not shown unchanged by another test", () => {
      const o: Case = { testProves: ["1"], testMeasured: "passed_on_old", doubtedMeasured: "not_loaded", predicts: { doubted: "fail", test: "pass" } };
      expect(counts({ ...o, doubtedProves: null })).toBe(true);
      expect(counts(o)).toBe(false);
    });
    it("one test with two answers is no separate proof", () => {
      expect(counts({ ...weak, sameTest: true })).toBe(false);
      expect(counts({ testProves: ["1"], sameTest: true, doubtedReview: false })).toBe(false);
      // The same test, measured the same, whose review could not run on the doubted check: nothing disagrees.
      expect(counts({ testProves: ["1"], sameTest: true, doubtedReview: "not_run" })).toBe(true);
    });
    it("one command in one folder is one run where the tests are not named: with two answers it is no separate proof", () => {
      const same: Case = { testProves: ["1"], sameCommand: true };
      expect(counts({ ...same, doubtedReview: "not_run" })).toBe(true);
      expect(counts({ ...same, doubtedReview: false })).toBe(false);
      expect(counts({ ...same, doubtedMeasured: "passed_on_old" })).toBe(false);
      // Another folder, or another command: another run.
      expect(counts({ ...same, sameCommand: "in another folder", doubtedReview: false })).toBe(true);
      expect(counts({ testProves: ["1"], sameCommand: "in another folder", doubtedMeasured: "passed_on_old" })).toBe(true);
      // One run where both name their tests: the names say which are shared.
      const named = (index: number, test: string, passed: boolean) => ({ checkId: `readiness:${index}`, label: "t", granularity: "test", test, ...(passed ? { verdict: "does_not_prove", reason: "passed_on_old" } : { verdict: "proves_change", reason: "assertion_failed_on_old" }) });
      expect(counts({ ...same, proofParts: { items: [named(0, DOUBTED_TEST, true), named(1, GOOD_TEST, false)] } })).toBe(true);
      expect(counts({ ...same, proofParts: { items: [named(0, GOOD_TEST, true), named(1, GOOD_TEST, false)] } })).toBe(false);
      expect(counts({ testProves: ["1"], doubtedReason: "passed_on_old" })).toBe(true);
      expect(counts({ testProves: ["1"], doubtedReason: "assertion_failed_on_old", doubtedReview: false })).toBe(true);
    });
    it("its reviewer read the requirement as another kind than its tag", () => {
      expect(counts({ ...keep, kinds: { doubted: "keep", test: "keep" } })).toBe(true);
      expect(counts({ ...keep, kinds: { doubted: "behaviour", test: "keep" } })).toBe(false);
    });
    it("the test proof does not name it: the proof is about other checks than the recorded ones, and proves nothing", () => {
      expect(counts({ testProves: ["1"], third: { proves: ["1"], doubted: true, unmeasured: true }, doubtedProves: null })).toBe(false);
      expect(counts({ testProves: ["1"], third: { proves: ["1"], doubted: true }, doubtedProves: null })).toBe(true);
    });
  });

  describe("with parts", () => {
    const claims: PlanClaim[] = [{ id: "1", text: "GET /orders/:id/summary returns the order's item count and total.", children: [{ id: "1.1", text: "The summary's itemCount is the sum of the item quantities." }, { id: "1.2", text: "The summary's total is the sum of quantity times price." }] }];
    for (const [weak, shape] of Object.entries(WEAK)) {
      it(`${weak}: a parent it reaches only through its parts follows them`, () => {
        const o: Case = { claims, ...shape, doubtedProves: ["1.1"], doubt: { claimIds: ["1.1"] }, testProves: ["1.1", "1.2"] };
        expect(["1.1", "1.2", "1"].map((id) => counts(o, id))).toEqual([true, true, true]);
      });
      it(`${weak}: a part it still holds keeps the parent from Proven, also one with a reviewed proof of its own`, () => {
        const o: Case = { claims, ...shape, doubtedProves: ["1.1", "1.2"], doubt: { claimIds: ["1.1", "1.2"] }, testProves: ["1.1"], measured: ["1"] };
        expect(["1.1", "1.2", "1"].map((id) => counts(o, id))).toEqual([true, false, false]);
      });
    }
    it("a part held by something else than the doubt keeps the parent, also where the table without the check would not", () => {
      // The check is doubted for 1.1 only; on 1.2 it is an ordinary weak check, and a weak check holds its row.
      const o: Case = { claims, doubtedMeasured: "passed_on_old", doubtedProves: ["1.1", "1.2"], doubt: { claimIds: ["1.1"] }, testProves: ["1", "1.1", "1.2"] };
      expect(["1.1", "1.2", "1"].map((id) => counts({ ...o, doubtedProves: null }, id))).toEqual([true, true, true]);
      expect(["1.1", "1.2", "1"].map((id) => counts(o, id))).toEqual([true, false, false]);
    });
    it("a detail left out of the parent's decision says so on its row, as it does without the check", () => {
      const detail: PlanClaim[] = [{ id: "1", text: "GET /orders/:id/summary returns the order's total.", children: [{ id: "1.1", text: "sumLines is defined in src/orders.js and exported next to total." }] }];
      const o: Case = { claims: detail, doubtedMeasured: "passed_on_old", doubtedScript: true, doubtedProves: ["1"], doubt: { claimIds: ["1"] }, measured: ["1"] };
      const plain = rowOf({ ...o, doubtedProves: null }, "1.1");
      expect(plain.implementationDetail).toBe(true);
      expect(counts(o)).toBe(true);
      expect(rowOf(o, "1.1")).toEqual(plain);
    });
  });
});

describe("every reason a doubted check's measurement can carry", () => {
  const HOLDS: readonly TestProofReason[] = ["not_passed_on_new", "hidden_environment_in_work_tree"];
  const SHOWS_CHANGE: readonly TestProofReason[] = ["assertion_failed_on_old", "failed_on_old", "needs_change_to_load", "unrecognized_failure_on_old", "old_code_does_not_build"];
  const kept: Case = { claims: [{ id: "1", text: "The order summary keeps working as it does now.", kind: "keep" }], testProves: ["1"], predicts: { doubted: "pass", test: "pass" }, testMeasured: "passed_on_old", kinds: { test: "keep" }, doubtedReview: false };
  for (const reason of TestProofReasonSchema.options) {
    const holds = HOLDS.includes(reason);
    it(`${reason}: ${holds ? "nothing is set aside" : "set aside beside a separate proof"}`, () => {
      for (const separate of [{ measured: ["1"] }, { testProves: ["1"] }, { signedIn: ["1"] }] as const) {
        const row = rowOf({ doubtedReason: reason, ...separate });
        expect(rowCountsAsProven(row), JSON.stringify(separate)).toBe(!holds);
        expect(row.evidence.some((item) => item.doubtSetAside === true)).toBe(!holds);
      }
      // One of two doubted checks that did not pass on the new code keeps the other's doubt too.
      expect(counts({ doubtedReason: reason, measured: ["1"], third: { proves: ["1"], doubted: true } })).toBe(!holds);
      expect(counts({ ...kept, doubtedReason: reason }), "beside a proof that behaviour is unchanged").toBe(!holds && !SHOWS_CHANGE.includes(reason));
    });
  }
});

describe("a doubted check whose own review is still to be asked", () => {
  const deps = { store: new MemoryDocumentStore(), now: () => new Date(now) } as never;
  for (const [name, o] of Object.entries({ "a measured page change": { measured: ["1"] }, "a separate test": { testProves: ["1"] }, "a signed-in measure": { signedIn: ["1"] } } as Readonly<Record<string, Case>>)) {
    it(`beside ${name}: being reviewed and asked for; the end of the reviews decides it`, async () => {
      const owed: Case = { ...o, doubtedReview: "missing" };
      const { workflow, proof, files } = worldOf(owed);
      expect(rowOf(owed).ruleVerdict).toMatchObject({ kind: "test", reason: "review_not_asked" });
      expect(counts(owed)).toBe(false);
      expect(new Set(owedTestReviewIdsOf(proof, workflow, files, undefined))).toEqual(new Set(["1"]));
      expect(testReviewHeldOf(workflow, proof, files)).toEqual(["1"]);
      // Never answered: the sweep's end keeps "gave up" under the keys still owed, and the rule decides with it.
      const workspace = { pk: `W#${name}`, sk: "W" };
      const digest = workflow.candidate!.digest;
      await ensureRow(deps, workspace, digest, [...proof.testRules!.testSources]);
      expect(await endHeldTestReviews(deps, workspace, workflow, { ...proof, testRules: { ...proof.testRules!, reviews: {} } }, files)).toBeGreaterThan(0);
      const ended = await readKeptTestRules(deps, workspace, digest, PROOF_RULES_VERSION);
      expect(ended!.reviews[testReviewKeyForRequirement("proposed-1", "1")]).toMatchObject({ ran: false });
      const after = withTestRules(proof, { ...proof.testRules!, reviews: { ...proof.testRules!.reviews, [testReviewKeyForRequirement("proposed-1", "1")]: ended!.reviews[testReviewKeyForRequirement("proposed-1", "1")]! } });
      const row = proofParts(workflow, after, files)!.table.rows[0]!;
      expect(rowCountsAsProven(row)).toBe(true);
      expect(testReviewHeldOf(workflow, after, files)).toEqual([]);
      // Answered, for or against it: decided at once.
      for (const doubtedReview of [true, false]) expect(counts({ ...o, doubtedReview })).toBe(true);
    });
  }
  it("a task that has ended says the review could not be made, never that it is waited for", () => {
    expect(rowOf({ measured: ["1"], doubtedReview: "missing", extra: { taskEnded: true } }).ruleVerdict?.reason).toBe("review_not_checked");
  });
  it("behind another doubted check's answer it is still waited for, and only while it can be asked", () => {
    const o: Case = { doubtedReview: "missing", measured: ["1"], third: { proves: ["1"], doubted: true } };
    const refused = (more: Case): Case => { const { proof } = worldOf(more); return { ...more, extra: { testRules: { ...proof.testRules!, reviews: asKeptNow({ ...proof.testRules!.reviews, [testReviewKeyForRequirement("proposed-3", "1")]: review(false) } as Record<string, TestReviewOutcome>) } } }; };
    expect(rowOf(refused(o)).ruleVerdict?.reason).toBe("review_failed");
    expect(counts(refused(o))).toBe(false);
    expect(counts(refused({ ...o, doubtedReview: "not_run" }))).toBe(true);
    // One planned only for a part is asked for there, never for the parent.
    const part: Case = { claims: [{ id: "1", text: "GET /orders/:id/summary returns the order's item count and total.", children: [{ id: "1.1", text: "The summary's itemCount is the sum of the item quantities." }] }], measured: ["1"], testProves: ["1.1"], doubtedProves: ["1.1"], doubt: { claimIds: ["1.1"] }, third: { proves: ["1"], doubted: true } };
    const above = refused(part);
    const reviews = above.extra!.testRules!.reviews as Record<string, TestReviewOutcome>;
    delete reviews[testReviewKeyForRequirement("proposed-1", "1")];
    Object.assign(reviews, asKeptNow({ [testReviewKeyForRequirement("proposed-3", "1.1")]: review(true) }));
    expect(["1.1", "1"].map((id) => counts(above, id))).toEqual([true, true]);
    // One that runs no tests is never asked for.
    expect(counts(refused({ ...o, setupStep: true }))).toBe(true);
    // One that also passed on the old code is weak already: its review is never asked.
    expect(counts({ measured: ["1"], doubtedReview: "missing", doubtedMeasured: "passed_on_old" })).toBe(true);
  });
});

describe("the pull request text, the card and the merge gate read the one row", () => {
  const KEEP: Case = { claims: [{ id: "1", text: "The order summary keeps working as it does now.", kind: "keep" }], testProves: ["1"], predicts: { doubted: "pass", test: "pass" }, testMeasured: "passed_on_old", kinds: { test: "keep" }, doubtedMeasured: "passed_on_old", doubtedReview: false };
  const PARTS: Case = { claims: [{ id: "1", text: "GET /orders/:id/summary returns the order's item count and total.", children: [{ id: "1.1", text: "The summary's itemCount is the sum of the item quantities." }, { id: "1.2", text: "The summary's total is the sum of quantity times price." }] }], testProves: ["1.1", "1.2"], doubtedProves: ["1.1"], doubt: { claimIds: ["1.1"] } };
  const KINDS_OF_ROW: Readonly<Record<string, Case>> = { "a test in the change": { testProves: ["1"] }, "a measured page change": { measured: ["1"] }, "a signed-in measure": { signedIn: ["1"] }, "a requirement to keep": KEEP, "a requirement read from its parts": PARTS };
  type Said = "proven" | "waiting" | "not proven" | "failed";
  const STATES: Readonly<Record<string, readonly [Case, Said]>> = {
    "weak, set aside": [{ doubtedMeasured: "passed_on_old" }, "proven"], "a setup step, set aside": [{ setupStep: true, extra: { checkBaseRuns: {} } }, "proven"],
    "failed on the clean copy": [{ doubtedReason: "not_passed_on_new" }, "not proven"], "failed on the new code": [{ results: { "proposed-1": "FAILED" } }, "failed"],
  };
  for (const [kind, separate] of Object.entries(KINDS_OF_ROW)) {
    for (const [state, [shape, said]] of [...Object.entries(STATES), ...(kind === "a requirement to keep" ? [] : [["its review is owed", [{ doubtedReview: "missing" }, "waiting"]] as const])]) {
      it(`${kind}, the doubted check ${state}: ${said} everywhere`, () => {
        const read = readersOf({ ...separate, ...shape });
        expect(read.text).toEqual(read.rows);
        expect(read.record).toEqual(read.rows);
        expect(read.rows.every(Boolean)).toBe(said === "proven");
        expect(read.card).toBe({ proven: "proven", waiting: "checking", "not proven": separate === PARTS ? "partly" : "could_not_check", failed: "failed" }[said]);
        expect(read.refusal).toBe({ proven: undefined, waiting: "pending", "not proven": "needs_input", failed: "needs_input" }[said]);
        expect(read.inputs === 0).toBe(said === "proven");
        if (said === "waiting") expect(read.all).toContain("Rovara's test is being reviewed");
      });
    }
  }
});

describe("the input without a check", () => {
  it("drops every trace of it and numbers the worker's ids again, so no answer is read for another check", () => {
    const input = {
      plan: { claims: [], checks: { proposed: [DOUBTED, TEST], proves: { "proposed-1": ["1", "2"], "proposed-2": ["2"] }, expectOnBase: { "proposed-1": "pass", "proposed-2": "fail" } }, provesTests: { "1": [DOUBTED_TEST], "2": [DOUBTED_TEST, GOOD_TEST] } },
      checkResults: [{ checkId: "proposed-1" }, { checkId: "proposed-2" }], recordedCheckIds: ["proposed-1", "proposed-2"], checkBaseRuns: { "proposed-1": "failed", "proposed-2": "failed" }, scenarioRows: [], candidateDigest: undefined,
      doubtedCheckIds: ["proposed-1"], doubts: [{ checkId: "proposed-1", text: "t" }],
      testProof: { items: [{ checkId: "readiness:0", test: DOUBTED_TEST }, { checkId: "readiness:1", test: GOOD_TEST }], scriptedReplies: [{ checkId: "readiness:1", taskMade: 1, counted: 1 }], readOnHeadBuild: ["readiness:0", "readiness:1"] },
      realModelRun: { items: [{ checkId: "readiness:0", result: "passed" }, { checkId: "readiness:1", result: "failed" }] },
      testRules: { reviews: { "check:proposed-1": 1, "check:proposed-1#claim:1": 1, "check:proposed-10": 1, "check:proposed-2#claim:2": 1 }, testSources: [{ path: "test/text.test.js", source: "a" }, { path: "test/orders.test.js", source: "b" }], changedSources: [] },
    } as unknown as ProofTableInput;
    const left = withoutChecks(input, new Set(["proposed-1"]));
    expect(left).toMatchObject({
      plan: { checks: { proposed: [TEST], proves: { "proposed-2": ["2"] }, expectOnBase: { "proposed-2": "fail" } }, provesTests: { "2": [GOOD_TEST] } },
      checkResults: [{ checkId: "proposed-2" }], recordedCheckIds: ["proposed-2"], checkBaseRuns: { "proposed-2": "failed" }, doubtedCheckIds: [], doubts: [],
      testProof: { items: [{ checkId: "readiness:0", test: GOOD_TEST }], scriptedReplies: [{ checkId: "readiness:0", taskMade: 1, counted: 1 }], readOnHeadBuild: ["readiness:0"] },
      realModelRun: { items: [{ checkId: "readiness:0", result: "failed" }] }, testRules: { testSources: [{ path: "test/orders.test.js", source: "b" }] },
    });
    expect(Object.keys(left.testRules!.reviews)).toEqual(["check:proposed-10", "check:proposed-2#claim:2"]);
    expect(Object.keys(left.plan.provesTests!)).toEqual(["2"]);
  });
});

describe("a requirement with parts", () => {
  const claims: PlanClaim[] = [{ id: "1", text: "GET /orders/:id/summary returns the order's item count and total.", children: [{ id: "1.1", text: "The summary's itemCount is the sum of the item quantities." }, { id: "1.2", text: "The summary's total is the sum of quantity times price." }] }];
  it("a doubted check that reaches the parent only through its parts follows them", () => {
    const o: Case = { claims, doubtedProves: ["1.1"], doubt: { claimIds: ["1.1"] }, testProves: ["1.1", "1.2"] };
    expect([counts(o, "1.1"), counts(o, "1.2"), counts(o, "1")]).toEqual([true, true, true]);
  });
  it("a part the doubt still holds keeps the parent from Proven, also one with a reviewed proof of its own", () => {
    const held: Case = { claims, doubtedProves: ["1.1"], doubt: { claimIds: ["1.1"] }, testProves: ["1.2"], measured: ["1"], extra: { pageAssertions: [{ id: "pc1.1", before: "fail", after: "pass" }] }, pageCheckOf: "1.1" };
    expect(counts(held, "1.1")).toBe(false);
    expect(counts(held, "1")).toBe(false);
  });
  it("a check planned for the parent itself is not settled by its parts", () => {
    const o: Case = { claims, doubtedProves: ["1", "1.1"], doubt: { claimIds: ["1", "1.1"] }, testProves: ["1.1", "1.2"] };
    expect(counts(o, "1.1")).toBe(true);
    expect(counts(o, "1")).toBe(false);
  });
  it("one part the doubt still holds keeps the parent from Proven", () => {
    const o: Case = { claims, doubtedProves: ["1.1", "1.2"], doubt: { claimIds: ["1.1", "1.2"] }, testProves: ["1.1"] };
    expect(counts(o, "1.1")).toBe(true);
    expect(counts(o, "1.2")).toBe(false);
    expect(counts(o, "1")).toBe(false);
  });
});

describe("property: the doubted check never makes a requirement Proven that is not Proven without it", () => {
  const TREE: PlanClaim[] = [
    { id: "1", text: "GET /orders/:id/summary returns the order's item count and total.", children: [{ id: "1.1", text: "The summary's itemCount is the sum of the item quantities." }, { id: "1.2", text: "The summary's total is the sum of quantity times price." }] },
    { id: "2", text: "GET /orders/999 returns 404 with error not_found." }, { id: "3", text: "The order summary keeps working as it does now." },
  ];
  const IDS = flat(TREE).map((claim) => claim.id);
  const KINDS: readonly (RequirementKind | undefined)[] = [undefined, undefined, "keep", "behaviour", "detail"];
  /** The strict reasons, read from the case alone: the only test linked to the requirement is the doubted check's own, another reading of the requirement's kind, a part the doubt still holds, or that is Proven only without the check, and a requirement shown UNCHANGED that the doubted check says changed. */
  const mustCount = (o: Case, rows: readonly ProofRow[], plain: readonly ProofRow[], id: string): boolean => {
    const row = plain.find((other) => other.claimId === id)!;
    const reviewed = (o.measured?.includes(id) === true && o.measureReview === "agrees") || (o.testProves?.includes(id) === true && typeof o.testReview === "object" && o.testReview[id] === true && row.evidence.some((item) => item.kind === "check" && item.state === "proven"));
    if (!rowCountsAsProven(row) || !reviewed || o.doubtedReview === "missing") return false;
    if (o.testProves?.includes(id) === true && o.links?.[id]?.includes("test") === false) return false;
    const covered = flat(o.claims!).filter((claim) => claim.id === id || claim.id.startsWith(`${id}.`));
    const said = typeof o.doubtedReview === "boolean" ? o.kinds?.doubted : undefined;
    if (covered.some((claim) => claim.kind !== undefined && said !== undefined && said !== claim.kind)) return false;
    const worse = (part: ProofRow): boolean => part.evidence.some((item) => item.notProvenReason === "doubted_by_plan_check") || (rowCountsAsProven(plain.find((other) => other.claimId === part.claimId)!) && !rowCountsAsProven(part));
    if (rows.some((part) => part.claimId.startsWith(`${id}.`) && worse(part))) return false;
    const keeps = row.ruleVerdict?.reason.startsWith("test_unchanged") === true || covered[0]!.kind === "keep" || covered[0]!.text.includes("keeps working");
    return !(keeps && (o.predicts?.doubted === "fail" || o.doubtedMeasured === "failed_on_old"));
  };
  it("over 4,000 random mixes of proofs, links, predictions, kinds, reviews, doubts and parts, the doubted check weak or not", () => {
    let proven = 0;
    let weakProven = 0;
    let owed = 0;
    let aside = 0;
    let seed = 20_261_227;
    const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
    const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
    const some = (chance: number) => IDS.filter(() => random() < chance);
    const tagged = (claims: readonly PlanClaim[]): PlanClaim[] => claims.map((claim) => { const kind = pick(KINDS); return { ...claim, ...(kind === undefined ? {} : { kind }), ...(claim.children === undefined ? {} : { children: tagged(claim.children) }) }; });
    for (let round = 0; round < 4_000; round += 1) {
      const doubtedProves = some(0.7);
      const testProves = random() < 0.8 ? some(0.7) : undefined;
      const measured = random() < 0.5 ? some(0.4) : [];
      const [doubtedKind, testKind] = [pick(KINDS), pick(KINDS)];
      const common: Case = {
        claims: tagged(TREE), measureReview: pick(["agrees", "agrees", "none"] as const), testReview: Object.fromEntries(IDS.map((id) => [id, pick([true, true, true, false, undefined])])),
        testMeasured: pick(["failed_on_old", "passed_on_old"] as const), doubtedMeasured: pick(["failed_on_old", "passed_on_old", "not_loaded"] as const), doubtedReview: pick([true, true, false, "missing", "not_run"] as const), predicts: { doubted: pick(["pass", "fail"] as const), test: pick(["pass", "fail", "none"] as const) },
        kinds: { ...(doubtedKind === undefined ? {} : { doubted: doubtedKind }), ...(testKind === undefined ? {} : { test: testKind }) },
        ...(testProves === undefined ? {} : { testProves }), ...(measured.length === 0 ? {} : { measured }),
        ...(random() < 0.5 ? {} : { links: Object.fromEntries(IDS.map((id) => [id, [...(doubtedProves.includes(id) && random() < 0.8 ? ["doubted" as const] : []), ...(testProves?.includes(id) === true && random() < 0.6 ? ["test" as const] : [])]])) }),
      };
      const doubt = random() < 0.6 && doubtedProves.length > 0 ? { claimIds: doubtedProves } : { claimIds: undefined, type: undefined };
      const plain = rowsOf({ ...common, doubtedProves: null });
      const rows = rowsOf({ ...common, doubtedProves, doubt });
      const weak = common.doubtedMeasured !== "failed_on_old" || common.doubtedReview !== true;
      for (const row of rows) {
        if (!row.evidence.some((item) => item.label.includes(DOUBTED.label))) continue;
        if (row.evidence.some((item) => item.doubtSetAside === true)) aside += 1;
        const about = JSON.stringify({ round, row: row.claimId, doubtedProves, doubt, common });
        // The other way round: where the plan without the doubted check proves the row by a reviewed proof of its own, and no strict reason holds it, the row IS Proven.
        if (mustCount(common, rows, plain, row.claimId)) { owed += 1; expect(rowCountsAsProven(row), about).toBe(true); }
        if (!rowCountsAsProven(row)) continue;
        proven += 1;
        if (weak) weakProven += 1;
        expect(rowCountsAsProven(plain.find((other) => other.claimId === row.claimId)!), about).toBe(true);
        // Never better than a part the doubt still holds.
        expect(rows.some((part) => part.claimId.startsWith(`${row.claimId}.`) && part.evidence.some((item) => item.notProvenReason === "doubted_by_plan_check")), about).toBe(false);
      }
    }
    expect(proven).toBeGreaterThan(50);
    expect(aside).toBeGreaterThan(50);
    expect(weakProven).toBeGreaterThan(50);
    expect(owed).toBeGreaterThan(50);
  }, 240_000);

  // The constraint itself, over mixes with what the first property has none of: proofs that miss a check's item, a check that failed on the clean copy, two checks running one command, setup steps, signed-in measures and a second doubted check.
  // A row no doubted check reaches is not this rule's: a proof that misses any check's item, doubted or not, is ignored whole there, as before it.
  it("directly: a row a doubted check reaches is Proven only if the table with EVERY doubted check removed proves it", () => {
    let seed = 7_122_026;
    const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
    const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
    const some = (chance: number) => IDS.filter(() => random() < chance);
    const seen: Record<string, { proven: number; not: number }> = {};
    for (let round = 0; round < 4_000; round += 1) {
      const claims: PlanClaim[] = TREE.map((claim) => (claim.id === "3" && random() < 0.5 ? { ...claim, kind: "keep" } : claim));
      const doubtedProves = some(0.7);
      const testProves = random() < 0.7 ? some(0.7) : undefined;
      const thirdProves = some(0.4);
      const setupStep = random() < 0.15;
      const sameCommand = !setupStep && testProves !== undefined && random() < 0.2;
      const doubtedReason = setupStep || sameCommand || random() < 0.4 ? undefined : random() < 0.2 ? null : pick(TestProofReasonSchema.options);
      const measured = some(0.3);
      const signedIn = some(0.3);
      const third = random() < 0.5 && thirdProves.length > 0 ? { proves: thirdProves, doubted: random() < 0.6, unmeasured: random() < 0.15 } : undefined;
      const common: Case = {
        claims, ...(testProves === undefined ? {} : { testProves }), ...(measured.length === 0 ? {} : { measured }), ...(signedIn.length === 0 ? {} : { signedIn }), ...(sameCommand ? { sameCommand } : {}), ...(setupStep ? { setupStep } : {}),
        testReview: Object.fromEntries(IDS.map((id) => [id, pick([true, true, true, true, false, undefined])])), testMeasured: pick(["failed_on_old", "failed_on_old", "passed_on_old"] as const), doubtedMeasured: pick(["failed_on_old", "passed_on_old", "not_loaded", "new_code_missing"] as const),
        ...(doubtedReason === undefined ? {} : { doubtedReason }), doubtedReview: pick([true, true, false, "missing", "not_run"] as const), predicts: { doubted: pick(["pass", "fail"] as const), test: pick(["pass", "fail", "none"] as const) },
      };
      const doubt = random() < 0.6 && doubtedProves.length > 0 ? { claimIds: doubtedProves } : { claimIds: undefined, type: undefined };
      const plain = rowsOf({ ...common, doubtedProves: null, ...(third === undefined || third.doubted ? {} : { third }) });
      const about = JSON.stringify({ round, common, doubtedProves, doubt, third });
      for (const row of rowsOf({ ...common, doubtedProves, doubt, ...(third === undefined ? {} : { third }) })) {
        const proven = rowCountsAsProven(row);
        const reached = row.evidence.some((item) => item.label.includes(DOUBTED.label));
        const missing = doubtedReason === null || (third?.unmeasured === true);
        const withDoubted = reached || (third?.doubted === true && row.evidence.some((item) => item.label.includes(THIRD.label)));
        for (const [name, there] of Object.entries({ missing: withDoubted && missing, notPassed: reached && doubtedReason === "not_passed_on_new", sameCommand: reached && sameCommand, setupStep: reached && setupStep, signedIn: withDoubted && signedIn.includes(row.claimId), two: reached && row.evidence.some((item) => item.label.includes(THIRD.label)) })) {
          if (there) { seen[name] ??= { proven: 0, not: 0 }; seen[name][proven ? "proven" : "not"] += 1; }
        }
        if (!proven || !withDoubted) continue;
        expect(rowCountsAsProven(plain.find((other) => other.claimId === row.claimId)!), `${row.claimId} ${about}`).toBe(true);
        // Never beside a doubted check whose result on the new code is a failure, or cannot be read.
        expect(missing || (reached && doubtedReason === "not_passed_on_new"), `${row.claimId} ${about}`).toBe(false);
      }
    }
    // Not empty: each kind of mix was there, and those that may be Proven were.
    for (const name of ["missing", "notPassed", "sameCommand", "setupStep", "signedIn", "two"]) expect(seen[name]!.not, name).toBeGreaterThan(50);
    for (const name of ["sameCommand", "setupStep", "signedIn", "two"]) expect(seen[name]!.proven, name).toBeGreaterThan(50);
  }, 240_000);
});

// ---- W5 (live, 2026-12-27): "Existing pricing tests pass" ran two cases of a file the change did not touch, and its review passed on the new file only a doubted check runs. Through the real asker and the real table.

/** The line that tests the requirement: it is in the doubted (or other) check's file alone. */
const GOLD = "assert.equal(price(gold).total, 9500)";
const GOLD_FILE = { path: "test/text.test.js", status: "added", patch: `@@ -0,0 +1 @@\n+test("summary", () => { ${GOLD}; });` };
const OTHER_FILE = { path: "test/orders.test.js", status: "added", patch: '@@ -0,0 +1 @@\n+test("summary", () => { assert.equal(round(1.4), 1); });' };
const PRICES: PlanClaim[] = [{ id: "1", kind: "keep", text: "Pricing an order gives the same amounts as before.", children: [{ id: "1.1", kind: "keep", text: "Loyalty discounts give the same results." }] }];
interface Data { requirements: Array<{ id: string }>; testDiff: string; otherTestDiff?: string; testFiles?: unknown; results: { keptTests?: string[] } }
const dataOf = (prompt: string): Data => { const lines = prompt.split("\n"); return JSON.parse(lines[lines.findIndex((line) => line.startsWith("--- BEGIN UNTRUSTED DATA")) + 1]!) as Data; };
/** Runs the real reviews with a reviewer that says a requirement is tested only where the check's OWN test diff tests it (whatever the other files hold), then reads the table with what was kept. */
async function askedOf(o: Case, patched: ReadonlyArray<{ path: string; status: string; patch: string }>, stored?: Record<string, TestReviewOutcome>, over = false) {
  const { workflow, proof } = worldOf(o);
  const files = { files: [{ repository: "app", path: "src/orders.js", added: 6, removed: 1 }, ...patched.map(({ path }) => ({ repository: "app", path, added: 1, removed: 0 }))], complete: true };
  const plan = { ...proof.plan!, ...(o.links === undefined ? { provesTests: undefined } : {}) } as PlanDocument;
  const unasked = { ...proof, plan, testRules: undefined } as ProofContext;
  const store = new MemoryDocumentStore();
  const prompts: string[] = [];
  const deps = {
    store, companyId: ORG, now: () => new Date(now), log: () => undefined, installModel: async () => ({ provider: "test", modelId: "reviewer" }), codeHosts: {}, projects: { revision: async () => undefined }, tierReviewMeter: async () => true,
    tierReviewCall: async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt);
      const { testDiff } = dataOf(prompt);
      return replyForEach({ checks: { pass: testDiff.includes(GOLD), reason: "r" }, failsForRightReason: { pass: true, reason: "r" }, real: { pass: true, reason: "r" }, kind: (o.claims ?? [])[0]?.kind === "keep" ? "keep" : "behaviour", members: [], conditions: [] })(prompt);
    },
  } as never;
  const task = { taskId: workflow.taskId, workspaceId: "ws-1", project: "app", startingRevision: 1 } as never;
  const run = () => runTestReviews(deps, task, { workflow, proof: unasked, read: files, files: patched });
  const { workspaceKey } = await workspaceKeys(deps, "ws-1");
  if (stored !== undefined) await keepReview(deps, workspaceKey, workflow.candidate!.digest, { answers: Object.entries(stored).map(([key, outcome]) => ({ key, outcome, attempts: 1, asked: requirementTextDigest(flat(plan.claims).find((claim) => key.endsWith(`#claim:${claim.id}`))!.text) })), testSources: testSourcesOf(patched) });
  // `over`: the task ended, so what is still held gets its final word in place of a review.
  await (over ? endHeldTestReviews(deps, workspaceKey, workflow, { ...unasked, testRules: await readKeptTestRules(deps, workspaceKey, workflow.candidate!.digest) }, files) : run());
  const testRules = await readKeptTestRules(deps, workspaceKey, workflow.candidate!.digest);
  const read: Case = { ...o, changedFiles: files, extra: { ...o.extra, plan, testRules } };
  return { prompts, testRules: testRules!, read, run, row: (id = "1") => rowOf(read, id), counts: (id = "1") => counts(read, id) };
}
const perTest = (checkId: string, test: string, old: boolean) => ({ checkId, label: "t", granularity: "test", test, verdict: old ? "does_not_prove" : "proves_change", reason: old ? "passed_on_old" : "assertion_failed_on_old" });
const wholeCheck = (checkId: string, old: boolean) => ({ ...perTest(checkId, "", old), granularity: "check", test: undefined });
const KEPT_RUN = { checkId: "readiness:1", command: "check", after: "passed", exitCode: 0, tests: "read", keptPassed: ["test/orders.test.js::order summary"], keptPassedCount: 1, controlPassedCount: 1, headPassedCount: 1, controlFailed: [], controlFailedCount: 0, regressedCount: 0 };
const W5: Case = { claims: PRICES, testProves: ["1", "1.1"], testMeasured: "passed_on_old", doubtedMeasured: "passed_on_old", predicts: { doubted: "pass", test: "pass" }, proofParts: { items: [perTest("readiness:0", DOUBTED_TEST, true), wholeCheck("readiness:1", true)] } };

describe("a check's review is shown that check's own tests (W5)", () => {
  const everyReader = (o: Case) => { const read = readersOf(o); expect(read.text).toEqual(read.rows); expect(read.record).toEqual(read.rows); expect(read.inputs === 0).toBe(read.rows.every(Boolean)); expect(read.refusal === undefined).toBe(read.rows.every(Boolean)); return read; };
  for (const [name, more] of Object.entries({ "with kept tests": { proofParts: { ...W5.proofParts, controlRuns: [KEPT_RUN] } }, "with none": {} })) {
    it(`the two-case check ${name} is not Proven on the doubted check's file, and is Proven again once a person trusted that check`, async () => {
      const asked = await askedOf({ ...W5, ...more }, [GOLD_FILE]);
      expect([asked.counts("1"), asked.counts("1.1")]).toEqual([false, false]);
      expect(everyReader(asked.read).rows).toEqual([false, false]);
      const own = asked.prompts.map(dataOf).filter((data) => data.testDiff === "");
      expect(own).toHaveLength(name === "with none" ? 0 : 1);
      for (const data of own) { expect(data.results.keptTests).toEqual(KEPT_RUN.keptPassed); expect(JSON.stringify(data)).not.toContain("9500"); }
      const trusted = await askedOf({ ...W5, ...more, doubt: null }, [GOLD_FILE]);
      expect([trusted.counts("1"), trusted.counts("1.1")]).toEqual([true, true]);
      expect(everyReader(trusted.read).rows).toEqual([true, true]);
    });
  }
  it("an answer given before reviews were scoped is not read for a check that did not run every changed test file, and is asked again", async () => {
    const reviews = Object.fromEntries(["proposed-1", "proposed-2"].flatMap((checkId) => ["1", "1.1"].map((id) => [testReviewKeyForRequirement(checkId, id), review(true, undefined, "keep")])));
    const testSources = testSourcesOf([GOLD_FILE]);
    const old: Case = { ...W5, extra: { testRules: { reviews, testSources } } };
    for (const id of ["1", "1.1"]) expect(rowOf(old, id).ruleVerdict, id).toMatchObject({ reason: "review_not_asked" });
    expect(everyReader(old).rows).toEqual([false, false]);
    // Kept as given on the check's own files, the same answers count: the case is not empty.
    expect(counts({ ...old, extra: { testRules: { reviews: asKeptNow(reviews), testSources } } })).toBe(true);
    // An old answer of the check that did run them all still counts.
    expect(counts({ doubtedProves: null, testProves: ["1"], extra: { testRules: { reviews: { [testReviewKeyForRequirement("proposed-2", "1")]: review(true) }, testSources: testSourcesOf([OTHER_FILE]) } } })).toBe(true);
    // In the store: an open task asks only for the answers that no longer count, once, and keeps them marked.
    const again = await askedOf(W5, [GOLD_FILE], reviews);
    expect(again.prompts).toHaveLength(0);
    // Nothing to read now: no call, and the older answer is left as it was given (a rollback reads it as it did), but it does not count.
    expect(again.testRules.reviews[testReviewKeyForRequirement("proposed-2", "1")]).toEqual(review(true, undefined, "keep"));
    expect(again.row("1").ruleVerdict).toMatchObject({ result: "could_not_check", reason: "review_not_checked" });
    expect(again.counts("1")).toBe(false);
    expect(again.testRules.reviews[testReviewKeyForRequirement("proposed-1", "1")]).toMatchObject({ ran: true });
    const kept = await askedOf({ ...W5, proofParts: { ...W5.proofParts, controlRuns: [KEPT_RUN] } }, [GOLD_FILE], reviews);
    expect(kept.prompts).toHaveLength(1);
    expect(kept.testRules.reviews[testReviewKeyForRequirement("proposed-2", "1")]).toMatchObject({ ran: true, scoped: true });
    expect(kept.counts("1")).toBe(false);
    // An ended task: no call, and "couldn't check".
    const ended = await askedOf(W5, [GOLD_FILE], reviews, true);
    expect(ended.prompts).toHaveLength(0);
    expect(ended.testRules.reviews[testReviewKeyForRequirement("proposed-2", "1")]).toEqual(review(true, undefined, "keep"));
    expect(ended.testRules.reviews[testReviewKeyForRequirement("proposed-1", "1")]).toMatchObject({ ran: true });
    expect(ended.row("1").ruleVerdict).toMatchObject({ result: "could_not_check" });
    // A run of the whole suite was shown the doubted check's file too, so its old answer does not count either.
    const suiteOf = (doubt: null | undefined) => { const o: Case = { testProves: ["1"], ...(doubt === null ? { doubt } : {}) }; const { proof } = worldOf(o); const plan = { ...proof.plan!, provesTests: undefined, checks: { ...proof.plan!.checks!, proposed: proof.plan!.checks!.proposed.map((check) => (check.id === "proposed-2" ? { ...check, command: { ...check.command, executable: "npm", args: ["test"] } } : check)) } } as PlanDocument; return rowOf({ ...o, extra: { plan, testRules: { reviews: Object.fromEntries(["proposed-1", "proposed-2"].map((id) => [testReviewKeyForRequirement(id, "1"), review(true)])), testSources: testSourcesOf([GOLD_FILE]) } }, proofParts: { items: [perTest("readiness:0", DOUBTED_TEST, false), wholeCheck("readiness:1", false)] } }); };
    expect(rowCountsAsProven(suiteOf(null))).toBe(true);
    expect(rowCountsAsProven(suiteOf(undefined))).toBe(false);
    // In a change in several repositories the row's test text does not say whose file it is: no unmarked answer counts, a marked one does.
    const { workflow, proof } = worldOf({ doubtedProves: null, testProves: ["1"] });
    const key = testReviewKeyForRequirement("proposed-2", "1");
    const row = (kept: Record<string, TestReviewOutcome>) => ({ rules: { reviews: kept, testSources: testSourcesOf([OTHER_FILE]), changedSources: [] }, attempts: { [key]: 1 } }) as unknown as NonNullable<Parameters<typeof rowThatCounts>[0]>;
    const several = { ...workflow, candidate: createCandidateManifest(["app", "api"].map((repositoryId) => ({ repositoryId, commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }))) };
    const left = (kept: Record<string, TestReviewOutcome>, of: typeof workflow) => Object.keys(rowThatCounts(row(kept), proof, of)!.rules.reviews);
    expect(left({ [key]: review(true) }, workflow)).toEqual([key]);
    expect(left({ [key]: review(true) }, several)).toEqual([]);
    expect(left(asKeptNow({ [key]: review(true) }), several)).toEqual([key]);
    // The mark never reaches the row or the record (its schema is strict).
    const marked = rowOf({ testProves: ["1"] });
    expect(JSON.stringify(marked.ruleVerdict)).not.toContain("scoped");
  });
  const CHANGED: PlanClaim[] = [{ id: "1", text: "Gold loyalty gives five percent off." }, { id: "2", text: "An unknown region has no tax." }];
  const BOTH = [perTest("readiness:0", DOUBTED_TEST, false), perTest("readiness:1", GOOD_TEST, false)];
  /** A requirement to keep, its check naming only an existing test by path, beside another requirement's check of the new file. */
  const KEEP_BESIDE: Case = { claims: [{ ...PRICES[0]!, children: [] }, CHANGED[1]!], doubt: null, doubtedProves: ["2"], testProves: ["1"], testMeasured: "passed_on_old", predicts: { doubted: "fail", test: "pass" }, proofParts: { items: [perTest("readiness:0", DOUBTED_TEST, false), wholeCheck("readiness:1", true)] } };
  const table: Record<string, [Case, ReadonlyArray<typeof GOLD_FILE>]> = {
    "to keep, no doubt, per test": [{ ...KEEP_BESIDE, proofParts: { items: [perTest("readiness:0", DOUBTED_TEST, false), perTest("readiness:1", "test/orders.test.js::order summary", true)] } }, [GOLD_FILE]],
    "to keep, the other check doubted": [{ ...KEEP_BESIDE, doubt: {}, doubtedProves: ["1", "2"] }, [GOLD_FILE]],
    "changed, no doubt, read as a whole": [{ claims: CHANGED, doubt: null, doubtedProves: ["2"], testProves: ["1"], proofParts: { items: [perTest("readiness:0", DOUBTED_TEST, false), wholeCheck("readiness:1", false)] } }, [GOLD_FILE]],
    "changed, no doubt, per test": [{ claims: CHANGED, doubt: null, doubtedProves: ["2"], testProves: ["1"], proofParts: { items: BOTH } }, [GOLD_FILE, OTHER_FILE]],
    "changed, doubted, per test": [{ claims: [CHANGED[0]!], testProves: ["1"], proofParts: { items: BOTH } }, [GOLD_FILE, OTHER_FILE]],
  };
  for (const [name, [o, files]] of Object.entries(table)) {
    it(`${name}: another check's file proves nothing for it, and no reader says so`, async () => {
      const asked = await askedOf(o, files);
      expect(asked.counts("1")).toBe(false);
      everyReader(asked.read);
      // The check that ran the file is still shown it as its own, and only that one: another is shown it as counting against only, and never a doubted check's.
      const shown = asked.prompts.map(dataOf).filter((data) => JSON.stringify({ ...data, otherTestDiff: "" }).includes("9500"));
      expect(shown.length).toBeGreaterThan(0);
      for (const data of shown) expect(data.testDiff).toContain("test/text.test.js");
      const byTest = asked.prompts.map(dataOf).filter((data) => data.testDiff.includes("round(1.4)"));
      for (const data of byTest) { expect(data.testDiff).not.toContain("9500"); expect(data.otherTestDiff?.includes("9500") ?? false).toBe(o.doubt === null); }
    });
  }
  it("a requirement to keep whose check names an existing test is reviewed on the whole change, as it always was, where no check is doubted", async () => {
    const asked = await askedOf(KEEP_BESIDE, [GOLD_FILE]);
    expect(asked.prompts.map(dataOf).every((data) => data.testDiff.includes("9500"))).toBe(true);
    expect(asked.counts("1")).toBe(true);
    everyReader(asked.read);
  });
  it("nothing to read: no call, nothing kept, and the row says so; a better reading of the same code is then asked", async () => {
    const o = W5;
    const asked = await askedOf(o, [GOLD_FILE]);
    const key = testReviewKeyForRequirement("proposed-2", "1");
    expect(asked.testRules.reviews[key]).toBeUndefined();
    expect(asked.row("1").ruleVerdict).toMatchObject({ result: "could_not_check", reason: "review_not_checked" });
    const { workflow, proof } = worldOf(o);
    const files = { files: [{ repository: "app", path: GOLD_FILE.path, added: 1, removed: 0 }], complete: true } as never;
    const row = { rules: { ...asked.testRules, reviews: {} }, attempts: {} } as never;
    const plan = { ...proof.plan!, provesTests: undefined } as unknown as PlanDocument;
    // Not owed, so the card is not held for it; owed again once a person trusted the doubted check.
    expect(owedTestReviewIdsOf({ ...proof, plan }, workflow, files, row)).not.toContain("1");
    const trusted = worldOf({ ...o, doubt: null });
    expect(owedTestReviewIdsOf({ ...trusted.proof, plan }, trusted.workflow, files, row)).toContain("1");
  });
  // F2 (2026-12-28): a check with nothing to review does not cancel another undoubted check's own reviewed test, and is not asked.
  describe("a check with nothing to review beside one with a test of its own", () => {
    const NEW_FILE = { ...OTHER_FILE, patch: `@@ -0,0 +1 @@\n+test("summary", () => { ${GOLD}; });` };
    const checks = (o: Case, commands: Record<string, { cwd?: string; run: string }>): Case => { const { proof } = worldOf(o); const checksOf = proof.plan!.checks!; return { ...o, extra: { plan: { ...proof.plan!, provesTests: undefined, checks: { ...checksOf, proposed: checksOf.proposed.map((check) => { const set = commands[check.id]; const [executable, ...args] = (set?.run ?? "").split(" "); return set === undefined ? check : { ...check, command: { ...check.command, cwd: set.cwd ?? "repo/app", executable: executable!, args } }; }) } } } }; };
    const KEEP: PlanClaim[] = [{ id: "1", kind: "keep", text: "Pricing an order gives the same amounts as before." }];
    const both = { items: [wholeCheck("readiness:0", true), wholeCheck("readiness:1", true), wholeCheck("readiness:2", true)] };
    const pair: Case = { claims: KEEP, testProves: ["1"], testMeasured: "passed_on_old", doubtedMeasured: "passed_on_old", predicts: { doubted: "pass", test: "pass" } };
    const base: Case = { ...pair, third: { proves: ["1"] }, proofParts: both };
    const alone = { items: both.items.slice(0, 2) };
    const cases: Record<string, [Case, string]> = {
      "an unreadable doubted check, the check that names the new test, and the suite": [checks(base, { "proposed-1": { run: "npm run e2e" }, "proposed-2": { run: "node --test test/orders.test.js" }, "proposed-3": { run: "npm test" } }), "proposed-3"],
      "the same with the doubt on another requirement": [checks({ ...base, claims: [...KEEP, { id: "2", kind: "keep", text: "The report page keeps its columns." }], doubtedProves: ["2"] }, { "proposed-1": { run: "npm run e2e" }, "proposed-2": { run: "node --test test/orders.test.js" }, "proposed-3": { run: "npm test" } }), "proposed-3"],
      "no doubt, and the suite of another folder": [checks({ ...pair, doubt: null, proofParts: alone }, { "proposed-1": { run: "npm test", cwd: "repo/app/api" }, "proposed-2": { run: "node --test test/orders.test.js" } }), "proposed-1"],
    };
    it.each(Object.entries(cases))("%s: Proven, and never asked", async (_, [o, left]) => {
      const asked = await askedOf(o, [NEW_FILE]);
      expect(asked.counts("1")).toBe(true);
      expect(everyReader(asked.read).rows[0]).toBe(true);
      expect(Object.keys(asked.testRules.reviews)).toContain(testReviewKeyForRequirement("proposed-2", "1"));
      expect(asked.testRules.reviews[testReviewKeyForRequirement(left, "1")]).toBeUndefined();
      const calls = asked.prompts.length;
      await asked.run();
      expect(asked.prompts).toHaveLength(calls);
      // It must have passed as a run, and the other check's test must pass its review.
      expect(counts({ ...asked.read, results: { [left]: "FAILED" } }, "1")).toBe(false);
      expect((await askedOf(o, [OTHER_FILE])).counts("1")).toBe(false);
      // An answer kept for it counts, whatever it says.
      for (const outcome of [review(false, undefined, "keep"), { ran: false as const, failure: "malformed" }]) expect((await askedOf(o, [NEW_FILE], { [testReviewKeyForRequirement(left, "1")]: asKeptNow({ k: outcome })["k"]! })).counts("1")).toBe(false);
    });
    it("two doubted checks this code cannot read, each with nothing to review, are not waited for, so the separate proof stands", async () => {
      const o = checks({ ...base, third: { proves: ["1"], doubted: true } }, { "proposed-1": { run: "npm run e2e" }, "proposed-2": { run: "node --test test/orders.test.js" }, "proposed-3": { run: "npm run spec" } });
      const asked = await askedOf(o, [NEW_FILE]);
      expect(asked.counts("1")).toBe(true);
      expect(Object.keys(asked.testRules.reviews)).toEqual([testReviewKeyForRequirement("proposed-2", "1")]);
      expect((await askedOf(o, [OTHER_FILE])).counts("1")).toBe(false);
      // One with kept tests of its own to show the reviewer is still waited for, until it has its answer.
      const kept: Case = { ...o, proofParts: { ...both, controlRuns: [{ ...KEPT_RUN, checkId: "readiness:0" }] } };
      const waits = await askedOf(kept, [NEW_FILE]);
      expect(waits.counts("1")).toBe(false);
      const answered = { ...waits.testRules, reviews: { ...waits.testRules.reviews, ...asKeptNow({ [testReviewKeyForRequirement("proposed-1", "1")]: review(true, undefined, "keep") }) } };
      expect(counts({ ...waits.read, extra: { ...waits.read.extra, testRules: answered } }, "1")).toBe(true);
    });
    it("a pytest run told to leave the new test out", async () => {
      const file = { ...NEW_FILE, path: "tests/test_new.py" };
      const o = checks({ ...pair, doubt: null, proofParts: alone }, { "proposed-1": { run: "pytest --ignore=tests/test_new.py" }, "proposed-2": { run: "pytest tests/test_new.py" } });
      const asked = await askedOf(o, [file]);
      expect(asked.counts("1")).toBe(true);
      expect(asked.prompts).toHaveLength(1);
      expect(Object.keys(asked.testRules.reviews)).toEqual([testReviewKeyForRequirement("proposed-2", "1")]);
    });
  });
  it("a check to be judged on kept tests is still waited for, and the end of the reviews gives it its last word", async () => {
    const o: Case = { ...W5, proofParts: { ...W5.proofParts, controlRuns: [KEPT_RUN] } };
    const reviews = Object.fromEntries(["proposed-1", "proposed-2"].flatMap((checkId) => ["1", "1.1"].map((id) => [testReviewKeyForRequirement(checkId, id), review(true, undefined, "keep")])));
    const ended = await askedOf(o, [GOLD_FILE], reviews, true);
    expect(ended.testRules.reviews[testReviewKeyForRequirement("proposed-2", "1")]).toEqual({ ran: false, failure: "gave_up" });
    expect(ended.testRules.reviews[testReviewKeyForRequirement("proposed-1", "1")]).toMatchObject({ ran: true });
    const none = { ...ended.read, extra: { ...ended.read.extra, testRules: { ...ended.testRules, reviews: {} } } };
    expect(rowOf(none, "1").ruleVerdict).toMatchObject({ reason: "review_not_asked" });
    // Beside it, the same with no kept test: nothing to wait for.
    expect(rowOf({ ...none, proofParts: W5.proofParts! }, "1").ruleVerdict).toMatchObject({ reason: "review_not_checked" });
    // With no test text at all nothing can be told apart, so every review is still to be asked.
    expect(rowOf({ ...none, proofParts: W5.proofParts!, extra: { ...none.extra, testRules: { reviews: {}, testSources: [] } } }, "1").ruleVerdict).toMatchObject({ reason: "review_not_asked" });
  });
  it("a test file with nothing to show leaves an older answer that ran as it was given, and that answer does not count", async () => {
    const key = testReviewKeyForRequirement("proposed-2", "1");
    const blank = { path: "test/orders.test.js", status: "modified", patch: "" };
    const o: Case = { ...W5, proofParts: { items: [perTest("readiness:0", DOUBTED_TEST, true), perTest("readiness:1", "test/orders.test.js::order summary", true)] } };
    const asked = await askedOf(o, [GOLD_FILE, blank], { [key]: review(true, undefined, "keep") });
    // The one call is the doubted check's own.
    expect(asked.prompts.map((prompt) => dataOf(prompt).testDiff.includes("9500"))).toEqual([true]);
    expect(asked.testRules.reviews[key]).toEqual(review(true, undefined, "keep"));
    expect(asked.counts("1")).toBe(false);
    // With no older answer it is kept as it always was: there is nothing to read.
    expect((await askedOf(o, [GOLD_FILE, blank])).testRules.reviews[key]).toEqual({ ran: false, failure: "empty" });
  });
  it("new files of undoubted checks are left out before they make a review too large to ask", async () => {
    const o: Case = { claims: CHANGED, doubt: null, doubtedProves: ["2"], testProves: ["1"], proofParts: { items: BOTH } };
    const big = { ...GOLD_FILE, patch: `${GOLD_FILE.patch}\n${"+// padding\n".repeat(REVIEW_PATCH_MAX_CHARS / 12)}` };
    const edited = { path: "test/orphan.test.js", status: "modified", patch: "@@ -1 +0,0 @@\n-assert.ok(kept);" };
    const own = (await askedOf(o, [big, OTHER_FILE, edited])).prompts.map(dataOf).find((data) => data.testDiff.includes("round(1.4)"))!;
    expect(own.otherTestDiff).toContain("assert.ok(kept)");
    expect(own.otherTestDiff).not.toContain("padding");
  });
  it("a check that ran the file itself still passes on it", async () => {
    const asked = await askedOf({ claims: [CHANGED[0]!], doubt: null, doubtedProves: ["1"] }, [GOLD_FILE]);
    expect(asked.counts("1")).toBe(true);
    const kept = asked.testRules.reviews[testReviewKeyForRequirement("proposed-1", "1")];
    expect(kept).toMatchObject({ ran: true, scoped: true });
    await asked.run();
    expect(asked.prompts).toHaveLength(1);
  });
  it("a changed existing test file another check runs is shown as counting against only", async () => {
    const edited = { path: "test/text.test.js", status: "modified", patch: `@@ -1,2 +1 @@\n-  assert.equal(total, 100);\n+  ${GOLD};` };
    const o: Case = { claims: [CHANGED[0]!], doubtedProves: ["1"], testProves: ["1"], proofParts: { items: BOTH } };
    const asked = await askedOf(o, [edited, OTHER_FILE]);
    const own = asked.prompts.find((prompt) => dataOf(prompt).testDiff.includes("round(1.4)"))!;
    expect(dataOf(own).otherTestDiff).toContain("-  assert.equal(total, 100);");
    expect(own).toContain("They count only AGAINST a requirement");
    expect(promptRequirements(own).map((entry) => entry.id)).toEqual(["1"]);
    expect(asked.counts("1")).toBe(false);
    // A new file only a doubted check runs is not shown at all.
    const added = await askedOf(o, [GOLD_FILE, OTHER_FILE]);
    const good = added.prompts.map(dataOf).find((data) => data.testDiff.includes("round(1.4)"))!;
    expect(good.otherTestDiff).toBeUndefined();
    // A changed test file no check is known to run is shown to each, the same way.
    const orphan = await askedOf(o, [GOLD_FILE, OTHER_FILE, { path: "test/orphan.test.js", status: "added", patch: "@@ -0,0 +1 @@\n+test.skip('orphan')" }]);
    expect(orphan.prompts.every((prompt) => dataOf(prompt).otherTestDiff?.includes("orphan") === true)).toBe(true);
  });
});

describe("the review of the separate test beside a weak doubted check is asked", () => {
  const all: Case = { testProves: ["1"] };
  for (const reason of ["passed_on_old", "load_failure_on_old", "timed_out", "old_code_does_not_build"] as const) {
    it(`${reason}: the good test is reviewed, the doubted check is not, and the row is then Proven`, async () => {
      const asked = await askedOf({ ...all, claims: [{ id: "1", text: "Gold loyalty gives five percent off." }], doubtedReason: reason }, [{ ...GOLD_FILE, path: "test/orders.test.js" }]);
      expect(Object.keys(asked.testRules.reviews).filter((key) => key.startsWith("check:proposed"))).toEqual([testReviewKeyForRequirement("proposed-2", "1")]);
      expect(asked.counts("1")).toBe(true);
    });
  }
  it("the good test is judged on the plan's reading without the doubted check, as the table reads it", async () => {
    const asked = await askedOf({ ...all, claims: [{ id: "1", text: "Gold loyalty gives five percent off." }], predicts: { doubted: "fail", test: "pass" }, doubtedMeasured: "passed_on_old", testMeasured: "passed_on_old" }, [{ ...GOLD_FILE, path: "test/orders.test.js" }]);
    const own = asked.prompts.filter((prompt) => dataOf(prompt).testDiff.includes(GOLD));
    expect(own.length).toBeGreaterThan(0);
    for (const prompt of own) expect(promptRequirements(prompt)[0]!.keepsBehaviour).toBe(true);
  });
  it("a doubted check that did not pass on the new code is not set aside, so nothing more is asked", async () => {
    const asked = await askedOf({ ...all, doubtedReason: "not_passed_on_new" }, [{ ...GOLD_FILE, path: "test/orders.test.js" }]);
    expect(asked.prompts).toEqual([]);
    expect(asked.counts("1")).toBe(false);
  });
});

describe("a test proof that names some of the recorded checks", () => {
  const TWO: PlanClaim[] = [{ id: "1", text: "Totals are sorted." }, { id: "2", text: "The heading reads Orders." }];
  const base: Case = { claims: TWO, doubt: null, doubtedProves: ["1"], third: { proves: ["2"], unmeasured: true } };
  it("does not hide a bad result it holds, and makes nothing Proven", () => {
    expect(counts({ ...base, doubtedReason: "passed_on_old" })).toBe(false);
    expect(counts({ ...base, third: { proves: ["2"] } })).toBe(true);
    expect(counts({ ...base, doubtedReview: false })).toBe(false);
    expect(counts({ ...base, doubtedReview: "missing" })).toBe(false);
    // Beside a measured page change: the bad result the proof holds for the requirement's own test was ignored with the whole proof, and the row read Proven.
    const beside: Case = { claims: TWO, doubtedProves: null, testProves: ["1"], measured: ["1"], third: { proves: ["2"], unmeasured: true } };
    expect(counts({ ...beside, testMeasured: "passed_on_old" })).toBe(false);
    expect(counts({ ...beside, testReview: false })).toBe(false);
    expect(counts({ ...beside, testReview: {} })).toBe(false);
    // With no page measure: still not Proven, as before the second reading (which only lowers).
    expect(counts({ claims: TWO, doubtedProves: null, testProves: ["1"], third: { proves: ["2"], unmeasured: true } })).toBe(false);
    // The good test's row is what it was; a proof that only says a check runs no test hides nothing.
    expect(counts(beside)).toBe(true);
    // And it says the measure proved it, never the test whose result was not read.
    expect(rowOf(beside).ruleVerdict).toMatchObject({ result: "proven", reason: "failed_before_passes_now" });
    expect(counts({ ...beside, proofParts: { status: "not_checked", note: "original_code_unavailable", items: [{ checkId: "readiness:1", label: "t", granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" }] } })).toBe(true);
  });
});
