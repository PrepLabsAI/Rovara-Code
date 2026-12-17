// ONE PROOF PATH, step T1: golden tests for the stack table's install data (design 4.3). Each test runs today's real code over the same repositories as the table and asserts they give the same answer:
// the clean round's `planDependencies` (table 1), Get ready's detectors (table 2), and the choosers of both. The table reproduces today's behaviour exactly; nothing reads it yet.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseCommandLine, SHELL_ARGS_PREFIX, SHELL_PROGRAM } from "../../packages/contracts/src/index.js";
import { detectGoBuild } from "../../packages/environment/src/scan/go.js";
import { detectJavaBuild } from "../../packages/environment/src/scan/java.js";
import { detectNodeBuild } from "../../packages/environment/src/scan/node.js";
import { detectDotnetBuild, detectPhpBuild, detectRubyBuild, detectRustBuild } from "../../packages/environment/src/scan/other.js";
import { detectPythonBuild } from "../../packages/environment/src/scan/python.js";
import type { RepositoryReader } from "../../packages/environment/src/reader.js";
import { BUNDLER_INSTALL_SCRIPT, BUNDLER_PREFETCH_SCRIPT, COMPOSER_INSTALL_SCRIPT, COMPOSER_PREFETCH_SCRIPT, GRADLE_PREFETCH_SCRIPT, PNPM_INSTALL_SCRIPT, PNPM_PREFETCH_SCRIPT, POETRY_INSTALL_SCRIPT, POETRY_PREFETCH_SCRIPT, planDependencies } from "../../packages/worker/src/dependency-store.js";
import { SANDBOX_CACHE_DIRECTORY } from "../../packages/worker/src/home-cache.js";
import {
  BUNDLER_INSTALL_LINE, BUNDLER_PREFETCH_LINE, COMPOSER_INSTALL_LINE, COMPOSER_PREFETCH_LINE, GRADLE_PREFETCH_LINE, PIN_KEY_FILES, PNPM_INSTALL_LINE, PNPM_PREFETCH_LINE, POETRY_INSTALL_LINE, POETRY_PREFETCH_LINE, REFUSED_LOCKFILES, SHELL_OPTIONS, SHELL_PROGRAM_NAME, SANDBOX_CACHE_FOLDER, STACK_ROWS, cleanRoundChoice, cleanRoundRefusalWords, dotnetProjectOf, javaRowForGetReady, limitsOf,
  nodeRowForGetReady, pythonRowForGetReady, stackRowOf, type OnlineInput, type StackId,
} from "../../packages/stacks/src/index.js";

const scratch = mkdtempSync(join(tmpdir(), "stacks-install-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let counter = 0;
/** A folder holding exactly these files. */
function checkout(files: Record<string, string>): string {
  const folder = join(scratch, `c${String((counter += 1))}`);
  mkdirSync(folder, { recursive: true });
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), text); }
  return folder;
}
const reader = (files: Record<string, string>): RepositoryReader => ({ paths: Object.keys(files), read: (path) => Promise.resolve(files[path]) });
const shapeOf = (command: { executable: string; args: readonly string[] }): { executable: string; args: readonly string[] } => ({ executable: command.executable, args: command.args });
const lineShape = (line: string): { executable: string; args: readonly string[] } => shapeOf(parseCommandLine(line, ".", 900));
const inputOf = (files: Record<string, string>, extra: Partial<OnlineInput> = {}): OnlineInput => ({
  paths: Object.keys(files), ...(files["yarn.lock"] === undefined ? {} : { yarnLock: files["yarn.lock"] }), ...(files["pyproject.toml"] === undefined ? {} : { pyproject: files["pyproject.toml"] }),
  ...(files[".python-version"] === undefined ? {} : { pythonVersion: files[".python-version"] }), ...extra,
});

