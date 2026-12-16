// ONE PROOF PATH, step T1: the stack table, one row per ecosystem, filled from what the six tables and three install paths do TODAY (design section 3.1). Nothing reads it yet. A fact the old tables disagree about is
// recorded as the old tables answer it where they agree, and as the DISAGREEMENTS list (disagreements.ts) says where they do not. Every value is proved equal to its source by tests/unit/stacks-*.test.ts.
import {
  bundlerOnline, bunOnline, cargoOnline, composerOnline, dotnetOnline, goOnline, gradleOnline, mavenOnline, npmOnline, pipOnline, pipenvOnline, pnpmOnline, poetryOnline, uvOnline, yarn1Online, yarnBerryOnline,
} from "./online.js";
import {
  bundlerOffline, bundlerPrefetch, cargoPrefetch, composerOffline, composerPrefetch, goPrefetch, gradlePrefetch, mavenPrefetch, npmOffline, npmPrefetch, pipOffline, pipPrefetch, pnpmOffline, pnpmPrefetch, poetryOffline, poetryPrefetch, pyprojectOffline, pyprojectPrefetch, readsDataDirectly, uvOffline, uvPrefetch, yarn1Offline, yarn1Prefetch,
} from "./clean-round.js";
import { CARGO_TEST, DOTNET_TEST, GO_TEST, GRADLE_TEST, JEST, MAVEN_SUREFIRE, MINITEST, NEXTEST, NODE_TEST, PHPUNIT, PYTEST, RSPEC, VITEST } from "./runners.js";
import { DOTNET_TEST_PATHS, GO_TEST_PATHS, JS_TEST_PATHS, JVM_TEST_PATHS, PHP_TEST_PATHS, PYTHON_TEST_PATHS, RUBY_TEST_PATHS, RUST_TEST_PATHS } from "./test-paths.js";
import type { HostsRow, StackRow, ToolsRow } from "./types.js";

const NODE_HOSTS = ["registry.npmjs.org", "npm.pkg.github.com"] as const;
const NODE_REDIRECTS = ["pkg-npm.githubusercontent.com"] as const;
const PYTHON_HOSTS = ["pypi.org", "files.pythonhosted.org"] as const;

const NODE_TOOLS: ToolsRow = { versionFiles: [".nvmrc", ".node-version", ".tool-versions", "package.json"], chooser: "node", pinKeyFiles: [".nvmrc", ".node-version", ".tool-versions"], storeEntries: [], imageVersions: ["20", "22", "24"] };
const PYTHON_TOOLS: ToolsRow = {
  versionFiles: [".python-version", ".tool-versions", "mise.toml", ".mise.toml"], chooser: "python", pinKeyFiles: [".python-version", ".tool-versions", "runtime.txt"],
  storeEntries: ["python:3.9", "python:3.10", "python:3.13", "python:3.14"], imageVersions: ["3.11", "3.12"],
};
const JAVA_FILES = [".java-version", ".sdkmanrc", ".tool-versions", "mise.toml", ".mise.toml", "pom.xml", "build.gradle", "build.gradle.kts", "gradle/wrapper/gradle-wrapper.properties"] as const;
const PHP_TOOLS: ToolsRow = { versionFiles: [".php-version", ".tool-versions", "mise.toml", ".mise.toml", "composer.json"], chooser: "php", pinKeyFiles: [".php-version", ".tool-versions"], storeEntries: [], imageVersions: ["8.3"] };
const RUBY_TOOLS: ToolsRow = { versionFiles: [".ruby-version", ".tool-versions", "mise.toml", ".mise.toml", "Gemfile", "Gemfile.lock"], chooser: "ruby", pinKeyFiles: [".ruby-version", ".tool-versions"], storeEntries: ["ruby:3.3.14"], imageVersions: ["3.4"] };
const DOTNET_TOOLS: ToolsRow = { versionFiles: ["global.json", ".tool-versions", "mise.toml", ".mise.toml"], chooser: "dotnet", pinKeyFiles: [], storeEntries: ["dotnet:8", "dotnet:9"], imageVersions: ["10"] };

