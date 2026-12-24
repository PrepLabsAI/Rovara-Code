// FX4 item 1 handshake, at the real dispatch: the step the broker STORES never carries `browserEvidenceNewOnlyStates`; the dispatching broker adds it to what it SENDS, only to a worker that lists the feature (as `evalGatewayUrl`
// is added), so a step built by this broker and sent by an older one after a rollback cannot carry it. Runs a real coding run through the task-flow harness with an approved plan that has measure checks.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE, WORKER_INVOCATION_FEATURES, canonicalPlanJson, change, type OrgId, type PageMeasureCheck } from "@agentx/contracts";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { saveStoredRecipe } from "../../packages/broker/src/core/proof/browser-evidence-recipe.js";
import { createDocumentObjectStorage } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument } from "../../packages/broker/src/core/task-flow/records.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { hostedBrowserEvidence } from "../../packages/broker/src/core-host/hosted-browser-evidence.js";
import { hostedKeepEvidence } from "../../packages/broker/src/core-host/hosted-evidence.js";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { planDocument } from "../support/plan-documents.js";

const COMPANY: OrgId = "org_bbbbbbbbbbbbbbbbbbbb";
const RECIPE = { startCommand: "npm run start", port: 4321, routes: [{ path: "/checkout", files: ["src/checkout/**"] }] };
const CHECKS: PageMeasureCheck[] = [{ id: "pm1", proves: ["1"], route: "/checkout", expect: [{ kind: "visible", by: { text: "Pay" } }] }];
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

async function world(features: readonly string[]) {
  const h = createHarness({ companyId: COMPANY, understandFirst: false, machines: { startingChecks: 0, features } });
  await h.registerProject();
  const blobs = createDocumentObjectStorage(h.store, { companyId: COMPANY });
  const evidence = { blobs, store: h.store, companyId: COMPANY, env: {}, now: () => h.clock.now, log: () => undefined };
  h.deps.keepEvidence = hostedKeepEvidence(evidence);
  h.deps.browserEvidence = hostedBrowserEvidence({ ...evidence, webAppOrigin: () => "https://app.example.test" });
  await saveStoredRecipe(h.store, COMPANY, "payments", RECIPE, { expectedVersion: undefined, now: () => h.clock.now });
  const start = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Show checkout", workflow: true, workflowPath: "QUICK" });
  const task = (await readTask(h.deps, start.task.taskId))!;
  // An approved structured plan with a measure check, at the start of its coding run.
  const text = canonicalPlanJson(planDocument({ claims: [{ id: "1", text: "The checkout shows a Pay button" }], decisions: [], pageMeasures: CHECKS }));
  const digest = sha(text);
  const at = new Date(h.clock.now).toISOString();
  const artifact = { id: "11111111-1111-4111-8111-111111111111", type: "plan" as const, version: 1, sha256: digest, objectKey: "plans/p.json", producer: "planner", createdAt: at, format: "structured" };
  const workflow = { ...task.workflow!, revision: task.workflow!.revision + 1, stage: "IMPLEMENT" as const, state: "READY" as const, artifacts: [artifact],
    decisions: [{ requestId: newRequestId(), workflowRevision: 2, decision: "APPROVE" as const, artifactDigest: digest, actorId: task.ownerKey, actorRole: "TASK_OWNER" as const, reason: "approved", at }],
    checkPolicy: { required: [{ id: "unit", label: "Unit", kind: "test", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 60 } }], optional: [], selectedOptionalIds: [], proposed: [] },
    reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }] };
  await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(workflow as never))] });
  const location = await workspaceKeys(h.deps, task.workspaceId);
  await h.store.update({ key: location.workspaceKey, ops: [change.set("status", "READY"), change.set("activeOperationId", null)] });
  h.deps.artifacts = { get: async (key) => (key === "plans/p.json" ? new TextEncoder().encode(text) : undefined) };
  const current = (await readTask(h.deps, task.taskId))!;
  expect(await startImplementation(h.deps, { taskId: task.taskId, workflowRevision: current.workflow!.revision })).toBe("STARTED");
  await h.flow.dispatchOnce({ maxMessages: 10 });
  const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
  const operation = (await workspaceOperations(h.deps, task.workspaceId)).find((candidate) => candidate.workflowMode === "IMPLEMENT")!;
  const sent = h.machines.delivered(workspace.machine!.machineId).find((delivered) => delivered.operationId === operation.id) as unknown as { payload: Record<string, unknown> };
  expect(sent).toBeDefined();
  return { sent: sent.payload, stored: (operation.dispatch as unknown as { payload: Record<string, unknown> }).payload };
}

describe("the handshake field is added at dispatch, never stored", () => {
  it("a worker that lists the feature is sent it, and the stored step has no such field", async () => {
    const w = await world(WORKER_INVOCATION_FEATURES);
    expect(w.sent).toMatchObject({ browserEvidencePageMeasures: CHECKS, browserEvidenceStatePictures: true, browserEvidenceNewOnlyStates: true });
    expect(w.stored).not.toHaveProperty("browserEvidenceNewOnlyStates");
  });

  it("a worker that does not list it is sent no field (and the rest as before), and the stored step is the same", async () => {
    const w = await world(WORKER_INVOCATION_FEATURES.filter((feature) => feature !== BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE));
    expect(w.sent).toMatchObject({ browserEvidencePageMeasures: CHECKS, browserEvidenceStatePictures: true });
    expect(w.sent).not.toHaveProperty("browserEvidenceNewOnlyStates");
    expect(w.stored).not.toHaveProperty("browserEvidenceNewOnlyStates");
  });

  it("a worker that takes no state pictures is sent neither", async () => {
    const w = await world(WORKER_INVOCATION_FEATURES.filter((feature) => feature !== BROWSER_EVIDENCE_STATES_FEATURE));
    expect(w.sent).not.toHaveProperty("browserEvidenceStatePictures");
    expect(w.sent).not.toHaveProperty("browserEvidenceNewOnlyStates");
  });
});
