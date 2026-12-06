// A hosted task's start and preparation over the fake code host, as the broker and the dispatcher see it (the dispatcher's code host refuses every call). Shared by the install-read tests of 2026-12-06.
import { WORKER_INVOCATION_FEATURES, agentXError, projectMetaKey } from "@agentx/contracts";
import { FakeCodeHost } from "../../packages/broker/src/plugins/fake/code-host.js";
import { FakeHostModel } from "../../packages/broker/src/plugins/fake/model.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { ENABLE_PACKAGE_MANAGER_LINE, warmInstallScans } from "../../packages/broker/src/core/environment/detected-install.js";
import { CODE_HOST_NOT_REACHED_HERE } from "../../packages/broker/src/core/environment/scan.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { createHarness, definition, newRequestId } from "./task-flow-harness.js";

export const HOST_URL = "https://examplehost.test/acme/app";
export const PNPM_WORKSPACE: Record<string, string> = { "README.md": "readme", "package.json": "{\"private\":true}", "pnpm-lock.yaml": "lock", "pnpm-workspace.yaml": "packages:\n  - packages/*\n", "packages/core/package.json": "{\"name\":\"core\",\"scripts\":{\"test\":\"node --test\"}}" };
export const PNPM_STEPS = [ENABLE_PACKAGE_MANAGER_LINE, "pnpm install --frozen-lockfile"];

/** The code host as the dispatcher has it: it refuses every call in fixed words (aws/worker-machines/dispatcher-core.ts `refusingCodeHost`). */
export const refusing = (host: FakeCodeHost): FakeCodeHost => {
  const refuse = async (): Promise<never> => { throw agentXError("RUNTIME_UNAVAILABLE", CODE_HOST_NOT_REACHED_HERE); };
  return Object.assign(Object.create(host) as FakeCodeHost, { baseBranchHead: refuse, repositoryTree: refuse, fileAtRevision: refuse, setupFileVersions: refuse });
};

export async function hostedWorld(files: Record<string, string> = PNPM_WORKSPACE) {
  const h = createHarness({ understandFirst: false, machines: { startingChecks: 0, features: WORKER_INVOCATION_FEATURES } });
  const logs: Array<Record<string, unknown>> = [];
  h.deps.log = (entry) => logs.push(entry);
  await h.registerProject({ ...definition, name: "payments", repositories: [{ ...definition.repositories[0]!, url: HOST_URL, host: { kind: "fake" } }] });
  await h.store.put({ item: { ...projectMetaKey(h.deps.companyId, "payments"), entityType: "PROJECT_META" } });
  const model = new FakeHostModel({ url: HOST_URL, id: "1", fullName: "acme/app", initialFiles: files });
  const host = new FakeCodeHost(model);
  const useHost = (value: FakeCodeHost) => { const registry = createAdapterRegistry(); registry.register("code-host", "fake", value); h.deps.codeHosts = registry; };
  useHost(host);
  /** The broker reads each repository with no saved setup at the start, as aws/core-engine-root.ts wires it. */
  const wireStartRead = () => { h.deps.readRepositoriesAtStart = (project, defined, environment) => warmInstallScans({ store: h.store, companyId: h.deps.companyId, codeHosts: h.deps.codeHosts, now: h.deps.now, log: h.deps.log }, project, defined, environment); };
  const start = () => h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add isNonEmptyString and a unit test, run pnpm tests", workflow: true, workflowPath: "QUICK" });
  const prepareJob = async (workspaceId: string) => {
    const workspace = (await readWorkspace(h.deps, workspaceId))!;
    const operation = (await workspaceOperations(h.deps, workspaceId)).find((entry) => entry.kind === "prepare")!;
    const job = h.machines.delivered(workspace.machine!.machineId).find((entry) => entry.operationId === operation.id) as { payload?: { project?: { setup?: Array<{ executable: string; args: string[]; cwd: string }> } } } | undefined;
    return { job, workspace, operation };
  };
  const finish = async (taskId: string, sent: Awaited<ReturnType<typeof prepareJob>>) => {
    await h.flow.recordResult({ workspaceId: sent.workspace.id, operationId: sent.operation.id, fence: sent.workspace.fence, status: "SUCCEEDED", outcome: { kind: "prepared", setup: { setup: "ok", readinessSkipped: true } } });
    return (await readTask(h.deps, taskId))!;
  };
  return { h, host, logs, useHost, wireStartRead, start, prepareJob, finish };
}

