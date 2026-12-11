// TE-H1 browser evidence taken during the coding run itself (IMPLEMENT): a project with a saved recipe is sent the recipe and the capture flag on its coding run (and nothing is required of the worker), the upload is judged under that
// run's own capability (this operation, this company), the keeper puts the pictures into the pack recorded for the run's result, and the verdict is whatever it was without them. A project with no recipe is sent exactly what it was.
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_CODING_FEATURE, BROWSER_EVIDENCE_FEATURE, EVIDENCE_CAPTURE_FEATURE, WORKER_INVOCATION_FEATURES, change, createCandidateManifest, encodeBrowserEvidenceUpload, workflowSelectedChecks,
  type BrowserEvidenceCaptured, type OrgId,
} from "@agentx/contracts";
import { CAPABILITY_HEADER, createCallbackHandler } from "../../packages/broker/src/services/callbacks.js";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { readBrowserEvidenceUpload } from "../../packages/broker/src/core/proof/browser-evidence-upload.js";
import { saveStoredRecipe } from "../../packages/broker/src/core/proof/browser-evidence-recipe.js";
import { createDocumentObjectStorage } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { loadEvidenceRead } from "../../packages/broker/src/core/proof/evidence-keep.js";
import { UPLOAD_CHUNK_BYTES } from "../../packages/broker/src/core/e2e/uploads-chunks.js";
import { WORKSPACE_DIFF_ARTIFACT, artifactRowKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { operationKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument } from "../../packages/broker/src/core/task-flow/records.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { hostedBrowserEvidence } from "../../packages/broker/src/core-host/hosted-browser-evidence.js";
import { hostedKeepEvidence } from "../../packages/broker/src/core-host/hosted-evidence.js";
import { browserEvidencePart } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";

const COMPANY: OrgId = "org_bbbbbbbbbbbbbbbbbbbb";
const OTHER: OrgId = "org_cccccccccccccccccccc";
const RECIPE = { startCommand: "npm run start", port: 4321, routes: [{ path: "/checkout", files: ["src/checkout/**"] }] };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const jpeg = (seed: string) => { const bytes = new Uint8Array(500); bytes.set([0xff, 0xd8, 0xff]); bytes.fill(seed.charCodeAt(0), 3); return bytes; };
const shot = (seed: string) => ({ bytes: jpeg(seed), sha256: sha(jpeg(seed)) });
const captured = (): BrowserEvidenceCaptured => ({ isolation: "sandbox", durationMs: 3_000, notShown: [], moreNotShown: 0,
  routes: [{ route: "/checkout", status: "shown", before: shot("a"), after: shot("b"), consoleErrors: { before: 0, after: 0 } }] });
const withoutFeature = WORKER_INVOCATION_FEATURES.filter((feature) => feature !== BROWSER_EVIDENCE_FEATURE);
// A previous-release worker: it lists the browser evidence and evidence capture features (its CHECKS stage takes pictures) but not the coding one, and its strict schema refuses both fields on a coding run.
const previousRelease = WORKER_INVOCATION_FEATURES.filter((feature) => feature !== BROWSER_EVIDENCE_CODING_FEATURE);

async function world(options: { recipe?: boolean; features?: readonly string[] } = {}) {
  const h = createHarness({ companyId: COMPANY, understandFirst: false, machines: { startingChecks: 0, features: options.features ?? WORKER_INVOCATION_FEATURES } });
  await h.registerProject();
  const blobs = createDocumentObjectStorage(h.store, { companyId: COMPANY });
  const evidence = { blobs, store: h.store, companyId: COMPANY, env: {}, now: () => h.clock.now, log: () => undefined };
  h.deps.keepEvidence = hostedKeepEvidence(evidence);
  h.deps.browserEvidence = hostedBrowserEvidence({ ...evidence, webAppOrigin: () => "https://app.example.test" });
  if (options.recipe !== false) await saveStoredRecipe(h.store, COMPANY, "payments", RECIPE, { expectedVersion: undefined, now: () => h.clock.now });
  const start = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Show checkout", workflow: true, workflowPath: "QUICK" });
  const task = (await readTask(h.deps, start.task.taskId))!;
  // A task with an approved plan, at the start of its coding run.
  const bytes = Buffer.from("# Owner approved plan\n"); const digest = sha(bytes);
  const at = new Date(h.clock.now).toISOString();
  const artifact = { id: "plan", type: "plan" as const, version: 1, sha256: digest, objectKey: "plan.md", producer: "planner", createdAt: at };
  const workflow = { ...task.workflow!, revision: task.workflow!.revision + 1, stage: "IMPLEMENT" as const, state: "READY" as const, artifacts: [artifact],
    decisions: [{ requestId: newRequestId(), workflowRevision: 2, decision: "APPROVE" as const, artifactDigest: digest, actorId: task.ownerKey, actorRole: "TASK_OWNER" as const, reason: "approved", at }],
    checkPolicy: { required: [{ id: "unit", label: "Unit", kind: "test", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 60 } }], optional: [], selectedOptionalIds: [], proposed: [] },
    reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }] };
  await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(workflow as never))] });
  const location = await workspaceKeys(h.deps, task.workspaceId);
  await h.store.update({ key: location.workspaceKey, ops: [change.set("status", "READY"), change.set("activeOperationId", null)] });
  h.deps.artifacts = { get: async () => bytes };
  const current = (await readTask(h.deps, task.taskId))!;
  expect(await startImplementation(h.deps, { taskId: task.taskId, workflowRevision: current.workflow!.revision })).toBe("STARTED");
  await h.flow.dispatchOnce({ maxMessages: 10 });
  const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
  const operation = (await workspaceOperations(h.deps, task.workspaceId)).find((candidate) => candidate.workflowMode === "IMPLEMENT")!;
  const job = h.machines.delivered(workspace.machine!.machineId).find((delivered) => delivered.operationId === operation.id) as unknown as { payload: Record<string, unknown>; callbackCapability: string };
  expect(job).toBeDefined();
  const handler = (companyId: OrgId = COMPANY) => createCallbackHandler({ flow: { ...h.deps, companyId }, blobs, grants: { exchange: async () => { throw new Error("unused"); }, inspect: () => { throw new Error("unused"); } } });
  const post = (call: ReturnType<typeof handler>, route: { workspaceId: string; operationId: string }, token: string | undefined, body: unknown, action = "browser-evidence") => call({
    method: "POST", path: `/v1/internal/workspaces/${route.workspaceId}/operations/${route.operationId}/${action}`, headers: token === undefined ? {} : { [CAPABILITY_HEADER]: token }, body: JSON.stringify(body) });
  const upload = async (call: ReturnType<typeof handler>, route: { workspaceId: string; operationId: string }, token: string, run: BrowserEvidenceCaptured = captured()) => {
    const raw = Buffer.from(encodeBrowserEvidenceUpload(run));
    const digestOf = sha(raw);
    const init = await post(call, route, token, { stage: "init", totalBytes: raw.byteLength, chunkCount: Math.ceil(raw.byteLength / UPLOAD_CHUNK_BYTES), sha256: digestOf });
    if (init.statusCode !== 200) return init;
    const { uploadId, chunkCount } = JSON.parse(init.body ?? "{}") as { uploadId: string; chunkCount: number };
    for (let index = 0; index < chunkCount; index += 1) {
      const chunk = raw.subarray(index * UPLOAD_CHUNK_BYTES, Math.min((index + 1) * UPLOAD_CHUNK_BYTES, raw.byteLength));
      const accepted = await post(call, route, token, { stage: "chunk", uploadId, index, bytesBase64: chunk.toString("base64"), sha256: sha(chunk) });
      if (accepted.statusCode !== 200) return accepted;
    }
    return post(call, route, token, { stage: "finalize", uploadId, sha256: digestOf });
  };
  const actionsOf = (token: string): string[] => (JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8")) as { actions: string[] }).actions;
  /** The worker's result for this run, recorded as the broker does (`recordBuilt`): the final checks passed on this code. Returns the code's digest. */
  const built = async (): Promise<string> => {
    const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
    // The worker saved the diff of its run (the login-bypass gate reads it, and fails closed when it cannot): a change to a page, nothing that skips sign-in.
    const diffBytes = new TextEncoder().encode(["## demo", "### status", "### diff", "diff --git a/src/checkout/page.ts b/src/checkout/page.ts", "--- a/src/checkout/page.ts", "+++ b/src/checkout/page.ts", "@@ -1,1 +1,1 @@", "-const a = 1;", "+const a = 2;", ""].join("\n"));
    h.deps.artifacts = { get: async (key) => (key === "diff-object" ? diffBytes : bytes) };
    await h.store.put({ item: { ...artifactRowKey(workspaceKey(h.deps.companyId, task.workspaceId), operation.id, WORKSPACE_DIFF_ARTIFACT), entityType: "ARTIFACT", id: "art-diff", workspaceId: task.workspaceId, operationId: operation.id, name: WORKSPACE_DIFF_ARTIFACT, objectKey: "diff-object", sha256: sha(diffBytes), byteLength: diffBytes.byteLength, createdAt: new Date(h.clock.now).toISOString() } });
    await h.store.update({ key: operationKey(h.deps.companyId, task.workspaceId, operation.id), ops: [change.set("status", "SUCCEEDED")] });
    const fresh = (await workspaceOperations(h.deps, task.workspaceId)).find((candidateOperation) => candidateOperation.id === operation.id)!;
    const checks = { status: "verified", source: "project", preambleVersion: "v1", preambleSha256: "a".repeat(64), extraTry: "not_needed", agentClaim: "none",
      checks: [{ id: "readiness:0", label: "npm test", source: "project", before: "passed", after: "passed", class: "passing", output: " Test Files  1 passed (1)\n      Tests  5 passed (5)\n", durationMs: 5 }] };
    await recordBuilt(h.deps, (await readTask(h.deps, task.taskId))!, fresh, { status: "SUCCEEDED", outcome: { kind: "built", result: { checks, workflowCandidateRepositories: candidate.repositories, workflowCheckCandidateRepositories: candidate.repositories } } } as never);
    return candidate.digest;
  };
  return { h, task, blobs, operation, job, handler, post, upload, actionsOf, built };
}

