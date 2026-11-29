// X86 (design section 3.5, PR-3): Rovara builds, ships and runs ONE platform, linux/amd64, natively. Every image of the release is built for it on an x86 runner with no
// emulation, and the registry must say so before a digest is published. (Until this change the worker was arm64, with an opt-in amd64 half built under QEMU.)
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";

const workflow = readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8");
const bootScript = readFileSync(new URL("../../packages/worker/ec2/boot.sh", import.meta.url), "utf8");
const parsed = YAML.parse(workflow) as { jobs: Record<string, { "runs-on": string; steps: Array<{ if?: string; uses?: string; id?: string; env?: Record<string, string>; run?: string }> }> };

const scratch: string[] = [];
afterEach(() => { for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function temporary(): string { const directory = mkdtempSync(join(tmpdir(), "worker-image-platforms-")); scratch.push(directory); return directory; }
function fake(bin: string, name: string, body: string): void { writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, name), 0o755); }

describe("the release build plan", () => {
  it("builds every image for linux/amd64 on an x86 runner, with no emulation step and no per-image platform plan", () => {
    for (const job of ["images", "executor-build", "worker-build"]) expect(parsed.jobs[job]!["runs-on"], job).toBe("blacksmith-4vcpu-ubuntu-2404");
    for (const job of Object.values(parsed.jobs)) expect(job["runs-on"]).not.toMatch(/arm/);
    expect(parsed.jobs.images!.steps.some((step) => step.uses?.startsWith("docker/setup-qemu-action"))).toBe(false);
    expect(workflow).not.toMatch(/AGENTX_PUBLISH_WORKER_AMD64|PUBLISH_WORKER_AMD64|qemu|binfmt|linux\/arm64|worker_platforms/i);
    // The slack and gateway images are built and pushed in `images`; the worker and the executor are built (and smoke-tested) in their own jobs with no id-token, and `images` pushes those.
    expect(workflow).toContain('docker buildx build --platform linux/amd64 --provenance=false --sbom=false --file "$dockerfile" --tag "$repo:$VERSION" --push --metadata-file "$RUNNER_TEMP/$image.json" .');
    expect(workflow).toContain("docker buildx build --platform linux/amd64 --provenance=false --sbom=false --file environments/base/Dockerfile --tag agentx-worker:candidate --load .");
    expect(workflow).toContain("docker buildx build --platform linux/amd64 --provenance=false --sbom=false --file environments/e2e-executor/Dockerfile --tag agentx-executor:candidate --load .");
    // One build per image, one digest: no second build or tag per architecture.
    expect(workflow.match(/docker buildx build/g)).toHaveLength(3);
  });

  /** The workflow's own platform check, run against a registry that answers `answer` to `imagetools inspect`. */
  function platformCheck(answer: string): { status: number | null; stdout: string; stderr: string } {
    const line = /^\s*(served=\$\(docker buildx imagetools inspect .*\))$/m.exec(workflow)?.[1];
    expect(line, "the workflow reads the platform the registry holds").toBeDefined();
    const check = /if \[ "\$served" != "linux\/amd64" \]; then\n[\s\S]*?\n\s*fi/.exec(workflow)?.[0];
    expect(check, "the workflow compares it").toBeDefined();
    const directory = temporary();
    const bin = join(directory, "bin");
    mkdirSync(bin);
    fake(bin, "docker", `[ "$1 $2 $3" = "buildx imagetools inspect" ] && printf '%s' '${answer}'`);
    return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", `repo=r VERSION=1 registry_digest=sha256:x\n${line}\n${check}\necho ok:$served`], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH ?? ""}` } });
  }

  it("refuses to publish an image the registry does not hold as linux/amd64", () => {
    expect(platformCheck("linux/amd64")).toMatchObject({ status: 0, stdout: "ok:linux/amd64\n" });
    for (const answer of ["linux/arm64", "linux/", "/", "<nil>/<nil>"]) {
      const ran = platformCheck(answer);
      expect(ran.status, answer).toBe(1);
      expect(ran.stderr).toContain("::error::the image");
    }
  });

  it("checks the platform after the registry digest matches, and before the digest is published", () => {
    expect(workflow.indexOf('"$registry_digest" != "$digest"')).toBeLessThan(workflow.indexOf("imagetools inspect \"$repo@$registry_digest\""));
    expect(workflow.indexOf("imagetools inspect \"$repo@$registry_digest\"")).toBeLessThan(workflow.indexOf('echo "$image=$repo@$registry_digest"'));
  });
});

