// The task queue (core/machine-queue) adds one core job schedule, `machine-queue`, every minute (core-host/jobs.ts, CORE_JOB_SCHEDULES). Rule D: every full-template pin recorded before it holds once exactly that
// schedule is taken out, so this asserts its shape (one AWS::Scheduler::Schedule, the core job event for `machine-queue`, once a minute) and removes it. The jobs' own checks are in tests/contract/core-engine-infrastructure.test.ts.
import { expect } from "vitest";

let removed: [string, Schedule] | undefined;
type Schedule = { Type: string; Properties?: { ScheduleExpression?: unknown; Target?: { Input?: unknown } } };

export function withoutMachineQueueSchedule<T>(input: T): T {
  const resources = (input as unknown as { Resources: Record<string, Schedule> }).Resources;
  const added = Object.entries(resources).filter(([, resource]) => resource.Type === "AWS::Scheduler::Schedule" && typeof resource.Properties?.Target?.Input === "string" && resource.Properties.Target.Input.includes("\"job\":\"machine-queue\""));
  expect(added.map(([id]) => id.replace(/[0-9A-F]{8}$/u, "")), "exactly one schedule runs the machine queue").toEqual(["CoreEngineJobsJobMachineQueue"]);
  expect(added[0]![1].Properties?.ScheduleExpression).toBe("rate(1 minute)");
  removed = added[0]!;
  delete resources[added[0]![0]];
  return input;
}

/** The schedule put back, where a later check (the recorded snapshot, which takes the whole core engine out) expects the template as it is now. */
export function withMachineQueueSchedule<T>(input: T): T {
  const resources = (input as unknown as { Resources: Record<string, Schedule> }).Resources;
  const [id, resource] = removed!;
  resources[id] = resource;
  return input;
}
