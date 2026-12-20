// ONE PROOF PATH, step T1 (design: briefs one-plan-1210/ONE-PROOF-PATH-DESIGN-1213.md, section 3): the stack table. One row per ecosystem, as pure data and pure functions. This package imports nothing (not even
// @agentx/contracts, which T2b will generate its allow list from), so every reader can depend on it. T1 only RECORDS what the six tables and three install paths do today; nothing reads it yet, and the golden tests
// (tests/unit/stacks-*.test.ts) prove each row equals the code it was copied from.

export type StackId =
  | "npm" | "yarn1" | "yarn-berry" | "pnpm" | "bun"
  | "pip" | "uv" | "poetry" | "pyproject" | "pipenv"
  | "go" | "cargo" | "maven" | "gradle" | "composer" | "bundler" | "dotnet";

export type StackLanguage = "node" | "python" | "go" | "rust" | "java" | "php" | "ruby" | "dotnet";

/** A program and its arguments, as a command is stored (no shell). */
export interface Step { readonly executable: string; readonly args: readonly string[] }

/** The facts Get ready's detectors read from a repository's top folder to pick one install line. Everything is optional: a missing fact is "the file is not there". */
export interface OnlineInput {
  /** The repository's file paths (the top folder's are read). */
  readonly paths: readonly string[];
  /** package.json `packageManager`, when it declares one. */
  readonly packageManager?: string;
  /** The text of yarn.lock (a Yarn Berry lockfile starts with a `__metadata:` block). */
  readonly yarnLock?: string;
  /** The text of pyproject.toml and of .python-version (they choose the interpreter a virtual environment is made with). */
  readonly pyproject?: string;
  readonly pythonVersion?: string;
  /** Go: a workspace's build patterns (`./api/...`), one for each `use` directory of go.work. */
  readonly goWorkPatterns?: readonly string[];
  /** The text of a Gradle build's own files (build, settings and catalog), read for the Gradle major the build asks for. */
  readonly gradleText?: string;
}

/** One check for a lockfile or manifest that a detector found, with what Get ready would run for it. */
export interface InstallRow {
  /**
   * Get ready and task prepare (today table 2, `environment/scan/*`): the install command LINES for what the repository has, in order, or none when Get ready proposes nothing for this stack. A line is parsed
   * exactly as the scan parses it (`parseCommandLine`), so a line with `&&` is one shell line.
   */
  readonly online: (input: OnlineInput) => readonly string[];
  /** The clean round's prefetch (network on, clean checkout only; today table 1 `RECIPES.prefetch`). Absent: no recipe. `pinned`: a lockfile pinned the entry. */
  readonly prefetch?: (pinned: boolean) => readonly Step[];
  /** The clean round's install from the store (network off; today `RECIPES.install`). An empty list means the project's own commands read the data directly (Go, cargo, Maven, Gradle). Absent: no recipe. */
  readonly offline?: (pinned: boolean) => readonly Step[];
  /** The folders of `.agentx-cache` the store keeps and the round gets back (today `RECIPES.data`), relative to that folder, `/`-separated. */
  readonly data: readonly string[];
  /** The words the notes use for this row's packages (today `RECIPES.words`); empty for a row with no recipe. */
  readonly words: string;
  /** What the clean round does with this stack TODAY: a recipe, a refusal ("cannot install in a clean proof round yet"), or nothing at all (the stack is not looked at). T2a decides what the table changes. */
  readonly cleanRoundToday: "recipe" | "refused" | "ignored";
  /** Task prepare puts a corepack step in front of this row's install line (today `detected-install.ts` `NEEDS_COREPACK`). */
  readonly enablesPackageManager: boolean;
}

export interface DetectRow {
  /** Lockfiles in the order a clean round reads them: the first found pins the entry. */
  readonly lockfiles: readonly string[];
  /** The lockfiles Get ready's detector reads (`scan/node.ts` `LOCKS`, `scan/python.ts`): they differ from the clean round's today (it also reads `npm-shrinkwrap.json`; Get ready reads bun's lockfiles and the clean round only refuses them). */
  readonly getReadyLockfiles: readonly string[];
  /** The manifests the install falls back to when there is no lockfile; hashed into the key. */
  readonly manifests: readonly string[];
  /** Agent-written files besides these that steer what a prefetch fetches or runs; hashed into the key. */
  readonly steering: readonly string[];
  /** package.json `packageManager` that names this manager (Corepack). */
  readonly packageManagerField?: RegExp;
  /**
   * What tells this row from a sibling that shares its lockfile name or manifest, and how it ranks when a repository has several of them. `getReady` and `cleanRound` are today's two different orders (a lower number wins);
   * `undefined`: that reader never chooses this row.
   */
  readonly precedence: { readonly getReady: number | undefined; readonly cleanRound: number | undefined };
  /** Extra markers: files (a Yarn Berry `.yarnrc.yml`), a text the lockfile contains, file-name patterns at the folder's top (.NET projects). */
  readonly markers?: { readonly files?: readonly string[]; readonly lockText?: RegExp; readonly topLevelPatterns?: readonly RegExp[] };
}

export type ChooserId = "node" | "java" | "python" | "rust" | "go" | "php" | "ruby" | "dotnet";

