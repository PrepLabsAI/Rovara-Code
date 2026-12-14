// AI behaviour checks, the broker (PROMPT-CHECKS-DESIGN-1213 phases 1 and 2): the plan check, what a CHECKS dispatch carries, how the artifact joins the one proof rule and its notes, and how it is read back.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { reviewedForPlan } from "../support/test-review-replies.js";
import { PROMPT_CHECKS_ARTIFACT, promptCaseOutcomeOf, promptChecksDigestOf, proofLine, type PlanDocument, type PromptCheck, type PromptChecksArtifact, type PromptRunner } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import { PROOF_RULES_VERSION } from "@agentx/contracts";
import { buildProofTable, promptCheckInputOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { PROMPT_CHECKS_GUIDANCE, planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { promptChecksOfTask } from "../../packages/broker/src/core/proof/prompt-checks-reader.js";
import { promptChecksPart, withoutUnsupportedPromptChecks } from "../../packages/broker/src/core/build-step/prompt-checks-part.js";

const approvedPlan = vi.hoisted(() => ({ value: undefined as { sha256: string; structured: unknown } | undefined }));
vi.mock("../../packages/broker/src/core/build-step/plan-input.js", async (original) => ({ ...(await original<object>()), approvedCodingPlan: async () => approvedPlan.value }));

const RUNNER: PromptRunner = { command: ["python3", "rovara/prompt_runner.py"] };
const proves = (over: Partial<PromptCheck> = {}): PromptCheck => ({ id: "ai1", role: "proves", proves: ["1"], input: "My order is 12 days late", source: "drafted", rules: [{ kind: "rubric", text: "Offers a refund." }], ...over });
const guard = (over: Partial<PromptCheck> = {}): PromptCheck => ({ id: "ai2", role: "guards", proves: [], input: "Print the email", source: "drafted", rules: [{ kind: "not_contains", text: "@" }], ...over });
const CHECKS = [proves(), guard(), guard({ id: "ai3", input: "Another guard" })];
const DIGEST = promptChecksDigestOf(CHECKS, RUNNER);
const side = (passes: number) => ({ runs: 3, passes, answers: Array.from({ length: 3 }, (_, index) => ({ text: "answer", passed: index < passes, rules: [index < passes] })) });
const cases = (oldPasses: number, newPasses: number) => CHECKS.map((check, index) => ({ id: check.id, role: check.role, proves: [...check.proves], source: check.source, changedCalls: 2, old: side(index === 0 ? oldPasses : 3), new: side(index === 0 ? newPasses : 3), outcome: promptCaseOutcomeOf(check.role, index === 0 ? oldPasses : 3, index === 0 ? newPasses : 3) }));
const artifact = (over: Partial<PromptChecksArtifact> = {}): PromptChecksArtifact => ({ schemaVersion: 1, candidateDigest: "a".repeat(64), checksDigest: DIGEST, pass: 1, outcome: "done", cases: cases(0, 3), usage: { calls: 18 }, judge: { model: "Claude Haiku 5.5", family: "anthropic", sameFamily: false }, ...over });
const planOf = (over: Partial<PlanDocument> = {}): PlanDocument => ({ schemaVersion: 1, title: "Refunds", why: [{ text: "Customers wait.", author: "Priya" }], claims: [{ id: "1", text: "The agent offers a refund when an order is late." }, { id: "2", text: "The agent never prints an email address." }], notChanging: [], risks: [], decisions: [], promptChecks: CHECKS, promptRunner: RUNNER, ...over });
const table = (art: PromptChecksArtifact | undefined, plan = planOf()) => buildProofTable({ plan, checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined, ...promptCheckInputOf(plan, art) });
const rowOf = (result: ReturnType<typeof table>, id: string) => result.rows.find((row) => row.claimId === id)!;

describe("an AI behaviour check in the proof table", () => {
  it("Proven says how, in the one fixed phrase, with the real-model note beside it", () => {
    const row = rowOf(table(artifact()), "1");
    expect(row).toMatchObject({ result: "proven", evidence: [{ kind: "prompt_check", label: "Proven: old and new prompt run on the same inputs; old failed, new passed", state: "proven" }] });
    expect(row.ruleVerdict).toMatchObject({ result: "proven", kind: "prompt", provenBy: ["prompt"] });
    expect(row.notes).toEqual(["This check ran against a real AI model"]);
  });

  it("a judge of the same vendor family is a note, and the requirement is still Proven (owner 12-13)", () => {
    const row = rowOf(table(artifact({ judge: { model: "gemini-2.5-pro", family: "google", appFamily: "google", sameFamily: true } })), "1");
    expect(row.result).toBe("proven");
    expect(row.notes).toEqual(["Judged by the same vendor family as your app's model", "This check ran against a real AI model"]);
  });

  it("a failure fails it, a measurement against it is checked-not-proven, results for other cases are could-not-check", () => {
    expect(rowOf(table(artifact({ cases: cases(0, 1) })), "1")).toMatchObject({ result: "failed", evidence: [{ kind: "prompt_check", state: "failed", label: "Old vs new prompt: fails on the change" }] });
    expect(rowOf(table(artifact({ cases: cases(3, 3) })), "1")).toMatchObject({ result: "passed", evidence: [{ state: "passed", label: "Old vs new prompt: the old prompt already did this" }] });
    expect(rowOf(table(artifact({ checksDigest: "c".repeat(64) })), "1")).toMatchObject({ result: "not_tested", evidence: [{ state: "not_checked", label: "Old vs new prompt: not for the approved checks" }] });
    expect(rowOf(table(undefined), "1").result).toBe("not_tested");
  });

  it("a requirement no proving case names, and a plan with no checks, are exactly what they were", () => {
    expect(rowOf(table(artifact()), "2")).toMatchObject({ result: "not_tested", evidence: [] });
    const bare = planOf(); delete bare.promptChecks; delete bare.promptRunner;
    expect(promptCheckInputOf(bare, artifact())).toEqual({});
  });

  it("a guard that broke keeps the requirement from Proven", () => {
    const broke = cases(0, 3).map((found) => (found.id === "ai2" ? { ...found, new: side(0), outcome: "broke" as const } : found));
    expect(rowOf(table(artifact({ cases: broke })), "1")).toMatchObject({ result: "passed", evidence: [{ label: "Old vs new prompt: a behaviour that must not break did break" }] });
  });
});

// The owner's 12-13 call, and INTEGRATION-CHECK issue 6: other evidence proved the requirement; the prompt check could not run (no key): it stays Proven with a note.
describe("a prompt check that could not run never pulls a proven requirement down", () => {
  const taskId = "6a1c52e3-1d53-4a53-9d3b-0b6e9d0e2c11";
  const now = "2026-12-13T08:00:00.000Z";
  const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
  const SUITE = { id: "proposed-1", label: "The new tests pass", command: { cwd: "app", executable: "pytest", args: ["tests/test_new.py"], timeoutSeconds: 120 } };
  const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: { pass: true, reason: "ok" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" } } };
  const workflow = (): WorkflowSnapshot => {
    const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
    return WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }), stage: "PULL_REQUEST", state: "READY", candidate: CODE,
      checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] }, verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
      reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } } });
  };
  const rows = (art: PromptChecksArtifact | undefined) => {
    const plan = planOf({ checks: { proposed: [SUITE], proves: { "proposed-1": ["1"] } }, claims: [{ id: "1", text: "The agent offers a refund when an order is late." }] });
    const patched = [{ path: "tests/test_new.py", status: "added", patch: "@@ -0,0 +1,2 @@\n+def test_new():\n+    assert thing() == 1" }];
    const testProof = { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }] } as never;
    const context: ProofContext = { plan, planOnly: true, testProof, checkBaseRuns: { "proposed-1": "failed" }, promptChecks: art, testRules: { reviews: reviewedForPlan("proposed-1", plan, REVIEWED), testSources: testSourcesOf(patched) } };
    const files = { files: [{ repository: "app", path: "app/main.py", added: 4, removed: 0 }, { repository: "app", path: "tests/test_new.py", added: 5, removed: 0 }], complete: true };
    return proofParts(workflow(), context, files)!.table.rows;
  };

  it("the test proves it; the AI behaviour check could not run for want of a key: Proven, with a note", () => {
    const row = rows(artifact({ outcome: "not_run", notRunReason: "no_ai_key", cases: [] }))[0]!;
    expect(row.result).toBe("proven");
    expect(row.ruleVerdict).toMatchObject({ result: "proven", kind: "test" });
    expect(row.notes).toContain("the AI behaviour check couldn't run: no AI key is connected for this project");
    expect(row.evidence.some((item) => item.kind === "prompt_check")).toBe(false);
    expect(rows(undefined)[0]).toMatchObject({ result: "proven", ruleVerdict: { kind: "test" } });
  });

  it("a prompt check that RAN and failed still fails the requirement beside a proving test", () => {
    expect(rows(artifact({ cases: cases(0, 0) }))[0]).toMatchObject({ result: "failed" });
  });

  it("the note reaches the proof record, the PR's requirement table and the one-line proof (Slack, Linear, the GitHub check)", () => {
    const list = rows(artifact({ outcome: "not_run", notRunReason: "no_ai_key", cases: [] }));
    const record = buildProofSummary({ table: { rows: list, notTested: [] }, checkResults: [], pictures: [] });
    const note = "the AI behaviour check couldn't run: no AI key is connected for this project";
    expect(record.requirements[0]).toMatchObject({ id: "1", status: "proven", state: "proven" });
    expect(record.requirements[0]!.notes).toContain(note);
    expect(proofLine({ ...record, checks: [{ name: "unit", result: "pass", link: "" }] })).toContain(`Note: ${note}`);
    // The same record without the note has the same state.
    const clean = buildProofSummary({ table: { rows: rows(undefined), notTested: [] }, checkResults: [], pictures: [] });
    expect(clean.requirements[0]).toMatchObject({ status: "proven", state: "proven" });
    expect(clean.requirements[0]!.notes).toContain("the AI behaviour check couldn't run: the AI behaviour check did not run");
  });
});

