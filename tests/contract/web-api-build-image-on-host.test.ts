import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONTAINED_IMAGE } from "../../packages/verifier/src/container-envelope.js";
import { WEB_API_BUILD_IMAGE } from "../../packages/verifier/src/host/docker-application-host.js";
import { webApiProbeRunnerConfig } from "../../packages/verifier/src/install-qualification-cli.js";
import { drivingTestHostConfig } from "../../packages/worker/src/e2e-model-check.js";
import { workflowE2EApplicationRuntimeConfig } from "../../packages/worker/src/workflow-e2e-application-runtime.js";

const read = (path: string): string => readFileSync(path, "utf8");
const digest = (ref: string): string => /@(sha256:[0-9a-f]{64})$/.exec(ref)?.[1] ?? "";

/**
 * The worker machine pulls ONE node image at boot (`CONTAINED_IMAGE` in boot.sh, by digest, under the Docker Hub name `node`). A `name@digest` reference is looked up by
 * repository name, so the same bytes named `public.ecr.aws/docker/library/node@...` are not on the host, the pull is attempted, and the machines' DNS firewall (which allows
 * Docker Hub and not public.ecr.aws, on purpose) refuses it: every build of a web/API candidate, the qualification probes and the customers' browser/API checks alike, stopped at
 * the image step. So the verifier, the task path and the boot script must all name the image the machine holds.
 */
describe("the web/API build image is the image the worker machine holds", () => {
  it("is one reference, by digest and without a registry host, in the verifier, the contained runtime, boot.sh and the runtime installation contract", () => {
    expect(WEB_API_BUILD_IMAGE).toMatch(/^node@sha256:[0-9a-f]{64}$/);
    expect(WEB_API_BUILD_IMAGE).toBe(CONTAINED_IMAGE);
    expect(read("packages/worker/ec2/boot.sh")).toContain(`readonly CONTAINED_IMAGE=${WEB_API_BUILD_IMAGE}\n`);
    expect(read("packages/contracts/src/runtime-installation.ts")).toContain(`"${WEB_API_BUILD_IMAGE}"`);
    // Its bytes are the one node image of the CI manifest and every Dockerfile.
    const manifest = JSON.parse(read(".github/ci-images.json")) as { images: { name: string; digest: string }[] };
    expect(digest(WEB_API_BUILD_IMAGE)).toBe(manifest.images.find((image) => image.name === "node-build")!.digest);
  });

  it("is what every path that builds or runs a web/API candidate is configured with (qualification probes, the customers' checks, the driving test)", () => {
    const environment = { EXECUTOR_IMAGE: `123456789012.dkr.ecr.us-east-1.amazonaws.com/rovara-executor@sha256:${"a".repeat(64)}` };
    expect(webApiProbeRunnerConfig(environment, "linux", "x64").buildImage).toBe(CONTAINED_IMAGE);
    expect(workflowE2EApplicationRuntimeConfig(environment, "linux", "x64").buildImage).toBe(CONTAINED_IMAGE);
    expect(drivingTestHostConfig(environment, "linux", "x64").buildImage).toBe(CONTAINED_IMAGE);
  });

  it("is not named anywhere in the product's source as another reference (no registry-qualified node image, no other build image)", () => {
    const files = execFileSync("git", ["ls-files", "--", "packages"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n").filter((file) => /^packages\/[^/]+\/(?:src|ec2)\/.*\.(?:ts|tsx|sh)$/.test(file));
    expect(files.length).toBeGreaterThan(100);
    for (const file of files) {
      const text = read(file);
      expect(text, `${file} names a registry-qualified node image the worker machine does not hold`).not.toMatch(/(?:public\.ecr\.aws|docker\.io|registry-1\.docker\.io)\/(?:docker\/)?(?:library\/)?node[:@]/);
      // A build image is only ever the shared constant (a test passes its own through the same field, but product source never does).
      for (const match of text.matchAll(/\bbuildImage\s*:\s*([^,}\n]+)/g)) {
        if (/^(?:WEB_API_BUILD_IMAGE|string|deps\.buildImage|options\.buildImage|config\.buildImage|input\.buildImage)\b/.test(match[1]!.trim())) continue;
        expect.fail(`${file} sets buildImage to ${match[1]!.trim()}, not WEB_API_BUILD_IMAGE`);
      }
    }
  });
});
