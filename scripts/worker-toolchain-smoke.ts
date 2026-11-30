#!/usr/bin/env tsx
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * The one definition of how the universal worker image's toolchains are smoke-tested (X86 design sections 3 and 8): one small program per language, built and run INSIDE
 * the image as the user a task runs as, plus the check that the worker's own Node is still the pinned v22.23.2 while a Node 24 command gets 24. It is used by the CI
 * `worker-image` job (`npx tsx scripts/worker-toolchain-smoke.ts <image>`) and by the release's worker smoke (`smokeTestWorker` in release-common.ts), so what CI builds
 * and what a release ships are proved by the same commands. Default versions are read from environments/base/mise.toml, the one place they are written.
 */

export interface ToolchainStep {
  /** What a person calls it: shown when the step fails. */
  name: string;
  /** A POSIX shell script, run in an empty temporary folder with `set -eu`. */
  script: string;
}

/** The exact versions mise.toml names, per tool (`node = ["20.20.2", "24.22.3"]` gives node: ["20.20.2", "24.22.3"]). */
export function miseVersions(text: string): Record<string, string[]> {
  const versions: Record<string, string[]> = {};
  for (const match of text.matchAll(/^([a-z]+)\s*=\s*(\[[^\]]*\]|"[^"]*")\s*$/gm)) {
    versions[match[1]!] = [...match[2]!.matchAll(/"([^"]+)"/g)].map((quoted) => quoted[1]!);
  }
  return versions;
}

export const WORKER_NODE_VERSION = "v22.23.2";

/** The steps, for the default versions in `mise` (`miseVersions` of environments/base/mise.toml). */
export function toolchainSteps(mise: Record<string, string[]>): ToolchainStep[] {
  const only = (tool: string, index = 0): string => {
    const version = mise[tool]?.[index];
    if (version === undefined) throw new Error(`mise.toml names no ${tool} version (${String(index)})`);
    return version;
  };
  const [node20, node24] = [only("node", 0), only("node", 1)];
  const [python, go] = [only("python"), only("go")];
  return [
    { name: "the worker's own Node stays pinned", script: `test "$(node --version)" = ${WORKER_NODE_VERSION}` },
    {
      name: "Node 20, 22 and 24",
      script: [
        `test "$(/opt/mise/installs/node/${node20}/bin/node --version)" = v${node20}`,
        `test "$(PATH=/opt/rovara/node/24/bin:$PATH node --version)" = v${node24}`,
        `test "$(PATH=/opt/rovara/node/24/bin:$PATH npm --version)" != ""`,
        // An npm workspace with a bin: npm's relative `.bin` and workspace links go through the workspace link check.
        'mkdir -p packages/cli && echo \'{"name":"cli","version":"1.0.0","bin":{"smoke-cli":"cli.js"}}\' > packages/cli/package.json && printf \'#!/usr/bin/env node\\n\' > packages/cli/cli.js',
        'echo \'{"name":"smoke","version":"1.0.0","private":true,"workspaces":["packages/*"],"scripts":{"test":"node --test"}}\' > package.json',
        "npm install --offline --no-audit --no-fund && test -L node_modules/.bin/smoke-cli",
        "echo \"require('node:test').test('adds', () => require('node:assert').equal(1 + 1, 2));\" > smoke.test.js",
        "npm test",
      ].join("\n"),
    },
    {
      name: "Python 3.12 and uv, and Debian's python3 untouched",
      script: [
        `test "$(python3.12 --version)" = "Python ${python}"`,
        "python3 --version",
        "uv --version",
        "python3 -m venv v && ./v/bin/python -c 'print(1)'",
        "printf 'import unittest\\nclass T(unittest.TestCase):\\n    def test_adds(self):\\n        self.assertEqual(1 + 1, 2)\\n' > test_smoke.py",
        "python3.12 -m unittest",
        // What real repositories run: uv and the image's own Python 3.12 (downloads off, so the image's one must be found), and a venv from it. Their interpreter links go through the workspace link check.
        "printf '[project]\\nname = \"smoke\"\\nversion = \"0\"\\nrequires-python = \">=3.12\"\\n' > pyproject.toml",
        "UV_PYTHON_DOWNLOADS=never uv sync --offline",
        "test \"$(.venv/bin/python -c 'import sys; print(sys.version_info[:2])')\" = '(3, 12)'",
        "UV_PYTHON_DOWNLOADS=never uv venv --offline --python 3.12 uvv && python3.12 -m venv v312",
      ].join("\n"),
    },
    {
      name: "Java 21 with Maven and Gradle",
      script: [
        'printf \'public class Main { public static void main(String[] a) { System.out.println("ok " + Runtime.version().feature()); } }\\n\' > Main.java',
        "javac Main.java && test \"$(java Main)\" = 'ok 21'",
        "mvn -version",
        "gradle --version",
      ].join("\n"),
    },
    {
      name: "Go",
      script: [
        `test "$(go env GOVERSION)" = go${go}`,
        "export GOTOOLCHAIN=local",
        "printf 'module smoke\\n\\ngo 1.22\\n' > go.mod",
        "printf 'package smoke\\n\\nfunc Add(a, b int) int { return a + b }\\n' > smoke.go",
        "printf 'package smoke\\n\\nimport \"testing\"\\n\\nfunc TestAdd(t *testing.T) {\\n\\tif Add(1, 1) != 2 {\\n\\t\\tt.Fatal(\"bad\")\\n\\t}\\n}\\n' > smoke_test.go",
        "go test ./...",
      ].join("\n"),
    },
    {
      name: "Rust",
      script: [
        "printf '[package]\\nname = \"smoke\"\\nversion = \"0.1.0\"\\nedition = \"2021\"\\n' > Cargo.toml",
        "mkdir src && printf 'pub fn add(a: i32, b: i32) -> i32 { a + b }\\n#[cfg(test)]\\nmod tests { #[test] fn adds() { assert_eq!(super::add(1, 1), 2); } }\\n' > src/lib.rs",
        "cargo test --offline",
      ].join("\n"),
    },
    {
      name: ".NET",
      script: ["dotnet --version", "dotnet new console --no-restore -o app >/dev/null", "cd app && dotnet build -nologo -v quiet && dotnet bin/Debug/*/app.dll"].join("\n"),
    },
    {
      name: "Ruby",
      script: ["ruby --version", "printf \"require 'minitest/autorun'\\nclass T < Minitest::Test\\n  def test_adds = assert_equal(2, 1 + 1)\\nend\\n\" > smoke_test.rb", "ruby smoke_test.rb"].join("\n"),
    },
    { name: "PHP and Composer", script: ["php --version", "composer --version", "php -r 'exit(1 + 1 === 2 ? 0 : 1);'"].join("\n") },
    {
      name: "C and C++ with CMake",
      script: [
        "printf 'cmake_minimum_required(VERSION 3.20)\\nproject(smoke C CXX)\\nadd_executable(c_app main.c)\\nadd_executable(cxx_app main.cpp)\\n' > CMakeLists.txt",
        "printf '#include <stdio.h>\\nint main(void) { puts(\"ok\"); return 0; }\\n' > main.c",
        "printf '#include <iostream>\\nint main() { std::cout << \"ok\\\\n\"; }\\n' > main.cpp",
        "cmake -S . -B build >/dev/null && cmake --build build >/dev/null",
        "test \"$(./build/c_app)\" = ok && test \"$(./build/cxx_app)\" = ok",
      ].join("\n"),
    },
    { name: "Docker CLI, Compose, buildx and Git LFS", script: "docker --version\ndocker compose version\ndocker buildx version\ngit lfs version" },
  ];
}

