// N4: the build step's result (`recordBuilt`) with the login-bypass gate. The diff reader is answered by hand (its marking is tests/unit/login-bypass-gate.test.ts), so the wiring is what is tested: a bypass blocks the build as a
// code fault Rovara sends back by itself (the coder's one turn, told the file), the same bypass in the next code is the final stop (nothing is opened or sent back by Rovara), a clean build drops the record, and a diff that
// cannot be read goes on to the worker's own check of the commit.
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LOGIN_BYPASS_WORDS, WORKFLOW_BLOCK_REASONS, change, createCandidateManifest, loginBypassProblem, sendBackProblems, type CandidateManifest } from "@agentx/contracts";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";

const diff = vi.hoisted(() => ({ read: undefined as undefined | { files: Array<{ repository: string; path: string; loginBypass?: string[] }>; complete: boolean } }));
vi.mock("../../packages/broker/src/core/build-step/changed-files.js", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  reportedDiffRead: async () => diff.read,
}));

const FLAGGED = { repository: "demo", path: "src/auth/session.ts", loginBypass: ["auth_skip_flag"] };
const clean = (sha: string): CandidateManifest => createCandidateManifest([{ repositoryId: "demo", commitSha: sha.repeat(40), treeSha: sha.repeat(40), baseCommitSha: "c".repeat(40) }]);

async function fixture() {
  const h = createHarness(); await h.registerProject();
  const start = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Retry payments", workflow: true, workflowPath: "QUICK" });
  const task = (await readTask(h.deps, start.task.taskId))!;
  task.workflow = { ...task.workflow!, revision: task.workflow!.revision + 1, stage: "IMPLEMENT", state: "RUNNING", reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }],
    checkPolicy: { required: [], optional: [], proposed: [], selectedOptionalIds: [], noneReason: "No checks apply" } };
  await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(task.workflow))] });
  const operationFor = async (candidate: CandidateManifest, revision: number) => {
    const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
    const operation = { ...workspace, sk: `OPERATION#${randomUUID()}`, id: randomUUID(), entityType: "OPERATION", kind: "task", workflowMode: "IMPLEMENT", workflowRevision: revision,
      companyId: h.deps.companyId, workspaceId: task.workspaceId } as unknown as OperationRecord;
    const ended = { status: "SUCCEEDED" as const, outcome: { kind: "built" as const, result: { checks: { status: "not_verified", notVerifiedReason: "no_checks", source: "none", preambleVersion: "v1", preambleSha256: "a".repeat(64), extraTry: "not_needed", agentClaim: "none", checks: [] }, workflowCandidateRepositories: candidate.repositories, workflowCheckCandidateRepositories: candidate.repositories } } };
    return { operation, ended };
  };
  const build = async (candidate: CandidateManifest) => {
    // A coding run is under way (a send back left the code READY with the coder): the workflow is RUNNING again at the next revision, whatever else it kept.
    const sent = (await readTask(h.deps, task.taskId))!;
    if (sent.workflow!.state !== "RUNNING") {
      sent.workflow = { ...sent.workflow!, revision: sent.workflow!.revision + 1, stage: "IMPLEMENT", state: "RUNNING" };
      await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(sent.workflow))] });
    }
    const fresh = (await readTask(h.deps, task.taskId))!;
    const { operation, ended } = await operationFor(candidate, fresh.workflow!.revision);
    await recordBuilt(h.deps, fresh, operation, ended);
    return (await readTask(h.deps, task.taskId))!.workflow!;
  };
  return { ...h, task, build };
}

describe("recordBuilt with the login-bypass gate", () => {
  beforeEach(() => { diff.read = undefined; });

  it("a bypass sends the code back to coding once, told the file, and never reaches a pull request", async () => {
    const h = await fixture();
    diff.read = { files: [FLAGGED], complete: true };
    const workflow = await h.build(clean("a"));
    // A code fault Rovara sends back by itself: the code is back with the coder (its one turn), told the file.
    expect(workflow).toMatchObject({ stage: "IMPLEMENT", state: "READY" });
    expect(workflow.pullRequests ?? []).toEqual([]);
    expect(sendBackProblems(workflow).map((problem) => problem.text)).toEqual([loginBypassProblem({ path: "src/auth/session.ts", kind: "auth_skip_flag" })]);
    expect(workflow.loginBypass).toMatchObject({ turnGiven: false, files: [{ path: "src/auth/session.ts", kind: "auth_skip_flag" }] });
  });

  it("the same bypass in the next code is the final stop: blocked with the fixed words, not sent back by Rovara", async () => {
    const h = await fixture();
    diff.read = { files: [FLAGGED], complete: true };
    await h.build(clean("a"));
    const workflow = await h.build(clean("b"));
    expect(workflow).toMatchObject({ stage: "VERIFY", state: "BLOCKED", blockReason: WORKFLOW_BLOCK_REASONS.loginBypassStopped });
    expect(workflow.blockReason!.startsWith(LOGIN_BYPASS_WORDS)).toBe(true);
    expect(workflow.loginBypass).toMatchObject({ turnGiven: true });
    expect(workflow.pullRequests ?? []).toEqual([]);
  });

  it("a coder that removed it in its turn goes on, and the record is dropped", async () => {
    const h = await fixture();
    diff.read = { files: [FLAGGED], complete: true };
    await h.build(clean("a"));
    diff.read = { files: [{ repository: "demo", path: "src/auth/session.ts" }], complete: true };
    const workflow = await h.build(clean("b"));
    expect(workflow.blockReason).not.toBe(WORKFLOW_BLOCK_REASONS.loginBypassStopped);
    expect(workflow.blockReason).not.toBe(WORKFLOW_BLOCK_REASONS.loginBypassAdded);
    expect(workflow.stage).not.toBe("IMPLEMENT");
    expect(workflow.loginBypass).toBeUndefined();
  });

  it("a build with no bypass is not held (no record is made)", async () => {
    const h = await fixture();
    diff.read = { files: [{ repository: "demo", path: "src/a.ts" }], complete: true };
    const workflow = await h.build(clean("a"));
    expect(workflow.blockReason).not.toBe(WORKFLOW_BLOCK_REASONS.loginBypassAdded);
    expect(workflow.loginBypass).toBeUndefined();
  });

  it("a host with no diff reader at all goes on (the worker's own check of the commit it pushes is the guard)", async () => {
    const h = await fixture();
    diff.read = undefined;
    const workflow = await h.build(clean("a"));
    expect(workflow.blockReason).not.toBe(WORKFLOW_BLOCK_REASONS.loginBypassAdded);
    expect(workflow.blockReason).not.toBe(WORKFLOW_BLOCK_REASONS.loginBypassUnchecked);
    expect(workflow.loginBypass).toBeUndefined();
  });

  it("a diff that cannot be read fails CLOSED: held for a person with the fixed words, nothing opened", async () => {
    const h = await fixture();
    diff.read = { files: [], complete: false };
    const workflow = await h.build(clean("a"));
    expect(workflow).toMatchObject({ stage: "VERIFY", state: "BLOCKED", blockReason: WORKFLOW_BLOCK_REASONS.loginBypassUnchecked });
    expect(workflow.pullRequests ?? []).toEqual([]);
    expect(workflow.loginBypass).toBeUndefined();
  });
});
