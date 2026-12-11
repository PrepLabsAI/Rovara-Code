import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { MATRIX_BUILDSPEC, MATRIX_PROJECT, MATRIX_TOKEN_VARIABLES, MatrixRunnerStack, matrixRunnerProblems, matrixRunnerPropsFromEnv, type MatrixRunnerProps } from "../../infra/lib/matrix-runner.js";

// The beta matrix's CodeBuild project: beta account only, started by hand, three tokens resolved by CodeBuild at run time, a role that can do almost nothing, and not part of the production app.
const BETA = "111122223333";
const REGION = "us-east-1";
const props = (): MatrixRunnerProps => ({
  betaAccountId: BETA, region: REGION, env: { account: BETA, region: REGION },
  githubConnectionArn: `arn:aws:codeconnections:${REGION}:${BETA}:connection/11111111-2222-3333-4444-555555555555`,
  ownerTokenSecretArn: `arn:aws:secretsmanager:${REGION}:${BETA}:secret:rovara-matrix/owner-AbCdEf`,
  hiddenTokenSecretArn: `arn:aws:secretsmanager:${REGION}:${BETA}:secret:rovara-matrix/hidden-GhIjKl`,
  fixtureTokenSecretArn: `arn:aws:secretsmanager:${REGION}:${BETA}:secret:rovara-matrix/fixtures-MnOpQr`,
  configParameterName: "/rovara/beta-matrix/config", codeShaParameterName: "/agentx/release/code-released/beta", cloudStackName: "ExampleBetaWeb",
});

type Resource = { Properties: Record<string, unknown> };
type Statement = { Sid?: string; Effect: string; Action: string | string[]; Resource: unknown };

describe("the beta matrix runner stack", () => {
  const template = Template.fromStack(new MatrixRunnerStack(new App(), "RovaraBetaMatrixRunner", props()));
  const json = template.toJSON() as { Resources: Record<string, Resource> };
  const resources = (type: string): Resource[] => Object.values(template.findResources(type) as Record<string, Resource>);
  const statements = (): Statement[] => resources("AWS::IAM::Policy").flatMap((policy) => (policy.Properties.PolicyDocument as { Statement: Statement[] }).Statement);

  it("is one x86 CodeBuild project named rovara-beta-matrix, started by hand: no webhook, one build at a time, 120 minutes", () => {
    expect(Object.keys(template.findResources("AWS::CodeBuild::Project"))).toHaveLength(1);
    template.hasResourceProperties("AWS::CodeBuild::Project", {
      Name: MATRIX_PROJECT, ConcurrentBuildLimit: 1, TimeoutInMinutes: 120,
      Environment: { Type: "LINUX_CONTAINER", ComputeType: "BUILD_GENERAL1_LARGE", Image: "aws/codebuild/amazonlinux-x86_64-standard:5.0", PrivilegedMode: true },
      Source: { Type: "GITHUB", Location: "https://github.com/PrepLabsAI/Rovara-Code", Auth: { Type: "CODECONNECTIONS" } },
    });
    const [project] = resources("AWS::CodeBuild::Project");
    expect(project!.Properties.Triggers).toBeUndefined();
    expect(Object.keys(template.findResources("AWS::Events::Rule"))).toHaveLength(0);
  });

  it("resolves the three tokens from Secrets Manager by CodeBuild at run time, and the config from a parameter: no value in the template", () => {
    const [project] = resources("AWS::CodeBuild::Project");
    const variables = (project!.Properties.Environment as { EnvironmentVariables: Array<{ Name: string; Type: string; Value: string }> }).EnvironmentVariables;
    const secretVariables = variables.filter((variable) => variable.Type === "SECRETS_MANAGER");
    expect(secretVariables.map((variable) => variable.Name).sort()).toEqual(Object.values(MATRIX_TOKEN_VARIABLES).sort());
    expect(secretVariables.every((variable) => variable.Value.startsWith("arn:aws:secretsmanager:"))).toBe(true);
    expect(variables.find((variable) => variable.Name === "MATRIX_CONFIG_JSON")).toMatchObject({ Type: "PARAMETER_STORE", Value: "/rovara/beta-matrix/config" });
    expect(variables.filter((variable) => variable.Type === "PLAINTEXT").every((variable) => !/token|secret|key/iu.test(variable.Name))).toBe(true);
    expect(JSON.stringify(json)).not.toMatch(/get-secret-value|batch-get-secret-value/u);
  });

  it("lets the role do exactly seven kinds of thing, each on named resources: logs, its bucket, the connection, three secrets, two parameters, one stack", () => {
    const allowed = [/^logs:/u, /^s3:/u, /^codeconnections:/u, /^codestar-connections:/u, /^secretsmanager:GetSecretValue$/u, /^ssm:GetParameters?$/u, /^cloudformation:DescribeStacks$/u];
    for (const statement of statements()) {
      expect(statement.Effect).toBe("Allow");
      for (const action of [statement.Action].flat()) expect(allowed.some((pattern) => pattern.test(action)), action).toBe(true);
      expect(JSON.stringify(statement.Resource), statement.Sid).not.toBe('"*"');
    }
    const secrets = statements().find((statement) => statement.Sid === "ResolveTheThreeTokens")!;
    expect(secrets.Resource).toEqual(Object.values(props()).filter((value) => typeof value === "string" && value.includes(":secret:")));
    const pair = statements().find((statement) => statement.Sid === "ReadTheCloudCommit")!;
    expect(JSON.stringify(pair.Resource)).toContain(`stack/ExampleBetaWeb/`);
  });

  it("can write only to its own bucket and logs: the bucket policy grants put, never delete, and the bucket is private, encrypted, versioned and kept", () => {
    const actions = statements().flatMap((statement) => [statement.Action].flat());
    expect(actions.some((action) => /Delete|PutBucketPolicy|PutObjectAcl/u.test(action))).toBe(false);
    template.hasResourceProperties("AWS::S3::Bucket", { PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true }, VersioningConfiguration: { Status: "Enabled" } });
    template.hasResource("AWS::S3::Bucket", { DeletionPolicy: "Retain" });
    template.hasResourceProperties("AWS::S3::BucketPolicy", { PolicyDocument: { Statement: [{ Effect: "Deny", Condition: { Bool: { "aws:SecureTransport": "false" } } }] } });
  });

  it("is assumable only by CodeBuild, from this account, for this project", () => {
    const [role] = resources("AWS::IAM::Role");
    const trust = (role!.Properties.AssumeRolePolicyDocument as { Statement: Array<{ Principal: unknown; Condition: unknown }> }).Statement;
    expect(trust).toHaveLength(1);
    expect(trust[0]!.Principal).toEqual({ Service: "codebuild.amazonaws.com" });
    const condition = trust[0]!.Condition as { StringEquals: unknown; ArnLike: unknown };
    expect(condition.StringEquals).toEqual({ "aws:SourceAccount": BETA });
    expect(JSON.stringify(condition.ArnLike)).toContain(`:codebuild:${REGION}:${BETA}:project/${MATRIX_PROJECT}`);
  });

  it("runs the driver with the cells and trials it is started with, and leaves its output as the build's artifact; a red gate does not fail the build", () => {
    expect(MATRIX_BUILDSPEC).toContain("scripts/matrix/run.ts");
    expect(MATRIX_BUILDSPEC).toContain("--trials");
    expect(MATRIX_BUILDSPEC).toContain("MATRIX_CELLS");
    expect(MATRIX_BUILDSPEC).not.toContain("--require-pass");
    expect(MATRIX_BUILDSPEC).toContain("matrix-out/**/*");
    expect(MATRIX_BUILDSPEC).not.toMatch(/secretsmanager|get-secret|echo \$MATRIX_/iu);
    template.hasResourceProperties("AWS::CodeBuild::Project", { Artifacts: { Type: "S3", Packaging: "NONE" } });
  });

  it("is not part of the production app", () => {
    expect(buildAgentXApp().node.tryFindChild("RovaraBetaMatrixRunner")).toBeUndefined();
  });
});

