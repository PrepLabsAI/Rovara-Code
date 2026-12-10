// The beta matrix's CodeBuild project (PLAN Appendix D.6, research-testing 7.1): `rovara-beta-matrix`, in the BETA account only. It runs scripts/matrix/run.ts against beta's real API as bot people, scores every trial and
// leaves a scoreboard page and a JSON record in an S3 bucket. Started BY HAND after a beta deploy (no webhook, no schedule, no pipeline stage yet: the trigger and `matrix-verify` come with M5b). Deployed by hand,
// into the beta account, from its own entry point (infra/bin/matrix-runner.ts), so it is not part of the production app and no release deploys it.
//
// SECRETS never enter this template or the build's text. The three tokens (the owner bot, the hidden-repo reader, the fixture-repo writer) are Secrets Manager secrets that CodeBuild itself resolves into environment variables at run
// time (`SECRETS_MANAGER` variables: the build's logs mask them, and the driver reads only the variable NAMES its config holds). The role may read exactly those three secrets and nothing else in Secrets Manager.
// Locally the same run goes under `asm-exec`; this is the same rule (resolve at run time, never in context) with the service doing the resolving.
//
// WHAT THE ROLE CAN DO, and no more: write this project's logs and bucket; use the GitHub connection (to read the public Code repo, as the CI runner does); read the three secrets, the config parameter and the code-pair
// parameter; describe the one web stack whose output names the Cloud commit. No write to anything in the account but its own bucket, and no other account is named anywhere.
//
// PRIVILEGED MODE is on because the hidden oracle runs the pull request's code in a throw-away container with no network and no capabilities (scripts/matrix/oracle.ts). That code comes from a test agent working on a test
// fixture, in a build whose role is the narrow one above; the container gets no environment, no credentials and no mounts but its own checkout.
import { Duration, RemovalPolicy, Stack, type StackProps, aws_codebuild as codebuild, aws_iam as iam, aws_logs as logs, aws_s3 as s3 } from "aws-cdk-lib";
import type { Construct } from "constructs";
import { AGENTX_RELEASE_REPOSITORY_NAME, AGENTX_RELEASE_REPOSITORY_OWNER } from "./release-pipeline.js";

export const MATRIX_PROJECT = "rovara-beta-matrix";
/** The environment variables the driver's config names (`tokenEnv`); CodeBuild fills them from the three secrets. */
export const MATRIX_TOKEN_VARIABLES = { owner: "MATRIX_OWNER_TOKEN", hidden: "MATRIX_HIDDEN_TOKEN", fixtures: "MATRIX_FIXTURE_TOKEN" } as const;

export interface MatrixRunnerProps extends StackProps {
  /** The beta account's id: every ARN below must be in it. */
  betaAccountId: string;
  region: string;
  /** A CodeConnections GitHub connection in the beta account that can read the Code repository. */
  githubConnectionArn: string;
  ownerTokenSecretArn: string;
  hiddenTokenSecretArn: string;
  fixtureTokenSecretArn: string;
  /** An SSM String parameter holding the driver's config JSON (hosts, project names, fixture repos; no secret). */
  configParameterName: string;
  /** The SSM parameter that holds the Code commit live on beta (the pair's first half). */
  codeShaParameterName: string;
  /** The beta web stack whose `DeployedCloudSha` output is the pair's second half. */
  cloudStackName: string;
}

const ACCOUNT = /^[0-9]{12}$/u;
const SECRET_ARN = /^arn:aws:secretsmanager:[a-z0-9-]+:([0-9]{12}):secret:[A-Za-z0-9/_+=.@-]+$/u;
const CONNECTION_ARN = /^arn:aws:(?:codeconnections|codestar-connections):[a-z0-9-]+:([0-9]{12}):connection\/[0-9a-f-]{36}$/u;
const PARAMETER = /^\/[A-Za-z0-9_.\-/]+$/u;
const STACK = /^[A-Za-z][A-Za-z0-9-]{0,127}$/u;

