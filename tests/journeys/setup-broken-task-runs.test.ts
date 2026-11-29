// journey-gate: setup-broken-task-runs
// W-PREP: a project whose install fails still runs a task, and the pull request says what was not checked. The project's setup is `node -e "process.exit(1)"`. On the real core and the real worker:
// the worker's real `prepareWorkspace` takes the preparation the core delivered (best effort for a task's own start, strict for the setup check), the real setup command fails, and the result goes to the real route.
//   the strict twin  the project's setup check (a person's "check the setup") still ends PREPARATION_FAILED and reads `failed`: the check stays strict; and the start after it is not refused.
//   the journey      the task is started anyway (it was refused with "failed its last check" before), its preparation succeeds with `setupOutcome: failed`, the task reaches the plan, runs to a pull request, and
//                    the pull request's "Test setup" section and the task's one-line notice say the setup did not finish.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { WorkerInvocationSchema, type ProjectDefinition } from "@agentx/contracts";
import { prepareWorkspace } from "../../packages/worker/src/prepare.js";
import { takeCoreInvocation } from "../support/core-browser-journey.js";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { createJourneyWorld, type JourneyWorld } from "./harness/hosted-core.js";
import { buildUntilPullRequest, planUntilCard, startTask } from "./harness/task.js";

let world: JourneyWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

const BROKEN: ProjectDefinition = {
  name: "payments", revision: 1, orchestratorInstructions: "Implement the approved plan.",
  setup: [{ cwd: "repo/demo", executable: "node", args: ["-e", "process.exit(1)"], timeoutSeconds: 60 }],
  readiness: [{ cwd: "repo/demo", executable: "node", args: ["-e", "process.exit(0)"], timeoutSeconds: 60 }],
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};

describe("journey: a project whose install fails still runs a task and the pull request says so", () => {
  it("the setup check of that project stays strict: its preparation fails (PREPARATION_FAILED) and the check reads failed", async () => {
    world = await createJourneyWorld({ definition: BROKEN, members: true });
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
    expect(failure?.message, "the real setup command failed the strict preparation").toMatch(/^setup step 0 \(node -e process\.exit\(1\) in repo\/demo\) exited 1/);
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
    expect(view.workflow.stage).toBe("WAIT_FOR_MERGE");
    world.proof.assertAllCore();
  }, 240_000);
});
