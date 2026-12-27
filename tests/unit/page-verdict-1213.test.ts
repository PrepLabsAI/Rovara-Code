// Beta retest round 2, cell W6: the page check pc1 never got a verdict ("Browser check (signed out): did not run on the change") because the page checks rode only on a CHECKS rerun, and a task with no `e2e.required` never has one.
// The coding run already takes the pictures at its end, so it now carries the approved plan's page checks too and judges them in that same capture. The pictures reach the proof record (the task page's Proof tab), a requirement judged from
// pictures shows them, and the pull request's picture link names the task (`/t/<task>`), not a session id the web app does not have.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_ASSERTIONS_FEATURE, BROWSER_EVIDENCE_CODING_ASSERTIONS_FEATURE, BROWSER_EVIDENCE_CODING_FEATURE, BROWSER_EVIDENCE_FEATURE, WORKER_INVOCATION_FEATURES, WorkerInvocationSchema, canonicalPlanJson, change, createCandidateManifest,
  encodeBrowserEvidenceUpload, type BrowserEvidenceCaptured, type OrgId, type PageCheck,
} from "@agentx/contracts";
import { CAPABILITY_HEADER, createCallbackHandler } from "../../packages/broker/src/services/callbacks.js";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { proofSummaryOfTask } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { pageAssertionsOfTask } from "../../packages/broker/src/core/build-step/plan-input.js";
import { saveStoredRecipe } from "../../packages/broker/src/core/proof/browser-evidence-recipe.js";
import { createDocumentObjectStorage } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { UPLOAD_CHUNK_BYTES } from "../../packages/broker/src/core/e2e/uploads-chunks.js";
import { WORKSPACE_DIFF_ARTIFACT, artifactRowKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { pictureCoversOf } from "../../packages/broker/src/core/proof/proof-pictures.js";
import { pageChecksDigestOf } from "../../packages/broker/src/core/proof/page-checks-digest.js";
import { operationKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument } from "../../packages/broker/src/core/task-flow/records.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { visionRequirementDigest, visionReviewsKey } from "../../packages/broker/src/core/build-step/vision-review.js";
import { taskPageUrl } from "../../packages/broker/src/core/decisions/open-path.js";
import { withoutUnsupportedBrowserEvidence, withoutUnsupportedPageChecks } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { hostedBrowserEvidence } from "../../packages/broker/src/core-host/hosted-browser-evidence.js";
import { hostedKeepEvidence } from "../../packages/broker/src/core-host/hosted-evidence.js";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { planDocument } from "../support/plan-documents.js";

const COMPANY: OrgId = "org_bbbbbbbbbbbbbbbbbbbb";
const RECIPE = { startCommand: "npm run start", port: 3000, routes: [{ path: "/", files: ["**"] }] };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const jpeg = (seed: string) => { const bytes = new Uint8Array(500); bytes.set([0xff, 0xd8, 0xff]); bytes.fill(seed.charCodeAt(0), 3); return bytes; };
const shot = (seed: string) => ({ bytes: jpeg(seed), sha256: sha(jpeg(seed)) });

/** The W6 plan: one page check on `/` (pc1 proves claim 1), two claims a person judges from pictures (colour, 375 px), no e2e. */
const pc1: PageCheck = { id: "pc1", proves: ["1"], route: "/", expect: [{ kind: "text", by: { text: "SHIPPED" }, equals: "SHIPPED" }, { kind: "visible", by: { text: "CANCELLED" } }] };
const w6Plan = planDocument({
  claims: [{ id: "1", text: "Each order shows a SHIPPED or CANCELLED badge" }, { id: "2", text: "SHIPPED is green and CANCELLED is red" }, { id: "3", text: "The orders list fits at 375px wide" }],
  pageChecks: [pc1], noCheck: { "2": { kind: "appearance", reason: "a person judges colour" }, "3": { kind: "appearance", reason: "a person judges layout" } }, decisions: [],
});

/** What the executor reports for pc1 when the badges are right: both expectations fail on the base code and pass on the change. */
const captured = (assertions: BrowserEvidenceCaptured["assertions"] | "none" = [{ id: "pc1.1", before: "fail", after: "pass" }, { id: "pc1.2", before: "fail", after: "pass" }]): BrowserEvidenceCaptured => ({
  isolation: "sandbox", durationMs: 3_000, notShown: [], moreNotShown: 0, routes: [{ route: "/", status: "shown", before: shot("a"), after: shot("b"), consoleErrors: { before: 0, after: 0 } }],
  ...(assertions === "none" ? {} : { assertions, assertionsFor: "f".repeat(64) }),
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

describe("W6: a plan with a page check on / and no CHECKS rerun", () => {
  it("sends the coding run the page checks beside the recipe and the capture flag, and requires nothing of the worker", async () => {
    const w = await world();
    expect(w.job.payload).toMatchObject({ workflowMode: "IMPLEMENT", evidenceCapture: true, browserEvidence: { routes: [{ path: "/" }] } });
    expect(w.job.payload["browserEvidencePageChecks"]).toEqual([pc1]);
    expect(w.operation.dispatch.requires).not.toContain(BROWSER_EVIDENCE_FEATURE);
    expect(w.operation.dispatch.requires).not.toContain(BROWSER_EVIDENCE_ASSERTIONS_FEATURE);
    expect(w.operation.dispatch.requires).not.toContain(BROWSER_EVIDENCE_CODING_ASSERTIONS_FEATURE);
    // No CHECKS operation is needed or dispatched for the verdict.
    expect((await workspaceOperations(w.h.deps, w.task.workspaceId)).some((operation) => operation.workflowMode === "CHECKS")).toBe(false);
    // The payload is a valid worker invocation (the contract allows page checks on a coding run that takes the pictures).
    expect(WorkerInvocationSchema.safeParse({ protocolVersion: 1, kind: "task", operationId: w.operation.id, workspaceId: w.task.workspaceId, fence: 1, projectRevision: 1, callbackCapability: w.job.callbackCapability, payload: w.job.payload }).success).toBe(true);
  });

  it("gives pc1 a verdict from the coding run's own capture, judges the picture-judged claims from the pictures, and puts the pictures on the proof record", async () => {
    const w = await world();
    await w.upload(captured());
    const digest = await w.built();
    // The harness's preparation leaves the task's place marked released (`releasedAt`); this task is in the middle of its run, so it is an OPEN task (an ended one reads its held picture check as "couldn't check", SMOKE-FIX 1227).
    await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.remove("releasedAt")] });
    const task = (await readTask(w.h.deps, w.task.taskId))!;
    // The verdicts are bound by the broker to the checks it sent in THIS dispatch.
    expect(await pageAssertionsOfTask(w.h.deps, task, digest, { structured: w6Plan })).toEqual([{ id: "pc1.1", before: "fail", after: "pass" }, { id: "pc1.2", before: "fail", after: "pass" }]);
    expect(pageChecksDigestOf(w6Plan.pageChecks)).toBeDefined();
    const pictures = await w.h.deps.browserEvidence!.picturesOf!(task, digest);
    expect(pictures).toMatchObject([{ page: "/", before: `evidence:${shot("a").sha256}`, after: `evidence:${shot("b").sha256}`, consoleErrors: { before: 0, after: 0 } }]);
    // BV9P: while the picture check of its pictures is owed, the proven row is held as "being checked" (the merge gate's structural flag); it is never shown Proven ahead of a check that could lower it.
    const pending = await proofSummaryOfTask(w.h.deps, task, task.workflow);
    expect(pending!.requirements.find((requirement) => requirement.id === "1")).toMatchObject({ status: "not_proven", reviewPending: true });
    // The picture check keeps an agreeing read (old picture wrong, new picture right): the row is what the measurement says.
    const workspace = (await workspaceKeys(w.h.deps, task.workspaceId)).workspaceKey;
    const agrees = { ran: true, reads: [{ side: "old", viewport: "desktop", verdict: "looks_wrong", reason: "missing" }, { side: "new", viewport: "desktop", verdict: "looks_right", reason: "matches_requirement" }] };
    const owedIds = ["1", "2", "3"];
    const textOf = (id: string): string => w6Plan.claims.find((claim) => claim.id === id)!.text;
    await w.h.store.put({ item: { ...visionReviewsKey(workspace, digest), entityType: "VISION_REVIEWS", candidateDigest: digest, reads: Object.fromEntries(owedIds.map((id) => [id, agrees])), asked: Object.fromEntries(owedIds.map((id) => [id, visionRequirementDigest(textOf(id))])), attempts: Object.fromEntries(owedIds.map((id) => [id, 1])), owed: {} } });
    const proof = await proofSummaryOfTask(w.h.deps, task, task.workflow);
    expect(proof, "the proof record is built for the task").toBeDefined();
    const row = (id: string) => proof!.requirements.find((requirement) => requirement.id === id)!;
    // pc1 has a verdict: requirement 1 is proven by the signed-out browser check, with the picture of its page beside it.
    expect(row("1")).toMatchObject({ status: "proven", provenBy: "browser-signed-out" });
    expect(row("1").evidence.map((item) => item.kind)).toContain("picture");
    // The colour and 375 px claims are judged from the pictures: the picture is attached, and the reading says so, never "did not run on the change".
    for (const id of ["2", "3"]) {
      expect(row(id).evidence.map((item) => item.kind)).toEqual(["picture"]);
      expect(row(id).reason).toContain("Picture attached");
      expect(JSON.stringify(row(id))).not.toContain("did not run on the change");
    }
    // The Proof tab's pictures (the record's `pictures`): the page, the two pictures, and what the page printed.
    expect(proof!.pictures).toMatchObject([{ page: "/", before: `evidence:${shot("a").sha256}`, after: `evidence:${shot("b").sha256}` }]);
  });

  it("reads the same plan with NO verdict as 'did not run on the change' for pc1 (the old behaviour is the fallback only when the run really took none)", async () => {
    const w = await world();
    await w.upload(captured("none"));
    const digest = await w.built();
    const task = (await readTask(w.h.deps, w.task.taskId))!;
    expect(await pageAssertionsOfTask(w.h.deps, task, digest, { structured: w6Plan })).toBeUndefined();
    const proof = await proofSummaryOfTask(w.h.deps, task, task.workflow);
    expect(proof!.requirements.find((requirement) => requirement.id === "1")!.status).not.toBe("proven");
  });

  it("a worker that lists the coding pictures but not the coding assertions is sent the run without the page checks (its strict parse would refuse them), and the pictures still come", async () => {
    const without = WORKER_INVOCATION_FEATURES.filter((feature) => feature !== BROWSER_EVIDENCE_CODING_ASSERTIONS_FEATURE);
    expect(without).toContain(BROWSER_EVIDENCE_CODING_FEATURE);
    expect(without).toContain(BROWSER_EVIDENCE_ASSERTIONS_FEATURE);
    const w = await world({ features: without });
    expect(w.job.payload).toMatchObject({ workflowMode: "IMPLEMENT", evidenceCapture: true, browserEvidence: { routes: [{ path: "/" }] } });
    expect(w.job.payload).not.toHaveProperty("browserEvidencePageChecks");
    expect(w.operation.dispatch.requires).not.toContain(BROWSER_EVIDENCE_FEATURE);
  });

  it("the new feature is listed with the contract's, and the dispatcher drops the checks per mode", () => {
    expect(WORKER_INVOCATION_FEATURES).toContain(BROWSER_EVIDENCE_CODING_ASSERTIONS_FEATURE);
    const log: Array<{ event: string }> = [];
    const payload = (workflowMode: string): Record<string, unknown> => ({ workflowMode, browserEvidence: RECIPE, browserEvidencePageChecks: [pc1] });
    // A coding run needs the coding feature: the verification one is not enough.
    const coding = payload("IMPLEMENT");
    withoutUnsupportedPageChecks(coding, [BROWSER_EVIDENCE_ASSERTIONS_FEATURE], (entry) => log.push(entry));
    expect(coding).not.toHaveProperty("browserEvidencePageChecks");
    const codingOk = payload("IMPLEMENT");
    withoutUnsupportedPageChecks(codingOk, [BROWSER_EVIDENCE_CODING_ASSERTIONS_FEATURE], (entry) => log.push(entry));
    expect(codingOk).toHaveProperty("browserEvidencePageChecks");
    // A verification run still needs the verification feature, and is unaffected by the coding one.
    const checks = payload("CHECKS");
    withoutUnsupportedPageChecks(checks, [BROWSER_EVIDENCE_CODING_ASSERTIONS_FEATURE], (entry) => log.push(entry));
    expect(checks).not.toHaveProperty("browserEvidencePageChecks");
    const checksOk = payload("CHECKS");
    withoutUnsupportedPageChecks(checksOk, [BROWSER_EVIDENCE_ASSERTIONS_FEATURE], (entry) => log.push(entry));
    expect(checksOk).toHaveProperty("browserEvidencePageChecks");
    expect(log).toHaveLength(2);
    // The checks never outlive the recipe: a coding run sent without the recipe is sent without them.
    const dropped = payload("IMPLEMENT");
    dropped["evidenceCapture"] = true;
    withoutUnsupportedBrowserEvidence(true, dropped, () => undefined);
    expect(dropped).not.toHaveProperty("browserEvidencePageChecks");
    expect(dropped).not.toHaveProperty("browserEvidence");
  });
});

