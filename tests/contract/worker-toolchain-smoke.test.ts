// The universal worker image's toolchain smoke (X86 PR-2): what a repository's setup and tests can count on in the image, in every language the owner named.
// The commands run only against a built image (CI's `worker-image` job and the release's worker smoke); here the list itself and its failure reporting are checked.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { WORKER_NODE_VERSION, assertToolchainSmoke, cacheContainerArgs, cacheFillScript, cacheReuseScript, cacheReuseSmoke, miseVersions, runToolchainSmoke, toolchainStepArgs, toolchainSteps } from "../../scripts/worker-toolchain-smoke.js";

const mise = miseVersions(readFileSync("environments/base/mise.toml", "utf8"));
const steps = toolchainSteps(mise);

describe("the worker image's toolchain smoke", () => {
  it("covers every language the owner named", () => {
    const named = steps.map((step) => step.name).join(" | ");
    for (const language of ["Node 20, 22 and 24", "Python 3.12 and uv", "Java 21 with Maven and Gradle", "Go", "Rust", ".NET", "Ruby", "PHP and Composer", "C and C++ with CMake", "Docker CLI"]) {
      expect(named, language).toContain(language);
    }
  });

  it("keeps the worker's own Node pinned while a Node 24 command gets 24 (the Node 24 step reads its version from mise.toml)", () => {
    expect(WORKER_NODE_VERSION).toBe("v22.23.2");
    expect(steps[0]!.script).toBe(`test "$(node --version)" = v22.23.2`);
    const [node20, node24] = mise.node!;
    const nodeStep = steps.find((step) => step.name.startsWith("Node 20"))!;
    expect(nodeStep.script).toContain(`/opt/mise/installs/node/${node20}/bin/node --version)" = v${node20}`);
    expect(nodeStep.script).toContain(`PATH=/opt/rovara/node/24/bin:$PATH node --version)" = v${node24}`);
  });

  it("asks mise.toml for its versions and fails clearly when one is missing, instead of testing nothing", () => {
    expect(mise.node).toHaveLength(2);
    expect(() => toolchainSteps({ node: ["20.0.0", "24.0.0"], python: ["3.12.1"] })).toThrow(/mise\.toml names no go version/);
  });

  it("runs each step in the image as its own user, with no entrypoint, in an empty folder", () => {
    const args = toolchainStepArgs("agentx-worker:ci", steps[0]!);
    expect(args.slice(0, 5)).toEqual(["run", "--rm", "--entrypoint", "sh", "agentx-worker:ci"]);
    expect(args).not.toContain("--user");
    expect(args.at(-1)).toContain("set -eu\ncd \"$(mktemp -d)\"\n");
  });

  it("names every failing language, with its output, and stays quiet when all pass", () => {
    const fail = (name: string) => (args: string[]) => (args.at(-1)!.includes(name) ? { status: 1, output: `boom from ${name}` } : { status: 0, output: "" });
    expect(() => assertToolchainSmoke("agentx-worker:ci", () => ({ status: 0, output: "" }))).not.toThrow();
    expect(() => assertToolchainSmoke("agentx-worker:ci", fail("cargo test"))).toThrow(/failed for: Rust(, [^\n]*)?\n[\s\S]*boom from cargo test/);
    const results = runToolchainSmoke("agentx-worker:ci", fail("composer --version"));
    expect(results.filter((result) => !result.ok).map((result) => result.name)).toEqual(["PHP and Composer"]);
    expect(results).toHaveLength(steps.length + 1);
  });
});

