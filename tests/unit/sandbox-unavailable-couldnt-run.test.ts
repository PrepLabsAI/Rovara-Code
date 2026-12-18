// Beta 12-18 (X3): Rovara's own task sandbox could not start (RUNTIME_UNAVAILABLE), so no check ran. Rovara still read the checks as "failed", sent the task back to coding with
// nothing to fix, and the card said the build failed. A check Rovara's runtime could not run is "couldn't run": typed by the worker from its own error (never read from output),
// one automatic retry, never a send back to coding, and the card says it could not start and offers Retry.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CheckEntrySchema, WORKFLOW_BLOCK_REASONS, agentXError, autoFixDecision, change, createCandidateManifest, reportStatus, wholeTaskSpendUsd,
  type AutoFixBudget, type CheckEntry, type ProjectCommand,
} from "@agentx/contracts";
import { CheckNotRunError, runChecks, withoutRootError, type CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { RUNTIME_UNAVAILABLE_CHECK_REASON, reportsOnlyUnavailableRuntime, verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { workflowMessage } from "../../packages/broker/src/developer/workflow-messages.js";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";

const SANDBOX_DOWN = "Rovara could not start the task sandbox: docker: Error response from daemon: invalid mount config for type \"bind\": bind source path does not exist: /var/lib/rovara-egress/runs/x/run-y/resolv.conf";
const command: ProjectCommand = { cwd: "repo/demo", executable: "cargo", args: ["test"], timeoutSeconds: 60 };

/** One project check whose command ends as `outcome` says; the unchanged code passed it (so a real failure would be a regression). */
async function roundWith(outcome: () => Promise<never>) {
  const runners: CheckRunners = { runProjectCommand: outcome, runAgentCommand: () => Promise.reject(new Error("unused")) };
  return runChecks({ source: "project", readiness: [command], projectBefore: ["passed"] }, runners, { budgetMs: 60_000, signal: new AbortController().signal });
}

describe("the worker marks a check its own runtime could not run", () => {
  it("a RUNTIME_UNAVAILABLE refusal is not run and typed so (never a failure, never a regression the agent is told to fix)", async () => {
    const round = await roundWith(() => Promise.reject(agentXError("RUNTIME_UNAVAILABLE", SANDBOX_DOWN)));
    const [entry] = round.entries;
    expect(entry).toMatchObject({ after: "not_run", class: "not_rerun", runtimeUnavailable: true });
    expect(entry!.output).toContain("could not start the task sandbox");
    expect(CheckEntrySchema.safeParse(entry).success).toBe(true);
    expect(reportStatus(round.entries)).not.toBe("regression");
  });

  it("any other error keeps its reading: a plain error fails (a regression here), a refused check is not run, and neither carries the mark", async () => {
    const failed = await roundWith(() => Promise.reject(new Error("bash: not found")));
    expect(failed.entries[0]).toMatchObject({ after: "failed", class: "regression" });
    expect(failed.entries[0]).not.toHaveProperty("runtimeUnavailable");
    // Another code of Rovara's own errors, or a look-alike sentence in a plain error, is not the mark: only the typed code is.
    const otherCode = await roundWith(() => Promise.reject(agentXError("CONFIG_INVALID", SANDBOX_DOWN)));
    expect(otherCode.entries[0]).toMatchObject({ after: "failed" });
    expect(otherCode.entries[0]).not.toHaveProperty("runtimeUnavailable");
    const lookalike = await roundWith(() => Promise.reject(new Error(`RUNTIME_UNAVAILABLE: ${SANDBOX_DOWN}`)));
    expect(lookalike.entries[0]).not.toHaveProperty("runtimeUnavailable");
    const refused = await roundWith(() => Promise.reject(new CheckNotRunError("the round could not be made on a clean copy")));
    expect(refused.entries[0]).toMatchObject({ after: "not_run" });
    expect(refused.entries[0]).not.toHaveProperty("runtimeUnavailable");
  });

  it("keeps the mark when the runner rewrites the refusal's words to hide the workspace path (the code travels with the rewrite)", async () => {
    const root = "/mnt/workspace";
    const rewritten = withoutRootError(agentXError("RUNTIME_UNAVAILABLE", `Rovara could not start the task sandbox: bind source path does not exist: ${root}/repo`), root) as Error;
    expect(rewritten.message).not.toContain(root);
    const round = await roundWith(() => Promise.reject(rewritten));
    expect(round.entries[0]).toMatchObject({ after: "not_run", runtimeUnavailable: true });
    // A plain error with the same rewrite gains no mark.
    const plainRewrite = withoutRootError(new Error(`RUNTIME_UNAVAILABLE: in ${root}`), root) as Error;
    const plain = await roundWith(() => Promise.reject(plainRewrite));
    expect(plain.entries[0]).toMatchObject({ after: "failed" });
    expect(plain.entries[0]).not.toHaveProperty("runtimeUnavailable");
  });

  it("the schema takes the mark only as true", () => {
    const base: CheckEntry = { id: "readiness:0", label: "cargo test", source: "project", before: "passed", after: "not_run", class: "not_rerun", output: SANDBOX_DOWN, durationMs: 1 };
    expect(CheckEntrySchema.safeParse({ ...base, runtimeUnavailable: true }).success).toBe(true);
    expect(CheckEntrySchema.safeParse({ ...base, runtimeUnavailable: false }).success).toBe(false);
  });
});

const entry = (over: Partial<CheckEntry> = {}): CheckEntry => ({ id: "readiness:0", label: "cargo test", source: "project", before: "passed", after: "not_run", class: "not_rerun", output: SANDBOX_DOWN, durationMs: 0, ...over });

describe("the broker reads it as couldn't run (never started), with Rovara's reason", () => {
  const check = { id: "required-1", command };

  it("a marked unrun check is FAILED, never started and broken, with the reason; no output tail reaches the coder", () => {
    const [result] = verificationResultsOf([check], [entry({ runtimeUnavailable: true })]);
    expect(result).toEqual({ checkId: "required-1", status: "FAILED", neverStarted: true, broken: true, reason: RUNTIME_UNAVAILABLE_CHECK_REASON });
  });

  it("the same output without the mark is not excused: an unrun check stays unknown, a failed one stays a failure", () => {
    expect(verificationResultsOf([check], [entry()])[0]).toMatchObject({ status: "UNKNOWN" });
    const failed = verificationResultsOf([check], [entry({ after: "failed", class: "regression", exitCode: 1 })])[0]!;
    expect(failed.status).toBe("FAILED");
    expect(failed).not.toHaveProperty("neverStarted");
    // The mark on an entry that ran is not the worker's: it changes nothing.
    expect(verificationResultsOf([check], [entry({ after: "failed", class: "regression", exitCode: 1, runtimeUnavailable: true })])[0]).not.toHaveProperty("neverStarted");
  });

  it("the report is only an unavailable runtime when every entry is unrun and marked", () => {
    expect(reportsOnlyUnavailableRuntime([entry({ runtimeUnavailable: true }), entry({ id: "b", runtimeUnavailable: true })])).toBe(true);
    expect(reportsOnlyUnavailableRuntime([entry({ runtimeUnavailable: true }), entry({ id: "b" })])).toBe(false);
    expect(reportsOnlyUnavailableRuntime([entry({ runtimeUnavailable: true, after: "failed", class: "regression" })])).toBe(false);
    expect(reportsOnlyUnavailableRuntime([])).toBe(false);
  });
});

describe("a build whose checks Rovara's sandbox could not run: one automatic retry, never a send back to coding", () => {
  async function built(checks: CheckEntry[]) {
    const h = createHarness(); await h.registerProject();
    const begun = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add truncate", workflow: true, workflowPath: "QUICK" });
    const task = (await readTask(h.deps, begun.task.taskId))!;
    const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
    const revision = task.workflow!.revision + 1;
    task.workflow = { ...task.workflow!, revision, stage: "IMPLEMENT", state: "RUNNING", reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }],
      checkPolicy: { required: [{ id: "required-1", label: "Tests", command }], optional: [], proposed: [], selectedOptionalIds: [] } } as never;
    await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(task.workflow))] });
    const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
    const operation = { ...workspace, sk: `OPERATION#${randomUUID()}`, id: randomUUID(), entityType: "OPERATION", kind: "task", workflowMode: "IMPLEMENT", workflowRevision: revision,
      companyId: h.deps.companyId, workspaceId: task.workspaceId, dispatch: { kind: "task", projectRevision: 1, payload: { readiness: [command] } } } as unknown as OperationRecord;
    const report = { status: reportStatus(checks), notVerifiedReason: "stopped", source: "project", preambleVersion: "v1", preambleSha256: "a".repeat(64), extraTry: "not_needed", agentClaim: "success", checks };
    await recordBuilt(h.deps, task, operation, { status: "SUCCEEDED", outcome: { kind: "built", result: { checks: report, workflowCandidateRepositories: candidate.repositories, workflowCheckCandidateRepositories: candidate.repositories } } } as never);
    return (await readTask(h.deps, task.taskId))!.workflow!;
  }
  const budget: AutoFixBudget = { enabled: true, dayBudgetHasRoom: true, baselineRequests: 0, spend: { spentUsd: wholeTaskSpendUsd(1), roundEstimateUsd: 1, capUsd: 15 } };

  it("blocks at the checks with the check never started, the autofix answer is RETRY (check-not-started), and the card says it could not start and offers Retry", async () => {
    const workflow = await built([entry({ runtimeUnavailable: true })]);
    expect(workflow).toMatchObject({ state: "BLOCKED", stage: "VERIFY" });
    expect(workflow.blockReason).not.toBe(WORKFLOW_BLOCK_REASONS.checkRunnerFailed);
    expect(workflow.verification?.results).toEqual([{ checkId: "required-1", status: "FAILED", neverStarted: true, broken: true, reason: RUNTIME_UNAVAILABLE_CHECK_REASON }]);
    const decision = autoFixDecision(workflow, {}, budget);
    expect(decision).toEqual({ action: "RETRY", stage: "VERIFY", codes: ["check-not-started"] });
    const card = workflowMessage({ taskId: "t", workflow })!;
    expect(card.text).toContain("couldn't start on the Rovara worker this time");
    expect(card.text).not.toMatch(/didn't pass|failed/u);
    expect(JSON.stringify(card)).toMatch(/[Rr]etry/u);
  });

  it("the same unrun check without the worker's mark still stops the step as a runner failure (nothing excused by words)", async () => {
    const workflow = await built([entry()]);
    expect(workflow).toMatchObject({ state: "BLOCKED", blockReason: WORKFLOW_BLOCK_REASONS.checkRunnerFailed });
  });
});
