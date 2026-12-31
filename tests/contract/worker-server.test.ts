import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUDGET_EXHAUSTED_FAILURE_MESSAGE, budgetExhaustedWords, type WorkerInvocation } from "@agentx/contracts";
import { ModelBudgetExhaustedError } from "@agentx/model-runtime";
import { inspectContainedRuntimeReadinessForHost } from "@agentx/verifier";
import { OperationJournal, createWorkerServerState, handleWorkerRequest } from "../../packages/worker/src/index.js";
import { WorkerOperationCancelledError } from "../../packages/worker/src/cancel.js";
import { createDefaultProjectSetupExecutor, createReadinessGatedProjectSetupRuntime } from "../../packages/worker/src/project-setup-executor.js";
import { describe, expect, it, vi } from "vitest";

function hasProjectSetupSmokeFeature(body: unknown): boolean {
  if (typeof body !== "object" || body === null || !("invocationFeatures" in body)
    || !Array.isArray(body.invocationFeatures)) return true;
  return body.invocationFeatures.includes("project.setupSmoke");
}

describe("worker HTTP contract", () => {
  it("composes real unavailable Linux readiness with healthy worker service and a refused setup invocation", async () => {
    const readiness = await inspectContainedRuntimeReadinessForHost("linux", "arm64");
    expect(readiness.status).toBe("unavailable");
    if (readiness.status !== "unavailable") return;
    const root = await mkdtemp(join(tmpdir(), "agentx-setup-runtime-gate-"));
    const journal = new OperationJournal(root);
    const runtime = createReadinessGatedProjectSetupRuntime(readiness, () => createDefaultProjectSetupExecutor({
      sourceRoot: "/mnt/workspace",
      evidenceRoot: "/mnt/workspace/.agentx-runtime/evidence",
      controlPlaneUrl: "https://control.example.test",
    }));
    const state = createWorkerServerState(journal, {
      execute: (invocation) => invocation.kind === "project-setup-smoke" ? runtime.execute(invocation) : Promise.resolve(),
      invocationFeatures: runtime.invocationFeatures,
      invocationFeatureDiagnostics: runtime.invocationFeatureDiagnostics,
    });
    const pingResponse = await handleWorkerRequest(new Request("http://worker/ping"), state);
    const pingBody: unknown = await pingResponse.json();
    expect(pingBody).toMatchObject({
      status: "Healthy",
      invocationFeatureDiagnostics: { "project.setupSmoke": readiness },
    });
    expect(hasProjectSetupSmokeFeature(pingBody)).toBe(false);
    const invocation: WorkerInvocation = {
      protocolVersion: 1,
      operationId: randomUUID(),
      workspaceId: randomUUID(),
      fence: 1,
      projectRevision: 1,
      callbackCapability: "setup-capability-".padEnd(32, "x"),
      kind: "project-setup-smoke",
      payload: { domain: "project-setup-source-interface/v1", setupExecutionId: randomUUID(), subjectId: randomUUID(), approvalRevision: 1,
        transportCorrelationId: randomUUID(), executionRef: { key: `project-setup-executions/sha256/${"a".repeat(64)}.json`, sha256: "a".repeat(64), byteLength: 1 } },
    };
    await handleWorkerRequest(invocationRequest(invocation), state);
    await vi.waitFor(async () => expect((await journal.get(invocation.operationId))?.status).toBe("FAILED"));
    expect((await journal.get(invocation.operationId))?.error).toContain(`project.setupSmoke is unavailable: ${readiness.reason}`);
  });

  it("journals before acknowledging and reports HealthyBusy during background execution", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-journal-"));
    const journal = new OperationJournal(root);
    let releaseExecution!: () => void;
    const executionGate = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    let executions = 0;
    const state = createWorkerServerState(journal, {
      execute: async () => {
        executions += 1;
        await executionGate;
      },
    });
    const invocation = taskInvocation();

    const accepted = await handleWorkerRequest(invocationRequest(invocation), state);
    expect(accepted.status).toBe(200);
    await expect(accepted.json()).resolves.toMatchObject({ accepted: true, status: "ACCEPTED" });
    expect(await journal.get(invocation.operationId)).toBeDefined();

    await vi.waitFor(() => expect(executions).toBe(1));
    const ping = await handleWorkerRequest(new Request("http://worker/ping"), state);
    await expect(ping.json()).resolves.toMatchObject({ status: "HealthyBusy", activeOperations: 1 });

    const duplicate = await handleWorkerRequest(invocationRequest(invocation), state);
    await expect(duplicate.json()).resolves.toMatchObject({ accepted: true, duplicate: true });
    expect(executions).toBe(1);

    releaseExecution();
    // Wait on the ping, not the journal: the journal reads SUCCEEDED a moment before the operation
    // leaves the active set (see the test below).
    await vi.waitFor(async () => {
      const healthy = await handleWorkerRequest(new Request("http://worker/ping"), state);
      await expect(healthy.json()).resolves.toMatchObject({ status: "Healthy", activeOperations: 0 });
    });
    expect((await journal.get(invocation.operationId))?.status).toBe("SUCCEEDED");
    // Spec 053: what this build parses, so the dispatcher sends the thinking level only to it; spec 051 adds readiness,
    // and publish's reportChecks (P-2), so only this build is asked to publish despite a failing check.
    await expect((await handleWorkerRequest(new Request("http://worker/ping"), state)).json())
      .resolves.toMatchObject({ invocationFeatures: ["task.evalRound.v1", "task.evalGateway.v1", "task.promptChecks.v1", "prepare.evalHealth.v1", "task.modelPolicy", "model.thinkingLevel", "task.readiness", "task.workflowMode", "task.workflowReview", "task.workflowChecks", "task.workflowFeedbackReview", "task.workflowFeedbackApproval", "publish.reportChecks", "task.workflowBase", "publish.candidateTree", "publish.workflowBase", "publish.loginBypassRelease", "publish.mode", "publish.contextDigest", "task.workflowReviewChecks", "task.structuredPlans", "task.workflowReviewPlan", "task.workflowPullRequestUpdate", "task.codeAnchors", "task.workflowReviewFeedback", "task.workflowReviewNote", "task.workflowReviewContext.v1", "task.workflowSecurityTier.v1", "task.workflowReviewers", "model.chatgpt", "task.workflowDependencies", "task.workflowE2EAdmission", "task.workflowE2EApplicationPlan", "task.workflowE2EApplicationChecks", "task.workflowE2EApplicationChecks.v2", "task.workflowE2EBaselineChecks", "task.workflowE2EBaselineSource", "task.workflowE2EAgentSteps.v1", "task.workflowE2ECaptureExtras.v1", "task.workflowE2EReplayChecks.v1", "task.workflowE2EModelFreeLimits.v1", "task.workflowE2EAgentModelChoice.v1", "model.route", "task.agentStep", "task.agentRun", "task.agentGrounding.v1", "task.workflowUnderstand", "task.workflowPlanCritique", "task.setupDraft", "task.setupProposal.v2", "task.workflowReviewRisk", "task.workflowFix", "task.workflowFeedbackAutonomy", "task.workflowParallelParts", "maintain.workflowSync", /* PR-SYNC-3b: the worker now lists that it regenerates the lockfiles a project names when a merge of the base conflicts only in them (the broker asks for it only when files are listed); the list is pinned in order, so the new entry sits right after the merge feature it extends. */ "maintain.lockfileRegeneration", "task.workflowPlanDryRun.v1", "task.workflowE2EGroundingChecks.v1", "task.workflowE2EMidStepSync.v1", "task.liveSteer.v1", "task.setupAgent.v1", "task.environmentRun.v1", "task.environmentRun.v2", "task.setupAgent.carryOver.v1", "task.wikiBuild.v1", "task.setupRecipes.v1", "prepare.metaRepo", "task.contextSources.v1", "task.specWrite.v1", "task.workflowReviewSpec.v1", "task.ownerRedirect.v1", "task.peek.v1", "publish.attribution", "task.diagnosis.v1", "task.evidenceCapture.v1", "task.browserEvidence.v1", "task.browserEvidenceCoding.v1", "task.browserEvidenceVideo.v1", "task.browserEvidenceAssertions.v1", "task.browserEvidenceCodingAssertions.v1", /* BV: measure checks, listed while the executor image carries the measure label. */ "task.browserEvidenceMeasures.v1", /* PCV: state pictures, listed while the executor image carries the states label. */ "task.browserEvidenceStates.v1", "task.browserEvidenceNewOnlyStates.v1", /* LOC: container locators, listed while the executor image carries the measure-containers label (withheld otherwise by the application-checks monitor; this state withholds nothing). */ "task.browserEvidenceMeasureContainers.v1", "task.browserEvidenceMeasureGaps.v1", "task.browserEvidenceSignedIn.v1", "task.reviewBrowserEvidence.v1", "task.learnedContext.v1", "task.wikiContext.v1", "task.knowledgeContext.v1", "task.rovaraSkills.v1", "task.testEnvDetect.v1", "task.testEnvironment.v1", "task.flakyRerun.v1", "task.checkReportNewTests.v1", "task.testEnvCoveragePath.v1", "prepare.registries.v1", "prepare.registries.companyInstallStep.v1", "prepare.registries.companyFormats.v1", "prepare.registries.withheld.v1", "invocation.egressPolicy.v1", "prepare.savedEnv.v1", "prepare.pins.v1", "prepare.bestEffort.v1", "prepare.pinnedBestEffort.v1", "prepare.resumeAt.v1", "prepare.phases.v1", "prepare.projectSecrets.v1", "repository.credentialKinds.v1", "task.workflowSecondReviewer.v1", "task.designReview.v1", "task.provesTests.v1", "task.requirementKinds.v1", "task.requirementKinds.v2", "task.planCheckNotChanging.v1", "task.mutationCheck.v1", "task.nightlyRun.v1", "task.standingInstructions.v1", "task.evalFiles.v1", "task.generalFakes.v1", "task.workflowApprovedPlan.v1", "task.usageCheckpoints.v1", "task.testEnvBaseline.v1", "task.testEnvMultiRepo.v1", "task.evalPromptLocations.v1", "task.cancelReason.v1", "task.detectedChecks.v1"] });
  });

  it("withholds the agent step feature (Task 4.3a) from /ping with its reason exactly as it withholds another feature, and lists it once nothing withholds it", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-withheld-agent-"));
    let withheld: Record<string, unknown> = { "task.workflowE2EAgentSteps.v1": { status: "unavailable", reason: "agent-route-not-derivable", detail: "no route" } };
    const state = createWorkerServerState(new OperationJournal(root), { execute: () => Promise.resolve(), withheldInvocationFeatures: () => withheld });
    const ping = async () => (await handleWorkerRequest(new Request("http://worker/ping"), state)).json() as Promise<{ invocationFeatures: string[]; invocationFeatureDiagnostics?: Record<string, unknown> }>;
    const held = await ping();
    expect(held.invocationFeatures).not.toContain("task.workflowE2EAgentSteps.v1");
    expect(held.invocationFeatures).toContain("task.workflowE2EApplicationChecks");
    expect(held.invocationFeatureDiagnostics).toMatchObject({ "task.workflowE2EAgentSteps.v1": { status: "unavailable", reason: "agent-route-not-derivable", detail: "no route" } });
    withheld = {};
    expect((await ping()).invocationFeatures).toContain("task.workflowE2EAgentSteps.v1");
    // A withholding check that throws fails closed for the agent feature too, when it is one the executor may withhold.
    const failing = createWorkerServerState(new OperationJournal(root), { execute: () => Promise.resolve(), withholdableInvocationFeatures: ["task.workflowE2EAgentSteps.v1"], withheldInvocationFeatures: () => { throw new Error("boom"); } });
    const failed = await (await handleWorkerRequest(new Request("http://worker/ping"), failing)).json() as { invocationFeatures: string[]; invocationFeatureDiagnostics?: Record<string, unknown> };
    expect(failed.invocationFeatures).not.toContain("task.workflowE2EAgentSteps.v1");
    expect(failed.invocationFeatureDiagnostics).toMatchObject({ "task.workflowE2EAgentSteps.v1": { reason: "availability-check-failed" } });
  });

  it("sends the regression a failed or cancelled task carries as its result, and nothing for other failures (spec 051 Ruling Y)", async () => {
    const checks = { status: "regression", checks: [] };
    for (const [thrown, expected] of [
      [Object.assign(new Error("model down"), { checks }), { status: "FAILED", result: { checks } }],
      [Object.assign(new WorkerOperationCancelledError("op"), { checks }), { status: "CANCELLED", result: { checks } }],
      [new Error("model down"), { status: "FAILED" }],
    ] as const) {
      const journal = new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-terminal-")));
      const terminal: Array<Record<string, unknown>> = [];
      const state = createWorkerServerState(journal, { execute: async () => { throw thrown; } }, { onTerminal: async (result) => { terminal.push(result as unknown as Record<string, unknown>); } });
      await handleWorkerRequest(invocationRequest(taskInvocation()), state);
      await vi.waitFor(() => expect(terminal).toHaveLength(1));
      expect(terminal[0]).toMatchObject(expected);
      if (!("result" in expected)) expect(terminal[0]).not.toHaveProperty("result");
    }
  });

  it("a cancel that ended the operation while its run was finishing: the worker reports CANCELLED, keeps the journal as the cancel wrote it, and stays up", async () => {
    // The run passed its last cancel check, so it returns normally (or fails) AFTER the cancel invocation wrote CANCELLED to the journal (a terminal journal result is immutable).
    for (const finish of [async () => undefined, async () => { throw new Error("the session was aborted under it"); }]) {
      const journal = new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-cancel-race-")));
      const terminal: Array<Record<string, unknown>> = [];
      const invocation = taskInvocation();
      const state = createWorkerServerState(journal, { execute: async () => { await journal.transition(invocation.operationId, "CANCELLED", "operation cancelled by user"); await finish(); } }, { onTerminal: async (result) => { terminal.push(result as unknown as Record<string, unknown>); } });
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => { unhandled.push(reason); };
      process.on("unhandledRejection", listener);
      try {
        await handleWorkerRequest(invocationRequest(invocation), state);
        await vi.waitFor(() => expect(terminal).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 20));
      } finally { process.off("unhandledRejection", listener); }
      expect(terminal[0]).toMatchObject({ status: "CANCELLED" });
      expect(unhandled).toEqual([]);
      expect((await journal.get(invocation.operationId))?.status).toBe("CANCELLED");
      await expect((await handleWorkerRequest(new Request("http://worker/ping"), state)).json()).resolves.toMatchObject({ status: "Healthy", activeOperations: 0 });
    }
  });

  it("the worker's own line says how the operation ended after it is decided: a run a cancel stopped that then failed is logged as cancelled, not failed", async () => {
    const journal = new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-cancel-log-")));
    const lines: string[] = [];
    const terminal: Array<Record<string, unknown>> = [];
    const invocation = taskInvocation();
    const state = createWorkerServerState(journal, { execute: async () => { await journal.transition(invocation.operationId, "CANCELLED", "operation cancelled by user"); throw new Error("the session was aborted under it"); } },
      { onTerminal: async (result) => { terminal.push(result as unknown as Record<string, unknown>); }, log: (_level, line) => { lines.push(line); } });
    await handleWorkerRequest(invocationRequest(invocation), state);
    await vi.waitFor(() => expect(terminal).toHaveLength(1));
    const events = lines.map((line) => JSON.parse(line) as { event: string; outcome?: string });
    expect(terminal[0]).toMatchObject({ status: "CANCELLED" });
    expect(events).toContainEqual(expect.objectContaining({ event: "invocation.finished", outcome: "cancelled" }));
    expect(events.some((entry) => entry.event === "invocation.failed")).toBe(false);
  });

  it("a failure of the background run itself leaves a line instead of vanishing", async () => {
    const lines: string[] = [];
    const state = createWorkerServerState(new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-background-"))), { execute: async () => undefined },
      { onTerminal: async () => { throw new Error("the broker is unreachable"); }, retrySleep: async () => { throw new Error("the clock failed"); }, log: (_level, line) => { lines.push(line); } });
    await handleWorkerRequest(invocationRequest(taskInvocation()), state);
    await vi.waitFor(() => expect(lines.some((line) => line.includes("invocation.background_failed"))).toBe(true));
    expect(lines.join("\n")).not.toContain("the clock failed");
  });

  it("a journal that cannot take the end never stops the worker: the end is still reported as the run knows it", async () => {
    const journal = new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-journal-fault-")));
    const terminal: Array<Record<string, unknown>> = [];
    const original = journal.transition.bind(journal);
    vi.spyOn(journal, "transition").mockImplementation(async (id, status, error) => { if (status === "SUCCEEDED") throw new Error("disk full"); return original(id, status, error); });
    const state = createWorkerServerState(journal, { execute: async () => undefined }, { onTerminal: async (result) => { terminal.push(result as unknown as Record<string, unknown>); } });
    await handleWorkerRequest(invocationRequest(taskInvocation()), state);
    await vi.waitFor(() => expect(terminal).toHaveLength(1));
    expect(terminal[0]).toMatchObject({ status: "SUCCEEDED" });
  });

  it("MEASURE: a task's terminal result carries what the run used beside its result, for a success and for a failure, and a meter that fails changes nothing", async () => {
    const use = { peakMemoryMiB: 9_000, wallMs: 1234 };
    for (const [execute, expected] of [
      [async () => ({ ok: true }), { status: "SUCCEEDED", result: { ok: true }, machineUse: use }],
      [async () => { throw new Error("model down"); }, { status: "FAILED", machineUse: use }],
    ] as const) {
      const journal = new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-terminal-")));
      const terminal: Array<Record<string, unknown>> = [];
      const state = createWorkerServerState(journal, { execute }, { machineMeter: () => ({ stop: async () => use }), onTerminal: async (result) => { terminal.push(result as unknown as Record<string, unknown>); } });
      await handleWorkerRequest(invocationRequest(taskInvocation()), state);
      await vi.waitFor(() => expect(terminal).toHaveLength(1));
      expect(terminal[0]).toMatchObject(expected);
    }
    const journal = new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-terminal-")));
    const terminal: Array<Record<string, unknown>> = [];
    const state = createWorkerServerState(journal, { execute: async () => ({ ok: true }) }, { machineMeter: () => ({ stop: async () => { throw new Error("proc unreadable"); } }), onTerminal: async (result) => { terminal.push(result as unknown as Record<string, unknown>); } });
    await handleWorkerRequest(invocationRequest(taskInvocation()), state);
    await vi.waitFor(() => expect(terminal).toHaveLength(1));
    expect(terminal[0]).toMatchObject({ status: "SUCCEEDED", result: { ok: true } });
    expect(terminal[0]).not.toHaveProperty("machineUse");
  });

  it("W-STOP: a run a spending limit stopped sends the typed stop beside its words, and any other failure sends none", async () => {
    for (const [thrown, expected] of [
      [new ModelBudgetExhaustedError("org"), { status: "FAILED", error: budgetExhaustedWords("org"), stop: { limit: "org" } }],
      [new ModelBudgetExhaustedError("agent"), { status: "FAILED", error: BUDGET_EXHAUSTED_FAILURE_MESSAGE, stop: { limit: "other" } }],
      [new Error(budgetExhaustedWords("org")), { status: "FAILED", error: budgetExhaustedWords("org") }],
    ] as const) {
      const journal = new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-terminal-")));
      const terminal: Array<Record<string, unknown>> = [];
      const state = createWorkerServerState(journal, { execute: async () => { throw thrown; } }, { onTerminal: async (result) => { terminal.push(result as unknown as Record<string, unknown>); } });
      await handleWorkerRequest(invocationRequest(taskInvocation()), state);
      await vi.waitFor(() => expect(terminal).toHaveLength(1));
      expect(terminal[0]).toMatchObject(expected);
      if (!("stop" in expected)) expect(terminal[0]).not.toHaveProperty("stop");
    }
  });

  it("F5: a stopped setup run ends cancelled and carries only its partial proposal and summary; nothing else it holds is sent", async () => {
    const setupRun = { workflowMode: "SETUP_AGENT", setupProposal: { setup: [] }, setupRunSummary: { stop: "infrastructure", partial: true }, conversationId: "c", secret: "x", checks: { status: "regression" } };
    const journal = new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-terminal-")));
    const terminal: Array<Record<string, unknown>> = [];
    const state = createWorkerServerState(journal, { execute: async () => { throw new WorkerOperationCancelledError("op", setupRun); } }, { onTerminal: async (result) => { terminal.push(result as unknown as Record<string, unknown>); } });
    await handleWorkerRequest(invocationRequest(taskInvocation()), state);
    await vi.waitFor(() => expect(terminal).toHaveLength(1));
    expect(terminal[0]).toMatchObject({ status: "CANCELLED", result: { workflowMode: "SETUP_AGENT", setupProposal: { setup: [] }, setupRunSummary: { stop: "infrastructure", partial: true } } });
    expect(Object.keys(terminal[0]!["result"] as object).sort()).toEqual(["setupProposal", "setupRunSummary", "workflowMode"]);
    // A cancelled error whose carried value is not a setup run's report sends nothing of it.
    const other: Array<Record<string, unknown>> = [];
    const second = createWorkerServerState(new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-terminal-"))), { execute: async () => { throw new WorkerOperationCancelledError("op", { workflowMode: "PLAN", setupProposal: {} }); } }, { onTerminal: async (result) => { other.push(result as unknown as Record<string, unknown>); } });
    await handleWorkerRequest(invocationRequest(taskInvocation()), second);
    await vi.waitFor(() => expect(other).toHaveLength(1));
    expect(other[0]).not.toHaveProperty("result");
  });

  it("sends the findings of a run that left the code as it was, redacted again, and nothing of them for another failure", async () => {
    const token = ["ghp_", "Ab12".repeat(9)].join("");
    const findings = { commands: [{ command: "grep -rn retry app", output: `app/a.ts: ${token}` }], conclusion: "We use retry in one file." };
    const send = async (thrown: Error) => {
      const journal = new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-terminal-")));
      const terminal: Array<Record<string, unknown>> = [];
      const state = createWorkerServerState(journal, { execute: async () => { throw thrown; } }, { onTerminal: async (result) => { terminal.push(result as unknown as Record<string, unknown>); } });
      await handleWorkerRequest(invocationRequest(taskInvocation()), state);
      await vi.waitFor(() => expect(terminal).toHaveLength(1));
      return terminal[0]!;
    };
    const sent = await send(Object.assign(new Error("CONFIG_INVALID: the coding run left the code as it was when the task started"), { noChangeFindings: findings }));
    expect(sent).toMatchObject({ status: "FAILED", result: { noChangeFindings: { commands: [{ command: "grep -rn retry app" }], conclusion: "We use retry in one file." } } });
    expect(JSON.stringify(sent)).not.toContain(token);
    expect(JSON.stringify(sent)).toContain("[REDACTED]");
    expect(await send(new Error("model down"))).not.toHaveProperty("result");
    expect(await send(Object.assign(new Error("model down"), { noChangeFindings: "not a block" }))).not.toHaveProperty("result");
  });

  it("retries a failed terminal callback three times, waiting 2 s, 8 s and 30 s", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-terminal-"));
    const journal = new OperationJournal(root);
    const waits: number[] = [];
    let attempts = 0;
    const state = createWorkerServerState(
      journal,
      { execute: async () => undefined },
      {
        onTerminal: async () => {
          attempts += 1;
          throw new Error("ThrottlingException");
        },
        retrySleep: async (ms) => {
          waits.push(ms);
        },
      },
    );
    const invocation = taskInvocation();

    await handleWorkerRequest(invocationRequest(invocation), state);
    await vi.waitFor(() => expect(attempts).toBe(4));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(attempts).toBe(4);
    expect(waits).toEqual([2_000, 8_000, 30_000]);
    expect((await journal.get(invocation.operationId))?.status).toBe("SUCCEEDED");
  });

});

