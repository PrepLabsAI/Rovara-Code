// Owner go 2026-12-14 (RERUN2-cells W1, X5): a task whose ONLY unproven rows are implementation-detail rows shows "Ready to merge", with no "I accept" tick. The detail rows still read "Not proven" on their own rows, with the note
// "implementation detail: does not decide the parent". Every other merge-gate rule is kept: a failed row or check, a couldn't-check behaviour, a check with no result, a pending review, a host hold and the weakened-suite reasons all still
// block, and then the count is read exactly as before (details included). The card (`mergeAskOf`) and the door (`mergeProofStandingOf` -> `mergeProofRefusal`, the merge core) read the one standing, so they agree. The classifier is
// #2195's (`isImplementationDetail`): the table sets the record's structural flag only where it writes the note. Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  EMPTY_PROOF, MERGE_DETAIL_IDS_MAX, MERGE_PROOF_ACCEPTED_AUDIT, MERGE_PROOF_WORDS, PROOF_RULES_VERSION, ProofSummarySchema, detailNotDeciding, mergeAskOf, mergeDecidingCounts, mergeProofInputsOf, tickBasisOf, mergeProofRefusal, mergeProofStandingOf, proofNote, proofSafeSentence, proofShownCounts,
  mergedWithDetailsWords, readyWithDetailsHeadline, testReviewKey, testReviewKeyForRequirement, type PlanClaim, type PlanDocument, type ProofRequirement, type ProofSummary,
} from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import type { ProofRow, ProofTable } from "../../packages/broker/src/core/proof/proof-table.js";
import { testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { prepareMerge, type MergeDependencies } from "../../packages/broker/src/core/merge/index.js";
import { OWNER_PERSON_ID, TASK_ID, mergeWorld, pressAsOwner } from "../support/merge-world.js";

const NOTE = "implementation detail: does not decide the parent";

// ---- the table, as #2195's tests build it (one Rovara test linked to every requirement; `failed` lists the requirements whose own test review failed)
const taskId = "7b1c52e3-1d53-4a53-9d3b-0b6e9d0e2c24";
const now = "2026-12-14T09:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "slugify tests pass", command: { cwd: "app", executable: "vitest", args: ["run", "--reporter=json", "--outputFile=r.json"], timeoutSeconds: 120 } };
const OK = "test/index.test.js::slugify";
const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const PASS: TestReviewOutcome = { ran: true, verdict: { checks: answer(true), failsForRightReason: answer(true), real: answer(true) } };
const FAIL: TestReviewOutcome = { ran: true, verdict: { checks: answer(false), failsForRightReason: answer(true), real: answer(true) } };
const workflow = (): WorkflowSnapshot => {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
};
const flat = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flat(claim.children ?? [])]);
const tableOf = (claims: PlanClaim[], failed: string[]): ProofTable => {
  const ids = flat(claims).map((claim) => claim.id);
  const plan: PlanDocument = {
    schemaVersion: 1, title: "Slugify", why: [{ text: "Callers need slugs.", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims,
    checks: { proposed: [SUITE], proves: { "proposed-1": ids }, expectOnBase: { "proposed-1": "fail" } },
    provesTests: Object.fromEntries(ids.map((id) => [id, [OK]])),
  };
  const patched = [{ path: "test/index.test.js", status: "modified", patch: "@@ -1 +1,2 @@\n+test(\"slugify\", () => { assert.equal(slugify(\"A b\"), \"a-b\"); });" }];
  const reviews = { [testReviewKey("proposed-1")]: PASS, ...Object.fromEntries(ids.map((id) => [testReviewKeyForRequirement("proposed-1", id), failed.includes(id) ? FAIL : PASS])) };
  const proof: ProofContext = {
    plan, planOnly: true, checkBaseRuns: { "proposed-1": "failed" },
    testProof: { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "test", test: OK, verdict: "proves_change", reason: "assertion_failed_on_old" }] } as never,
    testRules: { reviews, testSources: testSourcesOf(patched) },
  };
  const files = { files: [{ repository: "app", path: "src/index.js", added: 6, removed: 1 }, { repository: "app", path: "test/index.test.js", added: 9, removed: 0 }], complete: true };
  return proofParts(workflow(), proof, files)!.table;
};
/** The proof record the task page, the card and the door read, from the table (the check passed). */
const recordOf = (claims: PlanClaim[], failed: string[]): ProofSummary => buildProofSummary({ table: tableOf(claims, failed), checkResults: [{ checkId: "proposed-1", label: SUITE.label, status: "PASS" }] });
const requirement = (proof: ProofSummary, id: string): ProofRequirement => proof.requirements.find((entry) => entry.id === id)!;

