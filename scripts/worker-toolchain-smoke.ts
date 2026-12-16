#!/usr/bin/env tsx
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * The one definition of how the universal worker image's toolchains are smoke-tested (X86 design sections 3 and 8): one small program per language, built and run INSIDE
 * the image as the user a task runs as, plus the check that the worker's own Node is still the pinned v22.24.0 while a Node 24 command gets 24. It is used by the CI
 * `worker-image` job (`npx tsx scripts/worker-toolchain-smoke.ts <image>`) and by the release's worker smoke (`smokeTestWorker` in release-common.ts), so what CI builds
 * and what a release ships are proved by the same commands. Default versions are read from environments/base/mise.toml, the one place they are written.
 */

export interface ToolchainStep {
  /** What a person calls it: shown when the step fails. */
  name: string;
  /** A POSIX shell script, run in an empty temporary folder with `set -eu`. */
  script: string;
}

/** The exact versions mise.toml names, per tool (`node = ["20.20.2", "24.24.0"]` gives node: ["20.20.2", "24.24.0"]). */
export function miseVersions(text: string): Record<string, string[]> {
  const versions: Record<string, string[]> = {};
  for (const match of text.matchAll(/^([a-z]+)\s*=\s*(\[[^\]]*\]|"[^"]*")\s*$/gm)) {
    versions[match[1]!] = [...match[2]!.matchAll(/"([^"]+)"/g)].map((quoted) => quoted[1]!);
  }
  return versions;
}

export const WORKER_NODE_VERSION = "v22.24.0";

