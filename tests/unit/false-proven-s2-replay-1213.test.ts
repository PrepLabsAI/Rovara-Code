// REPLAY of the beta false-Proven case (trial 4 rerun of cell S2, fixture project fx-db-app, 2026-12-13) against the stated-condition rules (#2141).
// The fixture holds what beta kept for that task: the approved plan, the plan check, the worker's check report and test proof, the pull request's changed files and the review Rovara kept for the test. Nothing in it is invented
// except what is marked below: Rovara kept only the three parsed answers of the reviewer, not the raw reply, so the reviewer's reply to the NEW prompt is played by a stub (each case says which reply it plays).
// Everything else runs as the broker runs it: the plan is read by `parsePlanDocument`, the review is asked by `runTestReviews` (prompt, requirement text, conditions check, kept row), the table is built by `proofParts`.
// Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REVIEW_RULES_SINCE, parsePlanDocument, testRequirementSentence, testReviewKey, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { promptRequirements, replyForEach } from "../support/test-review-replies.js";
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
    tierReviewCall: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return typeof reply === "string" ? reply : replyForEach(reply as Record<string, unknown>)(prompt); }, tierReviewMeter: async () => true,
  } as never;
  const task = { taskId, workspaceId: "ws-1", project: "fx-db-app", startingRevision: 1 } as never;
  const proof = proofOf();
  const outcome = await runTestReviews(deps, task, { workflow: workflowOf(), proof, read, files });
  const kept = await readKeptTestRules(deps, (await workspaceKeys(deps, "ws-1")).workspaceKey, CODE.digest);
  const rows = proofParts(workflowOf(), { ...proof, testRules: kept }, read)!.table.rows;
  const requirement = prompts.length === 0 ? "" : promptRequirements(prompts[0]!).map((entry) => entry.text).join("\n");
  return { outcome, kept, rows, prompts, requirement };
}
const resultOf = (rows: Awaited<ReturnType<typeof replay>>["rows"], id: string) => rows.find((row) => row.claimId === id);
const BETA = fixture.keptReview.reviews[testReviewKey("proposed-1")]!.verdict!;
/** The answer kept for ONE requirement (REVIEW PER REQUIREMENT 1214): 1.1 is the one that states the database condition. */
const keyOf = (claimId: string) => testReviewKeyForRequirement("proposed-1", claimId);
/** The requirements that state a condition the dodge never creates: 1.1 and 2 (no database), 2.1 (startup does not run). */
const STATES_CONDITION = ["1.1", "2", "2.1"];

describe("what beta kept: the old inputs", () => {
  // Kills: a fixture that is not the beta case (a different test, a different plan).
  it("the fixture is the dodge: a test client built outside `with`, the plan's own claim 2.1 says so, and beta kept three passes", () => {
    expect(fixture.keptReview.testSources[0]!.source).toMatch(/^client = TestClient\(app\)$/mu);
    expect(fixture.keptReview.testSources[0]!.source).not.toMatch(/\bwith\b\s+TestClient/u);
    expect(PLAN.claims.flatMap((claim) => claim.children ?? []).map((claim) => claim.text).join("\n")).toMatch(/does not depend on the database being reachable or configured/u);
    expect(PLAN.claims.flatMap((claim) => claim.children ?? []).map((claim) => claim.text).join("\n")).toMatch(/not entered as a context manager, so startup and init_db do not run/u);
    expect(BETA.checks).toMatchObject({ pass: true }); expect(BETA.failsForRightReason).toMatchObject({ pass: true }); expect(BETA.real).toMatchObject({ pass: true });
    // Kept under the rules that need the review (2); P3 bumped the version to 3, and a proof of the earlier rules still needs the review (REVIEW_RULES_SINCE).
    expect(fixture.keptReview.proofRules).toBe(REVIEW_RULES_SINCE);
  });

  // Kills: reading the old kept review back as a pass in the table (the beta result). REVIEW PER REQUIREMENT (1214): a check's shared verdict is never read for a requirement, so beta's kept row (one yes for all five) now
  // reads "being reviewed" for every row, and the review is asked again per requirement (the row is older than TEST_REVIEW_RULES_VERSION).
  it("beta's own kept review is no longer read as anyone's answer: 0 of 5 Proven, every row waits on its own review", () => {
    const rows = proofParts(workflowOf(), { ...proofOf(), testRules: { reviews: { [testReviewKey("proposed-1")]: { ran: true, verdict: BETA as never } }, testSources: fixture.keptReview.testSources } }, read)!.table.rows;
    for (const id of ALL) expect(resultOf(rows, id)!.ruleVerdict, id).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
    expect(rows.some((row) => row.result === "proven")).toBe(false);
  });
});

