// Get ready's install lines (today table 2: `environment/src/scan/{node,python,java,go,other}.ts`), as pure functions of the facts a detector reads. Each function is the line ONE row proposes when it is the row chosen; which row
// is chosen is `detect.ts`. Every line here is copied from the detector it names, and tests/unit/stacks-install.test.ts runs the real detectors over the same repositories and compares.
import type { OnlineInput } from "./types.js";

const has = (input: OnlineInput, path: string): boolean => input.paths.includes(path);

// ---- Node (scan/node.ts `nodeManagerOf`)

/** `packageManager` as the scan reads it: `<manager>@<major>.`. */
const DECLARED = /^(npm|pnpm|yarn|bun)@(\d{1,3})\./u;
const declaredOf = (input: OnlineInput): { name: string; major: number } | undefined => {
  const match = typeof input.packageManager === "string" ? DECLARED.exec(input.packageManager) : null;
  return match === null ? undefined : { name: match[1]!, major: Number(match[2]) };
};
/** `corepack <manager>` when package.json declares that same manager (the line then runs the version the file pins), else the plain program. */
const throughOf = (input: OnlineInput, manager: "pnpm" | "yarn"): string => (declaredOf(input)?.name === manager ? `corepack ${manager}` : manager);

/** Yarn Berry (2 and later): declared at major 2 or more, a `.yarnrc.yml`, or a lockfile with a `__metadata:` block. Declared Yarn at another major than 1 counts only when it is the manager chosen. */
export function isYarnBerry(input: OnlineInput): boolean {
  const declared = declaredOf(input);
  const major = declared?.name === "yarn" ? declared.major : 1;
  return major >= 2 || has(input, ".yarnrc.yml") || (has(input, "yarn.lock") && /^__metadata:/mu.test(input.yarnLock ?? ""));
}

export const npmOnline = (input: OnlineInput): readonly string[] => [has(input, "package-lock.json") ? "npm ci" : "npm install"];
export const pnpmOnline = (input: OnlineInput): readonly string[] => [`${throughOf(input, "pnpm")} install --frozen-lockfile`];
export const yarn1Online = (input: OnlineInput): readonly string[] => [`${throughOf(input, "yarn")} install --frozen-lockfile`];
export const yarnBerryOnline = (input: OnlineInput): readonly string[] => [`${throughOf(input, "yarn")} install --immutable`];
export const bunOnline = (): readonly string[] => ["bun install --frozen-lockfile"];

// ---- Python (scan/python.ts `pythonInstall`, `venvInterpreter`, `pipfileOnly`)

/** `requires-python` bounds that leave 3.12 out and keep 3.11 (`<3.12`, `<=3.11`, `==3.11`, `~=3.11.0`). */
const NEEDS_311 = /^\s*requires-python\s*=\s*["'][^"'\n]{0,80}?(?:<\s*3\.12(?![\d.]*[1-9])|<=\s*3\.11(?!\d)|==\s*3\.11(?!\d)|~=\s*3\.11\.\d)/mu;
/** The image's own Python 3.12, unless the project's files rule it out and name 3.11. */
export const venvInterpreterOf = (input: OnlineInput): "python3.11" | "python3.12" => (/^\s*3\.11(?!\d)/u.test(input.pythonVersion ?? "") || NEEDS_311.test(input.pyproject ?? "") ? "python3.11" : "python3.12");
const PROJECT_TABLE = /^\[(?:project|tool\.poetry)\]/mu;

export const uvOnline = (): readonly string[] => ["uv sync"];
export const poetryOnline = (): readonly string[] => ["poetry install"];
/** requirements.txt first (and requirements-dev.txt after it), else the project itself when pyproject.toml has a `[project]` or `[tool.poetry]` table. */
export function pipOnline(input: OnlineInput): readonly string[] {
  const venv = `${venvInterpreterOf(input)} -m venv .venv`;
  if (has(input, "requirements.txt")) return [`${venv} && .venv/bin/pip install -r requirements.txt`, ...(has(input, "requirements-dev.txt") ? [".venv/bin/pip install -r requirements-dev.txt"] : [])];
  return PROJECT_TABLE.test(input.pyproject ?? "") ? [`${venv} && .venv/bin/pip install -e .`] : [];
}
/** pipenv is not in the image: Get ready proposes nothing and says so. */
export const pipenvOnline = (): readonly string[] => [];

// ---- Java (scan/java.ts)

const mavenWrapperComplete = (paths: readonly string[]): boolean => paths.includes("mvnw") && paths.includes(".mvn/wrapper/maven-wrapper.properties");
const gradleWrapperComplete = (paths: readonly string[]): boolean => paths.includes("gradlew") && paths.includes("gradle/wrapper/gradle-wrapper.properties") && paths.includes("gradle/wrapper/gradle-wrapper.jar");
/** A build that names Gradle 9 (a version, or the Android Gradle plugin 9) runs on the image's `gradle9`; every other build without a wrapper on `gradle` (8.14). */
export const GRADLE_9_NEEDED = /\bgradle(?:[ \t]{0,5}version)?[ \t-]{0,5}(?:=|:|-)?[ \t]{0,5}["']?9\.\d|\bgradleVersion[ \t]{0,5}=[ \t]{0,5}["']9\.|com\.android\.(?:application|library)["'`)]{0,3}[ \t]{1,5}version[ \t(]{1,5}["']9\.|^[ \t]*agp[ \t]*=[ \t]*["']9\./imu;
export const gradleExecutableOf = (input: OnlineInput): "./gradlew" | "gradle9" | "gradle" => (gradleWrapperComplete(input.paths) ? "./gradlew" : GRADLE_9_NEEDED.test(input.gradleText ?? "") ? "gradle9" : "gradle");

export const mavenOnline = (input: OnlineInput): readonly string[] => [`${mavenWrapperComplete(input.paths) ? "./mvnw" : "mvn"} -B test-compile`];
export const gradleOnline = (input: OnlineInput): readonly string[] => [`${gradleExecutableOf(input)} --console=plain testClasses`];

// ---- Go, Rust, Ruby, PHP, .NET (scan/go.ts, scan/other.ts)

/** A go.work workspace builds each `use` directory's pattern; a vendored module (vendor/modules.txt) downloads nothing; else `go mod download` and a build of every package. */
export function goOnline(input: OnlineInput): readonly string[] {
  if (has(input, "go.work")) return [`go build ${(input.goWorkPatterns ?? []).join(" ")}`];
  return [...(has(input, "vendor/modules.txt") ? [] : ["go mod download"]), "go build ./..."];
}
export const cargoOnline = (): readonly string[] => ["cargo fetch"];
// Bundler: the image's gem folder is read-only for the user a task runs as, so the gems go to the project's own `vendor/bundle` (`.bundle/config`, which every later `bundle exec` reads).
export const bundlerOnline = (): readonly string[] => ["bundle config set --local path vendor/bundle && bundle install"];
// Composer: `--prefer-source` (the git repository of each package, from github.com): Packagist's dist addresses are api.github.com zipballs, which the default allow list keeps closed, and Composer does not fall back to the source on its own without a TTY.
export const composerOnline = (): readonly string[] => ["composer install --prefer-source --no-interaction"];
export const dotnetOnline = (): readonly string[] => ["dotnet restore"];
