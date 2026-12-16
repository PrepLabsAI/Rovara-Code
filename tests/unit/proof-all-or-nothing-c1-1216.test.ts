// Batch C C1: the proof of a task is read ALL OR NOTHING, and a final proof is stored once.
//
// General tests (no named cells): every read the proof is made of is failed in turn, through the same dependencies the task flow uses; the result is `unread` with the reason and never a record with fewer proven rows.
// A part that is simply absent (answers nothing) is not a failure. The final summary is kept once per code and inputs, read back for at most STORED_PROOF_MAX_AGE_MS, and never kept when it is not final.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WORKER_INVOCATION_FEATURES, canonicalPlanJson, change, createCandidateManifest, encodeBrowserEvidenceUpload, type BrowserEvidenceCaptured, type OrgId, type PageCheck } from "@agentx/contracts";
import { CAPABILITY_HEADER, createCallbackHandler } from "../../packages/broker/src/services/callbacks.js";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { proofSummaryOfTask, readProofOfTask } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { saveStoredRecipe } from "../../packages/broker/src/core/proof/browser-evidence-recipe.js";
import { createDocumentObjectStorage } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { UPLOAD_CHUNK_BYTES } from "../../packages/broker/src/core/e2e/uploads-chunks.js";
import { WORKSPACE_DIFF_ARTIFACT, artifactRowKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { operationKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument } from "../../packages/broker/src/core/task-flow/records.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { hostedBrowserEvidence } from "../../packages/broker/src/core-host/hosted-browser-evidence.js";
import { hostedKeepEvidence } from "../../packages/broker/src/core-host/hosted-evidence.js";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { planDocument } from "../support/plan-documents.js";
import { readUnavailable } from "../../packages/broker/src/core/read-unavailable.js";
import { watchedReads } from "../../packages/broker/src/core/build-step/watched-reads.js";
import { STORED_PROOF_MAX_AGE_MS, STORED_PROOF_MAX_BYTES, finalProofOf, proofInputsKeyOf, readStoredProof, storeFinalProof } from "../../packages/broker/src/core/merge/proof-store.js";
import { createStandingFactsSource } from "../../packages/broker/src/services/rovara-check.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { EMPTY_PROOF, type ProofSummary } from "../../packages/contracts/src/index.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
const COMPANY: OrgId = "org_bbbbbbbbbbbbbbbbbbbb";
const RECIPE = { startCommand: "npm run start", port: 3000, routes: [{ path: "/", files: ["**"] }] };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The W6 plan: one page check on `/` (pc1 proves claim 1), two claims a person judges from pictures (colour, 375 px), no e2e. */
const pc1: PageCheck = { id: "pc1", proves: ["1"], route: "/", expect: [{ kind: "text", by: { text: "SHIPPED" }, equals: "SHIPPED" }, { kind: "visible", by: { text: "CANCELLED" } }] };
const w6Plan = planDocument({
  claims: [{ id: "1", text: "Each order shows a SHIPPED or CANCELLED badge" }, { id: "2", text: "SHIPPED is green and CANCELLED is red" }, { id: "3", text: "The orders list fits at 375px wide" }],
  pageChecks: [pc1], noCheck: { "2": { kind: "appearance", reason: "a person judges colour" }, "3": { kind: "appearance", reason: "a person judges layout" } }, decisions: [],
});

/** A web task of a project with a derived recipe for "/", at the start of its coding run, whose approved plan is the W6 plan (a structured one, so its page checks are read from it). */
async function world(options: { features?: readonly string[] } = {}) {
  const h = createHarness({ companyId: COMPANY, understandFirst: false, machines: { startingChecks: 0, features: options.features ?? WORKER_INVOCATION_FEATURES } });
  await h.registerProject();
  const blobs = createDocumentObjectStorage(h.store, { companyId: COMPANY });
  const evidence = { blobs, store: h.store, companyId: COMPANY, env: {}, now: () => h.clock.now, log: () => undefined };
  h.deps.keepEvidence = hostedKeepEvidence(evidence);
  h.deps.browserEvidence = hostedBrowserEvidence({ ...evidence, webAppOrigin: () => "https://app.example.test" });
  await saveStoredRecipe(h.store, COMPANY, "payments", RECIPE, { expectedVersion: undefined, now: () => h.clock.now });
  const start = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Show order badges", workflow: true, workflowPath: "QUICK" });
  const task = (await readTask(h.deps, start.task.taskId))!;
  const planBytes = new TextEncoder().encode(canonicalPlanJson(w6Plan));
  const digest = sha(planBytes);
  const at = new Date(h.clock.now).toISOString();
  const artifact = { id: "11111111-1111-4111-8111-111111111111", type: "plan" as const, version: 1, sha256: digest, objectKey: "plan.json", producer: "agentx-worker-untrusted", createdAt: at, format: "structured" as const };
  const workflow = { ...task.workflow!, definitionVersion: "1.1.0" as const, revision: task.workflow!.revision + 1, stage: "IMPLEMENT" as const, state: "READY" as const, artifacts: [artifact],
    decisions: [{ requestId: newRequestId(), workflowRevision: 2, decision: "APPROVE" as const, artifactDigest: digest, actorId: task.ownerKey, actorRole: "TASK_OWNER" as const, reason: "approved", at }],
    checkPolicy: { required: [{ id: "unit", label: "Unit", kind: "test", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 60 } }], optional: [], selectedOptionalIds: [], proposed: [] },
    reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }] };
  await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(workflow as never))] });
  const location = await workspaceKeys(h.deps, task.workspaceId);
  await h.store.update({ key: location.workspaceKey, ops: [change.set("status", "READY"), change.set("activeOperationId", null)] });
  h.deps.artifacts = { get: async () => planBytes };
  const current = (await readTask(h.deps, task.taskId))!;
  expect(await startImplementation(h.deps, { taskId: task.taskId, workflowRevision: current.workflow!.revision })).toBe("STARTED");
  await h.flow.dispatchOnce({ maxMessages: 10 });
  const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
  const operation = (await workspaceOperations(h.deps, task.workspaceId)).find((candidate) => candidate.workflowMode === "IMPLEMENT")!;
  const job = h.machines.delivered(workspace.machine!.machineId).find((delivered) => delivered.operationId === operation.id) as unknown as { payload: Record<string, unknown>; callbackCapability: string };
  expect(job).toBeDefined();
  const handler = createCallbackHandler({ flow: h.deps, blobs, grants: { exchange: async () => { throw new Error("unused"); }, inspect: () => { throw new Error("unused"); } } });
  const post = (route: { workspaceId: string; operationId: string }, token: string, body: unknown) => handler({
    method: "POST", path: `/v1/internal/workspaces/${route.workspaceId}/operations/${route.operationId}/browser-evidence`, headers: { [CAPABILITY_HEADER]: token }, body: JSON.stringify(body) });
  const upload = async (run: BrowserEvidenceCaptured) => {
    const route = { workspaceId: task.workspaceId, operationId: operation.id };
    const raw = Buffer.from(encodeBrowserEvidenceUpload(run));
    const digestOf = sha(raw);
    const init = await post(route, job.callbackCapability, { stage: "init", totalBytes: raw.byteLength, chunkCount: Math.ceil(raw.byteLength / UPLOAD_CHUNK_BYTES), sha256: digestOf });
    expect(init.statusCode).toBe(200);
    const { uploadId, chunkCount } = JSON.parse(init.body ?? "{}") as { uploadId: string; chunkCount: number };
    for (let index = 0; index < chunkCount; index += 1) {
      const chunk = raw.subarray(index * UPLOAD_CHUNK_BYTES, Math.min((index + 1) * UPLOAD_CHUNK_BYTES, raw.byteLength));
      expect((await post(route, job.callbackCapability, { stage: "chunk", uploadId, index, bytesBase64: chunk.toString("base64"), sha256: sha(chunk) })).statusCode).toBe(200);
    }
    expect((await post(route, job.callbackCapability, { stage: "finalize", uploadId, sha256: digestOf })).statusCode).toBe(200);
  };
  /** The worker's result for this run, recorded as the broker does: the final checks passed on this code. Returns the code's digest. */
  const built = async (): Promise<string> => {
    const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
    const diffBytes = new TextEncoder().encode(["## demo", "### status", "### diff", "diff --git a/public/app.js b/public/app.js", "--- a/public/app.js", "+++ b/public/app.js", "@@ -1,1 +1,1 @@", "-const a = 1;", "+const a = 2;", ""].join("\n"));
    h.deps.artifacts = { get: async (key) => (key === "diff-object" ? diffBytes : planBytes) };
    await h.store.put({ item: { ...artifactRowKey(workspaceKey(h.deps.companyId, task.workspaceId), operation.id, WORKSPACE_DIFF_ARTIFACT), entityType: "ARTIFACT", id: "art-diff", workspaceId: task.workspaceId, operationId: operation.id, name: WORKSPACE_DIFF_ARTIFACT, objectKey: "diff-object", sha256: sha(diffBytes), byteLength: diffBytes.byteLength, createdAt: new Date(h.clock.now).toISOString() } });
    await h.store.update({ key: operationKey(h.deps.companyId, task.workspaceId, operation.id), ops: [change.set("status", "SUCCEEDED")] });
    const fresh = (await workspaceOperations(h.deps, task.workspaceId)).find((candidateOperation) => candidateOperation.id === operation.id)!;
    const checks = { status: "verified", source: "project", preambleVersion: "v1", preambleSha256: "a".repeat(64), extraTry: "not_needed", agentClaim: "none",
      checks: [{ id: "readiness:0", label: "npm test", source: "project", before: "passed", after: "passed", class: "passing", output: " Test Files  1 passed (1)\n      Tests  5 passed (5)\n", durationMs: 5 }] };
    await recordBuilt(h.deps, (await readTask(h.deps, task.taskId))!, fresh, { status: "SUCCEEDED", outcome: { kind: "built", result: { checks, workflowCandidateRepositories: candidate.repositories, workflowCheckCandidateRepositories: candidate.repositories } } } as never);
    return candidate.digest;
  };
  return { h, task, job, operation, upload, built };
}