/** Node rows: the same chooser, the same test runners, the same hosts; they differ in lockfile, install line and what the clean round does with them. */
const nodeRow = (id: "npm" | "yarn1" | "yarn-berry" | "pnpm" | "bun", parts: Pick<StackRow, "detect" | "install"> & { hosts?: HostsRow }): StackRow => ({
  id, language: "node", detect: parts.detect, install: parts.install,
  hosts: parts.hosts ?? { fetch: [...NODE_HOSTS], redirectsTo: [...NODE_REDIRECTS], workerOnly: [] },
  tools: NODE_TOOLS, tests: { paths: JS_TEST_PATHS, runners: [VITEST, JEST, NODE_TEST] },
});

const pythonRow = (id: "pip" | "uv" | "poetry" | "pyproject" | "pipenv", parts: Pick<StackRow, "detect" | "install"> & { extraHosts?: readonly string[] }): StackRow => ({
  id, language: "python", detect: parts.detect, install: parts.install,
  hosts: { fetch: [...PYTHON_HOSTS, ...(parts.extraHosts ?? [])], redirectsTo: [], workerOnly: [] },
  tools: PYTHON_TOOLS, tests: { paths: PYTHON_TEST_PATHS, runners: [PYTEST] },
});

const MAVEN_CENTRAL = ["repo.maven.apache.org", "repo1.maven.org"] as const;