function invocationRequest(invocation: WorkerInvocation): Request {
  return new Request("http://worker/invocations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(invocation),
  });
}

function taskInvocation(): WorkerInvocation {
  return {
    protocolVersion: 1,
    kind: "task",
    operationId: randomUUID(),
    workspaceId: randomUUID(),
    fence: 1,
    projectRevision: 1,
    callbackCapability: "c".repeat(64),
    payload: { conversationId: randomUUID(), prompt: "Inspect the fixture" },
  };
}

it("advertises saved image builds only with a digest-pinned builder", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentx-builder-feature-"));
  try {
    for (const image of [undefined, "", "moby/buildkit:buildx-stable-1", `example/buildkit@sha256:${"c".repeat(64)}`, "moby/buildkit:v0.34.2-rootless@sha256:c8252268760e1baba80780d63d738ef9f260fb7c7c0973c78494cb9ddd99eda1"]) {
      vi.stubEnv("AGENTX_SAVED_ENV_BUILDER_IMAGE", image);
      const state = createWorkerServerState(new OperationJournal(root), { execute: async () => undefined });
      const body = await (await handleWorkerRequest(new Request("http://worker/ping"), state)).json() as { invocationFeatures: string[] };
      expect(body.invocationFeatures.includes("prepare.savedEnvBuild.v1")).toBe(image?.endsWith("@sha256:c8252268760e1baba80780d63d738ef9f260fb7c7c0973c78494cb9ddd99eda1") === true);
      expect(body.invocationFeatures).toContain("prepare.savedEnv.v1");
    }
  } finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
});
