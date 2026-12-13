// The build of Rovara local AWS (the emulator image) for Code's AWS deployment: ONE CodeBuild project per account, the SAME stack and the same build in beta and in production (the stage only names the project; nothing here
// branches on it). It builds the linux/amd64 image from the public snapshot of the fork at one pinned commit (packages/contracts/src/hosted-aws-emulator.ts `HOSTED_AWS_EMULATOR_BUILD`) with this repository's
// `environments/local-aws/Containerfile`, and pushes it ONLY into the account's own private ECR repository of the test-service mirror (infra/lib/test-service-mirror.ts makes the repository: private, tags immutable, scan on push,
// AES256, kept). Nothing is published anywhere else, and the image is never public.
//
// Deployed by hand into the account, from its own entry point (infra/bin/local-aws-image-build.ts), like the beta matrix runner (infra/lib/matrix-runner.ts): it is not part of the production app and no release deploys it. Started
// by hand (`aws codebuild start-build --environment-variables-override name=CODE_COMMIT,value=<Code commit on mainline>,type=PLAINTEXT`): no webhook, no schedule. The build prints the image's index digest and returns it as the build's exported variable LOCAL_AWS_IMAGE_DIGEST.
//
// NO SOURCE CREDENTIAL AND NO SECRET: the Code repository and the fork's snapshot are both PUBLIC and are cloned anonymously by the build itself, each at an exact commit (the Code commit is given when the build is started, the
// fork's is pinned in contracts). The project has no GitHub connection, so there is nothing to authorize in the console.
//
// WHAT THE ROLE CAN DO, and no more: write this project's logs; log in to ECR and push to, read and scan-read exactly ONE repository. It cannot create or delete a repository, change a repository policy or a tag rule, or touch
// anything else in the account.
import { RemovalPolicy, Stack, type StackProps, aws_codebuild as codebuild, aws_iam as iam, aws_logs as logs } from "aws-cdk-lib";
import type { Construct } from "constructs";
import { AWS_EMULATOR_ENGINE_VERSION, HOSTED_AWS_EMULATOR_BUILD, hostedAwsEmulatorRepositoryName } from "@agentx/contracts";
import { AGENTX_RELEASE_BRANCH, AGENTX_RELEASE_REPOSITORY_NAME, AGENTX_RELEASE_REPOSITORY_OWNER } from "./release-pipeline.js";

export const LOCAL_AWS_IMAGE_STAGES = ["beta", "production"] as const;
export type LocalAwsImageStage = (typeof LOCAL_AWS_IMAGE_STAGES)[number];

/** The name of a stage's build project. */
export const localAwsImageProjectName = (stage: LocalAwsImageStage): string => `rovara-${stage}-local-aws-image`;

/** The environment name of the mirror repositories in BOTH accounts: the legacy install is `production` in beta and in production (infra/lib/ec2-workers.ts). */
export const LOCAL_AWS_IMAGE_MIRROR_ENV = "production";

/** The ECR actions the build may use on its one repository: push a layered image, read it back, and read its scan. Nothing that creates, deletes or re-configures. */
export const LOCAL_AWS_IMAGE_REPOSITORY_ACTIONS = [
  "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:CompleteLayerUpload", "ecr:DescribeImages", "ecr:DescribeImageScanFindings",
  "ecr:GetDownloadUrlForLayer", "ecr:InitiateLayerUpload", "ecr:PutImage", "ecr:UploadLayerPart",
] as const;

export interface LocalAwsImageBuildProps extends StackProps {
  stage: LocalAwsImageStage;
  /** The account's id: every ARN below must be in it. */
  accountId: string;
  region: string;
}

const ACCOUNT = /^[0-9]{12}$/u;

/** The problems with the props: a malformed value. */
export function localAwsImageBuildProblems(props: LocalAwsImageBuildProps): string[] {
  const problems: string[] = [];
  if (!LOCAL_AWS_IMAGE_STAGES.includes(props.stage)) problems.push("stage must be beta or production");
  if (!ACCOUNT.test(props.accountId)) problems.push("accountId must be a 12-digit account id");
  if (!/^[a-z]{2}-[a-z]+-[0-9]$/u.test(props.region)) problems.push("region must be an AWS region such as us-east-1");
  return problems;
}