describe("the contract on page checks", () => {
  const base = { protocolVersion: 1, kind: "task", operationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222", fence: 1, projectRevision: 1, callbackCapability: "c".repeat(32),
    payload: { conversationId: "33333333-3333-4333-8333-333333333333", prompt: "Build it." } };
  const parse = (workflowMode: string, extra: Record<string, unknown>) => WorkerInvocationSchema.safeParse({ ...base, payload: { ...base.payload, workflowMode, ...extra } }).success;
  const recipe = { startCommand: "npm run start", port: 3000, routes: [{ path: "/", files: ["**"] }] };

  it("allows page checks on a verification run and on a coding run that takes the pictures, for a recipe with no sign-in only", () => {
    expect(parse("CHECKS", { evidenceCapture: true, browserEvidence: recipe, browserEvidencePageChecks: [pc1] })).toBe(true);
    expect(parse("IMPLEMENT", { evidenceCapture: true, browserEvidence: recipe, browserEvidencePageChecks: [pc1] })).toBe(true);
    // Not without the recipe, not on another mode, not for a recipe with a sign-in.
    expect(parse("IMPLEMENT", { browserEvidencePageChecks: [pc1] })).toBe(false);
    expect(parse("REVIEW", { evidenceCapture: true, browserEvidence: recipe, browserEvidencePageChecks: [pc1] })).toBe(false);
    const signIn = { ...recipe, signIn: { path: "/login", usernameSelector: "#u", passwordSelector: "#p", submitSelector: "#s", successPath: "/home" } };
    expect(parse("IMPLEMENT", { evidenceCapture: true, browserEvidence: signIn, browserEvidencePageChecks: [pc1] })).toBe(false);
    expect(parse("CHECKS", { evidenceCapture: true, browserEvidence: signIn, browserEvidencePageChecks: [pc1] })).toBe(false);
  });

  it("keeps the signed-in checks on a verification run only", () => {
    const signedIn = { schemaVersion: "signed-in-dispatch/v1", checks: [], claims: [], app: {}, auth: {} };
    expect(parse("IMPLEMENT", { evidenceCapture: true, browserEvidence: recipe, browserEvidenceSignedIn: signedIn })).toBe(false);
  });
});

