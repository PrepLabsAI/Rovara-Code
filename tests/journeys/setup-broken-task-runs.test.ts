// journey-gate: setup-broken-task-runs
// W-PREP + ENVREC: a project whose install fails still runs a task, and the pull request says what was not checked. The project's saved Environment installs with `false`; the project's own old `setup` list is not read. On the real core and the real worker:
// the worker's real `prepareWorkspace` takes the preparation the core delivered (best effort for a task's own start, strict for the setup check), the real setup command fails, and the result goes to the real route.
//   the strict twin  the project's setup check (a person's "check the setup") still ends PREPARATION_FAILED and reads `failed`: the check stays strict; and the start after it is not refused.
//   the journey      the task is started anyway (it was refused with "failed its last check" before), its preparation succeeds with `setupOutcome: failed`, the task reaches the plan, runs to a pull request, and
//                    the pull request's "Test setup" section and the task's one-line notice say the setup did not finish.
//   no Environment   a project that has no saved Environment (and still carries an old failing `setup` list nobody reads) runs the task with nothing installed, and the pull request says no setup is saved.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { WorkerInvocationSchema, projectMetaKey, type ProjectDefinition } from "@agentx/contracts";
import { saveEnvironment } from "../../packages/broker/src/core/environment/save.js";
import { environmentCurrentKey, environmentDigest, environmentRevisionKey } from "../../packages/broker/src/core/environment/store.js";
import { prepareWorkspace } from "../../packages/worker/src/prepare.js";
import { takeCoreInvocation } from "../support/core-browser-journey.js";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { createJourneyWorld, type JourneyWorld } from "./harness/hosted-core.js";
import { buildUntilPullRequest, planUntilCard, startTask } from "./harness/task.js";

let world: JourneyWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