/** The problems with the props: a malformed value, or an ARN in another account (the matrix is beta only, and its secrets and connection must be too). Sentences never repeat a secret's ARN. */
export function matrixRunnerProblems(props: MatrixRunnerProps): string[] {
  const problems: string[] = [];
  if (!ACCOUNT.test(props.betaAccountId)) problems.push("betaAccountId must be a 12-digit account id");
  if (!/^[a-z]{2}-[a-z]+-[0-9]$/u.test(props.region)) problems.push("region must be an AWS region such as us-east-1");
  const arns: Array<[string, string, RegExp]> = [
    ["githubConnectionArn", props.githubConnectionArn, CONNECTION_ARN], ["ownerTokenSecretArn", props.ownerTokenSecretArn, SECRET_ARN],
    ["hiddenTokenSecretArn", props.hiddenTokenSecretArn, SECRET_ARN], ["fixtureTokenSecretArn", props.fixtureTokenSecretArn, SECRET_ARN],
  ];
  for (const [name, value, pattern] of arns) {
    const match = pattern.exec(value);
    if (match === null) problems.push(`${name} is not a valid ARN`);
    else if (match[1] !== props.betaAccountId) problems.push(`${name} is not in the beta account: the matrix reads beta's secrets and connection only`);
  }
  if (new Set([props.ownerTokenSecretArn, props.hiddenTokenSecretArn, props.fixtureTokenSecretArn]).size !== 3) problems.push("the owner, hidden-repo and fixture tokens must be three different secrets");
  for (const [name, value] of [["configParameterName", props.configParameterName], ["codeShaParameterName", props.codeShaParameterName]] as const) if (!PARAMETER.test(value)) problems.push(`${name} must be an SSM parameter name starting with /`);
  if (!STACK.test(props.cloudStackName)) problems.push("cloudStackName must be a stack name");
  return problems;
}

/** The props from the environment of the deploying person (infra/bin/matrix-runner.ts). Nothing has a default: a missing value is a refusal naming the variable. */
export function matrixRunnerPropsFromEnv(env: Readonly<Record<string, string | undefined>>): MatrixRunnerProps {
  const names = {
    betaAccountId: "MATRIX_BETA_ACCOUNT_ID", region: "MATRIX_REGION", githubConnectionArn: "MATRIX_GITHUB_CONNECTION_ARN", ownerTokenSecretArn: "MATRIX_OWNER_TOKEN_SECRET_ARN",
    hiddenTokenSecretArn: "MATRIX_HIDDEN_TOKEN_SECRET_ARN", fixtureTokenSecretArn: "MATRIX_FIXTURE_TOKEN_SECRET_ARN", configParameterName: "MATRIX_CONFIG_PARAMETER",
    codeShaParameterName: "MATRIX_CODE_SHA_PARAMETER", cloudStackName: "MATRIX_CLOUD_STACK",
  } as const;
  const missing = Object.values(names).filter((name) => (env[name] ?? "") === "");
  if (missing.length > 0) throw new Error(`the matrix runner needs these environment variables: ${missing.join(", ")}`);
  const value = (key: keyof typeof names): string => env[names[key]]!;
  const props: MatrixRunnerProps = {
    betaAccountId: value("betaAccountId"), region: value("region"), githubConnectionArn: value("githubConnectionArn"), ownerTokenSecretArn: value("ownerTokenSecretArn"),
    hiddenTokenSecretArn: value("hiddenTokenSecretArn"), fixtureTokenSecretArn: value("fixtureTokenSecretArn"), configParameterName: value("configParameterName"),
    codeShaParameterName: value("codeShaParameterName"), cloudStackName: value("cloudStackName"), env: { account: value("betaAccountId"), region: value("region") },
  };
  const problems = matrixRunnerProblems(props);
  if (problems.length > 0) throw new Error(`the matrix runner is refused:\n- ${problems.join("\n- ")}`);
  return props;
}

/** The build's script. It runs the driver and leaves its output; a red gate is a result in the page, not a failed build (only "could not run", exit 2, fails it). */
export const MATRIX_BUILDSPEC = [
  "version: 0.2",
  "env:",
  "  shell: bash",
  "phases:",
  "  install:",
  "    runtime-versions:",
  "      nodejs: 22",
  "    commands:",
  "      - npm ci --ignore-scripts --no-audit --no-fund",
  "  build:",
  "    commands:",
  "      - printf '%s' \"$MATRIX_CONFIG_JSON\" > matrix-config.json",
  "      - 'npx tsx scripts/matrix/run.ts --config matrix-config.json --out-dir matrix-out --trials \"${MATRIX_TRIALS:-1}\" ${MATRIX_CELLS:+--cells \"$MATRIX_CELLS\"}'",
  "artifacts:",
  "  files:",
  "    - 'matrix-out/**/*'",
].join("\n");

