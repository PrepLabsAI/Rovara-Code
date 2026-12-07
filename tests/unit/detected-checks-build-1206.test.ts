// G1206: a build whose task selected no check and whose builder ran no replayable test runs the test command Rovara detected, and the result is recorded as a check of the task (through `recordBuilt`), not as "review only".
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { change, createCandidateManifest, parseCommandLine, workflowSelectedChecks } from "@agentx/contracts";
import { WORKER_INVOCATION_FEATURES, projectMetaKey } from "@agentx/contracts";
import { FakeCodeHost } from "../../packages/broker/src/plugins/fake/code-host.js";
import { FakeHostModel } from "../../packages/broker/src/plugins/fake/model.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { detectedChecksFor } from "../../packages/broker/src/core/build-step/detected-checks.js";
import { createHarness, definition, newRequestId } from "../support/task-flow-harness.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";

const detected = parseCommandLine("cd packages/core && pnpm test", "repo/demo", 600);

async function fixture(policy: Record<string, unknown>, payload: Record<string, unknown>) {
  const h = createHarness(); await h.registerProject();
  const start = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add truncateText", workflow: true, workflowPath: "QUICK" });
  const task = (await readTask(h.deps, start.task.taskId))!;
  const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
  const revision = task.workflow!.revision + 1;
  task.workflow = { ...task.workflow!, revision, stage: "IMPLEMENT", state: "RUNNING", reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }], checkPolicy: policy } as never;
  await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(task.workflow))] });
  const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
  const operation = { ...workspace, sk: `OPERATION#${randomUUID()}`, id: randomUUID(), entityType: "OPERATION", kind: "task", workflowMode: "IMPLEMENT", workflowRevision: revision,
    companyId: h.deps.companyId, workspaceId: task.workspaceId, dispatch: { kind: "task", projectRevision: 1, payload } } as unknown as OperationRecord;
  const report = (source: string, checks: unknown[]) => ({ status: "verified", source, preambleVersion: "v1", preambleSha256: "a".repeat(64), extraTry: "not_needed", agentClaim: "none", checks });
  const ended = (checks: unknown) => ({ status: "SUCCEEDED" as const, outcome: { kind: "built" as const, result: { checks, workflowCandidateRepositories: candidate.repositories, workflowCheckCandidateRepositories: candidate.repositories } } });
  return { ...h, task, operation, report, ended };
}
const entry = { id: "readiness:0", label: "cd packages/core && pnpm test", source: "project", before: "passed", after: "passed", class: "passing", output: " Test Files  1 passed (1)\n      Tests  5 passed (5)\n", durationMs: 5 };
const lost = { required: [], optional: [], proposed: [], selectedOptionalIds: [], proposalNote: "Rovara could not read the proposed checks" };

describe("a build that ran the detected test command (G1206)", () => {
  it("records it as a check of the task: the policy holds it and the verification has its result, so the task is not review only", async () => {
    const h = await fixture(lost, { detectedChecks: [detected] });
    await recordBuilt(h.deps, h.task, h.operation, h.ended(h.report("project", [entry])));
    const workflow = (await readTask(h.deps, h.task.taskId))!.workflow!;
    expect(workflowSelectedChecks(workflow.checkPolicy).map((check) => check.id)).toEqual(["detected-1"]);
    expect(workflow.verification).toMatchObject({ results: [{ checkId: "detected-1", status: "PASS" }] });
    expect(workflow.verification?.reviewOnly).toBeUndefined();
    expect(workflow.stage).not.toBe("IMPLEMENT");
  });

  it("a worker that ran only the builder's own commands (or none) leaves the task as it was: review only", async () => {
    const h = await fixture(lost, { detectedChecks: [detected] });
    await recordBuilt(h.deps, h.task, h.operation, h.ended({ ...h.report("none", []), status: "not_verified", notVerifiedReason: "no_checks" }));
    const workflow = (await readTask(h.deps, h.task.taskId))!.workflow!;
    expect(workflow.checkPolicy?.proposed).toEqual([]);
    expect(workflow.verification).toMatchObject({ reviewOnly: true, results: [] });
  });

  it("a plan that said no check applies is never given one", async () => {
    const h = await fixture({ ...lost, proposalNote: undefined, noneReason: "Only the README changes" }, { detectedChecks: [detected] });
    await recordBuilt(h.deps, h.task, h.operation, h.ended(h.report("project", [entry])));
    const workflow = (await readTask(h.deps, h.task.taskId))!.workflow!;
    expect(workflow.checkPolicy?.proposed).toEqual([]);
  });
});

