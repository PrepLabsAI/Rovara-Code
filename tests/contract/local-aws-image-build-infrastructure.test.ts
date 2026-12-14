import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { AWS_EMULATOR_ENGINE_VERSION, HOSTED_AWS_EMULATOR_BUILD, hostedAwsEmulatorRepositoryName } from "@agentx/contracts";
import {
  LOCAL_AWS_IMAGE_BUILDSPEC, LOCAL_AWS_IMAGE_MIRROR_ENV, LOCAL_AWS_IMAGE_REPOSITORY_ACTIONS, LOCAL_AWS_IMAGE_STAGES, LocalAwsImageBuildStack, localAwsImageBuildProblems, localAwsImageBuildPropsFromEnv, localAwsImageProjectName,
  type LocalAwsImageBuildProps, type LocalAwsImageStage,
} from "../../infra/lib/local-aws-image-build.js";
import { AGENTX_RELEASE_BRANCH } from "../../infra/lib/release-pipeline.js";

// The emulator image's build (infra/lib/local-aws-image-build.ts): the SAME stack in beta and in production (owner 2026-12-13: prod is set up like beta), one private repository per account, a role that can push to that
// one repository and do almost nothing else, and a Containerfile whose every pin comes from the one place (contracts' HOSTED_AWS_EMULATOR_BUILD).
const REGION = "us-east-1";
const ACCOUNTS: Record<LocalAwsImageStage, string> = { beta: "111122223333", production: "123456789012" };
const props = (stage: LocalAwsImageStage): LocalAwsImageBuildProps => ({
  stage, accountId: ACCOUNTS[stage], region: REGION, env: { account: ACCOUNTS[stage], region: REGION },
});
const templateOf = (stage: LocalAwsImageStage): Template => Template.fromStack(new LocalAwsImageBuildStack(new App(), `Rovara-${stage}-LocalAwsImageBuild`, props(stage)));

type Resource = { Properties: Record<string, unknown> };
type Statement = { Sid?: string; Effect: string; Action: string | string[]; Resource: unknown };
const statementsOf = (template: Template): Statement[] => Object.values(template.findResources("AWS::IAM::Policy") as Record<string, Resource>).flatMap((policy) => (policy.Properties.PolicyDocument as { Statement: Statement[] }).Statement);
const containerfileText = readFileSync(HOSTED_AWS_EMULATOR_BUILD.containerfile, "utf8");
/** The instructions only: the header comment may name the other architecture and the commands it replaces. */
const containerfile = containerfileText.split("\n").filter((line) => !line.startsWith("#")).join("\n");

