// The task list's detail (`GET /v1/dev/tasks?detail=1`) carries the same optional `startedFrom` as the task read, so a page that shows a task from the list (a task started from Slack, the CLI or a ticket has no
// session page of its own) can say where it started. The words are the task read's (`clientNameOfRecord`).
import { describe, expect, it, vi } from "vitest";
import { DeveloperTaskDetailedListResponseSchema, DeveloperTaskListDetailSchema } from "@agentx/contracts";
import { routeDeveloperTaskRequest } from "../../packages/broker/src/aws/developer-tasks.js";
import type { DeveloperTaskRecord } from "../../packages/broker/src/developer/task-records.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { PRIYA, pageTask } from "../support/page-tasks.js";
import { newRequestId } from "../support/task-flow-harness.js";

const at = "2026-12-03T12:00:00.000Z";

function listWith(stored: Record<string, unknown>) {
  const f = pageTask({ shared: false });
  const task = { ...(f.db.get(`DEVTASK#${f.taskId}`, "META") as unknown as DeveloperTaskRecord), ...stored };
  f.db.set(task as never);
  f.db.set({ ...task, pk: `DEVELOPER#${PRIYA.developerId}`, sk: `TASK#${at}#${task.taskId}`, entityType: "DEVELOPER_TASK_INDEX", status: "RUNNING" });
  f.db.set({ ...coreTaskMarkKey(f.taskId), coreEngine: { engine: "core", areas: { flow: "core", build: "core", merge: "core" }, flags: "all", stampedAt: at } });
  f.deps.coreTasks = { route: vi.fn(async () => ({ statusCode: 404, headers: {}, body: "{}" })) };
  return async (query = "?detail=1") => routeDeveloperTaskRequest(f.deps, PRIYA, { method: "GET", path: "/v1/dev/tasks", headers: {}, requestId: newRequestId() }, new URL(`https://example.test/v1/dev/tasks${query}`)) as Promise<{ tasks: Array<Record<string, unknown>> }>;
}

describe("startedFrom on the task list's detail", () => {
  it("says where the task started, in the task read's words", async () => {
    const list = listWith({ client: "Slack" });
    expect(DeveloperTaskDetailedListResponseSchema.parse(await list()).tasks[0]!.startedFrom).toBe("Slack");
  });

  it("tells a task stored as an AI tool with a ticket by its tracker, as the task read does", async () => {
    const list = listWith({ client: "an AI tool", ticket: { system: "linear", id: "ENG-1" } });
    expect(DeveloperTaskDetailedListResponseSchema.parse(await list()).tasks[0]!.startedFrom).toBe("Linear");
  });

  it("is not on the ordinary list, which an older strict client reads", async () => {
    const list = listWith({ client: "Slack" });
    expect((await list("")).tasks[0]).not.toHaveProperty("startedFrom");
  });

  it("is optional and read tolerantly: an older Code sends none, and a value that is not words leaves the row readable", () => {
    expect(DeveloperTaskListDetailSchema.parse({})).toEqual({});
    expect(DeveloperTaskListDetailSchema.parse({ startedFrom: "Slack" })).toEqual({ startedFrom: "Slack" });
    expect(DeveloperTaskListDetailSchema.parse({ startedFrom: 7 }).startedFrom).toBeUndefined();
  });
});
