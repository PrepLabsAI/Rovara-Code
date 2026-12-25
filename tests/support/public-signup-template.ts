// Historical template comparisons keep their original snapshots. Check the exact signup changes
// on the synthesized control plane before reconstructing its former sign-in permissions.
import { expect } from "vitest";
import { INSTALL_ROWS } from "@agentx/contracts";
import { packedPiecesOf, removePackedPieces } from "./broker-environment-template.js";

type Statement = { Action: string; Effect: string; Resource: unknown; Condition?: { "ForAllValues:StringLike"?: { "dynamodb:LeadingKeys"?: string[] } } };
type Resource = { Type: string; Properties: { Environment?: { Variables?: Record<string, unknown> }; PolicyDocument?: { Statement: Statement[] }; Roles?: unknown[] } };

export function withoutPublicSignup<T>(input: T): T {
  const { Resources, Parameters } = input as { Resources: Record<string, Resource>; Parameters: Record<string, unknown> };
  const entries = Object.entries(Resources);
  const functions = entries.filter(([, resource]) => resource.Type === "AWS::Lambda::Function");
  if (!functions.some(([id]) => /^DeveloperSignInFunction[0-9A-F]{8}$/u.test(id))) return input;
  expect(Parameters.RovaraPublicSignup).toStrictEqual({ Type: "String", Default: "off", AllowedValues: ["off", "on"],
    Description: "Enable GitHub workspace creation only when the operator has also opened public signup" });
  const enabled = functions.filter(([, resource]) => resource.Properties.Environment?.Variables?.ROVARA_PUBLIC_SIGNUP !== undefined);
  expect(enabled).toHaveLength(1);
  expect(enabled[0]![0]).toMatch(/^DeveloperSignInFunction[0-9A-F]{8}$/u);
  const env = enabled[0]![1].Properties.Environment!.Variables!;
  expect(env.ROVARA_PUBLIC_SIGNUP).toStrictEqual({ Ref: "RovaraPublicSignup" });
  delete env.ROVARA_PUBLIC_SIGNUP;
  delete Parameters.RovaraPublicSignup;

  const table = entries.find(([id, resource]) => resource.Type === "AWS::DynamoDB::Table" && id.startsWith("DeveloperSignInTable"))![0];
  const check = (action: string, rolePrefix: string, original: string[], added: string[]) => {
    const matches = entries.filter(([, resource]) => resource.Type === "AWS::IAM::Policy")
      .flatMap(([, resource]) => (resource.Properties.PolicyDocument?.Statement ?? []).map((statement) => ({ statement, roles: resource.Properties.Roles })))
      .filter(({ statement }) => statement.Action === action && statement.Condition?.["ForAllValues:StringLike"]?.["dynamodb:LeadingKeys"]?.includes(added[added.length - 1]!));
    expect(matches).toHaveLength(1);
    const { statement, roles } = matches[0]!;
    expect(roles).toEqual([{ Ref: expect.stringMatching(new RegExp(`^${rolePrefix}[0-9A-F]{8}$`, "u")) as unknown }]);
    expect(statement).toStrictEqual({ Action: action, Effect: "Allow", Resource: { "Fn::GetAtt": [table, "Arn"] },
      Condition: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [...original, ...added] }, Null: { "dynamodb:LeadingKeys": "false" } } });
    statement.Condition!["ForAllValues:StringLike"]!["dynamodb:LeadingKeys"] = original;
  };
  check("dynamodb:ConditionCheckItem", "DeveloperSignInFunctionServiceRole", ["COMPANY_MEMBER#*", "COMPANY_SELF_SERVE", "DEVELOPER#*", "SESSION#*", "INSTALL_COMPANY"], ["SIGNIN_CLIENTS", "IDLINK_SESSION#*"]);
  check("dynamodb:Query", "DeveloperSignInFunctionServiceRole", ["ORG#org_????????????????????#MEMBERS", "ORG#org_????????????????????#PREAPPROVAL", "COMPANY_INVITE_CODES", "SIGNIN_LINKS#*", "PERSON_SECURITY#*"], ["JOIN_REQUEST_BY_PERSON#*"]);
  check("dynamodb:ConditionCheckItem", "BrokerServiceRole", ["COMPANY_MEMBER#*"], ["SESSION#*", "ORG#org_plg1????????????????#COMPANY", "ORG#org_inv1????????????????#COMPANY"]);
  // Public compute is opt-in, and the budget alarms must cover the same deployment as its existing capacity alarm.
  const publicRunsRow = INSTALL_ROWS.find((row) => row.install.part === "control-plane" && row.install.parameter === "PublicRuns")!;
  expect(Parameters.PublicRuns).toStrictEqual({ Type: "String", Default: "off", AllowedValues: ["off", "on"], Description: publicRunsRow.words });
  // The broker carries the switch only inside its packed settings (`pr`); the dispatcher and the two session functions carry it whole.
  const runFlags = functions.filter(([, resource]) => resource.Properties.Environment?.Variables?.ROVARA_PUBLIC_RUNS !== undefined);
  expect(runFlags.map(([id]) => id.replace(/[0-9A-F]{8}$/u, "")).sort()).toEqual(["Dispatcher", "SessionsReaper", "SessionsSteps"]);
  for (const [, resource] of runFlags) {
    const variables = resource.Properties.Environment!.Variables!;
    expect(variables.ROVARA_PUBLIC_RUNS).toStrictEqual({ Ref: "PublicRuns" });
    delete variables.ROVARA_PUBLIC_RUNS;
  }
  const brokers = functions.filter(([id]) => /^Broker[0-9A-F]{8}$/u.test(id));
  expect(brokers).toHaveLength(1);
  const brokerVariables = brokers[0]![1].Properties.Environment!.Variables!;
  expect(packedPiecesOf(brokerVariables.AGENTX_SETTINGS).get("pr")).toStrictEqual({ Ref: "PublicRuns" });
  removePackedPieces(brokerVariables, "AGENTX_SETTINGS", ["pr"]);
  delete Parameters.PublicRuns;
  const baseline = entries.find(([id]) => /^MachineStartShortageAlarm[0-9A-F]{8}$/u.test(id))![1].Properties as Record<string, unknown>;
  for (const [metric, description] of [
    ["PublicMachineWarning", "A workspace or the public pool used at least 80% of its UTC machine budget."],
    ["PublicMachineMeterError", "Check public machine holds immediately. Pause public runs until reconciliation succeeds."],
    ["PublicMachineStopSlow", "A public machine is still stopping after the end of its hold. Public starts wait; the pool pauses by itself if it is still there after the grace period. Check the instance and its session."],
  ] as const) {
    const alarms = entries.filter(([id]) => new RegExp(`^${metric}Alarm[0-9A-F]{8}$`, "u").test(id));
    expect(alarms).toHaveLength(1);
    const [id, resource] = alarms[0]!;
    expect(resource).toStrictEqual({ Type: "AWS::CloudWatch::Alarm", Properties: {
      AlarmActions: baseline.AlarmActions, AlarmDescription: description, AlarmName: String(baseline.AlarmName).replace(/MachineStartShortage$/u, metric),
      ComparisonOperator: "GreaterThanOrEqualToThreshold", EvaluationPeriods: 1, MetricName: metric, Namespace: baseline.Namespace,
      Period: 60, Statistic: "Sum", ...(baseline.Tags === undefined ? {} : { Tags: baseline.Tags }), Threshold: 1, TreatMissingData: "notBreaching",
    } });
    delete Resources[id];
  }
  return input;
}
