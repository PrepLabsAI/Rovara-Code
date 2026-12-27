// Owner 2026-12-27 (seen on beta): a page change was measured in the browser (failed before, passes now, the independent reviewer agreed) and still read "Not proven", because a text check beside it was doubted by the plan check.
// The rule: a doubted check proves nothing itself, and it does not cancel a SEPARATE proof of the same requirement that passed its own review. Mocks and unconfirmed scripted replies stay as strict as they were. The property at the
// end is the safety constraint: the doubted check never makes a requirement Proven that would not be Proven with that check taken out of the plan.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, PROOF_RULES_VERSION, PageMeasureCheckSchema, testReviewKeyForRequirement, type PageMeasureReviewVerdict, type PlanClaim, type PlanDocument,
} from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { proofParts, type ProofContext } from "../../../packages/broker/src/core/proof/proof-section.js";
import { rowCountsAsProven, buildProofSummary } from "../../../packages/broker/src/core/proof/proof-summary.js";
import type { ProofRow } from "../../../packages/broker/src/core/proof/proof-table.js";
import { requirementSummaryOf } from "../../../packages/broker/src/core/build-step/requirement-proof.js";
import { testSourcesOf } from "../../../packages/broker/src/core/build-step/test-review-run.js";

const now = "2026-12-27T21:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const NOTE = "a check the plan check doubted also passed; it is not counted as proof";
/** The doubted check of every case: a second test run beside whatever proves the requirement. */
const DOUBTED = { id: "proposed-1", label: "the heading text test", command: { cwd: "app", executable: "vitest", args: ["run", "test/text.test.js", "--reporter=json", "--outputFile=a.json"], timeoutSeconds: 60 } };
const TEST = { id: "proposed-2", label: "the order tests", command: { cwd: "app", executable: "vitest", args: ["run", "test/orders.test.js", "--reporter=json", "--outputFile=b.json"], timeoutSeconds: 60 } };
const DOUBTED_TEST = "test/text.test.js::summary";
const GOOD_TEST = "test/orders.test.js::summary";
const policy = DEFAULT_PAGE_MEASURE_POLICY;
const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const review = (pass: boolean, doubt?: boolean): TestReviewOutcome => ({ ran: true, verdict: { checks: answer(pass), failsForRightReason: answer(true), real: answer(true), ...(doubt === undefined ? {} : { doubt: answer(doubt) }) } });
const flat = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flat(claim.children ?? [])]);
type Doubt = NonNullable<NonNullable<WorkflowSnapshot["checkPolicy"]>["doubted"]>[number];

interface Case {
  claims?: PlanClaim[];
  /** The doubted check in the plan: what it proves (default: every requirement); null leaves it out of the plan. */
  doubtedProves?: readonly string[] | null;
  /** The doubt itself (default: a cannot_prove on every requirement); null: nothing doubted it. */
  doubt?: Partial<Doubt> | null;
  doubtedReview?: boolean;
  /** The separate test: what it proves; absent, there is none. Its review per requirement: true, false or none kept. */
  testProves?: readonly string[];
  testReview?: Readonly<Record<string, boolean | undefined>> | boolean;
  testMeasured?: "failed_on_old" | "passed_on_old";
  /** The requirements measured in the browser, and the reviewer's word on them. */
  measured?: readonly string[];
  measureReview?: "agrees" | "disagrees" | "none";
  measureCanFail?: boolean;
  extra?: Partial<ProofContext>;
  results?: Readonly<Record<string, "PASS" | "FAILED">>;
}