// W1 (fx-node-small#24): rows 1, 1.1, 1.2 behaviour; 1.3 says where the function is defined (the cell's leaf 1.1.1, one level up here).
const W1: PlanClaim[] = [
  { id: "1", text: "Callers can turn text into a lowercase, hyphen-separated slug by importing slugify from the package.", children: [
    { id: "1.1", text: "Runs of characters that are not letters or digits become a single hyphen." },
    { id: "1.2", text: "Hyphens at the start and end of the result are removed." },
    { id: "1.3", text: "slugify is defined in src/index.js and exported next to greet." },
  ] },
];
// X5 (fx-py-poetry#4): 11 rows, three implementation leaves 1.1.1, 1.3.1 and 1.4.1 (each under a behaviour row the rule proved itself).
const X5: PlanClaim[] = [
  { id: "1", text: "Prices are shown with tax and discount applied.", children: [
    { id: "1.1", text: "Tax is added at the configured rate.", children: [{ id: "1.1.1", text: "price() delegates to private helpers for tax and discount." }] },
    { id: "1.2", text: "A discount code lowers the total once." },
    { id: "1.3", text: "Totals are rounded to cents.", children: [{ id: "1.3.1", text: "The module declares its public names in __all__." }] },
    { id: "1.4", text: "A negative total is shown as zero.", children: [{ id: "1.4.1", text: "clamp_total is defined in shop/pricing.py next to round_cents." }] },
  ] },
  { id: "2", text: "Each cart item gets a slug made by slugify.", children: [{ id: "2.1", text: "Items keep the order they were added in." }] },
  { id: "3", text: "Checkout refuses an empty cart." },
];

describe("the W1 and X5 shapes are Ready to merge, with the detail rows still Not proven", () => {
  // Kills: the card or the door still counting the detail row (the RERUN2 defect: "Review needed: 6 of 7" and the tick), or the flag not carried from the table to the record.
  it("W1: Ready to merge, primary, one press; no tick; the detail row reads Not proven with the note and the flag", () => {
    const proof = recordOf(W1, ["1.3"]);
    const leaf = requirement(proof, "1.3");
    expect(leaf.status).not.toBe("proven");
    expect(leaf.state).toBe("not_proven");
    expect(leaf.notes).toContain(NOTE);
    expect(leaf.implementationDetail).toBe(true);
    for (const id of ["1", "1.1", "1.2"]) expect(requirement(proof, id).implementationDetail, id).toBeUndefined();
    // The rows themselves are unchanged: 3 of 4 proven on the page.
    expect(proofShownCounts(proof)).toEqual({ total: 4, proven: 3, notProven: 1, couldNotCheck: 0, failed: 0 });
    const ask = mergeAskOf(proof);
    expect(ask).toMatchObject({ state: "proven", primary: true, oneTap: true, mergeLabel: "Merge", ask: "Merge the pull request" });
    expect(ask.headline).toBe("Ready to merge · 3 of 3 behaviours proven (1 implementation detail not proven)");
    const standing = mergeProofStandingOf(proof);
    expect(mergeProofInputsOf(standing)).toEqual([]);
    expect(mergeProofRefusal(standing, {})).toBeUndefined();
    expect(standing.detailsNotProven).toBe(1);
    expect(proofSafeSentence(proof)).toEqual({ tone: "safe", sentence: "Safe to merge as far as Rovara can check: all 3 behaviours proven and no check failed (1 implementation detail not proven)." });
    // The record keeps the flag through its own schema (the stored record and the task view read it back).
    expect(ProofSummarySchema.parse(JSON.parse(JSON.stringify(proof))).requirements.find((entry) => entry.id === "1.3")?.implementationDetail).toBe(true);
  });

  it("X5: 8 of 11 on the page, three detail leaves; Ready to merge · 8 of 8 behaviours proven (3 implementation details not proven)", () => {
    const proof = recordOf(X5, ["1.1.1", "1.3.1", "1.4.1"]);
    expect(proofShownCounts(proof)).toMatchObject({ total: 11, proven: 8, notProven: 3 });
    expect(proof.requirements.filter((entry) => entry.implementationDetail === true).map((entry) => entry.id)).toEqual(["1.1.1", "1.3.1", "1.4.1"]);
    for (const id of ["1.1.1", "1.3.1", "1.4.1"]) expect(requirement(proof, id).notes, id).toContain(NOTE);
    const ask = mergeAskOf(proof);
    expect(ask.state).toBe("proven");
    expect(ask.headline).toBe("Ready to merge · 8 of 8 behaviours proven (3 implementation details not proven)");
    expect(mergeProofInputsOf(mergeProofStandingOf(proof))).toEqual([]);
  });

  // Kills: the ready words used for a proof with no detail (the old routine line must stay as it was).
  it("fully proven work keeps its routine line; a proven detail carries no flag", () => {
    const proof = recordOf(W1, []);
    expect(proof.requirements.some((entry) => entry.implementationDetail === true)).toBe(false);
    expect(mergeAskOf(proof).headline).toBe("Ready to merge: review the pull request and merge it.");
    expect(mergeProofStandingOf(proof).detailsNotProven).toBeUndefined();
    expect(readyWithDetailsHeadline(1, 1, 2)).toBe("Ready to merge · 1 of 1 behaviour proven (2 implementation details not proven)");
  });
});

