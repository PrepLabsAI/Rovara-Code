// Beta 1213 round 2 (X7 spring-boot): the umbrella rows 1, 2 and 3 read "the test linked to this requirement was not added or changed" while their parts (1.1, 1.1.1 ...) were Proven by the same new tests. A requirement with parts
// reads from its parts: Proven when every part is, otherwise the weakest part, never the "no test of its own" words.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, testReviewKey, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";

const taskId = "7b1c52e3-1d53-4a53-9d3b-0b6e9d0e2c23";
const now = "2026-12-13T09:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "Echo tests pass", command: { cwd: "app", executable: "vitest", args: ["run", "--reporter=json", "--outputFile=r.json"], timeoutSeconds: 120 } };
const OK = "tests/echo.test.ts::echoes the text";
const LEN = "tests/echo.test.ts::reports the length";
const OLD = "tests/echo.test.ts::an old test nobody changed";
const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: answer(true), failsForRightReason: answer(true), real: answer(true) } };
const reviewsOf = (ids: string[]): Record<string, TestReviewOutcome> => ({ [testReviewKey("proposed-1")]: REVIEWED, ...Object.fromEntries(ids.map((id) => [testReviewKeyForRequirement("proposed-1", id), REVIEWED])) });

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
const plan = (links: Record<string, string[]>): PlanDocument => ({
  schemaVersion: 1, title: "Echo endpoint", why: [{ text: "Clients echo text.", author: "Priya" }], notChanging: [], risks: [], decisions: [],
  claims: [
    { id: "1", text: "The echo endpoint answers", children: [{ id: "1.1", text: "It returns the text" }, { id: "1.2", text: "It returns the length" }] },
    { id: "2", text: "The endpoint refuses a missing text", children: [{ id: "2.1", text: "A missing text is a 400" }] },
  ],
  checks: { proposed: [SUITE], proves: { "proposed-1": ["1", "1.1", "1.2", "2", "2.1"] }, expectOnBase: { "proposed-1": "fail" } },
  provesTests: links,
});
const item = (test: string, verdict: string, reason: string) => ({ checkId: "readiness:0", label: SUITE.label, granularity: "test", test, verdict, reason });
const rows = (links: Record<string, string[]>, items: object[]) => {
  const patched = [{ path: "tests/echo.test.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+it(\"echoes the text\", () => { expect(echo(\"a\")).toBe(\"a\"); });" }];
  const proof: ProofContext = {
    plan: plan(links), planOnly: true, checkBaseRuns: { "proposed-1": "failed" },
    testProof: { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 2, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items } as never,
    testRules: { reviews: reviewsOf(["1", "1.1", "1.2", "2", "2.1"]), testSources: testSourcesOf(patched) },
  };
  const files = { files: [{ repository: "app", path: "src/echo.ts", added: 6, removed: 1 }, { repository: "app", path: "tests/echo.test.ts", added: 9, removed: 0 }], complete: true };
  return proofParts(workflow(), proof, files)!.table.rows;
};
const ruleOf = (built: ReturnType<typeof rows>) => built.map((row) => [row.claimId, row.result, row.ruleVerdict?.reason]);

describe("a requirement with parts reads from its parts", () => {
  // Kills: the parent keeping its own "test not added or changed" reading although every part is Proven.
  it("every part Proven: the parent is Proven, and never says the test was not added or changed", () => {
    const links = { "1": [OLD], "1.1": [OK], "1.2": [LEN], "2": [OLD], "2.1": [OK] };
    const built = rows(links, [item(OK, "proves_change", "assertion_failed_on_old"), item(LEN, "proves_change", "assertion_failed_on_old")]);
    expect(built.map((row) => [row.claimId, row.result])).toEqual([["1", "proven"], ["1.1", "proven"], ["1.2", "proven"], ["2", "proven"], ["2.1", "proven"]]);
    for (const row of built) expect(row.ruleVerdict?.words ?? "").not.toContain("none of the tests the change added or changed");
  });

  // Kills: the parent reading Proven (or "no test") when one part is not proven: it reads the weakest part.
  it("a part that is not proven: the parent reads that part's reason, not the 'no test' words", () => {
    const links = { "1": [OLD], "1.1": [OK], "1.2": [LEN], "2": [OLD], "2.1": [OK] };
    const built = rows(links, [item(OK, "proves_change", "assertion_failed_on_old"), item(LEN, "does_not_prove", "passed_on_old")]);
    expect(ruleOf(built)).toEqual([["1", "passed", "test_passes_without_change"], ["1.1", "proven", "test_failed_before_passes_now"], ["1.2", "passed", "test_passes_without_change"], ["2", "proven", "test_failed_before_passes_now"], ["2.1", "proven", "test_failed_before_passes_now"]]);
    expect(built[0]!.ruleVerdict!.words).not.toContain("none of the tests the change added or changed");
  });

  // Kills: a leaf's own "not added or changed" being rewritten: only a requirement WITH parts reads from them.
  it("a leaf whose own test did not change still says so", () => {
    const links = { "1": [OLD], "1.1": [OK], "1.2": [OLD], "2": [OLD], "2.1": [OK] };
    const built = rows(links, [item(OK, "proves_change", "assertion_failed_on_old")]);
    expect(ruleOf(built).find((row) => row[0] === "1.2")).toEqual(["1.2", "passed", "test_not_among_new"]);
    expect(ruleOf(built).find((row) => row[0] === "1")).toEqual(["1", "passed", "test_not_among_new"]);
  });
});
