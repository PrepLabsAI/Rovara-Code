// Owner, 2026-12-06: Rovara never refuses or blocks a task because of project setup. A task always starts; with no saved setup its own preparation runs the install lines Rovara detects (corepack first for pnpm or yarn), best
// effort; a check that could not run (a program or a secret that is missing) and a check that already failed on the unchanged code do not stop it, and each says so; a check the change itself broke still does.
import { describe, expect, it } from "vitest";
import {
  PREPARE_BEST_EFFORT_FEATURE, WORKER_INVOCATION_FEATURES, formatCommandLine, createCandidateManifest, createWorkflowSnapshot, projectMetaKey, recordWorkflowVerification, sendBackProblems, workflowCheckResultCleared, workflowSendBackOffered, type CheckEntry, type WorkflowSnapshot,
} from "@agentx/contracts";
import { FakeCodeHost } from "../../packages/broker/src/plugins/fake/code-host.js";
import { FakeHostModel } from "../../packages/broker/src/plugins/fake/model.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { couldNotRunReason } from "../../packages/broker/src/core/build-step/couldnt-run.js";
import { ENABLE_PACKAGE_MANAGER_LINE, stepsOfInstallLines } from "../../packages/broker/src/core/environment/detected-install.js";
import { setupOutcomeNotice } from "../../packages/broker/src/core/prepare/outcome.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { prVerdictOf, type PrVerdictInput } from "@agentx/contracts";
import { reasonOf, rowStateOf } from "../../packages/broker/src/core/task-view/checks.js";
import { environmentListLines } from "../../packages/broker/src/core/proof/pull-request-layout.js";
import { createHarness, definition, newRequestId } from "../support/task-flow-harness.js";

const HOST_URL = "https://examplehost.test/acme/app";
const PNPM_MONOREPO: Record<string, string> = { "README.md": "readme", "package.json": "{\"private\":true}", "pnpm-lock.yaml": "lock", "pnpm-workspace.yaml": "packages:\n  - packages/*\n", "packages/a/package.json": "{\"name\":\"a\"}" };

async function pnpmWorld(files: Record<string, string> = PNPM_MONOREPO) {
  const features = WORKER_INVOCATION_FEATURES;
  expect(features).toContain(PREPARE_BEST_EFFORT_FEATURE);
  const h = createHarness({ understandFirst: false, machines: { startingChecks: 0, features } });
  await h.registerProject({ ...definition, name: "payments", repositories: [{ ...definition.repositories[0]!, url: HOST_URL, host: { kind: "fake" } }] });
  await h.store.put({ item: { ...projectMetaKey(h.deps.companyId, "payments"), entityType: "PROJECT_META" } });
  const host = new FakeCodeHost(new FakeHostModel({ url: HOST_URL, id: "1", fullName: "acme/app", initialFiles: files }));
  const registry = createAdapterRegistry();
  registry.register("code-host", "fake", host);
  h.deps.codeHosts = registry;
  const start = () => h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add a line to the README", workflow: true, workflowPath: "QUICK" });
  return { h, start };
}