describe("what a picture-judged requirement is shown beside", () => {
  const pictures = [{ page: "/" }, { page: "/orders" }];
  it("a requirement a page check proves is covered by that check's page, with its sub-requirements; one judged from pictures by every page the run shows", () => {
    const plan = planDocument({
      claims: [{ id: "1", text: "Badges", children: [{ id: "1.1", text: "Shipped is shown" }] }, { id: "2", text: "Colours are right", children: [{ id: "2.1", text: "Shipped is green" }] }, { id: "3", text: "Retry on timeout" }],
      pageChecks: [{ ...pc1, route: "/orders", proves: ["1"] }], noCheck: { "2": { kind: "appearance", reason: "a person judges colour" } }, decisions: [],
    });
    expect(pictureCoversOf(plan, pictures)).toEqual(new Map([["1", ["/orders"]], ["1.1", ["/orders"]], ["2", ["/", "/orders"]], ["2.1", ["/", "/orders"]]]));
    // A page check whose page the run did not show, and no pictures at all, cover nothing.
    expect(pictureCoversOf(plan, [{ page: "/other" }])).toEqual(new Map([["2", ["/other"]], ["2.1", ["/other"]]]));
    expect(pictureCoversOf(plan, [])).toBeUndefined();
    expect(pictureCoversOf(undefined, pictures)).toBeUndefined();
    expect(pictureCoversOf(planDocument({ claims: [{ id: "1", text: "Retry on timeout" }], decisions: [] }), pictures)).toBeUndefined();
  });
});

