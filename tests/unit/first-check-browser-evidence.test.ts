// TE-H1 pictures on a task's FIRST check (DEC 241): for a project with a saved, usable browser recipe, a coding run whose own checks passed is followed by a real CHECKS run on the same code, which photographs the changed pages. The real
// `recordBuilt`, the real dispatcher and the real hosted keeper run; only the worker's reports are written by hand. What the coding run alone knows is carried to the CHECKS result; a project with no recipe is recorded exactly as
// it always was; a worker that cannot take the pictures, or a capture that fails, never stops the task.
import { createHash, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_VIDEO_FEATURE, WORKER_INVOCATION_FEATURES, change, createCandidateManifest, encodeBrowserEvidenceUpload, mutationRanSentence, outsidePlanNote,
  type BrowserEvidenceCaptured, type OrgId, type WorkflowSnapshot, type WorkflowTestChanges,
} from "@agentx/contracts";
import { CAPABILITY_HEADER, createCallbackHandler } from "../../packages/broker/src/services/callbacks.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { checksStepInputs, startChecksRerun, startFirstChecks, FIRST_CHECKS_NOT_STARTED_REASON } from "../../packages/broker/src/core/build-step/start.js";
import { commitAndContinue } from "../../packages/broker/src/core/build-step/results.js";
import { dueDispatchRows } from "../../packages/broker/src/core/task-flow/dispatch-rows.js";
import { saveStoredRecipe } from "../../packages/broker/src/core/proof/browser-evidence-recipe.js";
import { createDocumentObjectStorage } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { loadEvidenceRead } from "../../packages/broker/src/core/proof/evidence-keep.js";
import { UPLOAD_CHUNK_BYTES } from "../../packages/broker/src/core/e2e/uploads-chunks.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { toDocument, type OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { hostedBrowserEvidence } from "../../packages/broker/src/core-host/hosted-browser-evidence.js";
import { hostedKeepEvidence } from "../../packages/broker/src/core-host/hosted-evidence.js";
import { createHarness, definition, newRequestId } from "../support/task-flow-harness.js";

// What the plan names and what the coder changed are answered by hand (the judgement and the readers are their own tests); everything else is the real thing.
const answers = vi.hoisted(() => ({ judged: undefined as undefined | { record: unknown; turn: boolean }, judgedCalls: 0, files: undefined as undefined | { files: Array<{ path: string }>; complete: boolean } }));
vi.mock("../../packages/broker/src/core/build-step/test-change-gate.js", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  builtTestChanges: async () => { answers.judgedCalls++; return answers.judged; },
}));
vi.mock("../../packages/broker/src/core/build-step/changed-files.js", async (original) => ({ ...(await original<Record<string, unknown>>()), reportedDiffRead: async () => answers.files }));
vi.mock("../../packages/broker/src/developer/plan-document-reader.js", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  loadWorkflowDocument: async () => ({ format: "markdown", markdown: "This change edits src/checkout.ts." }),
}));