describe("a coding run of a project with a saved recipe", () => {
  it("is sent the recipe and the capture flag, requires nothing of the worker, and its capability names the upload (not the sign-in)", async () => {
    const w = await world();
    expect(w.job.payload).toMatchObject({ workflowMode: "IMPLEMENT", browserEvidence: RECIPE, evidenceCapture: true });
    expect(w.operation.dispatch.requires).not.toContain(BROWSER_EVIDENCE_FEATURE);
    expect(w.operation.dispatch.requires).not.toContain(EVIDENCE_CAPTURE_FEATURE);
    expect(w.actionsOf(w.job.callbackCapability)).toContain("browser-evidence");
    expect(w.actionsOf(w.job.callbackCapability)).not.toContain("browser-evidence-sign-in");
  });

  it("keeps the pictures its worker uploaded in the pack recorded for the run's result, and the verdict is the one it would have had without them", async () => {
    const withPictures = await world();
    const route = { workspaceId: withPictures.task.workspaceId, operationId: withPictures.operation.id };
    expect((await withPictures.upload(withPictures.handler(), route, withPictures.job.callbackCapability)).statusCode).toBe(200);
    const digest = await withPictures.built();
    const read = await loadEvidenceRead(withPictures.blobs, (await readTask(withPictures.h.deps, withPictures.task.taskId))!, digest);
    expect(read?.status).toBe("v2");
    const check = read?.status === "v2" ? read.pack.checks.find((candidate) => candidate.id === "browser_evidence") : undefined;
    expect(check).toMatchObject({ kind: "visual", runBy: "rovara" });
    expect(check?.pairs?.map((pair) => ({ id: pair.id, before: pair.before?.sha256, after: pair.after?.sha256 }))).toEqual([{ id: "/checkout", before: shot("a").sha256, after: shot("b").sha256 }]);
    const lines = await withPictures.h.deps.browserEvidence!.linesOf((await readTask(withPictures.h.deps, withPictures.task.taskId))!, digest);
    expect(lines.some((line) => line.startsWith("- `/checkout`: before and after screenshots"))).toBe(true);
    // The same run with no upload at all (the capture failed on the worker): the verdict is identical, and the pack has no browser row.
    const without = await world();
    await without.built();
    const a = (await readTask(withPictures.h.deps, withPictures.task.taskId))!.workflow!;
    const b = (await readTask(without.h.deps, without.task.taskId))!.workflow!;
    expect({ stage: a.stage, state: a.state, results: a.verification?.results, block: a.blockReason }).toEqual({ stage: b.stage, state: b.state, results: b.verification?.results, block: b.blockReason });
    expect(workflowSelectedChecks(a.checkPolicy).length).toBeGreaterThan(0);
    const bare = await loadEvidenceRead(without.blobs, (await readTask(without.h.deps, without.task.taskId))!, digest);
    expect(bare?.status === "v2" ? bare.pack.checks.some((candidate) => candidate.id === "browser_evidence") : false).toBe(false);
  });

  it("holds the upload to its own operation, capability and company, and to a run that was sent the recipe", async () => {
    const w = await world();
    const route = { workspaceId: w.task.workspaceId, operationId: w.operation.id };
    const init = { stage: "init", totalBytes: 10, chunkCount: 1, sha256: "a".repeat(64) };
    expect((await w.post(w.handler(), route, undefined, init)).body).toContain("CALLBACK_FORBIDDEN");
    expect((await w.post(w.handler(), route, `${w.job.callbackCapability}x`, init)).body).toContain("CALLBACK_FORBIDDEN");
    expect((await w.upload(w.handler(), { workspaceId: route.workspaceId, operationId: randomUUID() }, w.job.callbackCapability)).body).toContain("CALLBACK_FORBIDDEN");
    expect((await w.upload(w.handler(OTHER), route, w.job.callbackCapability)).body).toContain("operation not found");
    // A run that was never sent the recipe is refused even with a capability that names the action.
    const plain = await world({ recipe: false });
    const plainRoute = { workspaceId: plain.task.workspaceId, operationId: plain.operation.id };
    expect((await plain.upload(plain.handler(), plainRoute, w.job.callbackCapability)).statusCode).not.toBe(200);
  });

  it("is sent to a worker without the feature as a run without it: no recipe, no flag, no upload in its capability, and it still runs", async () => {
    const w = await world({ features: withoutFeature });
    expect(w.job.payload).toMatchObject({ workflowMode: "IMPLEMENT" });
    expect(w.job.payload).not.toHaveProperty("browserEvidence");
    expect(w.job.payload).not.toHaveProperty("evidenceCapture");
    expect(w.actionsOf(w.job.callbackCapability)).not.toContain("browser-evidence");
    // Its result is recorded as any other run's: no pictures, same verdict path.
    await w.built();
    const workflow = (await readTask(w.h.deps, w.task.taskId))!.workflow!;
    expect(workflow.stage).not.toBe("IMPLEMENT");
  });
});

