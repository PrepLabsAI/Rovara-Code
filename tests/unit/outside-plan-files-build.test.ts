// FABLE-FIX-DESIGN-1207 2.2, review of #1939: the note about files the plan did not name is written when the build's result is recorded (from the worker's own diff), before any pull request exists, so the reviewers
// and the first pull request description already carry it. The real `recordBuilt` runs; only the plan's files and the worker's diff are answered by hand.
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { change, createCandidateManifest, outsidePlanNote } from "@agentx/contracts";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";

const answers = vi.hoisted(() => ({ planned: undefined as string[] | undefined, files: undefined as undefined | { files: Array<{ path: string; repository?: string }>; complete: boolean } }));
// The plan document is answered by hand: a Markdown plan naming the files it changes (`undefined`: a plan that cannot be read).
vi.mock("../../packages/broker/src/developer/plan-document-reader.js", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  loadWorkflowDocument: async () => (answers.planned === undefined ? undefined : { format: "markdown", markdown: `This change edits ${answers.planned.join(" and ")}.` }),
}));
vi.mock("../../packages/broker/src/core/build-step/changed-files.js", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  reportedDiffRead: async () => answers.files,
}));

async function fixture() {
  const h = createHarness(); await h.registerProject();
  const start = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Retry payments", workflow: true, workflowPath: "QUICK" });
  const task = (await readTask(h.deps, start.task.taskId))!;
  const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
  task.workflow = { ...task.workflow!, artifacts: [{ id: "plan-1", type: "plan", version: 1, sha256: "f".repeat(64), producer: "planner", objectKey: "plans/plan-1.md", createdAt: "2026-12-07T12:00:00.000Z" }], revision: task.workflow!.revision + 1, stage: "IMPLEMENT", state: "RUNNING", reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }],
    checkPolicy: { required: [], optional: [], proposed: [], selectedOptionalIds: [], noneReason: "No checks apply" } };
  await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(task.workflow))] });
  const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
  const operation = { ...workspace, sk: `OPERATION#${randomUUID()}`, id: randomUUID(), entityType: "OPERATION", kind: "task", workflowMode: "IMPLEMENT", workflowRevision: task.workflow.revision,
    companyId: h.deps.companyId, workspaceId: task.workspaceId } as unknown as OperationRecord;
  const ended = { status: "SUCCEEDED" as const, outcome: { kind: "built" as const, result: { checks: { status: "not_verified", notVerifiedReason: "no_checks", source: "none", preambleVersion: "v1", preambleSha256: "a".repeat(64), extraTry: "not_needed", agentClaim: "none", checks: [] }, workflowCandidateRepositories: candidate.repositories, workflowCheckCandidateRepositories: candidate.repositories } } };
  return { ...h, task, candidate, operation, ended };
}


describe("recordBuilt writes the note about unplanned files", () => {
  beforeEach(() => { answers.planned = undefined; answers.files = undefined; });

  it("an unplanned code file is on the flow record as soon as the build is recorded, and a note never blocks", async () => {
    const h = await fixture();
    answers.planned = ["src/orders.ts"];
    answers.files = { complete: true, files: [{ path: "src/orders.ts" }, { path: "src/extra.ts" }, { path: "README.md" }] };
    await recordBuilt(h.deps, h.task, h.operation, h.ended);
    const workflow = (await readTask(h.deps, h.task.taskId))!.workflow!;
    expect(workflow.flow?.outsidePlanFiles).toEqual(["src/extra.ts"]);
    expect(outsidePlanNote(workflow.flow)).toBe("Changed 1 file the plan did not name: src/extra.ts.");
    expect(workflow.blockReason).toBeUndefined();
    expect(workflow.stage).not.toBe("IMPLEMENT");
  });

  it("a change that stays inside the plan (and a test beside a planned file) says nothing", async () => {
    const h = await fixture();
    answers.planned = ["src/orders.ts"];
    answers.files = { complete: true, files: [{ path: "src/orders.ts" }, { path: "src/orders.test.ts" }] };
    await recordBuilt(h.deps, h.task, h.operation, h.ended);
    expect((await readTask(h.deps, h.task.taskId))!.workflow!.flow?.outsidePlanFiles).toBeUndefined();
  });

  it("OP-ROWS 1228: a plan that names its files with the repository's workspace folder covers the repository's own paths (the diff does not carry the folder)", async () => {
    const h = await fixture();
    answers.planned = ["repo/demo/src/orders.ts"];
    answers.files = { complete: true, files: [{ path: "src/orders.ts", repository: "demo" }, { path: "src/extra.ts", repository: "demo" }] };
    await recordBuilt(h.deps, h.task, h.operation, h.ended);
    expect((await readTask(h.deps, h.task.taskId))!.workflow!.flow?.outsidePlanFiles).toEqual(["src/extra.ts"]);
  });

  it("a plan or a diff that cannot be read is never guessed at", async () => {
    const h = await fixture();
    answers.planned = undefined;
    answers.files = { complete: true, files: [{ path: "src/extra.ts" }] };
    await recordBuilt(h.deps, h.task, h.operation, h.ended);
    expect((await readTask(h.deps, h.task.taskId))!.workflow!.flow?.outsidePlanFiles).toBeUndefined();
  });
});
