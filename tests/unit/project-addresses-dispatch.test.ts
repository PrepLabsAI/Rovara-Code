// NETWORK-B: what the dispatcher reads for "what may this project reach". The registry host check reads the project's whole list (its file's addresses plus the exact hosts a person allowed). The egress policy the worker sets for its
// gateway carries the same list; an S3 name reaches it from the project's FILE only: an S3 name is never an allowed address (typed or asked), and even a record that somehow holds one (a stale or hand-made row) lifts nothing.
import { describe, expect, it } from "vitest";
import { EGRESS_POLICY_FEATURE, type ProjectDefinition, type WorkerInvocation } from "@agentx/contracts";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { addressesKey, commitAddressChange, stageAllow } from "../../packages/broker/src/core/addresses/store.js";
import { COMPANY, createHarness, newRequestId, definition, type Harness } from "../support/task-flow-harness.js";

const FEATURES = ["task.workflowMode", "task.structuredPlans", EGRESS_POLICY_FEATURE];
const BUCKET = "build-cache.s3.us-east-1.amazonaws.com";
const ALLOWED = "packages.exampledeps.dev";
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

const policyOf = (prepare: WorkerInvocation): { phase: string; hosts: string[] } | undefined => (prepare.payload as { egressPolicy?: { phase: string; hosts: string[] } }).egressPolicy;

describe("the prepare the dispatcher builds", () => {
  it("sends the project's file's S3 hosts and every allowed address; an S3 host a stale record holds lifts nothing; a project that names none sends an empty list", async () => {
    const none = createHarness({ machines: { features: FEATURES } });
    expect(policyOf(await prepareOf(none, definition))).toEqual({ phase: "restricted", hosts: [] });

    const h = createHarness({ machines: { features: FEATURES } });
    await h.registerProject(definition);
    await allow(h, definition.name, ALLOWED, 0);
    // A record that holds an S3 bucket host (the route and Allow refuse it, so only a hand-made or damaged row can): it never reaches a machine.
    await h.store.put({ item: { ...addressesKey(COMPANY, definition.name), entityType: "PROJECT_ADDRESSES", revision: 2, addresses: [{ host: ALLOWED, via: "person", by: "person-1", at: new Date(h.clock.now).toISOString() }, { host: BUCKET, via: "person", by: "person-1", at: new Date(h.clock.now).toISOString() }] } });
    const prepare = await prepareOf(h, { ...definition, network: { allowedDomains: [FILE_BUCKET] } });
    expect(policyOf(prepare)).toEqual({ phase: "restricted", hosts: [ALLOWED, FILE_BUCKET].sort() });
    expect(Object.hasOwn(prepare.payload, "egressS3Allow")).toBe(false);
  });

  it("another project of the company is sent nothing of it", async () => {
    const h = createHarness({ machines: { features: FEATURES } });
    await allow(h, definition.name, ALLOWED, 0);
    expect(policyOf(await prepareOf(h, { ...definition, name: "other" }))?.hosts).toEqual([]);
  });
});