export interface ToolsRow {
  /** The files the tool chooser (`runtime-select.ts`) reads to pick the version; empty when there is no chooser. */
  readonly versionFiles: readonly string[];
  readonly chooser: ChooserId | undefined;
  /** The files hashed into the dependency key as version pins (`dependency-store.ts` `PIN_FILES`), per stack. They differ from `versionFiles` today (see the disagreement list). */
  readonly pinKeyFiles: readonly string[];
  /** The tool store's entries this stack can need: `<tool>:<version>` for the manifest's lines, `distribution:gradle`, `distribution:maven`, `go-toolchain` for the releases installed by version. */
  readonly storeEntries: readonly string[];
  /** The versions the worker image carries (not in the store). */
  readonly imageVersions: readonly string[];
}

export interface HostsRow {
  /** Hosts a build tool of this stack fetches from or looks up on. */
  readonly fetch: readonly string[];
  /** Hosts the fetch hosts redirect to (named on purpose: the `downloads.gradle.org` class). */
  readonly redirectsTo: readonly string[];
  /** Hosts on the install's list for the WORKER only (the sandbox deny list refuses them). */
  readonly workerOnly: readonly string[];
}

/** A test-path rule and which of today's lists holds it. */
export interface TestPathRule {
  readonly pattern: RegExp;
  /** `shared`: contracts `isTestPath`. `compiled`: worker `COMPILED_TEST_PATH`. */
  readonly lists: readonly ("shared" | "compiled")[];
}

export type RunnerId = "pytest" | "vitest" | "jest" | "node-test" | "go-test" | "gradle-test" | "maven-surefire" | "cargo-test" | "nextest" | "dotnet-test" | "phpunit" | "rspec" | "minitest";
export type ReportReaderId = "junit" | "vitest-json" | "jest-json" | "gotest-json" | "libtest-json" | "trx" | "rspec-json" | "records-folder";

/** A command as a runner row reads and rewrites it. */
export interface CommandLike { readonly executable: string; readonly args: readonly string[]; readonly env?: Readonly<Record<string, string>> }
/** The files of one side's own checkout, read by path. */
export interface SideFiles { read(path: string): Promise<string | undefined> }

export interface ReportRow {
  /** How Rovara gets a report in the clean round (design 2.2): an environment variable, arguments, the folder the tool always writes, or the tool's own JSON on stdout. */
  readonly how: "env" | "args" | "default_folder" | "stdout_json";
  /** The command with the flag added (`nonceDir` is the fresh folder the report lands in). A folder or stdout report leaves the command as it is. */
  readonly apply: (command: CommandLike, nonceDir: string) => CommandLike;
  readonly read: ReportReaderId;
  /** The one file the flag makes the runner write, named inside `nonceDir`. Absent: every report file in `nonceDir` is read (dotnet writes one `.trx` per test project), or the report is a folder or stdout (`how`). */
  readonly file?: string;
  /**
   * Whether Rovara's flag may be added to THIS command (P2). False when the command already names its own report (a customer's `--junitxml`, `--reporter=json`, `--results-directory`), when the flag would not reach the runner (an npm
   * script that is not just the runner), or when the runner cannot take it yet. The command then runs exactly as it is, and the pack says why there is no Rovara report. Absent: always.
   */
  readonly allows?: (command: CommandLike, side: SideFiles) => Promise<boolean>;
  /**
   * Files Rovara writes into `nonceDir` before the flagged run, by name (a reporter of Rovara's own that the flag loads: node:test's, which names each test's file). Only for a flag run (`how` `env` or `args`). A file that cannot be
   * written means the flag is not added: the command runs exactly as it is, with no report.
   */
  readonly files?: Readonly<Record<string, string>>;
}

export interface FallbackWords {
  /** The runner's summary line when tests ran and passed (the wording a check's output is read by when there is no report). */
  readonly summary: readonly RegExp[];
  /** Messages that say a name is missing, one capture each (today `MISSING_NAME`, `MISSING_MODULE`). */
  readonly missingName: readonly RegExp[];
  /** Messages that say the code could not be loaded or compiled (today `LOAD_FAILURE`). */
  readonly loadFailure: readonly RegExp[];
  /** Messages that say an assertion failed (today `ASSERTION_FAILURE`). */
  readonly assertion: readonly RegExp[];
}

export interface RunnerRow {
  readonly id: RunnerId;
  /** Whether a command runs this runner directly (the broad reading of `isTestRunnerCommand` for this one program). */
  readonly matches: (command: CommandLike, side: SideFiles) => Promise<boolean>;
  /** Undefined: no structured report yet; the check is judged by its exit code and fallback words. */
  readonly report: ReportRow | undefined;
  readonly fallback: FallbackWords;
}

export interface TestsRow {
  readonly paths: readonly TestPathRule[];
  readonly runners: readonly RunnerRow[];
}

export interface StackRow {
  readonly id: StackId;
  readonly language: StackLanguage;
  readonly detect: DetectRow;
  readonly install: InstallRow;
  readonly hosts: HostsRow;
  readonly tools: ToolsRow;
  readonly tests: TestsRow;
}