describe("B6: a pnpm monorepo with no saved setup", () => {
  it("starts, and its own preparation enables pnpm through corepack and installs, best effort", async () => {
    const { h, start } = await pnpmWorld();
    const started = await start();
    expect(started.task.taskId).toBeDefined();
    await h.flow.dispatchOnce({ maxMessages: 10 });
    const workspace = (await readWorkspace(h.deps, started.task.workspaceId))!;
    const operation = (await workspaceOperations(h.deps, started.task.workspaceId)).find((entry) => entry.kind === "prepare")!;
    const job = h.machines.delivered(workspace.machine!.machineId).find((entry) => entry.operationId === operation.id) as { payload?: { setupMode?: string; project?: { setup?: Array<{ executable: string; args: string[]; cwd: string }> } } } | undefined;
    expect(job?.payload?.setupMode).toBe("best_effort");
    const lines = (job?.payload?.project?.setup ?? []).map((step) => formatCommandLine(step as never));
    expect(lines).toEqual([ENABLE_PACKAGE_MANAGER_LINE, "pnpm install --frozen-lockfile"]);
    expect((job?.payload?.project?.setup ?? []).every((step) => step.cwd === "repo/demo")).toBe(true);
  });

  it("an install that fails is recorded, never a failed task", async () => {
    const { h, start } = await pnpmWorld();
    const started = await start();
    await h.flow.dispatchOnce({ maxMessages: 10 });
    const workspace = (await readWorkspace(h.deps, started.task.workspaceId))!;
    const operation = (await workspaceOperations(h.deps, started.task.workspaceId)).find((entry) => entry.kind === "prepare")!;
    await h.flow.recordResult({ workspaceId: started.task.workspaceId, operationId: operation.id, fence: workspace.fence, status: "SUCCEEDED", outcome: { kind: "prepared", setup: { setup: "failed", readinessSkipped: true, failed: [{ stage: "setup", index: 1, reason: "exited", exitCode: 127 }] } } });
    const task = (await readTask(h.deps, started.task.taskId))!;
    expect(task.workflow?.state).not.toBe("BLOCKED");
    expect(task.closedAt).toBeUndefined();
    expect(setupOutcomeNotice(task)).toBeDefined();
  });

  it("a repository with nothing to install adds no step, and a code host that cannot be asked adds none either", async () => {
    const { h, start } = await pnpmWorld({ "README.md": "readme" });
    const started = await start();
    await h.flow.dispatchOnce({ maxMessages: 10 });
    const workspace = (await readWorkspace(h.deps, started.task.workspaceId))!;
    const operation = (await workspaceOperations(h.deps, started.task.workspaceId)).find((entry) => entry.kind === "prepare")!;
    const job = h.machines.delivered(workspace.machine!.machineId).find((entry) => entry.operationId === operation.id) as { payload?: { project?: { setup?: unknown[] } } } | undefined;
    expect(job?.payload?.project?.setup ?? []).toEqual([]);
  });

  it("only a pnpm or yarn line gets the package manager enabled first", () => {
    expect(stepsOfInstallLines(["npm ci"], "repo/demo")).toHaveLength(1);
    expect(stepsOfInstallLines(["cd web && yarn install --frozen-lockfile"], "repo/demo").map((step) => step.args.at(-1))).toEqual([ENABLE_PACKAGE_MANAGER_LINE, "cd web && yarn install --frozen-lockfile"]);
    expect(stepsOfInstallLines([], "repo/demo")).toEqual([]);
  });
});

const entry = (patch: Partial<CheckEntry>): CheckEntry => ({ id: "readiness:0", label: "Tests", source: "project", before: "unknown", after: "failed", class: "failing_no_before", output: "", durationMs: 1, exitCode: 1, ...patch });
const selected = [{ id: "unit", command: { executable: "bash", args: ["-e", "-o", "pipefail", "-c", "pnpm test"], cwd: "." } }];

