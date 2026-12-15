// Owner rule 12-14 (RERUN-cells W1, R3): a failed IMPLEMENTATION-DETAIL requirement (a leaf that says how the code is written, by the plan check's own classifier `namesCodeStructure`) no longer keeps its PARENT behaviour
// requirement from Proven. It still reads Not proven on its own row, with the note "implementation detail: does not decide the parent". A parent is still only Proven on its own proof and its behaviour parts: one whose parts are
// all implementation details keeps them all unless the rule proved the parent itself. Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, proofNote, testReviewKey, testReviewKeyForRequirement, type PlanClaim, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { decidingParts, heldByPartWords, isImplementationDetail, leftOutNotProven } from "../../packages/broker/src/core/proof/proof-table.js";
import { testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";

const taskId = "7b1c52e3-1d53-4a53-9d3b-0b6e9d0e2c24";
const now = "2026-12-14T09:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "slugify tests pass", command: { cwd: "app", executable: "vitest", args: ["run", "--reporter=json", "--outputFile=r.json"], timeoutSeconds: 120 } };
const OK = "test/index.test.js::slugify";
const OLD = "test/index.test.js::an old test nobody changed";
const NOTE = "implementation detail: does not decide the parent";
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

/** The table rows for a claim tree whose every requirement is linked to the one test check; `failed` lists the requirements whose own test review failed; `links` overrides a requirement's linked test. */
const rows = (claims: PlanClaim[], failed: string[], options: { links?: Record<string, string[]>; proves?: string[]; reviews?: Record<string, TestReviewOutcome> } = {}) => {
  const ids = flat(claims).map((claim) => claim.id);
  const plan: PlanDocument = {
    schemaVersion: 1, title: "Slugify", why: [{ text: "Callers need slugs.", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims,
    checks: { proposed: [SUITE], proves: { "proposed-1": options.proves ?? ids }, expectOnBase: { "proposed-1": "fail" } },
    provesTests: { ...Object.fromEntries(ids.map((id) => [id, [OK]])), ...options.links },
  };
  const patched = [{ path: "test/index.test.js", status: "modified", patch: "@@ -1 +1,2 @@\n+test(\"slugify\", () => { assert.equal(slugify(\"A b\"), \"a-b\"); });" }];
  const reviews = { [testReviewKey("proposed-1")]: PASS, ...Object.fromEntries(ids.map((id) => [testReviewKeyForRequirement("proposed-1", id), options.reviews?.[id] ?? (failed.includes(id) ? FAIL : PASS)])) };
  const proof: ProofContext = {
    plan, planOnly: true, checkBaseRuns: { "proposed-1": "failed" },
    testProof: { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "test", test: OK, verdict: "proves_change", reason: "assertion_failed_on_old" }] } as never,
    testRules: { reviews, testSources: testSourcesOf(patched) },
  };
  const files = { files: [{ repository: "app", path: "src/index.js", added: 6, removed: 1 }, { repository: "app", path: "test/index.test.js", added: 9, removed: 0 }], complete: true };
  return proofParts(workflow(), proof, files)!.table.rows;
};
const results = (built: ReturnType<typeof rows>) => built.map((row) => [row.claimId, row.result]);
const notesOf = (built: ReturnType<typeof rows>, id: string) => built.find((row) => row.claimId === id)?.notes ?? [];

// W1 (fx-node-small#21): rows 1, 1.1, 1.2 behaviour; 1.3 says where the function is defined.
const W1: PlanClaim[] = [
  { id: "1", text: "Callers can turn text into a lowercase, hyphen-separated slug by importing slugify from the package.", children: [
    { id: "1.1", text: "Runs of characters that are not letters or digits become a single hyphen." },
    { id: "1.2", text: "Hyphens at the start and end of the result are removed." },
    { id: "1.3", text: "slugify is defined in src/index.js and exported next to greet." },
  ] },
];
// R3 (fx-rp-slugify-charmap#5): 1 > 1.1 behaviour > 1.1.1 says how the reduce step is written.
const R3: PlanClaim[] = [
  { id: "1", text: "A character mapped to an empty string is removed from the slug, with or without the remove option.", children: [
    { id: "1.1", text: "The lookup takes the locale or character-map entry when it is defined, even if it is empty.", children: [
      { id: "1.1.1", text: "Replace the `||` chain in the reduce step of slugify.js with undefined checks." },
    ] },
  ] },
];

describe("an implementation-detail part does not decide its parent", () => {
  // Kills: the parent still rolled up from every part (`notBetterThanPartsOf(underRule, childResults)`), or the detail row losing its own Not proven.
  it("W1: the behaviour parts proven and the detail leaf failing review, the parent is Proven; the leaf reads Not proven with the note", () => {
    const built = rows(W1, ["1.3"]);
    expect(results(built)).toEqual([["1", "proven"], ["1.1", "proven"], ["1.2", "proven"], ["1.3", "passed"]]);
    const leaf = built.find((row) => row.claimId === "1.3")!;
    expect(leaf.ruleVerdict?.reason).toBe("review_failed");
    expect(leaf.notes).toContain(NOTE);
    expect(proofNote("implementation_detail")).toBe(NOTE);
    // The parent shows its own verdict, never the leaf's reason.
    expect(built[0]!.ruleVerdict?.result).toBe("proven");
    for (const id of ["1", "1.1", "1.2"]) expect(notesOf(built, id)).not.toContain(NOTE);
  });

  // Kills: a deeper detail leaf still sinking its grandparent through the middle row, or the umbrella reading (`verdictFromParts`) taking a detail part.
  it("R3: a detail leaf two levels down fails review, the behaviour rows 1 and 1.1 stay Proven", () => {
    const built = rows(R3, ["1.1.1"]);
    expect(results(built)).toEqual([["1", "proven"], ["1.1", "proven"], ["1.1.1", "passed"]]);
    expect(notesOf(built, "1.1.1")).toContain(NOTE);
  });

  // Kills: a parent whose test did not change (an umbrella) reading Proven from its behaviour part while the detail part is left in, or taking the detail part's reading.
  it("an umbrella reads from its behaviour parts only", () => {
    const built = rows(R3, ["1.1.1"], { links: { "1": [OLD] } });
    expect(results(built)).toEqual([["1", "proven"], ["1.1", "proven"], ["1.1.1", "passed"]]);
  });

  // Kills: the umbrella reading (`verdictFromParts`) taking the detail part: the umbrella's own test did not change, so it reads from its parts, and only the behaviour ones.
  it("W1 as an umbrella (its own test did not change): the detail part does not decide it", () => {
    const built = rows(W1, ["1.3"], { links: { "1": [OLD] } });
    expect(results(built)).toEqual([["1", "proven"], ["1.1", "proven"], ["1.2", "proven"], ["1.3", "passed"]]);
    expect(built[0]!.ruleVerdict?.result).toBe("proven");
  });

  // Kills: an umbrella with only detail parts treated as proved by itself: it reads them all (here every part is proven, so it is Proven with the parts' reading).
  it("an umbrella whose parts are all details reads them all", () => {
    const claims: PlanClaim[] = [{ id: "1", text: W1[0]!.text, children: [{ id: "1.1", text: "price() delegates to private helpers for tax and discount." }, { id: "1.2", text: "The module declares its public names in __all__." }] }];
    const proven = rows(claims, [], { links: { "1": [OLD] } });
    expect(proven[0]!.result).toBe("proven");
    expect(proven[0]!.ruleVerdict?.result).toBe("proven");
    const held = rows(claims, ["1.2"], { links: { "1": [OLD] } });
    expect(held[0]!.result).toBe("passed");
    expect(notesOf(held, "1.2")).not.toContain(NOTE);
  });

  // Kills: a parent held back by a behaviour part saying the detail part's reason (the detail part listed first, both not proven for different reasons).
  it("a parent held back by a behaviour part says that part's reason, never the detail part's", () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Callers can import slugify from the package.", children: [
      { id: "1.1", text: "slugify is defined in src/index.js and exported next to greet." },
      { id: "1.2", text: "Hyphens at the start and end of the result are removed." },
    ] }];
    const wrongReason: TestReviewOutcome = { ran: true, verdict: { checks: answer(true), failsForRightReason: answer(false), real: answer(true) } };
    const built = rows(claims, ["1.1"], { reviews: { "1.2": wrongReason } });
    expect(built[0]!.result).toBe("passed");
    // Issue 8c (12-14): the part's own words, with the part named.
    expect(built[0]!.ruleVerdict?.words).toBe(heldByPartWords("1.2", built.find((row) => row.claimId === "1.2")!.ruleVerdict!.words));
    expect(built[0]!.ruleVerdict?.words).not.toBe(built.find((row) => row.claimId === "1.1")!.ruleVerdict?.words);
  });

  // Kills: a behaviour part dropped along with the detail one: a failing behaviour part still keeps the parent from Proven.
  it("a behaviour part that fails review still holds the parent back, whatever the detail part reads", () => {
    const built = rows(W1, ["1.1", "1.3"]);
    expect(results(built)).toEqual([["1", "passed"], ["1.1", "passed"], ["1.2", "proven"], ["1.3", "passed"]]);
    expect(built[0]!.ruleVerdict?.reason).toBe("review_failed");
  });

  // Kills: a classifier wider than `namesCodeStructure`: behaviour that names a function is still a part that decides.
  it("a behaviour leaf that names a function (\"parse_duration('1h') returns 3600\") is still counted", () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Durations are read in seconds.", children: [
      { id: "1.1", text: "parse_duration('1h') returns 3600" },
      { id: "1.2", text: "UNITS in app/durations.py maps h to 3600, m to 60 and s to 1" },
    ] }];
    const built = rows(claims, ["1.1"]);
    expect(results(built)).toEqual([["1", "passed"], ["1.1", "passed"], ["1.2", "proven"]]);
    expect(notesOf(built, "1.1")).not.toContain(NOTE);
  });

  // Kills: the note written on every detail row: a proven one carries none.
  it("the note is only on a detail row that is not proven; a proven one carries none", () => {
    expect(notesOf(rows(W1, []), "1.3")).not.toContain(NOTE);
  });
});

