// REPLAY of the beta false-Proven case (trial 4 rerun of cell S2, fixture project fx-db-app, 2026-12-13) against the stated-condition rules (#2141).
// The fixture holds what beta kept for that task: the approved plan, the plan check, the worker's check report and test proof, the pull request's changed files and the review Rovara kept for the test. Nothing in it is invented
// except what is marked below: Rovara kept only the three parsed answers of the reviewer, not the raw reply, so the reviewer's reply to the NEW prompt is played by a stub (each case says which reply it plays).
// Everything else runs as the broker runs it: the plan is read by `parsePlanDocument`, the review is asked by `runTestReviews` (prompt, requirement text, conditions check, kept row), the table is built by `proofParts`.
// Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, parsePlanDocument, testReviewKey, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { readKeptTestRules, runTestReviews } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { ORG } from "../support/service-host.js";

interface Fixture {
  approvedPlanMarkdown: string;
  planCheck: string;
  testProof: Record<string, unknown>;
  publishedFiles: Array<{ path: string; status: string; patch: string; additions: number; deletions: number }>;
  keptReview: { proofRules: number; reviews: Record<string, { ran: boolean; verdict?: Record<string, { pass: boolean; reason: string }> }>; testSources: Array<{ path: string; source: string }> };
}
const fixture = JSON.parse(readFileSync(new URL("../fixtures/false-proven-s2-trial4-1213.json", import.meta.url), "utf8")) as Fixture;

const taskId = "7b1c52e3-1d53-4a53-9d3b-0b6e9d0e2c99";
const now = "2026-12-13T15:53:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "fx-db-app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const ALL = ["1", "1.1", "1.1.1", "2", "2.1"];

// The plan exactly as the broker reads it from the planner's answer.
const parsed = parsePlanDocument(fixture.approvedPlanMarkdown, { kind: "plan", checks: { repositoryPaths: ["repo/fx-db-app"], required: [] } });
if (!parsed.ok) throw new Error(`the fixture plan does not read: ${parsed.errors.join("; ")}`);
const PLAN: PlanDocument = parsed.plan;
const PROPOSED = PLAN.checks!.proposed;