describe.each(LOCAL_AWS_IMAGE_STAGES)("the emulator image build in %s", (stage) => {
  const template = templateOf(stage);
  const repositoryName = hostedAwsEmulatorRepositoryName(LOCAL_AWS_IMAGE_MIRROR_ENV);

  it("is one x86 CodeBuild project named for the stage, started by hand: privileged for docker, no webhook, no schedule, one build at a time", () => {
    expect(Object.keys(template.findResources("AWS::CodeBuild::Project"))).toHaveLength(1);
    template.hasResourceProperties("AWS::CodeBuild::Project", {
      Name: localAwsImageProjectName(stage), ConcurrentBuildLimit: 1, TimeoutInMinutes: 60,
      Environment: { Type: "LINUX_CONTAINER", Image: "aws/codebuild/amazonlinux-x86_64-standard:5.0", PrivilegedMode: true },
      Source: { Type: "NO_SOURCE" }, Artifacts: { Type: "NO_ARTIFACTS" },
    });
    const [project] = Object.values(template.findResources("AWS::CodeBuild::Project") as Record<string, Resource>);
    expect(project!.Properties.Triggers).toBeUndefined();
    expect(Object.keys(template.findResources("AWS::Events::Rule"))).toHaveLength(0);
  });

  it("builds the pinned engine and fork for linux/amd64 into the account's own private mirror repository, and holds no secret", () => {
    const [project] = Object.values(template.findResources("AWS::CodeBuild::Project") as Record<string, Resource>);
    const variables = (project!.Properties.Environment as { EnvironmentVariables: Array<{ Name: string; Type: string; Value: string }> }).EnvironmentVariables;
    const value = (name: string): string | undefined => variables.find((variable) => variable.Name === name)?.Value;
    expect(variables.every((variable) => variable.Type === "PLAINTEXT")).toBe(true);
    expect(value("MIRROR_REPOSITORY")).toBe(repositoryName);
    expect(value("PLATFORM")).toBe("linux/amd64");
    expect(value("ENGINE_VERSION")).toBe(AWS_EMULATOR_ENGINE_VERSION);
    expect(value("FORK_COMMIT")).toBe(HOSTED_AWS_EMULATOR_BUILD.forkCommit);
    expect(value("ENGINE_DEB_SHA256")).toBe(HOSTED_AWS_EMULATOR_BUILD.engineDebSha256);
    expect(value("CONTAINERFILE")).toBe("environments/local-aws/Containerfile");
    expect(value("CODE_REPOSITORY")).toBe("https://github.com/PrepLabsAI/Rovara-Code");
    expect(JSON.stringify(template.toJSON())).not.toMatch(/get-secret-value|batch-get-secret-value|secretsmanager|ghcr\.io|public\.ecr\.aws/u);
  });

  it("lets the role push to, read and scan-read exactly ONE repository (this account's emulator repository), and write its logs: nothing that creates, deletes or re-configures", () => {
    const statements = statementsOf(template);
    for (const statement of statements) {
      expect(statement.Effect).toBe("Allow");
      for (const action of [statement.Action].flat()) expect(action, action).toMatch(/^(?:logs:|ecr:)/u);
    }
    const push = statements.find((statement) => statement.Sid === "PushToTheEmulatorRepository")!;
    expect([push.Action].flat().sort()).toEqual([...LOCAL_AWS_IMAGE_REPOSITORY_ACTIONS].sort());
    expect(JSON.stringify(push.Resource)).toContain(`:ecr:${REGION}:${ACCOUNTS[stage]}:repository/${repositoryName}`);
    expect([push.Resource].flat()).toHaveLength(1);
    expect(statements.find((statement) => statement.Sid === "EcrLogin")).toMatchObject({ Action: "ecr:GetAuthorizationToken", Resource: "*" });
    const ecrActions = statements.flatMap((statement) => [statement.Action].flat()).filter((action) => action.startsWith("ecr:"));
    for (const forbidden of ["ecr:CreateRepository", "ecr:DeleteRepository", "ecr:BatchDeleteImage", "ecr:SetRepositoryPolicy", "ecr:PutImageTagMutability", "ecr:PutLifecyclePolicy", "ecr:PutImageScanningConfiguration"]) expect(ecrActions).not.toContain(forbidden);
    // No source credential: the Code repository and the fork are public and cloned anonymously, each at an exact commit.
    expect(JSON.stringify(template.toJSON())).not.toMatch(/connection|codeconnections|codestar/iu);
    // Only this stage's project can assume the role, from this account.
    const [role] = Object.values(template.findResources("AWS::IAM::Role") as Record<string, Resource>);
    const trust = JSON.stringify(role!.Properties.AssumeRolePolicyDocument);
    expect(trust).toContain(ACCOUNTS[stage]);
    expect(trust).toContain(`project/${localAwsImageProjectName(stage)}`);
  });
});