/** The props from the environment of the deploying person (infra/bin/local-aws-image-build.ts). Nothing has a default: a missing value is a refusal naming the variable. */
export function localAwsImageBuildPropsFromEnv(env: Readonly<Record<string, string | undefined>>): LocalAwsImageBuildProps {
  const names = { stage: "LOCAL_AWS_IMAGE_STAGE", accountId: "LOCAL_AWS_IMAGE_ACCOUNT_ID", region: "LOCAL_AWS_IMAGE_REGION" } as const;
  const missing = Object.values(names).filter((name) => (env[name] ?? "") === "");
  if (missing.length > 0) throw new Error(`the local AWS image build needs these environment variables: ${missing.join(", ")}`);
  const props = { stage: env[names.stage] as LocalAwsImageStage, accountId: env[names.accountId]!, region: env[names.region]!, env: { account: env[names.accountId]!, region: env[names.region]! } };
  const problems = localAwsImageBuildProblems(props);
  if (problems.length > 0) throw new Error(`the local AWS image build is refused:\n- ${problems.join("\n- ")}`);
  return props;
}

/**
 * The build's script. Every pinned value arrives as an environment variable of the project (below), from the same constants the Containerfile's tests read. Steps: check the fork out at EXACTLY the pinned commit;
 * build the amd64 image and push it under a unique build tag; read the index digest the registry holds; add the mirror's label tag (`<release>-<first 12 of the digest>`, what scripts/test-services-mirror.ts --verify
 * expects); run the pushed image as the worker does (non-root, read-only root, tmpfs /tmp, no capability) and check it answers its health path and refuses an unauthenticated control call; then read the registry scan of the linux/amd64 manifest
 * (ECR scans manifests, not the index), print its severity counts and fail on any CRITICAL finding.
 * The digest is the build's output (LOCAL_AWS_IMAGE_DIGEST, 64 hex characters).
 */