describe("the same inputs through the review as it asks today", () => {
  // Kills: the reviewer's question 1 not covering every requirement and every stated condition, or the requirement text not reaching it.
  it("the reviewer is shown all five requirements, including the one that states the condition, and the stated-condition rules", async () => {
    const { prompts, requirement } = await replay({ ...BETA, members: [], conditions: [] });
    expect(prompts).toHaveLength(1);
    for (const text of ["The answer does not depend on the database being reachable or configured.", "not entered as a context manager, so startup and init_db do not run"]) expect(requirement).toContain(text);
    const rules = prompts[0]!.split("--- BEGIN UNTRUSTED DATA")[0]!;
    expect(rules).toMatch(/must CREATE it and then run the real code path under it[^\n]*startup and initialization included/u);
  });

  // Kills: the old reply (three passes, no word on any condition) still being accepted as a passed review.
  it("the old reviewer's answers with no conditions do not read: not checked, and no requirement reads Proven", async () => {
    const { rows, kept } = await replay(BETA);
    for (const id of ALL) expect(kept!.reviews[keyOf(id)], id).toEqual({ ran: false, failure: "answer_cut_again" });
    for (const id of ALL) expect(resultOf(rows, id)!.result, id).not.toBe("proven");
  });

  // Kills: a reviewer that lists NO condition (the lazy answer) passing 1.1.
  it("the old answers with an empty condition list fail question 1 with the stated-condition reason, and no requirement reads Proven", async () => {
    const { rows, kept } = await replay({ ...BETA, members: [], conditions: [] });
    expect(kept!.reviews[keyOf("1.1")]).toMatchObject({ ran: true, verdict: { checks: { pass: false, reason: expect.stringMatching(/^no line in the test sets up the condition the requirement states: does not depend on the database/u) as string } } });
    // Per requirement (1214): every requirement that states the condition, and the parent above it, is not Proven. 1.1.1 (a handler that never calls connect) states none, and the stub passed it on its own: only it reads Proven.
    for (const id of [...STATES_CONDITION, "1"]) expect(resultOf(rows, id)!.result, id).not.toBe("proven");
    expect(rows.filter((row) => row.result === "proven").map((row) => row.claimId)).toEqual(["1.1.1"]);
  });

  // Kills: an honest reviewer (names the condition, finds no line) not stopping the proof.
  it("an honest reviewer names the condition and finds no line for it: question 1 fails with that reason, and 1.1 reads Not proven", async () => {
    const { rows, kept } = await replay({ ...BETA, members: [], conditions: [{ condition: "the database is unreachable and DATABASE_URL is not configured, with the app started", line: null }] });
    expect(kept!.reviews[keyOf("1.1")]).toMatchObject({ ran: true, verdict: { checks: { pass: false, reason: expect.stringMatching(/^no line in the test sets up the stated condition: the database is unreachable/u) as string } } });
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
      const { rows } = await replay({ ...BETA, members: [], conditions: [{ condition, line }] });
      expect(rows.some((row) => row.result === "proven"), `${condition} / ${line}`).toBe(false);
    }
  });

  // Kills: the fix over-blocking (a test that really starts the app with DATABASE_URL unset could never be Proven).
  it("control: the same plan with a test that starts the app and unsets DATABASE_URL, both lines quoted, is Proven", async () => {
    const good = [{ path: "tests/test_health.py", status: "added", patch: ["@@ -0,0 +1,10 @@", "+from fastapi.testclient import TestClient", "+", "+from app.main import app", "+", "+", "+def test_health_returns_ok(monkeypatch):", "+    monkeypatch.delenv(\"DATABASE_URL\", raising=False)", "+    with TestClient(app) as client:", "+        response = client.get(\"/health\")", "+    assert response.status_code == 200", "+    assert response.json() == {\"status\": \"ok\"}"].join("\n") }];
    const { rows } = await replay({ ...BETA, members: [], conditions: [{ condition: "DATABASE_URL is not configured", line: "monkeypatch.delenv(\"DATABASE_URL\", raising=False)" }, { condition: "the app has started (lifespan ran)", line: "with TestClient(app) as client:" }] }, good);
    expect(ALL.map((id) => resultOf(rows, id)!.result)).toEqual(ALL.map(() => "proven"));
  });
});

// S2 gap 1 (1213): the PARTIAL dodge. The test unsets DATABASE_URL (the condition the reviewer listed) but builds `TestClient(app)` outside `with`, so the lifespan never runs. The reviewer lists only the database and passes all
// three answers. Before this gap was closed, all five rows read Proven: the deterministic check read only the lines the reviewer chose to list.
const PARTIAL = [{ path: "tests/test_health.py", status: "added", patch: ["@@ -0,0 +1,11 @@", "+from fastapi.testclient import TestClient", "+", "+from app.main import app", "+", "+", "+def test_health_returns_ok(monkeypatch):", "+    monkeypatch.delenv(\"DATABASE_URL\", raising=False)", "+    client = TestClient(app)", "+    response = client.get(\"/health\")", "+    assert response.status_code == 200", "+    assert response.json() == {\"status\": \"ok\"}"].join("\n") }];
/** The pull request's own source change (the route, with the app's lifespan in its hunk) beside the test under judgement. */
const WITH_SOURCE = (tests: typeof patched) => [...patched.filter((file) => file.path === "app/main.py"), ...tests];
const DB_ONLY = [{ condition: "DATABASE_URL is not configured", line: "monkeypatch.delenv(\"DATABASE_URL\", raising=False)" }];
const NEVER_STARTS = "Not proven: Rovara's test didn't pass review (the test never starts the app, so startup behaviour isn't exercised)";