/** The world's task at the stage where the proof is read (built, checks passed), the deps the proof is read through, and a way to fail any one of them. */
async function builtWorld() {
  const w = await world();
  await w.built();
  const task = (await readTask(w.h.deps, w.task.taskId))!;
  return { ...w, task };
}

const failing = (): never => { throw new Error("allowance spent"); };
/** The same deps with one function replaced by one that rejects (the way a spent store allowance refuses a read). */
function withFailure(deps: TaskFlowDeps, path: string): TaskFlowDeps {
  const [seam, member] = path.split(".") as [string, string];
  const real = (deps as unknown as Record<string, Record<string, unknown>>)[seam]!;
  const wrapped = new Proxy(real, { get: (target, key) => { const value = target[key as string]; return key === member ? async () => failing() : typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value; } });
  return { ...deps, [seam]: wrapped };
}

describe("the proof read is all or nothing", () => {
  it("a read in which nothing fails is a record; the same read with ANY call the proof makes failing is unread, never a lower count", async () => {
    const w = await builtWorld();
    const calls = new Map<string, number>();
    // Which calls does the proof really make? Record them (one level into each seam of the deps).
    const recorded = new Proxy(w.h.deps as unknown as Record<string, unknown>, { get: (target, key) => {
      const value = target[key as string];
      if (typeof value !== "object" || value === null) return value;
      return new Proxy(value, { get: (inner, member) => { const member_ = (inner as Record<string, unknown>)[member as string]; if (typeof member_ !== "function") return member_; return (...args: unknown[]) => { calls.set(`${String(key)}.${String(member)}`, (calls.get(`${String(key)}.${String(member)}`) ?? 0) + 1); return (member_ as (...a: unknown[]) => unknown).apply(inner, args); }; } });
    } }) as unknown as TaskFlowDeps;
    const clean = await readProofOfTask(recorded, w.task, w.task.workflow);
    expect(clean.kind).toBe("read");
    const proven = clean.kind === "read" ? clean.summary.requirements.filter((requirement) => requirement.status === "proven").length : -1;
    // Every call the read made is a seam it depends on: fail each in turn.
    const paths = [...calls.keys()].filter((path) => !path.startsWith("clock.") && !path.endsWith(".now"));
    expect(paths.length).toBeGreaterThan(2);
    expect(paths.some((path) => path.startsWith("store."))).toBe(true);
    for (const path of paths) {
      const read = await readProofOfTask(withFailure(w.h.deps, path), w.task, w.task.workflow);
      expect(read, `failing ${path}`).toMatchObject({ kind: "unread" });
      if (read.kind === "unread") expect(read.reason).toContain(`${path}:Error`);
      // The old shape answers no summary either (the callers' own "no answer").
      expect(await proofSummaryOfTask(withFailure(w.h.deps, path), w.task, w.task.workflow), `failing ${path}`).toBeUndefined();
    }
    // Nothing failing again: the same record as before (the proof of the unchanged code does not move).
    const again = await readProofOfTask(w.h.deps, w.task, w.task.workflow);
    expect(again.kind === "read" ? again.summary.requirements.filter((requirement) => requirement.status === "proven").length : -2).toBe(proven);
  });
  it("a reader that swallows a storage failure but says so (readUnavailable) makes the read unread, with its source; one that finds nothing does not", async () => {
    const w = await builtWorld();
    const real = w.h.deps.artifacts!;
    const says = { ...w.h.deps, artifacts: { get: async () => { readUnavailable("artifact_reader"); return undefined; } } } as TaskFlowDeps;
    const read = await readProofOfTask(says, w.task, w.task.workflow);
    expect(read).toMatchObject({ kind: "unread" });
    if (read.kind === "unread") expect(read.reason).toContain("artifact_reader:unavailable");
    expect(await proofSummaryOfTask(says, w.task, w.task.workflow)).toBeUndefined();
    const finds = { ...w.h.deps, artifacts: { get: async (key: string, max: number) => (key === "none" ? undefined : await real.get(key, max)) } } as TaskFlowDeps;
    expect((await readProofOfTask(finds, w.task, w.task.workflow)).kind).toBe("read");
  });
  it("a task with no proof record has nothing to read: absent, never unread", async () => {
    const w = await builtWorld();
    expect(await readProofOfTask(w.h.deps, w.task, undefined)).toEqual({ kind: "absent" });
    expect(await readProofOfTask(w.h.deps, w.task, { ...w.task.workflow!, candidate: undefined })).toEqual({ kind: "absent" });
  });
  it("a part that answers nothing is not a failure (an install that keeps no browser evidence still reads its proof)", async () => {
    const w = await builtWorld();
    const { browserEvidence: _kept, ...rest } = w.h.deps;
    void _kept;
    const bare: TaskFlowDeps = rest;
    expect((await readProofOfTask(bare, w.task, w.task.workflow)).kind).toBe("read");
  });
});

