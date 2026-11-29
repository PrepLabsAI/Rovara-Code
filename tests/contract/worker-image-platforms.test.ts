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
    for (const job of ["images", "executor-build"]) expect(parsed.jobs[job]!["runs-on"], job).toBe("blacksmith-4vcpu-ubuntu-2404");
    for (const job of Object.values(parsed.jobs)) expect(job["runs-on"]).not.toMatch(/arm/);
    expect(parsed.jobs.images!.steps.some((step) => step.uses?.startsWith("docker/setup-qemu-action"))).toBe(false);
    expect(workflow).not.toMatch(/AGENTX_PUBLISH_WORKER_AMD64|PUBLISH_WORKER_AMD64|qemu|binfmt|linux\/arm64|worker_platforms/i);
    expect(workflow).toContain('docker buildx build --platform linux/amd64 --provenance=false --sbom=false --file "$dockerfile" --tag "$repo:$VERSION" --push --metadata-file "$RUNNER_TEMP/$image.json" .');
    expect(workflow).toContain("docker buildx build --platform linux/amd64 --provenance=false --sbom=false --file environments/e2e-executor/Dockerfile --tag agentx-executor:candidate --load .");
    // One build per image, one digest: no second build or tag per architecture.
    expect(workflow.match(/docker buildx build/g)).toHaveLength(2);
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

describe("a worker boot gets its image from the registry by the one digest (golden: boot.sh is unchanged)", () => {
  it("pulls the worker image by digest with no platform flag", () => {
    expect(bootScript).toContain('pull_image_once() { timeout "$(try_seconds 300)" docker pull "$1"; }');
    expect(bootScript).toContain('retry "could not download the worker image" pull_image_once "$AGENTX_WORKER_IMAGE"');
    expect(bootScript).not.toContain("--platform");
  });
});
