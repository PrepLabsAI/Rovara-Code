// Complete retest 1214, regression fixes 2 and 4 (REGRESSION-DIAGNOSIS.md). Fix 2: an implementation-detail leaf ("UNITS maps h to 3600; the comment is updated", "uses strings.Fields and a seen set", "`__all__` gains median",
// "In src/app.js, add a GET match") linked to a behaviour test is sent back by the plan check, and the planner is told. Fix 4: the reviewer is shown the whole changed test file and the fixture or seed files it reads (W4's
// order 1001 lived in the seed data; W10's in-range cases were the test file's existing table). Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PLAN_QUALITY_CODES, PROOF_RULES_VERSION, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { IMPLEMENTATION_CLAIM_GUIDANCE, planChecksInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { namesCodeStructure, planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { REVIEW_CONTEXT_FILES_MAX, REVIEW_CONTEXT_MAX_CHARS, REVIEW_CONTEXT_READS_MAX, referencedPathsOf, reviewContextOf } from "../../packages/broker/src/core/build-step/test-review-context.js";
import { readKeptTestRules, runTestReviews } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { outcomesOfReply, reviewRovaraTest, testReviewPrompt } from "../../packages/broker/src/core/build-step/test-review.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { ORG } from "../support/service-host.js";
import { promptRequirements } from "../support/test-review-replies.js";

// ---- fix 2: implementation leaves are kept out of a test's review

const STRUCTURE = [
  "UNITS in app/durations.py maps h to 3600, m to 60 and s to 1; the outdated comment is updated", // W3 1.1.1
  "The function uses strings.Fields, ToLower and a seen set.", // X9
  "The module lists its public names in __all__ and returns a sorted() copy of the slugs.", // X5
  "price() delegates to private helpers for tax and discount.", // W5 1.1.1
  "In src/app.js, add a GET match for /orders/:id next to the list route.", // W4 4.1.1
  "tests/test_health.py uses a TestClient not entered as a context manager, so startup and init_db do not run.", // S2 2.1
];
const BEHAVIOUR = [
  "parse_duration('1h') returns 3600 seconds.",
  "Totals include tax.",
  "A member who calls the export directly is refused.",
  "recordNote is available from the package entry alongside the existing functions.",
  "A caller can request GET /health and get 200 with JSON {\"status\": \"ok\"}.",
  "Words are compared without regard to case.",
  // Review of #2184: a common acronym or a quoted message is not a name in code.
  "The CLI uses exit code 2 when the config file is missing.",
  "A user who uses an empty name sees `Name is required`.",
];
const check = (id: string, executable: string, args: string[]) => ({ id, label: `check ${id}`, command: { cwd: "repo/app", executable, args, timeoutSeconds: 60 } });
const planWith = (texts: string[], proves: Record<string, string[]>, checks = [check("unit", "pytest", ["tests/test_app.py"]), check("doc", "grep", ["-q", "UNITS", "app/durations.py"])]): PlanDocument => ({
  schemaVersion: 1, title: "Change", why: [{ text: "Do it.", author: "Owner" }], notChanging: ["The other routes stay as they are."], risks: [], decisions: [],
  claims: texts.map((text, index) => ({ id: String(index + 1), text })), checks: { proposed: checks, proves, expectOnBase: Object.fromEntries(checks.map((entry) => [entry.id, "fail" as const])) },
});
const flagged = (plan: PlanDocument) => planQualityFindings(plan, { kind: "plan", needs: { docsOnly: false } }).filter((finding) => finding.code === "implementation-claim-test-linked");