/** Any state but BLOCKED: the review that follows may already be running. */
const NOT_BLOCKED: unknown = expect.not.stringMatching(/^BLOCKED$/u);
const COMPANY: OrgId = "org_bbbbbbbbbbbbbbbbbbbb";
const ORIGIN = "https://app.example.test";
const RECIPE = { startCommand: "npm run start", port: 4321, routes: [{ path: "/checkout", files: ["src/checkout/**"] }] };
const CANDIDATE = createCandidateManifest([{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
const STRENGTH = { candidateDigest: CANDIDATE.digest, status: "ran" as const, sentence: mutationRanSentence(6, 8), triggers: ["always" as const], caught: 6, counted: 8, survivors: [], extraTurn: false };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const jpeg = (seed: string) => { const bytes = new Uint8Array(500); bytes.set([0xff, 0xd8, 0xff]); bytes.fill(seed.charCodeAt(0), 3); return bytes; };
const shot = (seed: string) => ({ bytes: jpeg(seed), sha256: sha(jpeg(seed)) });
const shown = (): BrowserEvidenceCaptured => ({ isolation: "sandbox", durationMs: 3_000, notShown: [], moreNotShown: 0,
  routes: [{ route: "/checkout", status: "shown", before: shot("a"), after: shot("b"), consoleErrors: { before: 0, after: 0 } }] });
const notShown = (): BrowserEvidenceCaptured => ({ isolation: "sandbox", durationMs: 3_000, notShown: [], moreNotShown: 0, routes: [{ route: "/checkout", status: "not_run", reason: "page_did_not_load" }] });

const report = (status: "PASS" | "FAIL" = "PASS") => ({ status: status === "PASS" ? "verified" : "regression", source: "project", preambleVersion: "v1", preambleSha256: "a".repeat(64), extraTry: "not_needed", agentClaim: "none",
  checks: [{ id: "readiness:0", label: "npm test", source: "project", before: "passed", after: status === "PASS" ? "passed" : "failed", class: status === "PASS" ? "passing" : "regression", output: " Tests  5 passed (5)\n", durationMs: 700, exitCode: status === "PASS" ? 0 : 1 }] });
const built = (checks: unknown, extra: Record<string, unknown> = {}) => ({ kind: "built" as const, result: { checks, workflowCandidateRepositories: CANDIDATE.repositories, workflowCheckCandidateRepositories: CANDIDATE.repositories, ...extra } });

async function world(options: { features?: readonly string[]; recipe?: boolean; hosted?: boolean; devcontainer?: boolean } = {}) {
  const h = createHarness({ companyId: COMPANY, understandFirst: false, machines: { startingChecks: 0, features: options.features ?? WORKER_INVOCATION_FEATURES } });
  await h.registerProject(options.devcontainer === true ? { ...definition, devcontainer: { repository: "demo" } } : undefined);
  const blobs = createDocumentObjectStorage(h.store, { companyId: COMPANY });
  const evidence = { blobs, store: h.store, companyId: COMPANY, env: {}, now: () => h.clock.now, log: () => undefined };
  if (options.hosted !== false) {
    // What aws/core-engine-root.ts hands the flow of a hosted company.
    h.deps.keepEvidence = hostedKeepEvidence(evidence);
    h.deps.browserEvidence = hostedBrowserEvidence({ ...evidence, webAppOrigin: () => ORIGIN });
  }
  if (options.recipe !== false) await saveStoredRecipe(h.store, COMPANY, "payments", RECIPE, { expectedVersion: undefined, now: () => h.clock.now });
  const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Show checkout", workflow: true, workflowPath: "QUICK" });
  const answered = new Set<string>();
  for (let round = 0; round < 8; round++) {
    const current = (await readWorkspace(h.deps, started.task.workspaceId))!;
    if (current.status === "READY" && current.activeOperationId === null) break;
    await h.flow.dispatchOnce({ maxMessages: 10 }); h.clock.advance(70);
    const after = (await readWorkspace(h.deps, started.task.workspaceId))!;
    const job = after.machine === undefined ? undefined : h.machines.delivered(after.machine.machineId).find((delivered) => !answered.has(delivered.operationId));
    if (job === undefined) continue;
    answered.add(job.operationId);
    await h.flow.recordResult({ workspaceId: after.id, operationId: job.operationId, fence: job.fence ?? after.fence, status: "SUCCEEDED" });
  }
  const task = (await readTask(h.deps, started.task.taskId))!;
  const workflow = { ...task.workflow!, revision: task.workflow!.revision + 1, stage: "IMPLEMENT", state: "RUNNING", reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }],
    artifacts: [{ id: "plan-1", type: "plan", version: 1, sha256: "f".repeat(64), producer: "planner", objectKey: "plans/plan-1.md", createdAt: "2026-12-07T12:00:00.000Z" }],
    checkPolicy: { required: [{ id: "unit", label: "Unit", kind: "test", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 60 } }], optional: [], selectedOptionalIds: [], proposed: [] },
  } as never;
  await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(workflow))] });
  const coding = { ...(await readWorkspace(h.deps, task.workspaceId))!, sk: `OPERATION#${randomUUID()}`, id: randomUUID(), entityType: "OPERATION", kind: "task", workflowMode: "IMPLEMENT", workflowRevision: (workflow as { revision: number }).revision,
    companyId: COMPANY, workspaceId: task.workspaceId } as unknown as OperationRecord;
  /** The coding run ends with its own report. */
  const implemented = async (checks: unknown = report(), extra: Record<string, unknown> = { mutationCheck: STRENGTH }) =>
    recordBuilt(h.deps, (await readTask(h.deps, task.taskId))!, coding, { status: "SUCCEEDED", outcome: built(checks, extra) });
  const now = async () => (await readTask(h.deps, task.taskId))!;
  const checksRun = async () => {
    const operation = (await workspaceOperations(h.deps, task.workspaceId)).find((candidate) => candidate.workflowMode === "CHECKS");
    if (operation === undefined) return undefined;
    await h.flow.dispatchOnce({ maxMessages: 10 });
    const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
    const job = h.machines.delivered(workspace.machine!.machineId).find((delivered) => delivered.operationId === operation.id) as { payload: Record<string, unknown>; callbackCapability: string; fence?: number } | undefined;
    return { operation, job, workspace };
  };
  const finishChecks = async (run: NonNullable<Awaited<ReturnType<typeof checksRun>>>, checks: unknown = report()) =>
    h.flow.recordResult({ workspaceId: run.workspace.id, operationId: run.operation.id, fence: run.job?.fence ?? run.workspace.fence, status: "SUCCEEDED", outcome: built(checks) });
  const handler = () => createCallbackHandler({ flow: h.deps, blobs, grants: { exchange: async () => { throw new Error("unused"); }, inspect: () => { throw new Error("unused"); } } });
  const post = (route: { workspaceId: string; operationId: string }, token: string, body: unknown) => handler()({
    method: "POST", path: `/v1/internal/workspaces/${route.workspaceId}/operations/${route.operationId}/browser-evidence`, headers: { [CAPABILITY_HEADER]: token }, body: JSON.stringify(body) });
  const upload = async (run: NonNullable<Awaited<ReturnType<typeof checksRun>>>, captured: BrowserEvidenceCaptured) => {
    const route = { workspaceId: run.workspace.id, operationId: run.operation.id };
    const token = run.job!.callbackCapability;
    const bytes = Buffer.from(encodeBrowserEvidenceUpload(captured));
    const digest = sha(bytes);
    const init = await post(route, token, { stage: "init", totalBytes: bytes.byteLength, chunkCount: Math.ceil(bytes.byteLength / UPLOAD_CHUNK_BYTES), sha256: digest });
    const { uploadId, chunkCount } = JSON.parse(init.body ?? "{}") as { uploadId: string; chunkCount: number };
    for (let index = 0; index < chunkCount; index += 1) {
      const chunk = bytes.subarray(index * UPLOAD_CHUNK_BYTES, Math.min((index + 1) * UPLOAD_CHUNK_BYTES, bytes.byteLength));
      await post(route, token, { stage: "chunk", uploadId, index, bytesBase64: chunk.toString("base64"), sha256: sha(chunk) });
    }
    return post(route, token, { stage: "finalize", uploadId, sha256: digest });
  };
  const actionsOf = (token: string): string[] => (JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8")) as { actions: string[] }).actions;
  const pack = async () => loadEvidenceRead(blobs, await now(), CANDIDATE.digest);
  return { h, task, now, implemented, checksRun, finishChecks, upload, actionsOf, pack };
}