// ---- every other merge-gate rule, on records made by hand (the same shapes the table writes)
const PROVEN = (id: string): ProofRequirement => ({ id, text: `Behaviour ${id}`, status: "proven", state: "proven", provenBy: "test", evidence: [{ kind: "check", label: "unit test", link: "" }] });
const DETAIL = (id: string, extra: Partial<ProofRequirement> = {}): ProofRequirement => ({ id, text: `foo() is defined in src/${id}.js`, status: "not_proven", state: "not_proven", evidence: [], reason: "Rovara's test didn't pass review", notes: [NOTE], implementationDetail: true, ...extra });
const PASSING = { name: "Lint", result: "pass", link: "" } as const;
const proofOf = (requirements: ProofRequirement[], checks: ProofSummary["checks"] = [PASSING]): ProofSummary => ({ ...EMPTY_PROOF, level: "partly_proven", requirements, checks });
const READY = proofOf([PROVEN("1"), PROVEN("1.1"), DETAIL("1.2")]);
const COULD_NOT = (id: string): ProofRequirement => ({ id, text: `Behaviour ${id}`, status: "not_checked", state: "could_not_check", evidence: [], reason: "the test did not run on the change" });
const NOT_PROVEN = (id: string): ProofRequirement => ({ id, text: `Behaviour ${id}`, status: "not_proven", state: "not_proven", evidence: [], reason: "the test also passes without the change" });

/** The one agreement: the card says Ready exactly where the door asks nothing and refuses nothing. */
const agrees = (proof: ProofSummary, options: { noCi?: boolean } = {}): boolean => {
  const standing = mergeProofStandingOf(proof, options);
  const doorClear = mergeProofInputsOf(standing).length === 0 && mergeProofRefusal(standing, {}) === undefined;
  return (mergeAskOf(proof, options).state === "proven") === doorClear;
};