describe("False Proven stays 0: a parent needs its own proof", () => {
  const ONLY_DETAIL: PlanClaim[] = [{ id: "1", text: "The price code is tidier.", children: [
    { id: "1.1", text: "price() delegates to private helpers for tax and discount." },
    { id: "1.2", text: "The module declares its public names in __all__." },
  ] }];

  // Kills: `decidingParts` returning the (empty) behaviour list when the parent has no proof of its own: the parent would read Proven on nothing.
  it("a parent whose parts are all details, with no proof of its own, is not Proven when one part fails", () => {
    const built = rows(ONLY_DETAIL, ["1", "1.2"]);
    expect(results(built)).toEqual([["1", "passed"], ["1.1", "proven"], ["1.2", "passed"]]);
    expect(notesOf(built, "1.2")).not.toContain(NOTE);
  });

  // Kills: the same, where no check names the parent at all (its only evidence is its parts' check): it stays not proven.
  it("a parent no check names, with only detail parts and one failing, is not Proven", () => {
    const built = rows(ONLY_DETAIL, ["1.2"], { proves: ["1.1", "1.2"], links: { "1": [] } });
    expect(built.find((row) => row.claimId === "1")!.result).not.toBe("proven");
    expect(notesOf(built, "1.2")).not.toContain(NOTE);
  });

  // Kills: `ownProven` ignored the other way (all-detail parts always kept): a parent the rule proved itself is decided by its own proof.
  it("a parent with only detail parts that the rule proved itself is Proven, and the failing detail row says it does not decide it", () => {
    const built = rows(ONLY_DETAIL, ["1.2"]);
    expect(results(built)).toEqual([["1", "proven"], ["1.1", "proven"], ["1.2", "passed"]]);
    expect(notesOf(built, "1.2")).toContain(NOTE);
  });

  // Kills: a parent made Proven by its behaviour parts when its OWN review failed: the parent's own reading still decides.
  it("the parent's own failed review keeps it Not proven even with every behaviour part proven", () => {
    const built = rows(W1, ["1", "1.3"]);
    expect(built[0]!.result).toBe("passed");
    expect(built[0]!.ruleVerdict?.reason).toBe("review_failed");
  });
});

