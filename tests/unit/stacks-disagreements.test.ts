// ONE PROOF PATH, step T1: every disagreement between today's tables (packages/stacks/src/disagreements.ts) is proved here by running the real code, one test per id. A claim that stops being true fails its test, so the
// list cannot go stale; T2 deletes an entry when it removes the disagreement.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { stepsOfInstallLines } from "../../packages/broker/src/core/environment/detected-install.js";
import { DEFAULT_AGENT_ALLOW_DOMAINS } from "../../packages/contracts/src/default-allow-domains.js";
import { detectNode } from "../../packages/environment/src/env-detect/node.js";
import { detectNodeBuild } from "../../packages/environment/src/scan/node.js";
import { detectPythonBuild } from "../../packages/environment/src/scan/python.js";
import type { RepositoryReader } from "../../packages/environment/src/reader.js";
import { planDependencies } from "../../packages/worker/src/dependency-store.js";
import {
  DISAGREEMENTS, GRADLE_PREFETCH_LINE, STACK_ROWS, cleanRoundRefusalWords, gradleOnline, limitsOf, mavenOnline, nodeRowForGetReady, pipOnline, stackRowOf, type StackId,
} from "../../packages/stacks/src/index.js";

const scratch = mkdtempSync(join(tmpdir(), "stacks-disagree-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let counter = 0;
function checkout(files: Record<string, string>): string {
  const folder = join(scratch, `c${String((counter += 1))}`);
  mkdirSync(folder, { recursive: true });
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), text); }
  return folder;
}
const reader = (files: Record<string, string>): RepositoryReader => ({ paths: Object.keys(files), read: (path) => Promise.resolve(files[path]) });
const lineOf = (command: { executable: string; args: readonly string[] }): string => [command.executable, ...command.args].join(" ");
const plan = (files: Record<string, string>) => planDependencies({ checkoutRoot: checkout(files), repoPath: ".", image: "image-1" });
const getReadyNode = async (files: Record<string, string>): Promise<string> => lineOf((await detectNodeBuild({ repo: reader(files), cwd: "." })).setupCommands![0]!.value);

const COVERED_ELSEWHERE: Record<string, string> = {
  "seventh-hosts-copy": "tests/unit/stacks-hosts-tools.test.ts (proof-wrappers.ts's private copy)",
  "pin-files-vs-version-files": "tests/unit/stacks-hosts-tools.test.ts (files the key hashes but no chooser reads)",
  "proof-home-links-two-data-folders": "tests/unit/stacks-hosts-tools.test.ts (which data folders a clean proof home links)",
  "two-test-path-lists": "tests/unit/stacks-tests.test.ts (the test-path rules read back both of today's lists)",
  "runners-without-rows": "tests/unit/stacks-tests.test.ts (runner recognition)",
  "two-summary-readers": "tests/unit/stacks-tests.test.ts (summary wording)",
};

describe("the disagreement list", () => {
  it("every entry is proved here or in the file it names, and every test here belongs to an entry", () => {
    const ids = DISAGREEMENTS.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of Object.keys(COVERED_ELSEWHERE)) expect(ids, id).toContain(id);
    const here = readFileSync(new URL(import.meta.url), "utf8");
    for (const id of ids) if (COVERED_ELSEWHERE[id] === undefined) expect(here, id).toContain(`it("${id}:`);
  });
});

