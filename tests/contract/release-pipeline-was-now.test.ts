// Release data, was / now / same: the production preflight, which runs BEFORE the approval gate, compares every install parameter the release sets with the live control plane and puts the result in the
// approval summary, so the approver sees it before approving. Read-only (DescribeStacks on the control plane stack); beta's preflight and the other stages are unchanged. Synthesized template only: no AWS.
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import {
  AGENTX_PRODUCTION_APPROVAL_ACTION,
  AGENTX_PRODUCTION_CODE_PREFLIGHT_PROJECT_NAME,
  AGENTX_BETA_CODE_PREFLIGHT_PROJECT_NAME,
  AGENTX_PRODUCTION_STAGE,
  AGENTX_RELEASE_PROJECT_NAME,
  CODE_PREFLIGHT_NAMESPACE,
  RELEASE_PARAMETER_CHANGES_VARIABLE,
  ReleasePipelineStack,
  releaseParameterChangesCommands,
} from "../../infra/lib/release-pipeline.js";

interface Statement { Effect: string; Action?: string | string[]; Resource?: unknown; Sid?: string }
interface Resource { Type: string; Properties: Record<string, unknown> }

const template = Template.fromStack(new ReleasePipelineStack(new App(), "WasNowPipeline", { env: { region: "us-east-1" } }));
const resources = template.toJSON().Resources as Record<string, Resource>;
const project = (name: string): { Properties: { Source: { BuildSpec: string }; Environment: { EnvironmentVariables?: Array<{ Name: string }> }; ServiceRole: { "Fn::GetAtt": [string] } } } =>
  Object.values(template.findResources("AWS::CodeBuild::Project")).find((candidate) => (candidate.Properties as { Name?: string }).Name === name) as never;
const pipeline = (Object.values(template.findResources("AWS::CodePipeline::Pipeline"))[0] as { Properties: { Stages: Array<{ Name: string; Actions: Array<{ Name: string; Configuration: Record<string, unknown> }> }> } }).Properties;
const approval = pipeline.Stages.find((stage) => stage.Name === AGENTX_PRODUCTION_STAGE)!.Actions.find((action) => action.Name === AGENTX_PRODUCTION_APPROVAL_ACTION)!;
/** A template value as text: a string as it is, an intrinsic join joined, any other token as a placeholder (the build spec holds parameter references). */
const flat = (value: unknown): string => {
  if (typeof value === "string") return value;
  const join = (value as { "Fn::Join"?: [string, unknown[]] } | undefined)?.["Fn::Join"];
  return join === undefined ? "<token>" : join[1].map(flat).join(join[0]);
};
const spec = (name: string): { env: { variables: Record<string, string>; "exported-variables": string[] }; phases: { build: { commands: string[] } } } => JSON.parse(flat(project(name).Properties.Source.BuildSpec)) as never;
const statementsOf = (roleId: string): Statement[] =>
  Object.values(resources).flatMap((resource) => {
    const document = resource.Properties.PolicyDocument as { Statement?: Statement[] } | undefined;
    const roles = (resource.Properties.Roles ?? []) as Array<{ Ref?: string }>;
    return resource.Type === "AWS::IAM::Policy" && roles.some((role) => role.Ref === roleId) ? (document?.Statement ?? []) : [];
  });

describe("the production preflight shows the install parameters' was / now / same before the approval", () => {
  it("runs the report first, never fails the preflight, and exports the one-line result", () => {
    const build = spec(AGENTX_PRODUCTION_CODE_PREFLIGHT_PROJECT_NAME).phases.build.commands;
    expect(build.slice(0, 3)).toEqual(releaseParameterChangesCommands());
    expect(build[1]).toContain('npx tsx scripts/release-was-now.ts --environment production --region "$AWS_REGION" --summary');
    expect(build[1]).toContain(`|| ${RELEASE_PARAMETER_CHANGES_VARIABLE}=`);
    expect(build[0]).toContain("||");
    const built = spec(AGENTX_PRODUCTION_CODE_PREFLIGHT_PROJECT_NAME);
    expect(built.env["exported-variables"]).toContain(RELEASE_PARAMETER_CHANGES_VARIABLE);
    expect(built.env.variables[RELEASE_PARAMETER_CHANGES_VARIABLE]).toBe("not compared");
  });

  it("the approval summary carries it, from the production preflight's namespace", () => {
    expect(String(approval.Configuration.CustomData)).toContain(`#{${CODE_PREFLIGHT_NAMESPACE.production}.${RELEASE_PARAMETER_CHANGES_VARIABLE}}`);
  });

  it("only the production preflight does it, and its role can only read the control plane stack for it", () => {
    const beta = spec(AGENTX_BETA_CODE_PREFLIGHT_PROJECT_NAME);
    expect(beta.env["exported-variables"]).not.toContain(RELEASE_PARAMETER_CHANGES_VARIABLE);
    expect(beta.phases.build.commands.join("\n")).not.toContain("release-was-now");
    const roleId = project(AGENTX_PRODUCTION_CODE_PREFLIGHT_PROJECT_NAME).Properties.ServiceRole["Fn::GetAtt"][0];
    const read = statementsOf(roleId).filter((statement) => statement.Sid === "ReadControlPlaneParameters");
    expect(read).toHaveLength(1);
    expect([read[0]!.Action].flat()).toEqual(["cloudformation:DescribeStacks"]);
    expect(JSON.stringify(read[0]!.Resource)).toContain("stack/AgentXControlPlane/*");
    const betaRoleId = project(AGENTX_BETA_CODE_PREFLIGHT_PROJECT_NAME).Properties.ServiceRole["Fn::GetAtt"][0];
    expect(statementsOf(betaRoleId).some((statement) => statement.Sid === "ReadControlPlaneParameters")).toBe(false);
  });

  it("the production release project is told which account is beta, never given the beta role ARN", () => {
    const text = flat(project(AGENTX_RELEASE_PROJECT_NAME).Properties.Source.BuildSpec);
    expect(text).toContain("BETA_ACCOUNT_ID");
    expect(text).not.toContain("BETA_RELEASE_ROLE_ARN");
  });
});