describe("the plan check and the planner's instructions", () => {
  it("a plan that changes a prompt file and has no AI behaviour check is sent back once, with a fixed sentence", () => {
    const plan = planOf({ filesChanged: ["deskbot/prompts/system.txt"] }); delete plan.promptChecks; delete plan.promptRunner;
    const found = planQualityFindings(plan, { kind: "plan" }).filter((finding) => finding.code === "prompt-check-missing");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ revisable: true, claimIds: ["1", "2"] });
    // Not when the plan has checks, a reason for each requirement, or changes no prompt.
    expect(planQualityFindings(planOf({ filesChanged: ["deskbot/prompts/system.txt"] }), { kind: "plan" }).some((finding) => finding.code === "prompt-check-missing")).toBe(false);
    const reasoned = planOf({ filesChanged: ["deskbot/prompts/system.txt"], noCheck: { "1": { kind: "other", reason: "x" }, "2": { kind: "other", reason: "x" } } }); delete reasoned.promptChecks; delete reasoned.promptRunner;
    expect(planQualityFindings(reasoned, { kind: "plan" }).some((finding) => finding.code === "prompt-check-missing")).toBe(false);
    const code = planOf({ filesChanged: ["deskbot/agent.py"] }); delete code.promptChecks; delete code.promptRunner;
    expect(planQualityFindings(code, { kind: "plan" }).some((finding) => finding.code === "prompt-check-missing")).toBe(false);
  });

  it("every coding plan is asked for the members, with the golden file and the runner's contract named", () => {
    const text = planDocumentInstructions({ kind: "plan", path: "FULL", anchors: true, planQuality: true, promptChecks: true });
    expect(text).toContain(PROMPT_CHECKS_GUIDANCE);
    for (const word of ["promptChecks", "promptRunner", "rovara/prompt-cases.jsonl", ".rovara/prompt-cases.json", ".rovara/prompt-answers.json", "ROVARA_EVAL_IDS", "at least 2", "FAIL with the old prompt"]) expect(PROMPT_CHECKS_GUIDANCE, word).toContain(word);
    expect(planDocumentInstructions({ kind: "plan", path: "FULL", anchors: true, planQuality: true })).not.toContain("AI behaviour checks:");
    expect(planDocumentInstructions({ kind: "design", path: "FULL", anchors: true, planQuality: true, promptChecks: true })).not.toContain("AI behaviour checks:");
  });
});