describe("the matrix runner's props", () => {
  it("are refused when an ARN is in another account, a value is malformed, or two tokens are one secret", () => {
    expect(matrixRunnerProblems(props())).toEqual([]);
    expect(matrixRunnerProblems({ ...props(), ownerTokenSecretArn: `arn:aws:secretsmanager:${REGION}:999999999999:secret:x-AbCdEf` })).toEqual(["ownerTokenSecretArn is not in the beta account: the matrix reads beta's secrets and connection only"]);
    expect(matrixRunnerProblems({ ...props(), githubConnectionArn: `arn:aws:codeconnections:${REGION}:999999999999:connection/11111111-2222-3333-4444-555555555555` })).toHaveLength(1);
    expect(matrixRunnerProblems({ ...props(), betaAccountId: "abc" }).length).toBeGreaterThan(0);
    expect(matrixRunnerProblems({ ...props(), hiddenTokenSecretArn: props().ownerTokenSecretArn })).toContain("the owner, hidden-repo and fixture tokens must be three different secrets");
    expect(matrixRunnerProblems({ ...props(), configParameterName: "no-slash" })).toContain("configParameterName must be an SSM parameter name starting with /");
  });

  it("refuse a secret ARN in a sentence without repeating it", () => {
    const bad = `arn:aws:secretsmanager:${REGION}:999999999999:secret:private-name-AbCdEf`;
    expect(matrixRunnerProblems({ ...props(), ownerTokenSecretArn: bad }).join(" ")).not.toContain("private-name");
  });

  it("are read from the environment, with nothing defaulted: a missing name is a refusal naming it", () => {
    const base = props();
    const env = {
      MATRIX_BETA_ACCOUNT_ID: BETA, MATRIX_REGION: REGION, MATRIX_GITHUB_CONNECTION_ARN: base.githubConnectionArn, MATRIX_OWNER_TOKEN_SECRET_ARN: base.ownerTokenSecretArn, MATRIX_HIDDEN_TOKEN_SECRET_ARN: base.hiddenTokenSecretArn,
      MATRIX_FIXTURE_TOKEN_SECRET_ARN: base.fixtureTokenSecretArn, MATRIX_CONFIG_PARAMETER: base.configParameterName, MATRIX_CODE_SHA_PARAMETER: base.codeShaParameterName, MATRIX_CLOUD_STACK: base.cloudStackName,
    };
    expect(matrixRunnerPropsFromEnv(env)).toMatchObject({ betaAccountId: BETA, env: { account: BETA, region: REGION } });
    expect(() => matrixRunnerPropsFromEnv({ ...env, MATRIX_REGION: undefined })).toThrow("MATRIX_REGION");
    expect(() => matrixRunnerPropsFromEnv({ ...env, MATRIX_OWNER_TOKEN_SECRET_ARN: `arn:aws:secretsmanager:${REGION}:999999999999:secret:x-AbCdEf` })).toThrow("not in the beta account");
  });

  it("make the stack throw before it builds anything", () => {
    expect(() => new MatrixRunnerStack(new App(), "X", { ...props(), betaAccountId: "nope" })).toThrow("the matrix runner is refused");
  });
});
