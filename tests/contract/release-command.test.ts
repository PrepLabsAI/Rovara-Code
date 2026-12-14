import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  AGENTX_PRODUCTION_WORKER_REPOSITORY,
  AGENTX_RELEASE_TRIGGER_PATHS,
} from "../../infra/lib/release-pipeline.js";
import { AGENTX_SLACK_ORCHESTRATOR_REPOSITORY } from "../../infra/lib/slack-orchestrator.js";
import {
  RELEASE_TEST_ACCOUNT,
  Runner as ReleaseRunner,
  assertDigestImage,
  testEnvironment,
  parseReleaseArgs,
  releaseTag,
  runTests,
  type Runner,
} from "../../scripts/release-common.js";
import {
  EXECUTOR_IMAGE_INPUTS,
  SLACK_ORCHESTRATOR_IMAGE_INPUTS,
  SLACK_ORCHESTRATOR_REPOSITORY,
  WORKER_IMAGE_INPUTS,
  executorImageWasNowLine,
  parseProductionReleaseArgs,
  releaseExecutorImage,
  releaseRevisionFromTags,
  reusableWorkerImage,
} from "../../scripts/release-production.js";

function dockerfileSources(path: string): string[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("COPY ") && !line.includes("--from="))
    .flatMap((line) => line.trim().split(/\s+/).slice(1, -1));
}

describe("shared release helpers", () => {
  it("parses safe defaults and explicit deployment options", () => {
    expect(parseReleaseArgs([], {})).toEqual({
      region: "us-east-1",
      repository: "agentx-worker-production",
      allowDirty: false,
      skipChecks: false,
      dryRun: false,
    });
    expect(parseReleaseArgs([
      "--region", "us-west-2",
      "--profile", "deployer",
      "--repository", "worker",
      "--allow-dirty",
      "--skip-checks",
    ], {})).toMatchObject({
      region: "us-west-2",
      profile: "deployer",
      repository: "worker",
      allowDirty: true,
      skipChecks: true,
    });
    expect(() => parseReleaseArgs(["--region"], {})).toThrow(/requires a value/);
    expect(() => parseReleaseArgs(["--region", "--profile"], {})).toThrow("--region requires a value");
    expect(() => parseReleaseArgs(["--surprise"], {})).toThrow(/unknown option/);
  });

  it("omits empty optional profile values and still rejects an empty worker image option", () => {
    expect(parseReleaseArgs([], { AWS_PROFILE: "" })).not.toHaveProperty("profile");
    expect(() => parseReleaseArgs(["--worker-image", ""], {})).toThrow("--worker-image requires a value");
  });

  it("creates immutable release tags and validates digest-scoped images", () => {
    expect(releaseTag(new Date("2026-09-23T17:50:35.123Z"), "4f885bb4a8eaffff"))
      .toBe("release-20260923T175035Z-4f885bb4a8ea");
    const repository = "123456789012.dkr.ecr.us-east-1.amazonaws.com/agentx-worker-production";
    const image = `${repository}@sha256:${"a".repeat(64)}`;
    expect(() => assertDigestImage(image, repository)).not.toThrow();
    expect(() => assertDigestImage(`${repository}:latest`, repository)).toThrow(/immutable/);
    expect(() => assertDigestImage(image, `${repository}-other`)).toThrow(/belong/);
  });

  it("bounds ECR growth for untagged, release, and legacy image tags", () => {
    const policy = JSON.parse(readFileSync("infra/ecr-lifecycle-policy.json", "utf8")) as {
      rules: Array<{ selection: { tagStatus: string; tagPrefixList?: string[]; countNumber: number } }>;
    };
    expect(policy.rules).toHaveLength(4);
    expect(policy.rules[0]?.selection).toMatchObject({ tagStatus: "untagged", countNumber: 7 });
    expect(policy.rules[1]?.selection).toMatchObject({
      tagStatus: "tagged",
      tagPrefixList: ["release-"],
      countNumber: 20,
    });
    expect(policy.rules.slice(2).map((rule) => rule.selection.tagPrefixList?.[0]))
      .toEqual(["demo-", "pr-create-"]);
  });
});

