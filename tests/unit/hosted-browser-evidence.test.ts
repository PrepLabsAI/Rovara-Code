// TE-H1 browser evidence on a hosted company (DEC 241): a project's saved recipe is the switch. From the stored recipe, through the flow's CHECKS rerun (the payload and the capability the worker is given), the upload callback
// (capability-checked, bound to its own operation and company), the hosted keeper (the pack with the visual check and its pairs, read through the company-bound handles) to the pull request's text lines. A project with no saved
// recipe (or one a hosted company cannot run yet: a sign-in, a video) is asked for nothing, and its tasks still dispatch to any worker.
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_FEATURE, WORKER_INVOCATION_FEATURES, encodeBrowserEvidenceUpload, type BrowserEvidenceCaptured, type CheckEntry, type JsonValue, type OrgId, type WorkflowSnapshot,
} from "@agentx/contracts";
import { CallbackCapabilities } from "../../packages/broker/src/callbacks.js";
import { CAPABILITY_HEADER, createCallbackHandler } from "../../packages/broker/src/services/callbacks.js";
import { startChecksRerun } from "../../packages/broker/src/core/build-step/start.js";
import { saveStoredRecipe } from "../../packages/broker/src/core/proof/browser-evidence-recipe.js";
import { createDocumentObjectStorage } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { loadEvidenceRead } from "../../packages/broker/src/core/proof/evidence-keep.js";
import { readBrowserEvidenceUpload } from "../../packages/broker/src/core/proof/browser-evidence-upload.js";
import { UPLOAD_CHUNK_BYTES } from "../../packages/broker/src/core/e2e/uploads-chunks.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { hostedBrowserEvidence } from "../../packages/broker/src/core-host/hosted-browser-evidence.js";
import { hostedKeepEvidence } from "../../packages/broker/src/core-host/hosted-evidence.js";
import { SIGNING_KEY, createHarness, newRequestId } from "../support/task-flow-harness.js";

const COMPANY: OrgId = "org_bbbbbbbbbbbbbbbbbbbb";
const OTHER: OrgId = "org_cccccccccccccccccccc";
const ORIGIN = "https://app.example.test";
const DIGEST = "c".repeat(64);
const RECIPE = { startCommand: "npm run start", port: 4321, routes: [{ path: "/checkout", files: ["src/checkout/**"] }] };
const SIGN_IN_RECIPE = { ...RECIPE, signIn: { path: "/login", usernameSelector: "#user", passwordSelector: "#pass", submitSelector: "#go", successPath: "/home", credentialRef: "be-payments-signin" } };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const jpeg = (seed: string) => { const bytes = new Uint8Array(500); bytes.set([0xff, 0xd8, 0xff]); bytes.fill(seed.charCodeAt(0), 3); return bytes; };
const shot = (seed: string) => ({ bytes: jpeg(seed), sha256: sha(jpeg(seed)) });
const captured = (): BrowserEvidenceCaptured => ({ isolation: "sandbox", durationMs: 3_000, notShown: [], moreNotShown: 0,
  routes: [{ route: "/checkout", status: "shown", before: shot("a"), after: shot("b"), consoleErrors: { before: 0, after: 0 } }] });
const entry: CheckEntry = { id: "unit", label: "Unit", source: "project", before: "passed", after: "passed", class: "passing", output: "", durationMs: 700, exitCode: 0 };

