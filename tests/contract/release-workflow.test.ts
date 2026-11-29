import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

interface Step {
  id?: string;
  if?: string;
  name?: string;
  run?: string;
  uses?: string;
  shell?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  name?: string;
  if?: string;
  "runs-on"?: string;
  "timeout-minutes"?: number;
  needs?: string | string[];
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  strategy?: { "fail-fast"?: boolean; matrix?: { shard?: number[] } };
  steps: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  concurrency?: Record<string, unknown>;
  jobs: Record<string, Job>;
}

async function workflowText(): Promise<string> {
  return readFile(".github/workflows/release.yml", "utf8");
}

async function workflow(): Promise<Workflow> {
  return YAML.parse(await workflowText()) as Workflow;
}

describe("release workflow", () => {
  it("runs only on version tags or by hand, never on pull requests or branch pushes", async () => {
    const wf = await workflow();
    expect(Object.keys(wf.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(wf.on.push).toEqual({ tags: ["v[0-9]+.[0-9]+.[0-9]+"] });
    expect(wf.permissions).toEqual({ contents: "read" });
  });

  it("takes the version only from the tag: workflow_dispatch has no inputs, nothing reads inputs.*", async () => {
    const wf = await workflow();
    // "by hand" still means re-running from the tag ref itself (the guard test below enforces
    // that); it must not accept an operator-typed version that could disagree with the tag.
    expect((wf.on.workflow_dispatch as Record<string, unknown> | null | undefined)?.inputs).toBeUndefined();
    const text = await workflowText();
    expect(text).not.toMatch(/inputs\.version/);
    expect(text).not.toMatch(/inputs\./);
  });

  it("guards every publishing job and runs the verification gate first", async () => {
    const wf = await workflow();
    // #1570: each publishing job waits on its direct need's own result, never on the implicit success(), which is false whenever an earlier job in the
    // chain was skipped (a reused CI proof skips typecheck, lint and test-shards on purpose). A failed, skipped or cancelled direct need still stops it.
    // The GitHub release, the npm packages and the installer are each a build job (no publish right) and a publish job behind it; the pack jobs wait on `release`.
    const chain = { "release-build": "images", release: "release-build", "npm-pack": "release", npm: "npm-pack", "npm-code-api-pack": "release", "npm-code-api": "npm-code-api-pack", "installer-pack": "release" } as const;
    for (const [name, need] of Object.entries(chain)) {
      expect(wf.jobs[name]?.needs, name).toBe(need);
      const condition = wf.jobs[name]?.if ?? "";
      expect(condition, name).toMatch(new RegExp(`^!cancelled\\(\\) && needs\\.${need}\\.result == 'success' && vars\\.AGENTX_PUBLISH_ENABLED == 'true'`));
      expect(condition, name).not.toMatch(/\balways\(\)|\bsuccess\(\)|\bfailure\(\)/);
    }
    // The installer's upload waits for the CLI's publish (latest/ must never point at a CLI that is not on npm) and for its own pack job, each on its own result.
    expect(wf.jobs.images?.needs).toEqual(["test", "executor-build"]);
    expect(wf.jobs.images?.if).toMatch(/^!cancelled\(\) && needs\.test\.result == 'success' && vars\.AGENTX_PUBLISH_ENABLED == 'true'/);
    expect(wf.jobs.installer?.needs).toEqual(["npm", "installer-pack"]);
    for (const name of ["installer", "installer-pack"]) {
      expect(wf.jobs[name]?.if, name).toContain("vars.AGENTX_PUBLISH_ENABLED == 'true' && vars.AGENTX_INSTALLER_BUCKET != ''");
      expect(wf.jobs[name]?.if, name).not.toMatch(/\balways\(\)|\bsuccess\(\)|\bfailure\(\)/);
    }
    expect(wf.jobs.installer?.if).toMatch(/^!cancelled\(\) && needs\.npm\.result == 'success' && needs\.installer-pack\.result == 'success' && /);
    expect(wf.jobs.prepare?.if).toBeUndefined();
    expect(wf.jobs.test?.needs).toEqual(["prepare", "typecheck", "lint", "test-shards"]);
    expect(wf.jobs.test?.if).toBe("always() && !cancelled()");
  });

  it("installs CI's pinned gitleaks in the test-shards job before the tests, so port-guard.test.ts's secret-scan cases do not fail for a missing scanner", async () => {
    const wf = await workflow();
    const ci = YAML.parse(await readFile(".github/workflows/ci.yml", "utf8")) as Workflow;
    const install = (job: Job) => job.steps.findIndex((step) => /^Install gitleaks/.test(step.name ?? ""));
    const steps = wf.jobs["test-shards"]!.steps;
    const index = install(wf.jobs["test-shards"]!);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(steps[index]!.run).toBe(ci.jobs.test!.steps[install(ci.jobs.test!)]!.run);
    expect(index).toBeLessThan(steps.findIndex((step) => (step.run ?? "").includes("npm test")));
  });

  it("checks CI proof in prepare, always builds and runs infra:synth, and falls back to parallel typecheck, lint and 8 sharded test jobs gated by test (#1559)", async () => {
    const wf = await workflow();
    // prepare: checkout with fetch-depth 2, check CI proof via shared script, build, pack build-output only when not proven, always run infra:synth.
    const prepare = wf.jobs.prepare!;
    const checkout = prepare.steps.find((s) => s.uses?.startsWith("actions/checkout"));
    expect(checkout?.with?.["fetch-depth"]).toBe(2);
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    const proofStep = prepare.steps.find((s) => s.id === "proof")!;
    expect(proofStep.env?.GH_TOKEN).toBe("${{ github.token }}");
    expect(proofStep.run).toContain('node scripts/release-ci-proof.ts --repository "$GITHUB_REPOSITORY" --commit "$GITHUB_SHA" --ignore-linux-runtime');
    expect(prepare.outputs).toEqual({
      proven: "${{ steps.proof.outputs.proven }}",
      candidate: "${{ steps.proof.outputs.candidate }}",
    });
    const prepareRuns = prepare.steps.map((s) => s.run ?? "");
    const buildIndex = prepareRuns.findIndex((r) => r.includes("npm run build"));
    const packIndex = prepare.steps.findIndex((s) => s.name === "Pack the build output");
    const uploadIndex = prepare.steps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact"));
    const synthIndex = prepareRuns.findIndex((r) => r.includes("npm run infra:synth"));
    expect(buildIndex).toBeGreaterThan(-1);
    expect(packIndex).toBeGreaterThan(buildIndex);
    expect(uploadIndex).toBeGreaterThan(packIndex);
    // infra:synth always runs (no `if:` gate) and runs after packing build-output so cdk.out/ is not packed.
    expect(synthIndex).toBeGreaterThan(uploadIndex);
    expect(prepare.steps[synthIndex]!.if).toBeUndefined();
    expect(prepare.steps[packIndex]!.if).toBe("steps.proof.outputs.proven != 'true'");
    expect(prepare.steps[uploadIndex]!.if).toBe("steps.proof.outputs.proven != 'true'");

    // Fallback jobs run only when no CI proof was found.
    for (const name of ["typecheck", "lint", "test-shards"]) {
      expect(wf.jobs[name]?.needs, name).toBe("prepare");
      expect(wf.jobs[name]?.if, name).toBe("needs.prepare.outputs.proven != 'true'");
    }
    expect(wf.jobs.typecheck!.steps.map((s) => s.run ?? "").join("\n")).toContain("npm run typecheck && npm run typecheck:all");

    // lint downloads and unpacks the fresh build output before linting.
    const lintSteps = wf.jobs.lint!.steps;
    const lintDownload = lintSteps.findIndex((s) => s.uses?.startsWith("actions/download-artifact"));
    const lintUnpack = lintSteps.findIndex((s) => s.name === "Unpack the build output");
    const lintRun = lintSteps.findIndex((s) => (s.run ?? "").includes("npm run lint"));
    expect(lintDownload).toBeGreaterThan(-1);
    expect(lintUnpack).toBeGreaterThan(lintDownload);
    expect(lintRun).toBeGreaterThan(lintUnpack);

    // test-shards runs an 8-way matrix using Vitest's --shard against the unpacked build output.
    const shards = wf.jobs["test-shards"]!;
    expect(shards.strategy?.["fail-fast"]).toBe(false);
    expect(shards.strategy?.matrix?.shard).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const shardUnpack = shards.steps.findIndex((s) => s.name === "Unpack the build output");
    const shardTest = shards.steps.findIndex((s) => (s.run ?? "").includes("npm test"));
    expect(shardUnpack).toBeGreaterThan(-1);
    expect(shardTest).toBeGreaterThan(shardUnpack);
    expect(shards.steps[shardTest]!.env).toEqual({
      SHARD: "${{ matrix.shard }}",
      SHARD_TOTAL: "${{ strategy.job-total }}",
    });
    expect(shards.steps[shardTest]!.run).toBe('npm test -- --shard="$SHARD/$SHARD_TOTAL"');

    // test gate verifies needs with release-ci-proof.ts --gate (no npm ci needed).
    const gate = wf.jobs.test!;
    expect(gate.steps.every((s) => s.run !== "npm ci")).toBe(true);
    const gateStep = gate.steps.find((s) => (s.run ?? "").includes("release-ci-proof.ts --gate"))!;
    expect(gateStep).toBeDefined();
    expect(gateStep.env?.NEEDS).toBe("${{ toJSON(needs) }}");
  });

  it("grants OIDC and write access only where they are needed", async () => {
    const wf = await workflow();
    expect(wf.jobs.prepare?.permissions).toEqual({ contents: "read", checks: "read" });
    for (const name of ["typecheck", "lint", "test-shards", "test"]) {
      expect(wf.jobs[name]?.permissions, name).toBeUndefined();
    }
    expect(wf.jobs.images?.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(wf.jobs.release?.permissions).toEqual({ contents: "write" });
    expect(wf.jobs.npm?.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(wf.jobs["npm-code-api"]?.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(wf.jobs.installer?.permissions).toEqual({ contents: "read", "id-token": "write" });
    // The jobs that run the repository's and its dependencies' code to prepare a publish hold no publish right: no OIDC token, no AWS role.
    for (const name of ["release-build", "npm-pack", "npm-code-api-pack", "installer-pack"]) {
      expect(wf.jobs[name]?.permissions, name).toEqual({ contents: "read" });
      expect(wf.jobs[name]?.steps.some((s) => s.uses?.startsWith("aws-actions/")), name).toBe(false);
    }
  });

  it("gives the jobs that hold the GitHub release's write right, npm's or AWS's publish right no repository or dependency code: no checkout, no install, no build, no cache, and the pack job's artifact checked before use", async () => {
    const wf = await workflow();
    const nodeVersion = (await readFile(".node-version", "utf8")).trim();
    for (const name of ["release", "npm", "npm-code-api", "installer"]) {
      const steps = wf.jobs[name]!.steps;
      expect(steps.some((s) => s.uses?.startsWith("actions/checkout")), name).toBe(false);
      // The one pinned npm install is the only thing these jobs install.
      for (const run of steps.map((s) => (s.run ?? "").replace("npm install -g --ignore-scripts npm@11.21.2", ""))) expect(run, name).not.toMatch(/\bnpm (ci|run|install)\b|\bnpx\b|\btsx\b/);
      for (const step of steps.filter((s) => s.uses?.startsWith("actions/setup-node"))) {
        expect(step.with?.cache, name).toBeUndefined();
        // No checkout means no .node-version to read: the version is written out and must stay the one the tests ran on.
        expect(step.with?.["node-version-file"], name).toBeUndefined();
        if (name !== "installer") expect(step.with?.["node-version"], name).toBe(nodeVersion);
      }
      const download = steps.find((s) => s.uses?.startsWith("actions/download-artifact"));
      expect(download, name).toBeDefined();
    }
    // Every publish job takes the pack job's own outputs (a second channel from the artifact) and refuses a file whose hash does not match.
    for (const [publish, pack] of [["npm", "npm-pack"], ["npm-code-api", "npm-code-api-pack"]] as const) {
      const step = wf.jobs[publish]!.steps.find((s) => (s.run ?? "").includes("npm publish"))!;
      expect(step.env?.PACKED_FILE, publish).toBe(`\${{ needs.${pack}.outputs.file }}`);
      expect(step.env?.PACKED_SHA256, publish).toBe(`\${{ needs.${pack}.outputs.sha256 }}`);
      expect(step.run, publish).toContain("sha256sum --check --strict");
      expect(step.run!.indexOf("sha256sum --check"), publish).toBeLessThan(step.run!.indexOf("npm publish"));
      expect(step.run, publish).not.toContain("*.tgz");
    }
    // The release job checks the build job's files (its sums output, then the exact file set) and then runs only `gh release create`, against the repository by name.
    const releaseSteps = wf.jobs.release!.steps;
    const releaseCheck = releaseSteps.findIndex((s) => s.name === "Check the release files");
    const releaseCreate = releaseSteps.findIndex((s) => (s.run ?? "").includes("gh release create"));
    expect(releaseCheck).toBeGreaterThanOrEqual(0);
    expect(releaseCheck).toBeLessThan(releaseCreate);
    expect(releaseSteps[releaseCheck]!.env?.SUMS).toBe("${{ needs.release-build.outputs.sums }}");
    const check = releaseSteps[releaseCheck]!.run!;
    expect(check).toContain("sha256sum --check --strict SHA256SUMS");
    // Every file is checked with an explicit failure (a `test -f && test ! -L` loop ignores all but its last file), and SHA256SUMS lists exactly the two files.
    expect(check).toContain('if [ ! -f "$file" ] || [ -L "$file" ]; then');
    expect(check).not.toMatch(/test -f/);
    expect(check).toContain("SHA256SUMS does not list exactly the tarball and release.json");
    const create = releaseSteps[releaseCreate]!.run!;
    expect(create).toContain('--repo "$GITHUB_REPOSITORY"');
    expect(create).toContain("--verify-tag");
    // The notes are the tag's message read through the API here, not a file the build job wrote.
    expect(create).toContain('gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/v$VERSION"');
    expect(create).toContain('--notes-file "$RUNNER_TEMP/release-notes.txt"');
    expect(wf.jobs["release-build"]!.steps.map((s) => s.run ?? "").join("\n")).not.toContain("git tag");
    expect(create).not.toContain("--notes-from-tag");
    expect(releaseSteps.slice(releaseCreate + 1)).toEqual([]);
    const installerSteps = wf.jobs.installer!.steps;
    const checkIndex = installerSteps.findIndex((s) => s.name === "Check the installer files");
    const credentialsIndex = installerSteps.findIndex((s) => s.uses?.startsWith("aws-actions/configure-aws-credentials"));
    expect(checkIndex).toBeGreaterThanOrEqual(0);
    expect(checkIndex).toBeLessThan(credentialsIndex);
    expect(installerSteps[checkIndex]!.env?.SUMS).toBe("${{ needs.installer-pack.outputs.sums }}");
    // After the credential, only copies: the versioned files go before latest/, which points at them.
    const upload = installerSteps.slice(credentialsIndex + 1).map((s) => s.run ?? "").join("\n");
    expect(upload.indexOf('aws s3 cp --recursive "$RUNNER_TEMP/installer/$VERSION"')).toBeGreaterThanOrEqual(0);
    expect(upload.indexOf("--recursive")).toBeLessThan(upload.indexOf('s3://$BUCKET/latest/installer.template.json'));
    expect(upload.replace(/aws s3 cp[^\n]*/g, "").replace(/VERSION="\$\{VERSION#v\}"/, "").trim()).toBe("");
  });

  it("publishes to npm from a GitHub-hosted runner, the only kind npm's provenance check accepts (#1568)", async () => {
    const wf = await workflow();
    expect(wf.jobs.npm?.["runs-on"]).toBe("ubuntu-latest");
  });

  it("builds the images with buildx (the worker for arm64, and amd64 when AGENTX_PUBLISH_WORKER_AMD64 is true: see worker-image-platforms.test.ts), pushes one digest per image, and cross-checks the registry digest before publishing", async () => {
    const wf = await workflow();
    const steps = wf.jobs.images!.steps;
    const buildxIndex = steps.findIndex((s) => s.uses?.startsWith("useblacksmith/setup-docker-builder"));
    expect(buildxIndex).toBeGreaterThanOrEqual(0);
    const push = steps.map((s) => s.run ?? "").join("\n");
    const buildIndex = push.indexOf("docker buildx build");
    expect(buildIndex).toBeGreaterThanOrEqual(0);
    // The buildx builder (useblacksmith/setup-docker-builder) must be set up as an earlier *step* than the one containing the build.
    const pushStepIndex = steps.findIndex((s) => (s.run ?? "").includes("docker buildx build"));
    expect(buildxIndex).toBeLessThan(pushStepIndex);

    const workerPlatforms = push.match(/worker\) platforms=([^\s;]+)/)?.[1];
    expect(workerPlatforms).toBe("$worker_platforms");
    expect(push).toContain('worker_platforms=linux/arm64; if [ "$PUBLISH_WORKER_AMD64" = "true" ]; then worker_platforms=linux/arm64,linux/amd64; fi');
    // Without these, buildx adds attestation entries to the pushed index, and the digest read back would
    // be the index's, not the image's. With them, the worker's index lists exactly its platforms.
    expect(push).toContain("--provenance=false");
    expect(push).toContain("--sbom=false");
    expect(push).toContain("containerimage.digest");

    // The registry, not just the local build metadata, must confirm what got pushed.
    expect(push).toContain("docker buildx imagetools inspect");
    expect(push).toMatch(/imagetools inspect "\$repo:\$VERSION" --format '\{\{json \.Manifest\.Digest\}\}'/);
    expect(push).toMatch(/registry_digest/);
    // Fails on an empty/null registry digest, and on a mismatch against the pushed digest.
    expect(push).toMatch(/registry_digest"\s*\]\s*\|\|\s*\[\s*"\$registry_digest"\s*=\s*"null"/);
    expect(push).toMatch(/"\$registry_digest"\s*!=\s*"\$digest"/);
    expect(push).toContain("exit 1");
    expect(push).toContain("@$registry_digest");

    const release = wf.jobs["release-build"]!.steps.map((s) => s.run ?? "").join("\n");
    const createRelease = wf.jobs.release!.steps.map((s) => s.run ?? "").join("\n");
    expect(release.indexOf("release:verify")).toBeGreaterThan(release.indexOf("release:build"));
    // The release is created by the other job, and only from what the verified build left behind.
    expect(release).not.toContain("gh release create");
    expect(wf.jobs.release!.needs).toBe("release-build");
    expect(createRelease).toContain("gh release create");
    expect(release).toContain('--worker-image "$WORKER"');
    // The browser executor ships with every release, built for linux/arm64 from its own Dockerfile and pinned by the same
    // registry-confirmed digest as the worker, and recorded in release.json for the runtime stack to take.
    expect(wf.jobs.images!.outputs?.executor).toBe("${{ steps.push.outputs.executor }}");
    // Off by default: a tagged release must not fail on a repository the owner has not created yet.
    expect(push).toContain('if [ "$PUBLISH_EXECUTOR" = "true" ]; then images="executor $images"; fi');
    expect(push).toContain("for image in $images; do");
    expect(wf.jobs.images!.steps.find((step) => step.id === "push")?.env?.PUBLISH_EXECUTOR).toBe("${{ vars.AGENTX_PUBLISH_EXECUTOR_IMAGE }}");
    expect(wf.jobs["executor-build"]!.steps.map((s) => s.run ?? "").join("\n")).toContain("environments/e2e-executor/Dockerfile");
    // The flag is passed only when the images job produced an executor digest.
    expect(release).toContain('if [ -n "$EXECUTOR" ]; then executor_flag=(--executor-image "$EXECUTOR"); fi');
    expect(release).toContain('"${executor_flag[@]}"');
    expect(wf.jobs["release-build"]!.steps.some((s) => s.env?.EXECUTOR === "${{ needs.images.outputs.executor }}")).toBe(true);
    // Issue #1554: the self-hosted Model Gateway image ships with every release (linux/arm64) and is passed to release:build.
    expect(wf.jobs.images!.outputs?.gateway).toBe("${{ steps.push.outputs.gateway }}");
    expect(push).toContain("environments/model-gateway/Dockerfile");
    expect(release).toContain('--gateway-image "$GATEWAY"');
    expect(wf.jobs["release-build"]!.steps.some((s) => s.env?.GATEWAY === "${{ needs.images.outputs.gateway }}")).toBe(true);
    expect(wf.jobs.release!.steps.some((s) => s.env?.GH_TOKEN === "${{ github.token }}")).toBe(true);
    expect(wf.jobs["release-build"]!.steps.some((s) => s.env?.GH_TOKEN !== undefined)).toBe(false);
  });

  it("smoke-tests the executor image in a job with no id-token, and the images job pushes only that very image: loaded, same file hash and image ID, before the publish role is assumed", async () => {
    const wf = await workflow();
    // executor-build: no OIDC token (a step of a job with id-token: write can assume the publish role from its first step), only when the executor is published.
    const build = wf.jobs["executor-build"]!;
    expect(build.permissions).toEqual({ contents: "read" });
    expect(build.needs).toBe("test");
    expect(build.if).toMatch(/vars\.AGENTX_PUBLISH_ENABLED == 'true' && vars\.AGENTX_PUBLISH_EXECUTOR_IMAGE == 'true'$/);
    expect(build["runs-on"]).toBe("blacksmith-4vcpu-ubuntu-2404-arm");
    expect(build.steps.some((s) => s.uses?.startsWith("aws-actions/"))).toBe(false);
    const built = build.steps.find((s) => s.id === "build")!.run!;
    // Built into the local Docker (never --push), smoked through the shared script with no tool download, then saved: smoke before save.
    expect(built).toContain("--platform linux/arm64");
    expect(built).toContain("--load");
    expect(built).not.toContain("--push");
    expect(built).toContain("environments/e2e-executor/Dockerfile");
    expect(built).toContain("npx --no-install tsx scripts/executor-smoke.ts agentx-executor:candidate");
    expect(built.indexOf("--load")).toBeLessThan(built.indexOf("executor-smoke.ts"));
    expect(built.indexOf("executor-smoke.ts")).toBeLessThan(built.indexOf("docker save"));
    expect(build.outputs).toEqual({ image_id: "${{ steps.build.outputs.image_id }}", sha256: "${{ steps.build.outputs.sha256 }}" });
    const runs = build.steps.map((s) => s.run ?? "");
    expect(runs.findIndex((r) => r.includes("npm ci"))).toBeLessThan(runs.findIndex((r) => r.includes("sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0")));
    expect(runs.findIndex((r) => r.includes("npm ci && npm run build"))).toBeLessThan(runs.findIndex((r) => r.includes("docker buildx build")));
    expect(built).not.toMatch(/--no-sandbox|seccomp=unconfined/);

    // images: waits for the build job (or its deliberate skip while the executor is off), installs and builds nothing from the repository, and loads the image
    // before assuming the role.
    const images = wf.jobs.images!;
    expect(images.needs).toEqual(["test", "executor-build"]);
    expect(images.if).toContain("(needs.executor-build.result == 'success' || (needs.executor-build.result == 'skipped' && vars.AGENTX_PUBLISH_EXECUTOR_IMAGE != 'true'))");
    expect(images.if).not.toMatch(/\balways\(\)|\bsuccess\(\)|\bfailure\(\)/);
    const steps = images.steps;
    const index = (match: (step: (typeof steps)[number]) => boolean) => steps.findIndex(match);
    const text = (step: (typeof steps)[number]) => step.run ?? "";
    const awsIndex = index((step) => step.uses?.startsWith("aws-actions/configure-aws-credentials") === true);
    const qemuIndex = index((step) => step.uses?.startsWith("docker/setup-qemu-action") === true);
    const builderIndex = index((step) => step.uses?.startsWith("useblacksmith/setup-docker-builder") === true);
    const pushIndex = index((step) => step.id === "push");
    expect(steps.some((s) => s.uses?.startsWith("actions/setup-node") || /\bnpm (ci|run)\b|sysctl|executor-smoke/.test(text(s)))).toBe(false);
    expect(qemuIndex).toBeGreaterThanOrEqual(0);
    expect(steps[qemuIndex]?.with).toEqual({
      platforms: "amd64",
      image: "tonistiigi/binfmt:qemu-v10.2.3@sha256:400a4873b838d1b89194d982c45e5fb3cda4593fbfd7e08a02e76b03b21166f0",
    });
    expect(qemuIndex).toBeLessThan(awsIndex);
    expect(steps[qemuIndex]?.if).toBe("vars.AGENTX_PUBLISH_WORKER_AMD64 == 'true'");
    const download = index((step) => step.uses?.startsWith("actions/download-artifact") === true);
    const load = index((step) => step.name === "Load the smoke-tested executor image");
    for (const found of [download, load]) { expect(found).toBeGreaterThan(builderIndex); expect(found).toBeLessThan(awsIndex); expect(steps[found]!.if).toBe("vars.AGENTX_PUBLISH_EXECUTOR_IMAGE == 'true'"); }
    expect(download).toBeLessThan(load);
    expect(steps[load]!.env).toEqual({ IMAGE_ID: "${{ needs.executor-build.outputs.image_id }}", IMAGE_SHA256: "${{ needs.executor-build.outputs.sha256 }}" });
    const loadRun = text(steps[load]!);
    expect(loadRun.indexOf("sha256sum --check --strict")).toBeLessThan(loadRun.indexOf("docker load"));
    expect(loadRun.indexOf("docker load")).toBeLessThan(loadRun.indexOf('docker image inspect --format \'{{.Id}}\' agentx-executor:candidate'));
    expect(awsIndex).toBeLessThan(pushIndex);
    expect(builderIndex).toBeLessThan(pushIndex);
    expect(images["runs-on"]).toBe("blacksmith-4vcpu-ubuntu-2404-arm");
    // The executor branch of the push step tags and pushes the loaded image, only if it is still the tested image ID; it never builds the executor.
    const push = text(steps[pushIndex]!);
    expect(steps[pushIndex]!.env?.EXECUTOR_IMAGE_ID).toBe("${{ needs.executor-build.outputs.image_id }}");
    const branch = push.slice(push.indexOf('if [ "$image" = executor ]; then'), push.indexOf("else\n"));
    expect(branch).not.toContain("docker buildx build");
    expect(branch).toContain('"$EXECUTOR_IMAGE_ID"');
    expect(branch.indexOf("docker image inspect")).toBeLessThan(branch.indexOf("docker tag"));
    expect(branch.indexOf("docker tag")).toBeLessThan(branch.indexOf('docker push "$repo:$VERSION"'));
    expect(branch).toContain("digest=$(docker push");
    // The registry still confirms what was pushed, whichever branch pushed it.
    expect(push.indexOf("registry_digest=$(")).toBeGreaterThan(push.indexOf("docker push"));
    expect(push).not.toMatch(/--no-sandbox|seccomp=unconfined/);
  });

  it("publishes only a tarball that is one package/ tree with one package.json (npm reads the manifest after stripping the first path part), and runs the release check on real files", async () => {
    const wf = await workflow();
    const work = mkdtempSync(join(tmpdir(), "release-workflow-"));
    try {
      const bin = join(work, "bin");
      mkdirSync(bin);
      // A stand-in npm: `npm view` finds nothing (so the job goes on to publish) and every other call is recorded on stdout.
      writeFileSync(join(bin, "npm"), '#!/bin/sh\nif [ "$1" = view ]; then exit 1; fi\necho "STUB npm $*"\n');
      chmodSync(join(bin, "npm"), 0o755);
      const run = (script: string, env: Record<string, string>, cwd: string) => spawnSync("bash", ["-e", "-c", script], { cwd, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH ?? ""}`, ...env } });
      const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
      const cases = [
        { job: "npm", dir: "npm-cli", name: "@preplabsai/rovara-code", file: "preplabsai-rovara-code-1.2.3.tgz", packed: "NAME" },
        { job: "npm-code-api", dir: "npm-code-api", name: "@preplabsai/rovara-code-api", file: "preplabsai-rovara-code-api-1.2.3.tgz", packed: "NAME" },
      ];
      for (const { job, dir, name, file } of cases) {
        const step = wf.jobs[job]!.steps.find((candidate) => (candidate.run ?? "").includes("npm publish"))!;
        const attempt = (label: string, extraEntry: boolean) => {
          const root = join(work, `${job}-${label}`);
          const artifact = join(root, dir);
          mkdirSync(join(root, "tree", "package"), { recursive: true });
          mkdirSync(artifact);
          writeFileSync(join(root, "tree", "package", "package.json"), JSON.stringify({ name, version: "1.2.3" }));
          const entries = ["package"];
          if (extraEntry) {
            mkdirSync(join(root, "tree", "x"));
            writeFileSync(join(root, "tree", "x", "package.json"), JSON.stringify({ name, version: "99.0.0" }));
            entries.push("x");
          }
          execFileSync("tar", ["-czf", join(artifact, file), "-C", join(root, "tree"), ...entries]);
          return run(step.run!, { RUNNER_TEMP: root, VERSION: "v1.2.3", NAME: name, PACKED_FILE: file, PACKED_SHA256: sha256(join(artifact, file)) }, root);
        };
        const good = attempt("good", false);
        expect(good.stderr, job).toBe("");
        expect(good.status, job).toBe(0);
        expect(good.stdout, job).toContain("STUB npm publish");
        expect(good.stdout, job).toContain("--ignore-scripts");
        // The right name, version and hash, but a second manifest at x/package.json that npm would read instead: refused before anything is published.
        const crafted = attempt("crafted", true);
        expect(crafted.status, job).toBe(1);
        expect(crafted.stderr, job).toContain("is not a single package/ tree with one package.json");
        expect(crafted.stdout, job).not.toContain("STUB npm publish");
      }

      // The release job's check: the right files pass; a symlink in place of release.json, which the checksums alone would accept, is refused.
      const check = wf.jobs.release!.steps.find((step) => step.name === "Check the release files")!;
      const prepare = (label: string, link: boolean) => {
        const root = join(work, `release-${label}`);
        const files = join(root, "release-files");
        mkdirSync(files, { recursive: true });
        writeFileSync(join(files, "agentx-1.2.3.tar.gz"), "tarball");
        if (link) {
          writeFileSync(join(root, "elsewhere.json"), "{}");
          symlinkSync(join(root, "elsewhere.json"), join(files, "release.json"));
        } else writeFileSync(join(files, "release.json"), "{}");
        writeFileSync(join(files, "SHA256SUMS"), `${sha256(join(files, "agentx-1.2.3.tar.gz"))}  agentx-1.2.3.tar.gz\n${sha256(join(files, "release.json"))}  release.json\n`);
        return run(check.run!, { RUNNER_TEMP: root, VERSION: "v1.2.3", SUMS: sha256(join(files, "SHA256SUMS")) }, root);
      };
      expect(prepare("good", false).status).toBe(0);
      const linked = prepare("link", true);
      expect(linked.status).toBe(1);
      expect(linked.stderr).toContain("release.json is not a regular file");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("pins every action used in a job that holds a credential by commit SHA, with the tag named in a comment (a moved tag must not change what runs with the credential)", async () => {
    const text = await workflowText();
    const wf = await workflow();
    const credentialed = ["images", "release", "npm", "npm-code-api", "installer", "executor-build"];
    for (const name of credentialed) {
      for (const step of wf.jobs[name]!.steps.filter((s) => s.uses !== undefined)) {
        if (name === "executor-build" && !step.uses!.startsWith("useblacksmith/")) continue;
        expect(step.uses, `${name}: ${step.uses}`).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
        expect(text, step.uses).toMatch(new RegExp(`uses: ${step.uses!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} # v\\d+\\.\\d+\\.\\d+`));
      }
    }
    // The third-party builder is one of them, and it runs with the AWS credential in its environment.
    expect(wf.jobs.images!.steps.find((s) => s.uses?.startsWith("useblacksmith/setup-docker-builder@"))?.uses).toMatch(/@[0-9a-f]{40}$/);
  });

  it("builds, smokes and pushes the executor before it pushes the worker or the slack image (Ruling AI)", async () => {
    // Image tags are immutable once pushed: a failing executor smoke after the worker and slack
    // pushes would leave half a release in the registry. Run the push step's own list-building
    // lines to see the order the loop would take, rather than matching text.
    const wf = await workflow();
    const push = wf.jobs.images!.steps.find((step) => step.id === "push")!.run!;
    const lines = push.split("\n").filter((line) => /^\s*images=|^\s*if \[ "\$PUBLISH_EXECUTOR"/.test(line)).join("\n");
    const order = (flag: string) => execFileSync("bash", ["-c", `PUBLISH_EXECUTOR=${flag}\n${lines}\necho "$images"`], { encoding: "utf8" }).trim();
    expect(order("true")).toBe("executor worker slack gateway");
    expect(order("")).toBe("worker slack gateway");
  });

  it("runs the images push step with shell: bash, so a failing `imagetools inspect | tr` fails the step instead of being swallowed by the pipe", async () => {
    const wf = await workflow();
    const push = wf.jobs.images!.steps.find((s) => s.id === "push");
    expect(push).toBeDefined();
    // Without an explicit shell, GitHub Actions runs a Linux run: step as plain `bash -e {0}`, not
    // `bash --noprofile --norc -eo pipefail {0}`; only shell: bash turns pipefail on.
    expect(push?.shell).toBe("bash");
  });

  it("never prints secrets", async () => {
    const text = await workflowText();
    expect(text).not.toMatch(/echo[^\n]*secrets\./);
    expect(text).not.toMatch(/set -x/);
  });

  it("no run: script interpolates a GitHub Actions expression; everything flows through env", async () => {
    const wf = await workflow();
    for (const [jobName, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps) {
        if (step.run) expect(step.run, `${jobName}: ${step.run}`).not.toContain("${{");
      }
    }
  });

  it("refuses to run the images job's publishing steps unless the ref is a version tag matching vX.Y.Z", async () => {
    const wf = await workflow();
    const steps = wf.jobs.images!.steps;
    // The publish role's trust policy only allows this repository's v* tags, so a
    // workflow_dispatch run started from a branch would otherwise fail deep inside
    // configure-aws-credentials with an opaque AssumeRoleWithWebIdentity error. Guard first, and
    // fail clearly, before checkout or any AWS action runs. GITHUB_REF/GITHUB_REF_NAME are the
    // runner's own default env vars, read directly rather than interpolated in as `${{ github.ref
    // }}` (see the "no run: script interpolates" test above).
    const guardIndex = steps.findIndex((s) => (s.run ?? "").includes("GITHUB_REF"));
    expect(guardIndex).toBeGreaterThanOrEqual(0);
    const guard = steps[guardIndex]!;
    expect(guard.run).toContain("$GITHUB_REF");
    expect(guard.run).toMatch(/refs\/tags\/v\*/);
    expect(guard.run).toContain("$GITHUB_REF_NAME");
    expect(guard.run).toMatch(/\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/);
    expect(guard.run).toMatch(/exit 1/);
    const checkoutIndex = steps.findIndex((s) => s.uses?.startsWith("actions/checkout"));
    expect(checkoutIndex).toBeGreaterThan(guardIndex);
    const credentialsIndex = steps.findIndex((s) => s.uses?.startsWith("aws-actions/configure-aws-credentials"));
    expect(credentialsIndex).toBeGreaterThan(guardIndex);
  });

  it("refuses to publish a tag whose commit is not on mainline, before checkout or any AWS action runs", async () => {
    const wf = await workflow();
    const steps = wf.jobs.images!.steps;
    // A vX.Y.Z tag on a feature branch's commit would otherwise publish unreviewed code. The
    // compare API's "identical" or "behind" means the tagged commit is mainline's tip or an ancestor.
    const guardIndex = steps.findIndex((s) => (s.run ?? "").includes("/compare/mainline..."));
    expect(guardIndex).toBeGreaterThanOrEqual(0);
    const guard = steps[guardIndex]!;
    expect(guard.env?.GH_TOKEN).toBe("${{ github.token }}");
    expect(guard.run).toContain("repos/$GITHUB_REPOSITORY/compare/mainline...$GITHUB_SHA");
    expect(guard.run).toMatch(/!= identical && "\$status" != behind/);
    expect(guard.run).toMatch(/exit 1/);
    const checkoutIndex = steps.findIndex((s) => s.uses?.startsWith("actions/checkout"));
    expect(checkoutIndex).toBeGreaterThan(guardIndex);
    const credentialsIndex = steps.findIndex((s) => s.uses?.startsWith("aws-actions/configure-aws-credentials"));
    expect(credentialsIndex).toBeGreaterThan(guardIndex);
  });

  it("publishes npm with trusted publishing (OIDC): no stored token, one exactly pinned npm 11 installed first, no --provenance flag (trusted publishing adds it)", async () => {
    const text = await workflowText();
    expect(text).not.toMatch(/NPM_TOKEN/);
    expect(text).not.toMatch(/NODE_AUTH_TOKEN/);

    const wf = await workflow();
    const npmSteps = wf.jobs.npm!.steps;
    // An exact version (11.5.1 is the first with trusted publishing), checked after the install; never a range or a tag.
    const upgradeIndex = npmSteps.findIndex((s) => (s.run ?? "").includes("npm install -g --ignore-scripts npm@11.21.2"));
    expect(npmSteps[upgradeIndex]?.run).toContain('test "$(npm --version)" = "11.21.2"');
    const publishIndex = npmSteps.findIndex((s) => (s.run ?? "").includes("npm publish"));
    expect(upgradeIndex).toBeGreaterThanOrEqual(0);
    expect(publishIndex).toBeGreaterThan(upgradeIndex);
    expect(npmSteps[publishIndex]!.run).toContain("--access public");
    // Trusted publishing adds provenance automatically for this public repository; no flag needed.
    expect(npmSteps[publishIndex]!.run).not.toContain("--provenance");
    // No script of the tarball or of npm's own install runs in the job that holds the OIDC token, and no cache is restored into it.
    expect(npmSteps[publishIndex]!.run).toContain('npm publish "$TARBALL" --access public --ignore-scripts');
    for (const name of ["npm", "npm-code-api"]) {
      expect(wf.jobs[name]!.steps.find((s) => s.uses?.startsWith("actions/setup-node"))?.with?.["package-manager-cache"], name).toBe(false);
      expect(wf.jobs[name]!.steps.find((s) => (s.run ?? "").includes("npm publish"))!.run, name).toContain("--ignore-scripts");
      expect(wf.jobs[name]!.steps.find((s) => (s.run ?? "").includes("npm install -g"))!.run, name).toContain("--ignore-scripts npm@11.21.2");
    }
  });

  it("builds the workspace (npm run build) before any release: script runs, in every job that invokes one", async () => {
    const wf = await workflow();
    for (const [name, job] of Object.entries(wf.jobs)) {
      const runs = job.steps.map((s) => s.run ?? "");
      const releaseScriptIndex = runs.findIndex((r) => /\brelease:/.test(r));
      if (releaseScriptIndex === -1) continue;
      const buildIndex = runs.findIndex((r) => /\bnpm run build\b/.test(r));
      expect(buildIndex, `${name} job must run "npm run build" before any release: script`).toBeGreaterThanOrEqual(0);
      expect(buildIndex, name).toBeLessThan(releaseScriptIndex);
    }
    // Sanity: this test only means something if at least one job actually invokes a release: script.
    const anyReleaseScript = Object.values(wf.jobs).some((job) => job.steps.some((s) => /\brelease:/.test(s.run ?? "")));
    expect(anyReleaseScript).toBe(true);
  });

  it("has a top-level concurrency group keyed by ref, and never cancels a release already in flight", async () => {
    const wf = await workflow();
    expect(wf.concurrency).toEqual({ group: "release-${{ github.ref }}", "cancel-in-progress": false });
  });

  it("does not persist a git credential after checkout in every job that checks out", async () => {
    const wf = await workflow();
    for (const name of ["images", "release-build", "npm-pack", "npm-code-api-pack", "installer-pack"]) {
      const checkout = wf.jobs[name]!.steps.find((s) => s.uses?.startsWith("actions/checkout"));
      expect(checkout, name).toBeDefined();
      expect(checkout!.with?.["persist-credentials"], name).toBe(false);
    }
  });

  it("publishes the Code API package in its own pair of jobs, by the same trusted publishing and the same already-published skip, that the installer does not wait on, and leaves the CLI's jobs without a trace of it", async () => {
    const wf = await workflow();
    // The CLI's jobs hold no trace of the package: a failed package pack or publish can never fail them.
    for (const name of ["npm-pack", "npm"]) expect(wf.jobs[name]!.steps.map((s) => s.run ?? "").join("\n"), name).not.toContain("code-api");
    expect(wf.jobs.npm!.steps.map((s) => s.run ?? "").join("\n")).toContain('npm publish "$TARBALL" --access public --ignore-scripts');
    const pack = wf.jobs["npm-code-api-pack"];
    const job = wf.jobs["npm-code-api"];
    expect(pack).toBeDefined();
    expect(job).toBeDefined();
    // Same trigger as the CLI's jobs, and the publish job on a GitHub-hosted runner (npm's provenance check refuses self-hosted ones), but nothing waits on either.
    expect(pack!.needs).toBe("release");
    expect(pack!.if).toBe("!cancelled() && needs.release.result == 'success' && vars.AGENTX_PUBLISH_ENABLED == 'true'");
    expect(job!.needs).toBe("npm-code-api-pack");
    expect(job!.if).toBe("!cancelled() && needs.npm-code-api-pack.result == 'success' && vars.AGENTX_PUBLISH_ENABLED == 'true'");
    expect(job!["runs-on"]).toBe("ubuntu-latest");
    expect(job!.permissions).toEqual({ contents: "read", "id-token": "write" });
    for (const [name, other] of Object.entries(wf.jobs)) {
      const needs = other.needs === undefined ? [] : Array.isArray(other.needs) ? other.needs : [other.needs];
      if (name !== "npm-code-api") expect(needs, `${name} must not wait on the Code API jobs`).not.toContain("npm-code-api-pack");
      expect(needs, `${name} must not wait on the Code API jobs`).not.toContain("npm-code-api");
    }
    // The pack job: install, build, then pack the version from the tag, and hand over the one tarball by its exact name with its hash.
    const packRuns = pack!.steps.map((s) => s.run ?? "");
    const packIndexOf = (needle: string) => packRuns.findIndex((r) => r.includes(needle));
    expect(packIndexOf("npm ci")).toBeGreaterThanOrEqual(0);
    expect(packIndexOf("npm ci")).toBeLessThan(packIndexOf("npm run build"));
    expect(packIndexOf("npm run build")).toBeLessThan(packIndexOf("release:pack-code-api"));
    const packStep = pack!.steps.find((s) => s.id === "pack")!;
    expect(packStep.env).toEqual({ VERSION: "${{ github.ref_name }}" });
    expect(packStep.run).toContain('npm run release:pack-code-api -- --version "$VERSION" --out "$RUNNER_TEMP/code-api"');
    expect(packStep.run).toContain('FILE="preplabsai-rovara-code-api-$VERSION.tgz"');
    expect(pack!.outputs).toEqual({ file: "${{ steps.pack.outputs.file }}", sha256: "${{ steps.pack.outputs.sha256 }}" });
    // The publish job: the same version, from the same tag, and a fixed name (the CLI's name is a repository variable; this package's name is not).
    const steps = job!.steps;
    const runs = steps.map((s) => s.run ?? "");
    const publishIndex = runs.findIndex((r) => r.includes("npm publish"));
    const api = steps[publishIndex]!;
    expect(api.env).toMatchObject({ VERSION: "${{ github.ref_name }}", NAME: "@preplabsai/rovara-code-api" });
    expect(runs.findIndex((r) => r.includes("npm install -g --ignore-scripts npm@11.21.2"))).toBeLessThan(publishIndex);
    expect(api.run).toContain('VERSION="${VERSION#v}"');
    expect(api.run).toMatch(/npm view "\$NAME@\$VERSION" dist\.integrity/);
    expect(api.run).toMatch(/already published[^\n]*skipping/);
    expect(api.run!.indexOf("npm view")).toBeLessThan(api.run!.indexOf("npm publish"));
    // The skip compares the registry's integrity with the local tarball's and warns (it does not fail) when they differ, then still skips.
    expect(api.run).toMatch(/openssl dgst -sha512/);
    expect(api.run).toMatch(/::warning::[^\n]*differ/);
    expect(api.run).toMatch(/skipping npm publish"\n\s*exit 0/);
    // The exact file, never a glob: a name or version that drifted publishes nothing.
    expect(api.run).toContain('FILE="preplabsai-rovara-code-api-$VERSION.tgz"');
    expect(api.run).toContain('npm publish "$TARBALL" --access public --ignore-scripts');
    expect(api.run).not.toContain("*.tgz");
    expect(pack!["timeout-minutes"]).toBe(15);
    expect(api.run).not.toContain("--provenance");
    expect(api.run).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|--tag|--otp/);
  });

  it("skips npm publish instead of failing when the version is already on the registry", async () => {
    const wf = await workflow();
    const npmRun = wf.jobs.npm!.steps.map((s) => s.run ?? "").join("\n");
    expect(npmRun).toMatch(/npm view "\$NAME@\$VERSION" version/);
    expect(npmRun).toMatch(/already published[^\n]*skipping/);
    const viewIndex = npmRun.indexOf("npm view");
    const publishIndex = npmRun.lastIndexOf("npm publish");
    expect(viewIndex).toBeGreaterThanOrEqual(0);
    expect(publishIndex).toBeGreaterThan(viewIndex);
  });
});
