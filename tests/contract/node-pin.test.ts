import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PINNED_NODE_SEMVER, PINNED_NODE_VERSION, ProjectSetupRunnerToolchainSchema } from "../../packages/contracts/src/session.js";
import { CONTAINED_IMAGE } from "../../packages/verifier/src/container-envelope.js";
import { WEB_API_BUILD_IMAGE } from "../../packages/verifier/src/host/docker-application-host.js";
import { OFFERED_NODE } from "../../packages/worker/src/env-detect/node-version.js";
import { WORKER_NODE_VERSION } from "../../scripts/worker-toolchain-smoke.js";

/**
 * The Node pin (a security pin: the worker's own Node is one exact patch release). Code reads PINNED_NODE_VERSION / PINNED_NODE_SEMVER from the contracts;
 * the places that cannot read a constant (Dockerfile tags and digests, .node-version, ci-images.json, release.yml, the standalone smoke script, JSON fixtures)
 * are held equal to it here, so moving the pin is: change the two constants, change those places, run this test.
 */
const read = (path: string): string => readFileSync(path, "utf8");
const SEMVER = /(?<![\d.])v?22\.\d+\.\d+(?![\d.])/g;
const imageDigest = (ref: string): string => /@(sha256:[0-9a-f]{64})$/.exec(ref)![1]!;

describe("the Node pin", () => {
  it("is one release, spelled both ways", () => {
    expect(PINNED_NODE_VERSION).toBe(`v${PINNED_NODE_SEMVER}`);
    expect(PINNED_NODE_SEMVER).toMatch(/^22\.\d+\.\d+$/);
    expect(ProjectSetupRunnerToolchainSchema.safeParse({ execPath: "/usr/local/bin/node", version: PINNED_NODE_VERSION, platform: "linux", arch: "x64" }).success).toBe(true);
    expect(ProjectSetupRunnerToolchainSchema.safeParse({ execPath: "/usr/local/bin/node", version: "v22.23.2", platform: "linux", arch: "x64" }).success).toBe(false);
  });

  it("is what the worker offers as its Node 22, and what its smoke script checks", () => {
    expect(OFFERED_NODE.find((offered) => offered.major === 22)?.version).toBe(PINNED_NODE_SEMVER);
    expect(WORKER_NODE_VERSION).toBe(PINNED_NODE_VERSION);
  });

  it("is the node this repository and the release workflow run on", () => {
    expect(read(".node-version").trim()).toBe(PINNED_NODE_SEMVER);
    expect(read(".github/workflows/release.yml")).toContain(`node-version: "${PINNED_NODE_SEMVER}"`);
    expect(process.version).toBe(PINNED_NODE_VERSION);
  });

  it("is the one tag and digest of every node base image (ci-images.json, each Dockerfile, the web/API build image)", () => {
    const manifest = JSON.parse(read(".github/ci-images.json")) as { images: { name: string; upstream: string; digest: string }[] };
    const node = manifest.images.find((image) => image.name === "node-build")!;
    expect(node.upstream).toBe(`public.ecr.aws/docker/library/node:${PINNED_NODE_SEMVER}-bookworm-slim`);
    expect(node.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const ref = `${node.upstream}@${node.digest}`;
    // The web/API build image is the one the machine holds (see tests/contract/web-api-build-image-on-host.test.ts), by the same digest as the registry copy in the manifest.
    expect(imageDigest(WEB_API_BUILD_IMAGE)).toBe(node.digest);
    // The contained candidate image is the same node image (the same index digest on Docker Hub and ECR Public), pulled by digest on the worker host's boot.
    expect(CONTAINED_IMAGE).toBe(`node@${node.digest}`);
    expect(read("packages/contracts/src/runtime-installation.ts")).toContain(`"${CONTAINED_IMAGE}"`);
    expect(read("packages/worker/ec2/boot.sh")).toContain(`readonly CONTAINED_IMAGE=${CONTAINED_IMAGE}\n`);
    let froms = 0;
    for (const dir of readdirSync("environments")) {
      let dockerfile: string;
      try { dockerfile = read(join("environments", dir, "Dockerfile")); } catch { continue; }
      for (const line of dockerfile.split("\n").filter((l) => /^FROM\s+\S*\/node:/.test(l))) {
        froms += 1;
        expect(line, `environments/${dir}/Dockerfile`).toMatch(new RegExp(`^FROM ${ref.replace(/[.]/g, "\\.")}( AS \\w+)?$`));
      }
    }
    expect(froms).toBeGreaterThanOrEqual(10);
  });

  it("is the only Node 22 patch release named in the code, scripts, images, workflows and fixtures", () => {
    const files = execFileSync("git", ["ls-files", "packages", "scripts", "environments", ".github", "tests/fixtures", "tests/support", "tests/contract", "tests/unit", ".node-version"],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n").filter((file) => file !== "" && !/package-lock\.json$|\.(png|jpg|gz|woff2?)$/.test(file));
    // Not a pin: version-range parsing examples, fake Node versions the CLI's prerequisite checks are shown, the engines floor, and the tests that assert a stale Node is refused.
    const NOT_A_PIN = new Set(["tests/unit/worker-env-detect-node-version.test.ts", "tests/unit/install-qualification-web.test.ts", "tests/contract/node-pin.test.ts", "tests/contract/node-version-check.test.ts",
      "packages/cli/src/node-version.ts", "tests/contract/init-prerequisites.test.ts", "tests/support/init-fakes.ts"]);
    // Recorded past evidence, kept byte-identical to the released blobs that scripts/port-guard-accepted.json binds an accepted secret finding to (a 64-hex content digest under a
    // field the secret scanner mistakes for a key). A range must not change such a file, so these three keep the Node version they were recorded on. Named and explicit: no pattern.
    const RECORDED_EVIDENCE = new Set(["tests/fixtures/web-api-probe-evidence/web-agent-wrong-action-v1.json", "tests/fixtures/web-api-probe-evidence/web-agent-scripted-v1.json",
      "tests/fixtures/web-api-probe-evidence/web-agent-app-isolation-v1.json"]);
    const stale: string[] = [];
    for (const file of files) {
      if (NOT_A_PIN.has(file) || RECORDED_EVIDENCE.has(file)) continue;
      let text: string;
      try { text = read(file); } catch { continue; }
      text.split("\n").forEach((line, index) => {
        for (const found of line.match(SEMVER) ?? []) {
          const bare = found.replace(/^v/, "");
          if (bare === PINNED_NODE_SEMVER || /^22\.(19\.0|0\.0|3\.0|20\.3|22\.2)$/.test(bare)) continue;
          if (/engines|"node": |@types\/node|firebase|\^22|>=22/.test(line)) continue;
          stale.push(`${file}:${index + 1} names ${found}`);
        }
      });
    }
    expect(stale).toEqual([]);
  });
});
