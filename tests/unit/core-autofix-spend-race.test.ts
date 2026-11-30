import { describe, expect, it } from "vitest";
import { WorkflowSnapshotSchema, WORKFLOW_BLOCK_REASONS, createCandidateManifest, createWorkflowSnapshot, type OrgId } from "@agentx/contracts";
import { AUTOFIX_SPEND_WAIT_MAX_MS, runAutofix } from "../../packages/broker/src/core/build-step/autofix.js";
import { dispatchRowItem } from "../../packages/broker/src/core/task-flow/dispatch-rows.js";
import { dispatchRowKey, taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { fromDocument, toDocument, type DispatchRowRecord, type TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { TaskSpendUnknownError } from "../../packages/broker/src/core-host/company-task-spend.js";
import { AutoFixAskSchema, autoFixCardLines } from "../../packages/broker/src/developer/autofix-messages.js";
import { createHarness } from "../support/task-flow-harness.js";

const COMPANY: OrgId = "org_aaaaaaaaaaaaaaaaaaaa";
const TASK = "44444444-4444-4444-8444-444444444444";
const NOW = "2026-11-09T10:00:00.000Z";

// Beta task 5ce83622: a conflict-resolution round ended, and the spend was read one second later: the run's usage was not booked yet, so the read was refused and Rovara asked a person at once.
async function blockedWithSpend(taskSpendUsd: () => Promise<number>) {
  const h = createHarness({ companyId: COMPANY });
  Object.assign(h.deps, { taskSpendUsd, taskCapUsd: async () => 15, autofixDayBudgetHasRoom: async () => true });
  const workflow = WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW }),
    stage: "VERIFY", state: "BLOCKED", revision: 7, blockReason: WORKFLOW_BLOCK_REASONS.regressionFound,
    candidate: createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "2".repeat(40), baseCommitSha: "3".repeat(40) }]),
  });
  await h.store.put({ item: toDocument({ ...taskKey(TASK), entityType: "DEVELOPER_TASK", companyId: COMPANY, taskId: TASK, workspaceId: "ws", project: "payments", startingRevision: 1, workflow }) });
  const rowItem = dispatchRowItem(h.deps, TASK, 7, "AUTOFIX", new Date(h.clock.now).toISOString());
  await h.store.transact([rowItem]);
  const read = async () => fromDocument<TaskRecord>(await h.store.get(taskKey(TASK)))!;
  const readRow = async () => fromDocument<DispatchRowRecord>(await h.store.get(dispatchRowKey(COMPANY, TASK, 7)));
  const run = () => runAutofix(h.deps, { taskId: TASK, workflowRevision: 7 });
  return { h, read, readRow, run };
}

describe("automatic fixing when the spend is not readable yet", () => {
  it("waits for a run that has just ended, then decides on the next look without asking anyone", async () => {
    let refused = true;
    const w = await blockedWithSpend(async () => { if (refused) throw new TaskSpendUnknownError("run_unreported"); return 1; });
    await w.run();
    let task = await w.read();
    expect(task.autofixAsk).toBeUndefined();
    expect(task.workflow).toMatchObject({ state: "BLOCKED", revision: 7 });
    const waiting = await w.readRow();
    expect(waiting).toBeDefined();
    expect(waiting?.spendDeferredSince).toBe(new Date(w.h.clock.now).toISOString());
    expect(Date.parse(waiting!.nextAttemptAt)).toBeGreaterThan(w.h.clock.now);
    // The usage is booked: the next look reads the spend and acts (the block goes back to coding).
    refused = false;
    w.h.clock.advance(45);
    await w.run();
    task = await w.read();
    expect(task.autofixAsk).toBeUndefined();
    expect(task.workflow).toMatchObject({ stage: "IMPLEMENT", revision: 8 });
  });

  it("asks, with a plain reason on the card, only after the wait is over", async () => {
    const w = await blockedWithSpend(async () => { throw new TaskSpendUnknownError("run_unreported"); });
    await w.run();
    expect((await w.read()).autofixAsk).toBeUndefined();
    w.h.clock.advance(AUTOFIX_SPEND_WAIT_MAX_MS / 1_000 - 10);
    await w.run();
    expect((await w.read()).autofixAsk).toBeUndefined();
    w.h.clock.advance(20);
    await w.run();
    const task = await w.read();
    expect(task.workflow).toMatchObject({ state: "BLOCKED", revision: 7 });
    const ask = AutoFixAskSchema.parse(task.autofixAsk);
    expect(ask.reason).toBe("spend-unreadable");
    expect(autoFixCardLines(task.workflow!, ask).join("\n")).toContain("Rovara couldn't read this task's spend");
    expect(await w.readRow()).toBeUndefined();
  });

  it("a refusal that will not pass by itself (unpriced usage) asks at once with its own reason, no wait", async () => {
    const w = await blockedWithSpend(async () => { throw new TaskSpendUnknownError("unpriced_usage"); });
    await w.run();
    const task = await w.read();
    expect(task.workflow).toMatchObject({ state: "BLOCKED", revision: 7 });
    const ask = AutoFixAskSchema.parse(task.autofixAsk);
    expect(ask.reason).toBe("spend-unreadable");
    expect(autoFixCardLines(task.workflow!, ask).join("\n")).toContain("Rovara couldn't read this task's spend");
    expect(await w.readRow()).toBeUndefined();
  });

  it("a spend that reads at once is decided at once (no wait)", async () => {
    const w = await blockedWithSpend(async () => 1);
    await w.run();
    expect((await w.read()).workflow).toMatchObject({ stage: "IMPLEMENT", revision: 8 });
  });
});