export const LOCAL_AWS_IMAGE_BUILDSPEC = [
  "version: 0.2",
  "env:",
  "  shell: bash",
  "  exported-variables:",
  "    - LOCAL_AWS_IMAGE_DIGEST",
  "phases:",
  "  pre_build:",
  "    commands:",
  "      - set -euo pipefail",
  "      - echo \"$CODE_COMMIT\" | grep -Eq '^[a-f0-9]{40}$'",
  // The Code commit must be on the release branch (merged, reviewed code): the Containerfile it carries is what checks the engine package's sha256 and signature, so a commit of an unmerged
  // pull request (fetchable by id from a public repository) is refused. Commits only (--filter=tree:0); the checkout then reads that one commit's files.
  "      - git clone --quiet --filter=tree:0 --no-checkout --single-branch --branch \"$CODE_BRANCH\" \"$CODE_REPOSITORY\" code",
  "      - git -C code merge-base --is-ancestor \"$CODE_COMMIT\" \"origin/$CODE_BRANCH\" || { echo \"CODE_COMMIT is not on $CODE_BRANCH\" >&2; exit 1; }",
  "      - git -C code checkout --quiet --detach \"$CODE_COMMIT\"",
  "      - test \"$(git -C code rev-parse HEAD)\" = \"$CODE_COMMIT\"",
  "      - REGISTRY=\"$(aws sts get-caller-identity --query Account --output text).dkr.ecr.${AWS_DEFAULT_REGION}.amazonaws.com\"",
  "      - REPOSITORY_URI=\"${REGISTRY}/${MIRROR_REPOSITORY}\"",
  "      - git clone --quiet --no-checkout \"$FORK_REPOSITORY\" fork",
  "      - git -C fork fetch --quiet --depth 1 origin \"$FORK_COMMIT\"",
  "      - git -C fork checkout --quiet FETCH_HEAD",
  "      - test \"$(git -C fork rev-parse HEAD)\" = \"$FORK_COMMIT\"",
  "      - aws ecr get-login-password | docker login --username AWS --password-stdin \"$REGISTRY\"",
  "      - docker buildx create --name local-aws --driver docker-container --use",
  "  build:",
  "    commands:",
  "      - set -euo pipefail",
  "      - |",
  "        for attempt in 1 2 3; do",
  "          if docker buildx build --builder local-aws --platform \"$PLATFORM\" --provenance=mode=min --sbom=false --build-context \"fork=$PWD/fork\" \\",
  "            --build-arg \"VERSION=$ENGINE_VERSION\" --build-arg \"REVISION=$FORK_COMMIT\" --build-arg \"ENGINE_VERSION=$ENGINE_VERSION\" --build-arg \"ENGINE_DEB_SHA256=$ENGINE_DEB_SHA256\" \\",
  "            --build-arg \"ENGINE_SIGNER_FINGERPRINT=$ENGINE_SIGNER_FINGERPRINT\" --build-arg \"ENGINE_BASE_URL=$ENGINE_BASE_URL\" \\",
  "            --file \"code/$CONTAINERFILE\" --tag \"$REPOSITORY_URI:build-$CODEBUILD_BUILD_NUMBER\" --push --metadata-file meta.json \"code/$(dirname \"$CONTAINERFILE\")\"; then break; fi",
  "          [ \"$attempt\" -lt 3 ] || { echo \"the image did not build in 3 tries\" >&2; exit 1; }",
  "          sleep 60",
  "        done",
  "      - DIGEST=\"$(jq -r '.[\"containerimage.digest\"]' meta.json)\"",
  "      - echo \"$DIGEST\" | grep -Eq '^sha256:[a-f0-9]{64}$'",
  "      - test \"$(aws ecr describe-images --repository-name \"$MIRROR_REPOSITORY\" --image-ids \"imageDigest=$DIGEST\" --query 'imageDetails[0].imageDigest' --output text)\" = \"$DIGEST\"",
  "      - MIRROR_TAG=\"${ENGINE_VERSION}-${DIGEST:7:12}\"",
  "      - docker buildx imagetools create --builder local-aws --tag \"$REPOSITORY_URI:$MIRROR_TAG\" \"$REPOSITORY_URI@$DIGEST\"",
  "      - test \"$(aws ecr describe-images --repository-name \"$MIRROR_REPOSITORY\" --image-ids \"imageTag=$MIRROR_TAG\" --query 'imageDetails[0].imageDigest' --output text)\" = \"$DIGEST\"",
  "      - docker pull --quiet \"$REPOSITORY_URI@$DIGEST\"",
  "      - test \"$(docker image inspect \"$REPOSITORY_URI@$DIGEST\" --format '{{.Os}}/{{.Architecture}}')\" = \"$PLATFORM\"",
  "      - test \"$(docker image inspect \"$REPOSITORY_URI@$DIGEST\" --format '{{.Config.User}}')\" = \"10001:10001\"",
  "      - docker run -d --name smoke --network host --user 10001:10001 --read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m,uid=10001,gid=10001 --cap-drop ALL --security-opt no-new-privileges --init \"$REPOSITORY_URI@$DIGEST\"",
  "      - |",
  "        healthy=no; for _ in $(seq 1 60); do if curl -fsS http://127.0.0.1:4566/_rovara/health >/dev/null 2>&1; then healthy=yes; break; fi; sleep 1; done",
  "        [ \"$healthy\" = yes ] || { docker logs smoke >&2; echo \"the image did not answer GET /_rovara/health\" >&2; exit 1; }",
  "      - test \"$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:4566/_rovara/reset)\" = 403",
  "      - docker rm -f smoke >/dev/null",
  "      - export LOCAL_AWS_IMAGE_DIGEST=\"${DIGEST#sha256:}\"",
  "      - echo \"LOCAL_AWS_IMAGE_REPOSITORY=${MIRROR_REPOSITORY}\"",
  "      - echo \"LOCAL_AWS_IMAGE_DIGEST=${LOCAL_AWS_IMAGE_DIGEST}\"",
  "  post_build:",
  "    commands:",
  "      - set -euo pipefail",
  // ECR scans an image's MANIFESTS, never the index that names them (a scan asked for on the index digest is a ScanNotFoundException): the scan to read is the linux/amd64 manifest's. The index also lists the
  // provenance attestation (platform unknown/unknown), so the manifest is picked by its platform and there must be exactly one.
  "      - |",
  "        AMD64_DIGEST=\"$(docker buildx imagetools inspect --builder local-aws --raw \"$REPOSITORY_URI@sha256:${LOCAL_AWS_IMAGE_DIGEST}\" | jq -r --arg os \"${PLATFORM%/*}\" --arg arch \"${PLATFORM#*/}\" '[.manifests[]? | select(.platform.os == $os and .platform.architecture == $arch)] | if length == 1 then .[0].digest else empty end')\"",
  "        echo \"$AMD64_DIGEST\" | grep -Eq '^sha256:[a-f0-9]{64}$' || { echo \"the index holds no single $PLATFORM manifest to read the scan of\" >&2; exit 1; }",
  "        echo \"LOCAL_AWS_IMAGE_AMD64_MANIFEST=${AMD64_DIGEST}\"",
  // The scan starts a moment after the push and the CLI's own waiter gives up on a scan that is not there yet, so the build polls (up to 10 minutes) and only reads what is COMPLETE.
  "        scan=NONE; for _ in $(seq 1 60); do scan=\"$(aws ecr describe-image-scan-findings --repository-name \"$MIRROR_REPOSITORY\" --image-id \"imageDigest=$AMD64_DIGEST\" --query imageScanStatus.status --output text 2>/dev/null || echo NONE)\"; case \"$scan\" in COMPLETE|FAILED|UNSUPPORTED_IMAGE) break ;; esac; sleep 10; done",
  "        if [ \"$scan\" != COMPLETE ]; then echo \"the scan of $AMD64_DIGEST did not finish (status $scan): read it later\"; exit 0; fi",
  "        counts=\"$(aws ecr describe-image-scan-findings --repository-name \"$MIRROR_REPOSITORY\" --image-id \"imageDigest=$AMD64_DIGEST\" --query imageScanFindings.findingSeverityCounts --output json)\"",
  // A COMPLETE scan with ZERO findings has no severity counts at all: the query answers empty or null, and that is a clean scan ({}), not a failure. Anything else that is not a JSON object is printed and fails the build:
  // an answer nobody can read must never pass as clean.
  "        if [ -z \"$counts\" ] || [ \"$counts\" = null ]; then counts='{}'; fi",
  "        echo \"$counts\" | jq -e 'type == \"object\"' >/dev/null 2>&1 || { echo \"the scan answer for $AMD64_DIGEST is not a set of severity counts: $counts\" >&2; exit 1; }",
  "        echo \"scan of the $PLATFORM manifest $AMD64_DIGEST: $(echo \"$counts\" | jq -r '\"CRITICAL=\\(.CRITICAL // 0) HIGH=\\(.HIGH // 0) MEDIUM=\\(.MEDIUM // 0) LOW=\\(.LOW // 0)\"')\"",
  // HIGH and below are printed, not failed on (the base image's Debian security fixes land on their own schedule); a CRITICAL finding fails the build.
  "        critical=\"$(echo \"$counts\" | jq -r '.CRITICAL // 0')\"",
  "        case \"$critical\" in ''|*[!0-9]*) echo \"the CRITICAL count of $AMD64_DIGEST is not a number: $critical\" >&2; exit 1 ;; esac",
  "        [ \"$critical\" = 0 ] || { echo \"the $PLATFORM image has $critical CRITICAL findings: it must not be used\" >&2; exit 1; }",
].join("\n");