describe("the table's constants equal the code they were copied from", () => {
  it("the sandbox cache folder, the shell program, its options and the Gradle prefetch line", () => {
    expect(SANDBOX_CACHE_FOLDER).toBe(SANDBOX_CACHE_DIRECTORY);
    expect(SHELL_PROGRAM_NAME).toBe(SHELL_PROGRAM);
    expect(SHELL_OPTIONS).toEqual([...SHELL_ARGS_PREFIX]);
    expect(GRADLE_PREFETCH_LINE).toBe(GRADLE_PREFETCH_SCRIPT);
    expect(POETRY_PREFETCH_LINE).toBe(POETRY_PREFETCH_SCRIPT);
    expect(POETRY_INSTALL_LINE).toBe(POETRY_INSTALL_SCRIPT);
    expect(PNPM_PREFETCH_LINE).toBe(PNPM_PREFETCH_SCRIPT);
    expect([COMPOSER_PREFETCH_LINE, COMPOSER_INSTALL_LINE, BUNDLER_PREFETCH_LINE, BUNDLER_INSTALL_LINE]).toEqual([COMPOSER_PREFETCH_SCRIPT, COMPOSER_INSTALL_SCRIPT, BUNDLER_PREFETCH_SCRIPT, BUNDLER_INSTALL_SCRIPT]);
    expect(PNPM_INSTALL_LINE).toBe(PNPM_INSTALL_SCRIPT);
  });
  it("the rows have 17 distinct ids", () => {
    expect(new Set(STACK_ROWS.map((row) => row.id)).size).toBe(17);
  });
});

// ---- Table 1: the clean round (worker/src/dependency-store.ts)

