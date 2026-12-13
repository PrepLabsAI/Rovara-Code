// The universal worker image's toolchain smoke (X86 PR-2): what a repository's setup and tests can count on in the image, in every language the owner named.
// The commands run only against a built image (CI's `worker-image` job and the release's worker smoke); here the list itself and its failure reporting are checked.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { WORKER_NODE_VERSION, WORKSPACE_LINK_CHECK, assertToolchainSmoke, cacheContainerArgs, cacheFillScript, cacheReuseScript, cacheReuseSmoke, miseVersions, runToolchainSmoke, toolchainStepArgs, toolchainSteps } from "../../scripts/worker-toolchain-smoke.js";

const mise = miseVersions(readFileSync("environments/base/mise.toml", "utf8"));
const steps = toolchainSteps(mise);

describe("the worker image's toolchain smoke", () => {
  it("covers every language the owner named", () => {
    const named = steps.map((step) => step.name).join(" | ");
    for (const language of ["Node 20, 22 and 24", "Python 3.12 and uv", "Java 21 with Maven and Gradle", "Go", "Rust", ".NET", "Ruby", "PHP and Composer", "C and C++ with CMake", "Docker CLI"]) {
      expect(named, language).toContain(language);
    }
  });

  it("keeps the worker's own Node pinned while a Node 20 or 24 command gets it (the Node 24 step reads its version from mise.toml)", () => {
    expect(WORKER_NODE_VERSION).toBe("v22.24.0");
    expect(steps[0]!.script).toBe(`test "$(node --version)" = v22.24.0`);
    const [node20, node24] = mise.node!;
    const nodeStep = steps.find((step) => step.name.startsWith("Node 20"))!;
    expect(nodeStep.script).toContain(`PATH=/opt/rovara/node/20/bin:$PATH node --version)" = v${node20}`);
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
    expect(args.at(-1)).toContain("set -eu\nroot=\"$(mktemp -d)\"\ncd \"$root\"\n");
  });

  it("runs the worker's workspace link check on every step's folder after the step, so a toolchain link a prepare would refuse fails CI", () => {
    for (const step of steps) {
      const script = toolchainStepArgs("agentx-worker:ci", step).at(-1)!;
      expect(script.indexOf(step.script), step.name).toBeGreaterThan(-1);
      expect(script.indexOf(WORKSPACE_LINK_CHECK), step.name).toBeGreaterThan(script.indexOf(step.script));
      expect(script, step.name).toContain("|| {");
    }
    expect(WORKSPACE_LINK_CHECK).toContain("assertContainedSymlinks");
  });

  it("makes the links real repositories make: uv and python3.12 virtual environments with downloads off, and an npm workspace with a bin", () => {
    const python = steps.find((step) => step.name.startsWith("Python 3.12"))!.script;
    for (const command of ["UV_PYTHON_DOWNLOADS=never uv sync --offline", "uv venv --offline --python 3.12", "python3.12 -m venv"]) expect(python).toContain(command);
    const node = steps.find((step) => step.name.startsWith("Node 20"))!.script;
    expect(node).toContain('"workspaces":["packages/*"]');
    expect(node).toContain("test -L node_modules/.bin/smoke-cli");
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

describe("the home caches smoke (HOME-CACHES): a second container with no network builds from the first one's cache volume", () => {
  const volumeOf = (args: string[]): string => args[args.indexOf("--volume") + 1]!.split(":")[0]!;
  const mountOf = (args: string[]): string => args[args.indexOf("--volume") + 1]!.split(":")[1]!;
  const userOf = (args: string[]): string => args[args.indexOf("--user") + 1]!;
  /** A fake docker that records every call, and fails the call whose arguments contain `failOn`. */
  const recording = (failOn?: string) => {
    const calls: string[][] = [];
    return { calls, run: (args: string[]) => { calls.push(args); return args.join(" ").includes(failOn ?? "\0") ? { status: 1, output: `boom from ${failOn}` } : { status: 0, output: "" }; } };
  };

  it("makes a named volume, hands it to the task user once as root, runs the fill with the network on and the reuse with --network none on that volume at one path, and removes it", () => {
    const fake = recording();
    expect(cacheReuseSmoke("agentx-worker:ci", fake.run)).toMatchObject({ ok: true, output: "" });
    const [create, chown, fill, reuse, remove] = fake.calls;
    expect(create!.slice(0, 2)).toEqual(["volume", "create"]);
    const volume = create![2]!;
    expect(volume).toMatch(/^rovara-cache-smoke-/u);
    expect(chown!.join(" ")).toContain(`--user 0 `);
    expect(chown!.at(-1)).toBe("chown 1000:1000 /rovara-cache-smoke");
    for (const call of [chown!, fill!, reuse!]) { expect(volumeOf(call)).toBe(volume); expect(mountOf(call)).toBe("/rovara-cache-smoke"); expect(call).toContain("agentx-worker:ci"); }
    expect(userOf(fill!)).toBe("1000:1000");
    expect(userOf(reuse!)).toBe("1000:1000");
    expect(fill).not.toContain("--network");
    expect(reuse!.slice(reuse!.indexOf("--network"), reuse!.indexOf("--network") + 2)).toEqual(["--network", "none"]);
    expect(remove).toEqual(["volume", "rm", "--force", volume]);
    expect(fake.calls).toHaveLength(5);
  });

  it("uses no host folder at all (colima shares only the home folder with its VM): the only mount is a named volume", () => {
    const fake = recording();
    cacheReuseSmoke("agentx-worker:ci", fake.run);
    for (const call of fake.calls.filter((args) => args.includes("--volume"))) expect(volumeOf(call)).not.toMatch(/^[/.~]/u);
  });

  it("takes the cache variables from the image's own built homeCacheEnvironment, so the smoke cannot drift from what ships", () => {
    for (const script of [cacheFillScript("/rovara-cache-smoke"), cacheReuseScript("/rovara-cache-smoke")]) {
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

  it("is a failure of its own that names which step failed, with its output, and the volume is still removed", () => {
    const made = recording("volume create");
    expect(cacheReuseSmoke("agentx-worker:ci", made.run)).toMatchObject({ ok: false });
    expect(made.calls.at(-1)!.slice(0, 2)).toEqual(["volume", "rm"]);
    const first = recording("uv python install");
    const failedFirst = cacheReuseSmoke("agentx-worker:ci", first.run);
    expect(failedFirst.ok).toBe(false);
    expect(failedFirst.output).toMatch(/first container \(network on\) failed\nboom from uv python install/u);
    expect(first.calls).toHaveLength(4);
    expect(first.calls.at(-1)!.slice(0, 2)).toEqual(["volume", "rm"]);
    const second = recording("cargo test --offline");
    const failedSecond = cacheReuseSmoke("agentx-worker:ci", second.run);
    expect(failedSecond.ok).toBe(false);
    expect(failedSecond.output).toMatch(/second container \(no network\) could not use the first one's caches/u);
    expect(() => assertToolchainSmoke("agentx-worker:ci", recording("cargo test --offline").run)).toThrow(/failed for: Rust, Home caches survive between containers/u);
  });

  it("builds the docker arguments with the volume mounted at its fixed path", () => {
    expect(cacheContainerArgs("img", "vol", "echo", { offline: true })).toEqual(["run", "--rm", "--user", "1000:1000", "--network", "none", "--volume", "vol:/rovara-cache-smoke", "--entrypoint", "sh", "img", "-c", "echo"]);
    expect(cacheContainerArgs("img", "vol", "echo", { user: "0" }).slice(0, 4)).toEqual(["run", "--rm", "--user", "0"]);
  });
});