beforeEach(() => { answers.judged = undefined; answers.judgedCalls = 0; answers.files = undefined; });

/** The control: the same coding run for a project with no recipe, which is the path every task took before. */
async function withoutRecipe() {
  const w = await world({ recipe: false });
  await w.implemented();
  return { w, workflow: (await w.now()).workflow! };
}

describe("the first check of a project with a saved recipe", () => {
  it("runs a real CHECKS run after a passing coding run, takes the pictures, and records a pack with the pairs and the same verdict as without them", async () => {
    answers.files = { complete: true, files: [{ path: "src/checkout.ts" }, { path: "src/extra.ts" }] };
    const control = await withoutRecipe();
    const w = await world();
    await w.implemented();
    // The coding run's own verification is not recorded: the task waits on the CHECKS run, which is started (the code and its base are the candidate's).
    const waiting = (await w.now()).workflow!;
    expect(waiting).toMatchObject({ stage: "VERIFY", state: "RUNNING", candidate: { digest: CANDIDATE.digest } });
    expect(waiting.verification).toBeUndefined();
    const run = (await w.checksRun())!;
    expect(run.job).toBeDefined();
    expect(run.job!.payload).toMatchObject({ browserEvidence: RECIPE, evidenceCapture: true, workflowBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }] });
    expect(w.actionsOf(run.job!.callbackCapability)).toContain("browser-evidence");
    expect(w.actionsOf(run.job!.callbackCapability)).not.toContain("browser-evidence-sign-in");
    expect((await w.upload(run, shown())).statusCode).toBe(200);
    await w.finishChecks(run);
    const workflow = (await w.now()).workflow!;
    // The verdict is the CHECKS run's own, and it is the one the same code gets without pictures.
    expect(workflow).toMatchObject({ stage: "REVIEW", state: NOT_BLOCKED, candidate: { digest: CANDIDATE.digest } });
    expect(workflow.verification?.results).toEqual(control.workflow.verification?.results);
    expect({ stage: workflow.stage, state: workflow.state, blockReason: workflow.blockReason }).toEqual({ stage: control.workflow.stage, state: control.workflow.state, blockReason: control.workflow.blockReason });
    // The v2 pack has the browser check with its pairs.
    const read = await w.pack();
    expect(read?.status).toBe("v2");
    const check = read?.status === "v2" ? read.pack.checks.find((candidate) => candidate.id === "browser_evidence") : undefined;
    expect(check).toMatchObject({ kind: "visual", runBy: "rovara" });
    expect(check?.pairs?.map((pair) => ({ id: pair.id, before: pair.before?.sha256, after: pair.after?.sha256 }))).toEqual([{ id: "/checkout", before: shot("a").sha256, after: shot("b").sha256 }]);
    expect(await w.h.deps.browserEvidence!.linesOf(await w.now(), CANDIDATE.digest)).not.toEqual([]);
  });

  it("carries what only the coding run knows: test strength, the plan-checked test changes, the unplanned-files note and the checks' policy", async () => {
    const judged: WorkflowTestChanges = { turnGiven: true, candidateDigest: CANDIDATE.digest, basis: "plan", planned: [{ test: "tests/checkout.test.ts", change: "update", reason: "The total is rounded." }] };
    answers.judged = { record: judged, turn: false };
    answers.files = { complete: true, files: [{ path: "src/checkout.ts" }, { path: "src/extra.ts" }] };
    const w = await world();
    await w.implemented();
    // Already while the CHECKS run is out, the workflow holds them for exactly this code.
    const waiting = (await w.now()).workflow!;
    expect(waiting.testStrength).toEqual(STRENGTH);
    expect(waiting.testChanges).toMatchObject({ candidateDigest: CANDIDATE.digest, planned: [{ test: "tests/checkout.test.ts" }] });
    expect(waiting.flow?.outsidePlanFiles).toEqual(["src/extra.ts"]);
    const run = (await w.checksRun())!;
    await w.finishChecks(run);
    const workflow = (await w.now()).workflow!;
    expect(workflow).toMatchObject({ stage: "REVIEW", state: NOT_BLOCKED });
    expect(workflow.testStrength).toEqual(STRENGTH);
    expect(workflow.testChanges).toMatchObject({ candidateDigest: CANDIDATE.digest, planned: [{ test: "tests/checkout.test.ts" }] });
    expect(outsidePlanNote(workflow.flow)).toBe("Changed 1 file the plan did not name: src/extra.ts.");
    // The policy the coding run left (its detected and disputed checks are written into it before the CHECKS run starts) is the one the CHECKS result keeps.
    expect(JSON.stringify(workflow.checkPolicy)).toBe(JSON.stringify(waiting.checkPolicy));
  });

  it("leaves an unplanned test change to the ordinary path: the build is sent back to coding, never diverted", async () => {
    answers.judged = { record: { turnGiven: true, candidateDigest: CANDIDATE.digest, basis: "plan", turn: [{ test: "tests/checkout.test.ts", change: "remove" }] }, turn: true };
    const w = await world();
    await w.implemented();
    expect((await w.now()).workflow).toMatchObject({ stage: "IMPLEMENT", state: NOT_BLOCKED });
    expect(await w.checksRun()).toBeUndefined();
  });

  it("a failing check from the CHECKS run behaves like any checks rerun: the task is blocked at its checks", async () => {
    const w = await world();
    await w.implemented();
    const run = (await w.checksRun())!;
    await w.finishChecks(run, report("FAIL"));
    const workflow = (await w.now()).workflow!;
    expect(workflow.stage).toBe("VERIFY");
    expect(workflow.state).toBe("BLOCKED");
    expect(workflow.verification?.results.map((result) => result.status)).toEqual(["FAILED"]);
  });

  it("a coding run whose own checks failed is recorded as before, with no CHECKS run", async () => {
    const w = await world();
    await w.implemented(report("FAIL"));
    const workflow = (await w.now()).workflow!;
    expect(workflow).toMatchObject({ stage: "VERIFY", state: "BLOCKED" });
    expect(await w.checksRun()).toBeUndefined();
  });

  it("is only for the first candidate: a later coding run (after a review sent the code back) is recorded as before", async () => {
    const w = await world();
    const task = await w.now();
    await w.h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument({ ...task.workflow!, candidate: createCandidateManifest([{ repositoryId: "demo", commitSha: "d".repeat(40), treeSha: "e".repeat(40), baseCommitSha: "c".repeat(40) }]) }))] });
    await w.implemented();
    expect(await w.checksRun()).toBeUndefined();
    expect((await w.now()).workflow).toMatchObject({ stage: "REVIEW", state: NOT_BLOCKED });
  });
});