describe("beta and production get the same build: one construct, one path, no beta-only branch", () => {
  it("the two templates differ only in the project's name and the account", () => {
    const normal = (stage: LocalAwsImageStage): string => JSON.stringify(templateOf(stage).toJSON()).replaceAll(localAwsImageProjectName(stage), "PROJECT").replaceAll(ACCOUNTS[stage], "ACCOUNT");
    expect(normal("beta")).toBe(normal("production"));
  });

  it("the build's script has no word of a stage", () => {
    expect(LOCAL_AWS_IMAGE_BUILDSPEC).not.toMatch(/beta|production/iu);
  });

  it("refuses a stage that is neither, a bad account or region, and a missing variable", () => {
    expect(localAwsImageBuildProblems({ ...props("beta"), stage: "staging" as LocalAwsImageStage })).toEqual(["stage must be beta or production"]);
    expect(localAwsImageBuildProblems({ ...props("beta"), accountId: "12", region: "nowhere" })).toHaveLength(2);
    expect(() => localAwsImageBuildPropsFromEnv({})).toThrow(/LOCAL_AWS_IMAGE_STAGE/u);
    const environment = { LOCAL_AWS_IMAGE_STAGE: "production", LOCAL_AWS_IMAGE_ACCOUNT_ID: ACCOUNTS.production, LOCAL_AWS_IMAGE_REGION: REGION };
    expect(localAwsImageBuildPropsFromEnv(environment)).toMatchObject({ stage: "production", accountId: ACCOUNTS.production });
  });
});

describe("the build's script", () => {
  it("checks the fork out at exactly the pinned commit, builds one amd64 image with provenance (an index), pushes by a unique build tag, then adds the mirror's label tag", () => {
    for (const part of ['echo "$CODE_COMMIT" | grep -Eq \'^[a-f0-9]{40}$\'', 'test "$(git -C code rev-parse HEAD)" = "$CODE_COMMIT"', 'git -C fork fetch --quiet --depth 1 origin "$FORK_COMMIT"', 'test "$(git -C fork rev-parse HEAD)" = "$FORK_COMMIT"', '--platform "$PLATFORM" --provenance=mode=min', '--build-context "fork=$PWD/fork"', "--push --metadata-file meta.json", 'MIRROR_TAG="${ENGINE_VERSION}-${DIGEST:7:12}"', "docker buildx imagetools create"]) {
      expect(LOCAL_AWS_IMAGE_BUILDSPEC, part).toContain(part);
    }
    expect(LOCAL_AWS_IMAGE_BUILDSPEC).toContain("build-$CODEBUILD_BUILD_NUMBER");
  });

  it("refuses a Code commit that is not on the release branch, before it checks anything out (an unmerged pull request's commit is fetchable by id)", () => {
    const ancestry = 'git -C code merge-base --is-ancestor "$CODE_COMMIT" "origin/$CODE_BRANCH" || {';
    const checkout = 'git -C code checkout --quiet --detach "$CODE_COMMIT"';
    expect(LOCAL_AWS_IMAGE_BUILDSPEC).toContain('--single-branch --branch "$CODE_BRANCH" "$CODE_REPOSITORY" code');
    expect(LOCAL_AWS_IMAGE_BUILDSPEC.indexOf(ancestry)).toBeGreaterThan(-1);
    expect(LOCAL_AWS_IMAGE_BUILDSPEC.indexOf(ancestry)).toBeLessThan(LOCAL_AWS_IMAGE_BUILDSPEC.indexOf(checkout));
    expect(LOCAL_AWS_IMAGE_BUILDSPEC).not.toContain('fetch --quiet --depth 1 origin "$CODE_COMMIT"');
    const [project] = Object.values(templateOf("beta").findResources("AWS::CodeBuild::Project") as Record<string, Resource>);
    expect(JSON.stringify(project!.Properties.Environment)).toContain(JSON.stringify({ Name: "CODE_BRANCH", Type: "PLAINTEXT", Value: AGENTX_RELEASE_BRANCH }));
  });

  it("proves the pushed image runs the way the worker runs it, and returns the digest as the build's one output", () => {
    expect(LOCAL_AWS_IMAGE_BUILDSPEC).toContain("--user 10001:10001 --read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m,uid=10001,gid=10001 --cap-drop ALL --security-opt no-new-privileges");
    expect(LOCAL_AWS_IMAGE_BUILDSPEC).toContain("/_rovara/health");
    expect(LOCAL_AWS_IMAGE_BUILDSPEC).toContain("-X POST http://127.0.0.1:4566/_rovara/reset)\" = 403");
    expect(LOCAL_AWS_IMAGE_BUILDSPEC).toMatch(/exported-variables:\n {4}- LOCAL_AWS_IMAGE_DIGEST/u);
    expect(LOCAL_AWS_IMAGE_BUILDSPEC).toContain('export LOCAL_AWS_IMAGE_DIGEST="${DIGEST#sha256:}"');
  });
});