describe("the home caches smoke (HOME-CACHES): a second container with no network builds from the first one's cache folder", () => {
  const dirOf = (args: string[]): string => args[args.indexOf("--volume") + 1]!.split(":")[0]!;
  /** A fake docker that records every call, and fails the call whose script contains `failOn`. */
  const recording = (failOn?: string) => {
    const calls: string[][] = [];
    return { calls, run: (args: string[]) => { calls.push(args); return args.at(-1)!.includes(failOn ?? "\0") ? { status: 1, output: `boom from ${failOn}` } : { status: 0, output: "" }; } };
  };

  it("runs the fill with the network on and the reuse with --network none, as the task user, on one shared folder at the same path", () => {
    const fake = recording();
    const result = cacheReuseSmoke("agentx-worker:ci", fake.run);
    expect(result).toMatchObject({ ok: true, output: "" });
    const [fill, reuse, cleanup] = fake.calls;
    expect(fill).not.toContain("--network");
    expect(reuse!.slice(reuse!.indexOf("--network"), reuse!.indexOf("--network") + 2)).toEqual(["--network", "none"]);
    for (const call of fake.calls) { expect(call.slice(call.indexOf("--user"), call.indexOf("--user") + 2)).toEqual(["--user", "1000:1000"]); expect(call).toContain("agentx-worker:ci"); }
    expect(dirOf(reuse!)).toBe(dirOf(fill!));
    expect(dirOf(cleanup!)).toBe(dirOf(fill!));
    expect(cleanup).toContain("none");
    expect(existsSync(dirOf(fill!))).toBe(false);
  });

  it("takes the cache variables from the image's own built homeCacheEnvironment, so the smoke cannot drift from what ships", () => {
    for (const script of [cacheFillScript("/tmp/x"), cacheReuseScript("/tmp/x")]) {
      expect(script).toContain("/opt/agentx/packages/worker/dist/home-cache.js");
      expect(script).toContain("homeCacheEnvironment(process.argv[1])");
      expect(script).not.toMatch(/HOME=|XDG_CONFIG_HOME/u);
    }
  });

  it("fills uv (3.13), Go, cargo, Maven and .NET with the network on, and uses each offline in the second container", () => {
    const fill = cacheFillScript("/tmp/x");
    for (const command of ["uv python install 3.13", "uv sync --python 3.13", "go mod download", "cargo fetch", "mvn -B -q dependency:go-offline", "dotnet restore"]) expect(fill, command).toContain(command);
    expect(fill).toContain("rm -rf rs/target mv/target dn/bin dn/obj/Debug");
    const reuse = cacheReuseScript("/tmp/x");
    for (const command of [".venv/bin/python -c 'import six'", "uv run --offline", "GOPROXY=off", "go test -count=1", "cargo test --offline", "mvn -B -o -q test", "dotnet build --no-restore"]) expect(reuse, command).toContain(command);
    expect(reuse).not.toMatch(/uv sync|go mod download|cargo fetch|dotnet restore|dependency:go-offline/u);
  });

  it("is a failure of its own that names which container failed, with its output, and the folder is still removed", () => {
    const first = recording("uv python install");
    const failedFirst = cacheReuseSmoke("agentx-worker:ci", first.run);
    expect(failedFirst.ok).toBe(false);
    expect(failedFirst.output).toMatch(/first container \(network on\) failed\nboom from uv python install/u);
    expect(first.calls).toHaveLength(2);
    expect(existsSync(dirOf(first.calls[0]!))).toBe(false);
    const second = recording("cargo test --offline");
    const failedSecond = cacheReuseSmoke("agentx-worker:ci", second.run);
    expect(failedSecond.ok).toBe(false);
    expect(failedSecond.output).toMatch(/second container \(no network\) could not use the first one's caches/u);
    expect(() => assertToolchainSmoke("agentx-worker:ci", recording("cargo test --offline").run)).toThrow(/failed for: Rust, Home caches survive between containers/u);
  });

  it("builds the docker arguments with the folder mounted at its own path", () => {
    expect(cacheContainerArgs("img", "/tmp/d", "echo", true)).toEqual(["run", "--rm", "--user", "1000:1000", "--network", "none", "--volume", "/tmp/d:/tmp/d", "--entrypoint", "sh", "img", "-c", "echo"]);
  });
});
