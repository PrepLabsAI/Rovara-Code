// The clean round's install recipes (today table 1: `worker/src/dependency-store.ts` `RECIPES`), copied as data. tests/unit/stacks-install.test.ts plans real checkouts with `planDependencies` and compares the plan's commands,
// data folders and lockfiles with these.
import type { Step } from "./types.js";

/** The sandbox's cache folder (`worker/src/home-cache.ts` `SANDBOX_CACHE_DIRECTORY`). A test asserts they are equal. */
export const SANDBOX_CACHE_FOLDER = ".agentx-cache";
/** The program a saved shell line is stored under, and the options in front of the line (`contracts/src/project-commands.ts`). A test asserts they are equal. */
export const SHELL_PROGRAM_NAME = "bash";
export const SHELL_OPTIONS: readonly string[] = ["-e", "-o", "pipefail", "-c"];

export const cacheFolder = (name: string): string => `${SANDBOX_CACHE_FOLDER}/${name}`;
const step = (executable: string, ...args: string[]): Step => ({ executable, args });

/**
 * The init script of a Gradle prefetch, as lines with no single quote (they go through `printf '%s\n' '<line>' ...` of one shell line): a task on every project that resolves every resolvable configuration. A test asserts the
 * script below equals `GRADLE_PREFETCH_SCRIPT`.
 */
export const GRADLE_RESOLVE_INIT_LINES: readonly string[] = [
  "allprojects { p ->",
  "  p.tasks.register(\"rovaraResolveAll\") {",
  "    doLast {",
  "      p.configurations.each { c ->",
  "        if (c.canBeResolved) {",
  "          try { c.resolve() } catch (Exception e) { println \"rovara: skipped ${c.name}: ${String.valueOf(e.message).readLines()[0]}\" }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}",
];
export const GRADLE_PREFETCH_LINE = [
  `init=$(mktemp) && printf '%s\\n' ${GRADLE_RESOLVE_INIT_LINES.map((line) => `'${line}'`).join(" ")} > "$init" && g=gradle && { [ ! -f ./gradlew ] || g='sh ./gradlew'; } && $g --no-daemon --console=plain --init-script "$init" rovaraResolveAll;`,
  `status=$?; if [ $status -eq 0 ]; then $g --no-daemon --console=plain --init-script "$init" testClasses || true; fi; rm -f "$init"; [ $status -eq 0 ]`,
].join(" ");

export const npmPrefetch = (pinned: boolean): readonly Step[] => [step("npm", pinned ? "ci" : "install", "--ignore-scripts", "--no-audit", "--no-fund")];
export const npmOffline = (): readonly Step[] => [step("npm", "ci", "--offline", "--no-audit", "--no-fund")];
export const yarn1Prefetch = (): readonly Step[] => [step("yarn", "install", "--frozen-lockfile", "--ignore-scripts", "--non-interactive", "--cache-folder", cacheFolder("yarn1"))];
export const yarn1Offline = (): readonly Step[] => [step("yarn", "install", "--frozen-lockfile", "--offline", "--non-interactive", "--cache-folder", cacheFolder("yarn1"))];
export const pnpmPrefetch = (): readonly Step[] => [step("pnpm", "fetch", "--store-dir", cacheFolder("pnpm-store"))];
export const pnpmOffline = (): readonly Step[] => [step("pnpm", "install", "--offline", "--frozen-lockfile", "--store-dir", cacheFolder("pnpm-store"))];
export const pipPrefetch = (): readonly Step[] => [step("python3", "-m", "pip", "download", "--disable-pip-version-check", "-r", "requirements.txt", "-d", cacheFolder("wheels"))];
export const pipOffline = (): readonly Step[] => [step("python3", "-m", "venv", ".venv"), step(".venv/bin/pip", "install", "--disable-pip-version-check", "--no-index", "--find-links", cacheFolder("wheels"), "-r", "requirements.txt")];
export const goPrefetch = (): readonly Step[] => [step("go", "mod", "download")];
export const cargoPrefetch = (pinned: boolean): readonly Step[] => [step("cargo", ...(pinned ? ["fetch", "--locked"] : ["fetch"]))];
export const mavenPrefetch = (): readonly Step[] => [step("mvn", "-B", "-q", "dependency:go-offline")];
export const gradlePrefetch = (): readonly Step[] => [step(SHELL_PROGRAM_NAME, ...SHELL_OPTIONS, GRADLE_PREFETCH_LINE)];
/** The project's own commands read the data directly (Go, cargo, Maven, Gradle): nothing is installed from the store. */
export const readsDataDirectly = (): readonly Step[] => [];

/** Files that name a tool version for a repository, hashed into the key (`dependency-store.ts` `PIN_FILES`). A test asserts the union of the rows' `pinKeyFiles` is this list. */
export const PIN_KEY_FILES: readonly string[] = [".nvmrc", ".node-version", ".python-version", ".tool-versions", "rust-toolchain", "rust-toolchain.toml", ".sdkmanrc", ".java-version", "runtime.txt"];

/** Lockfiles of stacks the clean round has no recipe for, in the order it looks (`dependency-store.ts` `UNSUPPORTED_LOCKS`). */
export const REFUSED_LOCKFILES: readonly string[] = ["uv.lock", "poetry.lock", "Pipfile.lock", "composer.lock", "Gemfile.lock", "bun.lockb", "bun.lock"];
