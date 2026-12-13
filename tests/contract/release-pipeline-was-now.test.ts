// Release data, was / now / same: the install parameters' report runs BEFORE the approval gate, as its own action with its own role (not in the Code Preflight, whose role reads and decrypts the private port-guard names),
// and puts the result in the approval summary. Its role holds a read of the control plane and runtime stacks, logs, the read-only clone and the artifact read: no KMS, no SSM, no names, no secret, no write.
// Synthesized template only: no AWS.
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import {
  AGENTX_PRODUCTION_APPROVAL_ACTION,
  AGENTX_PRODUCTION_CODE_PREFLIGHT_PROJECT_NAME,
  AGENTX_BETA_CODE_PREFLIGHT_PROJECT_NAME,
  AGENTX_PRODUCTION_PARAMETER_REPORT_ACTION,
  AGENTX_PRODUCTION_PARAMETER_REPORT_PROJECT_NAME,
  AGENTX_PRODUCTION_STAGE,
  AGENTX_RELEASE_PROJECT_NAME,
  PARAMETER_REPORT_NAMESPACE,
  RELEASE_PARAMETER_CHANGES_VARIABLE,
  ReleasePipelineStack,
} from "../../infra/lib/release-pipeline.js";

interface Statement { Effect: string; Action?: string | string[]; Resource?: unknown; Sid?: string }
interface Resource { Type: string; Properties: Record<string, unknown> }
interface Action { Name: string; RunOrder: number; Namespace?: string; Configuration: Record<string, unknown> }

const template = Template.fromStack(new ReleasePipelineStack(new App(), "WasNowPipeline", { env: { region: "us-east-1" } }));
const resources = template.toJSON().Resources as Record<string, Resource>;
const project = (name: string): { Properties: { Source: { BuildSpec: unknown }; ServiceRole: { "Fn::GetAtt": [string] } } } =>
  Object.values(template.findResources("AWS::CodeBuild::Project")).find((candidate) => (candidate.Properties as { Name?: string }).Name === name) as never;
const production = (Object.values(template.findResources("AWS::CodePipeline::Pipeline"))[0] as { Properties: { Stages: Array<{ Name: string; Actions: Action[] }> } }).Properties.Stages.find((stage) => stage.Name === AGENTX_PRODUCTION_STAGE)!;
const approval = production.Actions.find((action) => action.Name === AGENTX_PRODUCTION_APPROVAL_ACTION)!;
const report = production.Actions.find((action) => action.Name === AGENTX_PRODUCTION_PARAMETER_REPORT_ACTION)!;
/** A template value as text: a string as it is, an intrinsic join joined, any other token as a placeholder. */
const flat = (value: unknown): string => {
  if (typeof value === "string") return value;
  const join = (value as { "Fn::Join"?: [string, unknown[]] } | undefined)?.["Fn::Join"];
  return join === undefined ? "<token>" : join[1].map(flat).join(join[0]);
};
const spec = (name: string): { env: { variables: Record<string, string>; "exported-variables": string[] }; phases: { install: { commands: string[] }; build: { commands: string[] } } } => JSON.parse(flat(project(name).Properties.Source.BuildSpec)) as never;
const policyOf = (roleId: string): Statement[] =>
  Object.values(resources).flatMap((resource) => {
    const roles = (resource.Properties.Roles ?? []) as Array<{ Ref?: string }>;
    return resource.Type === "AWS::IAM::Policy" && roles.some((role) => role.Ref === roleId) ? ((resource.Properties.PolicyDocument as { Statement: Statement[] }).Statement) : [];
  });
const actionsOf = (statements: Statement[]): string[] => statements.filter((statement) => statement.Effect === "Allow").flatMap((statement) => [statement.Action ?? []].flat());
const roleOf = (name: string): string => project(name).Properties.ServiceRole["Fn::GetAtt"][0];