async function world(options: { features?: readonly string[] } = {}) {
  const h = createHarness({ companyId: COMPANY, understandFirst: false, machines: { startingChecks: 0, features: options.features ?? WORKER_INVOCATION_FEATURES } });
  await h.registerProject();
  const blobs = createDocumentObjectStorage(h.store, { companyId: COMPANY });
  const evidence = { blobs, store: h.store, companyId: COMPANY, env: {}, now: () => h.clock.now, log: () => undefined };
  // What aws/core-engine-root.ts hands the flow of a hosted company.
  h.deps.keepEvidence = hostedKeepEvidence(evidence);
  h.deps.browserEvidence = hostedBrowserEvidence({ ...evidence, webAppOrigin: () => ORIGIN });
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
  const workflow = { ...task.workflow!, revision: task.workflow!.revision + 1, stage: "VERIFY", state: "BLOCKED", blockReason: "candidate checks failed or have unknown results",
    candidate: { digest: DIGEST, repositories: [] },
    checkPolicy: { required: [{ id: "unit", label: "Unit", kind: "test", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 60 } }], optional: [], selectedOptionalIds: [], proposed: [] },
  } as unknown as WorkflowSnapshot;
  await h.store.update({ key: taskKey(task.taskId), ops: [{ op: "set", path: ["workflow"], value: JSON.parse(JSON.stringify(workflow)) as JsonValue }] });
  const rerun = async () => {
    const current = (await readTask(h.deps, task.taskId))!;
    expect(await startChecksRerun(h.deps, { taskId: task.taskId, workflowRevision: current.workflow!.revision }, { requestId: newRequestId(), actorId: "owner" })).toBe("STARTED");
    const operation = (await workspaceOperations(h.deps, task.workspaceId)).find((candidate) => candidate.workflowMode === "CHECKS")!;
    await h.flow.dispatchOnce({ maxMessages: 10 });
    const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
    const job = h.machines.delivered(workspace.machine!.machineId).find((delivered) => delivered.operationId === operation.id) as { payload: Record<string, unknown>; callbackCapability: string } | undefined;
    expect(job).toBeDefined();
    return { operation, job: job! };
  };
  const handler = (companyId: OrgId = COMPANY) => createCallbackHandler({ flow: { ...h.deps, companyId }, blobs, grants: { exchange: async () => { throw new Error("unused"); }, inspect: () => { throw new Error("unused"); } } });
  const post = (call: ReturnType<typeof handler>, route: { workspaceId: string; operationId: string }, token: string | undefined, body: unknown, action = "browser-evidence") => call({
    method: "POST", path: `/v1/internal/workspaces/${route.workspaceId}/operations/${route.operationId}/${action}`, headers: token === undefined ? {} : { [CAPABILITY_HEADER]: token }, body: JSON.stringify(body) });
  /** The whole chunked upload of one run. */
  const upload = async (call: ReturnType<typeof handler>, route: { workspaceId: string; operationId: string }, token: string, run: BrowserEvidenceCaptured = captured()) => {
    const bytes = Buffer.from(encodeBrowserEvidenceUpload(run));
    const digest = sha(bytes);
    const init = await post(call, route, token, { stage: "init", totalBytes: bytes.byteLength, chunkCount: Math.ceil(bytes.byteLength / UPLOAD_CHUNK_BYTES), sha256: digest });
    if (init.statusCode !== 200) return init;
    const { uploadId, chunkCount } = JSON.parse(init.body ?? "{}") as { uploadId: string; chunkCount: number };
    for (let index = 0; index < chunkCount; index += 1) {
      const chunk = bytes.subarray(index * UPLOAD_CHUNK_BYTES, Math.min((index + 1) * UPLOAD_CHUNK_BYTES, bytes.byteLength));
      const accepted = await post(call, route, token, { stage: "chunk", uploadId, index, bytesBase64: chunk.toString("base64"), sha256: sha(chunk) });
      if (accepted.statusCode !== 200) return accepted;
    }
    return post(call, route, token, { stage: "finalize", uploadId, sha256: digest });
  };
  const actionsOf = (token: string): string[] => (JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8")) as { actions: string[] }).actions;
  return { h, task, blobs, rerun, handler, post, upload, actionsOf };
}

