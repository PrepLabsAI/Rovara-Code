// Owner 2026-12-27 (seen on beta): a page change was measured in the browser (failed before, passes now, the independent reviewer agreed) and still read "Not proven", because a text check beside it was doubted by the plan check.
// The rule: a doubted check proves nothing itself, and it does not cancel a SEPARATE proof of the same requirement that passed its own review. Mocks and unconfirmed scripted replies stay as strict as they were. The property at the
// end is the safety constraint: the doubted check never makes a requirement Proven that would not be Proven with that check taken out of the plan.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, PROOF_RULES_VERSION, PageMeasureCheckSchema, testReviewKeyForRequirement, type PageMeasureReviewVerdict, type PlanClaim, type PlanDocument, type RequirementKind,
} from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { proofParts, type ProofContext } from "../../../packages/broker/src/core/proof/proof-section.js";
import { rowCountsAsProven, buildProofSummary } from "../../../packages/broker/src/core/proof/proof-summary.js";
import type { ProofRow, ProofTableInput } from "../../../packages/broker/src/core/proof/proof-table.js";
import { withoutChecks } from "../../../packages/broker/src/core/proof/settle-doubts.js";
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
const review = (pass: boolean, doubt?: boolean, kind?: RequirementKind): TestReviewOutcome => ({ ran: true, verdict: { checks: answer(pass), failsForRightReason: answer(true), real: answer(true), ...(kind === undefined ? {} : { kind }), ...(doubt === undefined ? {} : { doubt: answer(doubt) }) } });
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
  /** The test names each requirement links to, where they are not simply every planned check's own. */
  links?: Readonly<Record<string, readonly ("doubted" | "test")[]>>;
  /** What the plan predicted on the old code (default: fails), per check. `none`: the plan said nothing. */
  predicts?: { doubted?: "pass" | "fail"; test?: "pass" | "fail" | "none" };
  doubtedMeasured?: "failed_on_old" | "passed_on_old";
  /** The kind each check's reviewer read. */
  kinds?: { doubted?: RequirementKind; test?: RequirementKind };
  /** A requirement with a signed-out page check (which has no independent review). */
  pageCheckOf?: string;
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
      expectOnBase: Object.fromEntries(proposed.flatMap((check) => { const said = check.id === "proposed-1" ? o.predicts?.doubted ?? "fail" : o.predicts?.test ?? "fail"; return said === "none" ? [] : [[check.id, said]]; })),
    },
    provesTests: Object.fromEntries(ids.map((id) => [id, o.links?.[id] !== undefined ? o.links[id].flatMap((from) => (from === "doubted" ? (hasDoubted ? [DOUBTED_TEST] : []) : [GOOD_TEST])) : [...(hasDoubted && (o.doubtedProves ?? ids).includes(id) ? [DOUBTED_TEST] : []), ...(o.testProves?.includes(id) === true ? [GOOD_TEST] : [])]])),
    ...(measures.length === 0 ? {} : { pageMeasures: measures }),
    ...(o.pageCheckOf === undefined ? {} : { pageChecks: [{ id: "pc1", route: "/", proves: [o.pageCheckOf], expect: [{ kind: "visible", by: { text: "Orders" } }] }] }),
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
    const failedOnOld = check.id === "proposed-1" ? o.doubtedMeasured !== "passed_on_old" : (o.testMeasured ?? "failed_on_old") === "failed_on_old";
    return { checkId: `readiness:${index}`, label: check.label, granularity: "test", test: check.id === "proposed-1" ? DOUBTED_TEST : GOOD_TEST, verdict: failedOnOld ? "proves_change" : "does_not_prove", reason: failedOnOld ? "assertion_failed_on_old" : "passed_on_old" };
  });
  const testReviewOf = (id: string) => (typeof o.testReview === "object" ? o.testReview[id] : o.testReview ?? true);
  const reviews = Object.fromEntries(ids.flatMap((id) => {
    const own = o.testProves === undefined ? undefined : testReviewOf(id);
    return [...(hasDoubted ? [[testReviewKeyForRequirement("proposed-1", id), review(o.doubtedReview ?? true, false, o.kinds?.doubted)]] : []), ...(own === undefined ? [] : [[testReviewKeyForRequirement("proposed-2", id), review(own, undefined, o.kinds?.test)]])];
  })) as Record<string, TestReviewOutcome>;
  const patched = [DOUBTED_TEST, GOOD_TEST].map((name) => ({ path: name.split("::")[0]!, status: "modified", patch: "@@ -1 +1,2 @@\n+test(\"summary\", () => { assert.equal(summary(1).total, 30); });" }));
  const flag = (value: boolean) => ({ type: "flag" as const, value });
  const shown = (value: boolean) => ({ result: value ? "pass" as const : "fail" as const, reads: [flag(value), flag(value)] as const });
  const measureReviews: PageMeasureReviewVerdict[] = o.measureReview === "none" ? [] : measures.map((check, index) => ({ status: "reviewed" as const, claimId: o.measured![index]!, reviewerId: "page-check-review:x/y", policyId: policy.id, verdict: o.measureReview === "disagrees" ? "disagrees" : "agrees", checkIds: [check.id] }));
  const proof = {
    plan, planOnly: true, checkBaseRuns: Object.fromEntries(proposed.map((check) => [check.id, (check.id === "proposed-1" ? o.doubtedMeasured : o.testMeasured) === "passed_on_old" ? "passed" : "failed"])),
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
  it("over 4,000 random mixes of proofs, links, predictions, kinds, reviews, doubts and parts", () => {
    let proven = 0;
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
        testMeasured: pick(["failed_on_old", "passed_on_old"] as const), doubtedMeasured: pick(["failed_on_old", "passed_on_old"] as const), predicts: { doubted: pick(["pass", "fail"] as const), test: pick(["pass", "fail", "none"] as const) },
        kinds: { ...(doubtedKind === undefined ? {} : { doubted: doubtedKind }), ...(testKind === undefined ? {} : { test: testKind }) },
        ...(testProves === undefined ? {} : { testProves }), ...(measured.length === 0 ? {} : { measured }),
        ...(random() < 0.5 ? {} : { links: Object.fromEntries(IDS.map((id) => [id, [...(doubtedProves.includes(id) && random() < 0.8 ? ["doubted" as const] : []), ...(testProves?.includes(id) === true && random() < 0.6 ? ["test" as const] : [])]])) }),
      };
      const doubt = random() < 0.6 && doubtedProves.length > 0 ? { claimIds: doubtedProves } : { claimIds: undefined, type: undefined };
      const plain = rowsOf({ ...common, doubtedProves: null });
      const rows = rowsOf({ ...common, doubtedProves, doubt });
      for (const row of rows) {
        if (!row.evidence.some((item) => item.label.includes(DOUBTED.label))) continue;
        if (row.evidence.some((item) => item.doubtSetAside === true)) aside += 1;
        if (!rowCountsAsProven(row)) continue;
        proven += 1;
        const about = JSON.stringify({ round, row: row.claimId, doubtedProves, doubt, common });
        expect(rowCountsAsProven(plain.find((other) => other.claimId === row.claimId)!), about).toBe(true);
        // Never better than a part the doubt still holds.
        expect(rows.some((part) => part.claimId.startsWith(`${row.claimId}.`) && part.evidence.some((item) => item.notProvenReason === "doubted_by_plan_check")), about).toBe(false);
      }
    }
    expect(proven).toBeGreaterThan(50);
    expect(aside).toBeGreaterThan(50);
  }, 240_000);
});