describe("the install parameters' was / now / same is shown before the approval, by its own read-only action", () => {
  it("runs as its own action after the Code Preflight and before the approval, with its own project", () => {
    expect(production.Actions.map((action) => `${action.RunOrder}:${action.Name}`).slice(0, 3)).toEqual(["1:CodePreflight", `2:${AGENTX_PRODUCTION_PARAMETER_REPORT_ACTION}`, `3:${AGENTX_PRODUCTION_APPROVAL_ACTION}`]);
    expect(report.Namespace).toBe(PARAMETER_REPORT_NAMESPACE);
    expect(JSON.stringify(report.Configuration.ProjectName)).toContain("ProductionParameterReport");
    expect(JSON.stringify(report.Configuration.ProjectName)).not.toContain("CodePreflight");
  });

  it("the approval summary carries it, from the report's namespace", () => {
    expect(String(approval.Configuration.CustomData)).toContain(`#{${PARAMETER_REPORT_NAMESPACE}.${RELEASE_PARAMETER_CHANGES_VARIABLE}}`);
  });

  it("the report runs the script, never fails the build, and exports the one-line result", () => {
    const built = spec(AGENTX_PRODUCTION_PARAMETER_REPORT_PROJECT_NAME);
    expect(built.phases.build.commands[0]).toContain("npm ci --ignore-scripts");
    expect(built.phases.build.commands[0]).toContain("||");
    expect(built.phases.build.commands[1]).toContain('npx tsx scripts/release-was-now.ts --environment production --region "$AWS_REGION" --summary');
    expect(built.phases.build.commands[1]).toContain(`|| ${RELEASE_PARAMETER_CHANGES_VARIABLE}=`);
    expect(built.env["exported-variables"]).toEqual([RELEASE_PARAMETER_CHANGES_VARIABLE]);
    expect(built.env.variables[RELEASE_PARAMETER_CHANGES_VARIABLE]).toBe("not compared");
  });

  it("its role reads the control plane stack and the runtime stack and nothing else of CloudFormation, and has no KMS, SSM, secret or port-guard names access, and no write", () => {
    const statements = policyOf(roleOf(AGENTX_PRODUCTION_PARAMETER_REPORT_PROJECT_NAME));
    const granted = actionsOf(statements);
    expect(granted.length).toBeGreaterThan(0);
    for (const action of granted) {
      expect(action, "the report's role may only read, log and clone").toMatch(/^(cloudformation:DescribeStacks|logs:(CreateLogGroup|CreateLogStream|PutLogEvents)|codebuild:(CreateReportGroup|CreateReport|UpdateReport|BatchPutTestCases|BatchPutCodeCoverages)|(codeconnections|codestar-connections):UseConnection|s3:(GetObject\*|GetBucket\*|List\*))$/u);
    }
    expect(granted.filter((action) => /^(kms|ssm|secretsmanager|sts|iam|codepipeline|s3:(Put|Delete|Abort))/u.test(action))).toEqual([]);
    const describe = statements.filter((statement) => statement.Sid === "ReadControlPlaneParameters");
    expect(describe).toHaveLength(1);
    expect(JSON.stringify(describe[0]!.Resource)).toContain("stack/AgentXControlPlane/*");
    expect(JSON.stringify(describe[0]!.Resource)).not.toContain("*/*");
    // The runtime stack, read-only and that stack only: its ExecutorImageUri change reaches the approval summary (scripts/release-was-now.ts).
    const runtime = statements.filter((statement) => statement.Sid === "ReadRuntimeParameters");
    expect(runtime).toHaveLength(1);
    expect(runtime[0]!.Action).toBe("cloudformation:DescribeStacks");
    expect(JSON.stringify(runtime[0]!.Resource)).toContain("stack/AgentXProductionRuntime/*");
    expect(JSON.stringify(runtime[0]!.Resource)).not.toMatch(/\*\/\*|AgentXControlPlane|Foundation|Slack/u);
    expect(statements.filter((statement) => [statement.Action ?? []].flat().includes("cloudformation:DescribeStacks"))).toHaveLength(2);
    const text = JSON.stringify(statements);
    expect(text).not.toContain("PortGuardNames");
    expect(text).not.toContain("kms:");
    // The clone is read-only: a UseConnection that needs write permission is denied, on both prefixes.
    expect(statements.filter((statement) => statement.Effect === "Deny")).toHaveLength(2);
  });

  it("the Code Preflight is unchanged by this: no report command, no extra export, no CloudFormation right", () => {
    for (const name of [AGENTX_BETA_CODE_PREFLIGHT_PROJECT_NAME, AGENTX_PRODUCTION_CODE_PREFLIGHT_PROJECT_NAME]) {
      const built = spec(name);
      expect(built.env["exported-variables"]).toEqual(["CODE_LIVE_SHA"]);
      expect(JSON.stringify(built)).not.toContain("release-was-now");
      expect(JSON.stringify(built)).not.toContain("npm ci");
      expect(actionsOf(policyOf(roleOf(name))).filter((action) => action.startsWith("cloudformation:"))).toEqual([]);
    }
  });

  it("the production release project is told which account is beta, never given the beta role ARN", () => {
    const text = flat(project(AGENTX_RELEASE_PROJECT_NAME).Properties.Source.BuildSpec);
    expect(text).toContain("BETA_ACCOUNT_ID");
    expect(text).not.toContain("BETA_RELEASE_ROLE_ARN");
  });
});