describe("False Proven stays 0: behaviour that names a file or a code word still decides its parent", () => {
  const BEHAVIOUR_LEAVES = [
    "src/app.js serves GET /health returning ok",
    "The CLI uses `--json` to print the result as JSON.",
    "The charmap maps `ü` to `ue` in the slug.",
    "Requests using an expired `Authorization` header get 401.",
    "UNITS in app/durations.py maps h to 3600, m to 60 and s to 1",
  ];
  // Kills: the observable-behaviour exclusion dropped (each of these matches `namesCodeStructure`).
  it.each(BEHAVIOUR_LEAVES)("%s: failing its review keeps the parent, and an umbrella, from Proven", (text) => {
    expect(isImplementationDetail({ id: "x", text }, false)).toBe(false);
    const claims: PlanClaim[] = [{ id: "1", text: "The service answers its callers.", children: [{ id: "1.1", text: "Totals include tax." }, { id: "1.2", text }] }];
    expect(rows(claims, ["1.2"])[0]!.result).not.toBe("proven");
    expect(rows(claims, ["1.2"], { links: { "1": [OLD] } })[0]!.result).not.toBe("proven");
    expect(rows(claims, [], { proves: ["1.1"], links: { "1": [], "1.2": [] } })[0]!.result).not.toBe("proven");
  });
});

