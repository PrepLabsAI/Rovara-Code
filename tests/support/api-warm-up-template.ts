import { expect } from "vitest";

type Resource = { Type: string; Properties?: Record<string, unknown> };

/**
 * COLD-START (owner pick 9): the control plane's templates (both layouts) gain, and ONLY gain, the warm-up: one EventBridge Scheduler group, one role for it (trusting the scheduler for that group, with an
 * invoke policy), and one five-minute schedule per API function (the broker and the sign-in function). Pinned exactly here (the full contract is tests/contract/api-warm-up-infrastructure.test.ts) and then
 * taken out of `input` itself (like the other withoutX helpers), so every earlier pin and snapshot holds as recorded. Clone first to keep the original.
 */
export function withoutApiWarmUp<T>(input: T): T {
  const resources = (input as { Resources: Record<string, Resource> }).Resources;
  const ids = (type: string, matches: (resource: Resource) => boolean = () => true) => Object.keys(resources).filter((id) => resources[id]!.Type === type && matches(resources[id]!));
  const schedules = ids("AWS::Scheduler::Schedule", (r) => r.Properties?.ScheduleExpression === "rate(5 minutes)" && String(r.Properties?.Description).startsWith("Keeps one container of this API Lambda loaded"));
  expect(schedules, "one five-minute schedule for the broker and one for the sign-in function").toHaveLength(2);
  const groups = [...new Set(schedules.map((id) => JSON.stringify(resources[id]!.Properties?.GroupName)))];
  expect(groups, "both in one schedule group").toHaveLength(1);
  const groupId = (JSON.parse(groups[0]!) as { Ref: string }).Ref;
  expect(resources[groupId]?.Type).toBe("AWS::Scheduler::ScheduleGroup");
  const roleArns = [...new Set(schedules.map((id) => JSON.stringify((resources[id]!.Properties?.Target as { RoleArn: unknown }).RoleArn)))];
  expect(roleArns, "one invoke role").toHaveLength(1);
  const roleId = (JSON.parse(roleArns[0]!) as { "Fn::GetAtt": string[] })["Fn::GetAtt"][0]!;
  expect(resources[roleId]?.Type).toBe("AWS::IAM::Role");
  const policies = ids("AWS::IAM::Policy", (r) => JSON.stringify(r.Properties?.Roles ?? []).includes(roleId));
  for (const id of [...schedules, groupId, roleId, ...policies]) delete resources[id];
  return input;
}