const BIG_YARN_BERRY = "__metadata:\n  version: 8\n";
const CLEAN_ROUND_CASES: ReadonlyArray<{ name: string; files: Record<string, string> }> = [
  { name: "npm with a lockfile", files: { "package.json": "{}", "package-lock.json": "{}" } },
  { name: "npm without a lockfile", files: { "package.json": "{}" } },
  { name: "npm with a shrinkwrap", files: { "package.json": "{}", "npm-shrinkwrap.json": "{}" } },
  { name: "yarn 1", files: { "package.json": "{}", "yarn.lock": "# yarn lockfile v1\n" } },
  { name: "pnpm", files: { "package.json": "{}", "pnpm-lock.yaml": "lockfileVersion: 9\n" } },
  { name: "pnpm and yarn together", files: { "package.json": "{}", "pnpm-lock.yaml": "x", "yarn.lock": "# yarn lockfile v1\n" } },
  { name: "npm and pnpm together", files: { "package.json": "{}", "package-lock.json": "{}", "pnpm-lock.yaml": "x" } },
  { name: "yarn berry", files: { "package.json": "{}", "yarn.lock": BIG_YARN_BERRY } },
  { name: "yarn with .yarnrc.yml", files: { "package.json": "{}", "yarn.lock": "# yarn lockfile v1\n", ".yarnrc.yml": "x" } },
  { name: "bun lock", files: { "package.json": "{}", "bun.lock": "x" } },
  { name: "bun lockb with package-lock", files: { "package.json": "{}", "package-lock.json": "{}", "bun.lockb": "x" } },
  { name: "packageManager pnpm with pnpm lock", files: { "package.json": JSON.stringify({ packageManager: "pnpm@9.1.0" }), "pnpm-lock.yaml": "x" } },
  { name: "packageManager pnpm with no lock", files: { "package.json": JSON.stringify({ packageManager: "pnpm@9.1.0" }) } },
  { name: "packageManager yarn@4", files: { "package.json": JSON.stringify({ packageManager: "yarn@4.1.0" }), "yarn.lock": "# yarn lockfile v1\n" } },
  { name: "packageManager yarn@1 with a yarn lock", files: { "package.json": JSON.stringify({ packageManager: "yarn@1.22.0" }), "yarn.lock": "# yarn lockfile v1\n" } },
  { name: "packageManager bun", files: { "package.json": JSON.stringify({ packageManager: "bun@1.1.0" }), "package-lock.json": "{}" } },
  { name: "packageManager npm", files: { "package.json": JSON.stringify({ packageManager: "npm@10.0.0" }), "package-lock.json": "{}" } },
  { name: "packageManager unknown", files: { "package.json": JSON.stringify({ packageManager: "weird@1" }) } },
  { name: "pip", files: { "requirements.txt": "flask==3.0.0\n" } },
  { name: "pip with pyproject steering", files: { "requirements.txt": "flask==3.0.0\n", "pyproject.toml": "[project]\nname='x'\n" } },
  { name: "pyproject alone", files: { "pyproject.toml": "[project]\nname='x'\n" } },
  { name: "pyproject with only tool config", files: { "pyproject.toml": "[tool.ruff]\nline-length = 100\n" } },
  { name: "pyproject with only a poetry table and no lock", files: { "pyproject.toml": "[tool.poetry]\nname='x'\n" } },
  { name: "uv", files: { "pyproject.toml": "x", "uv.lock": "x" } },
  { name: "poetry", files: { "pyproject.toml": "x", "poetry.lock": "x" } },
  { name: "uv and requirements", files: { "requirements.txt": "x\n", "uv.lock": "x" } },
  { name: "uv and poetry together", files: { "pyproject.toml": "x", "uv.lock": "x", "poetry.lock": "x" } },
  { name: "poetry and requirements", files: { "requirements.txt": "x\n", "poetry.lock": "x" } },
  { name: "requirements and a project table", files: { "requirements.txt": "x\n", "pyproject.toml": "[project]\nname='x'\n" } },
  { name: "a lock file with no pyproject", files: { "uv.lock": "x" } },
  { name: "pyproject with a project table and a pipfile lock", files: { "pyproject.toml": "[project]\nname='x'\n", "Pipfile.lock": "{}" } },
  { name: "Pipfile alone", files: { Pipfile: "x" } },
  { name: "Pipfile.lock", files: { Pipfile: "x", "Pipfile.lock": "{}" } },
  { name: "go", files: { "go.mod": "module x\n", "go.sum": "" } },
  { name: "go without a sum", files: { "go.mod": "module x\n" } },
  { name: "cargo", files: { "Cargo.toml": "[package]\n", "Cargo.lock": "" } },
  { name: "cargo without a lock", files: { "Cargo.toml": "[package]\n" } },
  { name: "maven", files: { "pom.xml": "<project/>" } },
  { name: "gradle", files: { "build.gradle": "", "gradle.lockfile": "" } },
  { name: "gradle properties only", files: { "gradle.properties": "x=1\n" } },
  { name: "composer", files: { "composer.json": "{}", "composer.lock": "{}" } },
  { name: "composer without a lock", files: { "composer.json": "{}" } },
  { name: "bundler", files: { Gemfile: "x", "Gemfile.lock": "x" } },
  { name: "bundler without a lock", files: { Gemfile: "x" } },
  { name: "dotnet", files: { "App.csproj": "<Project/>" } },
  { name: "node and python and go", files: { "package.json": "{}", "package-lock.json": "{}", "requirements.txt": "x\n", "go.mod": "module x\n" } },
  { name: "nothing", files: { "README.md": "x" } },
];

