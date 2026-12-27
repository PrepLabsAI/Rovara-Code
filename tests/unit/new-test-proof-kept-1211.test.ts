// Beta 1211, second task (fx-db-app, Full path): "Add GET /health and a test for it". The new test file tests/test_health.py failed on the original code and passed on the change (the build step measured it: `newTests: proved`),
// yet the task page said "0 of 6 requirements proven" and every row "Checked, but this kind of check can't prove it".
// Cause: the measurement never reached the proof table. The worker saved its full comparison (`test-proof.json`) only in a CHECKS retry, never in Build, and the broker's reader that put a kept test proof into the proof
// context was deleted with the spec write-back (train 31), so every read of the proof had no test proof: no test could prove a requirement, and the independent review of Rovara's own test (rung 1) was never asked.
// Now Build saves the comparison beside its check report, and every read of the proof (the description, the counts, the record) reads it back for exactly this code. The rule is unchanged: a requirement a Rovara-written test
// carries is Proven only when the test failed on the original code, passes now AND passed its review; until the review is in it reads "Rovara's test is being reviewed", never "can't prove it".
// Also: a planner-written check with an invisible character (a zero-width joiner, a direction mark) is refused when the plan is read.
import { describe, expect, it } from "vitest";
import { replyForEach } from "../support/test-review-replies.js";
import { PROOF_RULES_VERSION, TEST_PROOF_ARTIFACT, WorkflowBuiltinCheckInputSchema, hasHiddenCharacter, proposedCheckProblem, proposedCheckTextIssues, type PlanDocument } from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { keptTestProofOf } from "../../packages/broker/src/core/proof/kept-test-proof.js";
import { requirementSummaryOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { proofOfTaskInputs, watchedProofInputs } from "../../packages/broker/src/core/build-step/proof-inputs.js";
import { proofWithKeptTestRules, runTestReviews } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { ORG } from "../support/service-host.js";

const now = "2026-12-12T02:11:30.500Z";
const taskId = "1e5c0dda-594a-4436-982b-92f35e90d82e";
const WORKSPACE = "b6f7954c-e6d2-4e58-8a45-9fb8230fbd6a";
const OWNER = "1".repeat(64);
const REPO = "fx-db-app";
const cwd = `repo/${REPO}`;
const CODE = createCandidateManifest([{ repositoryId: REPO, commitSha: "0ca0a5e516b172d81d1e7e8975c54ae466b88eed", treeSha: "9d1d006832bcd9c08a740acb3c604eb3ad81fe2b", baseCommitSha: "6bfeea3dbe3f965dcc965e7c73b8063e137d3fe9" }]);
const QUOTE_FREE = "p=\"$2\"; while [ \"$p\" != \"${p%/*}\" ]; do p=\"${p%/*}\"; test ! -L \"$p\" || exit 1; done; test -f \"$2\" && test -r \"$2\" && test ! -L \"$2\" && tr '\"' \"'\" < \"$2\" | grep -qF -e \"$(printf %s \"$1\" | tr '\"' \"'\")\"";
// The approved plan's checks as the beta stored them: the new test, and two "Not changing" guards on lines the change leaves alone.
const PROPOSED = [
  { id: "proposed-1", label: "Health test passes", command: { executable: "uv", args: ["run", "pytest", "tests/test_health.py"], cwd, timeoutSeconds: 600 } },
  { id: "proposed-2", label: "Items route still defined", command: { executable: "sh", args: ["-c", QUOTE_FREE, "sh", "@app.get(\"/items/{item_id}\")", "app/main.py"], cwd, timeoutSeconds: 600 } },
  { id: "proposed-3", label: "Lifespan still wired to app", command: { executable: "sh", args: ["-c", QUOTE_FREE, "sh", "app = FastAPI(title=\"e2e-db-app\", lifespan=lifespan)", "app/main.py"], cwd, timeoutSeconds: 600 } },
];
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Add GET /health", why: [{ author: "Rovara member", text: "Add a GET /health endpoint to the app that answers 200 with JSON {\"status\":\"ok\"}, and add a test for it." }],
  claims: [
    { id: "1", text: "A client can call GET /health and receive 200 with {\"status\":\"ok\"}.", children: [{ id: "1.1", text: "The answer does not depend on the database being reachable.", children: [{ id: "1.1.1", text: "Register a plain /health route next to the other routes in app/main.py." }] }] },
    { id: "2", text: "A automated test checks the endpoint returns 200 and the exact JSON body.", children: [{ id: "2.1", text: "The test runs without needing a database connection configured.", children: [{ id: "2.1.1", text: "Add tests/test_health.py using TestClient without entering the app lifespan, so startup DB init does not run." }] }] },
  ],
  notChanging: ["The /items routes stay as they are.", "The app keeps its lifespan."], risks: [], decisions: [], filesChanged: [`${cwd}/app/main.py`, `${cwd}/tests/test_health.py`],
  checks: { proposed: PROPOSED, expectOnBase: { "proposed-1": "fail", "proposed-2": "pass", "proposed-3": "pass" }, proves: { "proposed-1": ["1", "2"], "proposed-2": ["nc1"], "proposed-3": ["nc2"] } },
};
// Review 1213: the 1211 fixture built TestClient outside `with` (the app's lifespan never ran) and still read Proven for "does not depend on the database being reachable": the FALSE PROVEN pattern of 1213. The test now creates
// the condition (an address that cannot answer, the app started), and the reviewer quotes the line that does.
const UNREACHABLE = 'monkeypatch.setenv("DATABASE_URL", "postgresql://nobody@127.0.0.1:1/none")';
const TEST_PATCH = ["@@ -0,0 +1,10 @@", "+from fastapi.testclient import TestClient", "+from app.main import app", "+def test_health(monkeypatch):", `+    ${UNREACHABLE}`, "+    with TestClient(app) as client:", '+        r = client.get("/health")', "+    assert r.status_code == 200", '+    assert r.json() == {"status": "ok"}'].join("\n");
const FILES = { files: [{ repository: REPO, path: "app/main.py", added: 5, removed: 0 }, { repository: REPO, path: "tests/test_health.py", added: 11, removed: 0 }], complete: true };
const PATCHED = [{ path: "app/main.py", status: "modified", patch: '@@ -27,0 +28,4 @@\n+@app.get("/health")\n+def health() -> dict:\n+    return {"status": "ok"}' }, { path: "tests/test_health.py", status: "added", patch: TEST_PATCH }];
// What the worker measured in Build: the new test failed on the original code (an assertion: 404, not 200) and passes now.
const MEASURED = {
  schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 900,
  items: [
    { checkId: "readiness:0", label: "uv run pytest tests/test_health.py (in repo/fx-db-app)", granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" },
    // The worker names every check of the round; the two file checks are not test runners.
    ...[1, 2].map((index) => ({ checkId: `readiness:${String(index)}`, label: PROPOSED[index]!.label, granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" })),
  ],
};

function workflowOf(results: Record<string, unknown> = {}): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: role === "CRITIC" ? "26fa66fb-cb36-45f4-bb29-f08b781993d3" : "26fa66fb-cb36-45f4-bb29-f08b781993d4", candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: OWNER, now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: PROPOSED },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: WORKSPACE, recordedAt: "2026-12-12T02:10:53.150Z", results: PROPOSED.map((check) => ({ checkId: check.id, status: "PASS", ...(results[check.id] as object | undefined) })) },
    reviews: [review("CRITIC"), review("SECURITY")],
    flow: { rulesVersion: 1, tier: { kinds: ["code_config"], level: "standard", reasons: [{ code: "api_change", path: "app/main.py" }], source: "diff", at: now, headSha: "71d8f663f7498b5a770479166b055202bb83c804", mergeBase: "6bfeea3dbe3f965dcc965e7c73b8063e137d3fe9" } },
  });
}
const PROOF: ProofContext = { plan: PLAN, planOnly: true };