describe("what a check result says", () => {
  it("exit 127 (pnpm not found) is a command that could not run: cleared, with the program named", () => {
    const [result] = verificationResultsOf(selected, [entry({ exitCode: 127, output: "bash: line 1: pnpm: command not found" })]);
    expect(result).toMatchObject({ status: "FAILED", broken: true, reason: "pnpm isn't installed" });
    expect(workflowCheckResultCleared(result!)).toBe(true);
  });

  it("a check that names a missing secret, and failed on the unchanged code too, could not run: cleared, with the secret named", () => {
    const [result] = verificationResultsOf(selected, [entry({ before: "failed", class: "already_failing", exitCode: 1, output: "Error: Project secret E2E_DUMMY_API_TOKEN is missing" })]);
    expect(result).toMatchObject({ status: "FAILED", broken: true, reason: "needs secret E2E_DUMMY_API_TOKEN" });
    expect(workflowCheckResultCleared(result!)).toBe(true);
    expect(couldNotRunReason({ exitCode: 1, couldNotRun: false, output: "STRIPE_TEST_KEY is not set" })).toBe("needs secret STRIPE_TEST_KEY");
  });

  it("a check that already failed on the unchanged code is cleared and says so; a failure of the change is not", () => {
    const [already] = verificationResultsOf(selected, [entry({ before: "failed", class: "already_failing", output: "1 failed" })]);
    expect(already).toMatchObject({ status: "FAILED", alreadyFailing: true });
    expect(workflowCheckResultCleared(already!)).toBe(true);
    const [regression] = verificationResultsOf(selected, [entry({ before: "passed", class: "regression", output: "1 failed" })]);
    // A failure of the change keeps the last lines of its output (2.4), so the coder it is sent back to is told what went wrong.
    expect(regression).toMatchObject({ checkId: "unit", status: "FAILED" });
    expect(workflowCheckResultCleared(regression!)).toBe(false);
    const [unknownCause] = verificationResultsOf(selected, [entry({ output: "1 failed" })]);
    expect(workflowCheckResultCleared(unknownCause!)).toBe(false);
  });

  it("a check the plan proposed to prove the new behaviour is never excused as already failing", () => {
    const [proposed] = verificationResultsOf(selected, [entry({ before: "failed", class: "already_failing", output: "no health.txt" })], new Set(["unit"]));
    expect(proposed).toEqual({ checkId: "unit", status: "FAILED" });
    expect(workflowCheckResultCleared(proposed!)).toBe(false);
  });

  it("a process that never started is still tried again, and a result that did not run for want of time still stops the task", () => {
    const [never] = verificationResultsOf(selected, [entry({ exitCode: null, output: "spawn bash EAGAIN" })]);
    expect(never).toMatchObject({ neverStarted: true });
    expect(workflowCheckResultCleared(never!)).toBe(false);
    expect(workflowCheckResultCleared({ status: "UNKNOWN" })).toBe(false);
  });
});

function verifying(): { workflow: WorkflowSnapshot; candidate: ReturnType<typeof createCandidateManifest> } {
  const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "2".repeat(40), baseCommitSha: "3".repeat(40) }]);
  const base = createWorkflowSnapshot({ taskId: "11111111-1111-4111-8111-111111111111", ownerId: "a".repeat(64), now: "2026-12-06T12:00:00.000Z" });
  return { workflow: { ...base, stage: "VERIFY", state: "BLOCKED" }, candidate };
}
const record = (results: Array<Record<string, unknown>>) => {
  const { workflow, candidate } = verifying();
  return recordWorkflowVerification(workflow, { candidate, checks: { candidateDigest: candidate.digest, producer: "w", environmentId: "e", recordedAt: "2026-12-06T12:01:00.000Z", results: results as never }, now: "2026-12-06T12:01:00.000Z" });
};

describe("the decision: what stops a task after its checks ran", () => {
  it("couldn't-run and already-failing checks go on to review; a failure of the change, or a mix with one, still stops it", () => {
    expect(record([{ checkId: "unit", status: "FAILED", broken: true, reason: "pnpm isn't installed" }])).toMatchObject({ stage: "REVIEW", state: "WAITING" });
    expect(record([{ checkId: "unit", status: "FAILED", alreadyFailing: true }])).toMatchObject({ stage: "REVIEW", state: "WAITING" });
    expect(record([{ checkId: "unit", status: "FAILED" }])).toMatchObject({ stage: "VERIFY", state: "BLOCKED" });
    expect(record([{ checkId: "unit", status: "FAILED", broken: true }, { checkId: "lint", status: "FAILED" }])).toMatchObject({ stage: "VERIFY", state: "BLOCKED" });
    expect(record([{ checkId: "unit", status: "FAILED", neverStarted: true, broken: true }])).toMatchObject({ stage: "VERIFY", state: "BLOCKED" });
  });
});

