// "Continue after a spending stop doesn't work after plan approval" (beta 2026-12-06). Approving a plan freezes the task's limit on the task, and the one cap every spend check reads (`taskCapOf`) is the lower of that frozen figure
// and the task's maximum. The stop's words say "raise it on Spending limits; then choose Continue", but raising the maximum never moved the frozen figure, so the frozen one kept winning and Continue still said "used its run limit".
// Real in-memory store and the real `taskCapOf`; the maximum is a variable the person raises.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { stopWords, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { liftFrozenLimitOnContinue } from "../../packages/broker/src/core/task-flow/task-limit-lift.js";
import { requireRoomUnderCap } from "../../packages/broker/src/core/task-flow/owner-round.js";
import { taskCapOf, type HostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { COMPANY_A_ID } from "../../packages/testing/src/isolation/two-company.js";

const A = COMPANY_A_ID as OrgId;
const usd = (n: number): number => Math.round(n * 1_000_000);

async function world(options: { frozen?: number; stop?: { limit: string }; stage?: string; closed?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  const taskId = randomUUID();
  const settings: HostedAdmissionSettings = { taskCapMicros: usd(5), companyDayCapMicros: usd(100) };
  const audit: Array<Record<string, unknown>> = [];
  // The person raises Spending limits: the install's task cap (and so the task's maximum) moves, and nothing else does.
  const state = { get maximumUsd(): number { return settings.taskCapMicros / 1_000_000; }, set maximumUsd(value: number) { settings.taskCapMicros = usd(value); } };
  const stop = options.stop === undefined ? { limit: "task", spentMicros: usd(1), limitMicros: usd(options.frozen ?? 1) } : options.stop;
  const blockReason = stopWords(stop as never);
  const record = { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: A, project: "demo", taskLimitMicros: usd(options.frozen ?? 1),
    runEstimate: { highUsd: 0.5, runLimitUsd: options.frozen ?? 1, stopAtUsd: options.frozen ?? 1 },
    ...(options.closed === true ? { closedAt: "2026-12-06T12:00:00.000Z" } : {}),
    workflow: { stage: options.stage ?? "IMPLEMENT", state: "BLOCKED", revision: 9, blockReason, stop } };
  await store.put({ item: record });
  const deps = { store, companyId: A, now: () => new Date("2026-12-06T12:00:00.000Z"), taskMaximumUsd: async () => state.maximumUsd,
    audit: { stage: (event: Record<string, unknown>) => { audit.push(event); return []; } } } as unknown as TaskFlowDeps;
  const read = async () => (await store.get(taskKey(taskId))) as unknown as TaskRecord;
  const cap = async () => (await taskCapOf({ store, settings }, A, taskId)).micros;
  const roundCap = async () => ({ limitUsd: (await cap()) / 1_000_000, spentUsd: 1 });
  return { store, taskId, deps, state, audit, read, cap, roundCap };
}

describe("a task its own limit stopped goes on after the person raises Spending limits", () => {
  it("REPLAY: before the lift the frozen figure wins over a raised maximum and Continue is refused; the lift lets it through", async () => {
    const w = await world({ frozen: 1 });
    w.state.maximumUsd = 20;
    // The failure as it was: the cap every check reads is still the frozen $1, which the task has spent, so Continue was refused with "used its run limit".
    expect(await w.cap()).toBe(usd(1));
    await expect(requireRoomUnderCap({ roundCap: w.roundCap }, await w.read())).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    // The fix: the owner's Continue lifts the frozen figure to the maximum, and the same check has room.
    expect(await liftFrozenLimitOnContinue(w.deps, await w.read(), "person-1")).toBe(true);
    expect(await w.cap()).toBe(usd(20));
    await requireRoomUnderCap({ roundCap: w.roundCap }, await w.read());
  });

  it("lifts the frozen limit to the maximum as it is now, so the cap checks read it and the round has room", async () => {
    const w = await world({ frozen: 1 });
    // The install's cap in this world is $5 (the settings), so the figure the checks read is the lower of the frozen $1 and that.
    expect(await w.cap()).toBe(usd(1));
    await expect(requireRoomUnderCap({ roundCap: w.roundCap }, await w.read())).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(await liftFrozenLimitOnContinue(w.deps, await w.read(), "person-1")).toBe(true);
    const after = await w.read();
    expect(after.taskLimitMicros).toBe(usd(5));
    expect(after["runEstimate" as never]).toMatchObject({ runLimitUsd: 5, stopAtUsd: 5 });
    expect(await w.cap(), "the one figure every check reads").toBe(usd(5));
    await requireRoomUnderCap({ roundCap: async () => ({ limitUsd: (await w.cap()) / 1_000_000, spentUsd: 1 }) }, after);
    expect(w.audit).toHaveLength(1);
    expect(w.audit[0]).toMatchObject({ action: "task.limit_lifted", details: { fromMicros: usd(1), toMicros: usd(5) } });
  });

  it("never goes past the maximum, never lowers, and writes nothing when the maximum is not higher", async () => {
    const w = await world({ frozen: 3 });
    w.state.maximumUsd = 3;
    expect(await liftFrozenLimitOnContinue(w.deps, await w.read())).toBe(false);
    w.state.maximumUsd = 2;
    expect(await liftFrozenLimitOnContinue(w.deps, await w.read())).toBe(false);
    expect((await w.read()).taskLimitMicros).toBe(usd(3));
    // A maximum beyond the hard ceiling is held to it.
    w.state.maximumUsd = 1_000_000;
    expect(await liftFrozenLimitOnContinue(w.deps, await w.read())).toBe(true);
    expect((await w.read()).taskLimitMicros).toBeLessThan(usd(1_000_000));
    expect(w.audit).toHaveLength(1);
  });

  it("is not a new ceiling for a task that is not stopped by its own limit: another stop, a closed task, no frozen figure, no maximum reader, a task still in planning", async () => {
    for (const stop of [{ limit: "org" }, { limit: "member" }, { limit: "other" }]) {
      const w = await world({ frozen: 1, stop });
      w.state.maximumUsd = 5;
      expect(await liftFrozenLimitOnContinue(w.deps, await w.read()), stop.limit).toBe(false);
      expect((await w.read()).taskLimitMicros).toBe(usd(1));
    }
    const closed = await world({ frozen: 1, closed: true });
    expect(await liftFrozenLimitOnContinue(closed.deps, await closed.read())).toBe(false);
    const w = await world({ frozen: 1 });
    expect(await liftFrozenLimitOnContinue({ ...w.deps, taskMaximumUsd: undefined } as unknown as TaskFlowDeps, await w.read())).toBe(false);
    const unreadable = await world({ frozen: 1 });
    expect(await liftFrozenLimitOnContinue({ ...unreadable.deps, taskMaximumUsd: async () => { throw new Error("no"); } }, await unreadable.read())).toBe(false);
    const running = await world({ frozen: 1 });
    const task = await running.read();
    expect(await liftFrozenLimitOnContinue(running.deps, { ...task, workflow: { ...task.workflow!, state: "RUNNING" } })).toBe(false);
  });

  it("the project's own task limit raised to a higher figure lifts it too (project_task stop), and two presses lift once", async () => {
    const w = await world({ frozen: 1, stop: { limit: "project_task", spentMicros: usd(1), limitMicros: usd(1) } as never });
    w.state.maximumUsd = 4;
    const task = await w.read();
    const first = await liftFrozenLimitOnContinue(w.deps, task);
    const second = await liftFrozenLimitOnContinue(w.deps, task);
    expect({ first, second }, "the second press read the same stale record, and the write is conditioned on the figure it read").toEqual({ first: true, second: false });
    expect((await w.read()).taskLimitMicros).toBe(usd(4));
  });
});