/** A store and object storage holding what the broker keeps for the run: an artifact row per saved file, the object under the workspace's own prefix. */
async function world(saved: Array<{ operationId: string; content: unknown; createdAt: string; objectKey?: string }>) {
  const store = new MemoryDocumentStore();
  const objects = new Map<string, Uint8Array>();
  const reply = JSON.stringify({ checks: { pass: true, reason: "calls /health and checks the body" }, failsForRightReason: { pass: true, reason: "404 on the old app" }, real: { pass: true, reason: "the real app through TestClient" }, members: [], conditions: [{ condition: "the database is unreachable", line: UNREACHABLE }, { condition: "the app has started", line: "with TestClient(app) as client:" }] });
  const prompts: string[] = [];
  const deps = {
    store, companyId: ORG, now: () => new Date(now), log: () => undefined,
    artifacts: { get: async (key: string) => objects.get(key) },
    installModel: async () => ({ provider: "test", modelId: "reviewer" }),
    tierReviewCall: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return replyForEach(JSON.parse(reply) as Record<string, unknown>)(prompt); },
    tierReviewMeter: async () => true,
  };
  const location = await workspaceKeys(deps, WORKSPACE);
  for (const entry of saved) {
    const objectKey = entry.objectKey ?? `private/${OWNER}/${WORKSPACE}/operations/${entry.operationId}/${TEST_PROOF_ARTIFACT}`;
    objects.set(objectKey, new TextEncoder().encode(JSON.stringify(entry.content)));
    await store.put({ item: { ...location.row(`ARTIFACT#${entry.operationId}#${TEST_PROOF_ARTIFACT}`), entityType: "ARTIFACT", name: TEST_PROOF_ARTIFACT, objectKey, createdAt: entry.createdAt, workspaceId: WORKSPACE } });
  }
  return { deps: deps as never, task: { taskId, workspaceId: WORKSPACE } as never, location, prompts };
}
const BUILD_OP = "2004e068-aadb-4652-adad-543b02658b26";