/**
 * The worker's own workspace link check (prepare.ts `assertContainedSymlinks`, the one a prepare runs after every setup step), run in the image on a step's folder: a link the
 * check would refuse (a venv or a package manager pointing outside the folder, or at a path the rule does not allow) fails the smoke here, not in a beta prepare.
 */
export const WORKSPACE_LINK_CHECK =
  `node --input-type=module -e 'import { realpathSync } from "node:fs"; import { assertContainedSymlinks } from "/opt/agentx/packages/worker/dist/prepare.js"; await assertContainedSymlinks(realpathSync("."));'`;

/** `docker run` arguments for one step: the image's own user and PATH, an empty scratch folder, no entrypoint. The step runs in a subshell, then the link check runs on the folder. */
export function toolchainStepArgs(image: string, step: ToolchainStep): string[] {
  const shown = 'find . -type l -exec ls -l {} + >&2';
  return ["run", "--rm", "--entrypoint", "sh", image, "-c", `set -eu\nroot="$(mktemp -d)"\ncd "$root"\n(\n${step.script}\n)\ncd "$root"\n${WORKSPACE_LINK_CHECK} || { ${shown}; exit 1; }`];
}

export interface StepResult { name: string; ok: boolean; output: string }

/** Runs every step in the built image; one result per step, none stops the others. */
export function runToolchainSmoke(image: string, run: (args: string[]) => { status: number | null; output: string } = dockerRun): StepResult[] {
  const mise = miseVersions(readFileSync(fileURLToPath(new URL("../environments/base/mise.toml", import.meta.url)), "utf8"));
  return toolchainSteps(mise).map((step) => {
    const result = run(toolchainStepArgs(image, step));
    return { name: step.name, ok: result.status === 0, output: result.output };
  });
}

function dockerRun(args: string[]): { status: number | null; output: string } {
  const ran = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` };
}

/** Throws with every failing step's output, or returns when all pass. */
export function assertToolchainSmoke(image: string, run?: Parameters<typeof runToolchainSmoke>[1]): void {
  const failed = runToolchainSmoke(image, run).filter((result) => !result.ok);
  if (failed.length > 0) {
    throw new Error(`the worker image's toolchain smoke failed for: ${failed.map((result) => result.name).join(", ")}\n${failed.map((result) => `--- ${result.name}\n${result.output}`).join("\n")}`);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const image = process.argv[2];
  if (image === undefined) {
    process.stderr.write("usage: worker-toolchain-smoke.ts <image>\n");
    process.exit(2);
  }
  const results = runToolchainSmoke(image);
  for (const result of results) process.stdout.write(`${result.ok ? "ok  " : "FAIL"} ${result.name}\n${result.ok ? "" : `${result.output}\n`}`);
  process.exit(results.every((result) => result.ok) ? 0 : 1);
}