describe("a coding run on a previous-release worker (rolling upgrade)", () => {
  it("is sent without the recipe, the flag and the upload action when the worker lists only the two older features, and the task still dispatches and records", async () => {
    expect(previousRelease).toContain(BROWSER_EVIDENCE_FEATURE);
    expect(previousRelease).toContain(EVIDENCE_CAPTURE_FEATURE);
    expect(previousRelease).not.toContain(BROWSER_EVIDENCE_CODING_FEATURE);
    const w = await world({ features: previousRelease });
    expect(w.job.payload).toMatchObject({ workflowMode: "IMPLEMENT" });
    expect(w.job.payload).not.toHaveProperty("browserEvidence");
    expect(w.job.payload).not.toHaveProperty("evidenceCapture");
    expect(w.actionsOf(w.job.callbackCapability)).not.toContain("browser-evidence");
    await w.built();
    expect((await readTask(w.h.deps, w.task.taskId))!.workflow!.stage).not.toBe("IMPLEMENT");
  });

  it("is sent the recipe and the flag by a worker that lists the coding feature", async () => {
    const w = await world();
    expect(WORKER_INVOCATION_FEATURES).toContain(BROWSER_EVIDENCE_CODING_FEATURE);
    expect(w.job.payload).toMatchObject({ evidenceCapture: true, browserEvidence: RECIPE });
    expect(w.actionsOf(w.job.callbackCapability)).toContain("browser-evidence");
  });
});

