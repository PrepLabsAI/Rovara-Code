// SECRETS round 2, S3: a preparation whose setup lines name project secrets goes only to a worker that lists `prepare.projectSecrets.v1`. An older worker would refuse the whole payload (the field is strict) or run the line
// without its secret, so the operation ends at the dispatcher in fixed words (fail closed); a worker that lists the feature gets the names (never a value).
import { describe, expect, it } from "vitest";
import { PREPARE_PROJECT_SECRETS_FEATURE, WORKER_INVOCATION_FEATURES, projectMetaKey, type ProjectDefinition, type WorkerInvocation } from "@agentx/contracts";
import { PROJECT_SECRET_WORDS } from "@preplabsai/rovara-code-api";
import { projectSecretsRefusal } from "../../packages/broker/src/core/task-flow/dispatch.js";
import { saveEnvironment } from "../../packages/broker/src/core/environment/save.js";
import { OPERATION_SK_PREFIX, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { OperationRecord, WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { WORKER_IMPLEMENTED_FEATURES } from "../../packages/worker/src/implemented-features.js";
import { COMPANY, createHarness, newRequestId, definition, type Harness } from "../support/task-flow-harness.js";

const BASE = ["task.workflowMode", "task.structuredPlans"];

describe("the feature", () => {
  it("is one a worker advertises and the delivery guard knows", () => {
    expect(WORKER_IMPLEMENTED_FEATURES).toContain(PREPARE_PROJECT_SECRETS_FEATURE);
    expect(WORKER_INVOCATION_FEATURES).toContain(PREPARE_PROJECT_SECRETS_FEATURE);
  });

  // MUTANT F1: the refusal fires for every project (a plain setup stops on an old worker), or never (a named secret goes to a worker that ignores it).
  it("refuses only a project that names a secret, only for a worker without the feature", () => {
    const named = { setup: [{ executable: "node", secretNames: ["STRIPE_KEY"] }, { executable: "npm" }] };
    expect(projectSecretsRefusal(named, BASE)).toBe(PROJECT_SECRET_WORDS.workerTooOld);
    expect(projectSecretsRefusal(named, [...BASE, PREPARE_PROJECT_SECRETS_FEATURE])).toBeUndefined();
    expect(projectSecretsRefusal({ setup: [{ executable: "npm" }] }, BASE)).toBeUndefined();
    expect(projectSecretsRefusal({ setup: [{ executable: "npm", secretNames: [] }] }, BASE)).toBeUndefined();
    expect(projectSecretsRefusal({}, BASE)).toBeUndefined();
  });
});

async function drain(h: Harness): Promise<void> {
  for (let round = 0; round < 12; round += 1) {
    if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0) return;
    h.clock.advance(70);
  }
}

async function startWithSecretLine(features: string[]) {
  const h = createHarness({ machines: { features } });
  await h.registerProject(definition);
  const repository = definition.repositories[0] as ProjectDefinition["repositories"][number];
  await h.store.put({ item: { ...projectMetaKey(COMPANY, definition.name), entityType: "PROJECT_META", companyId: COMPANY, project: definition.name, incarnationRevision: 1, status: "active" } });
  await saveEnvironment({ store: h.store, now: () => Date.UTC(2026, 10, 30, 12, 0, 0) }, {
    orgId: COMPANY, project: definition.name, repository: { name: repository.name, url: repository.url, path: repository.path }, by: "person-1",
    body: { expectedRevision: 0, install: [{ text: "node seed.js", secrets: ["STRIPE_KEY"] }], checks: [] },
  });
  const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: definition.name, instructions: "Rename the flag", workflow: true, workflowPath: "FULL" });
  await drain(h);
  const workspace = (await h.store.get(workspaceKey(h.deps.companyId, started.task.workspaceId))) as unknown as WorkspaceRecord;
  const operations = async (): Promise<OperationRecord[]> => (await h.store.query({ pk: workspace.pk, sk: { op: "beginsWith", prefix: OPERATION_SK_PREFIX } })).items as unknown as OperationRecord[];
  const delivered = (): WorkerInvocation[] => (workspace.machine === undefined ? [] : h.machines.delivered(workspace.machine.machineId));
  return { operations, delivered };
}

describe("the dispatcher", () => {
  it("does not send a setup that names a secret to a worker without the feature: the preparation ends in fixed words and nothing is delivered", async () => {
    const run = await startWithSecretLine(BASE);
    expect(run.delivered()).toEqual([]);
    expect(JSON.stringify(await run.operations())).toContain(PROJECT_SECRET_WORDS.workerTooOld);
  });

  it("sends the names, and only the names, to a worker that lists it", async () => {
    const run = await startWithSecretLine([...BASE, PREPARE_PROJECT_SECRETS_FEATURE]);
    const prepare = run.delivered().at(-1);
    expect(prepare?.kind).toBe("prepare");
    if (prepare?.kind !== "prepare") throw new Error("not a prepare");
    expect(prepare.payload.project.setup[0]).toMatchObject({ executable: "node", secretNames: ["STRIPE_KEY"] });
    expect(JSON.stringify(await run.operations())).not.toContain(PROJECT_SECRET_WORDS.workerTooOld);
  });
});