export const STACK_ROWS: readonly StackRow[] = [
  // ---- Node. Clean-round order is npm, yarn1, pnpm (`RECIPES`); Get ready's is npm, pnpm, yarn, bun (`scan/node.ts` `LOCKS`).
  nodeRow("npm", {
    detect: { lockfiles: ["package-lock.json", "npm-shrinkwrap.json"], getReadyLockfiles: ["package-lock.json"], manifests: ["package.json"], steering: [".npmrc"], packageManagerField: /^npm@\d+/u, precedence: { getReady: 0, cleanRound: 0 } },
    install: { online: npmOnline, prefetch: npmPrefetch, offline: npmOffline, data: ["npm"], words: "npm packages", cleanRoundToday: "recipe", enablesPackageManager: false },
  }),
  nodeRow("yarn1", {
    detect: { lockfiles: ["yarn.lock"], getReadyLockfiles: ["yarn.lock"], manifests: ["package.json"], steering: [".npmrc", ".yarnrc"], packageManagerField: /^yarn@1\b/u, precedence: { getReady: 2, cleanRound: 1 } },
    install: { online: yarn1Online, prefetch: yarn1Prefetch, offline: yarn1Offline, data: ["yarn1"], words: "yarn packages", cleanRoundToday: "recipe", enablesPackageManager: true },
    hosts: { fetch: ["registry.yarnpkg.com", ...NODE_HOSTS], redirectsTo: [...NODE_REDIRECTS], workerOnly: [] },
  }),
  nodeRow("yarn-berry", {
    // Yarn 2 and later: a `__metadata:` lockfile, a `.yarnrc.yml`, or `packageManager: yarn@2+`. Get ready installs it with `--immutable`; the clean round refuses it ("a Yarn 2 or later yarn.lock").
    detect: { lockfiles: ["yarn.lock"], getReadyLockfiles: ["yarn.lock"], manifests: ["package.json"], steering: [], packageManagerField: /^yarn@(?:[2-9]|\d\d)/u, precedence: { getReady: 2, cleanRound: undefined }, markers: { files: [".yarnrc.yml"], lockText: /^__metadata:/mu } },
    install: { online: yarnBerryOnline, data: [], words: "", cleanRoundToday: "refused", enablesPackageManager: true },
    hosts: { fetch: ["registry.yarnpkg.com", ...NODE_HOSTS], redirectsTo: [...NODE_REDIRECTS], workerOnly: [] },
  }),
  nodeRow("pnpm", {
    detect: { lockfiles: ["pnpm-lock.yaml"], getReadyLockfiles: ["pnpm-lock.yaml"], manifests: ["package.json"], steering: [".npmrc", ".pnpmfile.cjs", "pnpm-workspace.yaml"], packageManagerField: /^pnpm@\d+/u, precedence: { getReady: 1, cleanRound: 2 } },
    install: { online: pnpmOnline, prefetch: pnpmPrefetch, offline: pnpmOffline, data: ["pnpm-store", "pnpm-cache", "corepack"], words: "pnpm packages", cleanRoundToday: "recipe", enablesPackageManager: true },
  }),
  nodeRow("bun", {
    detect: { lockfiles: ["bun.lockb", "bun.lock"], getReadyLockfiles: ["bun.lock", "bun.lockb"], manifests: ["package.json"], steering: [], packageManagerField: /^bun@\d+/u, precedence: { getReady: 3, cleanRound: undefined } },
    install: { online: bunOnline, data: [], words: "", cleanRoundToday: "refused", enablesPackageManager: false },
  }),

  // ---- Python
  pythonRow("pip", {
    detect: { lockfiles: ["requirements.txt"], getReadyLockfiles: ["requirements.txt"], manifests: ["requirements.txt"], steering: ["setup.py", "setup.cfg", "pyproject.toml"], precedence: { getReady: 2, cleanRound: 2 } },
    install: { online: pipOnline, prefetch: pipPrefetch, offline: pipOffline, data: ["wheels"], words: "Python packages", cleanRoundToday: "recipe", enablesPackageManager: false },
  }),
  pythonRow("uv", {
    detect: { lockfiles: ["uv.lock"], getReadyLockfiles: ["uv.lock"], manifests: ["pyproject.toml"], steering: ["uv.toml", "setup.py", "setup.cfg"], precedence: { getReady: 0, cleanRound: 0 } },
    install: { online: uvOnline, prefetch: uvPrefetch, offline: uvOffline, data: ["uv-cache"], words: "Python packages (uv)", cleanRoundToday: "recipe", enablesPackageManager: false },
    extraHosts: ["releases.astral.sh"],
  }),
  pythonRow("poetry", {
    detect: { lockfiles: ["poetry.lock"], getReadyLockfiles: ["poetry.lock"], manifests: ["pyproject.toml"], steering: ["poetry.toml", "setup.py", "setup.cfg"], precedence: { getReady: 1, cleanRound: 1 } },
    install: { online: poetryOnline, prefetch: poetryPrefetch, offline: poetryOffline, data: ["uv-cache", "poetry-frozen"], words: "Python packages (Poetry)", cleanRoundToday: "recipe", enablesPackageManager: false },
  }),
  pythonRow("pyproject", {
    // Get ready never chooses this row (a `[project]` table alone is the pip row's `pip install -e .`); the clean round installs it with uv when no lockfile or requirements file is there. Needs a `[project]` table (`cleanRoundChoice`).
    detect: { lockfiles: [], getReadyLockfiles: [], manifests: ["pyproject.toml"], steering: ["uv.toml", "setup.py", "setup.cfg"], precedence: { getReady: undefined, cleanRound: 3 } },
    install: { online: () => [], prefetch: pyprojectPrefetch, offline: pyprojectOffline, data: ["uv-cache"], words: "Python packages (pyproject)", cleanRoundToday: "recipe", enablesPackageManager: false },
  }),
  pythonRow("pipenv", {
    // Get ready proposes nothing for a Pipfile-only repository (pipenv is not in the image) and the clean round refuses `Pipfile.lock`; a Pipfile with no lock is neither refused nor installed.
    detect: { lockfiles: ["Pipfile.lock"], getReadyLockfiles: [], manifests: ["Pipfile"], steering: [], precedence: { getReady: undefined, cleanRound: undefined } },
    install: { online: pipenvOnline, data: [], words: "", cleanRoundToday: "refused", enablesPackageManager: false },
  }),

  // ---- Go, Rust, Java
  {
    id: "go", language: "go",
    detect: { lockfiles: ["go.sum"], getReadyLockfiles: [], manifests: ["go.mod"], steering: [], precedence: { getReady: 0, cleanRound: 0 } },
    install: { online: goOnline, prefetch: goPrefetch, offline: readsDataDirectly, data: ["go/pkg/mod"], words: "Go modules", cleanRoundToday: "recipe", enablesPackageManager: false },
    hosts: { fetch: ["proxy.golang.org", "sum.golang.org", "go.dev"], redirectsTo: ["dl.google.com"], workerOnly: ["go.dev", "dl.google.com"] },
    tools: { versionFiles: ["go.mod"], chooser: "go", pinKeyFiles: [], storeEntries: ["go-toolchain"], imageVersions: ["1.26.12"] },
    tests: { paths: GO_TEST_PATHS, runners: [GO_TEST] },
  },
  {
    id: "cargo", language: "rust",
    detect: { lockfiles: ["Cargo.lock"], getReadyLockfiles: [], manifests: ["Cargo.toml"], steering: [".cargo/config.toml", ".cargo/config"], precedence: { getReady: 0, cleanRound: 0 } },
    install: { online: cargoOnline, prefetch: cargoPrefetch, offline: readsDataDirectly, data: ["cargo/registry/index", "cargo/registry/cache", "cargo/git/db"], words: "Rust crates", cleanRoundToday: "recipe", enablesPackageManager: false },
    hosts: { fetch: ["crates.io", "*.crates.io", "static.rust-lang.org"], redirectsTo: [], workerOnly: [] },
    tools: { versionFiles: ["rust-toolchain.toml", "rust-toolchain"], chooser: "rust", pinKeyFiles: ["rust-toolchain", "rust-toolchain.toml"], storeEntries: ["rust:1.75.0", "rust:1.85.1"], imageVersions: ["1.100.1"] },
    tests: { paths: RUST_TEST_PATHS, runners: [CARGO_TEST, NEXTEST] },
  },
  {
    id: "maven", language: "java",
    detect: { lockfiles: [], getReadyLockfiles: [], manifests: ["pom.xml"], steering: [".mvn/extensions.xml", ".mvn/maven.config", ".mvn/jvm.config", ".mvn/wrapper/maven-wrapper.properties"], precedence: { getReady: 0, cleanRound: 0 } },
    install: { online: mavenOnline, prefetch: mavenPrefetch, offline: readsDataDirectly, data: ["m2/repository"], words: "Maven artifacts", cleanRoundToday: "recipe", enablesPackageManager: false },
    hosts: { fetch: [...MAVEN_CENTRAL, "maven.pkg.github.com"], redirectsTo: [], workerOnly: [] },
    tools: { versionFiles: [...JAVA_FILES], chooser: "java", pinKeyFiles: [".sdkmanrc", ".java-version", ".tool-versions"], storeEntries: ["jdk:8", "jdk:11", "jdk:17", "distribution:maven"], imageVersions: ["21"] },
    tests: { paths: JVM_TEST_PATHS, runners: [MAVEN_SUREFIRE] },
  },
  {
    id: "gradle", language: "java",
    detect: { lockfiles: ["gradle.lockfile"], getReadyLockfiles: [], manifests: ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradle.properties"], steering: ["gradlew", "gradle/wrapper/gradle-wrapper.properties", "gradle/wrapper/gradle-wrapper.jar", "gradle/libs.versions.toml", "gradle/verification-metadata.xml"], precedence: { getReady: 1, cleanRound: 1 } },
    install: { online: gradleOnline, prefetch: gradlePrefetch, offline: readsDataDirectly, data: ["gradle/caches/modules-2"], words: "Gradle dependencies", cleanRoundToday: "recipe", enablesPackageManager: false },
    hosts: { fetch: ["services.gradle.org", "plugins.gradle.org", "api.foojay.io", "api.adoptium.net", ...MAVEN_CENTRAL], redirectsTo: ["downloads.gradle.org", "plugins-artifacts.gradle.org"], workerOnly: [] },
    tools: { versionFiles: [...JAVA_FILES], chooser: "java", pinKeyFiles: [".sdkmanrc", ".java-version", ".tool-versions"], storeEntries: ["jdk:8", "jdk:11", "jdk:17", "distribution:gradle"], imageVersions: ["21"] },
    tests: { paths: JVM_TEST_PATHS, runners: [GRADLE_TEST] },
  },

  // ---- Scan-only stacks: Get ready proposes an install line, the clean round has no recipe and no hosts are on the install's list.
  {
    id: "composer", language: "php",
    detect: { lockfiles: ["composer.lock"], getReadyLockfiles: [], manifests: ["composer.json"], steering: ["auth.json"], precedence: { getReady: 0, cleanRound: 0 } },
    install: { online: composerOnline, prefetch: composerPrefetch, offline: composerOffline, data: ["composer"], words: "PHP packages", cleanRoundToday: "recipe", enablesPackageManager: false },
    hosts: { fetch: ["repo.packagist.org"], redirectsTo: [], workerOnly: [] }, tools: PHP_TOOLS, tests: { paths: PHP_TEST_PATHS, runners: [PHPUNIT] },
  },
  {
    id: "bundler", language: "ruby",
    detect: { lockfiles: ["Gemfile.lock"], getReadyLockfiles: [], manifests: ["Gemfile"], steering: [".bundle/config"], precedence: { getReady: 0, cleanRound: 0 } },
    install: { online: bundlerOnline, prefetch: bundlerPrefetch, offline: bundlerOffline, data: ["bundler-gems"], words: "Ruby gems", cleanRoundToday: "recipe", enablesPackageManager: false },
    hosts: { fetch: ["rubygems.org", "*.rubygems.org"], redirectsTo: [], workerOnly: [] }, tools: RUBY_TOOLS, tests: { paths: RUBY_TEST_PATHS, runners: [MINITEST, RSPEC] },
  },
  {
    id: "dotnet", language: "dotnet",
    // A solution or project file at the folder's top. The clean round neither installs nor refuses it (it is not looked at). NuGet's package host and Microsoft's SDK download host (the tool store's .NET 8 and 9) are on the install's list.
    detect: { lockfiles: [], getReadyLockfiles: [], manifests: [], steering: [], precedence: { getReady: 0, cleanRound: undefined }, markers: { topLevelPatterns: [/\.(?:sln|slnx|csproj|fsproj)$/u] } },
    install: { online: dotnetOnline, data: [], words: "", cleanRoundToday: "ignored", enablesPackageManager: false },
    hosts: { fetch: ["api.nuget.org", "builds.dotnet.microsoft.com"], redirectsTo: [], workerOnly: [] }, tools: DOTNET_TOOLS, tests: { paths: DOTNET_TEST_PATHS, runners: [DOTNET_TEST] },
  },
];

/** A row by id. */
export function stackRowOf(id: StackRow["id"]): StackRow {
  const row = STACK_ROWS.find((candidate) => candidate.id === id);
  if (row === undefined) throw new Error(`no stack row ${id}`);
  return row;
}

/** "Works with limits" (design 3.2 completeness): what a row cannot do yet, in words, empty when it can do everything. T3 shows these at Get ready and on the Setup tab. */
export function limitsOf(row: StackRow): string[] {
  const limits: string[] = [];
  if (row.install.prefetch === undefined || row.install.offline === undefined) limits.push("checks run, but not on a clean copy");
  if (row.tests.runners.every((runner) => runner.report === undefined)) limits.push("no per-test report: proof per check");
  return limits;
}