describe("a project whose recipe asks for a video", () => {
  it("counts as no recipe for a coding run too (a coding run records nothing): nothing is sent and nothing is required; a verification run keeps it", async () => {
    const deps = { keepEvidence: async () => undefined, browserEvidence: { recipe: async () => ({ ...RECIPE, video: { fixtureDataOnly: true } }) } } as never;
    const task = { taskId: "t1" } as never;
    expect(await browserEvidencePart(deps, task, "IMPLEMENT")).toEqual({ payload: {}, requires: [], extraActions: [], capture: true });
    expect((await browserEvidencePart(deps, task, "CHECKS")).payload).toMatchObject({ evidenceCapture: true, browserEvidence: { video: { fixtureDataOnly: true } } });
  });
});

describe("the keeper, told the run's checks were not recorded (its application checks were queued)", () => {
  it("drops the run's browser-evidence hand-off at once and keeps nothing, instead of leaving the hand-off to expire", async () => {
    const w = await world();
    const route = { workspaceId: w.task.workspaceId, operationId: w.operation.id };
    expect((await w.upload(w.handler(), route, w.job.callbackCapability)).statusCode).toBe(200);
    const uploads = { store: w.h.store, objects: w.blobs };
    expect(await readBrowserEvidenceUpload(uploads, w.operation)).toBeDefined();
    const task = (await readTask(w.h.deps, w.task.taskId))!;
    await w.h.deps.keepEvidence!({ task, operation: w.operation, workflow: task.workflow!, candidateDigest: "d".repeat(64), checks: [], dropBrowserUploadOnly: true });
    expect(await readBrowserEvidenceUpload(uploads, w.operation)).toBeUndefined();
  });
});

