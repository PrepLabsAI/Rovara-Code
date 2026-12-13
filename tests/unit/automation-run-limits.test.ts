// What bounds an unattended run, and what gives its allowance back. The rules that matter:
//   1. no run that carries a dollar limit starts where nothing enforces one (the default admission allows everything): the door refuses;
//   2. a reservation is settled when its run's task ends (with what the install says it cost), once; it is given back on every path where no run was made;
//   3. a run whose task is stopped by its own time limit is not counted for the minutes its task waited for the owner.
import { describe, expect, it } from "vitest";
import { NO_CAP_MESSAGE, startUnattendedRun, sweepUnattendedRuns, type AutomatedRunRequest } from "../../packages/broker/src/core/automation/run-seam.js";
import { PROJECT, createAutomationWorld } from "../support/automation-world.js";

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const request = (n: number, usd?: number): AutomatedRunRequest => ({ requestId: uuid(n), project: PROJECT, agent: { agentId: "rovara-code" }, input: { text: "Go." }, origin: "event", limits: { maxMinutes: 30, ...(usd === undefined ? {} : { maxRunUsd: usd }) } });

describe("a dollar cap that nothing enforces", () => {
  it("is refused at the door, before Admission is asked, whether or not the run names a dollar limit; only a model-free job is let through", async () => {
    const world = createAutomationWorld();
    world.enforces.dollars = false;
    await expect(startUnattendedRun(world.unattended, request(1, 5))).rejects.toThrow(NO_CAP_MESSAGE);
    // No limit at all is the run with nothing holding it: it is refused too.
    await expect(startUnattendedRun(world.unattended, request(2))).rejects.toThrow(NO_CAP_MESSAGE);
    expect(world.admissions).toHaveLength(0);
    expect(world.starts).toHaveLength(0);
    // A model-free automatic job is given no model key: it has nothing to cap.
    await startUnattendedRun(world.unattended, { ...request(3), origin: "automatic", automatic: { job: "scheduled_check", purpose: "saved_env_rebuild" } });
    expect(world.starts).toHaveLength(1);
  });
});

describe("settling and releasing an unattended run's allowance", () => {
  it("settles a reservation once, when its task ends, with what the install says the task cost", async () => {
    const world = createAutomationWorld();
    await startUnattendedRun(world.unattended, request(10, 4));
    expect(world.settles).toEqual([]);
    expect(await sweepUnattendedRuns(world.unattended)).toMatchObject({ open: 1, settled: 0 });
    world.taskCosts.set("task-1", 1.25);
    world.taskStates.get("task-1")!.end = "succeeded";
    expect(await sweepUnattendedRuns(world.unattended)).toMatchObject({ settled: 1 });
    expect(world.settles).toEqual([{ id: "res-1", actual: { cost: { micros: 1_250_000, currency: "USD" } } }]);
    // A second pass finds nothing open: nothing is settled twice.
    expect(await sweepUnattendedRuns(world.unattended)).toMatchObject({ settled: 0, open: 0 });
    expect(world.settles).toHaveLength(1);
    expect(world.releases).toEqual([]);
  });

  it("stops a run that outlives its minutes, not counting the time its task waited for the owner", async () => {
    const world = createAutomationWorld();
    await startUnattendedRun(world.unattended, request(13, 1));
    world.taskStates.get("task-1")!.waiting = true;
    world.clock.now += 3 * 3_600_000;
    await sweepUnattendedRuns(world.unattended);
    expect(world.cancelled).toEqual([]);
    world.taskStates.get("task-1")!.waiting = false;
    world.clock.now += 10 * 60_000;
    await sweepUnattendedRuns(world.unattended);
    expect(world.cancelled).toEqual([]);
    world.clock.now += 25 * 60_000;
    await sweepUnattendedRuns(world.unattended);
    expect(world.cancelled).toEqual(["task-1"]);
    // It then ends, and settles on the next pass.
    expect(await sweepUnattendedRuns(world.unattended)).toMatchObject({ settled: 1 });
  });
});