describe("table 1: the clean round's plan is the table's recipe, for every repository", () => {
  for (const { name, files } of CLEAN_ROUND_CASES) {
    it(name, async () => {
      const folder = checkout(files);
      const result = await planDependencies({ checkoutRoot: folder, repoPath: ".", image: "image-1" });
      const declared = (JSON.parse(files["package.json"] ?? "{}") as { packageManager?: unknown }).packageManager;
      const facts = { paths: Object.keys(files), ...(typeof declared === "string" ? { packageManager: declared } : {}), ...(files["yarn.lock"] === undefined ? {} : { yarnLock: files["yarn.lock"] }), ...(files["pyproject.toml"] === undefined ? {} : { pyproject: files["pyproject.toml"] }) };
      const choice = cleanRoundChoice(facts);
      if (result.refused !== undefined) {
        expect(choice.refusedFor, name).toBeDefined();
        expect(result.refused).toBe(`this repository ${cleanRoundRefusalWords(choice.refusedFor!)}`);
        expect(choice.plans).toEqual([]);
        return;
      }
      expect(choice.refusedFor).toBeUndefined();
      expect(result.plans.map((plan) => plan.ecosystem)).toEqual(choice.plans);
      for (const plan of result.plans) {
        const row = stackRowOf(plan.ecosystem);
        expect([...plan.prefetch.map(shapeOf)], plan.ecosystem).toEqual([...row.install.prefetch!(plan.pinned)]);
        expect([...plan.install.map(shapeOf)], plan.ecosystem).toEqual([...row.install.offline!(plan.pinned)]);
        expect([...plan.data], plan.ecosystem).toEqual([...row.install.data]);
        expect(plan.words).toBe(row.install.words);
        // The plan is pinned by the first of the row's lockfiles the folder has.
        expect(plan.lockfile).toBe(row.detect.lockfiles.find((lockfile) => files[lockfile] !== undefined));
      }
    });
  }
  it("the refusal list and the pin files are the table's (Yarn Berry is refused by its markers, not its lockfile name)", () => {
    const refusedByRows = STACK_ROWS.filter((row) => row.install.cleanRoundToday === "refused" && row.id !== "yarn-berry").flatMap((row) => row.detect.lockfiles);
    expect([...new Set(refusedByRows)].sort()).toEqual([...REFUSED_LOCKFILES].sort());
    expect([...new Set(STACK_ROWS.flatMap((row) => row.tools.pinKeyFiles))].sort()).toEqual([...PIN_KEY_FILES].sort());
  });
  it("a row has a recipe exactly when the clean round plans it; the others are refused or not looked at", () => {
    for (const row of STACK_ROWS) {
      const recipe = row.install.prefetch !== undefined && row.install.offline !== undefined;
      expect(row.install.cleanRoundToday === "recipe", row.id).toBe(recipe);
      expect(limitsOf(row).includes("checks run, but not on a clean copy"), row.id).toBe(!recipe);
    }
  });
});

// ---- Table 2: Get ready's install lines (environment/src/scan/*)

const NODE_CASES: ReadonlyArray<{ name: string; files: Record<string, string>; packageManager?: string }> = [
  { name: "package.json only", files: { "package.json": "{}" } },
  { name: "package-lock", files: { "package.json": "{}", "package-lock.json": "{}" } },
  { name: "pnpm", files: { "package.json": "{}", "pnpm-lock.yaml": "x" } },
  { name: "yarn classic", files: { "package.json": "{}", "yarn.lock": "# yarn lockfile v1\n" } },
  { name: "yarn berry by lockfile", files: { "package.json": "{}", "yarn.lock": BIG_YARN_BERRY } },
  { name: "yarn berry by .yarnrc.yml", files: { "package.json": "{}", "yarn.lock": "# yarn lockfile v1\n", ".yarnrc.yml": "x" } },
  { name: "bun.lock", files: { "package.json": "{}", "bun.lock": "x" } },
  { name: "bun.lockb", files: { "package.json": "{}", "bun.lockb": "x" } },
  { name: "package-lock and pnpm-lock", files: { "package.json": "{}", "package-lock.json": "{}", "pnpm-lock.yaml": "x" } },
  { name: "pnpm-lock and yarn.lock", files: { "package.json": "{}", "pnpm-lock.yaml": "x", "yarn.lock": "# yarn lockfile v1\n" } },
  { name: "yarn.lock and bun.lock", files: { "package.json": "{}", "yarn.lock": "# yarn lockfile v1\n", "bun.lock": "x" } },
  { name: "declared pnpm, no lock", files: { "package.json": "{}" }, packageManager: "pnpm@9.1.0" },
  { name: "declared pnpm with its lock", files: { "package.json": "{}", "pnpm-lock.yaml": "x" }, packageManager: "pnpm@9.1.0" },
  { name: "declared yarn 4, no lock", files: { "package.json": "{}" }, packageManager: "yarn@4.1.0" },
  { name: "declared yarn 4 with a classic lock", files: { "package.json": "{}", "yarn.lock": "# yarn lockfile v1\n" }, packageManager: "yarn@4.1.0" },
  { name: "declared yarn 1 with a classic lock", files: { "package.json": "{}", "yarn.lock": "# yarn lockfile v1\n" }, packageManager: "yarn@1.22.0" },
  { name: "declared bun, no lock", files: { "package.json": "{}" }, packageManager: "bun@1.1.0" },
  { name: "declared npm", files: { "package.json": "{}" }, packageManager: "npm@10.0.0" },
  { name: "declared yarn with a package-lock", files: { "package.json": "{}", "package-lock.json": "{}" }, packageManager: "yarn@4.1.0" },
  { name: "shrinkwrap only", files: { "package.json": "{}", "npm-shrinkwrap.json": "{}" } },
];