describe("a project with no usable recipe is recorded exactly as before", () => {
  it("no recipe: the coding run's verification is recorded at once, no CHECKS run, and the facts are as they were", async () => {
    answers.files = { complete: true, files: [{ path: "src/checkout.ts" }, { path: "src/extra.ts" }] };
    const { w, workflow } = await withoutRecipe();
    expect(workflow).toMatchObject({ stage: "REVIEW", state: NOT_BLOCKED, candidate: { digest: CANDIDATE.digest } });
    expect(workflow.verification?.results).toEqual([{ checkId: "unit", status: "PASS" }]);
    expect(workflow.testStrength).toEqual(STRENGTH);
    expect(workflow.flow?.outsidePlanFiles).toEqual(["src/extra.ts"]);
    expect(await w.checksRun()).toBeUndefined();
    expect(answers.judgedCalls).toBe(1);
  });

  it("a hosted company with no evidence seams (or a recipe it cannot use) takes the same path", async () => {
    const bare = await world({ hosted: false });
    await bare.implemented();
    expect((await bare.now()).workflow).toMatchObject({ stage: "REVIEW", state: NOT_BLOCKED });
    expect(await bare.checksRun()).toBeUndefined();
    const signIn = await world({ recipe: false });
    await saveStoredRecipe(signIn.h.store, COMPANY, "payments", { ...RECIPE, signIn: { path: "/login", usernameSelector: "#u", passwordSelector: "#p", submitSelector: "#go", successPath: "/home", credentialRef: "be-payments-signin" } }, { expectedVersion: undefined, now: () => signIn.h.clock.now });
    await signIn.implemented();
    expect((await signIn.now()).workflow).toMatchObject({ stage: "REVIEW", state: NOT_BLOCKED });
    expect(await signIn.checksRun()).toBeUndefined();
  });
});

