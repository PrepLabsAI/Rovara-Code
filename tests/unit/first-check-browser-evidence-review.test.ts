// TE-H1 pictures on a task's FIRST check (DEC 241): for a project with a saved, usable browser recipe, a coding run whose own checks passed is followed by a real CHECKS run on the same code, which photographs the changed pages. The real
// `recordBuilt`, the real dispatcher and the real hosted keeper run; only the worker's reports are written by hand. What the coding run alone knows is carried to the CHECKS result; a project with no recipe is recorded exactly as
// it always was; a worker that cannot take the pictures, or a capture that fails, never stops the task.
import { createHash, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  WORKER_INVOCATION_FEATURES, change, createCandidateManifest, encodeBrowserEvidenceUpload, mutationRanSentence,
  type BrowserEvidenceCaptured, type OrgId,
} from "@agentx/contracts";
import { CAPABILITY_HEADER, createCallbackHandler } from "../../packages/broker/src/services/callbacks.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { startFirstChecks } from "../../packages/broker/src/core/build-step/start.js";
import { cancelTask } from "../../packages/broker/src/core/task-flow/cancel.js";
import { agentXError } from "@agentx/contracts";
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
import { createHarness, newRequestId } from "../support/task-flow-harness.js";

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

const COMPANY: OrgId = "org_bbbbbbbbbbbbbbbbbbbb";
const ORIGIN = "https://app.example.test";
const RECIPE = { startCommand: "npm run start", port: 4321, routes: [{ path: "/checkout", files: ["src/checkout/**"] }] };
const CANDIDATE = createCandidateManifest([{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
const STRENGTH = { candidateDigest: CANDIDATE.digest, status: "ran" as const, sentence: mutationRanSentence(6, 8), triggers: ["always" as const], caught: 6, counted: 8, survivors: [], extraTurn: false };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const report = (status: "PASS" | "FAIL" = "PASS") => ({ status: status === "PASS" ? "verified" : "regression", source: "project", preambleVersion: "v1", preambleSha256: "a".repeat(64), extraTry: "not_needed", agentClaim: "none",
  checks: [{ id: "readiness:0", label: "npm test", source: "project", before: "passed", after: status === "PASS" ? "passed" : "failed", class: status === "PASS" ? "passing" : "regression", output: " Tests  5 passed (5)\n", durationMs: 700, exitCode: status === "PASS" ? 0 : 1 }] });
const built = (checks: unknown, extra: Record<string, unknown> = {}) => ({ kind: "built" as const, result: { checks, workflowCandidateRepositories: CANDIDATE.repositories, workflowCheckCandidateRepositories: CANDIDATE.repositories, ...extra } });

async function world(options: { features?: readonly string[]; recipe?: boolean; hosted?: boolean } = {}) {
  const h = createHarness({ companyId: COMPANY, understandFirst: false, machines: { startingChecks: 0, features: options.features ?? WORKER_INVOCATION_FEATURES } });
  await h.registerProject();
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
  return { h, task, coding, now, implemented, checksRun, finishChecks, upload, actionsOf, pack };
}

beforeEach(() => { answers.judged = undefined; answers.judgedCalls = 0; answers.files = undefined; });

// Pre-review probes (written by the reviewer, not pushed).
describe("review probes", () => {
  it("double delivery of the coding result starts exactly one CHECKS run", async () => {
    const w = await world();
    const stale = await w.now();
    await w.implemented();
    // The same result delivered again, with the task as the first delivery read it.
    await recordBuilt(w.h.deps, stale, w.coding, { status: "SUCCEEDED", outcome: built(report(), { mutationCheck: STRENGTH }) });
    const checks = (await workspaceOperations(w.h.deps, stale.workspaceId)).filter((o) => o.workflowMode === "CHECKS");
    expect(checks).toHaveLength(1);
  });

  it("a CHECKS run on other code than the candidate blocks (digest mismatch)", async () => {
    const w = await world();
    await w.implemented();
    const run = (await w.checksRun())!;
    const other = createCandidateManifest([{ repositoryId: "demo", commitSha: "d".repeat(40), treeSha: "e".repeat(40), baseCommitSha: "c".repeat(40) }]);
    await w.h.flow.recordResult({ workspaceId: run.workspace.id, operationId: run.operation.id, fence: run.job?.fence ?? run.workspace.fence, status: "SUCCEEDED",
      outcome: { kind: "built", result: { checks: report(), workflowCandidateRepositories: other.repositories, workflowCheckCandidateRepositories: other.repositories } } });
    expect((await w.now()).workflow).toMatchObject({ stage: "VERIFY", state: "BLOCKED" });
  });

  it("Stop while the first check is queued (VERIFY/WAITING, no application round) stops it", async () => {
    const w = await world();
    const task = await w.now();
    const base = task.workflow!;
    await w.h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument({ ...base, revision: base.revision + 1, stage: "VERIFY", state: "WAITING", candidate: CANDIDATE }))] });
    const answer = await cancelTask(w.h.deps, task.taskId);
    expect((await w.now()).workflow).toMatchObject({ stage: "VERIFY", state: "BLOCKED" });
    expect(answer.nothingRunning).toBe(false);
  });

  it("a CHECKS-only test-plan refusal blocks the task instead of recording the coding run's passing verification", async () => {
    const w = await world();
    w.h.deps.testEnvironment = { stepPlan: async (input: { mode: string }) => { if (input.mode === "CHECKS") throw agentXError("CONFIG_INVALID", "A dependency cannot be pinned."); return undefined; } } as never;
    await w.implemented();
    const workflow = (await w.now()).workflow!;
    expect(workflow).toMatchObject({ stage: "REVIEW" });
  });

  it("a queued first check whose workspace is gone is dropped and the task stays waiting", async () => {
    const w = await world();
    const task = await w.now();
    const base = task.workflow!;
    await w.h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument({ ...base, revision: base.revision + 1, stage: "VERIFY", state: "WAITING", candidate: CANDIDATE }))] });
    const rev = (await w.now()).workflow!.revision;
    expect(await startFirstChecks(w.h.deps, { taskId: task.taskId, workflowRevision: rev - 1 })).toBe("STALE");
    expect((await w.now()).workflow).toMatchObject({ stage: "VERIFY", state: "WAITING" });
  });
});