const REPOSITORY = { name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" };
/** The project as registered: its old command lists are empty. */
const BROKEN: ProjectDefinition = { name: "payments", revision: 1, orchestratorInstructions: "Implement the approved plan.", setup: [], readiness: [], repositories: [REPOSITORY] };
/** The same project still carrying an old failing `setup` list (a project registered before the Environment existed): nothing reads it. */
const OLD_LISTS: ProjectDefinition = { ...BROKEN, setup: [{ cwd: "repo/demo", executable: "false", args: [], timeoutSeconds: 60 }], readiness: [{ cwd: "repo/demo", executable: "false", args: [], timeoutSeconds: 60 }] };

/** A person saves the project's Environment: the install is `false` (it exits 1), and one check passes. */
async function saveBrokenEnvironment(world: JourneyWorld): Promise<void> {
  const flow = world.harness.runtime.flow.deps;
  await flow.store.put({ item: { ...projectMetaKey(flow.companyId, "payments"), entityType: "PROJECT_META", companyId: flow.companyId, project: "payments", incarnationRevision: 1, status: "active" } });
  await saveEnvironment({ store: flow.store, now: () => Date.now() }, {
    orgId: flow.companyId, project: "payments", repository: REPOSITORY, by: "ada",
    body: { expectedRevision: 0, install: [{ text: "false" }], checks: [{ id: "smoke", label: "Smoke test", text: "true", kind: "smoke" }] },
  });
}

describe("journey: a project whose install fails still runs a task and the pull request says so", () => {
  it("the setup check of that project stays strict: its preparation fails (PREPARATION_FAILED) and the check reads failed", async () => {
    world = await createJourneyWorld({ definition: BROKEN, members: true });
    await saveBrokenEnvironment(world);
    const admin = world.addWebPerson({ name: "Ada Admin", subject: "ada", role: "admin", grant: "administrator" });
    const started = await admin.ask("POST", "/v1/app/projects/payments/setup-check", { requestId: randomUUID() });
    expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
    const record = world.harness.db.find((row) => row.entityType === "SETUP_CHECK")[0] as { workspaceId: string } | undefined;
    expect(record, JSON.stringify(started.body)).toBeDefined();
    const checkWorkspace = record!.workspaceId;
    const delivered = await takeCoreInvocation(world.harness, checkWorkspace, "prepare");
    const invocation = WorkerInvocationSchema.parse(delivered.invocation);
    if (invocation.kind !== "prepare") throw new Error("the core did not deliver a preparation");
    expect(invocation.payload, "the check carries no mode: it is strict").not.toHaveProperty("setupMode");
    const failure = await prepareWorkspace({
      rootPath: await mkdtemp(join(world.root, "check-")), project: invocation.payload.project, creationIdentity: invocation.workspaceId, taskShell: { kind: "local" },
      materializer: async (_repository, destination) => { const { execFileSync } = await import("node:child_process"); execFileSync("git", ["clone", "--quiet", world!.repository, destination]); },
    }).then(() => undefined, (error: Error) => error);
    expect(failure?.message, "the real setup command failed the strict preparation").toMatch(/^setup step 0 \(false in repo\/demo\) exited 1/);
    // The core records the preparation's end (the setup check's workspace has no task, so its result is recorded by the flow itself, as the setup-check tests do).
    await world.harness.runtime.flow.recordResult({ workspaceId: checkWorkspace, operationId: invocation.operationId, fence: invocation.fence, status: "FAILED", error: failure!.message });
    const read = await admin.ask("GET", "/v1/app/projects/payments/setup-check");
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body).toMatchObject({ status: "failed" });
    // And that failed check refuses nothing: before W-PREP this start was refused with "failed its last check".
    expect(await startTask(world), "the task starts").toMatch(/^[0-9a-f-]{36}$/u);
    world.proof.assertAllCore({ callbacks: false });
  }, 180_000);

  it("a task on that project starts, its preparation succeeds in best effort, it runs to a pull request, and the pull request and the task say the setup did not finish", async () => {
    world = await createJourneyWorld({ definition: BROKEN });
    await saveBrokenEnvironment(world);
    const taskId = await startTask(world);
    const { payload, manifest } = await world.prepare(taskId, { runOnWorker: true });
    expect(payload, "the task's own preparation is sent in best effort").toMatchObject({ setupMode: "best_effort" });
    expect(manifest?.setupOutcome, "the real setup command failed and the worker recorded it instead of throwing").toMatchObject({ setup: "failed", readinessSkipped: true, failed: [{ stage: "setup", index: 0, reason: "exited", exitCode: 1 }] });
    expect(manifest?.complete).toBe(true);
    // The core read the outcome from the result and kept it on the task.
    const stored = world.harness.db.get(`DEVTASK#${taskId}`, "META") as { setupOutcome?: { setup: string } } | undefined;
    expect(stored?.setupOutcome?.setup).toBe("failed");
    await planUntilCard(world, taskId, { prepared: true });
    await world.approvePlan(taskId);
    const pullRequest = await buildUntilPullRequest(world, taskId);
    // The pull request says what was not checked, in its "Test setup" section.
    expect(pullRequest.draft.body).toMatch(/The project's setup did not finish \(setup step 1 exited 1\)/);
    expect(pullRequest.draft.body).toContain("Test setup");
    // The task carries the one-line notice.
    const view = (await world.maya("GET", `/v1/dev/tasks/${taskId}`)).body.task as { setupRecheck?: string; workflow: { stage: string } };
    expect(view.setupRecheck).toBe("Setup did not finish; work continues.");
    expect((view as { environment?: unknown }).environment, "the task shows the Environment revision it ran").toEqual([{ repo: "demo", state: "set_up", revision: 1 }]);
    expect(view.workflow.stage).toBe("WAIT_FOR_MERGE");
    world.proof.assertAllCore();
  }, 240_000);

  it("a project with no saved Environment runs a task with nothing installed, the old lists it still carries are not run, and the pull request says no setup is saved", async () => {
    world = await createJourneyWorld({ definition: OLD_LISTS });
    const taskId = await startTask(world);
    const { payload, manifest } = await world.prepare(taskId, { runOnWorker: true });
    expect(payload, "the worker is sent no setup step and no test command").toMatchObject({ project: { setup: [], readiness: [] } });
    expect(manifest?.setupOutcome, "nothing ran, so nothing failed").toEqual({ setup: "ok" });
    expect(manifest?.complete).toBe(true);
    await planUntilCard(world, taskId, { prepared: true });
    await world.approvePlan(taskId);
    const pullRequest = await buildUntilPullRequest(world, taskId);
    expect(pullRequest.draft.body).toContain("No setup is saved for demo, so nothing was installed there before this work started.");
    const view = (await world.maya("GET", `/v1/dev/tasks/${taskId}`)).body.task as { environment?: unknown; workflow: { stage: string } };
    expect(view.environment).toEqual([{ repo: "demo", state: "not_set_up" }]);
    expect(view.workflow.stage).toBe("WAIT_FOR_MERGE");
    world.proof.assertAllCore();
  }, 240_000);

  it("a saved Environment made for another repository address is not used: the task starts, the pull request says so, and the setup check says it could not use it", async () => {
    world = await createJourneyWorld({ definition: BROKEN, members: true });
    const flow = world.harness.runtime.flow.deps;
    await flow.store.put({ item: { ...projectMetaKey(flow.companyId, "payments"), entityType: "PROJECT_META", companyId: flow.companyId, project: "payments", incarnationRevision: 1, status: "active" } });
    // Saved while the repository was at another address (it was removed and added again under the same name).
    await saveEnvironment({ store: flow.store, now: () => Date.now() }, {
      orgId: flow.companyId, project: "payments", repository: { ...REPOSITORY, url: "https://github.com/example/old-demo.git" }, by: "ada",
      body: { expectedRevision: 0, install: [{ text: "false" }], checks: [] },
    });
    const taskId = await startTask(world);
    const { payload, manifest } = await world.prepare(taskId, { runOnWorker: true });
    expect(payload, "the old repository's commands are not sent").toMatchObject({ project: { setup: [], readiness: [] } });
    expect(manifest?.complete).toBe(true);
    await planUntilCard(world, taskId, { prepared: true });
    await world.approvePlan(taskId);
    const pullRequest = await buildUntilPullRequest(world, taskId);
    expect(pullRequest.draft.body).toContain("The saved setup for demo was made for another repository address, so nothing was installed there before this work started.");
    expect(((await world.maya("GET", `/v1/dev/tasks/${taskId}`)).body.task as { environment?: unknown }).environment).toEqual([{ repo: "demo", state: "address_changed" }]);
    // The setup check does not run on a setup it cannot use.
    const admin = world.addWebPerson({ name: "Ada Admin", subject: "ada", role: "admin", grant: "administrator" });
    const started = await admin.ask("POST", "/v1/app/projects/payments/setup-check", { requestId: randomUUID() });
    expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
    await world.harness.runtime.flow.dispatchOnce({ maxMessages: 10 });
    const read = await admin.ask("GET", "/v1/app/projects/payments/setup-check");
    expect(read.body).toMatchObject({ status: "failed", failedStep: "setup: The saved setup for demo could not be used, so the setup was not checked." });
    world.proof.assertAllCore({ callbacks: false });
  }, 360_000);

  it("a project whose saved Environment holds more than a task can run still starts and reaches a pull request, which names what was left out", async () => {
    world = await createJourneyWorld({ definition: BROKEN });
    const flow = world.harness.runtime.flow.deps;
    // Written directly: a save refuses this; it stands for a record saved before a limit.
    const body = { repo: "demo", repoUrl: REPOSITORY.url, install: [{ text: "true", source: { kind: "person" as const } }], checks: Array.from({ length: 40 }, (_, index) => ({ id: `c${index}`, label: `Check ${index}`, text: "true", source: { kind: "person" as const } })) };
    const digest = environmentDigest(body);
    await flow.store.put({ item: { ...environmentRevisionKey(flow.companyId, "payments", "demo", 1), entityType: "ENV_REVISION", ...body, revision: 1, parent: 0, digest, savedAt: "2026-11-29T00:00:00.000Z", savedBy: { kind: "person", id: "p" }, via: "person" } });
    await flow.store.put({ item: { ...environmentCurrentKey(flow.companyId, "payments", "demo"), entityType: "ENV_CURRENT", repo: "demo", revision: 1, digest } });
    const taskId = await startTask(world);
    const { payload } = await world.prepare(taskId, { runOnWorker: true });
    expect(payload, "the repository that does not fit is left out whole").toMatchObject({ project: { setup: [], readiness: [] } });
    await planUntilCard(world, taskId, { prepared: true });
    await world.approvePlan(taskId);
    const pullRequest = await buildUntilPullRequest(world, taskId);
    expect(pullRequest.draft.body).toContain("The saved setup for demo was left out because the project's saved setups together hold more than a task can run");
    world.proof.assertAllCore();
  }, 240_000);
});