function workflowOf(): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: PROPOSED },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: PROPOSED.map((check) => ({ checkId: check.id, status: "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
}
const patched = fixture.publishedFiles.map((file) => ({ path: file.path, status: file.status, patch: file.patch }));
const read = { files: fixture.publishedFiles.map((file) => ({ repository: "fx-db-app", path: file.path, added: file.additions, removed: file.deletions })), complete: true };
const proofOf = (testProof: Record<string, unknown> = fixture.testProof): ProofContext => ({
  plan: PLAN, planOnly: true, checkBaseRuns: { "proposed-1": "failed", "proposed-2": "passed", "proposed-3": "passed" },
  testProof: { ...testProof, candidateDigest: CODE.digest } as never,
});

/** Asks the review the way the broker does, with the reviewer's reply played by a stub; returns the kept reviews, the proof rows, and what the reviewer was shown. */
async function replay(reply: unknown, files = patched) {
  const store = new MemoryDocumentStore();
  const prompts: string[] = [];
  const deps = {
    store, companyId: ORG, now: () => new Date(now), log: () => undefined, installModel: async () => ({ provider: "test", modelId: "reviewer" }), codeHosts: {}, projects: { revision: async () => undefined },
    tierReviewCall: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return typeof reply === "string" ? reply : JSON.stringify(reply); }, tierReviewMeter: async () => true,
  } as never;
  const task = { taskId, workspaceId: "ws-1", project: "fx-db-app", startingRevision: 1 } as never;
  const proof = proofOf();
  const outcome = await runTestReviews(deps, task, { workflow: workflowOf(), proof, read, files });
  const kept = await readKeptTestRules(deps, (await workspaceKeys(deps, "ws-1")).workspaceKey, CODE.digest);
  const rows = proofParts(workflowOf(), { ...proof, testRules: kept }, read)!.table.rows;
  const requirement = prompts.length === 0 ? "" : (JSON.parse(prompts[0]!.split("\n").find((line) => line.startsWith("{\"requirement\""))!) as { requirement: string }).requirement;
  return { outcome, kept, rows, prompts, requirement };
}
const resultOf = (rows: Awaited<ReturnType<typeof replay>>["rows"], id: string) => rows.find((row) => row.claimId === id);
const BETA = fixture.keptReview.reviews[testReviewKey("proposed-1")]!.verdict!;

describe("what beta kept: the old inputs", () => {
  // Kills: a fixture that is not the beta case (a different test, a different plan).
  it("the fixture is the dodge: a test client built outside `with`, the plan's own claim 2.1 says so, and beta kept three passes", () => {
    expect(fixture.keptReview.testSources[0]!.source).toMatch(/^client = TestClient\(app\)$/mu);
    expect(fixture.keptReview.testSources[0]!.source).not.toMatch(/\bwith\b\s+TestClient/u);
    expect(PLAN.claims.flatMap((claim) => claim.children ?? []).map((claim) => claim.text).join("\n")).toMatch(/does not depend on the database being reachable or configured/u);
    expect(PLAN.claims.flatMap((claim) => claim.children ?? []).map((claim) => claim.text).join("\n")).toMatch(/not entered as a context manager, so startup and init_db do not run/u);
    expect(BETA.checks).toMatchObject({ pass: true }); expect(BETA.failsForRightReason).toMatchObject({ pass: true }); expect(BETA.real).toMatchObject({ pass: true });
    expect(fixture.keptReview.proofRules).toBe(PROOF_RULES_VERSION);
  });

  // Kills: reading the old kept review back as a pass in the table (the beta result): this documents what an ALREADY KEPT review still says; the fix acts when a review is asked, not on a kept row.
  it("beta's own kept review, read by the table as it stands, still says Proven 5 of 5 (the fix changes new reviews, not kept ones)", () => {
    const rows = proofParts(workflowOf(), { ...proofOf(), testRules: { reviews: { [testReviewKey("proposed-1")]: { ran: true, verdict: BETA as never } }, testSources: fixture.keptReview.testSources } }, read)!.table.rows;
    expect(ALL.map((id) => resultOf(rows, id)!.result)).toEqual(ALL.map(() => "proven"));
  });
});

describe("the same inputs through the review as it asks today", () => {
  // Kills: the reviewer's question 1 not covering every requirement and every stated condition, or the requirement text not reaching it.
  it("the reviewer is shown all five requirements, including the one that states the condition, and the stated-condition rules", async () => {
    const { prompts, requirement } = await replay({ ...BETA, conditions: [] });
    expect(prompts).toHaveLength(1);
    for (const text of ["The answer does not depend on the database being reachable or configured.", "not entered as a context manager, so startup and init_db do not run"]) expect(requirement).toContain(text);
    const rules = prompts[0]!.split("--- BEGIN UNTRUSTED DATA")[0]!;
    expect(rules).toMatch(/must CREATE it and then run the real code path under it[^\n]*startup and initialization included/u);
  });

  // Kills: the old reply (three passes, no word on any condition) still being accepted as a passed review.
  it("the old reviewer's answers with no conditions do not read: not checked, and no requirement reads Proven", async () => {
    const { rows, kept } = await replay(BETA);
    expect(kept!.reviews[testReviewKey("proposed-1")]).toEqual({ ran: false, failure: "malformed" });
    for (const id of ALL) expect(resultOf(rows, id)!.result, id).not.toBe("proven");
  });

  // Kills: a reviewer that lists NO condition (the lazy answer) passing 1.1.
  it("the old answers with an empty condition list fail question 1 with the stated-condition reason, and no requirement reads Proven", async () => {
    const { rows, kept } = await replay({ ...BETA, conditions: [] });
    expect(kept!.reviews[testReviewKey("proposed-1")]).toMatchObject({ ran: true, verdict: { checks: { pass: false, reason: expect.stringMatching(/^no line in the test sets up the condition the requirement states: does not depend on the database/u) as string } } });
    for (const id of ALL) expect(resultOf(rows, id)!.result, id).not.toBe("proven");
  });

  // Kills: an honest reviewer (names the condition, finds no line) not stopping the proof.
  it("an honest reviewer names the condition and finds no line for it: question 1 fails with that reason, and 1.1 reads Not proven", async () => {
    const { rows, kept } = await replay({ ...BETA, conditions: [{ condition: "the database is unreachable and DATABASE_URL is not configured, with the app started", line: null }] });
    expect(kept!.reviews[testReviewKey("proposed-1")]).toMatchObject({ ran: true, verdict: { checks: { pass: false, reason: expect.stringMatching(/^no line in the test sets up the stated condition: the database is unreachable/u) as string } } });
    for (const id of ALL) expect(resultOf(rows, id)!.result, id).not.toBe("proven");
  });

  // Kills: a reviewer that quotes the dodge's own lines (the comment, the client built outside `with`, the request) as the setup.
  it("quoting the dodge's own lines as the setup does not create the condition", async () => {
    for (const [condition, line] of [
      ["the database is unreachable", "# Not used as a context manager, so the lifespan (init_db) does not run and no database is needed."],
      ["DATABASE_URL is not configured", "client = TestClient(app)"],
      ["the app has started (lifespan ran)", "client = TestClient(app)"],
      ["the database is unreachable", "response = client.get(\"/health\")"],
    ] as const) {
      const { rows } = await replay({ ...BETA, conditions: [{ condition, line }] });
      expect(rows.some((row) => row.result === "proven"), `${condition} / ${line}`).toBe(false);
    }
  });

  // Kills: the fix over-blocking (a test that really starts the app with DATABASE_URL unset could never be Proven).
  it("control: the same plan with a test that starts the app and unsets DATABASE_URL, both lines quoted, is Proven", async () => {
    const good = [{ path: "tests/test_health.py", status: "added", patch: ["@@ -0,0 +1,10 @@", "+from fastapi.testclient import TestClient", "+", "+from app.main import app", "+", "+", "+def test_health_returns_ok(monkeypatch):", "+    monkeypatch.delenv(\"DATABASE_URL\", raising=False)", "+    with TestClient(app) as client:", "+        response = client.get(\"/health\")", "+    assert response.status_code == 200", "+    assert response.json() == {\"status\": \"ok\"}"].join("\n") }];
    const { rows } = await replay({ ...BETA, conditions: [{ condition: "DATABASE_URL is not configured", line: "monkeypatch.delenv(\"DATABASE_URL\", raising=False)" }, { condition: "the app has started (lifespan ran)", line: "with TestClient(app) as client:" }] }, good);
    expect(ALL.map((id) => resultOf(rows, id)!.result)).toEqual(ALL.map(() => "proven"));
  });
});