export class MatrixRunnerStack extends Stack {
  constructor(scope: Construct, id: string, props: MatrixRunnerProps) {
    super(scope, id, props);
    const problems = matrixRunnerProblems(props);
    if (problems.length > 0) throw new Error(`the matrix runner is refused:\n- ${problems.join("\n- ")}`);
    const partition = this.partition;
    const logGroup = new logs.LogGroup(this, "Logs", { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.RETAIN });
    // Scoreboards and records are small and are the proof a promote reads: kept, versioned, private.
    const output = new s3.Bucket(this, "Output", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, encryption: s3.BucketEncryption.S3_MANAGED, enforceSSL: true, versioned: true,
      lifecycleRules: [{ noncurrentVersionExpiration: Duration.days(90) }], removalPolicy: RemovalPolicy.RETAIN,
    });
    const role = new iam.Role(this, "Role", {
      // Only this project may assume it, in this account (the confused-deputy lock; the project's name is fixed, so no reference to the project is needed).
      assumedBy: new iam.ServicePrincipal("codebuild.amazonaws.com").withConditions({
        StringEquals: { "aws:SourceAccount": props.betaAccountId },
        ArnLike: { "aws:SourceArn": `arn:${partition}:codebuild:${props.region}:${props.betaAccountId}:project/${MATRIX_PROJECT}` },
      }),
      description: "The beta matrix driver: its logs and bucket, the GitHub connection, three secrets, two parameters and one stack's outputs",
    });
    logGroup.grantWrite(role);
    output.grantPut(role);
    const parameterArn = (name: string): string => `arn:${partition}:ssm:${props.region}:${props.betaAccountId}:parameter${name}`;
    role.addToPolicy(new iam.PolicyStatement({
      sid: "UseGitHubConnection",
      actions: ["codeconnections:UseConnection", "codeconnections:GetConnectionToken", "codeconnections:GetConnection", "codestar-connections:UseConnection", "codestar-connections:GetConnectionToken", "codestar-connections:GetConnection"],
      resources: [props.githubConnectionArn],
    }));
    role.addToPolicy(new iam.PolicyStatement({ sid: "ResolveTheThreeTokens", actions: ["secretsmanager:GetSecretValue"], resources: [props.ownerTokenSecretArn, props.hiddenTokenSecretArn, props.fixtureTokenSecretArn] }));
    role.addToPolicy(new iam.PolicyStatement({ sid: "ReadConfigAndPairParameters", actions: ["ssm:GetParameter", "ssm:GetParameters"], resources: [parameterArn(props.configParameterName), parameterArn(props.codeShaParameterName)] }));
    role.addToPolicy(new iam.PolicyStatement({ sid: "ReadTheCloudCommit", actions: ["cloudformation:DescribeStacks"], resources: [`arn:${partition}:cloudformation:${props.region}:${props.betaAccountId}:stack/${props.cloudStackName}/*`] }));
    const secret = (name: string, arn: string): codebuild.CfnProject.EnvironmentVariableProperty => ({ name, type: "SECRETS_MANAGER", value: arn });
    const project = new codebuild.CfnProject(this, "Project", {
      name: MATRIX_PROJECT,
      description: "Beta task matrix: real tasks through Rovara's API, scored against hidden tests; started by hand after a beta deploy",
      serviceRole: role.roleArn,
      source: {
        type: "GITHUB", location: `https://github.com/${AGENTX_RELEASE_REPOSITORY_OWNER}/${AGENTX_RELEASE_REPOSITORY_NAME}`, buildSpec: MATRIX_BUILDSPEC,
        auth: { type: "CODECONNECTIONS", resource: props.githubConnectionArn },
      },
      artifacts: { type: "S3", location: output.bucketName, path: "matrix", namespaceType: "BUILD_ID", name: "run", packaging: "NONE" },
      environment: {
        type: "LINUX_CONTAINER", computeType: "BUILD_GENERAL1_LARGE", image: "aws/codebuild/amazonlinux-x86_64-standard:5.0", privilegedMode: true,
        environmentVariables: [
          secret(MATRIX_TOKEN_VARIABLES.owner, props.ownerTokenSecretArn), secret(MATRIX_TOKEN_VARIABLES.hidden, props.hiddenTokenSecretArn), secret(MATRIX_TOKEN_VARIABLES.fixtures, props.fixtureTokenSecretArn),
          { name: "MATRIX_CONFIG_JSON", type: "PARAMETER_STORE", value: props.configParameterName },
          { name: "MATRIX_TRIALS", type: "PLAINTEXT", value: "1" },
          { name: "MATRIX_CELLS", type: "PLAINTEXT", value: "" },
        ],
      },
      // Two runs at once would reset each other's fixtures and double the spend.
      concurrentBuildLimit: 1,
      timeoutInMinutes: 120,
      queuedTimeoutInMinutes: 30,
      logsConfig: { cloudWatchLogs: { status: "ENABLED", groupName: logGroup.logGroupName } },
    });
    // CodeBuild checks the role when the project is made: the role's policy must exist first.
    project.node.addDependency(role.node.findChild("DefaultPolicy"));
  }
}