describe("a hosted project with a saved recipe", () => {
  it("is asked for browser evidence, uploads it under its own capability, and gets a pack with the pairs and the pull request's lines", async () => {
    const w = await world();
    await saveStoredRecipe(w.h.store, COMPANY, "payments", RECIPE, { expectedVersion: undefined, now: () => w.h.clock.now });
    const { operation, job } = await w.rerun();
    // The CHECKS invocation carries the recipe and the evidence capture, and the capability names the upload (and no sign-in).
    expect(job.payload).toMatchObject({ browserEvidence: RECIPE, evidenceCapture: true });
    expect(w.actionsOf(job.callbackCapability)).toContain("browser-evidence");
    expect(w.actionsOf(job.callbackCapability)).not.toContain("browser-evidence-sign-in");
    const route = { workspaceId: w.task.workspaceId, operationId: operation.id };
    const done = await w.upload(w.handler(), route, job.callbackCapability);
    expect(done.statusCode).toBe(200);
    // The keeper (as results.ts calls it) reads exactly what this operation uploaded, through the company-bound handles.
    const fresh = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find((candidate) => candidate.id === operation.id)!;
    const task = (await readTask(w.h.deps, w.task.taskId))!;
    const kept = await w.h.deps.keepEvidence!({ task, operation: fresh, workflow: task.workflow!, candidateDigest: DIGEST, checks: [entry] });
    expect(kept).toMatchObject({ kept: true });
    const read = await loadEvidenceRead(w.blobs, task, DIGEST);
    expect(read?.status).toBe("v2");
    const check = read?.status === "v2" ? read.pack.checks.find((candidate) => candidate.id === "browser_evidence") : undefined;
    expect(check).toMatchObject({ kind: "visual", runBy: "rovara" });
    expect(check?.pairs?.map((pair) => ({ id: pair.id, before: pair.before?.sha256, after: pair.after?.sha256 }))).toEqual([{ id: "/checkout", before: shot("a").sha256, after: shot("b").sha256 }]);
    // The hand-off object was dropped once the pictures were kept.
    expect(await readBrowserEvidenceUpload({ store: w.h.store, objects: w.blobs }, fresh)).toBeUndefined();
    // The pull request description's lines: text only, with the web app's page of the task's session when there is one.
    const lines = await w.h.deps.browserEvidence!.linesOf(task, DIGEST);
    expect(lines[0]).toContain("Browser evidence: Run by Rovara in its sandbox");
    expect(lines.some((line) => line.startsWith("- `/checkout`: before and after screenshots"))).toBe(true);
    expect(lines.join("\n")).not.toContain(shot("a").sha256);
    if (task.sessionId !== undefined) expect(lines.join("\n")).toContain(`${ORIGIN}/app/sessions/${task.sessionId}`);
  });

  it("holds the upload to its own operation, capability and company", async () => {
    const w = await world();
    await saveStoredRecipe(w.h.store, COMPANY, "payments", RECIPE, { expectedVersion: undefined, now: () => w.h.clock.now });
    const { operation, job } = await w.rerun();
    const route = { workspaceId: w.task.workspaceId, operationId: operation.id };
    // No capability, a forged one, a token for another action, another operation's route, and another company's callback layer are all refused before anything is kept.
    expect((await w.post(w.handler(), route, undefined, { stage: "init", totalBytes: 10, chunkCount: 1, sha256: "a".repeat(64) })).body).toContain("CALLBACK_FORBIDDEN");
    expect((await w.post(w.handler(), route, `${job.callbackCapability}x`, { stage: "init", totalBytes: 10, chunkCount: 1, sha256: "a".repeat(64) })).body).toContain("CALLBACK_FORBIDDEN");
    const capabilities = new CallbackCapabilities(Buffer.from(SIGNING_KEY));
    const wrongAction = capabilities.issue({ workspaceId: route.workspaceId, operationId: route.operationId, fence: 1, actions: ["events"], expiresInSeconds: 600 });
    expect((await w.upload(w.handler(), route, wrongAction)).body).toContain("CALLBACK_FORBIDDEN");
    const elsewhere = { workspaceId: route.workspaceId, operationId: randomUUID() };
    expect((await w.upload(w.handler(), elsewhere, job.callbackCapability)).body).toContain("CALLBACK_FORBIDDEN");
    expect((await w.upload(w.handler(OTHER), route, job.callbackCapability)).body).toContain("operation not found");
    expect(await readBrowserEvidenceUpload({ store: w.h.store, objects: w.blobs }, { pk: (operation as { pk: string }).pk, workspaceId: route.workspaceId, id: route.operationId })).toBeUndefined();
    // The saved sign-in's callback is not served on a hosted company: a valid capability that names it is told so in fixed words, and no sign-in value is ever read.
    const signIn = capabilities.issue({ workspaceId: route.workspaceId, operationId: route.operationId, fence: operation.fence, actions: ["browser-evidence-sign-in"], expiresInSeconds: 600 });
    const refused = await w.post(w.handler(), route, signIn, {}, "browser-evidence-sign-in");
    expect(refused.statusCode).toBe(404);
    expect(refused.body).toContain("this callback is not available on this install");
    expect((await w.post(w.handler(), route, undefined, {}, "browser-evidence-sign-in")).body).toContain("CALLBACK_FORBIDDEN");
  });

  it("is not uploaded to by a run that was never asked for it, though the capability is real", async () => {
    const w = await world();
    const { operation, job } = await w.rerun();
    const route = { workspaceId: w.task.workspaceId, operationId: operation.id };
    expect(job.payload).not.toHaveProperty("browserEvidence");
    expect(w.actionsOf(job.callbackCapability)).not.toContain("browser-evidence");
    // A capability the broker did not issue for this run (minted here with the same key) still meets the handler's own judgement of the operation: it was not asked for browser evidence.
    const minted = new CallbackCapabilities(Buffer.from(SIGNING_KEY)).issue({ workspaceId: route.workspaceId, operationId: route.operationId, fence: operation.fence, actions: ["browser-evidence"], expiresInSeconds: 600 });
    expect((await w.upload(w.handler(), route, minted)).body).toContain("CALLBACK_FORBIDDEN");
  });
});