describe("what each surface says", () => {
  const withResults = (results: Array<Record<string, unknown>>): WorkflowSnapshot => {
    const { workflow, candidate } = verifying();
    return recordWorkflowVerification(workflow, { candidate, checks: { candidateDigest: candidate.digest, producer: "w", environmentId: "e", recordedAt: "2026-12-06T12:01:00.000Z", results: results as never }, now: "2026-12-06T12:01:00.000Z" });
  };
  const verified = (workflow: WorkflowSnapshot) => ({ kind: "current" as const, at: workflow.verification?.recordedAt });

  it("the task page row says couldn't run, with the program or the secret, and already failing before this change", () => {
    const workflow = withResults([{ checkId: "unit", status: "FAILED", broken: true, reason: "pnpm isn't installed" }, { checkId: "lint", status: "FAILED", broken: true, reason: "needs secret STRIPE_TEST_KEY" }, { checkId: "e2e", status: "FAILED", alreadyFailing: true }]);
    expect(rowStateOf(workflow, verified(workflow), "unit", undefined)).toBe("unverified");
    expect(reasonOf(workflow, verified(workflow), "unit", "unverified")).toBe("couldn't run: pnpm isn't installed");
    expect(reasonOf(workflow, verified(workflow), "lint", "unverified")).toBe("couldn't run: needs secret STRIPE_TEST_KEY");
    expect(rowStateOf(workflow, verified(workflow), "e2e", undefined)).toBe("known_failing");
    expect(reasonOf(workflow, verified(workflow), "e2e", "known_failing")).toBe("already failing before this change");
  });

  it("a failure of the change has no reason and stays failed", () => {
    const workflow = withResults([{ checkId: "unit", status: "FAILED" }]);
    expect(rowStateOf(workflow, verified(workflow), "unit", undefined)).toBe("failed");
    expect(reasonOf(workflow, verified(workflow), "unit", "failed")).toBeUndefined();
  });

  it("the pull request verdict lists the checks that could not run with their reason, and the ones already failing", () => {
    const input = { asOf: "2026-12-06T12:00:00.000Z", testing: { result: "partially_verified" }, checks: [
      { label: "Tests", status: "blocked", reason: "check_command_broken", detail: "pnpm isn't installed" },
      { label: "Lint", status: "known_failing", reason: "known_failing_only" },
    ], requirements: [], dependencies: [], testedIn: "sandbox", changed: { source: "host", files: 1, added: 1, removed: 0, complete: true, testsAdded: 0, codeChanged: true }, risk: { level: "low", reasons: [], judged: true },
    reviews: { code: "passed", security: "passed", accepted: [], partialDiff: false, sameModel: false }, secondReview: { state: "agreed" } } as unknown as PrVerdictInput;
    const text = JSON.stringify(prVerdictOf(input).items);
    expect(text).toContain("Couldn't run: pnpm isn't installed");
    expect(text).not.toMatch(/was blocked|no verdict/u);
    expect(text).toContain("already failing before this change");
  });
});