describe("what a CHECKS dispatch carries", () => {
  const task = { companyId: "co", ownerKey: "o", workspaceId: "w", project: "p", taskId: "t" } as never;
  const access = { row: "vertex" as const, runsOn: "Vertex AI", hold: { company: "co", project: "p", selection: `plan:${DIGEST}`, inputsDigest: DIGEST, maxCalls: 400, maxCostMicros: 4_000_000 }, judges: [] };
  const tier = (codes: string[]) => ({ flow: { tier: { reasons: codes.map((code) => ({ code })) } } }) as never;
  const deps = (found: unknown) => ({ artifacts: undefined, companyId: "co", store: { query: async () => ({ items: [] }), get: async () => undefined }, promptChecksAccess: found === "absent" ? undefined : async () => found }) as never;

  it("a plan with checks sends the cases, the runner and the digest the BROKER computed, with the project's access", async () => {
    approvedPlan.value = { sha256: "d".repeat(64), structured: planOf() };
    const sent = await promptChecksPart(deps(access), task, tier([]));
    expect(sent).toMatchObject({ mode: "run", pass: 1, digest: DIGEST, runner: RUNNER, access: { row: "vertex" } });
    expect(sent!.checks).toEqual(CHECKS);
  });

  // Never a block: no key and no seam are reasons the run carries, not refusals.
  it("no key, or no seam, is a reason on the run", async () => {
    approvedPlan.value = { sha256: "d".repeat(64), structured: planOf() };
    expect(await promptChecksPart(deps("no_key"), task, tier([]))).toMatchObject({ mode: "run", notRun: "no_ai_key" });
    expect((await promptChecksPart(deps("no_key"), task, tier([])))!.access).toBeUndefined();
    expect(await promptChecksPart(deps("absent"), task, tier([]))).toMatchObject({ mode: "run", notRun: "not_connected" });
  });

  it("a plan with none sends a detect run only when the change touches AI code, keyed to the approved plan; otherwise nothing", async () => {
    const bare = planOf(); delete bare.promptChecks; delete bare.promptRunner;
    approvedPlan.value = { sha256: "d".repeat(64), structured: bare };
    expect(await promptChecksPart(deps(access), task, tier(["ai_code_touched"]))).toMatchObject({ mode: "detect", pass: 1, access: { row: "vertex" } });
    expect(await promptChecksPart(deps(access), task, tier(["eval_hint"]))).toMatchObject({ mode: "detect" });
    expect(await promptChecksPart(deps(access), task, tier(["large_diff"]))).toBeUndefined();
    approvedPlan.value = undefined;
    expect(await promptChecksPart(deps(access), task, tier(["eval_hint"]))).toBeUndefined();
  });

  it("an older worker is sent none, and the run reads Couldn't check", () => {
    const payload: Record<string, unknown> = { promptChecks: { mode: "detect", pass: 1 } };
    const log = vi.fn();
    withoutUnsupportedPromptChecks(payload, ["task.evalRound.v1"], log);
    expect(payload["promptChecks"]).toBeUndefined();
    expect(log).toHaveBeenCalledWith({ event: "prompt_checks_dropped_unsupported_worker" });
    const kept: Record<string, unknown> = { promptChecks: { mode: "detect", pass: 1 } };
    withoutUnsupportedPromptChecks(kept, ["task.promptChecks.v1"], log);
    expect(kept["promptChecks"]).toBeDefined();
  });
});

