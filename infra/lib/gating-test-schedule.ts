// The gating test's schedule (MODEL-SYSTEM-FINAL-DESIGN 5, slice 2): the same pattern as the daily price and catalog job (an EventBridge rule starting one Fargate task of the gateway stack), two rules:
//   weekly     Mondays 07:00 UTC, every model: a model whose version, the reviewer request and the cases are unchanged is skipped by the runner, so a quiet week costs nothing.
//   new-model  daily 06:30 UTC, an hour after the 06:00 catalog job has listed what exists: `--trigger new-model` measures only a model with no result at all, so a new model is tested within a day.
// OFF BY DEFAULT: the rules exist only when the stack is given `rovaraAi.catalog.gatingTest` as a property. That property is not read from CDK context (rovaraAiContext never sets it), so no
// production deploy has it. Turning it on needs an infra go: the task's image must carry scripts/gating-test and the worker sources, the token secret for Rovara's own payer must be readable by the task role,
// and the ratings and audit writers must be slice 1's store (the JSON-file writers have no durable disk in a Fargate task).
import { aws_ec2 as ec2, aws_ecs as ecs, aws_events as events, aws_events_targets as targets } from "aws-cdk-lib";
import type { Construct } from "constructs";

/** The stack property that turns the schedule on. Today it holds nothing: the caps and the schedule are code (scripts/gating-test and this file). */
export type RovaraAiGatingTestProps = Record<string, never>;

export const GATING_TEST_WEEKLY_SCHEDULE = "cron(0 7 ? * MON *)";
export const GATING_TEST_NEW_MODEL_SCHEDULE = "cron(30 6 * * ? *)";

export const GATING_TEST_TRIGGERS = [
  { id: "GatingTestWeekly", trigger: "weekly", schedule: GATING_TEST_WEEKLY_SCHEDULE, description: "the gating test, weekly, every model (an unchanged model is skipped)" },
  { id: "GatingTestNewModel", trigger: "new-model", schedule: GATING_TEST_NEW_MODEL_SCHEDULE, description: "the gating test, daily, only a model with no result yet" },
] as const;

/** The command a rule starts: the runner with its trigger. Where its files are comes from the task's environment (GATING_TEST_CASES, _MODELS, _RATINGS, _AUDIT). */
export const gatingTestCommand = (trigger: (typeof GATING_TEST_TRIGGERS)[number]["trigger"]): string[] => ["node", "--import", "tsx", "scripts/gating-test/run.ts", "--trigger", trigger, "--live"];

/** Adds the two rules only when the stack was given `rovaraAi.catalog.gatingTest`; otherwise nothing (the default, and always so from CDK context). */
export function maybeAddGatingTestSchedules(scope: Construct, rovaraAi: { catalog?: { gatingTest?: RovaraAiGatingTestProps } } | undefined, input: GatingTestScheduleInput): events.Rule[] {
  return rovaraAi?.catalog?.gatingTest === undefined ? [] : addGatingTestSchedules(scope, input);
}

export interface GatingTestScheduleInput { env: string; cluster: ecs.ICluster; taskDefinition: ecs.ITaskDefinition; containerName: string; securityGroup: ec2.ISecurityGroup }

export function addGatingTestSchedules(scope: Construct, input: GatingTestScheduleInput): events.Rule[] {
  return GATING_TEST_TRIGGERS.map((entry) => new events.Rule(scope, entry.id, {
    description: `Rovara Cloud ${input.env}: ${entry.description}`,
    schedule: events.Schedule.expression(entry.schedule),
    enabled: true,
    targets: [new targets.EcsTask({
      cluster: input.cluster,
      taskDefinition: input.taskDefinition,
      taskCount: 1,
      launchType: ecs.LaunchType.FARGATE,
      subnetSelection: { subnetType: ec2.SubnetType.PUBLIC },
      assignPublicIp: true,
      securityGroups: [input.securityGroup],
      containerOverrides: [{ containerName: input.containerName, command: gatingTestCommand(entry.trigger) }],
    })],
  }));
}
