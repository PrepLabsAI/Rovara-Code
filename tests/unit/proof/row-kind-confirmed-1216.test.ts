// Batch P, lane P3 (owner decisions D1 to D4, DEEP-DIVE-PROVEN-RATE C2, C3d, C4): the planner's kind tag decides a row's rule only where the independent reviewer read the same kind; a plan-check doubt has a type and a scope; a
// file-text row needs an independent read of the added text. The properties at the end are the safety constraint: no doubt type, no tag and no reviewer kind ever makes a requirement Proven without a measured old-code result and an
// independent review that passed, and a kind the reviewer disputes, or a doubt, never reads looser than the strict reading. Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, REQUIREMENT_KINDS, readPlanCritique, readTestReviewVerdict, testReviewKeyForRequirement, untrustedDoubtsOf, type PlanClaim, type PlanDocument, type RequirementKind, type UntrustedDoubt } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { proofParts, type ProofContext } from "../../../packages/broker/src/core/proof/proof-section.js";
import { doubtReaches, doubtTextsFor, keepReadingOf, type ProofRow } from "../../../packages/broker/src/core/proof/proof-table.js";
import { testSourcesOf } from "../../../packages/broker/src/core/build-step/test-review-run.js";
import { confirmedKindOf, disputedKind, kindReviewKeyFor, looserRuleWithReview, reviewedKindsOf } from "../../../packages/broker/src/core/proof/row-kind.js";
import { doubtedChecksOf } from "../../../packages/broker/src/core/plan/own-check-points.js";
import { kindOutcomesOfReply, kindReviewPrompt } from "../../../packages/broker/src/core/build-step/kind-review.js";
import { kindReviewRequirementsOf } from "../../../packages/broker/src/core/build-step/kind-review-run.js";
import { outcomesOfReply, testReviewPrompt } from "../../../packages/broker/src/core/build-step/test-review.js";
import { combinedReviewOutcome } from "../../../packages/broker/src/core/build-step/changed-files.js";

const taskId = "7b1c52e3-1d53-4a53-9d3b-0b6e9d0e2c24";
const now = "2026-12-16T09:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "order tests pass", command: { cwd: "app", executable: "vitest", args: ["run", "--reporter=json", "--outputFile=r.json"], timeoutSeconds: 120 } };
const READER = { id: "proposed-2", label: "README holds the section", command: { cwd: "app", executable: "grep", args: ["-q", "## New user questions", "README.md"], timeoutSeconds: 30 } };
const OK = "test/orders.test.js::summary";
const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const review = (pass: boolean, extra: { kind?: RequirementKind; doubt?: boolean } = {}): TestReviewOutcome => ({
  ran: true, verdict: { checks: answer(pass), failsForRightReason: answer(true), real: answer(true), ...(extra.kind === undefined ? {} : { kind: extra.kind }), ...(extra.doubt === undefined ? {} : { doubt: answer(extra.doubt) }) },
});
const kindReview = (kind: RequirementKind, says = true): TestReviewOutcome => ({ ran: true, verdict: { checks: answer(says), failsForRightReason: answer(true), real: answer(true), kind } });

const workflow = (doubted?: NonNullable<WorkflowSnapshot["checkPolicy"]>["doubted"]): WorkflowSnapshot => {
  const reviewed = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE, READER], ...(doubted === undefined ? {} : { doubted }) },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }, { checkId: "proposed-2", status: "PASS" }] },
    reviews: [reviewed("CRITIC"), reviewed("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
};
const flat = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flat(claim.children ?? [])]);

interface Scenario {
  claims: PlanClaim[];
  /** Requirements whose own test review failed (default none). `allFail`: every test review fails. */
  failed?: readonly string[];
  allFail?: boolean;
  /** The kind the test reviewer answered, per requirement (absent: a review with no kind, as kept before P3). */
  testKinds?: Readonly<Record<string, RequirementKind | undefined>>;
  /** The kind review's answer, per requirement (absent: none kept). */
  kindReviews?: Readonly<Record<string, TestReviewOutcome | undefined>>;
  /** The reviewer's answer to a doubt, per requirement. */
  doubtAnswers?: Readonly<Record<string, boolean | undefined>>;
  doubted?: NonNullable<WorkflowSnapshot["checkPolicy"]>["doubted"];
  expect?: "pass" | "fail";
  measured?: "failed_on_old" | "passed_on_old";
  testProves?: readonly string[];
  readerProves?: readonly string[];
}

