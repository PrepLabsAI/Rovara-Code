// A task stuck at its checks, through the broker and a hosted worker as one chain: "Run the checks again" stops with what is wrong, "Retry coding" is offered and taken, the coding run saves the files and checks them.
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKFLOW_BLOCK_REASONS, createCandidateManifest, type TaskActionId, type WorkerInvocation } from "@agentx/contracts";
import { taskPointerKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { TASK_ACTION_ENTRIES } from "../../packages/broker/src/core/task-actions/entries.js";
import type { DockerCli } from "../../packages/worker/src/docker-cli.js";
import { createDefaultPiSessionAdapter } from "../../packages/worker/src/pi-session.js";
import { runTaskInvocation } from "../../packages/worker/src/run-task.js";
import { commitCandidateWorktree, readCandidateRepositories } from "../../packages/worker/src/verification/candidate.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { createFixtureDirectory } from "../fixtures/index.js";
import { FAUX_MODEL, fauxModelRuntime } from "../support/faux-model.js";
import { COMPANY } from "../support/task-flow-harness.js";
import { TASK_ID, blockedReview, operationsOf, seed, taskOf } from "../support/task-actions-world.js";

const git = (repository: string, ...args: string[]) => execFileSync("git", ["-C", repository, "-c", "user.name=AgentX Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
const TEST_FILE = "test/notes.test.js";
const docker: DockerCli = { run: async (args) => (args[0] === "network" && args[1] === "inspect" ? { exitCode: 1, stdout: "", stderr: "" } : { exitCode: 0, stdout: "", stderr: "" }) };
const runners: CheckRunners = { runAgentCommand: async () => ({ exitCode: 0, timedOut: false, output: "passed\n" }), runProjectCommand: async () => ({ exitCode: 0, timedOut: false, stdout: "ok\n", stderr: "" }) };

/** The workspace as it was left: HEAD is Rovara's snapshot, the index holds the base's version of a test, and the file was edited again. */
async function stuckWorkspace() {
  const rootPath = await createFixtureDirectory("agentx-chain-");
  const repository = join(rootPath, "repo/demo");
  const put = async (path: string, text: string) => { await mkdir(join(rootPath, path, ".."), { recursive: true }); await writeFile(join(rootPath, path), text); };
  await put(`repo/demo/${TEST_FILE}`, "original\n");
  git(repository, "init", "-q");
  git(repository, "add", "--all");
  git(repository, "commit", "-qm", "existing test");
  const base = git(repository, "rev-parse", "HEAD");
  const input = { repositoryId: "demo", directory: repository, baseCommitSha: base };
  await put(`repo/demo/${TEST_FILE}`, "weakened\n");
  await commitCandidateWorktree([input]);
  git(repository, "checkout", base, "--", TEST_FILE);
  await put(`repo/demo/${TEST_FILE}`, "original\nadded\n");
  const at = new Date().toISOString();
  await put(".agentx/preparation-manifest.json", JSON.stringify({
    schemaVersion: 2, projectName: "payments", projectRevision: 1, completedSetupSteps: [], readinessResults: [], readinessCommandKeys: [], creationIdentity: "fixture", arch: process.arch, complete: true, updatedAt: at,
    repositories: [{ name: "demo", path: "repo/demo", defaultBranch: "main", resolvedCommit: base, resolvedAt: at, completedAt: at }],
  }));
  return { rootPath, repository, base, candidate: createCandidateManifest(await readCandidateRepositories([input])) };
}

describe("a task stuck at its checks on files that are not saved", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is recovered by Run the checks again, then Retry coding", async () => {
    vi.stubEnv("AGENTX_RUNTIME", "ec2");
    const { rootPath, repository, base, candidate } = await stuckWorkspace();
    const { h, caller } = await seed({ workflow: blockedReview({ stage: "VERIFY", blockReason: WORKFLOW_BLOCK_REASONS.checkRunnerFailed, candidate, verification: undefined, reviews: [], reviewBase: [{ repositoryId: "demo", baseCommitSha: base }] }, []),
      harness: { machines: { features: ["task.workflowMode", "task.structuredPlans", "task.readiness", "task.workflowBase"] } } });

    // What a task's start leaves and the seed does not: the pointer from the workspace to its task, by which a run's end finds the task.
    const workspaceId = (await taskOf(h)).workspaceId;
    await h.store.put({ item: { ...taskPointerKey(COMPANY, workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId: TASK_ID, developerId: "local-owner" } });
    const offered = async (id: TaskActionId) => TASK_ACTION_ENTRIES.find((entry) => entry.id === id)!.when({ deps: h.deps, options: {} }, await taskOf(h), caller);
    const press = async (id: TaskActionId, requestId: string) => {
      const entry = TASK_ACTION_ENTRIES.find((candidateEntry) => candidateEntry.id === id)!;
      const binding = await offered(id);
      expect(binding, `${id} is offered`).toBeDefined();
      await entry.perform({ deps: h.deps, env: { deps: h.deps, options: {} }, caller, task: await taskOf(h), requestId, values: {}, binding } as never);
    };
    const done = new Set<string>();
    const drain = async () => { for (let round = 0; round < 6; round += 1) { await h.flow.dispatchOnce({ maxMessages: 10 }); h.clock.advance(70); } };
    /** The broker's newest run, run by the real worker, its end reported back to the broker. */
    const work = async (mode: "CHECKS" | "IMPLEMENT") => {
      await drain();
      const operation = (await operationsOf(h)).find((candidateRun) => candidateRun.workflowMode === mode && !done.has(candidateRun.id))!;
      expect(operation, `a ${mode} run was started`).toBeDefined();
      done.add(operation.id);
      const { modelRuntime, faux } = await fauxModelRuntime();
      faux.setResponses([fauxAssistantMessage("Nothing more to do.\nRovara result: done")]);
      const invocation = { protocolVersion: 1, kind: "task", operationId: operation.id, workspaceId: operation.workspaceId, fence: operation.fence, projectRevision: 1, callbackCapability: "c".repeat(64), payload: operation.dispatch.payload } as Extract<WorkerInvocation, { kind: "task" }>;
      const end = await runTaskInvocation(invocation, {
        rootPath, model: FAUX_MODEL, piAdapter: createDefaultPiSessionAdapter({ modelRuntime: async () => ({ runtime: modelRuntime, model: FAUX_MODEL }) }),
        taskShell: { kind: "sandbox", docker, image: `image@sha256:${"a".repeat(64)}` }, ...(mode === "CHECKS" ? {} : { checkRunners: runners }),
        stopBeforeReading: { stopWorkspaceProcesses: async () => ({ stopped: 0 }), sweepWorkspaceContainers: async () => ({ removed: 0 }) },
        eventSink: async () => undefined, artifactSink: async () => undefined,
      }).then((result) => ({ status: "SUCCEEDED" as const, outcome: { kind: "built" as const, result } }), (failure: unknown) => ({ status: "FAILED" as const, error: String(failure) }));
      // No diff is uploaded here, so the broker is a bare test host with no diff reader for the result (the login-bypass gate holds a diff it cannot read).
      const artifacts = h.deps.artifacts;
      Object.assign(h.deps, { artifacts: undefined });
      await h.flow.recordResult({ workspaceId: operation.workspaceId, operationId: operation.id, fence: operation.fence, ...end });
      Object.assign(h.deps, { artifacts });
    };

    await press("step.retry", "11111111-1111-4111-8111-000000000001");
    await work("CHECKS");

    expect((await taskOf(h)).workflow).toMatchObject({ stage: "VERIFY", state: "BLOCKED", blockReason: WORKFLOW_BLOCK_REASONS.filesNotSaved });
    expect(await offered("step.retry")).toBeUndefined();
    expect(TASK_ACTION_ENTRIES.find((entry) => entry.id === "work.send-back")!.label(await taskOf(h))).toBe("Retry coding");

    await press("work.send-back", "11111111-1111-4111-8111-000000000002");
    await work("IMPLEMENT");

    const head = git(repository, "rev-parse", "HEAD");
    const workflow = (await taskOf(h)).workflow!;
    // Saved and checked: the task is at its reviews.
    expect(workflow.stage).toBe("REVIEW");
    expect(workflow.blockReason).toBeUndefined();
    expect(workflow.verification?.results.map((result) => result.status)).toEqual(["PASS"]);
    expect(workflow.candidate?.repositories).toMatchObject([{ commitSha: head }]);
    expect(git(repository, "show", `HEAD:${TEST_FILE}`)).toBe("original\nadded");
    expect(git(repository, "status", "--porcelain")).toBe("");
  });
});