describe("the pull request's picture link", () => {
  it("names the task, never a session id the web app does not have", async () => {
    const w = await world();
    await w.upload(captured());
    const digest = await w.built();
    const task = (await readTask(w.h.deps, w.task.taskId))!;
    const lines = await w.h.deps.browserEvidence!.linesOf(task, digest);
    const link = lines.join("\n").match(/view behind sign-in: (https:\/\/\S+?)\)/u)?.[1];
    expect(link).toBe(`https://app.example.test/t/${task.taskId}`);
    expect(lines.join("\n")).not.toContain("/app/sessions/");
    expect(link).not.toContain("ses_");
  });

  it("is built only on a plain https origin and a real task id", () => {
    const id = "951ccbf6-1111-4111-8111-111111111111";
    expect(taskPageUrl("https://app.beta.rovara.dev", id)).toBe(`https://app.beta.rovara.dev/t/${id}`);
    expect(taskPageUrl("https://app.beta.rovara.dev/", id)).toBe(`https://app.beta.rovara.dev/t/${id}`);
    expect(taskPageUrl("http://app.beta.rovara.dev", id)).toBeUndefined();
    expect(taskPageUrl("https://u:p@app.beta.rovara.dev", id)).toBeUndefined();
    expect(taskPageUrl(undefined, id)).toBeUndefined();
    expect(taskPageUrl("https://app.beta.rovara.dev", "ses_cdf6efa2e9cb33c4af6f")).toBeUndefined();
    expect(taskPageUrl("https://app.beta.rovara.dev", undefined)).toBeUndefined();
  });
});