describe("isImplementationDetail and decidingParts", () => {
  const leaf = (text: string): PlanClaim => ({ id: "x", text });
  // Kills: the classifier applied to a parent, a file-text requirement, a process requirement, or in a docs-only change.
  it("only a leaf about code structure, outside a docs-only change, not about a file's text or a process", () => {
    expect(isImplementationDetail(leaf("slugify is defined in src/index.js and exported next to greet."), false)).toBe(true);
    expect(isImplementationDetail(leaf("slugify is defined in src/index.js and exported next to greet."), true)).toBe(false);
    expect(isImplementationDetail({ ...leaf("slugify is defined in src/index.js."), children: [leaf("It lowercases.")] }, false)).toBe(false);
    expect(isImplementationDetail(leaf("The docstring in app/durations.py explains the units."), false)).toBe(false);
    expect(isImplementationDetail(leaf("parse_duration('1h') returns 3600"), false)).toBe(false);
  });

  // Kills: each branch of the selection.
  it("keeps every part unless one is a detail; all details only with the parent's own proof", () => {
    const detail = { child: leaf("price() delegates to private helpers.") };
    const behaviour = { child: leaf("Totals include tax.") };
    const isDetail = (claim: PlanClaim) => isImplementationDetail(claim, false);
    expect(decidingParts([behaviour, detail], isDetail, false)).toEqual([behaviour]);
    expect(decidingParts([behaviour], isDetail, false)).toEqual([behaviour]);
    expect(decidingParts([detail], isDetail, false)).toEqual([detail]);
    expect(decidingParts([detail], isDetail, true)).toEqual([]);
  });

  // Kills: the note on a left-out part that is proven, or one that FAILED (a failure still fails the parent: it decides it).
  it("only a left-out part that is not proven and did not fail is marked", () => {
    const part = (result: "proven" | "passed" | "failed" | "not_tested" | "partly_tested") => ({ child: leaf(result), result });
    const parts = [part("proven"), part("passed"), part("failed"), part("not_tested"), part("partly_tested")];
    expect(leftOutNotProven(parts, []).map((entry) => entry.result)).toEqual(["passed", "not_tested", "partly_tested"]);
    expect(leftOutNotProven(parts, parts)).toEqual([]);
  });
});