describe("everything else still blocks, and then counts the detail as it always did", () => {
  // Kills: the detail left out of the count in a proof that is not ready anyway (the tick would ask for less than the page shows).
  it("a detail beside a couldn't-check behaviour: Review needed, the tick names both rows", () => {
    const proof = proofOf([PROVEN("1"), COULD_NOT("1.1"), DETAIL("1.2")]);
    const ask = mergeAskOf(proof);
    expect(ask.state).toBe("partly");
    expect(ask.headline).toBe("Review needed: 1 of 3 requirements proven. Read the proof, then merge, ask for changes, or close.");
    const standing = mergeProofStandingOf(proof);
    expect(standing).toMatchObject({ couldNotCheck: 1, notProvenCount: 1 });
    expect(standing.detailsNotProven).toBeUndefined();
    expect(mergeProofInputsOf(standing)).toMatchObject([{ id: "accept_unchecked", value: "2" }]);
    expect(mergeProofRefusal(standing, {})?.kind).toBe("needs_input");
  });

  // OP-REPOS 1225. Kills: a detail that does not decide the merge named among the ids the confirm and the tick are bound to.
  it("the ids bound to the merge: a Ready proof names none (its detail does not decide), a proof that is not ready names the detail too", () => {
    expect(mergeProofStandingOf(READY).uncheckedIds).toBeUndefined();
    expect(mergeProofStandingOf(proofOf([PROVEN("1"), COULD_NOT("1.1"), DETAIL("1.2")])).uncheckedIds).toEqual(["1.1", "1.2"]);
  });

  it("a detail beside a not-proven behaviour: Review needed, both ticked", () => {
    const standing = mergeProofStandingOf(proofOf([PROVEN("1"), NOT_PROVEN("1.1"), DETAIL("1.2")]));
    expect(standing.notProvenCount).toBe(2);
    expect(mergeAskOf(proofOf([PROVEN("1"), NOT_PROVEN("1.1"), DETAIL("1.2")])).state).toBe("partly");
  });

  // Kills: `detailNotDeciding` accepting a failed row (a FAILED detail is never left out).
  it("a FAILED detail row still blocks: Not safe to merge, a reason is asked", () => {
    const proof = proofOf([PROVEN("1"), PROVEN("1.1"), DETAIL("1.2", { state: "failed", reason: "a check failed" })]);
    expect(mergeAskOf(proof).state).toBe("failed");
    expect(mergeProofStandingOf(proof).failed).toBe(1);
    expect(mergeProofInputsOf(mergeProofStandingOf(proof)).map((field) => field.id)).toContain("failed_reason");
    // The row itself is never left out: the deciding counts keep it, failed.
    expect(detailNotDeciding(DETAIL("1.2", { state: "failed" }))).toBe(false);
    expect(mergeDecidingCounts(proof)).toEqual({ total: 3, proven: 2, notProven: 0, couldNotCheck: 0, failed: 1, detailsNotProven: 0, detailIds: [] });
  });

  // Kills: the exemption read before the failed checks (a failed check beside only details would read Ready).
  it("a failed check beside only details: Not safe to merge", () => {
    const proof = proofOf([PROVEN("1"), PROVEN("1.1"), DETAIL("1.2")], [{ name: "Tests", result: "fail", link: "" }]);
    expect(mergeAskOf(proof).state).toBe("failed");
    expect(mergeProofStandingOf(proof)).toMatchObject({ failed: 1, failedChecks: 1, notProvenCount: 1 });
  });

  // Kills: the exemption kept when a check gave no result (the "no result" tick dropped, or asked with the detail left out of it).
  it("a check with no result beside only details: Review needed, the tick names the detail and the check", () => {
    const proof = proofOf([PROVEN("1"), PROVEN("1.1"), DETAIL("1.2")], [{ name: "The test suite", result: "could_not_run", reason: "missing DATABASE_URL", link: "" }]);
    expect(mergeAskOf(proof).state).toBe("partly");
    const standing = mergeProofStandingOf(proof);
    expect(standing.notProvenCount).toBe(1);
    expect(standing.detailsNotProven).toBeUndefined();
    expect(mergeProofInputsOf(standing)).toMatchObject([{ id: "accept_unchecked", value: "1" }]);
    expect(proofSafeSentence(proof).tone).toBe("check");
  });

  it("no CI, a check of Rovara's that couldn't run and covers no requirement: Review needed", () => {
    const proof = proofOf([PROVEN("1"), PROVEN("1.1"), DETAIL("1.2")], [{ name: "Rovara check", result: "could_not_run", link: "", coversNoRequirement: true }]);
    expect(mergeAskOf(proof, { noCi: true }).state).not.toBe("proven");
    expect(mergeProofInputsOf(mergeProofStandingOf(proof, { noCi: true }))).toMatchObject([{ id: "accept_unchecked" }]);
  });

  // Kills: `detailNotDeciding` dropping the review-pending row (the pending refusal must stand on its own flag), or the exemption read before the pending check.
  it("a pending review, on a behaviour or on the detail itself: Checking, Merge refused", () => {
    const onBehaviour = proofOf([PROVEN("1"), { ...NOT_PROVEN("1.1"), reviewPending: true }, DETAIL("1.2")]);
    const onDetail = proofOf([PROVEN("1"), PROVEN("1.1"), DETAIL("1.2", { reviewPending: true, state: "could_not_check", reason: "Rovara's test is being reviewed" })]);
    for (const proof of [onBehaviour, onDetail]) {
      expect(mergeAskOf(proof).state).toBe("checking");
      expect(mergeProofRefusal(mergeProofStandingOf(proof), { acceptUnchecked: 2 })).toEqual({ kind: "pending", words: MERGE_PROOF_WORDS.reviewPending });
    }
  });

  it("the host's own hold still comes first", () => {
    expect(mergeAskOf(READY, { hostHold: "needs_review" }).state).toBe("host_blocked");
  });

  // Kills: a couldn't-check DETAIL not left out (the rule: no couldn't-check row that is not a detail).
  it("a detail that couldn't be checked is a detail too: Ready", () => {
    const proof = proofOf([PROVEN("1"), PROVEN("1.1"), DETAIL("1.2", { status: "not_checked", state: "could_not_check", reason: "the test did not run on the change" })]);
    expect(mergeAskOf(proof).state).toBe("proven");
    expect(mergeDecidingCounts(proof)).toEqual({ total: 2, proven: 2, notProven: 0, couldNotCheck: 0, failed: 0, detailsNotProven: 1, detailIds: ["1.2"] });
  });

  // Kills: the gate reading the note's words instead of the structural flag.
  it("the note alone, without the flag, decides as any row; the flag on a proven row changes nothing", () => {
    const noteOnly = proofOf([PROVEN("1"), PROVEN("1.1"), { ...DETAIL("1.2"), implementationDetail: undefined }]);
    expect(mergeAskOf(noteOnly).state).toBe("partly");
    expect(detailNotDeciding({ ...PROVEN("1"), implementationDetail: true })).toBe(false);
    expect(mergeAskOf(proofOf([PROVEN("1"), { ...PROVEN("1.1"), implementationDetail: true }])).headline).toBe("Ready to merge: review the pull request and merge it.");
  });

  // Kills: a record of only flagged rows read as ready (there is nothing that decides: never Ready).
  it("a record whose every row is a flagged detail is never Ready", () => {
    const proof = proofOf([DETAIL("1"), DETAIL("2")]);
    expect(mergeAskOf(proof).state).not.toBe("proven");
    expect(mergeProofInputsOf(mergeProofStandingOf(proof)).length).toBeGreaterThan(0);
  });

  it("the card and the door agree on every case above", () => {
    const cases: Array<[ProofSummary, { noCi?: boolean }]> = [
      [READY, {}], [proofOf([PROVEN("1"), COULD_NOT("1.1"), DETAIL("1.2")]), {}], [proofOf([PROVEN("1"), NOT_PROVEN("1.1"), DETAIL("1.2")]), {}],
      [proofOf([PROVEN("1"), DETAIL("1.2", { state: "failed" })]), {}], [proofOf([PROVEN("1"), DETAIL("1.2")], [{ name: "Tests", result: "fail", link: "" }]), {}],
      [proofOf([PROVEN("1"), DETAIL("1.2")], [{ name: "Suite", result: "failing_before", link: "" }]), {}], [proofOf([PROVEN("1"), DETAIL("1.2")], [{ name: "Own", result: "could_not_run", link: "", coversNoRequirement: true }]), { noCi: true }],
      [proofOf([PROVEN("1"), DETAIL("1.2", { reviewPending: true })]), {}], [proofOf([DETAIL("1")]), {}], [proofOf([PROVEN("1")]), {}], [recordOf(W1, ["1.3"]), {}], [recordOf(X5, ["1.1.1", "1.3.1", "1.4.1"]), {}],
    ];
    for (const [index, [proof, options]] of cases.entries()) expect(agrees(proof, options), `case ${String(index)}`).toBe(true);
  });
});