describe("fix 2: the plan check sends back an implementation leaf linked to a test", () => {
  // Kills: a detector that misses the retest's leaves, or one that flags behaviour that names a function (every behaviour test would be sent back).
  it("names code structure: the six retest leaves do, behaviour that names a function or a route does not", () => {
    for (const text of STRUCTURE) expect(namesCodeStructure(text), text).toBe(true);
    for (const text of BEHAVIOUR) expect(namesCodeStructure(text), text).toBe(false);
  });

  // Kills: the finding missing, not revisable, or firing for a leaf a file check (not a test) proves, or for a Not changing entry.
  it("a structure leaf on a test check is sent back once; on a file check, or as a Not changing entry, it is not", () => {
    expect(PLAN_QUALITY_CODES).toContain("implementation-claim-test-linked");
    const texts = [BEHAVIOUR[0]!, STRUCTURE[0]!, STRUCTURE[1]!];
    const found = flagged(planWith(texts, { unit: ["1", "2", "3", "nc1"] }));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ claimIds: ["2", "3"], revisable: true });
    expect(found[0]!.plannerLine).toMatch(/^implementation-claim-test-linked: 2, 3 states how the code is written/u);
    expect(found[0]!.ownerSentence).toMatch(/says how the code is written, not what it does/u);
    expect(flagged(planWith(texts, { unit: ["1"], doc: ["2", "3"] }))).toEqual([]);
  });

  // Kills: the planner never told.
  it("the planner is told in its checks instructions", () => {
    expect(planChecksInstructions(["repo/app"])).toContain(IMPLEMENTATION_CLAIM_GUIDANCE);
    expect(IMPLEMENTATION_CLAIM_GUIDANCE).toMatch(/Requirements state behaviour only.*Only behaviour a test can observe goes in a test check's proves/u);
  });
});

// ---- fix 4: the whole test file and the files it reads

/** W4 shape: the test runs against the app, which loads its seed data; order 1001's quantities are only in the seed. */
const REPO: Record<string, string> = {
  "test/orders.test.js": ['const { test } = require("node:test");', 'const assert = require("node:assert");', 'const { app } = require("../src/app");', "// existing case, outside the hunk", 'test("lists orders", () => { assert.equal(app.list().length, 2); });', 'test("totals order 1001", () => { assert.equal(app.total(1001), 35); });'].join("\n"),
  "src/app.js": ['const orders = require("./seed.json");', "exports.app = { list: () => orders, total: (id) => 0 };"].join("\n"),
  "src/seed.json": '[{"id": 1001, "items": [{"sku": "A", "quantity": 2, "price": 10}, {"sku": "B", "quantity": 1, "price": 15}]}]',
  "tests/conftest.py": "import pytest\n@pytest.fixture\ndef client(): ...",
};
const reader = (repo: Record<string, string>, asked: string[] = []) => async (_repository: string | undefined, path: string) => { asked.push(path); return repo[path]; };