describe("production release command", () => {
  it("defaults to a distinct production ECR repository", () => {
    expect(parseProductionReleaseArgs([], {})).toMatchObject({
      region: "us-east-1",
      repository: "agentx-worker-production",
      dryRun: false,
    });
    expect(parseProductionReleaseArgs(["--repository", "custom"], {})).toMatchObject({
      repository: "custom",
    });
  });

  it("accepts pipeline-only flags that the demo release rejects", () => {
    expect(parseProductionReleaseArgs([], {})).toMatchObject({
      repository: AGENTX_PRODUCTION_WORKER_REPOSITORY,
      reuseUnchangedWorker: false,
      requireExistingFoundation: false,
    });
    expect(parseProductionReleaseArgs(
      ["--reuse-unchanged-worker", "--require-existing-foundation"],
      {},
    )).toMatchObject({ reuseUnchangedWorker: true, requireExistingFoundation: true });
    expect(() => parseReleaseArgs(["--reuse-unchanged-worker"], {})).toThrow(/unknown option/);
  });

  it("reads the source commit only from release tags", () => {
    const tag = releaseTag(new Date("2026-09-23T18:49:17Z"), "8dfd5856e382aaaa");
    expect(releaseRevisionFromTags([tag])).toBe("8dfd5856e382");
    expect(releaseRevisionFromTags(["demo-20260923", tag])).toBe("8dfd5856e382");
    expect(releaseRevisionFromTags(["demo-20260923", "latest"])).toBeUndefined();
    expect(releaseRevisionFromTags(["release-latest-8dfd5856e382"])).toBeUndefined();
  });
});