describe("the flag comes only from the table's own detail rows (#2195's classifier)", () => {
  // Kills: the summary flagging a row the weakened-suite rules held back, or a failed row.
  it("the record carries no flag on a weakened or failed detail row", () => {
    const row = (extra: Partial<ProofRow>): ProofRow => ({ claimId: "1.2", requirement: "foo() is defined in src/a.js", evidence: [], result: "passed", notes: [NOTE], implementationDetail: true, ...extra });
    const parent: ProofRow = { claimId: "1", requirement: "It works", evidence: [{ kind: "check", label: "unit", state: "proven" }], result: "proven" };
    const flagOf = (detail: ProofRow): boolean | undefined => buildProofSummary({ table: { rows: [parent, detail], notTested: [] }, checkResults: [] }).requirements.find((entry) => entry.id === "1.2")?.implementationDetail;
    expect(flagOf(row({}))).toBe(true);
    const weakened = { result: "checked_not_proven", reason: "test_weakened_existing", kind: "test", provenBy: [], words: "Not proven: the change weakened an existing test", simulatedSignIn: false } as unknown as NonNullable<ProofRow["ruleVerdict"]>;
    expect(flagOf(row({ ruleVerdict: weakened }))).toBeUndefined();
    // Integration review 1214c (with #2206 N4): a requirement to keep behaviour whose test did not pass on the unchanged code (the behaviour changed) is never exempt either.
    const keepNotShown = { result: "checked_not_proven", reason: "test_keep_not_shown", kind: "test", provenBy: [], words: "Not proven: the behaviour should stay the same, but the test did not pass on the unchanged code, so it does not show it unchanged", simulatedSignIn: false } as unknown as NonNullable<ProofRow["ruleVerdict"]>;
    expect(flagOf(row({ ruleVerdict: keepNotShown }))).toBeUndefined();
    expect(flagOf(row({ result: "failed", evidence: [{ kind: "check", label: "unit", state: "failed" }] }))).toBeUndefined();
    const unflagged: ProofRow = { ...row({}) };
    delete unflagged.implementationDetail;
    expect(flagOf(unflagged)).toBeUndefined();
  });

  // Kills: a classifier wider than #2195's: behaviour that names a file, serves a route or maps inputs to outputs is never a detail, so it never becomes Ready by failing.
  it.each([
    "src/app.js serves GET /x with the slug.",
    "The handler in src/routes/health.ts serves GET /health returning ok.",
    "The charmap in src/charmap.js maps `ü` to `ue` in the slug.",
    "UNITS in app/durations.py maps h to 3600, m to 60 and s to 1",
    "parse_duration in app/durations.py returns 3600 for '1h'.",
    // Merge-gate review 1214: passive behaviour, access and safety words naming a file are never details.
    "A member is refused when deleting a project in src/routes/projects.ts",
    "An error message is shown when the email is invalid (src/forms/signup.tsx)",
    "Requests without a token are denied by src/middleware/auth.ts",
    "Members cannot delete projects via src/routes/projects.ts",
    "Passwords are hashed with bcrypt in src/auth/hash.ts",
    "The total is returned rounded in src/price.js",
    "Uses `rateLimit` to block more than 10 requests per minute",
  ])("adversarial behaviour leaf \"%s\": failing its review keeps the task from Ready", (text) => {
    const claims: PlanClaim[] = [{ id: "1", text: "The service answers its callers.", children: [{ id: "1.1", text: "Totals include tax." }, { id: "1.2", text }] }];
    const proof = recordOf(claims, ["1.2"]);
    expect(requirement(proof, "1.2").implementationDetail).toBeUndefined();
    expect(requirement(proof, "1.2").notes ?? []).not.toContain(NOTE);
    expect(mergeAskOf(proof).state).not.toBe("proven");
    expect(mergeProofInputsOf(mergeProofStandingOf(proof)).length).toBeGreaterThan(0);
  });

  // Kills: a detail whose parent has no proof of its own (every part a detail) flagged: #2195 keeps those parts, so they decide.
  it("a parent whose parts are all details, its own review failed: no flag, never Ready", () => {
    const claims: PlanClaim[] = [{ id: "1", text: "The price code is tidier.", children: [{ id: "1.1", text: "price() delegates to private helpers for tax and discount." }, { id: "1.2", text: "The module declares its public names in __all__." }] }];
    const proof = recordOf(claims, ["1", "1.2"]);
    expect(proof.requirements.some((entry) => entry.implementationDetail === true)).toBe(false);
    expect(mergeAskOf(proof).state).not.toBe("proven");
  });

  it("the note is the proof note's own words", () => {
    expect(proofNote("implementation_detail")).toBe(NOTE);
  });
});