describe("a hosted project with no usable recipe", () => {
  it("is asked for nothing and dispatches to a worker that cannot take browser evidence", async () => {
    const w = await world({ features: WORKER_INVOCATION_FEATURES.filter((feature) => feature !== BROWSER_EVIDENCE_FEATURE) });
    const { job } = await w.rerun();
    expect(job.payload).not.toHaveProperty("browserEvidence");
    expect(w.actionsOf(job.callbackCapability)).not.toContain("browser-evidence");
    expect(await w.h.deps.browserEvidence!.linesOf((await readTask(w.h.deps, w.task.taskId))!, DIGEST)).toEqual([]);
  });

  it.each([["a sign-in", SIGN_IN_RECIPE], ["a video", { ...RECIPE, video: { fixtureDataOnly: true } }]])("treats a recipe with %s as no recipe (not wired on a hosted company yet)", async (_name, recipe) => {
    const logs: Array<Record<string, unknown>> = [];
    const w = await world();
    await saveStoredRecipe(w.h.store, COMPANY, "payments", recipe, { expectedVersion: undefined, now: () => w.h.clock.now });
    const seam = hostedBrowserEvidence({ blobs: w.blobs, store: w.h.store, companyId: COMPANY, env: {}, now: () => 0, log: (entry) => logs.push(entry), webAppOrigin: () => ORIGIN });
    expect(await seam.recipe((await readTask(w.h.deps, w.task.taskId))!)).toBeUndefined();
    expect(logs).toEqual([{ companyId: COMPANY, component: "evidence", event: "evidence.browser_recipe_not_supported_on_hosted" }]);
    const { job } = await w.rerun();
    expect(job.payload).not.toHaveProperty("browserEvidence");
    expect(w.actionsOf(job.callbackCapability)).not.toContain("browser-evidence");
    expect(w.actionsOf(job.callbackCapability)).not.toContain("browser-evidence-sign-in");
  });

  it("never reads another company's recipe, and answers no recipe for another company's task", async () => {
    const w = await world();
    await saveStoredRecipe(w.h.store, OTHER, "payments", RECIPE, { expectedVersion: undefined, now: () => w.h.clock.now });
    const task = (await readTask(w.h.deps, w.task.taskId))!;
    expect(await w.h.deps.browserEvidence!.recipe(task)).toBeUndefined();
    await saveStoredRecipe(w.h.store, COMPANY, "payments", RECIPE, { expectedVersion: undefined, now: () => w.h.clock.now });
    expect(await w.h.deps.browserEvidence!.recipe(task)).toEqual(RECIPE);
    expect(await w.h.deps.browserEvidence!.recipe({ ...task, companyId: OTHER })).toBeUndefined();
    expect(await w.h.deps.browserEvidence!.linesOf({ ...task, companyId: OTHER }, DIGEST)).toEqual([]);
  });
});
