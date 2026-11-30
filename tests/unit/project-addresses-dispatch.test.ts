// NETWORK-B: what the dispatcher reads for "what may this project reach". The project's whole list is its file's addresses plus the ones a company owner or admin allowed, so an Allow reaches the next preparation
// (the S3 bucket hosts the worker publishes to its gateway), and a project that allowed nothing sends nothing, as before.
import { describe, expect, it } from "vitest";
import { PREPARE_EGRESS_S3_FEATURE, type ProjectDefinition, type WorkerInvocation } from "@agentx/contracts";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { commitAddressChange, stageAllow } from "../../packages/broker/src/core/addresses/store.js";
import { COMPANY, createHarness, newRequestId, definition, type Harness } from "../support/task-flow-harness.js";

const FEATURES = ["task.workflowMode", "task.structuredPlans", PREPARE_EGRESS_S3_FEATURE];
const BUCKET = "build-cache.s3.us-east-1.amazonaws.com";
const FILE_BUCKET = "assets.s3.us-east-2.amazonaws.com";

async function drain(h: Harness): Promise<void> {
  for (let round = 0; round < 12; round += 1) {
    if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0) return;
    h.clock.advance(70);
  }
}
async function prepareOf(h: Harness, project: ProjectDefinition): Promise<WorkerInvocation & { kind: "prepare" }> {
  await h.registerProject(project);
  const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: project.name, instructions: "Rename the flag", workflow: true, workflowPath: "FULL" });
  await drain(h);
  const workspace = (await h.store.get(workspaceKey(h.deps.companyId, started.task.workspaceId))) as unknown as WorkspaceRecord;
  const prepare = h.machines.delivered(workspace.machine!.machineId).at(-1)!;
  if (prepare.kind !== "prepare") throw new Error("not a prepare");
  return prepare;
}
const allow = async (h: Harness, project: string, host: string, expectedRevision: number): Promise<void> => {
  const deps = { store: h.store };
  await commitAddressChange(deps, await stageAllow(deps, { orgId: COMPANY, project, host, by: "person-1", at: new Date(h.clock.now).toISOString(), via: "person", expectedRevision }), host);
};

describe("the prepare the dispatcher builds reads the project's whole list", () => {
  it("an S3 host a company owner or admin allowed is sent to the worker; the project's file's host too; a project that allowed nothing sends none", async () => {
    const none = createHarness({ machines: { features: FEATURES } });
    expect(Object.hasOwn((await prepareOf(none, definition)).payload, "egressS3Allow")).toBe(false);

    const h = createHarness({ machines: { features: FEATURES } });
    await h.registerProject(definition);
    await allow(h, definition.name, BUCKET, 0);
    const prepare = await prepareOf(h, { ...definition, network: { allowedDomains: [FILE_BUCKET] } });
    expect(prepare.payload.egressS3Allow).toEqual([FILE_BUCKET, BUCKET].sort());
  });

  it("another project of the company is sent nothing of it", async () => {
    const h = createHarness({ machines: { features: FEATURES } });
    await allow(h, definition.name, BUCKET, 0);
    expect(Object.hasOwn((await prepareOf(h, { ...definition, name: "other" })).payload, "egressS3Allow")).toBe(false);
  });
});
