// The task list's detail (`GET /v1/dev/tasks?detail=1`) carries the lowered-limit line of a task that started from the queue under a limit lowered while it waited, so the web Work list can show the same short line the
// project card shows: with the amount for a caller whose money read is allowed ("Limit lowered to $2.50 while it waited"), without any amount for every other caller ("Limit lowered while it waited").
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { DeveloperTaskDetailedListResponseSchema, type TaskMoneyV1 } from "@agentx/contracts";
import { routeDeveloperTaskRequest } from "../../packages/broker/src/aws/developer-tasks.js";
import type { DeveloperTaskRecord } from "../../packages/broker/src/developer/task-records.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { PRIYA, pageTask } from "../support/page-tasks.js";
import { newRequestId } from "../support/task-flow-harness.js";

const at = "2026-12-03T12:00:00.000Z";
const lowered = { at: "2026-12-03T12:05:00.000Z", limitMicros: 2_500_000 };

function listFixture(withLowered = true) {
  const f = pageTask({ shared: false });
  const task = f.db.get(`DEVTASK#${f.taskId}`, "META") as unknown as DeveloperTaskRecord;
  const stored = withLowered ? { ...task, limitLoweredWhileQueued: lowered } : task;
  f.db.set(stored as never);
  f.db.set({ ...stored, pk: `DEVELOPER#${PRIYA.developerId}`, sk: `TASK#${at}#${task.taskId}`, entityType: "DEVELOPER_TASK_INDEX", status: "RUNNING" });
  f.db.set({ ...coreTaskMarkKey(f.taskId), coreEngine: { engine: "core", areas: { flow: "core", build: "core", merge: "core" }, flags: "all", stampedAt: at } });
  const list = async () => routeDeveloperTaskRequest(f.deps, PRIYA, { method: "GET", path: "/v1/dev/tasks", headers: {}, requestId: newRequestId() }, new URL("https://example.test/v1/dev/tasks?detail=1")) as Promise<{ tasks: Array<Record<string, unknown>> }>;
  return { ...f, list };
}
const sample = (JSON.parse(readFileSync("contracts/shared/task-money.v1.json", "utf8")) as { examples: TaskMoneyV1[] }).examples[0]!;
const money = (taskId: string) => ({ costUsd: 1, runLimitUsd: 2.5, money: { ...sample, taskId } });

describe("the task list's lowered-limit line", () => {
  it("carries the limit and the card's line with the amount for a caller whose money read is allowed", async () => {
    const f = listFixture();
    f.deps.coreTasks = { route: vi.fn(async () => ({ statusCode: 404, headers: {}, body: "{}" })), taskMoney: async () => money(f.taskId) };
    const row = DeveloperTaskDetailedListResponseSchema.parse(await f.list()).tasks[0]!;
    expect(row.limitLoweredWhileQueued).toEqual({ at: lowered.at, limitMicros: 2_500_000, words: "The limit changed to $2.50 while it waited; it runs under $2.50.", cardWords: "Limit lowered to $2.50 while it waited" });
  });

  it("carries the same line without any amount for a caller who may not see the task's money, and for a deployment that cannot read it", async () => {
    for (const taskMoney of [async () => undefined, undefined]) {
      const f = listFixture();
      f.deps.coreTasks = { route: vi.fn(async () => ({ statusCode: 404, headers: {}, body: "{}" })), ...(taskMoney === undefined ? {} : { taskMoney }) };
      const row = DeveloperTaskDetailedListResponseSchema.parse(await f.list()).tasks[0]!;
      expect(row.limitLoweredWhileQueued).toEqual({ at: lowered.at, words: "The limit changed while it waited; it runs under the new limit.", cardWords: "Limit lowered while it waited" });
      expect(JSON.stringify(row)).not.toMatch(/\$\d|limitMicros/u);
    }
  });

  it("says nothing for a task that never started under a lowered limit", async () => {
    const f = listFixture(false);
    f.deps.coreTasks = { route: vi.fn(async () => ({ statusCode: 404, headers: {}, body: "{}" })), taskMoney: async () => money(f.taskId) };
    expect((await f.list()).tasks[0]).not.toHaveProperty("limitLoweredWhileQueued");
  });
});