describe("the release pushes only a worker image that passed the smoke test (PR-3b)", () => {
  const worker = parsed.jobs["worker-build"]!;
  const text = (job: { steps: Array<{ run?: string }> }) => job.steps.map((step) => step.run ?? "").join("\n");

  it("builds the worker with no publish credential, smoke-tests the loaded image with the very script CI runs, and only then saves it", () => {
    expect((worker as unknown as { permissions: Record<string, string> }).permissions).toEqual({ contents: "read" });
    expect(worker.steps.some((step) => step.uses?.startsWith("aws-actions/"))).toBe(false);
    const run = text(worker);
    expect(run).toContain("--tag agentx-worker:candidate --load");
    expect(run.indexOf("node scripts/worker-toolchain-smoke.ts agentx-worker:candidate")).toBeGreaterThan(run.indexOf("--load"));
    expect(run.indexOf("docker save agentx-worker:candidate")).toBeGreaterThan(run.indexOf("worker-toolchain-smoke.ts"));
    expect(run).not.toContain("--push");
    expect(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")).toContain("node scripts/worker-toolchain-smoke.ts agentx-worker:ci");
  });

  it("makes the images job wait for it, load the same bytes (file hash and image ID), and push that image instead of building one", () => {
    expect(parsed.jobs.images!.steps.length).toBeGreaterThan(0);
    const images = parsed.jobs.images as unknown as { needs: string[]; if: string };
    expect(images.needs).toContain("worker-build");
    expect(images.if).toContain("needs.worker-build.result == 'success'");
    const run = text(parsed.jobs.images!);
    const load = run.indexOf("worker-build job reported");
    expect(load).toBeGreaterThan(-1);
    expect(run).toContain('"$(docker image inspect --format \'{{.Id}}\' agentx-worker:candidate)" != "$IMAGE_ID"');
    expect(run).toContain('if [ "$image" = executor ] || [ "$image" = worker ]; then');
    expect(run).toContain('docker tag "agentx-$image:candidate" "$repo:$VERSION"');
    // The credential is assumed after the image is checked, never before.
    const steps = parsed.jobs.images!.steps;
    expect(steps.findIndex((step) => step.uses?.startsWith("aws-actions/configure-aws-credentials"))).toBeGreaterThan(steps.findIndex((step) => (step.run ?? "").includes("worker-build job reported")));
  });

  it("rehearses the platform read-back on the test registry with the very line the release runs (F3)", () => {
    const line = "docker buildx imagetools inspect \"$repo@$registry_digest\" --format '{{.Image.OS}}/{{.Image.Architecture}}'";
    expect(workflow).toContain(line);
    const rehearsal = readFileSync(new URL("../../.github/workflows/release-test.yml", import.meta.url), "utf8");
    expect(rehearsal).toContain("docker buildx imagetools inspect \"$repo@$digest\" --format '{{.Image.OS}}/{{.Image.Architecture}}'");
    expect(rehearsal).toContain('if [ "$served" != "linux/amd64" ]; then');
  });
});

describe("a worker boot gets its image from the registry by the one digest (golden: boot.sh is unchanged)", () => {
  it("pulls the worker image by digest with no platform flag", () => {
    expect(bootScript).toContain('pull_image_once() { timeout "$(try_seconds 300)" docker pull "$1"; }');
    expect(bootScript).toContain('retry "could not download the worker image" pull_image_once "$AGENTX_WORKER_IMAGE"');
    expect(bootScript).not.toContain("--platform");
  });
});
