// PV2: a task whose workspace volume was released and that has no one recorded pull request head and tree to put the workspace back on (re-prepare.ts `resumeAtOf`) is never prepared again, never at the base in its place.
// A step asked for on it is not started and does not wait for a preparation that will not come: the task is blocked in words that say so (`RE_PREPARE_NO_HEAD_TASK`), and its pull request stays as it is.
import { expect, it } from "vitest";
import { change, type JsonValue } from "@agentx/contracts";
import { feedbackWorld } from "../support/pr-feedback-world.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { acceptStep, readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { RE_PREPARE_NO_HEAD_TASK, resumeAtOf } from "../../packages/broker/src/core/task-flow/re-prepare.js";
import { newRequestId } from "../support/task-flow-harness.js";

it("a step on a released workspace with no recorded pull request head is not started and does not wait: the task is blocked in words that say why, and nothing is prepared", async () => {
  const w = await feedbackWorld();
  const stored = (await readTask(w.h.deps, w.task.taskId))!;
  // A real waiting-for-merge workflow whose one pull request was recorded with no head (a record from before heads were kept).
  const workflow = { ...stored.workflow!, pullRequests: stored.workflow!.pullRequests!.map(({ headSha: _head, headTreeSha: _tree, ...rest }) => { void _head; void _tree; return rest; }) };
  await w.h.store.update({ key: taskKey(stored.taskId), ops: [change.set("workflow", JSON.parse(JSON.stringify(workflow)) as JsonValue)] });
  const located = (await readWorkspace(w.h.deps, stored.workspaceId))!;
  await w.h.store.update({ key: { pk: located.pk, sk: located.sk }, ops: [change.set("status", "READY"), change.set("activeOperationId", null), change.set("volumeReleasedAt", new Date(w.h.clock.now).toISOString())] });
  const task = (await readTask(w.h.deps, stored.taskId))!;
  expect(resumeAtOf(task.workflow)).toBeUndefined();
  const workspace = (await readWorkspace(w.h.deps, stored.workspaceId))!;
  const accepted = await acceptStep(w.h.deps, { task, workspace, requestId: newRequestId(), workflowMode: "FEEDBACK_REVIEW", prompt: "Review the pull request feedback. Do not edit files." });
  expect(accepted.result).toBe("STALE");
  expect((await readTask(w.h.deps, stored.taskId))!.workflow).toMatchObject({ state: "BLOCKED", blockReason: RE_PREPARE_NO_HEAD_TASK, revision: task.workflow!.revision + 1, pullRequests: workflow.pullRequests });
  expect(RE_PREPARE_NO_HEAD_TASK).toBe("Rovara can't set up this task's workspace again: its saved copy was released, and Rovara has no one pull request head to put it back on. Its work is on its pull request, which stays as it is. Close the task, or start a new one.");
  // Nothing was taken: the workspace is idle and still says its volume was released.
  expect(await readWorkspace(w.h.deps, stored.workspaceId)).toMatchObject({ status: "READY", activeOperationId: null, volumeReleasedAt: expect.any(String) as string });
});