describe("a later round or a retry that runs the detected check as a selected check (G1206 review: the same tests-ran guard)", () => {
  const recorded = { ...lost, proposed: [{ id: "detected-1", label: "Detected test: cd packages/core && pnpm test", command: detected, kind: "test" }] };
  const noTests = { ...entry, output: "No tests found, exiting with code 0\n" };

  it.each(["IMPLEMENT", "CHECKS"] as const)("%s: a pass whose output shows no test ran is never recorded as a pass; one that shows tests ran is", async (mode) => {
    for (const [output, status] of [[noTests, "UNKNOWN"], [entry, "PASS"]] as const) {
      // The policy already holds the detected check (an earlier build ran it), so this round is sent it as `readiness`, with no `detectedChecks` and so no worker-side guard.
      const h = await fixture(recorded, { readiness: [detected] });
      if (mode === "CHECKS") {
        const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
        h.task.workflow = { ...h.task.workflow!, stage: "VERIFY", candidate } as never;
        await h.store.update({ key: taskKey(h.task.taskId), ops: [change.set("workflow", toDocument(h.task.workflow))] });
        (h.operation as { workflowMode: string }).workflowMode = "CHECKS";
      }
      await recordBuilt(h.deps, h.task, h.operation, h.ended(h.report("project", [output])));
      const workflow = (await readTask(h.deps, h.task.taskId))!.workflow!;
      expect(workflow.verification).toMatchObject({ results: [{ checkId: "detected-1", status }] });
      if (status === "UNKNOWN") expect(workflow.stage === "REVIEW" && workflow.state !== "BLOCKED").toBe(false);
    }
  });

  it("a check the plan or the project selected keeps its pass from the exit code alone, as before", () => {
    const check = { id: "proposed-1", command: detected };
    expect(verificationResultsOf([check], [noTests as never], new Set(["proposed-1"]), new Set(), new Set())).toEqual([{ checkId: "proposed-1", status: "PASS" }]);
    expect(verificationResultsOf([{ ...check, id: "detected-1" }], [noTests as never], new Set(["detected-1"]), new Set(), new Set(["detected-1"]))).toEqual([{ checkId: "detected-1", status: "UNKNOWN" }]);
    expect(verificationResultsOf([{ ...check, id: "detected-1" }], [{ ...noTests, output: "" } as never], new Set(["detected-1"]), new Set(), new Set(["detected-1"]))).toEqual([{ checkId: "detected-1", status: "UNKNOWN" }]);
  });
});

describe("the broker sends the scan's test command to a build that would otherwise run none (G1206: the scan knew `pnpm test`)", () => {
  const URL = "https://examplehost.test/acme/app";
  const FILES = {
    "README.md": "readme", "package.json": JSON.stringify({ private: true, scripts: { test: "vitest run" } }), "pnpm-lock.yaml": "lock", "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
    "packages/core/package.json": JSON.stringify({ name: "core", scripts: { test: "vitest run" } }),
  };

  async function world(files: Record<string, string>) {
    const h = createHarness({ understandFirst: false, machines: { startingChecks: 0, features: WORKER_INVOCATION_FEATURES } });
    await h.registerProject({ ...definition, name: "payments", repositories: [{ ...definition.repositories[0]!, url: URL, host: { kind: "fake" } }] });
    await h.store.put({ item: { ...projectMetaKey(h.deps.companyId, "payments"), entityType: "PROJECT_META" } });
    const registry = createAdapterRegistry();
    registry.register("code-host", "fake", new FakeCodeHost(new FakeHostModel({ url: URL, id: "1", fullName: "acme/app", initialFiles: files })));
    h.deps.codeHosts = registry;
    const start = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add truncateText", workflow: true, workflowPath: "QUICK" });
    const task = (await readTask(h.deps, start.task.taskId))!;
    return { h, task };
  }

  it("a task with no selected check is sent the top-level test command, in its repository, with a plan check's timeout", async () => {
    const { h, task } = await world(FILES);
    const workflow = { ...task.workflow!, checkPolicy: lost } as never;
    const sent = await detectedChecksFor(h.deps, task, workflow);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ executable: "pnpm", args: ["test"], timeoutSeconds: 600 });
    expect(sent[0]!.cwd).toMatch(/^repo\//u);
  });

  it("nothing is sent when a check is selected, the plan said none applies, or the repository has no test script", async () => {
    const { h, task } = await world(FILES);
    expect(await detectedChecksFor(h.deps, task, { ...task.workflow!, checkPolicy: { ...lost, noneReason: "README only" } })).toEqual([]);
    expect(await detectedChecksFor(h.deps, task, { ...task.workflow!, checkPolicy: { ...lost, required: [{ id: "required-1", label: "Tests", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 60 } }] } })).toEqual([]);
    const bare = await world({ "README.md": "readme", "package.json": JSON.stringify({ private: true, scripts: { lint: "eslint ." } }), "pnpm-lock.yaml": "lock" });
    expect(await detectedChecksFor(bare.h.deps, bare.task, { ...bare.task.workflow!, checkPolicy: lost })).toEqual([]);
  });

  it("a root that holds no code host (the dispatcher) is sent the last scan the task's start remembered", async () => {
    const { h, task } = await world(FILES);
    const workflow = { ...task.workflow!, checkPolicy: lost } as never;
    expect(await detectedChecksFor(h.deps, task, workflow)).toHaveLength(1);
    delete h.deps.codeHosts;
    const sent = await detectedChecksFor(h.deps, task, workflow);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ executable: "pnpm", args: ["test"] });
  });
});