function partsOf(o: Case) {
  const claims = o.claims ?? [{ id: "1", text: "GET /orders/:id/summary returns the order's total." }];
  const ids = flat(claims).map((claim) => claim.id);
  const hasDoubted = o.doubtedProves !== null;
  const proposed = [...(hasDoubted ? [DOUBTED] : []), ...(o.testProves === undefined ? [] : [TEST])];
  const measures = (o.measured ?? []).map((id, index) => PageMeasureCheckSchema.parse({ id: `pm${index + 1}`, proves: [id], route: "/", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }] }));
  const plan = {
    schemaVersion: 1, title: "Orders", why: [{ text: "Callers need it.", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims,
    checks: {
      proposed, proves: { ...(hasDoubted ? { "proposed-1": [...(o.doubtedProves ?? ids)] } : {}), ...(o.testProves === undefined ? {} : { "proposed-2": [...o.testProves] }) },
      expectOnBase: Object.fromEntries(proposed.map((check) => [check.id, "fail"])),
    },
    provesTests: Object.fromEntries(ids.map((id) => [id, [...(hasDoubted && (o.doubtedProves ?? ids).includes(id) ? [DOUBTED_TEST] : []), ...(o.testProves?.includes(id) === true ? [GOOD_TEST] : [])]])),
    ...(measures.length === 0 ? {} : { pageMeasures: measures }),
  } as PlanDocument;
  const doubted: Doubt[] = o.doubt === null || !hasDoubted ? [] : [{ checkId: "proposed-1", label: DOUBTED.label, text: "It reads the page's text only.", type: "cannot_prove", claimIds: ids.slice(0, 20), ...o.doubt }];
  const reviewed = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  const workflow = WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: randomUUID(), ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }), ...(Object.values(o.results ?? {}).includes("FAILED") ? { stage: "VERIFY", state: "RUNNING" } : { stage: "PULL_REQUEST", state: "READY" }), candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed, ...(doubted.length === 0 ? {} : { doubted }) },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: proposed.length === 0 ? [{ checkId: "lint", status: "PASS" }] : proposed.map((check) => ({ checkId: check.id, status: o.results?.[check.id] ?? "PASS" })) },
    reviews: [reviewed("CRITIC"), reviewed("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
  const items = proposed.map((check, index) => {
    const failedOnOld = check.id === "proposed-1" || (o.testMeasured ?? "failed_on_old") === "failed_on_old";
    return { checkId: `readiness:${index}`, label: check.label, granularity: "test", test: check.id === "proposed-1" ? DOUBTED_TEST : GOOD_TEST, verdict: failedOnOld ? "proves_change" : "does_not_prove", reason: failedOnOld ? "assertion_failed_on_old" : "passed_on_old" };
  });
  const testReviewOf = (id: string) => (typeof o.testReview === "object" ? o.testReview[id] : o.testReview ?? true);
  const reviews = Object.fromEntries(ids.flatMap((id) => {
    const own = o.testProves === undefined ? undefined : testReviewOf(id);
    return [...(hasDoubted ? [[testReviewKeyForRequirement("proposed-1", id), review(o.doubtedReview ?? true, false)]] : []), ...(own === undefined ? [] : [[testReviewKeyForRequirement("proposed-2", id), review(own)]])];
  })) as Record<string, TestReviewOutcome>;
  const patched = [DOUBTED_TEST, GOOD_TEST].map((name) => ({ path: name.split("::")[0]!, status: "modified", patch: "@@ -1 +1,2 @@\n+test(\"summary\", () => { assert.equal(summary(1).total, 30); });" }));
  const flag = (value: boolean) => ({ type: "flag" as const, value });
  const shown = (value: boolean) => ({ result: value ? "pass" as const : "fail" as const, reads: [flag(value), flag(value)] as const });
  const measureReviews: PageMeasureReviewVerdict[] = o.measureReview === "none" ? [] : measures.map((check, index) => ({ status: "reviewed" as const, claimId: o.measured![index]!, reviewerId: "page-check-review:x/y", policyId: policy.id, verdict: o.measureReview === "disagrees" ? "disagrees" : "agrees", checkIds: [check.id] }));
  const proof = {
    plan, planOnly: true, checkBaseRuns: Object.fromEntries(proposed.map((check) => [check.id, "failed"])),
    testProof: { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 2, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items },
    testRules: { reviews, testSources: testSourcesOf(patched) },
    ...(measures.length === 0 ? {} : {
      pageMeasureRun: { schemaVersion: "page-measure-run/v1", policyId: policy.id, outcomes: measures.map((check) => ({ id: `${check.id}.1`, viewport: { width: 1280, height: 720 }, before: shown(o.measureCanFail === false), after: shown(true) })) },
      pageMeasureReviews: measureReviews,
    }),
    ...o.extra,
  } as unknown as ProofContext;
  const files = { files: [{ repository: "app", path: "src/orders.js", added: 6, removed: 1 }, { repository: "app", path: "test/orders.test.js", added: 9, removed: 0 }, { repository: "app", path: "test/text.test.js", added: 9, removed: 0 }], complete: true };
  return proofParts(workflow, proof, files)!;
}
const rowsOf = (o: Case): ProofRow[] => partsOf(o).table.rows;
const rowOf = (o: Case, id = "1"): ProofRow => rowsOf(o).find((row) => row.claimId === id)!;
const counts = (o: Case, id = "1"): boolean => rowCountsAsProven(rowOf(o, id));
/** The doubted check of a row, as the evidence lists it. */
const doubtedItem = (row: ProofRow) => row.evidence.find((item) => item.kind === "check" && item.label.includes(DOUBTED.label));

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

describe("a requirement with parts", () => {
  const claims: PlanClaim[] = [{ id: "1", text: "GET /orders/:id/summary returns the order's item count and total.", children: [{ id: "1.1", text: "The summary's itemCount is the sum of the item quantities." }, { id: "1.2", text: "The summary's total is the sum of quantity times price." }] }];
  it("a doubted check that reaches the parent only through its parts follows them", () => {
    const o: Case = { claims, doubtedProves: ["1.1"], doubt: { claimIds: ["1.1"] }, testProves: ["1.1", "1.2"] };
    expect([counts(o, "1.1"), counts(o, "1.2"), counts(o, "1")]).toEqual([true, true, true]);
  });
  it("one part the doubt still holds keeps the parent from Proven", () => {
    const o: Case = { claims, doubtedProves: ["1.1", "1.2"], doubt: { claimIds: ["1.1", "1.2"] }, testProves: ["1.1"] };
    expect(counts(o, "1.1")).toBe(true);
    expect(counts(o, "1.2")).toBe(false);
    expect(counts(o, "1")).toBe(false);
  });
});

describe("property: the doubted check never makes a requirement Proven that is not Proven without it", () => {
  it("over every mix of proofs, reviews, doubts and parts", () => {
    const tree: PlanClaim[] = [{ id: "1", text: "GET /orders/:id/summary returns the order's item count and total.", children: [{ id: "1.1", text: "The summary's itemCount is the sum of the item quantities." }, { id: "1.2", text: "The summary's total is the sum of quantity times price." }] }, { id: "2", text: "GET /orders/999 returns 404 with error not_found." }];
    const subsets: string[][] = [["1", "1.1", "1.2", "2"], ["1.1"], ["1.1", "1.2"], ["2"], ["1"]];
    let proven = 0;
    let aside = 0;
    for (const doubtedProves of subsets) for (const testProves of [undefined, ...subsets]) for (const measured of [undefined, ["1.1"], ["2", "1.2"]]) for (const testReview of [true, false, { "1": true, "1.1": true, "1.2": false, "2": undefined }]) for (const measureReview of ["agrees", "none"] as const) for (const doubt of [{ claimIds: doubtedProves }, { claimIds: undefined, type: undefined }]) {
      const common: Case = { claims: tree, testReview, measureReview, ...(testProves === undefined ? {} : { testProves }), ...(measured === undefined ? {} : { measured }) };
      const without = rowsOf({ ...common, doubtedProves: null });
      for (const row of rowsOf({ ...common, doubtedProves, doubt })) {
        if (row.evidence.some((item) => item.doubtSetAside === true)) aside += 1;
        if (!rowCountsAsProven(row)) continue;
        proven += 1;
        expect(rowCountsAsProven(without.find((other) => other.claimId === row.claimId)!), JSON.stringify({ row: row.claimId, doubtedProves, testProves, measured, testReview, measureReview, doubt })).toBe(true);
      }
    }
    expect(proven).toBeGreaterThan(0);
    expect(aside).toBeGreaterThan(0);
  }, 120_000);
});