describe("worker image reuse", () => {
  const repositoryUri = "123456789012.dkr.ecr.us-east-1.amazonaws.com/agentx-worker-production";
  const deployedImage = `${repositoryUri}@sha256:${"b".repeat(64)}`;
  const options = parseProductionReleaseArgs(["--reuse-unchanged-worker"], {});
  let stdout: MockInstance<typeof process.stdout.write>;

  beforeEach(() => {
    stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });
  afterEach(() => stdout.mockRestore());

  function fakeRunner(state: {
    runtimeStack?: boolean;
    workerImageUri?: string;
    describeImagesStatus?: number;
    tags?: string[] | null;
    commitExists?: boolean;
    diffStatus?: number;
    /** What the registry's image config says (default amd64); "none" makes the manifest unreadable. */
    architecture?: string;
  } = {}) {
    const calls: string[][] = [];
    const result = (status: number, stdoutText = "", stderr = "") => ({ status, stdout: stdoutText, stderr });
    const runner = {
      aws(args: readonly string[]) {
        calls.push(["aws", ...args]);
        if (args[0] === "cloudformation" && !args.includes("--query")) {
          return state.runtimeStack === false
            ? result(254, "", "Stack with id AgentXProductionRuntime does not exist")
            : result(0);
        }
        if (args[0] === "cloudformation") {
          return result(0, JSON.stringify({
            Parameters: [{ ParameterKey: "WorkerImageUri", ParameterValue: state.workerImageUri ?? deployedImage }],
          }));
        }
        if (args[0] === "ecr" && args[1] === "batch-get-image") {
          return state.architecture === "none" ? result(254, "", "ImageNotFound") : result(0, JSON.stringify({ schemaVersion: 2, config: { digest: `sha256:${"c".repeat(64)}` } }));
        }
        if (args[0] === "ecr" && args[1] === "get-download-url-for-layer") return result(0, "https://registry.example/config-blob\n");
        if (args[0] === "ecr") {
          const tags = state.tags === undefined ? ["release-20260923T184917Z-8dfd5856e382"] : state.tags;
          return result(state.describeImagesStatus ?? 0, JSON.stringify(tags));
        }
        throw new Error(`unexpected aws ${args.join(" ")}`);
      },
      capture(command: string, args: readonly string[]) {
        calls.push([command, ...args]);
        if (command === "git" && args[0] === "cat-file") return result(state.commitExists === false ? 128 : 0);
        if (command === "git" && args[0] === "diff") return result(state.diffStatus ?? 0);
        if (command === "curl") return result(0, JSON.stringify({ os: "linux", architecture: state.architecture ?? "amd64" }));
        throw new Error(`unexpected ${command} ${args.join(" ")}`);
      },
    };
    return { runner: runner as unknown as Runner, calls };
  }

  const output = () => stdout.mock.calls.map((call) => String(call[0])).join("");

  it("reuses the deployed digest when no worker image input changed since its commit", () => {
    const { runner, calls } = fakeRunner();
    expect(reusableWorkerImage(runner, options, repositoryUri)).toBe(deployedImage);
    expect(calls).toContainEqual([
      "git", "diff", "--quiet", "8dfd5856e382", "HEAD", "--", ...WORKER_IMAGE_INPUTS,
    ]);
    expect(output()).toMatch(/Reusing deployed worker image/);
  });

  it.each([
    ["worker inputs changed", { diffStatus: 1 }, /changed since 8dfd5856e382/],
    ["git cannot compare the commits", { diffStatus: 128 }, /could not compare/],
    ["the commit is missing from the checkout", { commitExists: false }, /not in this checkout's history/],
    ["the image has no release tag", { tags: ["demo-20260923"] }, /no release-<time>-<commit> tag/],
    ["the image has no tags", { tags: null }, /no release-<time>-<commit> tag/],
    ["ECR cannot describe the image", { describeImagesStatus: 254 }, /ECR could not describe/],
    ["the image is from another repository", { workerImageUri: `${repositoryUri}-other@sha256:${"b".repeat(64)}` }, /is not in/],
    ["the runtime stack is missing", { runtimeStack: false }, /is not deployed/],
    // The arm64 release before the x86 flip: its inputs may be unchanged, but it is not what this release runs.
    ["the deployed image is arm64", { architecture: "arm64" }, /the deployed worker image is linux\/arm64, not linux\/amd64/],
    ["the registry does not say what platform the deployed image is", { architecture: "none" }, /platform the registry did not say/],
  ])("builds a new image when %s", (_name, state, reason) => {
    const { runner } = fakeRunner(state);
    expect(reusableWorkerImage(runner, options, repositoryUri)).toBeUndefined();
    expect(output()).toMatch(reason);
  });

  it("treats every file the worker Dockerfile copies as a worker image input", () => {
    const sources = dockerfileSources("environments/base/Dockerfile");
    expect(sources.length).toBeGreaterThan(0);
    const covered = (path: string) =>
      WORKER_IMAGE_INPUTS.some((input) => path === input || path.startsWith(`${input}/`));
    expect(sources.filter((source) => !covered(source))).toEqual([]);
    expect(WORKER_IMAGE_INPUTS).toContain("environments/base/Dockerfile");
    expect(WORKER_IMAGE_INPUTS).toContain(".dockerignore");
    expect(WORKER_IMAGE_INPUTS.filter((input) => !existsSync(input))).toEqual([]);
  });
});

// INFRA-BETA-1130: beta's executor image was pushed by hand once as an arm64-only index, so its x86 workers could not pull it and the machine image bake refused it. A release now builds the
// executor for linux/amd64 wherever the runtime has one, and never reuses a deployed executor the registry does not show as one linux/amd64 image.
describe("executor image release", () => {
  const repositoryUri = "123456789012.dkr.ecr.us-east-1.amazonaws.com/agentx-worker-production";
  const deployedExecutor = `${repositoryUri}@sha256:${"d".repeat(64)}`;
  const options = parseProductionReleaseArgs(["--reuse-unchanged-worker"], {});
  const runtime = (value: string) => ({ Parameters: [{ ParameterKey: "ExecutorImageUri", ParameterValue: value }] });
  let stdout: MockInstance<typeof process.stdout.write>;
  beforeEach(() => { stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true); });
  afterEach(() => stdout.mockRestore());
  const output = () => stdout.mock.calls.map((call) => String(call[0])).join("");

  /** A registry holding the deployed executor as `manifest`: one linux/<arch> image, or an index (which the single-image read cannot take). */
  function fakeRunner(manifest: { kind: "image"; architecture: string } | { kind: "index" }) {
    const calls: string[][] = [];
    const result = (status: number, stdoutText = "", stderr = "") => ({ status, stdout: stdoutText, stderr });
    const runner = {
      aws(args: readonly string[]) {
        calls.push(["aws", ...args]);
        if (args[0] === "cloudformation" && !args.includes("--query")) return result(0);
        if (args[0] === "cloudformation") return result(0, JSON.stringify(runtime(deployedExecutor)));
        if (args[0] === "ecr" && args[1] === "batch-get-image") {
          return manifest.kind === "index" ? result(0, "None") : result(0, JSON.stringify({ schemaVersion: 2, config: { digest: `sha256:${"c".repeat(64)}` } }));
        }
        if (args[0] === "ecr" && args[1] === "get-download-url-for-layer") return result(0, "https://registry.example/config-blob\n");
        if (args[0] === "ecr" && args[1] === "describe-images") return result(0, JSON.stringify(["release-20261126T033216Z-8dfd5856e382"]));
        throw new Error(`unexpected aws ${args.join(" ")}`);
      },
      capture(command: string, args: readonly string[]) {
        calls.push([command, ...args]);
        if (command === "git") return result(0);
        if (command === "curl") return result(0, JSON.stringify({ os: "linux", architecture: manifest.kind === "image" ? manifest.architecture : "" }));
        // The build starts by checking the Docker host (buildAndPushImage): this test stops there, having shown a build was asked for.
        if (command === "docker") throw new Error(`BUILD ${command} ${args.join(" ")}`);
        throw new Error(`unexpected ${command} ${args.join(" ")}`);
      },
      run(command: string, args: readonly string[]) {
        calls.push([command, ...args]);
        // The build is where this test stops: what matters is that a build was asked for, for linux/amd64.
        throw new Error(`BUILD ${command} ${args.join(" ")}`);
      },
    };
    return { runner: runner as unknown as Runner, calls };
  }

  it("leaves an install with no executor (production: none) alone: nothing built, nothing passed", async () => {
    for (const value of ["none", ""]) {
      const { runner, calls } = fakeRunner({ kind: "image", architecture: "amd64" });
      await expect(releaseExecutorImage(runner, options, repositoryUri, "8dfd5856e382", runtime(value))).resolves.toBeUndefined();
      expect(calls).toEqual([]);
    }
    const { runner } = fakeRunner({ kind: "image", architecture: "amd64" });
    await expect(releaseExecutorImage(runner, options, repositoryUri, "8dfd5856e382", undefined)).resolves.toBeUndefined();
  });

  it("builds the executor for an environment whose release data says it publishes one, even while the deployed ExecutorImageUri is still none (production matches beta)", async () => {
    for (const value of ["none", ""]) {
      const { runner: base, calls } = fakeRunner({ kind: "image", architecture: "amd64" });
      // The live stack says `value` too (the release reads the parameter again to decide on reuse).
      const runner = { ...base, aws: (args: readonly string[]) => (args[0] === "cloudformation" && args.includes("--query") ? { status: 0, stdout: JSON.stringify(runtime(value)), stderr: "" } : (base as unknown as { aws: (a: readonly string[]) => unknown }).aws(args)) } as unknown as Runner;
      await expect(releaseExecutorImage(runner, options, repositoryUri, "8dfd5856e382", runtime(value), true)).resolves.toBeUndefined();
      // A build was asked for (the fake host stops at its first docker command), and the release went on with the deployed value, loudly.
      expect(calls.some((call) => call[0] === "docker")).toBe(true);
      expect(output()).toMatch(/EXECUTOR-NOT-UPDATED: .*BUILD/u);
    }
    // A stack with no ExecutorImageUri parameter at all is still left alone: passing an unknown parameter would fail the deploy.
    const { runner, calls } = fakeRunner({ kind: "image", architecture: "amd64" });
    await expect(releaseExecutorImage(runner, options, repositoryUri, "8dfd5856e382", { Parameters: [] }, true)).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("prints the executor image's was / now before the runtime deploy, and the release passes each environment's release data to the build decision", () => {
    const image = `${repositoryUri}@sha256:${"e".repeat(64)}`;
    expect(executorImageWasNowLine("none", image)).toBe(`  ExecutorImageUri: was none, now ${image}`);
    expect(executorImageWasNowLine(undefined, image)).toBe(`  ExecutorImageUri: was not set, now ${image}`);
    expect(executorImageWasNowLine("none", undefined)).toBe("  ExecutorImageUri: same (none)");
    expect(executorImageWasNowLine(image, image)).toBe(`  ExecutorImageUri: same (${image})`);
    const source = readFileSync("scripts/release-production.ts", "utf8");
    expect(source).toContain("executorImageWasNowLine(deployedSetting(\"ExecutorImageUri\"), executorImage)");
    expect(source).toContain("loadedReleaseData().releasesExecutorImage(loadedReleaseData().releaseEnvironmentFor(identity.Account, knownBetaAccount(process.env)))");
  });

  it("reuses the deployed executor only when its inputs are unchanged and the registry shows one linux/amd64 image", async () => {
    const { runner, calls } = fakeRunner({ kind: "image", architecture: "amd64" });
    const verified = { ...runner, aws: (args: readonly string[]) => (args[1] === "describe-images" && args.includes("imageDetails[0].imageDigest") ? { status: 0, stdout: `sha256:${"d".repeat(64)}`, stderr: "" } : (runner as unknown as { aws: (a: readonly string[]) => unknown }).aws(args)) } as unknown as Runner;
    await expect(releaseExecutorImage(verified, options, repositoryUri, "8dfd5856e382", runtime(deployedExecutor))).resolves.toBe(deployedExecutor);
    expect(calls).toContainEqual(["git", "diff", "--quiet", "8dfd5856e382", "HEAD", "--", ...EXECUTOR_IMAGE_INPUTS]);
  });

  it.each([
    ["an arm64-only index (beta's hand-pushed executor)", { kind: "index" } as const, /deployed executor image is of a platform the registry did not say/u],
    ["one linux/arm64 image", { kind: "image", architecture: "arm64" } as const, /deployed executor image is linux\/arm64, not linux\/amd64/u],
  ])("never reuses %s: it builds a linux/amd64 executor instead", async (_name, manifest, reason) => {
    const { runner, calls } = fakeRunner(manifest);
    // The build is asked for (and here fails at its first command): the release goes on with the deployed executor, loudly.
    await expect(releaseExecutorImage(runner, options, repositoryUri, "8dfd5856e382", runtime(deployedExecutor))).resolves.toBeUndefined();
    expect(output()).toMatch(reason);
    expect(output()).toMatch(/EXECUTOR-NOT-UPDATED: .*BUILD/u);
    expect(calls.some((call) => call[0] === "docker")).toBe(true);
  });

  /** A runner that gets through a whole build: an x86 Docker host, an amd64 image, a smoke run that answers `smoke`, an immutable repository and a push. */
  function buildingRunner(smoke: { status: number; stdout: string; stderr: string }) {
    const calls: string[][] = [];
    const digest = `sha256:${"e".repeat(64)}`;
    let pushed = false;
    const result = (status: number, stdoutText = "", stderr = "") => ({ status, stdout: stdoutText, stderr });
    const runner = {
      aws(args: readonly string[]) {
        calls.push(["aws", ...args]);
        if (args[0] === "ecr" && args[1] === "describe-repositories") return result(0, "IMMUTABLE\n");
        if (args[0] === "ecr" && args[1] === "describe-images") {
          if (args[args.indexOf("--image-ids") + 1]?.startsWith("imageTag=") && !pushed) return result(254, "", "ImageNotFoundException");
          return result(0, `${digest}\n`);
        }
        if (args[0] === "ecr" && args[1] === "get-login-password") return result(0, "password");
        throw new Error(`unexpected aws ${args.join(" ")}`);
      },
      capture(command: string, args: readonly string[]) {
        calls.push([command, ...args]);
        if (command === "docker" && args[0] === "info") return result(0, "x86_64\n");
        if (command === "docker" && args[0] === "image") return result(0, "linux/amd64\n");
        if (command === "docker" && args[0] === "run") return smoke;
        throw new Error(`unexpected ${command} ${args.join(" ")}`);
      },
      run(command: string, args: readonly string[]) {
        calls.push([command, ...args]);
        if (command === "docker" && args[0] === "push") pushed = true;
        return "";
      },
    };
    return { runner: runner as unknown as Runner, calls, digest };
  }

  it("a smoke test that fails never fails the release: nothing is pushed, no executor is passed to the runtime, and the log says EXECUTOR-NOT-UPDATED with the reason", async () => {
    const { runner, calls } = buildingRunner({ status: 1, stdout: "", stderr: "chromium smoke failed: /proc/20/status does not report Seccomp_filters\n" });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const noReuse = parseProductionReleaseArgs([], {});
    await expect(releaseExecutorImage(runner, noReuse, repositoryUri, "8dfd5856e382", runtime(deployedExecutor))).resolves.toBeUndefined();
    expect(output()).toMatch(/!{50}\nEXECUTOR-NOT-UPDATED: executor image smoke test failed/u);
    expect(output()).toContain(`keeps its deployed executor, ${deployedExecutor}`);
    expect(output()).toMatch(/arm64-only/u);
    expect(calls.filter((call) => call[0] === "docker" && ["push", "login", "tag"].includes(call[1]!))).toEqual([]);
    expect(calls.some((call) => call[0] === "aws" && call[2] === "get-login-password")).toBe(false);
  });

  it("a smoke test that passes (in full or with the partial notice) pushes and returns the digest image, with no warning", async () => {
    for (const smokeOutput of ["chromium ok (sandboxed)\n", "SANDBOX-ATTESTATION-PARTIAL: kernel 4.14 does not report Seccomp_filters\n"]) {
      stdout.mockClear();
      const { runner, calls, digest } = buildingRunner({ status: 0, stdout: smokeOutput, stderr: "" });
      await expect(releaseExecutorImage(runner, parseProductionReleaseArgs([], {}), repositoryUri, "8dfd5856e382", runtime(deployedExecutor))).resolves.toBe(`${repositoryUri}@${digest}`);
      expect(output()).not.toContain("EXECUTOR-NOT-UPDATED");
      expect(calls.some((call) => call[0] === "docker" && call[1] === "push")).toBe(true);
      expect(output().includes("SANDBOX-ATTESTATION-PARTIAL")).toBe(smokeOutput.startsWith("SANDBOX"));
    }
  });

  it("builds the executor from its own Dockerfile for linux/amd64, and every file that Dockerfile copies is one of its inputs", () => {
    const source = readFileSync("scripts/release-production.ts", "utf8");
    expect(source).toContain('dockerfile: "environments/e2e-executor/Dockerfile"');
    expect(source).toContain("smokeTestExecutor(smokeRunner, built, { kernelMayLackFilterCount: true })");
    expect(source).toContain("`${RUNTIME_STACK}:ExecutorImageUri=${executorImage}`");
    expect(source).toContain("...executorImageArguments(executorImage),");
    const sources = dockerfileSources("environments/e2e-executor/Dockerfile");
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.filter((path) => !EXECUTOR_IMAGE_INPUTS.some((input) => path === input || path.startsWith(`${input}/`)))).toEqual([]);
    expect(EXECUTOR_IMAGE_INPUTS.filter((input) => !existsSync(input))).toEqual([]);
  });
});

describe("release ordering", () => {
  // WorkerInvocationSchema parses the task payload strictly, so a broker that sends a field the
  // running worker image predates rejects every invocation. The runtime must reach the new image
  // before the control plane starts sending the new shape.
  it("updates the production runtime before the control plane", () => {
    const source = readFileSync("scripts/release-production.ts", "utf8");
    const runtimeDeploy = source.indexOf("\n    RUNTIME_STACK,\n");
    const controlPlaneDeploy = source.indexOf("\n  deployControlPlane(runner, options, foundation, firewallContext, publicApiUrl, identity.Account, settings);\n");
    expect(runtimeDeploy).toBeGreaterThan(-1);
    expect(controlPlaneDeploy).toBeGreaterThan(-1);
    expect(runtimeDeploy).toBeLessThan(controlPlaneDeploy);
  });

  it("passes the control plane the foundation outputs its EC2 session lifecycle needs", () => {
    const source = readFileSync("scripts/release-production.ts", "utf8");
    expect(source).toContain("CONTROL_PLANE_FOUNDATION_PARAMETERS.flatMap((name) => [\"--parameters\", `${CONTROL_PLANE_STACK}:${name}=${stackOutput(foundation, name)}`])");
  });
});

describe("Slack orchestrator release", () => {
  it("treats every file the Slack orchestrator Dockerfile copies as one of its image inputs", () => {
    const sources = dockerfileSources("environments/slack/Dockerfile");
    expect(sources.length).toBeGreaterThan(0);
    const covered = (path: string) =>
      SLACK_ORCHESTRATOR_IMAGE_INPUTS.some((input) => path === input || path.startsWith(`${input}/`));
    expect(sources.filter((source) => !covered(source))).toEqual([]);
    expect(SLACK_ORCHESTRATOR_IMAGE_INPUTS).toContain("environments/slack/Dockerfile");
    expect(SLACK_ORCHESTRATOR_IMAGE_INPUTS).toContain(".dockerignore");
    expect(SLACK_ORCHESTRATOR_IMAGE_INPUTS.filter((input) => !existsSync(input))).toEqual([]);
  });

  it("creates the orchestrator stack only when asked, and pushes to the repository the pipeline may write", () => {
    expect(parseProductionReleaseArgs([], {}).createSlackOrchestrator).toBe(false);
    expect(parseProductionReleaseArgs(["--create-slack-orchestrator"], {}).createSlackOrchestrator).toBe(true);
    expect(() => parseReleaseArgs(["--create-slack-orchestrator"], {})).toThrow(/unknown option/);
    expect(SLACK_ORCHESTRATOR_REPOSITORY).toBe(AGENTX_SLACK_ORCHESTRATOR_REPOSITORY);
  });
});

describe("release pipeline trigger", () => {
  function globToRegExp(glob: string): RegExp {
    let pattern = "";
    let braceDepth = 0;
    for (let index = 0; index < glob.length; index += 1) {
      const char = glob[index]!;
      if (char === "*" && glob[index + 1] === "*") {
        pattern += ".*";
        index += 1;
      } else if (char === "*") pattern += "[^/]*";
      else if (char === "?") pattern += "[^/]";
      else if (char === "{") {
        pattern += "(?:";
        braceDepth += 1;
      } else if (char === "}") {
        pattern += ")";
        braceDepth -= 1;
      } else if (char === "," && braceDepth > 0) pattern += "|";
      else pattern += char.replace(/[.+^$()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`^${pattern}$`);
  }
  const triggers = AGENTX_RELEASE_TRIGGER_PATHS.map(globToRegExp);
  const triggered = (path: string) => triggers.some((pattern) => pattern.test(path));

  it("stays within CodePipeline's eight file-path patterns", () => {
    expect(AGENTX_RELEASE_TRIGGER_PATHS.length).toBeLessThanOrEqual(8);
  });

  it("starts the pipeline for every worker and Slack orchestrator image input and control-plane source", () => {
    // The aws-adapters and testing manifests are copied only so npm ci sees every workspace; the trigger list stays as the legacy template has it, and a
    // dependency change of that package always changes package-lock.json, which starts the pipeline.
    // F3 cut 1: packages/code-api (the Code API package) is copied into both images and built through contracts, but it is not in the trigger list yet: the legacy production template must stay byte-identical
    // (tests/contract/legacy-templates.test.ts), and every commit that changes it so far also changes contracts or the broker, which start the pipeline. Adding it is a change to the production pipeline's own stack.
    // #1478: the model gateway's manifest likewise (the gateway is its own image and stacks; the worker and Slack images never run it).
    // The shared gateway client package's manifest (packages/gateway-client): copied so npm ci sees the workspace the gateway depends on; it is not in the trigger list for the same reason (the legacy template stays byte-identical), and a change to its code reaches the gateway image's hash. Pricing PR 9: the worker and Slack images now build it (model-runtime, broker and worker import its pricing module), so the whole folder is an image input, not in the trigger list either.
    // The environment, aws-adapters and gateway-client packages ship in the deployed bundles (worker and Slack images, control-plane Lambdas, model gateway), so a change only there now starts the pipeline.
    // packages/stacks (the stack table) ships in the worker image since P2 (the worker reads its runner rows), but adding it to the trigger list changes the pinned release pipeline template (legacy-templates.test.ts), a
    // production pipeline change of its own: until then a change ONLY there does not start the pipeline (the next release that does start rebuilds the worker, since it is a worker image input).
    const notTriggered = new Set(["packages/testing/package.json", "packages/stacks", "packages/stacks/package.json"]);
    const samples = [...WORKER_IMAGE_INPUTS, ...SLACK_ORCHESTRATOR_IMAGE_INPUTS].filter((input) => !notTriggered.has(input)).map((input) =>
      statSync(input).isDirectory() ? `${input}/src/index.ts` : input);
    expect(samples.filter((sample) => !triggered(sample))).toEqual([]);
    expect(triggered("packages/model-gateway/src/main.ts")).toBe(true);
    expect(triggered("scripts/model-gateway-image.ts")).toBe(true);
    expect(triggered("scripts/model-gateway-release/cli.ts")).toBe(true);
    expect(triggered("package-lock.json")).toBe(true);
    expect(triggered("packages/aws-adapters/src/index.ts")).toBe(true);
    expect(triggered("packages/environment/src/index.ts")).toBe(true);
    expect(triggered("packages/environment/package.json")).toBe(true);
    expect(triggered("packages/gateway-client/src/index.ts")).toBe(true);
    expect(triggered("packages/testing/src/index.ts")).toBe(false);
    expect(triggered("packages/broker/src/aws/dispatcher.ts")).toBe(true);
    expect(triggered("infra/lib/control-plane.ts")).toBe(true);
    expect(triggered("packages/orchestrator/src/orchestrator.ts")).toBe(true);
    expect(triggered("packages/cli/src/main.ts")).toBe(true);
    // F3 cut 1: the published Code API package. A change only there releases (it is not an image input, so beta gets a control-plane deploy, no new worker).
    expect(triggered("packages/code-api/src/index.ts")).toBe(true);
    expect(triggered("packages/code-api/package.json")).toBe(true);
    expect(triggered("packages/slack-service/src/main.ts")).toBe(true);
    expect(triggered("environments/slack/Dockerfile")).toBe(true);
  });

  it("does not start the pipeline for paths that cannot change production", () => {
    const ignored = [
      "README.md",
      "docs/architecture-production.md",
      "specs/005-release-pipeline/spec.md",
      ".github/workflows/ci.yml",
      "examples/payments.yaml",
      "tests/contract/release-command.test.ts",
      "scripts/preflight.ts",
      "docs/package.json",
    ];
    expect(ignored.filter(triggered)).toEqual([]);
  });
});

describe("the release's test suite as root (CodeBuild)", () => {
  function recorder(options: { testsFail?: boolean } = {}) {
    const calls: unknown[][] = [];
    const runner = {
      run(command: string, args: readonly string[]) {
        calls.push([command, ...args]);
        return "";
      },
      runAs(account: { uid: number; gid: number; env: NodeJS.ProcessEnv }, command: string, args: readonly string[]) {
        calls.push(["as", account, command, ...args]);
        if (options.testsFail === true) throw new Error("npm exited with status 1");
      },
    };
    return { runner: runner as unknown as Runner, calls };
  }
  const { uid, gid, home } = RELEASE_TEST_ACCOUNT;

  it("runs the tests directly when the release is not root, the nightly-only ones too", () => {
    const { runner, calls } = recorder();
    runTests(runner, 501);
    expect(calls).toEqual([["npm", "test"], ["npm", "run", "test:nightly"]]);
  });

  it("runs them as nobody when it is root, and gives the checkout back to root", () => {
    const { runner, calls } = recorder();
    runTests(runner, 0);
    expect(calls.map((call) => (call[0] === "as" ? ["as", ...call.slice(2)] : call))).toEqual([
      ["mkdir", "-p", home],
      ["chown", "-R", `${String(uid)}:${String(gid)}`, process.cwd(), home],
      ["as", "npm", "test"],
      ["as", "npm", "run", "test:nightly"],
      ["chown", "-R", "0:0", process.cwd()],
    ]);
    for (const [index, command] of [[2, ["npm", "test"]], [3, ["npm", "run", "test:nightly"]]] as const) {
      const account = calls[index]![1] as { uid: number; gid: number; env: NodeJS.ProcessEnv };
      expect([account.uid, account.gid, account.env.HOME, calls[index]!.slice(2)]).toEqual([uid, gid, home, command]);
    }
  });

  it("still gives the checkout back to root when the tests fail", () => {
    const { runner, calls } = recorder({ testsFail: true });
    expect(() => runTests(runner, 0)).toThrow("npm exited with status 1");
    expect(calls.at(-1)).toEqual(["chown", "-R", "0:0", process.cwd()]);
  });
});

describe("the test account's environment (CodeBuild's, as an ordinary runner would have it)", () => {
  const environment = {
    PATH: "/root/.goenv/bin:/opt/node/bin:/usr/bin", HOME: "/root", LANG: "C.UTF-8", CODEBUILD_BUILD_ID: "b",
    npm_config_cache: "/root/.npm", npm_lifecycle_event: "release:prod", NPM_CONFIG_USERCONFIG: "/root/.npmrc",
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/x", AWS_REGION: "us-east-1", AWS_DEFAULT_REGION: "us-east-1",
  };
  const enterable = (directory: string) => !directory.startsWith("/root");

  it("leaves out npm's variables, which name root's cache and config, and every AWS variable", () => {
    const result = testEnvironment(environment, "/tmp/home", enterable);
    expect(Object.keys(result).filter((name) => /^(npm|aws)_/i.test(name))).toEqual([]);
    expect(result).toMatchObject({ LANG: "C.UTF-8", CODEBUILD_BUILD_ID: "b", HOME: "/tmp/home" });
  });

  it("keeps only the PATH directories the account can enter, in order", () => {
    expect(testEnvironment(environment, "/tmp/home", enterable).PATH).toBe("/opt/node/bin:/usr/bin");
  });

  it("by default keeps a directory only when it and every directory above it let others in", () => {
    // /tmp, which every account can enter (the per-user temporary directory may not be: macOS's sits under a 0700 one).
    const directory = mkdtempSync("/tmp/release-path-");
    try {
      const open = join(directory, "open"); const shut = join(directory, "shut");
      mkdirSync(open); mkdirSync(shut);
      chmodSync(directory, 0o755); chmodSync(open, 0o755); chmodSync(shut, 0o700);
      const path = testEnvironment({ PATH: `${open}:${shut}:${join(directory, "missing")}:relative` }, "/tmp/home").PATH;
      expect(path).toBe(open);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("a command run as another account", () => {
  it("gets exactly the environment it is given", () => {
    const directory = mkdtempSync(join(tmpdir(), "release-run-as-"));
    const file = join(directory, "env");
    const previous = process.env.npm_config_cache;
    process.env.npm_config_cache = "/root/.npm";
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      // The current account: changing to one's own uid and gid needs no privilege.
      new ReleaseRunner({} as never).runAs({ uid: process.getuid!(), gid: process.getgid!(), env: { HOME: directory, PATH: process.env.PATH } }, "sh", ["-c", `env > ${file}`]);
      const seen = readFileSync(file, "utf8");
      expect(seen).not.toMatch(/^npm_/im);
      expect(seen).toContain(`HOME=${directory}`);
    } finally {
      write.mockRestore();
      if (previous === undefined) delete process.env.npm_config_cache; else process.env.npm_config_cache = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