describe("fix 4: what the reviewer is shown beside the diff", () => {
  // Kills: relative imports, data literals or a Python test's conftest.py not followed.
  it("the paths a file imports or reads", () => {
    expect(referencedPathsOf("test/orders.test.js", REPO["test/orders.test.js"]!)[0]).toContain("src/app.js");
    expect(referencedPathsOf("src/app.js", REPO["src/app.js"]!)).toEqual([["src/seed.json"], ["src/seed.json"]]);
    expect(referencedPathsOf("tests/test_x.py", 'from .helpers import make\nwith open("tests/fixtures/orders.json") as f: ...')).toEqual([["tests/helpers.py", "tests/helpers/__init__.py"], ["tests/tests/fixtures/orders.json", "tests/fixtures/orders.json"], ["tests/conftest.py"]]);
    expect(referencedPathsOf("t.js", 'require("../../../etc/passwd")')).toEqual([]);
  });

  // Kills: W4 (the seed data never shown) and W10 (only the hunks shown): the whole test file and two levels of what it reads.
  it("W4: the whole test file, the app it imports and the seed data the app loads", async () => {
    const context = await reviewContextOf([{ repository: "app", path: "test/orders.test.js" }], reader(REPO));
    expect(context.testFiles).toEqual([{ path: "test/orders.test.js", text: REPO["test/orders.test.js"] }]);
    expect(context.readFiles.map((file) => file.path)).toEqual(["src/app.js", "src/seed.json"]);
    expect(context.readFiles[1]!.text).toContain('"quantity": 2');
  });

  // Kills: an unbounded read (every file of the repository, or one huge file), and a failing host asked again for every file.
  it("bounded in files and characters; a host that fails is not asked again in the pass", async () => {
    const many: Record<string, string> = { "t.test.js": Array.from({ length: 30 }, (_, index) => `require("./m${String(index)}.js");`).join("\n") };
    for (let index = 0; index < 30; index += 1) many[`m${String(index)}.js`] = "x".repeat(15_000);
    const context = await reviewContextOf([{ path: "t.test.js" }], reader(many));
    const files = [...context.testFiles, ...context.readFiles];
    expect(files.length).toBeLessThanOrEqual(REVIEW_CONTEXT_FILES_MAX);
    expect(files.reduce((total, file) => total + file.text.length, 0)).toBeLessThanOrEqual(REVIEW_CONTEXT_MAX_CHARS);
    const asked: string[] = [];
    const failing = async (_repository: string | undefined, path: string) => { asked.push(path); if (path !== "test/orders.test.js") throw new Error("rate limited"); return REPO[path]; };
    expect((await reviewContextOf([{ path: "test/orders.test.js" }], failing)).readFiles).toEqual([]);
    expect(asked).toHaveLength(2);
    expect(await reviewContextOf([{ path: "x.test.js" }], undefined)).toEqual({ testFiles: [], readFiles: [] });
  });

  // Kills: the context never reaching the prompt, or reaching it unredacted or as instructions.
  it("the prompt carries the files as untrusted data, redacted, and says readFiles are context only", () => {
    const key = ["AK", "IA", "Z7Q3".repeat(4)].join("");
    const prompt = testReviewPrompt({ requirements: [{ id: "1", text: "Order 1001 totals 35" }], testDiff: "+x", results: { candidate: "passed", original: { verdict: "proves_change", reason: "assertion_failed_on_old" } }, context: { testFiles: [{ path: "t.test.js", text: "whole" }], readFiles: [{ path: "src/seed.json", text: `{"key": "${key}"}` }] } }, "B");
    const data = JSON.parse(prompt.split("\n").at(-2)!) as { testFiles: unknown; readFiles: Array<{ text: string }> };
    expect(data.testFiles).toEqual([{ path: "t.test.js", text: "whole" }]);
    expect(prompt).not.toContain(key);
    expect(prompt.split("--- BEGIN UNTRUSTED DATA")[0]).toMatch(/readFiles[^\n]*for context only/u);
    // No context: the data is what it was.
    expect(Object.keys(JSON.parse(testReviewPrompt({ requirements: [{ id: "1", text: "x" }], testDiff: "+x", results: { candidate: "passed", original: { verdict: "proves_change", reason: "x" } } }, "B").split("\n").at(-2)!) as object).sort()).toEqual(["requirements", "results", "testDiff"]);
  });

  // Kills (review of #2184, false Proven): a stated-condition line taken from the whole test file outside the hunks. An OLDER test in the same file unsets the database; the new test never does; the reviewer quotes the old
  // test's line. Through the call the conditions are read against the diff only, so question 1 fails.
  it("a quoted condition line is read from the test diff only, never from the rest of the test file or a file it reads", async () => {
    const answer = { checks: { pass: true, reason: "ok" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" } };
    const line = "monkeypatch.delenv(\"DATABASE_URL\", raising=False)";
    const whole = ["def test_old(monkeypatch):", `    ${line}`, "    assert client.get('/health').status_code == 200", "def test_new():", "    assert client.get('/health').status_code == 200"].join("\n");
    const testDiff = "--- tests/test_h.py\n@@ -3,0 +4,2 @@\n+def test_new():\n+    assert client.get('/health').status_code == 200";
    const call = async () => JSON.stringify({ answers: [{ id: "1", ...answer, members: [], conditions: [{ condition: "DATABASE_URL unset", line }] }] });
    const review = await reviewRovaraTest({ call, model: { model: "m" } as never, requirements: [{ id: "1", text: "Health answers when the database is not configured" }], testDiff, context: { testFiles: [{ path: "tests/test_h.py", text: whole }], readFiles: [{ path: "tests/conftest.py", text: line }] }, results: { candidate: "passed", original: { verdict: "proves_change", reason: "assertion_failed_on_old" } }, meter: async () => true });
    expect(review["1"]).toMatchObject({ ran: true, verdict: { checks: { pass: false } } });
    // The same line inside the diff still reads.
    expect(outcomesOfReply({ answers: [{ id: "1", ...answer, members: [], conditions: [{ condition: "DATABASE_URL unset", line }] }] }, [{ id: "1", text: "Health answers when the database is not configured" }], `${testDiff}\n+    ${line}`)["1"]).toMatchObject({ verdict: { checks: { pass: true } } });
  });

  // Kills: an unbounded number of host reads (each import without an extension tries 14 paths; a test naming hundreds of missing modules was thousands of calls).
  it("asks the host at most REVIEW_CONTEXT_READS_MAX times in a pass, found or not", async () => {
    const asked: string[] = [];
    const test = Array.from({ length: 200 }, (_, index) => `require("./missing${String(index)}");`).join("\n");
    await reviewContextOf([{ path: "t.test.js" }], reader({ "t.test.js": test }, asked));
    expect(asked.length).toBeLessThanOrEqual(REVIEW_CONTEXT_READS_MAX);
  });
});

describe("fix 4 through the run: the reviewer gets the seed data, and the review passes on it", () => {
  const taskId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
  const now = "2026-12-14T06:00:00.000Z";
  const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "d".repeat(40), treeSha: "e".repeat(40), baseCommitSha: "f".repeat(40) }]);
  const SUITE = { id: "proposed-1", label: "Order tests pass", command: { cwd: "app", executable: "node", args: ["--test", "test/orders.test.js"], timeoutSeconds: 60 } };
  const PLAN: PlanDocument = { schemaVersion: 1, title: "Totals", why: [{ text: "Totals.", author: "Owner" }], notChanging: [], risks: [], decisions: [], claims: [{ id: "1", text: "Order 1001 totals 35, counting each item's quantity" }], checks: { proposed: [SUITE], proves: { "proposed-1": ["1"] }, expectOnBase: { "proposed-1": "fail" } } };
  const workflowOf = (): WorkflowSnapshot => WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }), stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: (["CRITIC", "SECURITY"] as const).map((role) => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now })),
    flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
  const testProof = { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 0, changed: 1, deleted: 0 }, durationMs: 1, proofRules: PROOF_RULES_VERSION, items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }] } as never;
  const files = [{ repository: "app", path: "test/orders.test.js", status: "modified", patch: "@@ -5,0 +6 @@\n+test(\"totals order 1001\", () => { assert.equal(app.total(1001), 35); });" }, { repository: "app", path: "src/app.js", status: "modified", patch: "@@ -1 +1 @@\n+x" }];

  // Kills: the reader not wired into the run (the reviewer judges without the seed data, as W4 did).
  it("a reviewer that passes only when it sees quantity 2 in the seed data reads Proven", async () => {
    const store = new MemoryDocumentStore();
    const prompts: string[] = [];
    const deps = {
      store, companyId: ORG, now: () => new Date(now), log: () => undefined, installModel: async () => ({ provider: "test", modelId: "reviewer" }), codeHosts: {}, projects: { revision: async () => undefined }, tierReviewMeter: async () => true,
      tierReviewCall: async ({ prompt }: { prompt: string }) => {
        prompts.push(prompt);
        const seen = prompt.includes("\\\"quantity\\\": 2");
        return JSON.stringify({ answers: promptRequirements(prompt).map((requirement) => ({ id: requirement.id, checks: seen ? { pass: true, reason: "seed has quantity 2" } : { pass: false, reason: "the fixture is not shown to have quantities above 1" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" }, members: [], conditions: [] })) });
      },
    } as never;
    const read = { files: files.map((file) => ({ repository: "app", path: file.path, added: 1, removed: 0 })), complete: true };
    await runTestReviews(deps, { taskId, workspaceId: "ws-1" } as never, { workflow: workflowOf(), proof: { plan: PLAN, planOnly: true, testProof, checkBaseRuns: { "proposed-1": "failed" } }, read, files, readHeadFile: reader(REPO) });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("existing case, outside the hunk");
    const kept = await readKeptTestRules(deps, (await workspaceKeys(deps, "ws-1")).workspaceKey, CODE.digest);
    expect(kept!.reviews[testReviewKeyForRequirement("proposed-1", "1")]).toMatchObject({ ran: true, verdict: { checks: { pass: true } } });
  });
});