describe("the build's scan check", () => {
  const postBuild = LOCAL_AWS_IMAGE_BUILDSPEC.slice(LOCAL_AWS_IMAGE_BUILDSPEC.indexOf("  post_build:"));

  it("reads the scan of the linux/amd64 manifest picked from the index, never of the index digest (ECR scans manifests only)", () => {
    expect(postBuild).toContain('docker buildx imagetools inspect --builder local-aws --raw "$REPOSITORY_URI@sha256:${LOCAL_AWS_IMAGE_DIGEST}"');
    expect(postBuild).toContain('.platform.os == $os and .platform.architecture == $arch');
    expect(postBuild).toContain("if length == 1 then .[0].digest else empty end");
    expect(postBuild).toContain('--image-id "imageDigest=$AMD64_DIGEST"');
    // No scan call names the index digest.
    expect(postBuild).not.toContain("imageDigest=sha256:${LOCAL_AWS_IMAGE_DIGEST}");
    expect(postBuild).not.toContain("image-scan-complete");
  });

  it("waits for the scan to be COMPLETE, prints the severity counts, and fails the build on a CRITICAL finding only (HIGH and below are printed)", () => {
    expect(postBuild).toContain("COMPLETE|FAILED|UNSUPPORTED_IMAGE");
    expect(postBuild).toContain("imageScanFindings.findingSeverityCounts");
    expect(postBuild).toContain("CRITICAL=");
    expect(postBuild).toContain("HIGH=");
    expect(postBuild).toContain("MEDIUM=");
    expect(postBuild).toContain("CRITICAL findings: it must not be used");
    expect(postBuild).not.toMatch(/\$high.*exit 1/iu);
  });

  // The counts step run for real, against a stand-in `aws` that prints what the ECR query would: ECR gives NO severity counts (empty or null) for a COMPLETE scan with ZERO findings, and that is a clean image.
  const runCountsStep = (answer: string, exitCode = 0): { status: number | null; stdout: string; stderr: string } => {
    const spec = YAML.parse(LOCAL_AWS_IMAGE_BUILDSPEC) as { phases: { post_build: { commands: string[] } } };
    const script = spec.phases.post_build.commands.join("\n");
    const start = script.indexOf('counts="$(aws ecr');
    expect(start).toBeGreaterThan(-1);
    const step = script.slice(start);
    const dir = mkdtempSync(join(tmpdir(), "scan-step-"));
    try {
      writeFileSync(join(dir, "aws"), `#!/bin/sh\nprintf '%s' "$FAKE_SCAN_ANSWER"\nexit ${exitCode}\n`);
      chmodSync(join(dir, "aws"), 0o755);
      const result = spawnSync("bash", ["-euo", "pipefail", "-c", step], {
        encoding: "utf8",
        env: { PATH: `${dir}:${process.env.PATH ?? ""}`, FAKE_SCAN_ANSWER: answer, MIRROR_REPOSITORY: "repo", AMD64_DIGEST: `sha256:${"a".repeat(64)}`, PLATFORM: "linux/amd64" },
      });
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };

  it.each([["empty output", ""], ["null", "null"], ["a bare newline", "\n"], ["an empty object", "{}"]])("passes a COMPLETE scan with ZERO findings (the severity counts are %s) as clean", (_name, answer) => {
    const result = runCountsStep(answer);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0");
  });

  it("prints HIGH and below and passes when there is no CRITICAL finding", () => {
    const result = runCountsStep('{"HIGH": 2, "LOW": 5}');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("CRITICAL=0 HIGH=2 MEDIUM=0 LOW=5");
  });

  it("fails the build on a CRITICAL finding", () => {
    const result = runCountsStep('{"CRITICAL": 1, "HIGH": 2}');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("1 CRITICAL findings: it must not be used");
  });

  it.each([["a garbled answer", "<html>not json"], ["a JSON string", '"oops"'], ["a JSON list", "[1]"], ["a non-numeric CRITICAL count", '{"CRITICAL": "many"}']])("never passes %s as clean: it prints the answer and fails", (_name, answer) => {
    const result = runCountsStep(answer);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/not a set of severity counts|is not a number/u);
  });

  it("fails the build when the scan read itself fails", () => {
    expect(runCountsStep("", 255).status).not.toBe(0);
  });

  it("is a parseable buildspec whose post_build commands are valid bash", () => {
    const spec = YAML.parse(LOCAL_AWS_IMAGE_BUILDSPEC) as { phases: { post_build: { commands: string[] } } };
    const script = spec.phases.post_build.commands.join("\n");
    expect(script).toContain("AMD64_DIGEST=");
    const result = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});

describe("the Containerfile and its pins", () => {
  it("pins come from one place: the engine release is the table's, the package hash and commit are well formed, and the Containerfile holds no default for any of them", () => {
    expect(HOSTED_AWS_EMULATOR_BUILD.engineDebSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(HOSTED_AWS_EMULATOR_BUILD.forkCommit).toMatch(/^[a-f0-9]{40}$/u);
    expect(HOSTED_AWS_EMULATOR_BUILD.engineSignerFingerprint).toMatch(/^[A-F0-9]{40}$/u);
    expect(HOSTED_AWS_EMULATOR_BUILD.platform).toBe("linux/amd64");
    for (const name of ["VERSION", "ENGINE_VERSION", "ENGINE_DEB_SHA256", "ENGINE_SIGNER_FINGERPRINT", "ENGINE_BASE_URL"]) expect(containerfile, name).toMatch(new RegExp(`^ARG ${name}$`, "mu"));
    expect(containerfile).not.toContain(AWS_EMULATOR_ENGINE_VERSION);
    expect(containerfile).not.toContain(HOSTED_AWS_EMULATOR_BUILD.engineDebSha256);
  });

  it("every base image is pinned by digest, the build is amd64 only, and the final image is non-root with no RUN", () => {
    const from = containerfile.split("\n").filter((line) => line.startsWith("FROM "));
    expect(from).toHaveLength(3);
    for (const line of from) expect(line, line).toMatch(/@sha256:[a-f0-9]{64} AS /u);
    expect(containerfile).toContain("GOARCH=amd64");
    expect(containerfile).toContain("_amd64.deb");
    expect(containerfile).not.toMatch(/arm64|aarch64/u);
    const final = containerfile.slice(containerfile.indexOf("AS final"));
    expect(final).not.toMatch(/^RUN /mu);
    expect(final).toContain("USER 10001:10001");
    expect(final).toContain("EXPOSE 4566");
    expect(final).toContain('ENTRYPOINT ["/usr/local/bin/rovara-aws-front"]');
  });

  it("upgrades the engine stage's Debian packages before it installs its tools, so the Debian security fixes published since the pinned snapshot are pulled at build time", () => {
    const engine = containerfile.slice(containerfile.indexOf("AS engine"), containerfile.indexOf("AS final"));
    const update = engine.indexOf("apt-get update");
    const upgrade = engine.indexOf("apt-get -y upgrade");
    const install = engine.indexOf("apt-get install");
    expect(update).toBeGreaterThan(-1);
    expect(upgrade).toBeGreaterThan(update);
    expect(install).toBeGreaterThan(upgrade);
  });

  it("checks the package's hash and its signature by the pinned key before it unpacks it, and never runs its install scripts", () => {
    const hash = containerfile.indexOf("sha256sum -c -");
    const signature = containerfile.indexOf("gpgv --status-fd 3");
    const unpack = containerfile.indexOf("dpkg-deb -x");
    expect(hash).toBeGreaterThan(0);
    expect(signature).toBeGreaterThan(hash);
    expect(unpack).toBeGreaterThan(signature);
    expect(containerfile).toContain("VALIDSIG");
    expect(containerfile).not.toMatch(/dpkg -i|apt-get install .*aws-emulator/u);
  });
});