describe("table 2: Get ready's Node install line is the table's, for every repository", () => {
  for (const { name, files, packageManager } of NODE_CASES) {
    it(name, async () => {
      const withManager = { ...files, "package.json": JSON.stringify(packageManager === undefined ? {} : { packageManager }) };
      const found = await detectNodeBuild({ repo: reader(withManager), cwd: "." });
      const input = inputOf(withManager, packageManager === undefined ? {} : { packageManager });
      const row = nodeRowForGetReady(input);
      expect(found.setupCommands).toHaveLength(1);
      expect(shapeOf(found.setupCommands![0]!.value)).toEqual(lineShape(stackRowOf(row).install.online(input)[0]!));
    });
  }
});

const PYTHON_CASES: ReadonlyArray<{ name: string; files: Record<string, string>; row: StackId | undefined }> = [
  { name: "uv", files: { "uv.lock": "x", "pyproject.toml": "[project]\nname='x'\n" }, row: "uv" },
  { name: "poetry", files: { "poetry.lock": "x", "pyproject.toml": "[tool.poetry]\nname='x'\n" }, row: "poetry" },
  { name: "uv and poetry together", files: { "uv.lock": "x", "poetry.lock": "x" }, row: "uv" },
  { name: "requirements", files: { "requirements.txt": "flask\n" }, row: "pip" },
  { name: "requirements and dev requirements", files: { "requirements.txt": "flask\n", "requirements-dev.txt": "pytest\n" }, row: "pip" },
  { name: "requirements for Python 3.11 by .python-version", files: { "requirements.txt": "flask\n", ".python-version": "3.11\n" }, row: "pip" },
  { name: "requirements for Python 3.11 by requires-python", files: { "requirements.txt": "flask\n", "pyproject.toml": "[project]\nrequires-python = \"<3.12\"\n" }, row: "pip" },
  { name: "pyproject [project] alone", files: { "pyproject.toml": "[project]\nname='x'\n" }, row: "pip" },
  { name: "pyproject [tool.poetry] alone", files: { "pyproject.toml": "[tool.poetry]\nname='x'\n" }, row: "pip" },
  { name: "pyproject with no project table", files: { "pyproject.toml": "[tool.ruff]\n" }, row: undefined },
  { name: "Pipfile alone", files: { Pipfile: "x" }, row: "pipenv" },
  { name: "Pipfile with requirements", files: { Pipfile: "x", "requirements.txt": "flask\n" }, row: "pip" },
];

describe("table 2: Get ready's Python install lines are the table's, for every repository", () => {
  for (const { name, files, row } of PYTHON_CASES) {
    it(name, async () => {
      const found = await detectPythonBuild({ repo: reader({ ...files, "test_x.py": "" }), cwd: "." });
      const input = inputOf(files);
      expect(pythonRowForGetReady(input)).toBe(row);
      const lines = row === undefined ? [] : stackRowOf(row).install.online(input);
      expect((found.setupCommands ?? []).map((entry) => shapeOf(entry.value))).toEqual(lines.map(lineShape));
    });
  }
});