describe("the pictures never stop the task", () => {
  it("a worker that cannot take browser evidence runs the checks without it (nothing is refused, and its capability does not name the upload)", async () => {
    const w = await world({ features: WORKER_INVOCATION_FEATURES.filter((feature) => feature !== BROWSER_EVIDENCE_FEATURE) });
    await w.implemented();
    const run = (await w.checksRun())!;
    expect(run.job).toBeDefined();
    expect(run.job!.payload).not.toHaveProperty("browserEvidence");
    expect(run.job!.payload).toMatchObject({ evidenceCapture: true });
    expect(w.actionsOf(run.job!.callbackCapability)).not.toContain("browser-evidence");
    expect((await w.upload(run, shown())).body).toContain("CALLBACK_FORBIDDEN");
    await w.finishChecks(run);
    expect((await w.now()).workflow).toMatchObject({ stage: "REVIEW", state: NOT_BLOCKED });
    expect((await w.pack())?.status).toBe("v1");
  });

  it("the same for a rerun of the checks: a worker without the feature is no longer refused", async () => {
    const w = await world({ features: WORKER_INVOCATION_FEATURES.filter((feature) => feature !== BROWSER_EVIDENCE_FEATURE), hosted: true });
    const task = await w.now();
    const base = task.workflow!;
    await w.h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument({ ...base, revision: base.revision + 1, stage: "VERIFY", state: "BLOCKED", blockReason: "candidate checks failed or have unknown results", candidate: CANDIDATE, reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }] }))] });
    const current = await w.now();
    expect(await startChecksRerun(w.h.deps, { taskId: task.taskId, workflowRevision: current.workflow!.revision }, { requestId: newRequestId(), actorId: "owner" })).toBe("STARTED");
    const run = (await w.checksRun())!;
    expect(run.job).toBeDefined();
    expect(run.job!.payload).not.toHaveProperty("browserEvidence");
    expect(w.actionsOf(run.job!.callbackCapability)).not.toContain("browser-evidence");
  });

  it("a capture that fails (no upload at all, or pictures the page did not give) is a note, never a red task", async () => {
    const none = await world();
    await none.implemented();
    await none.finishChecks((await none.checksRun())!);
    expect((await none.now()).workflow).toMatchObject({ stage: "REVIEW", state: NOT_BLOCKED });
    const failed = await world();
    await failed.implemented();
    const run = (await failed.checksRun())!;
    expect((await failed.upload(run, notShown())).statusCode).toBe(200);
    await failed.finishChecks(run);
    const workflow = (await failed.now()).workflow!;
    expect(workflow).toMatchObject({ stage: "REVIEW", state: NOT_BLOCKED });
    expect(workflow.blockReason).toBeUndefined();
    const read = await failed.pack();
    expect(read?.status).toBe("v2");
    const check = read?.status === "v2" ? read.pack.checks.find((candidate) => candidate.id === "browser_evidence") : undefined;
    expect(check).toMatchObject({ kind: "visual", class: "not_rerun" });
  });
});