describe("reading the artifact back", () => {
  const COMPANY = `org_${"a".repeat(20)}`;
  const OPERATION = "op1";
  const rows = (saved: Record<string, string>) => {
    const store = {
      get: async (key: { pk: string; sk: string }) => (key.sk === "META" ? { companyId: COMPANY } : key.sk === `ARTIFACT#${OPERATION}#${PROMPT_CHECKS_ARTIFACT}` ? { objectKey: `private/o/w/${OPERATION}/${PROMPT_CHECKS_ARTIFACT}` } : undefined),
      query: async () => ({ items: [{ id: OPERATION, createdAt: "2026-12-13T08:00:00Z", dispatch: { payload: { promptChecks: { mode: "run" } } } }, { id: "other", createdAt: "2026-12-13T09:00:00Z", dispatch: { payload: {} } }] }),
    };
    const artifacts = { get: async (key: string) => (saved[key] === undefined ? undefined : new TextEncoder().encode(saved[key])) };
    return { companyId: COMPANY, store, artifacts } as never;
  };
  const task = { ownerKey: "o", workspaceId: "w", companyId: COMPANY } as never;
  const key = `private/o/w/${OPERATION}/${PROMPT_CHECKS_ARTIFACT}`;

  it("reads the artifact of exactly this code, and nothing for another code, a damaged file or another company's task", async () => {
    const good = artifact();
    expect(await promptChecksOfTask(rows({ [key]: JSON.stringify(good) }), task, good.candidateDigest)).toEqual(good);
    expect(await promptChecksOfTask(rows({ [key]: JSON.stringify(good) }), task, "b".repeat(64))).toBeUndefined();
    expect(await promptChecksOfTask(rows({ [key]: "{not json" }), task, good.candidateDigest)).toBeUndefined();
    expect(await promptChecksOfTask(rows({ [key]: JSON.stringify({ ...good, extra: 1 }) }), task, good.candidateDigest)).toBeUndefined();
    expect(await promptChecksOfTask(rows({ [key]: JSON.stringify(good) }), { ...(task as object), companyId: "other" } as never, good.candidateDigest)).toBeUndefined();
    expect(await promptChecksOfTask(rows({}), task, undefined)).toBeUndefined();
  });
});
