// The gating test's schedule (MODEL-SYSTEM-FINAL-DESIGN 5, slice 2): the same pattern as the daily price and catalog job (an EventBridge rule starting one Fargate task of the gateway stack), two rules:
//   weekly     Mondays 07:00 UTC, every model: a model whose version, the reviewer request and the cases are unchanged is skipped by the runner, so a quiet week costs nothing.
//   new-model  daily 06:30 UTC, an hour after the 06:00 catalog job has listed what exists: `--trigger new-model` measures only a model with no result at all, so a new model is tested within a day.
// OFF, AND IT CANNOT BE TURNED ON YET. The rules exist only when the stack is given `rovaraAi.catalog.gatingTest` as a property, which CDK context never sets (rovaraAiContext), and giving it FAILS cdk synth
// (maybeAddGatingTestSchedules throws GATING_TEST_NOT_READY) until a task image path is configured here. Today nothing would work if it were on: the only task the rules could start is the price-fetch task,
// whose container is read-only and whose image holds neither scripts/gating-test nor the worker sources. Turning it on needs, all three, with an infra go:
//   1. a task image: its own image (or task definition) that carries scripts/gating-test, the worker and contracts sources and tsx, with a writable working directory, configured in this file;
//   2. the payer token: a task token minted for Rovara's own company, delivered to GATING_TEST_TOKEN_FILE from a secret only the task role can read and renewed every 15 minutes, plus GATING_TEST_ROVARA_COMPANIES
//      (the gateway's GATEWAY_ROVARA_AI_EXEMPT value) so the runner can check the payer, and GATING_TEST_GATEWAY_URL; the runner refuses to call anything without them;
//   3. the store: the ratings and audit writers on slice 1's store (the JSON-file writers have no durable disk in a Fargate task, so every run would start from nothing and the day cap would not hold).
import { aws_ec2 as ec2, aws_ecs as ecs, aws_events as events, aws_events_targets as targets } from "aws-cdk-lib";
import type { Construct } from "constructs";

/** The stack property that would turn the schedule on. Today it holds nothing, and giving it fails synth (see the header): the caps and the schedule are code (scripts/gating-test and this file). */
export type RovaraAiGatingTestProps = Record<string, never>;

/** Why the schedule cannot be turned on yet: thrown at synth when the property is given. */
export const GATING_TEST_NOT_READY = "rovaraAi.catalog.gatingTest cannot be turned on yet: no gating-test task image is configured (infra/lib/gating-test-schedule.ts). It needs (1) a task image carrying scripts/gating-test, the worker sources and tsx with a writable working directory, (2) a payer token for Rovara's own company readable only by the task role, with GATING_TEST_ROVARA_COMPANIES and GATING_TEST_GATEWAY_URL, and (3) the ratings and audit writers on slice 1's store.";
/** The gating test's own task image. Undefined until one is built and reviewed; while undefined the schedule cannot be turned on. */
export const GATING_TEST_TASK_IMAGE = undefined as string | undefined;

export const GATING_TEST_WEEKLY_SCHEDULE = "cron(0 7 ? * MON *)";
export const GATING_TEST_NEW_MODEL_SCHEDULE = "cron(30 6 * * ? *)";

export const GATING_TEST_TRIGGERS = [
  { id: "GatingTestWeekly", trigger: "weekly", schedule: GATING_TEST_WEEKLY_SCHEDULE, description: "the gating test, weekly, every model (an unchanged model is skipped)" },
  { id: "GatingTestNewModel", trigger: "new-model", schedule: GATING_TEST_NEW_MODEL_SCHEDULE, description: "the gating test, daily, only a model with no result yet" },
] as const;

/** The command a rule starts: the runner with its trigger. Where its files are comes from the task's environment (GATING_TEST_CASES, _MODELS, _RATINGS, _AUDIT). */
export const gatingTestCommand = (trigger: (typeof GATING_TEST_TRIGGERS)[number]["trigger"]): string[] => ["node", "--import", "tsx", "scripts/gating-test/run.ts", "--trigger", trigger, "--live"];

/**
 * Nothing unless the stack was given `rovaraAi.catalog.gatingTest` (never so from CDK context). Given it, synth FAILS with GATING_TEST_NOT_READY while no task image is configured, so nobody can flip the flag
 * expecting a working weekly run. Once an image exists, the rules must start a task built from it (not the price-fetch task) and this guard is the place that changes.
 */
export function maybeAddGatingTestSchedules(scope: Construct, rovaraAi: { catalog?: { gatingTest?: RovaraAiGatingTestProps } } | undefined, input: GatingTestScheduleInput): events.Rule[] {
  if (rovaraAi?.catalog?.gatingTest === undefined) return [];
  if (GATING_TEST_TASK_IMAGE === undefined) throw new Error(GATING_TEST_NOT_READY);
  return addGatingTestSchedules(scope, input);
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