describe("the first check never leaves a task waiting, never asks for more than it did, and queues only for itself", () => {
  const waiting = async (w: Awaited<ReturnType<typeof world>>, over: Record<string, unknown>) => {
    const task = await w.now();
    const base = task.workflow!;
    await w.h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument({ ...base, revision: base.revision + 1, stage: "VERIFY", state: "WAITING", ...over }))] });
    return (await w.now()).workflow!.revision;
  };

  it("a first check that cannot start (no checks to run) blocks the task with a plain sentence, offering Retry, instead of leaving it waiting", async () => {
    const w = await world();
    const revision = await waiting(w, { candidate: CANDIDATE, checkPolicy: undefined });
    expect(await startFirstChecks(w.h.deps, { taskId: w.task.taskId, workflowRevision: revision })).toBe("STALE");
    expect((await w.now()).workflow).toMatchObject({ stage: "VERIFY", state: "BLOCKED", blockReason: FIRST_CHECKS_NOT_STARTED_REASON });
  });

  it("the CHECKS row is queued only for a required application round or for a candidate with nothing verified yet", async () => {
    const w = await world();
    const task = await w.now();
    const base = task.workflow!;
    const rows = async () => (await dueDispatchRows(w.h.deps.store, COMPANY, new Date(w.h.clock.now + 3_600_000).toISOString(), 50)).filter((row) => row.taskId === task.taskId && row.kind === "CHECKS");
    // No candidate: nothing is queued (a stray VERIFY/WAITING is never a trap).
    await commitAndContinue(w.h.deps, task, { ...base, revision: base.revision + 1, stage: "VERIFY", state: "WAITING" } as never, new Date(w.h.clock.now).toISOString());
    expect(await rows()).toHaveLength(0);
  });

  it("the first check never asks for the paid eval round, though a rerun of the same task would", async () => {
    const w = await world();
    w.h.deps.artifacts ??= { list: async () => [], read: async () => undefined } as never;
    const task = await w.now();
    const flow = { ...task.workflow!.flow, tier: { reasons: [{ code: "eval_hint", path: "agent/agent.py" }] } };
    const workflow = { ...task.workflow!, flow } as unknown as WorkflowSnapshot;
    const selected = [{ id: "unit", label: "Unit", kind: "test", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 60 } }] as never;
    const without = await checksStepInputs(w.h.deps, { ...task, workflow }, workflow, selected, true);
    expect(typeof without === "string" ? undefined : without.payload?.["evalRequest"]).toBeUndefined();
    const withEval = await checksStepInputs(w.h.deps, { ...task, workflow }, workflow, selected);
    expect(typeof withEval === "string" ? undefined : withEval.payload?.["evalRequest"]).toMatchObject({ reason: "eval_hint" });
  });
});