// ---- the door: the merge core every route reaches (`pressMergeAsPerson`)
async function coreWorld(proof: ProofSummary) {
  const w = await mergeWorld();
  await w.seedTracking();
  const deps: MergeDependencies = { ...w.deps, proofStanding: async () => mergeProofStandingOf(proof) };
  const prepared = await prepareMerge(deps, { taskId: TASK_ID, requestId: w.requestId() });
  const accepted = (): Array<Record<string, unknown>> => (w.audit.events as unknown as Array<Record<string, unknown>>).filter((event) => event["action"] === MERGE_PROOF_ACCEPTED_AUDIT);
  const requested = async (): Promise<Array<{ details: Record<string, unknown> }>> => Promise.resolve((w.audit.events as unknown as Array<{ action?: string; details: Record<string, unknown> }>).filter((event) => event.action === "pull_request.merge_requested"));
  return { w, deps, prepared, accepted, requested };
}
const refusal = async (run: () => Promise<unknown>): Promise<string | undefined> => run().then(() => undefined, (error: { code?: string }) => error.code ?? "error");

describe("the door agrees with the card", () => {
  // Kills: the door still asking the tick where the card says Ready (or the reverse: the card Ready but the press refused).
  it("W1: the press merges with no tick and records no acceptance; a tick naming the detail is a changed count", async () => {
    const proof = recordOf(W1, ["1.3"]);
    expect(mergeAskOf(proof).state).toBe("proven");
    const stale = await coreWorld(proof);
    expect(await refusal(() => pressAsOwner(stale.deps, stale.prepared, { acceptUnchecked: 1 }))).toBe("MERGE_NOT_READY");
    const t = await coreWorld(proof);
    expect((await pressAsOwner(t.deps, t.prepared)).status).toBe("MERGED");
    expect(t.accepted()).toHaveLength(0);
    expect(OWNER_PERSON_ID).toBeTruthy();
  });

  // Kills: a merge with details not proven that leaves no trace (owner 2026-12-14: the merge audit names them), or naming them where none were left out.
  it("W1: the committed merge fact names the implementation details not proven; a fully proven merge names none", async () => {
    const t = await coreWorld(recordOf(W1, ["1.3"]));
    expect((await pressAsOwner(t.deps, t.prepared)).status).toBe("MERGED");
    const [fact] = await t.requested();
    expect(fact?.details).toMatchObject({ detailsNotProven: 1, detailIds: ["1.3"], detailsNotProvenWords: "merged with 1 implementation detail not proven: 1.3" });
    const two = await coreWorld(proofOf([PROVEN("1"), DETAIL("1.1"), DETAIL("1.2")]));
    expect((await pressAsOwner(two.deps, two.prepared)).status).toBe("MERGED");
    expect((await two.requested())[0]?.details).toMatchObject({ detailsNotProven: 2, detailIds: ["1.1", "1.2"], detailsNotProvenWords: "merged with 2 implementation details not proven: 1.1, 1.2" });
    const clean = await coreWorld(proofOf([PROVEN("1"), PROVEN("1.1")]));
    expect((await pressAsOwner(clean.deps, clean.prepared)).status).toBe("MERGED");
    const cleanFacts = await clean.requested();
    expect(cleanFacts).toHaveLength(1);
    expect(cleanFacts[0]!.details).not.toHaveProperty("detailsNotProven");
  });

  it("the words cap the ids and say how many more", () => {
    expect(mergedWithDetailsWords(3, ["1.1", "1.2"])).toBe("merged with 3 implementation details not proven: 1.1, 1.2 and 1 more");
    const ids = Array.from({ length: 25 }, (_, index) => `9.${String(index)}`);
    const standing = mergeProofStandingOf(proofOf([PROVEN("1"), ...ids.map((id) => DETAIL(id))]));
    expect(standing.detailsNotProven).toBe(25);
    expect(standing.detailIds).toHaveLength(MERGE_DETAIL_IDS_MAX);
  });

  it("a detail beside a couldn't-check behaviour: the press without the tick is refused, the tick of both merges", async () => {
    const proof = proofOf([PROVEN("1"), COULD_NOT("1.1"), DETAIL("1.2")]);
    expect(mergeAskOf(proof).state).not.toBe("proven");
    const t = await coreWorld(proof);
    expect(await refusal(() => pressAsOwner(t.deps, t.prepared))).toBe("TASK_ACTION_NEEDS_INPUT");
    expect(await refusal(() => pressAsOwner(t.deps, t.prepared, { acceptUnchecked: 1 }))).toBe("MERGE_NOT_READY");
    // OP-TICK 1225: the count alone is not taken beside a requirement that is not proven (it could have been "2 couldn't be checked" when the person looked); the count with its parts is.
    expect(await refusal(() => pressAsOwner(t.deps, t.prepared, { acceptUnchecked: 2 }))).toBe("MERGE_NOT_READY");
    expect((await pressAsOwner(t.deps, t.prepared, { acceptUnchecked: 2, acceptBasis: tickBasisOf(mergeProofStandingOf(proof)) })).status).toBe("MERGED");
    expect(t.accepted()).toHaveLength(1);
  });
});