describe("beta 1211: a new test that fails on the original code and passes now", () => {
  it("before the fix (no test proof read): 0 of 6, every row 'passed' with nothing behind it", () => {
    const summary = requirementSummaryOf(proofParts(workflowOf(), PROOF, FILES))!;
    expect(summary).toMatchObject({ total: 6, proven: 0 });
  });

  it("the kept measurement is read back for exactly this code", async () => {
    const { deps, location } = await world([{ operationId: BUILD_OP, content: MEASURED, createdAt: "2026-12-12T02:10:50.000Z" }]);
    expect(await keptTestProofOf(deps, location.workspaceKey, WORKSPACE, CODE.digest)).toMatchObject({ candidateDigest: CODE.digest });
    expect((await keptTestProofOf(deps, location.workspaceKey, WORKSPACE, CODE.digest))?.items.find((entry) => entry.checkId === "readiness:0")?.verdict).toBe("proves_change");
    // Other code's proof, or an object outside the workspace's own prefix, is never read as this code's.
    expect(await keptTestProofOf(deps, location.workspaceKey, WORKSPACE, "f".repeat(64))).toBeUndefined();
    const elsewhere = await world([{ operationId: BUILD_OP, content: MEASURED, createdAt: "2026-12-12T02:10:50.000Z", objectKey: `private/${OWNER}/another-workspace/operations/${BUILD_OP}/${TEST_PROOF_ARTIFACT}` }]);
    expect(await keptTestProofOf(elsewhere.deps, elsewhere.location.workspaceKey, WORKSPACE, CODE.digest)).toBeUndefined();
  });

  it("until Rovara's test is reviewed, its requirements read 'Rovara's test is being reviewed', never a bare 'passed'", async () => {
    const { deps, task } = await world([{ operationId: BUILD_OP, content: MEASURED, createdAt: "2026-12-12T02:10:50.000Z" }]);
    const proof = await proofWithKeptTestRules(deps, task, workflowOf(), PROOF);
    expect(proof?.testProof).toBeDefined();
    const rows = proofParts(workflowOf(), proof, FILES)!.table.rows;
    for (const id of ["1", "2"]) expect(rows.find((row) => row.claimId === id)!.ruleVerdict).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
    const results = requirementSummaryOf(proofParts(workflowOf(), proof, FILES))!.results;
    expect(results.find((result) => result.id === "1")).toMatchObject({ result: "passed", reason: "Rovara's test is being reviewed" });
  });

  it("once the review passed, the requirements the test carries are proven: the review is asked because the proof is now read", async () => {
    const { deps, task, prompts } = await world([{ operationId: BUILD_OP, content: MEASURED, createdAt: "2026-12-12T02:10:50.000Z" }]);
    const workflow = workflowOf();
    const read = await proofWithKeptTestRules(deps, task, workflow, PROOF);
    expect(await runTestReviews(deps, task, { workflow, proof: read, read: FILES, files: PATCHED })).toBe("reviewed");
    expect(prompts.length).toBeGreaterThan(0);
    const summary = requirementSummaryOf(proofParts(workflow, await proofWithKeptTestRules(deps, task, workflow, PROOF), FILES))!;
    expect(summary).toMatchObject({ total: 6, proven: 6 });
  });

  it("the rule is not weakened: a test that passes on the original code too, or a check a Rovara-made fake answered, proves nothing", async () => {
    const passesThere = { ...MEASURED, items: [{ ...MEASURED.items[0]!, verdict: "does_not_prove", reason: "passed_on_old" }, ...MEASURED.items.slice(1)] };
    const first = await world([{ operationId: BUILD_OP, content: passesThere, createdAt: "2026-12-12T02:10:50.000Z" }]);
    expect(requirementSummaryOf(proofParts(workflowOf(), await proofWithKeptTestRules(first.deps, first.task, workflowOf(), PROOF), FILES))!.proven).toBe(0);
    const faked = workflowOf({ "proposed-1": { madeByRovara: true } });
    const second = await world([{ operationId: BUILD_OP, content: MEASURED, createdAt: "2026-12-12T02:10:50.000Z" }]);
    const proof = await proofWithKeptTestRules(second.deps, second.task, faked, PROOF);
    expect(proof?.checkDependencies?.get("proposed-1")).toEqual([{ dependencyId: "general_fake", trust: "made_by_rovara" }]);
    expect(requirementSummaryOf(proofParts(faked, { ...proof!, testRules: { reviews: { "check:proposed-1#claim:1": { ran: true, verdict: { checks: { pass: true, reason: "ok" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" } } } }, testSources: [] } }, FILES))!.proven).toBe(0);
  });

  it("owner decision 12-13: a check an approved fake drafted from public API docs answered carries the service, so it is added evidence the table can prove with; another Rovara-made fake beside it keeps it out", async () => {
    const docs = workflowOf({ "proposed-1": { madeByRovara: true, docsFake: "Stripe" } });
    const first = await world([{ operationId: BUILD_OP, content: MEASURED, createdAt: "2026-12-12T02:10:50.000Z" }]);
    const proof = await proofWithKeptTestRules(first.deps, first.task, docs, PROOF);
    expect(proof?.checkDependencies?.get("proposed-1")).toEqual([{ dependencyId: "docs_fake", trust: "made_by_rovara", docsFake: "Stripe" }]);
    expect(await runTestReviews(first.deps, first.task, { workflow: docs, proof, read: FILES, files: PATCHED })).toBe("reviewed");
    const reviewed = await proofWithKeptTestRules(first.deps, first.task, docs, PROOF);
    expect(requirementSummaryOf(proofParts(docs, reviewed, FILES))).toMatchObject({ total: 6, proven: 6 });
    // a general fake also wrote its fact into the kept proof for the same check: the strict label wins, and nothing is proven by it
    const withFact = { ...MEASURED, madeByRovara: [{ checkId: "readiness:0", served: 1 }] };
    const second = await world([{ operationId: BUILD_OP, content: withFact, createdAt: "2026-12-12T02:10:50.000Z" }]);
    const strict = await proofWithKeptTestRules(second.deps, second.task, docs, PROOF);
    expect(strict?.checkDependencies?.get("proposed-1")?.some((dependency) => dependency.docsFake === undefined && dependency.trust === "made_by_rovara")).toBe(true);
  });

  it("a proof that does not read but carries reply or fake facts is never replaced by an older one", async () => {
    const { deps, location } = await world([
      { operationId: BUILD_OP, content: MEASURED, createdAt: "2026-12-12T02:10:50.000Z" },
      { operationId: "7702141e-d142-45fd-900a-bbb794697041", content: { madeByRovara: "garbled" }, createdAt: "2026-12-12T02:11:20.000Z" },
    ]);
    expect(await keptTestProofOf(deps, location.workspaceKey, WORKSPACE, CODE.digest)).toBeUndefined();
  });
});

describe("a planner-written check with a character no one can see is refused", () => {
  const ZWJ = "‍";
  it("in a command's arguments, a built-in file check's text, and the plan's check block", () => {
    expect(proposedCheckProblem({ label: "Items route still defined", cwd, executable: "grep", args: ["-qF", `@${ZWJ}app.get`, "app/main.py"] })).toContain("invisible characters");
    expect(proposedCheckProblem({ label: `Items${ZWJ} route`, cwd, executable: "grep", args: ["-qF", "x", "app/main.py"] })).toContain("invisible characters");
    expect(proposedCheckProblem({ label: "Items route still defined", cwd, executable: "grep", args: ["-qF", "@app.get", "app/main.py"] })).toBeUndefined();
    expect(WorkflowBuiltinCheckInputSchema.safeParse({ label: "Items route", kind: "file-contains", cwd, path: "app/main.py", text: `@${ZWJ}app.get` }).success).toBe(false);
    expect(WorkflowBuiltinCheckInputSchema.safeParse({ label: "Items route", kind: "file-contains", cwd, path: "app/main.py", text: "@app.get" }).success).toBe(true);
    expect(proposedCheckTextIssues({ checks: [{ label: "Items route", kind: "file-contains", cwd, path: "app/main.py", text: `@${ZWJ}app.get` }] }).join("\n")).toContain("invisible characters");
    // A right-to-left override is refused the same way.
    expect(proposedCheckProblem({ label: "Check", cwd, executable: "grep", args: ["-qF", "abc‮", "README.md"] })).toContain("invisible characters");
  });

  it("review 1211: every blank that renders as nothing is refused, and plain text with ordinary spaces and accents is not", () => {
    for (const hidden of ["\u00AD", "\u0085", "\u2028", "\u2029", "\uFE00", "\uFE0F", "\u3164", "\u2800", "\u115F", "\u1160", "\uFFA0", "\u{E0000}", "\u{E0041}", "\u{E007F}"]) {
      expect(hasHiddenCharacter(`a${hidden}b`), JSON.stringify(hidden)).toBe(true);
      expect(proposedCheckTextIssues({ checks: [{ label: "Items route", kind: "file-contains", cwd, path: "README.md", text: `x${hidden}y` }] }).join("\n"), JSON.stringify(hidden)).toContain("invisible characters");
    }
    for (const plain of ["## Contributing", "Café, naïve résumé", "Pull requests are welcome."]) expect(hasHiddenCharacter(plain), plain).toBe(false);
  });
});

// OP-EVIDENCE-HOLD 1226 (round 3): the object of the kept test proof is an input of the proof. One that could not be READ holds every requirement (nothing reads Proven, and no text or Check says "nothing extra to check"); a proof never made holds nothing.
describe("the kept test proof's object that cannot be read", () => {
  const unreadable = async (): Promise<Uint8Array | undefined> => { throw new Error("object store 503"); };
  const summaryOf = (proof: ProofContext | undefined) => requirementSummaryOf(proofParts(workflowOf(), proof, FILES))!;

  // Kills: `inputsFailed` worked out before the kept readers ran, and the artifacts they read through not watched: an object that failed to read was "no test proof", a Check that said nothing was extra to check.
  it.each(["the review pass's own deps", "the one gather of every surface"] as const)("%s: held, never Proven", async (way) => {
    const { deps, task } = await world([{ operationId: BUILD_OP, content: MEASURED, createdAt: "2026-12-12T02:10:50.000Z" }]);
    (deps as { artifacts: unknown }).artifacts = { get: unreadable };
    (deps as { designReview?: unknown }).designReview = { proofContext: async () => PROOF };
    const proof = way === "the review pass's own deps"
      ? await proofWithKeptTestRules(deps, task, workflowOf(), PROOF)
      : (await watchedProofInputs(deps, (watched, failures) => proofOfTaskInputs(watched, task, workflowOf(), CODE.digest, { plan: undefined, failures }))).value;
    expect(proof?.readsFailed).toBe(true);
    expect(proof?.testProof).toBeUndefined();
    expect(summaryOf(proof).proven).toBe(0);
    expect(proof?.testReviewOwed?.length ?? 0, "every requirement is held").toBeGreaterThan(0);
  });

  it("the read that works again lets go", async () => {
    const { deps, task } = await world([{ operationId: BUILD_OP, content: MEASURED, createdAt: "2026-12-12T02:10:50.000Z" }]);
    const good = (deps as { artifacts: unknown }).artifacts;
    (deps as { artifacts: unknown }).artifacts = { get: unreadable };
    expect((await proofWithKeptTestRules(deps, task, workflowOf(), PROOF))?.readsFailed).toBe(true);
    (deps as { artifacts: unknown }).artifacts = good;
    const proof = await proofWithKeptTestRules(deps, task, workflowOf(), PROOF);
    expect(proof?.readsFailed).toBeUndefined();
    expect(proof?.testProof).toBeDefined();
  });

  // Kills: a test proof never made holding the task for ever (every hold must end).
  it("a test proof that was never made holds nothing", async () => {
    const { deps, task } = await world([]);
    (deps as { artifacts: unknown }).artifacts = { get: unreadable };
    const proof = await proofWithKeptTestRules(deps, task, workflowOf(), PROOF);
    expect(proof?.readsFailed).toBeUndefined();
    expect(proof?.testProof).toBeUndefined();
  });
});