function rows(scenario: Scenario): ProofRow[] {
  const ids = flat(scenario.claims).map((claim) => claim.id);
  const expect = scenario.expect ?? "fail";
  const measured = scenario.measured ?? "failed_on_old";
  const plan: PlanDocument = {
    schemaVersion: 1, title: "Orders", why: [{ text: "Callers need a summary.", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims: scenario.claims,
    checks: { proposed: [SUITE, READER], proves: { "proposed-1": [...(scenario.testProves ?? ids)], "proposed-2": [...(scenario.readerProves ?? [])] }, expectOnBase: { "proposed-1": expect, "proposed-2": "fail" } },
    provesTests: Object.fromEntries(ids.map((id) => [id, [OK]])),
  };
  const patched = [{ path: "test/orders.test.js", status: "modified", patch: "@@ -1 +1,2 @@\n+test(\"summary\", () => { assert.equal(summary(1).total, 30); });" }];
  const testReviews = Object.fromEntries(ids.map((id) => [testReviewKeyForRequirement("proposed-1", id), review(scenario.allFail !== true && !(scenario.failed ?? []).includes(id), {
    ...(scenario.testKinds?.[id] === undefined ? {} : { kind: scenario.testKinds[id] }), ...(scenario.doubtAnswers?.[id] === undefined ? {} : { doubt: scenario.doubtAnswers[id] }),
  })]));
  const kinds = Object.fromEntries(Object.entries(scenario.kindReviews ?? {}).flatMap(([id, outcome]) => (outcome === undefined ? [] : [[kindReviewKeyFor(id), outcome]])));
  const item = measured === "failed_on_old"
    ? { checkId: "readiness:0", label: SUITE.label, granularity: "test", test: OK, verdict: "proves_change", reason: "assertion_failed_on_old" }
    : { checkId: "readiness:0", label: SUITE.label, granularity: "test", test: OK, verdict: "does_not_prove", reason: "passed_on_old" };
  const proof: ProofContext = {
    plan, planOnly: true, checkBaseRuns: { "proposed-1": measured === "passed_on_old" ? "passed" : "failed", "proposed-2": "failed" },
    testProof: { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items: [item, { checkId: "readiness:1", label: READER.label, granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" }] } as never,
    testRules: { reviews: { ...testReviews, ...kinds }, testSources: testSourcesOf(patched) },
  };
  const files = { files: [{ repository: "app", path: "src/orders.js", added: 6, removed: 1 }, { repository: "app", path: "test/orders.test.js", added: 9, removed: 0 }, { repository: "app", path: "README.md", added: 4, removed: 0 }], complete: true };
  return proofParts(workflow(scenario.doubted), proof, files)!.table.rows;
}

const rowOf = (built: readonly ProofRow[], id: string) => built.find((row) => row.claimId === id)!;
const resultOf = (built: readonly ProofRow[], id: string) => rowOf(built, id).result;

// W4 (E2E C): an endpoint, its parts, and a part the planner tagged detail whose words read as behaviour ("send ... to it").
const W4: PlanClaim[] = [
  { id: "1", text: "GET /orders/:id/summary returns the order's item count and total.", kind: "behaviour", children: [
    { id: "1.1", text: "The summary's itemCount is the sum of the item quantities.", kind: "behaviour" },
    { id: "1.2", text: "The summary's total is the sum of quantity times price.", kind: "behaviour" },
    { id: "1.3", text: "In src/app.js, import getOrderSummary and send GET /orders/:id/summary to it.", kind: "detail" },
  ] },
];

describe("row-kind: the tag is used only where the reviewer agrees (D3)", () => {
  const reviews = {
    [testReviewKeyForRequirement("proposed-1", "1")]: review(true, { kind: "keep" }),
    [testReviewKeyForRequirement("proposed-2", "1")]: review(true, { kind: "keep" }),
    [testReviewKeyForRequirement("proposed-1", "2")]: review(true, { kind: "keep" }),
    [testReviewKeyForRequirement("proposed-2", "2")]: review(true, { kind: "behaviour" }),
    [kindReviewKeyFor("3")]: kindReview("detail"),
    [testReviewKeyForRequirement("proposed-1", "4")]: review(true),
    [testReviewKeyForRequirement("proposed-1", "5")]: { ran: false, failure: "malformed" } as TestReviewOutcome,
  };
  const reviewed = reviewedKindsOf(reviews);
  it("reviewedKindsOf gathers every review's kind per requirement, and ignores reviews with no kind or that did not run", () => {
    expect(reviewed.get("1")?.kinds).toEqual(["keep", "keep"]);
    expect(reviewed.get("3")?.kinds).toEqual(["detail"]);
    expect(reviewed.has("4")).toBe(false);
    expect(reviewed.has("5")).toBe(false);
  });
  it("confirmed only when every review that answered a kind read the tag", () => {
    expect(confirmedKindOf({ id: "1", kind: "keep" }, reviewed)).toBe("keep");
    // Kills: one agreeing review confirming the tag where another disputes it.
    expect(confirmedKindOf({ id: "2", kind: "keep" }, reviewed)).toBeUndefined();
    expect(disputedKind({ id: "2", kind: "keep" }, reviewed)).toBe(true);
    // Kills: an untagged row confirmed by the reviewer's kind alone (the reviewer never tags; it confirms a tag).
    expect(confirmedKindOf({ id: "1" }, reviewed)).toBeUndefined();
    // Kills: no reviewed kind read as agreement.
    expect(confirmedKindOf({ id: "4", kind: "keep" }, reviewed)).toBeUndefined();
  });
  it("looserRuleWithReview: confirmed decides alone, disputed never loosens, unconfirmed needs tag and words", () => {
    expect(looserRuleWithReview({ id: "3", kind: "detail" }, "detail", false, reviewed)).toBe(true);
    expect(looserRuleWithReview({ id: "2", kind: "keep" }, "keep", true, reviewed)).toBe(false);
    expect(looserRuleWithReview({ id: "4", kind: "detail" }, "detail", true, reviewed)).toBe(true);
    expect(looserRuleWithReview({ id: "4", kind: "detail" }, "detail", false, reviewed)).toBe(false);
    expect(looserRuleWithReview({ id: "4" }, "detail", true, reviewed)).toBe(true);
  });
});

describe("detail rows (C2, D2): a confirmed detail leaves its parent's decision and the count", () => {
  // The suite run planned for 1 reaches 1.3 too; 1.3's own review fails (no test can show where code is wired).
  it("W4 1.3: unconfirmed, the behaviour words keep it deciding; confirmed by the kind review, it is left out and flagged", () => {
    const unconfirmed = rows({ claims: W4, failed: ["1.3"] });
    expect(resultOf(unconfirmed, "1")).not.toBe("proven");
    const confirmed = rows({ claims: W4, failed: ["1.3"], kindReviews: { "1.3": kindReview("detail") } });
    expect(resultOf(confirmed, "1")).toBe("proven");
    expect(resultOf(confirmed, "1.3")).not.toBe("proven");
    expect(rowOf(confirmed, "1.3").implementationDetail).toBe(true);
  });
  // Kills: a reviewer kind of "behaviour" for a detail-tagged part still leaving it out (a disputed tag must never loosen).
  it("a reviewer reading 1.3 as behaviour (kind review or test review) keeps it deciding", () => {
    for (const disputed of [rows({ claims: W4, failed: ["1.3"], kindReviews: { "1.3": kindReview("behaviour") } }), rows({ claims: W4, failed: ["1.3"], kindReviews: { "1.3": kindReview("detail") }, testKinds: { "1.3": "behaviour" } })]) {
      expect(resultOf(disputed, "1")).not.toBe("proven");
      expect(rowOf(disputed, "1.3").implementationDetail).toBeUndefined();
    }
  });
  // Kills: a confirmed detail on a part whose siblings are not proven making the parent Proven (leaving a detail out never proves anything).
  it("a confirmed detail never lifts a parent whose behaviour part is not proven", () => {
    expect(resultOf(rows({ claims: W4, failed: ["1.2", "1.3"], kindReviews: { "1.3": kindReview("detail") } }), "1")).not.toBe("proven");
  });
});

// Combine review (controller decision, tighten-only): a confirmed detail still passes `isImplementationDetail`'s safety floor (`detailSafetyFloor`): a part about access or safety, permissions or a refusal always decides its parent,
// whatever the planner tagged and the reviewer confirmed.
describe("detail safety floor: a confirmed detail never takes an access, safety, permission or refusal part out of its parent's decision", () => {
  const SAFETY_PARTS = [
    "In src/app.js, wire the admin route through requireRole so other members are denied.",
    "In src/auth.js, compare password hashes with timingSafeEqual.",
    "In src/upload.js, call sanitizeName before the file is written.",
    "In src/app.js, return 403 when the caller lacks permission.",
    "In src/api.js, never log the session token.",
  ];
  it("for every safety part, confirmed as a detail by the kind review, the part keeps deciding and is never flagged", () => {
    for (const text of SAFETY_PARTS) {
      const claims: PlanClaim[] = [{ ...W4[0]!, children: [W4[0]!.children![0]!, W4[0]!.children![1]!, { id: "1.3", text, kind: "detail" }] }];
      const built = rows({ claims, failed: ["1.3"], kindReviews: { "1.3": kindReview("detail") } });
      expect(resultOf(built, "1"), text).not.toBe("proven");
      expect(rowOf(built, "1.3").implementationDetail, text).toBeUndefined();
    }
  });
  it("the floor only tightens: a confirmed detail with no safety words is still left out (W4 1.3)", () => {
    const built = rows({ claims: W4, failed: ["1.3"], kindReviews: { "1.3": kindReview("detail") } });
    expect(resultOf(built, "1")).toBe("proven");
    expect(rowOf(built, "1.3").implementationDetail).toBe(true);
  });
});

describe("keep rows (C3d): the planner's keep tag, confirmed by the reviewer, needs no word list", () => {
  const W4_KEEP: PlanClaim[] = [{ id: "4", text: "Existing order endpoints keep working as they do now.", kind: "keep" }];
  it("the word 'now' no longer vetoes the reading the reviewer is told", () => {
    const plan = { claims: W4_KEEP, notChanging: [], checks: { proposed: [SUITE], proves: { "proposed-1": ["4"] }, expectOnBase: { "proposed-1": "pass" } } } as unknown as PlanDocument;
    expect(keepReadingOf(plan, { "proposed-1": ["4"] }, "4").keeps).toBe(true);
  });
  it("passed before and after, review passed: Proven only with the reviewer's kind keep", () => {
    expect(resultOf(rows({ claims: W4_KEEP, expect: "pass", measured: "passed_on_old", testKinds: { "4": "keep" } }), "4")).toBe("proven");
    // Kills: the tag alone (no reviewer kind) proving a row the words read as asking for something new.
    expect(resultOf(rows({ claims: W4_KEEP, expect: "pass", measured: "passed_on_old" }), "4")).not.toBe("proven");
    // Kills: a reviewer who reads it as behaviour still confirming the keep reading.
    expect(resultOf(rows({ claims: W4_KEEP, expect: "pass", measured: "passed_on_old", testKinds: { "4": "behaviour" } }), "4")).not.toBe("proven");
    // Kills: a confirmed kind proving without the review's pass.
    expect(resultOf(rows({ claims: W4_KEEP, expect: "pass", measured: "passed_on_old", testKinds: { "4": "keep" }, failed: ["4"] }), "4")).not.toBe("proven");
  });
  // Kills: the keep reading proving a confirmed keep row whose test FAILED on the unchanged code (its behaviour changed).
  it("a confirmed keep row whose test failed on the unchanged code is not Proven", () => {
    expect(resultOf(rows({ claims: W4_KEEP, expect: "pass", measured: "failed_on_old", testKinds: { "4": "keep" } }), "4")).not.toBe("proven");
  });
});

describe("file-text rows (D4): proven by a reader that failed before AND an independent read of the added text", () => {
  const README: PlanClaim[] = [{ id: "1", text: "A comment 'Run the tests with npm test.' is at the top of README.md", kind: "file-text" }];
  const D1: PlanClaim[] = [{ id: "1", text: "README.md gains a section answering three new-user questions, each as a question and its answer.", kind: "file-text" }];
  it("tagged file-text with no text review: not Proven, and the row says why", () => {
    const built = rows({ claims: README, testProves: [], readerProves: ["1"] });
    expect(resultOf(built, "1")).not.toBe("proven");
    expect(rowOf(built, "1").notProvenWhy).toBe("text_not_confirmed");
  });
  it("with the kind review confirming file-text and saying the text holds it: Proven", () => {
    expect(resultOf(rows({ claims: README, testProves: [], readerProves: ["1"], kindReviews: { "1": kindReview("file-text", true) } }), "1")).toBe("proven");
    // D1: words that read as behaviour no longer block a confirmed file-text row.
    expect(resultOf(rows({ claims: D1, testProves: [], readerProves: ["1"], kindReviews: { "1": kindReview("file-text", true) } }), "1")).toBe("proven");
  });
  // Kills: a heading grep proving the row when the reviewer says the added text does not hold what is asked (the false-Proven path D4 closes).
  it("the text review saying no, or reading another kind, keeps it from Proven", () => {
    expect(resultOf(rows({ claims: D1, testProves: [], readerProves: ["1"], kindReviews: { "1": kindReview("file-text", false) } }), "1")).not.toBe("proven");
    expect(resultOf(rows({ claims: README, testProves: [], readerProves: ["1"], kindReviews: { "1": kindReview("behaviour") } }), "1")).not.toBe("proven");
  });
  it("an untagged row (an older plan) keeps the reading rule alone", () => {
    expect(resultOf(rows({ claims: [{ id: "1", text: README[0]!.text }], testProves: [], readerProves: ["1"] }), "1")).toBe("proven");
  });
});

describe("typed doubts (C4, D1)", () => {
  const point = (extra: Record<string, unknown>) => ({ id: "p1", severity: "blocking" as const, text: "Check order tests pass: something.", checkId: "proposed-1", ...extra });
  const wf = () => ({ ...workflow(), checkPolicy: { ...workflow().checkPolicy!, proposed: [SUITE, READER] } }) as WorkflowSnapshot;
  it("doubtedChecksOf: convention is no doubt; cannot_prove keeps its claims; untyped and broken are whole-check", () => {
    expect(doubtedChecksOf(wf(), [point({ doubt: "convention", claimId: "1" })])).toEqual([]);
    expect(doubtedChecksOf(wf(), [point({ doubt: "cannot_prove", claimIds: ["1.1"] })])[0]).toMatchObject({ type: "cannot_prove", claimIds: ["1.1", "point:0"] });
    expect(doubtedChecksOf(wf(), [point({ doubt: "cannot_prove", claimId: "1.2" })])[0]).toMatchObject({ type: "cannot_prove", claimIds: ["1.2", "point:0"] });
    // Kills: a cannot_prove naming no claim being read as scoped to nothing (it must be the whole check).
    const whole = (points: Parameters<typeof doubtedChecksOf>[1]) => { const entry = doubtedChecksOf(wf(), points)[0]; expect(entry?.type).toBeUndefined(); return entry?.claimIds; };
    expect(whole([point({ doubt: "cannot_prove" })])).toEqual(["point:0"]);
    expect(whole([point({})])).toEqual(["point:0"]);
    expect(doubtedChecksOf(wf(), [point({ doubt: "broken", claimIds: ["1.1"] })])[0]).toMatchObject({ type: "broken" });
    // Changed 2026-12-30 (owner, rule 2; were `["1.1", "1.2"]` and undefined): several points are one record that only names them, read apart again by `untrustedPointDoubtsOf` (tests/unit/proof/doubt-points-1230.test.ts); with no type, a reader of before reads the whole check.
    expect(doubtedChecksOf(wf(), [point({ doubt: "cannot_prove", claimIds: ["1.1"] }), point({ id: "p2", doubt: "cannot_prove", claimIds: ["1.2"] })])[0]).toMatchObject({ claimIds: ["point:0", "point:1"] });
    expect(whole([point({ doubt: "cannot_prove", claimIds: ["1.1"] }), point({ id: "p2", doubt: "cannot_prove", claimIds: ["1.2"] })])).toEqual(["point:0", "point:1"]);
    expect(whole([point({ doubt: "cannot_prove", claimIds: ["1.1"] }), point({ id: "p2" })])).toEqual(["point:0", "point:1"]);
  });
  it("readPlanCritique keeps a known doubt type with plain claim ids, and drops an unknown one", () => {
    const block = (points: unknown) => `\`\`\`rovara-plan-critique\n${JSON.stringify({ verdict: "revise", points })}\n\`\`\``;
    const read = readPlanCritique(block([point({ doubt: "cannot_prove", claimIds: ["1.1", "x y", "1.1"] }), point({ id: "p2", doubt: "maybe" })]));
    // Changed 2026-12-30 (was `["1.1"]`): a name that does not read is kept as one that names nothing, so the point holds the whole check and never only the ids that could be read.
    expect(read.ok && read.points[0]).toMatchObject({ doubt: "cannot_prove", claimIds: ["1.1", "unreadable"] });
    expect(read.ok && read.points[1]?.doubt).toBeUndefined();
  });
  it("untrustedDoubtsOf scopes only a typed cannot_prove, and a trusted check has no doubt", () => {
    const policy = { doubted: [{ checkId: "proposed-1", label: "a", text: "t", type: "cannot_prove" as const, claimIds: ["1.1"] }, { checkId: "proposed-2", label: "b", text: "u", claimIds: ["1"] }], trustedDoubtedIds: [] };
    expect(untrustedDoubtsOf(policy)).toEqual([{ checkId: "proposed-1", text: "t", claimIds: ["1.1"] }, { checkId: "proposed-2", text: "u" }]);
    expect(untrustedDoubtsOf({ ...policy, trustedDoubtedIds: ["proposed-1"] }).map((doubt) => doubt.checkId)).toEqual(["proposed-2"]);
  });
  it("doubtReaches: the claim, the ones above and below it; never a sibling", () => {
    const doubt: Pick<UntrustedDoubt, "claimIds"> = { claimIds: ["1.1"] };
    expect(doubtReaches(doubt, { claimId: "1.1", ancestors: ["1"], covered: new Set() })).toBe(true);
    expect(doubtReaches(doubt, { claimId: "1", ancestors: [], covered: new Set(["1.1", "1.2"]) })).toBe(true);
    expect(doubtReaches(doubt, { claimId: "1.1.1", ancestors: ["1", "1.1"], covered: new Set() })).toBe(true);
    expect(doubtReaches(doubt, { claimId: "1.2", ancestors: ["1"], covered: new Set() })).toBe(false);
  });
  const claims: PlanClaim[] = [{ id: "1", text: "GET /orders/:id/summary returns the order's item count and total.", children: [
    { id: "1.1", text: "The summary's itemCount is the sum of the item quantities." }, { id: "1.2", text: "The summary's total is the sum of quantity times price." }] }];
  const doubt = (extra: Record<string, unknown>) => [{ checkId: "proposed-1", label: SUITE.label, text: "The test never sets more than one item.", ...extra }];
  it("W4: a whole-check doubt holds every row; a scoped one only its claim and the parent", () => {
    expect(resultOf(rows({ claims }), "1.2")).toBe("proven");
    const whole = rows({ claims, doubted: doubt({}) });
    for (const id of ["1", "1.1", "1.2"]) expect(resultOf(whole, id), id).not.toBe("proven");
    const scoped = rows({ claims, doubted: doubt({ type: "cannot_prove", claimIds: ["1.1"] }) });
    expect(resultOf(scoped, "1.2")).toBe("proven");
    expect(resultOf(scoped, "1.1")).not.toBe("proven");
    expect(resultOf(scoped, "1")).not.toBe("proven");
  });
  it("a scoped doubt is lifted for a claim only by a passing review that answered it; a whole-check doubt only by a person's trust", () => {
    expect(resultOf(rows({ claims, doubted: doubt({ type: "cannot_prove", claimIds: ["1.1"] }), doubtAnswers: { "1": true, "1.1": true } }), "1.1")).toBe("proven");
    // Kills: an answered doubt lifted although the review failed its three questions.
    expect(resultOf(rows({ claims, doubted: doubt({ type: "cannot_prove", claimIds: ["1.1"] }), doubtAnswers: { "1.1": true }, failed: ["1.1"] }), "1.1")).not.toBe("proven");
    // Kills: a doubt answered "no" lifted.
    expect(resultOf(rows({ claims, doubted: doubt({ type: "cannot_prove", claimIds: ["1.1"] }), doubtAnswers: { "1.1": false } }), "1.1")).not.toBe("proven");
    // Kills: the reviewer lifting a whole-check (untyped) doubt.
    expect(resultOf(rows({ claims, doubted: doubt({}), doubtAnswers: { "1": true, "1.1": true, "1.2": true } }), "1.1")).not.toBe("proven");
  });
  it("doubtTextsFor shows the reviewer only a scoped doubt that reaches the claim", () => {
    const plan = { claims, checks: { proposed: [SUITE, READER], proves: { "proposed-1": ["1"], "proposed-2": ["1"] } } } as unknown as Pick<PlanDocument, "claims" | "checks">;
    const doubts: UntrustedDoubt[] = [{ checkId: "proposed-1", text: "never sets two items", claimIds: ["1.1"] }, { checkId: "proposed-2", text: "whole" }];
    expect(doubtTextsFor(plan, doubts, "proposed-1", "1.1")).toEqual(["never sets two items"]);
    expect(doubtTextsFor(plan, doubts, "proposed-1", "1")).toEqual(["never sets two items"]);
    expect(doubtTextsFor(plan, doubts, "proposed-1", "1.2")).toEqual([]);
    expect(doubtTextsFor(plan, doubts, "proposed-2", "1")).toEqual([]);
    // Kills (review): a scoped doubt naming a claim the plan does not have, or one the check does not carry, shown as answerable (it is a whole-check doubt: a person's trust lifts it).
    expect(doubtTextsFor(plan, [{ checkId: "proposed-1", text: "t", claimIds: ["7"] }], "proposed-1", "1")).toEqual([]);
  });
  // Kills (review): a cannot_prove doubt whose claim ids name nothing the check carries read as a doubt of nothing (every row of the check kept its proof); the safe default is the whole check.
  it("a scoped doubt naming no claim the check carries holds every row of the check", () => {
    for (const named of [["7"], ["9.9"]]) {
      const built = rows({ claims, doubted: doubt({ type: "cannot_prove", claimIds: named }), doubtAnswers: { "1": true, "1.1": true, "1.2": true } });
      for (const id of ["1", "1.1", "1.2"]) expect(resultOf(built, id), `${named.join()} ${id}`).not.toBe("proven");
    }
    const other: PlanClaim[] = [...claims, { id: "2", text: "GET /orders/999 returns 404 with error not_found." }];
    const notCarried = rows({ claims: other, testProves: ["1", "1.1", "1.2"], doubted: doubt({ type: "cannot_prove", claimIds: ["2"] }), doubtAnswers: { "1": true, "1.1": true, "1.2": true } });
    for (const id of ["1", "1.1", "1.2"]) expect(resultOf(notCarried, id), id).not.toBe("proven");
  });
  // Kills (review): two scoped points about one check joined with only the first point's words, so the reviewer of the second point's claim answered a doubt it was never shown.
  it("doubtedChecksOf: two scoped points keep both points' words, or the join is whole", () => {
    const joined = doubtedChecksOf(wf(), [point({ doubt: "cannot_prove", claimIds: ["1.1"], text: "Never sets two items." }), point({ id: "p2", doubt: "cannot_prove", claimIds: ["1.2"], text: "Never checks the price." })])[0];
    expect(joined).toMatchObject({ claimIds: ["point:0", "point:1"], text: "Never sets two items. Never checks the price." });
    const long = doubtedChecksOf(wf(), [point({ doubt: "cannot_prove", claimIds: ["1.1"], text: "a".repeat(300) }), point({ id: "p2", doubt: "cannot_prove", claimIds: ["1.2"], text: "b".repeat(300) })])[0];
    // Changed 2026-12-30: the record's own words are cut (they are for the people who read it); each point's whole text is read from the critique.
    expect(long).toMatchObject({ claimIds: ["point:0", "point:1"] });
    expect(long?.type).toBeUndefined();
  });
});

describe("the reviewers' answers (P3 verdict shape)", () => {
  it("readTestReviewVerdict keeps a kind and a doubt answer, and a bad one never sinks the three answers", () => {
    const three = { checks: answer(true), failsForRightReason: answer(true), real: answer(true) };
    expect(readTestReviewVerdict({ ...three, kind: "Behavior" })?.kind).toBe("behaviour");
    expect(readTestReviewVerdict({ ...three, kind: "sometimes" })).toEqual(three);
    expect(readTestReviewVerdict({ ...three, doubt: { pass: false, reason: "" } })).toEqual(three);
    expect(readTestReviewVerdict({ ...three, doubt: answer(true) })?.doubt?.pass).toBe(true);
    expect(readTestReviewVerdict({ ...three, other: 1 })).toBeUndefined();
  });
  it("the test review prompt shows the tag and a doubt, and a doubt answer is kept only for a requirement shown one", () => {
    const prompt = testReviewPrompt({ requirements: [{ id: "1", text: "x", plannedKind: "keep", doubt: "never sets two items" }], testDiff: "+a", results: { candidate: "passed", original: { verdict: "proves_change", reason: "assertion_failed_on_old" } } });
    expect(prompt).toContain("\"plannedKind\":\"keep\"");
    expect(prompt).toContain("never sets two items");
    const reply = { answers: [{ id: "1", ...{ checks: answer(true), failsForRightReason: answer(true), real: answer(true) }, kind: "keep", doubt: answer(true), members: [], conditions: [] }, { id: "2", checks: answer(true), failsForRightReason: answer(true), real: answer(true), doubt: answer(true), members: [], conditions: [] }] };
    const outcomes = outcomesOfReply(reply, [{ id: "1", text: "x", doubt: "d" }, { id: "2", text: "y" }], "+a");
    expect(outcomes["1"]?.ran === true && outcomes["1"].verdict.doubt?.pass).toBe(true);
    expect(outcomes["2"]?.ran === true && outcomes["2"].verdict.doubt).toBeUndefined();
  });
  it("the kind review: asked for tagged detail and file-text rows; a file-text answer needs a readable text answer", () => {
    expect(kindReviewRequirementsOf(W4).map((entry) => [entry.id, entry.plannedKind, entry.parentText !== undefined])).toEqual([["1.3", "detail", true]]);
    const requirements = [{ id: "1", text: "README section", plannedKind: "file-text" as const }, { id: "2", text: "helper in a.js", plannedKind: "detail" as const }];
    expect(kindReviewPrompt({ requirements, addedText: "--- README.md\n## Q" })).toContain("README section");
    const read = kindOutcomesOfReply({ answers: [{ id: "1", kind: "file-text", says: { pass: true, reason: "" } }, { id: "2", kind: "detail" }, { id: "9", kind: "detail" }] }, requirements);
    expect(read["1"]).toMatchObject({ ran: true, verdict: { kind: "file-text", checks: { pass: true } } });
    expect(read["2"]).toMatchObject({ ran: true, verdict: { kind: "detail" } });
    expect(Object.keys(read).sort()).toEqual(["1", "2"]);
    // Kills: a file-text answer with no text answer read as a pass.
    expect(kindOutcomesOfReply({ answers: [{ id: "1", kind: "file-text" }] }, requirements.slice(0, 1))["1"]).toMatchObject({ ran: false });
    expect(kindOutcomesOfReply({ answers: [{ id: "1", kind: "file-text", says: { pass: false, reason: "" } }] }, requirements.slice(0, 1))["1"]).toMatchObject({ ran: false });
    expect(kindOutcomesOfReply("nope", requirements)["2"]).toMatchObject({ ran: false, failure: "malformed" });
  });
  it("the pass reads both reviews: either kept answer rewrites the descriptions", () => {
    expect(combinedReviewOutcome("not_applicable", "reviewed")).toBe("reviewed");
    expect(combinedReviewOutcome("already", "waiting")).toBe("waiting");
    expect(combinedReviewOutcome("not_applicable", "not_applicable")).toBe("not_applicable");
    expect(combinedReviewOutcome("already", "not_applicable")).toBe("already");
  });
});

// ---- The properties (the batch's constraint: never a false Proven).

function generator(seed: number): { next: () => number; pick: <T>(items: readonly T[]) => T; chance: (p: number) => boolean } {
  let state = seed >>> 0;
  const next = (): number => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; };
  return { next, pick: (items) => items[Math.floor(next() * items.length)]!, chance: (p) => next() < p };
}

const WORDINGS = [
  "GET /orders/:id/summary returns the order's item count and total.",
  "The summary's itemCount is the sum of the item quantities.",
  "In src/app.js, import getOrderSummary and send GET /orders/:id/summary to it.",
  "The getOrderSummary helper lives in src/orders.js.",
  "Existing order endpoints keep working as they do now.",
  "The behaviour of word_count is unchanged.",
  "Callers now get a slug for new titles.",
  "A comment 'Run the tests with npm test.' is at the top of README.md",
  "README.md gains a section answering three new-user questions.",
  "GET /orders/999 returns 404 with error not_found.",
  "Tests are added to the existing test file.",
];

function randomTree(random: ReturnType<typeof generator>): PlanClaim[] {
  return Array.from({ length: 1 + Math.floor(random.next() * 2) }, (_, top) => {
    const id = String(top + 1);
    const children = random.chance(0.7) ? Array.from({ length: 1 + Math.floor(random.next() * 3) }, (_, index) => ({ id: `${id}.${index + 1}`, text: random.pick(WORDINGS) })) : undefined;
    return { id, text: random.pick(WORDINGS), ...(children === undefined ? {} : { children }) };
  });
}
const withKinds = (claims: readonly PlanClaim[], kinds: Readonly<Record<string, RequirementKind | undefined>>): PlanClaim[] =>
  claims.map((claim) => ({ ...claim, ...(kinds[claim.id] === undefined ? {} : { kind: kinds[claim.id] }), ...(claim.children === undefined ? {} : { children: withKinds(claim.children, kinds) }) }));
const randomKinds = (random: ReturnType<typeof generator>, ids: readonly string[], none = 0.15) => Object.fromEntries(ids.map((id) => [id, random.chance(none) ? undefined : random.pick(REQUIREMENT_KINDS)]));
const randomDoubts = (random: ReturnType<typeof generator>, ids: readonly string[]): NonNullable<Scenario["doubted"]> => {
  if (!random.chance(0.7)) return [];
  const type = random.pick(["cannot_prove", "broken", undefined] as const);
  const claimIds = ids.filter(() => random.chance(0.4));
  return [{ checkId: "proposed-1", label: SUITE.label, text: "a doubt", ...(type === undefined ? {} : { type }), ...(type === "cannot_prove" && claimIds.length > 0 ? { claimIds } : {}) }];
};

describe("properties: no doubt type, tag or review path makes a requirement Proven without measurement and an independent pass", () => {
  const ROUNDS = 400;
  it(`A: with every test review failing (whatever kinds and doubt answers they carry) and no reader, no row is Proven (${ROUNDS} plans)`, () => {
    let proven = 0;
    const measuredOk = (seed: number) => seed % 4 === 0;
    for (let seed = 1; seed <= ROUNDS; seed += 1) {
      const random = generator(seed);
      const base = randomTree(random);
      const ids = flat(base).map((claim) => claim.id);
      const kinds = randomKinds(random, ids);
      const built = rows({
        claims: withKinds(base, kinds), allFail: true, testKinds: randomKinds(random, ids, 0.2), doubtAnswers: Object.fromEntries(ids.map((id) => [id, true])), doubted: randomDoubts(random, ids),
        kindReviews: Object.fromEntries(ids.map((id) => [id, random.chance(0.5) ? kindReview(random.pick(REQUIREMENT_KINDS), true) : undefined])),
        expect: random.pick(["pass", "fail"] as const), measured: random.pick(["failed_on_old", "passed_on_old"] as const), testProves: ids, readerProves: [],
      });
      for (const row of built) expect(row.result, `seed ${seed} row ${row.claimId}`).not.toBe("proven");
      // Not empty (review): the same plan with every test review passing, no doubt and every kind confirmed does prove rows.
      if (measuredOk(seed)) proven += rows({ claims: withKinds(base, kinds), testKinds: kinds, testProves: ids, readerProves: [] }).filter((row) => row.result === "proven").length;
    }
    expect(proven).toBeGreaterThan(0);
  }, 120_000);

  it(`B: a kind the reviewer disputes never reads looser than the untagged (words) reading (${ROUNDS} plans)`, () => {
    let proven = 0;
    for (let seed = 1; seed <= ROUNDS; seed += 1) {
      const random = generator(10_000 + seed);
      const base = randomTree(random);
      const ids = flat(base).map((claim) => claim.id);
      const kinds = randomKinds(random, ids, 0);
      // Every reviewer reads another kind than the tag.
      const other = (id: string): RequirementKind => REQUIREMENT_KINDS.find((kind) => kind !== kinds[id])!;
      const common: Omit<Scenario, "claims"> = { failed: ids.filter(() => random.chance(0.3)), expect: random.pick(["pass", "fail"] as const), measured: random.pick(["failed_on_old", "passed_on_old"] as const), testProves: ids.filter(() => random.chance(0.8)), readerProves: ids.filter(() => random.chance(0.3)) };
      const words = rows({ claims: base, ...common });
      const disputed = rows({ claims: withKinds(base, kinds), ...common, testKinds: Object.fromEntries(ids.map((id) => [id, other(id)])), kindReviews: Object.fromEntries(ids.map((id) => [id, kindReview(other(id), true)])) });
      for (const row of disputed) {
        const old = rowOf(words, row.claimId);
        if (row.result === "proven") { proven += 1; expect(old.result, `seed ${seed} row ${row.claimId}`).toBe("proven"); }
        if (row.implementationDetail === true) expect(old.result === "proven" || old.implementationDetail === true, `seed ${seed} row ${row.claimId}`).toBe(true);
      }
    }
    // Not empty: some disputed rows still read Proven (by the strict rule), so the comparison ran on them.
    expect(proven).toBeGreaterThan(0);
  }, 120_000);

  it(`C: a doubt of any type and scope never adds a Proven row, whatever the reviewer answered (${ROUNDS} plans)`, () => {
    let proven = 0;
    for (let seed = 1; seed <= ROUNDS; seed += 1) {
      const random = generator(20_000 + seed);
      const base = randomTree(random);
      const ids = flat(base).map((claim) => claim.id);
      const common: Omit<Scenario, "claims"> = { failed: ids.filter(() => random.chance(0.3)), testKinds: randomKinds(random, ids), expect: random.pick(["pass", "fail"] as const), measured: random.pick(["failed_on_old", "passed_on_old"] as const), testProves: ids.filter(() => random.chance(0.85)), readerProves: ids.filter(() => random.chance(0.2)) };
      const claims = withKinds(base, randomKinds(random, ids));
      const without = rows({ ...common, claims });
      const doubted = rows({ ...common, claims, doubted: randomDoubts(random, ids), doubtAnswers: Object.fromEntries(ids.map((id) => [id, random.chance(0.5)])) });
      for (const row of doubted) if (row.result === "proven") { proven += 1; expect(rowOf(without, row.claimId).result, `seed ${seed} row ${row.claimId}`).toBe("proven"); }
    }
    expect(proven).toBeGreaterThan(0);
  }, 120_000);

  it(`D: a row tagged file-text is never Proven by reading without a passing text review (${ROUNDS} plans)`, () => {
    let proven = 0;
    for (let seed = 1; seed <= ROUNDS; seed += 1) {
      const random = generator(30_000 + seed);
      const base = randomTree(random);
      const ids = flat(base).map((claim) => claim.id);
      const kinds = Object.fromEntries(ids.map((id) => [id, "file-text" as const]));
      const built = rows({ claims: withKinds(base, kinds), testProves: [], readerProves: ids, kindReviews: Object.fromEntries(ids.map((id) => [id, random.chance(0.5) ? kindReview(random.pick(REQUIREMENT_KINDS), false) : undefined])) });
      for (const row of built) expect(row.result, `seed ${seed} row ${row.claimId}`).not.toBe("proven");
      // Not empty (review): the same plan with a passing text review of every row does prove rows by reading.
      if (seed % 4 === 0) proven += rows({ claims: withKinds(base, kinds), testProves: [], readerProves: ids, kindReviews: Object.fromEntries(ids.map((id) => [id, kindReview("file-text", true)])) }).filter((row) => row.result === "proven").length;
    }
    expect(proven).toBeGreaterThan(0);
  }, 120_000);
});