describe("what the first check leaves alone", () => {
  it("a project with a dev container is recorded as before (its fresh start could rewrite files and stop the checks the coding run passed)", async () => {
    const w = await world({ devcontainer: true });
    await w.implemented();
    expect((await w.now()).workflow).toMatchObject({ stage: "REVIEW", state: NOT_BLOCKED });
    expect(await w.checksRun()).toBeUndefined();
  });

  it("a recipe with a video, on a worker that takes the pictures but not the video, is sent without its video; no browser feature is a condition of the first check", async () => {
    const withVideo = { ...RECIPE, video: { fixtureDataOnly: true } };
    for (const features of [WORKER_INVOCATION_FEATURES.filter((feature) => feature !== BROWSER_EVIDENCE_VIDEO_FEATURE), WORKER_INVOCATION_FEATURES.filter((feature) => feature !== BROWSER_EVIDENCE_VIDEO_FEATURE && feature !== BROWSER_EVIDENCE_FEATURE)]) {
      const w = await world({ features, recipe: false });
      w.h.deps.browserEvidence = { recipe: async () => withVideo as never, linesOf: async () => [] };
      await w.implemented();
      const run = (await w.checksRun())!;
      expect(run.job).toBeDefined();
      if (features.includes(BROWSER_EVIDENCE_FEATURE)) expect(run.job!.payload["browserEvidence"]).toEqual(RECIPE);
      else expect(run.job!.payload).not.toHaveProperty("browserEvidence");
      await w.finishChecks(run);
      expect((await w.now()).workflow).toMatchObject({ stage: "REVIEW", state: NOT_BLOCKED });
    }
  });

  it("started end to end for a task whose tier holds an eval hint, the first check sends no eval request", async () => {
    const w = await world();
    w.h.deps.artifacts ??= { list: async () => [], read: async () => undefined } as never;
    const task = await w.now();
    const base = task.workflow!;
    const flow = { ...base.flow, tier: { reasons: [{ code: "eval_hint", path: "agent/agent.py" }] } };
    await w.h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument({ ...base, flow, revision: base.revision + 1, stage: "VERIFY", state: "WAITING", candidate: CANDIDATE }))] });
    const revision = (await w.now()).workflow!.revision;
    expect(await startFirstChecks(w.h.deps, { taskId: task.taskId, workflowRevision: revision })).toBe("STARTED");
    const run = (await w.checksRun())!;
    expect(run.job).toBeDefined();
    expect(run.job!.payload).not.toHaveProperty("evalRequest");
    expect(w.actionsOf(run.job!.callbackCapability)).not.toContain("eval-plan");
  });
});