describe("a failure of the change is never cleared as could-not-run or already-failing", () => {
  it("a command that failed with 127 or a missing-secret line, but PASSED on the unchanged code, is the change's own failure (it deleted the script, or broke the config)", () => {
    for (const output of ["bash: scripts/test.sh: command not found", "bash: line 1: vitest: command not found", "Error: API_KEY is not set"]) {
      const [result] = verificationResultsOf(selected, [entry({ before: "passed", class: "regression", exitCode: output.includes("API_KEY") ? 1 : 127, output })]);
      expect(result).toMatchObject({ checkId: "unit", status: "FAILED" });
      expect(workflowCheckResultCleared(result!)).toBe(false);
    }
    const [spawned] = verificationResultsOf(selected, [entry({ before: "passed", class: "regression", exitCode: null, output: "spawn bash ENOENT" })]);
    expect(workflowCheckResultCleared(spawned!)).toBe(false);
  });

  it("with no measured before, a script path inside the repository that is not found (the change may have removed it) stays a failure; a plain tool name is cleared", () => {
    const [path] = verificationResultsOf(selected, [entry({ exitCode: 127, output: "bash: ./scripts/test.sh: not found" })]);
    expect(workflowCheckResultCleared(path!)).toBe(false);
    const [generic] = verificationResultsOf(selected, [entry({ exitCode: 127, output: "" })]);
    expect(workflowCheckResultCleared(generic!)).toBe(false);
    const [tool] = verificationResultsOf(selected, [entry({ exitCode: 127, output: "bash: line 1: pnpm: command not found" })]);
    expect(workflowCheckResultCleared(tool!)).toBe(true);
  });

  it("with the before measured as failing too, a command that could not run is the environment's and is cleared", () => {
    const [result] = verificationResultsOf(selected, [entry({ before: "failed", class: "already_failing", exitCode: 127, output: "bash: ./scripts/test.sh: not found" })]);
    expect(workflowCheckResultCleared(result!)).toBe(true);
  });

  it("a missing secret with no measured before stays a failure: the change may have made the secret needed (it removed a default)", () => {
    const [result] = verificationResultsOf(selected, [entry({ exitCode: 1, output: "Error: Project secret E2E_DUMMY_API_TOKEN is missing" })]);
    expect(result).toMatchObject({ checkId: "unit", status: "FAILED" });
    expect(workflowCheckResultCleared(result!)).toBe(false);
  });

  it("only a name that reads as an environment variable counts as a missing secret", () => {
    expect(couldNotRunReason({ exitCode: 1, couldNotRun: false, output: "Project secret ABC is missing" })).toBeUndefined();
    expect(couldNotRunReason({ exitCode: 1, couldNotRun: false, output: "Project secret STRIPE_TEST_KEY is missing" })).toBe("needs secret STRIPE_TEST_KEY");
  });

  it("an already-failing result is not offered as a fault to send back, and does not make the auto-fix code-fault; a never-started check keeps its old reading", () => {
    const { workflow, candidate } = verifying();
    const withResult = (result: Record<string, unknown>) => ({ ...workflow, stage: "VERIFY" as const, state: "BLOCKED" as const, candidate, verification: { candidateDigest: candidate.digest, producer: "w", environmentId: "e", recordedAt: "2026-12-06T12:01:00.000Z", results: [result] } }) as unknown as WorkflowSnapshot;
    expect(workflowSendBackOffered(withResult({ checkId: "unit", status: "FAILED", neverStarted: true, broken: true }))).toBe(false);
    expect(sendBackProblems(withResult({ checkId: "unit", status: "FAILED", alreadyFailing: true }), () => "").length).toBe(0);
    expect(sendBackProblems(withResult({ checkId: "unit", status: "FAILED" }), () => "").length).toBe(1);
  });
});

describe("the pull request names what could not run and what was already failing first", () => {
  it("a short Couldn't run list (check and reason) and an Already failing list; nothing when every check ran", () => {
    const lines = environmentListLines([
      { label: "Unit tests", command: "pnpm test", status: "blocked", reason: "check_command_broken", detail: "pnpm isn't installed" },
      { label: "E2E", command: "pnpm e2e", status: "blocked", reason: "check_could_not_start" },
      { label: "Lint", command: "pnpm lint", status: "known_failing", reason: "known_failing_only" },
      { label: "Types", command: "pnpm tsc", status: "passed" },
    ] as never);
    expect(lines).toEqual(["**Couldn't run**", "- Unit tests: pnpm isn't installed", "- E2E: a check could not be started", "", "**Already failing before this change**", "- Lint", ""]);
    expect(environmentListLines([{ label: "Types", command: "pnpm tsc", status: "passed" }] as never)).toEqual([]);
    expect(environmentListLines([{ label: "Types", command: "pnpm tsc", status: "failed", reason: "check_failed" }] as never)).toEqual([]);
  });
});