describe("a project whose recipe asks for a sign-in", () => {
  it("counts as no recipe for a coding run: nothing of it is sent, no sign-in action is named, and nothing is required", async () => {
    const signIn = { path: "/login", usernameSelector: "#user", passwordSelector: "#pass", submitSelector: "#go", successPath: "/home", credentialRef: "be-demo-signin" };
    const deps = { keepEvidence: async () => undefined, browserEvidence: { recipe: async () => ({ ...RECIPE, signIn }) } } as never;
    const task = { taskId: "t1" } as never;
    expect(await browserEvidencePart(deps, task, "IMPLEMENT")).toEqual({ payload: {}, requires: [], extraActions: [], capture: true });
    // A verification run keeps it: it is sent with the sign-in action, and it requires the features.
    const checks = await browserEvidencePart(deps, task, "CHECKS");
    expect(checks.payload).toMatchObject({ evidenceCapture: true, browserEvidence: { signIn } });
    expect(checks.extraActions).toEqual(["browser-evidence", "browser-evidence-sign-in"]);
    expect(checks.requires).toContain(BROWSER_EVIDENCE_FEATURE);
  });
});

describe("a coding run of a project with no recipe", () => {
  it("is sent exactly what it was: no recipe, no capture flag, no feature required, no upload action", async () => {
    const w = await world({ recipe: false });
    expect(w.job.payload).not.toHaveProperty("browserEvidence");
    expect(w.job.payload).not.toHaveProperty("evidenceCapture");
    expect(w.operation.dispatch.payload).not.toHaveProperty("browserEvidence");
    expect(w.operation.dispatch.payload).not.toHaveProperty("evidenceCapture");
    expect(w.operation.dispatch.requires).not.toContain(BROWSER_EVIDENCE_FEATURE);
    expect(w.operation.dispatch.requires).not.toContain(EVIDENCE_CAPTURE_FEATURE);
    expect(w.actionsOf(w.job.callbackCapability)).not.toContain("browser-evidence");
    expect(w.actionsOf(w.job.callbackCapability)).not.toContain("browser-evidence-sign-in");
  });
});