describe("watchedReads", () => {
  it("reports a throw and a rejection, still throws it, runs on the real object, and reports nothing for a call that answers nothing", async () => {
    class Seam { #secret = 7; read(): number { return this.#secret; } async later(): Promise<number> { throw new Error("late"); } now(): never { throw new Error("sync"); } async absent(): Promise<undefined> { return undefined; } }
    const failures: string[] = [];
    const watched = watchedReads({ seam: new Seam(), plain: { nested: { deep: async () => { throw new Error("deep"); } } }, name: "x" }, (path) => { failures.push(path); });
    expect(watched.seam.read()).toBe(7);
    await expect(watched.seam.later()).rejects.toThrow("late");
    expect(() => watched.seam.now()).toThrow("sync");
    expect(await watched.seam.absent()).toBeUndefined();
    await expect(watched.plain.nested.deep()).rejects.toThrow("deep");
    expect(watched.name).toBe("x");
    expect(failures).toEqual(["seam.later", "seam.now", "plain.nested.deep"]);
    // The same proxy comes back for the same object and listener.
    const listener = (): void => undefined;
    const root = { a: { b: () => 1 } };
    expect(watchedReads(root, listener).a).toBe(watchedReads(root, listener).a);
  });
  it("a frozen object reads through the watch without a TypeError (the proxy invariant), its members as they are", async () => {
    const failures: string[] = [];
    const inner = Object.freeze({ read: async () => 1 });
    const watched = watchedReads({ frozen: Object.freeze({ inner, get: () => 2 }) }, (path) => { failures.push(path); });
    expect(watched.frozen.get()).toBe(2);
    expect(watched.frozen.inner).toBe(inner);
    expect(await watched.frozen.inner.read()).toBe(1);
    expect(failures).toEqual([]);
  });
});

describe("a final proof is stored once", () => {
  const ORG_ID = COMPANY;
  const summary = (): ProofSummary => ({ ...EMPTY_PROOF, level: "proven", requirements: [{ id: "1", text: "R", status: "proven", state: "proven", evidence: [{ kind: "check", label: "t", link: "" }], provenBy: "test" }], checks: [] });
  const key = { orgId: ORG_ID, taskId: "11111111-1111-4111-8111-111111111111", candidateDigest: "a".repeat(64), inputsKey: "k1" };
  it("is read back for the same code and inputs, for less than the age bound, and for nothing else", async () => {
    const store = new MemoryDocumentStore({ ttlAttribute: "indexExpiresAt" });
    expect(await storeFinalProof(store, { ...key, summary: summary(), nowMs: 1_000 })).toBe(true);
    expect(await readStoredProof(store, { ...key, nowMs: 1_000 + STORED_PROOF_MAX_AGE_MS - 1 })).toEqual(summary());
    expect(await readStoredProof(store, { ...key, nowMs: 1_000 + STORED_PROOF_MAX_AGE_MS })).toBeUndefined();
    expect(await readStoredProof(store, { ...key, inputsKey: "k2", nowMs: 2_000 })).toBeUndefined();
    expect(await readStoredProof(store, { ...key, candidateDigest: "b".repeat(64), nowMs: 2_000 })).toBeUndefined();
    expect(await readStoredProof(store, { ...key, orgId: "org_cccccccccccccccccccc", nowMs: 2_000 })).toBeUndefined();
    // A clock that went backwards never reads a record "from the future".
    expect(await readStoredProof(store, { ...key, nowMs: 500 })).toBeUndefined();
  });
  it("a summary over the size bound is never kept (it is read in full each time)", async () => {
    const store = new MemoryDocumentStore({ ttlAttribute: "indexExpiresAt" });
    const big = { ...summary(), requirements: [{ ...summary().requirements[0]!, text: "x".repeat(STORED_PROOF_MAX_BYTES) }] };
    expect(await storeFinalProof(store, { ...key, summary: big, nowMs: 1_000 })).toBe(false);
    expect(await readStoredProof(store, { ...key, nowMs: 1_001 })).toBeUndefined();
  });
  it("a store that fails is no stored proof and no failure", async () => {
    const broken = { get: async () => { throw new Error("spent"); }, put: async () => { throw new Error("spent"); } };
    expect(await readStoredProof(broken, { ...key, nowMs: 1_000 })).toBeUndefined();
    expect(await storeFinalProof(broken, { ...key, summary: summary(), nowMs: 1_000 })).toBe(false);
  });
  it("a summary is final only for a task that waits for its merge and has no test review pending", () => {
    expect(finalProofOf(summary(), { taskWaits: true })).toBe(true);
    expect(finalProofOf(summary(), { taskWaits: false })).toBe(false);
  });
  it("the inputs key changes with the workflow and not with anything else", async () => {
    const w = await builtWorld();
    const workflow = w.task.workflow!;
    expect(proofInputsKeyOf(workflow)).toBe(proofInputsKeyOf(structuredClone(workflow)));
    expect(proofInputsKeyOf({ ...workflow, revision: workflow.revision + 1 })).not.toBe(proofInputsKeyOf(workflow));
  });
  it("the sweep's facts read a waiting task's proof once: the second read is answered from the store, a changed workflow reads in full again, and a task that does not wait is never stored", async () => {
    const w = await builtWorld();
    const reads = { count: 0 };
    const counting = { ...w.h.deps, browserEvidence: { ...w.h.deps.browserEvidence!, picturesOf: async (...args: Parameters<NonNullable<NonNullable<TaskFlowDeps["browserEvidence"]>["picturesOf"]>>) => { reads.count += 1; return await w.h.deps.browserEvidence!.picturesOf!(...args); } } } as TaskFlowDeps;
    const facts = createStandingFactsSource(counting);
    const input = { orgId: COMPANY, taskId: w.task.taskId } as never;
    // Not waiting for the merge (the build just finished): read in full every time, nothing stored.
    await facts(input); const first = reads.count; await facts(input);
    expect(first).toBeGreaterThan(0);
    expect(reads.count).toBe(first * 2);
    // Waiting for the merge: the first read stores the final proof; the second is answered from it.
    // (This harness marks its task released at the start; a task that waits for its merge is not.)
    await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.remove("releasedAt"), change.set("workflow", toDocument({ ...w.task.workflow!, stage: "WAIT_FOR_MERGE", state: "WAITING", revision: w.task.workflow!.revision + 1 } as never))] });
    const before = reads.count;
    const one = await facts(input);
    const afterOne = reads.count;
    expect(one.proof.kind).toBe("summary");
    expect(afterOne).toBeGreaterThan(before);
    const two = await facts(input);
    expect(reads.count).toBe(afterOne);
    expect(two.proof).toEqual(one.proof);
    // A changed workflow is another proof: read in full again.
    await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set("workflow", toDocument({ ...w.task.workflow!, stage: "WAIT_FOR_MERGE", state: "WAITING", revision: w.task.workflow!.revision + 2 } as never))] });
    await facts(input);
    expect(reads.count).toBeGreaterThan(afterOne);
  });
});