/** The steps, for the default versions in `mise` (`miseVersions` of environments/base/mise.toml). */
export function toolchainSteps(mise: Record<string, string[]>): ToolchainStep[] {
  const only = (tool: string, index = 0): string => {
    const version = mise[tool]?.[index];
    if (version === undefined) throw new Error(`mise.toml names no ${tool} version (${String(index)})`);
    return version;
  };
  const [node20, node24] = [only("node", 0), only("node", 1)];
  const [python, go, ruby, php] = [only("python"), only("go"), only("ruby"), only("php")];
  return [
    { name: "the worker's own Node stays pinned", script: `test "$(node --version)" = ${WORKER_NODE_VERSION}` },
    {
      name: "Node 20, 22 and 24",
      script: [
        `test "$(PATH=/opt/rovara/node/20/bin:$PATH node --version)" = v${node20}`,
        `test "$(PATH=/opt/rovara/node/24/bin:$PATH node --version)" = v${node24}`,
        `test "$(PATH=/opt/rovara/node/24/bin:$PATH npm --version)" != ""`,
        // An npm workspace with a bin: npm's relative `.bin` and workspace links go through the workspace link check.
        'mkdir -p packages/cli && echo \'{"name":"cli","version":"1.0.0","bin":{"smoke-cli":"cli.js"}}\' > packages/cli/package.json && printf \'#!/usr/bin/env node\\n\' > packages/cli/cli.js',
        'echo \'{"name":"smoke","version":"1.0.0","private":true,"workspaces":["packages/*"],"scripts":{"test":"node --test"}}\' > package.json',
        "npm install --offline --no-audit --no-fund && test -L node_modules/.bin/smoke-cli",
        "echo \"require('node:test').test('adds', () => require('node:assert').equal(1 + 1, 2));\" > smoke.test.js",
        "npm test",
        // The other package managers a repository's lock file or `packageManager` asks for: bun is in the image; pnpm and Yarn Berry come through Node's corepack (which needs no install here, only the network at use).
        'test "$(bun --version)" != ""',
        'test "$(corepack --version)" != ""',
      ].join("\n"),
    },
    {
      name: "Python 3.12 and uv, and Debian's python3 untouched",
      script: [
        `test "$(python3.12 --version)" = "Python ${python}"`,
        "python3 --version",
        "uv --version",
        'poetry --version | grep -q "^Poetry"',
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
        // `gradle` is 8 (older builds work) and `gradle9` is 9 (a build that needs it); a project's own wrapper beats both.
        "gradle --version | grep -q '^Gradle 8\\.'",
        "gradle9 --version | grep -q '^Gradle 9\\.'",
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
        // The rustup that fetches a repository's own pinned Rust: it only has to start here (the fetch needs the network, which this smoke has not).
        "RUSTUP_HOME=$PWD/.rustup RUSTUP_AUTO_INSTALL=0 /opt/rovara/rustup/bin/rustup --version | grep -q '^rustup '",
      ].join("\n"),
    },
    {
      name: ".NET",
      script: ["dotnet --version", "dotnet new console --no-restore -o app >/dev/null", "cd app && dotnet build -nologo -v quiet && dotnet bin/Debug/*/app.dll"].join("\n"),
    },
    {
      name: "Ruby",
      script: [
        `test "$(ruby -e 'print RUBY_VERSION')" = ${ruby}`,
        "bundle --version && gem --version && rake --version",
        "printf \"require 'minitest/autorun'\\nclass T < Minitest::Test\\n  def test_adds = assert_equal(2, 1 + 1)\\nend\\n\" > smoke_test.rb",
        "ruby smoke_test.rb",
        // Rovara's Minitest reporter (what the clean proof round turns on): one JUnit file with the test's own name, written only when ROVARA_JUNIT_FILE is set, found through RUBYLIB.
        "ROVARA_JUNIT_FILE=\"$PWD/minitest.xml\" RUBYLIB=/opt/rovara/ruby/lib ruby smoke_test.rb",
        "grep -q 'name=\"test_adds\"' minitest.xml",
        "grep -q 'file=\"smoke_test.rb\"' minitest.xml",
        // The image's gem folder is read-only for this user: a project's gems go to its own folder (`bundle config set --local path`).
        "printf \"source 'https://rubygems.org'\\n\" > Gemfile && bundle config set --local path vendor/bundle && bundle install --local",
      ].join("\n"),
    },
    {
      name: "PHP and Composer",
      script: [
        `test "$(php -r 'echo PHP_VERSION;')" = ${php}`,
        "composer --version",
        "php -r 'exit(1 + 1 === 2 ? 0 : 1);'",
        // The extensions the common PHP test suites reach for.
        "for e in mbstring curl dom xml zip openssl sqlite3 pdo_sqlite intl tokenizer xmlwriter phar sodium bcmath; do php -m | grep -qix \"$e\"; done",
        "printf '{\"name\":\"smoke/smoke\",\"require\":{}}' > composer.json && composer install --no-interaction --no-progress",
      ].join("\n"),
    },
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
type Run = (args: string[]) => { status: number | null; output: string };

// ---- the home caches (HOME-CACHES design, section 5): what one container downloads, a LATER container with no network must find.
// A sandbox command's cache variables point every tool at `<workspace>/.agentx-cache` (packages/worker/src/home-cache.ts), and each operation of a task is a new container.
// Here two containers share one Docker named volume at the same path, as two sandboxes share a workspace (a named volume, not a host folder: the local release builds on colima, which shares
// only the home folder with its VM, so a bind mount of a /var/folders temp folder would arrive empty and root-owned): the first (network on) downloads and builds, the second (`--network none`, like a sealed
// check round) must build and test again from the folder alone. The variables come from the IMAGE'S OWN built `homeCacheEnvironment` (the worker's dist is in the image), so what ships is what is proved.

const CACHE_SMOKE_NAME = "Home caches survive between containers (uv 3.13, Go, cargo, Maven and .NET offline in a second container)";
const POM = [
  '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>smoke</groupId><artifactId>smoke</artifactId><version>1.0</version>',
  "<properties><maven.compiler.release>21</maven.compiler.release><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>",
  "<dependencies><dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>4.13.2</version><scope>test</scope></dependency></dependencies></project>",
].join("");
const CSPROJ = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework><AssemblyName>app</AssemblyName></PropertyGroup><ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.3" /></ItemGroup></Project>';
const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** The shell lines that export the image's own cache variables for the shared folder `dir`. */
const cachePrelude = (dir: string): string[] => [
  "set -eu",
  `dir=${quoted(dir)}`,
  `cd /opt/agentx && eval "$(node --input-type=module -e 'import { homeCacheEnvironment } from "/opt/agentx/packages/worker/dist/home-cache.js"; for (const [name, value] of Object.entries(homeCacheEnvironment(process.argv[1]))) console.log("export " + name + "=\\"" + value + "\\"");' "$dir")"`,
  'cd "$dir"',
];

/** The first container's script (network on): download and build one small project per tool, so every cache is filled. */
export function cacheFillScript(dir: string): string {
  return [
    ...cachePrelude(dir),
    "mkdir py && (cd py",
    `printf '[project]\\nname = "smoke"\\nversion = "0.1.0"\\nrequires-python = ">=3.13"\\ndependencies = ["six==1.16.0"]\\n' > pyproject.toml`,
    "uv python install 3.13 && uv sync --python 3.13 && .venv/bin/python -c 'import sys, six; assert sys.version_info[:2] == (3, 13)')",
    "mkdir go && (cd go",
    "printf 'module smoke\\n\\ngo 1.22\\n' > go.mod",
    "printf 'package smoke\\n\\nimport \"github.com/google/uuid\"\\n\\nfunc New() string { return uuid.NewString() }\\n' > smoke.go",
    "printf 'package smoke\\n\\nimport \"testing\"\\n\\nfunc TestNew(t *testing.T) {\\n\\tif len(New()) != 36 {\\n\\t\\tt.Fatal(\"bad\")\\n\\t}\\n}\\n' > smoke_test.go",
    "export GOTOOLCHAIN=local && go get github.com/google/uuid@v1.6.0 && go mod download && go test ./...)",
    "mkdir rs && (cd rs",
    "printf '[package]\\nname = \"smoke\"\\nversion = \"0.1.0\"\\nedition = \"2021\"\\n\\n[dependencies]\\nitoa = \"1\"\\n' > Cargo.toml",
    "mkdir src && printf 'pub fn show(n: u32) -> String { itoa::Buffer::new().format(n).to_string() }\\n#[cfg(test)]\\nmod tests { #[test] fn shows() { assert_eq!(super::show(7), \"7\"); } }\\n' > src/lib.rs",
    "cargo fetch && cargo test)",
    "mkdir mv && (cd mv",
    `printf '%s' ${quoted(POM)} > pom.xml`,
    "mkdir -p src/test/java && printf 'public class AddTest { @org.junit.Test public void adds() { org.junit.Assert.assertEquals(2, 1 + 1); } }\\n' > src/test/java/AddTest.java",
    "mvn -B -q dependency:go-offline && mvn -B -q test)",
    "mkdir dn && (cd dn",
    `printf '%s' ${quoted(CSPROJ)} > app.csproj`,
    "printf 'System.Console.WriteLine(Newtonsoft.Json.JsonConvert.SerializeObject(new { ok = 1 }));\\n' > Program.cs",
    "dotnet restore -nologo -v quiet && dotnet build --no-restore -nologo -v quiet)",
    // What a later container must NOT find ready-made: the build outputs. It keeps what a preparation leaves in a workspace (the venv, Cargo.lock, go.sum, the .NET restore result) and rebuilds from the caches.
    "rm -rf rs/target mv/target dn/bin dn/obj/Debug",
  ].join("\n");
}

/** The second container's script (`--network none`): the same projects again, with every downloader told to stay off the network. */
export function cacheReuseScript(dir: string): string {
  return [
    ...cachePrelude(dir),
    "(cd py && .venv/bin/python -c 'import six' && UV_PYTHON_DOWNLOADS=never uv run --offline python -c 'import six')",
    "(cd go && GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off go test -count=1 ./...)",
    "(cd rs && cargo test --offline)",
    "(cd mv && mvn -B -o -q test)",
    "(cd dn && dotnet build --no-restore -nologo -v quiet && dotnet bin/Debug/*/app.dll)",
  ].join("\n");
}

/** Where both containers mount the volume. */
export const CACHE_SMOKE_MOUNT = "/rovara-cache-smoke";

/** `docker run` arguments for the named volume `volume` mounted at CACHE_SMOKE_MOUNT, as the user a task runs as (or root, once, to hand the volume to that user). `offline` adds `--network none`. */
export function cacheContainerArgs(image: string, volume: string, script: string, options: { offline?: boolean; user?: string } = {}): string[] {
  return ["run", "--rm", "--user", options.user ?? "1000:1000", ...(options.offline === true ? ["--network", "none"] : []), "--volume", `${volume}:${CACHE_SMOKE_MOUNT}`, "--entrypoint", "sh", image, "-c", script];
}

/** The cache reuse proof: the second container passes only if the first one's caches survived. The volume is made, handed to the task user by one root container, and removed at the end. */
export function cacheReuseSmoke(image: string, run: Run = dockerRun): StepResult {
  const volume = `rovara-cache-smoke-${String(process.pid)}-${randomBytes(4).toString("hex")}`;
  const failure = (output: string): StepResult => ({ name: CACHE_SMOKE_NAME, ok: false, output });
  try {
    const made = run(["volume", "create", volume]);
    if (made.status !== 0) return failure(`--- the cache volume could not be made\n${made.output}`);
    const handed = run(cacheContainerArgs(image, volume, `chown 1000:1000 ${CACHE_SMOKE_MOUNT}`, { user: "0" }));
    if (handed.status !== 0) return failure(`--- the cache volume could not be handed to the task user\n${handed.output}`);
    const first = run(cacheContainerArgs(image, volume, cacheFillScript(CACHE_SMOKE_MOUNT)));
    if (first.status !== 0) return failure(`--- the first container (network on) failed\n${first.output}`);
    const second = run(cacheContainerArgs(image, volume, cacheReuseScript(CACHE_SMOKE_MOUNT), { offline: true }));
    return { name: CACHE_SMOKE_NAME, ok: second.status === 0, output: second.status === 0 ? "" : `--- the second container (no network) could not use the first one's caches\n${second.output}` };
  } finally {
    run(["volume", "rm", "--force", volume]);
  }
}

/** Runs every step in the built image, then the cache reuse proof; one result each, none stops the others. */
export function runToolchainSmoke(image: string, run: Run = dockerRun): StepResult[] {
  const mise = miseVersions(readFileSync(fileURLToPath(new URL("../environments/base/mise.toml", import.meta.url)), "utf8"));
  const steps = toolchainSteps(mise).map((step) => {
    const result = run(toolchainStepArgs(image, step));
    return { name: step.name, ok: result.status === 0, output: result.output };
  });
  return [...steps, cacheReuseSmoke(image, run)];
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