export class LocalAwsImageBuildStack extends Stack {
  constructor(scope: Construct, id: string, props: LocalAwsImageBuildProps) {
    super(scope, id, props);
    const problems = localAwsImageBuildProblems(props);
    if (problems.length > 0) throw new Error(`the local AWS image build is refused:\n- ${problems.join("\n- ")}`);
    const name = localAwsImageProjectName(props.stage);
    const repositoryName = hostedAwsEmulatorRepositoryName(LOCAL_AWS_IMAGE_MIRROR_ENV);
    const logGroup = new logs.LogGroup(this, "Logs", { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.RETAIN });
    const role = new iam.Role(this, "Role", {
      // Only this project may assume it, in this account (the confused-deputy lock; the project's name is fixed, so no reference to the project is needed).
      assumedBy: new iam.ServicePrincipal("codebuild.amazonaws.com").withConditions({
        StringEquals: { "aws:SourceAccount": props.accountId },
        ArnLike: { "aws:SourceArn": `arn:${this.partition}:codebuild:${props.region}:${props.accountId}:project/${name}` },
      }),
      description: "Builds the Rovara local AWS image: its logs and one private ECR repository",
    });
    logGroup.grantWrite(role);
    // ECR requires the login token to be asked for on "*".
    role.addToPolicy(new iam.PolicyStatement({ sid: "EcrLogin", actions: ["ecr:GetAuthorizationToken"], resources: ["*"] }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: "PushToTheEmulatorRepository",
      actions: [...LOCAL_AWS_IMAGE_REPOSITORY_ACTIONS],
      resources: [`arn:${this.partition}:ecr:${props.region}:${props.accountId}:repository/${repositoryName}`],
    }));
    const variable = (variableName: string, value: string): codebuild.CfnProject.EnvironmentVariableProperty => ({ name: variableName, type: "PLAINTEXT", value });
    const project = new codebuild.CfnProject(this, "Project", {
      name,
      description: `Builds the Rovara local AWS image (linux/amd64, engine ${AWS_EMULATOR_ENGINE_VERSION}) into this account's private ECR repository; started by hand`,
      serviceRole: role.roleArn,
      source: { type: "NO_SOURCE", buildSpec: LOCAL_AWS_IMAGE_BUILDSPEC },
      artifacts: { type: "NO_ARTIFACTS" },
      environment: {
        type: "LINUX_CONTAINER", computeType: "BUILD_GENERAL1_LARGE", image: "aws/codebuild/amazonlinux-x86_64-standard:5.0", privilegedMode: true,
        environmentVariables: [
          variable("MIRROR_REPOSITORY", repositoryName),
          // The Code commit to build from: the person starting the build gives it (`--environment-variables-override`); the build refuses anything that is not 40 hex characters.
          variable("CODE_REPOSITORY", `https://github.com/${AGENTX_RELEASE_REPOSITORY_OWNER}/${AGENTX_RELEASE_REPOSITORY_NAME}`),
          variable("CODE_COMMIT", "set-when-the-build-is-started"),
          // The branch CODE_COMMIT must be on (the release branch): the build refuses a commit that is not.
          variable("CODE_BRANCH", AGENTX_RELEASE_BRANCH),
          variable("FORK_REPOSITORY", HOSTED_AWS_EMULATOR_BUILD.forkRepository),
          variable("FORK_COMMIT", HOSTED_AWS_EMULATOR_BUILD.forkCommit),
          variable("PLATFORM", HOSTED_AWS_EMULATOR_BUILD.platform),
          variable("CONTAINERFILE", HOSTED_AWS_EMULATOR_BUILD.containerfile),
          variable("ENGINE_VERSION", AWS_EMULATOR_ENGINE_VERSION),
          variable("ENGINE_DEB_SHA256", HOSTED_AWS_EMULATOR_BUILD.engineDebSha256),
          variable("ENGINE_SIGNER_FINGERPRINT", HOSTED_AWS_EMULATOR_BUILD.engineSignerFingerprint),
          variable("ENGINE_BASE_URL", HOSTED_AWS_EMULATOR_BUILD.engineBaseUrl),
        ],
      },
      // Two builds at once would race for the one repository's tags.
      concurrentBuildLimit: 1,
      timeoutInMinutes: 60,
      queuedTimeoutInMinutes: 30,
      logsConfig: { cloudWatchLogs: { status: "ENABLED", groupName: logGroup.logGroupName } },
    });
    // CodeBuild checks the role when the project is made: the role's policy must exist first.
    project.node.addDependency(role.node.findChild("DefaultPolicy"));
  }
}