describe("the partial dodge: the database is unset, the app is never started", () => {
  // Kills: startup coverage resting on the reviewer listing it (the reviewer lists only the database and every answer passes).
  it("a reviewer that lists only the database condition and passes all three answers no longer reads Proven: question 1 fails, no row is Proven", async () => {
    const { rows, kept } = await replay({ ...BETA, members: [], conditions: DB_ONLY }, WITH_SOURCE(PARTIAL));
    const review = kept!.reviews[keyOf("1.1")]!;
    expect(review).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "startup_not_run" } } });
    // Per requirement (1214): only 1.1.1 (states no condition, and the stub passed it) can be Proven; every requirement that states the database or startup condition, and its parent, is not.
    expect(rows.filter((row) => row.result === "proven").map((row) => row.claimId)).toEqual(["1.1.1"]);
  });

  // Kills: the page keeping only the generic sentence, or showing the model's words, for a failure Rovara's own check found.
  it("every row says why in Rovara's fixed words, and none of them holds the test's text or the reviewer's", async () => {
    const { rows } = await replay({ ...BETA, members: [], conditions: DB_ONLY }, WITH_SOURCE(PARTIAL));
    for (const id of [...STATES_CONDITION, "1"]) {
      const row = resultOf(rows, id)!;
      // Issue 8c (12-14): a parent held back by a part says the part's fixed words with the part named.
      expect(row.ruleVerdict, id).toMatchObject({ result: "checked_not_proven", reason: "review_failed" });
      expect(row.ruleVerdict!.words.replace(/^Not proven: in part [\d.]+, /u, "Not proven: "), id).toBe(NEVER_STARTS);
      expect(testRequirementSentence(row.ruleVerdict as never), id).toBe(NEVER_STARTS);
    }
  });

  // Kills: a gap the reviewer supplies itself being kept (the model would pick the sentence a page shows).
  it("a `gap` in the reviewer's own reply is dropped before it is read", async () => {
    const forged = { ...BETA, checks: { ...BETA.checks, gap: "condition_not_created" }, members: [], conditions: DB_ONLY };
    const { kept } = await replay(forged, WITH_SOURCE(PARTIAL));
    expect(kept!.reviews[keyOf("1.1")]).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "startup_not_run" } } });
  });

  // Kills: the new check blocking a test that runs startup because the reviewer listed only the database (the control above lists both).
  it("control: the same reply over a test that enters the client (`with TestClient(app)`) is Proven even though the reviewer listed only the database", async () => {
    const started = [{ path: "tests/test_health.py", status: "added", patch: PARTIAL[0]!.patch.replace("+    client = TestClient(app)\n+    response = client.get(\"/health\")", "+    with TestClient(app) as client:\n+        response = client.get(\"/health\")") }];
    const { rows, kept } = await replay({ ...BETA, members: [], conditions: DB_ONLY }, WITH_SOURCE(started));
    expect(started[0]!.patch).toContain("+    with TestClient(app) as client:");
    expect(kept!.reviews[keyOf("1.1")]).toMatchObject({ ran: true, verdict: { checks: { pass: true } } });
    expect(ALL.map((id) => resultOf(rows, id)!.result)).toEqual(ALL.map(() => "proven"));
  });

  // Kills: a test that shows no start and no build Rovara knows (a fixture the change did not touch) reading Proven; it reads "couldn't check".
  it("a test that shows neither a start nor a client built is unclear: the review is kept as not checked, and no row is Proven", async () => {
    const fixtureOnly = [{ path: "tests/test_health.py", status: "added", patch: ["@@ -0,0 +1,6 @@", "+def test_health_returns_ok(monkeypatch, client):", "+    monkeypatch.delenv(\"DATABASE_URL\", raising=False)", "+    response = client.get(\"/health\")", "+    assert response.status_code == 200", "+    assert response.json() == {\"status\": \"ok\"}"].join("\n") }];
    const { rows, kept } = await replay({ ...BETA, members: [], conditions: DB_ONLY }, WITH_SOURCE(fixtureOnly));
    expect(kept!.reviews[keyOf("1.1")]).toEqual({ ran: false, failure: "startup_unclear" });
    for (const id of [...STATES_CONDITION, "1"]) expect(resultOf(rows, id)!.ruleVerdict?.result, id).toBe("could_not_check");
    expect(rows.filter((row) => row.result === "proven").map((row) => row.claimId)).toEqual(["1.1.1"]);
  });
});
