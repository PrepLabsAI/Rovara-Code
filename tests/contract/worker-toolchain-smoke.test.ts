// The universal worker image's toolchain smoke (X86 PR-2): what a repository's setup and tests can count on in the image, in every language the owner named.
// The commands run only against a built image (CI's `worker-image` job and the release's worker smoke); here the list itself and its failure reporting are checked.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { WORKER_NODE_VERSION, WORKSPACE_LINK_CHECK, assertToolchainSmoke, miseVersions, runToolchainSmoke, toolchainStepArgs, toolchainSteps } from "../../scripts/worker-toolchain-smoke.js";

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
    expect(() => assertToolchainSmoke("agentx-worker:ci", fail("cargo test"))).toThrow(/failed for: Rust\n[\s\S]*boom from cargo test/);
    const results = runToolchainSmoke("agentx-worker:ci", fail("composer --version"));
    expect(results.filter((result) => !result.ok).map((result) => result.name)).toEqual(["PHP and Composer"]);
    expect(results).toHaveLength(steps.length);
  });
});