describe("table 2: Get ready's Java, Go and other lines are the table's, for every repository", () => {
  const JAVA_CASES: ReadonlyArray<{ name: string; files: Record<string, string>; row: "maven" | "gradle" | "both" | undefined }> = [
    { name: "maven", files: { "pom.xml": "<project/>" }, row: "maven" },
    { name: "maven with a complete wrapper", files: { "pom.xml": "<project/>", mvnw: "", ".mvn/wrapper/maven-wrapper.properties": "" }, row: "maven" },
    { name: "maven with a wrapper script only", files: { "pom.xml": "<project/>", mvnw: "" }, row: "maven" },
    { name: "gradle", files: { "build.gradle": "", "settings.gradle": "" }, row: "gradle" },
    { name: "gradle kts", files: { "build.gradle.kts": "" }, row: "gradle" },
    { name: "gradle with a complete wrapper", files: { "build.gradle": "", gradlew: "", "gradle/wrapper/gradle-wrapper.properties": "", "gradle/wrapper/gradle-wrapper.jar": "" }, row: "gradle" },
    { name: "gradle with an incomplete wrapper", files: { "build.gradle": "", gradlew: "" }, row: "gradle" },
    { name: "gradle that names gradle 9", files: { "build.gradle": "wrapper { gradleVersion = '9.0' }\n" }, row: "gradle" },
    { name: "gradle plugin 9", files: { "build.gradle": "plugins { id 'com.android.application' version '9.0.0' }\n" }, row: "gradle" },
    { name: "both build tools", files: { "pom.xml": "<project/>", "build.gradle": "" }, row: "both" },
    { name: "neither", files: { "README.md": "x" }, row: undefined },
  ];
  for (const { name, files, row } of JAVA_CASES) {
    it(`java: ${name}`, async () => {
      const found = await detectJavaBuild({ repo: reader(files), cwd: "." });
      expect(javaRowForGetReady(Object.keys(files))).toBe(row);
      if (row === "both" || row === undefined) { expect(found.setupCommands ?? []).toEqual([]); return; }
      const input = inputOf(files, { gradleText: Object.values(files).join("\n") });
      expect(shapeOf(found.setupCommands![0]!.value)).toEqual(lineShape(stackRowOf(row).install.online(input)[0]!));
    });
  }
  const GO_CASES: ReadonlyArray<{ name: string; files: Record<string, string>; patterns?: string[] }> = [
    { name: "one module", files: { "go.mod": "module x\n\ngo 1.22\n" } },
    { name: "a vendored module", files: { "go.mod": "module x\n", "vendor/modules.txt": "# x\n" } },
    { name: "a workspace", files: { "go.work": "go 1.22\n\nuse (\n\t./api\n\t./web\n)\n", "api/go.mod": "module api\n", "web/go.mod": "module web\n" }, patterns: ["./api/...", "./web/..."] },
  ];
  for (const { name, files, patterns } of GO_CASES) {
    it(`go: ${name}`, async () => {
      const found = await detectGoBuild({ repo: reader(files), cwd: "." });
      const input = inputOf(files, patterns === undefined ? {} : { goWorkPatterns: patterns });
      expect((found.setupCommands ?? []).map((entry) => shapeOf(entry.value))).toEqual(stackRowOf("go").install.online(input).map(lineShape));
    });
  }
  it("rust, ruby, php and dotnet", async () => {
    expect((await detectRustBuild({ repo: reader({ "Cargo.toml": "[package]\n" }), cwd: "." })).setupCommands!.map((entry) => shapeOf(entry.value))).toEqual(stackRowOf("cargo").install.online({ paths: [] }).map(lineShape));
    expect((await detectRubyBuild({ repo: reader({ Gemfile: "source 'x'\n" }), cwd: "." })).setupCommands!.map((entry) => shapeOf(entry.value))).toEqual(stackRowOf("bundler").install.online({ paths: [] }).map(lineShape));
    expect((await detectPhpBuild({ repo: reader({ "composer.json": "{}" }), cwd: "." })).setupCommands!.map((entry) => shapeOf(entry.value))).toEqual(stackRowOf("composer").install.online({ paths: [] }).map(lineShape));
    const dotnet = { "App.sln": "", "App.csproj": "" };
    expect((await detectDotnetBuild({ repo: reader(dotnet), cwd: "." })).setupCommands!.map((entry) => shapeOf(entry.value))).toEqual(stackRowOf("dotnet").install.online({ paths: [] }).map(lineShape));
    expect(dotnetProjectOf(Object.keys(dotnet))).toBe("App.sln");
    expect(dotnetProjectOf(["src/App.csproj", "README.md"])).toBeUndefined();
    expect((await detectDotnetBuild({ repo: reader({ "src/App.csproj": "" }), cwd: "." })).setupCommands ?? []).toEqual([]);
  });
});