describe("the disagreements, one by one", () => {
  it("node-lock-order: pnpm-lock.yaml and yarn.lock together are pnpm for Get ready and yarn for the clean round", async () => {
    const files = { "package.json": "{}", "pnpm-lock.yaml": "x", "yarn.lock": "# yarn lockfile v1\n" };
    expect(await getReadyNode(files)).toBe("pnpm install --frozen-lockfile");
    expect(nodeRowForGetReady({ paths: Object.keys(files) })).toBe("pnpm");
    expect((await plan(files)).plans.map((entry) => entry.ecosystem)).toEqual(["yarn1"]);
    expect(stackRowOf("pnpm").detect.precedence).toEqual({ getReady: 1, cleanRound: 2 });
    expect(stackRowOf("yarn1").detect.precedence).toEqual({ getReady: 2, cleanRound: 1 });
  });

  it("bun-lock-with-package-lock: Get ready installs with npm, the clean round refuses the repository for bun.lock", async () => {
    const files = { "package.json": "{}", "package-lock.json": "{}", "bun.lock": "x" };
    expect(await getReadyNode(files)).toBe("npm ci");
    const result = await plan(files);
    expect(result.refused).toBe(`this repository ${cleanRoundRefusalWords("bun.lock")}`);
    expect(result.plans).toEqual([]);
  });

  it("get-ready-installs-what-clean-round-refuses: bun and yarn berry have an install line and a refusal (Composer and Bundler have recipes since 16 Dec); .NET has a line and is ignored", async () => {
    const lockOf: Record<string, Record<string, string>> = {
      bun: { "package.json": "{}", "bun.lock": "x" },
      "yarn-berry": { "package.json": "{}", "yarn.lock": "__metadata:\n  version: 8\n" },
    };
    for (const [id, files] of Object.entries(lockOf)) {
      const row = stackRowOf(id as StackId);
      expect(row.install.cleanRoundToday, id).toBe("refused");
      expect((await plan(files)).refused, id).toBeDefined();
      expect(limitsOf(row), id).toContain("checks run, but not on a clean copy");
    }
    expect((await detectPythonBuild({ repo: reader({ "uv.lock": "x", "pyproject.toml": "[project]\nname='x'\n" }), cwd: "." })).setupCommands!.map((entry) => lineOf(entry.value))).toEqual(["uv sync"]);
    const dotnet = await plan({ "App.csproj": "<Project/>" });
    expect(dotnet.refused).toBeUndefined();
    expect(dotnet.plans).toEqual([]);
    expect(stackRowOf("dotnet").install.cleanRoundToday).toBe("ignored");
  });

  it("npm-shrinkwrap: the clean round pins npm-shrinkwrap.json (npm ci offline), Get ready proposes npm install", async () => {
    const files = { "package.json": "{}", "npm-shrinkwrap.json": "{}" };
    expect(await getReadyNode(files)).toBe("npm install");
    const result = await plan(files);
    expect(result.plans).toHaveLength(1);
    expect(result.plans[0]).toMatchObject({ ecosystem: "npm", pinned: true, lockfile: "npm-shrinkwrap.json" });
    expect(result.plans[0]!.install.map(lineOf)).toEqual(["npm ci --offline --no-audit --no-fund"]);
    expect(stackRowOf("npm").detect.lockfiles).toContain("npm-shrinkwrap.json");
    expect(stackRowOf("npm").detect.getReadyLockfiles).not.toContain("npm-shrinkwrap.json");
  });

  it("pipfile: Get ready proposes nothing for a Pipfile alone and the clean round neither installs nor refuses it; Pipfile.lock is refused", async () => {
    const found = await detectPythonBuild({ repo: reader({ Pipfile: "x" }), cwd: "." });
    expect(found.setupCommands ?? []).toEqual([]);
    const alone = await plan({ Pipfile: "x" });
    expect(alone.plans).toEqual([]);
    expect(alone.refused).toBeUndefined();
    expect((await plan({ Pipfile: "x", "Pipfile.lock": "{}" })).refused).toBe(`this repository ${cleanRoundRefusalWords("Pipfile.lock")}`);
  });

  it("manifest-only-unsupported: a pyproject.toml with no project table, a Pipfile and a .NET project with no lockfile are neither installed nor refused (composer.json and a Gemfile are planned since 16 Dec)", async () => {
    for (const files of [{ "pyproject.toml": "[tool.ruff]\nline-length = 100\n" }, { Pipfile: "x" }, { "App.csproj": "<Project/>" }]) {
      const result = await plan(files);
      expect(result.plans, JSON.stringify(files)).toEqual([]);
      expect(result.refused, JSON.stringify(files)).toBeUndefined();
    }
  });

  it("no-host-for-composer-dotnet: closed 16 Dec (P4), Packagist's metadata host and NuGet's package host are on the allow list and named by their rows", () => {
    expect(DEFAULT_AGENT_ALLOW_DOMAINS.filter((host) => /packagist|nuget/iu.test(host))).toEqual(["repo.packagist.org", "api.nuget.org"]);
    expect(stackRowOf("composer").hosts).toEqual({ fetch: ["repo.packagist.org"], redirectsTo: [], workerOnly: [] });
    expect(stackRowOf("dotnet").hosts).toEqual({ fetch: ["api.nuget.org", "builds.dotnet.microsoft.com"], redirectsTo: [], workerOnly: [] });
    // A Packagist `dist` is an api.github.com zipball and that host stays closed, so Composer installs from the package's git repository.
    expect(DEFAULT_AGENT_ALLOW_DOMAINS).not.toContain("api.github.com");
    expect(stackRowOf("composer").install.online({ paths: [] })).toEqual(["composer install --prefer-source --no-interaction"]);
    expect(stackRowOf("dotnet").install.online({ paths: [] })).toEqual(["dotnet restore"]);
  });

  it("task-prepare-corepack-step: task prepare puts a corepack step before a pnpm or yarn line and the table says so", () => {
    for (const row of STACK_ROWS) {
      const line = row.install.online({ paths: [] })[0];
      if (line === undefined) { expect(row.install.enablesPackageManager, row.id).toBe(false); continue; }
      expect(stepsOfInstallLines([line], ".").length > 1, `${row.id}: ${line}`).toBe(row.install.enablesPackageManager);
    }
    expect(STACK_ROWS.filter((row) => row.install.enablesPackageManager).map((row) => row.id)).toEqual(["yarn1", "yarn-berry", "pnpm"]);
  });

  it("python-interpreter: Get ready makes the virtual environment with python3.12, the clean round with python3", () => {
    expect(pipOnline({ paths: ["requirements.txt"] })[0]).toContain("python3.12 -m venv .venv");
    expect(stackRowOf("pip").install.offline!(true)[0]).toEqual({ executable: "python3", args: ["-m", "venv", ".venv"] });
  });

  it("gradle-nine: a build that names Gradle 9 runs gradle9 in Get ready and the image's gradle in the clean round's prefetch", () => {
    expect(gradleOnline({ paths: ["build.gradle"], gradleText: "wrapper { gradleVersion = '9.0' }" })[0]).toBe("gradle9 --console=plain testClasses");
    expect(GRADLE_PREFETCH_LINE).toContain("g=gradle &&");
    expect(GRADLE_PREFETCH_LINE).not.toContain("gradle9");
  });

  it("maven-wrapper: a complete Maven wrapper runs ./mvnw in Get ready; the prefetch is always mvn", () => {
    expect(mavenOnline({ paths: ["pom.xml", "mvnw", ".mvn/wrapper/maven-wrapper.properties"] })).toEqual(["./mvnw -B test-compile"]);
    expect(stackRowOf("maven").install.prefetch!(false)).toEqual([{ executable: "mvn", args: ["-B", "-q", "dependency:go-offline"] }]);
  });

  it("private-registry-installs: a task's private-registry install has its own lines (maven go-offline with a token settings file, uv sync --frozen --no-build)", () => {
    const text = readFileSync("packages/worker/src/private-install-formats.ts", "utf8");
    expect(text).toContain("dependency:go-offline");
    expect(text).toContain("uv sync --frozen --no-build");
    expect(stackRowOf("uv").install.online({ paths: [] })).toEqual(["uv sync"]);
  });

  it("env-detect-node-manager: the second detector seeds with pnpm for package-lock.json and pnpm-lock.yaml together, Get ready installs with npm", async () => {
    const files = { "package.json": JSON.stringify({ scripts: { seed: "node seed.js" } }), "package-lock.json": "{}", "pnpm-lock.yaml": "x" };
    const found = await detectNode({ repo: reader(files), cwd: "." });
    expect(found.seedCommands![0]!.value.executable).toBe("pnpm");
    expect(await getReadyNode(files)).toBe("npm ci");
  });
});
