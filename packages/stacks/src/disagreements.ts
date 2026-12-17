// Every place today's tables and install paths already disagree with each other, found while filling the rows (step T1), and the answer the stack table chose. T1 changes no behaviour, so where the old code disagrees
// the table KEEPS BOTH answers as separate fields (named in `kept`) and the later step that switches a reader (T2a-T2d) decides; `tableChose` says what the table does until then. tests/unit/stacks-disagreements.test.ts
// proves each claim here by running the real code, one test per id, so a row of this list cannot go stale unnoticed.

export interface Disagreement {
  readonly id: string;
  /** The tables or install paths that disagree (design section 3.1 numbering: 1 clean-round recipes, 2 Get ready detectors, 3 second detector, 4 tool versions, 5 hosts, 6 test output and layout). */
  readonly between: string;
  readonly what: string;
  /** The answer the table gives, and where it keeps the other. */
  readonly tableChose: string;
  /** How the claim is proved. */
  readonly proof: "ran the real code" | "read the source";
}

export const DISAGREEMENTS: readonly Disagreement[] = [
  {
    id: "node-lock-order", between: "table 2 (Get ready) vs table 1 (clean round)",
    what: "A repository with both pnpm-lock.yaml and yarn.lock: Get ready picks pnpm (scan order npm, pnpm, yarn, bun), the clean round picks yarn1 (recipe order npm, yarn1, pnpm).",
    tableChose: "Both orders are kept as `detect.precedence.getReady` and `detect.precedence.cleanRound`; each reader keeps its own until T2a/T2b decide one.", proof: "ran the real code",
  },
  {
    id: "bun-lock-with-package-lock", between: "table 2 vs table 1",
    what: "package-lock.json and bun.lock together: Get ready installs with npm (first lockfile in its order); the clean round refuses the whole repository because bun.lock is on its refusal list, which it checks before choosing.",
    tableChose: "The bun row has `cleanRoundToday: \"refused\"` and its own lockfiles; the refusal list order is kept (REFUSED_LOCKFILES).", proof: "ran the real code",
  },
  {
    id: "get-ready-installs-what-clean-round-refuses", between: "table 2 vs table 1",
    what: "Get ready proposes install lines for bun and Yarn Berry; the clean round refuses both (and does not look at .NET at all), so their checks read couldn't-run on a clean copy. (Composer and Bundler had the same gap until 16 Dec, P4: both have clean-round recipes now.)",
    tableChose: "Each of those rows has an `online` line and no `prefetch`/`offline`; `cleanRoundToday` says \"refused\" (\"ignored\" for .NET); `limitsOf` reports \"checks run, but not on a clean copy\". T5 makes them complete.", proof: "ran the real code",
  },
  {
    id: "npm-shrinkwrap", between: "table 2 vs table 1",
    what: "A repository with npm-shrinkwrap.json and no package-lock.json: the clean round pins it and runs `npm ci`; Get ready does not read it and proposes `npm install`.",
    tableChose: "`detect.lockfiles` (clean round) has npm-shrinkwrap.json; `detect.getReadyLockfiles` does not.", proof: "ran the real code",
  },
  {
    id: "pipfile", between: "table 2 vs table 1",
    what: "A Pipfile alone: Get ready proposes nothing and says so; the clean round neither installs nor refuses it (only Pipfile.lock is refused), so checks run with no dependencies.",
    tableChose: "The pipenv row has `online` empty and refuses on `Pipfile.lock` only; the manifest alone is recorded as not looked at.", proof: "ran the real code",
  },
  {
    id: "manifest-only-unsupported", between: "table 1 (UNSUPPORTED_LOCKS)",
    what: "The refusal list names lockfiles only. A pyproject.toml with no `[project]` table (one with it is installed with uv), a Pipfile or a .NET project with no lockfile are not refused: the clean round installs nothing and the checks run without their dependencies. (composer.json and a Gemfile are planned since 16 Dec, P4.)",
    tableChose: "Recorded in `cleanRoundToday` (\"ignored\" for .NET) and in `limitsOf`; not changed.", proof: "ran the real code",
  },
  {
    id: "no-host-for-composer-dotnet", between: "table 2 vs table 5 (allowed hosts)",
    what: "Get ready proposed `composer install` and `dotnet restore` with no Packagist or NuGet host on the install's allow list. CLOSED 16 Dec (P4, owner decision): repo.packagist.org and api.nuget.org (and Microsoft's SDK download host for the tool store) are on the list and named by their rows. Composer's own `dist` addresses are api.github.com zipballs, which stay closed, so the line is `composer install --prefer-source --no-interaction`.",
    tableChose: "The composer and dotnet rows name the hosts; the host-coverage tests hold both directions.", proof: "ran the real code",
  },
  {
    id: "seventh-hosts-copy", between: "table 5 (proof-wrappers.ts OFFICIAL_HOSTS)",
    what: "`worker/src/proof-wrappers.ts` keeps a private list of the Gradle and Maven distribution hosts, apart from `default-allow-domains.ts` and the tool manifest.",
    tableChose: "Equal to the gradle and maven rows' distribution hosts today (asserted); T2b makes the wrapper read the table.", proof: "ran the real code",
  },
  {
    id: "pin-files-vs-version-files", between: "table 1 (PIN_FILES in the key) vs table 4 (chooser files)",
    what: "The dependency key hashes `runtime.txt`, which no chooser reads, and leaves out `mise.toml` and `.mise.toml`, which the Python and Java choosers read: a changed mise pin selects another tool but keeps the same store entry.",
    tableChose: "`tools.versionFiles` (what selects) and `tools.pinKeyFiles` (what keys) are separate fields, copied as they are.", proof: "ran the real code",
  },
  {
    id: "proof-home-links-two-data-folders", between: "table 1 (RECIPES.data) vs proof-tools.ts DEPENDENCY_DATA",
    what: "The store keeps eight kinds of dependency data, but a clean proof home links only cargo's registry and Gradle's modules-2; the other kinds reach the round by the store's own copy into `.agentx-cache`.",
    tableChose: "`install.data` is the store's list (RECIPES.data); the two linked kinds are asserted against `prepareProofHome`.", proof: "ran the real code",
  },
  {
    id: "two-test-path-lists", between: "table 6 (contracts isTestPath vs COMPILED_TEST_PATH)",
    what: "`FooTests.cs`, `FooSpec.scala`, `FooTests.swift` and files under `Tests/` or `androidTest/` are not test paths to `isTestPath` (so `changedTestFiles` never sees them), but are to `COMPILED_TEST_PATH` (read only by the missing-new-code rule).",
    tableChose: "Each `TestPathRule` carries `lists`, so both lists read back exactly; T2d merges them (and makes C#, Swift and Scala visible).", proof: "ran the real code",
  },
  {
    id: "runners-without-rows", between: "table 6 (contracts/test-command.ts vs the 11 runner rows)",
    what: "`isTestRunnerCommand` recognises mocha, tox, nox, ctest, `python -m unittest`, `node --test`, package-manager scripts, `make test` and `rake test` as test runs; the design's eleven runner rows model none of them.",
    tableChose: "Listed in RUNNERS_WITHOUT_ROWS; not given rows in T1.", proof: "ran the real code",
  },
  {
    id: "two-summary-readers", between: "table 6 (tests-ran.ts showsTestsRan vs testsRanCountOf)",
    what: "`showsTestsRan` accepts bun's `5 pass` as tests ran but `testsRanCountOf` gives no count for it; a clean Gradle run prints no summary line, so neither reads it; nextest's summary is read by neither.",
    tableChose: "A runner row's `fallback.summary` holds the wording `showsTestsRan` reads; the gradle and nextest rows have none that matches a passing run.", proof: "ran the real code",
  },
  {
    id: "task-prepare-corepack-step", between: "install paths: task prepare vs Get ready vs clean round",
    what: "Task prepare puts a corepack step in front of any pnpm or yarn install line; Get ready's own line has none. (Closed for the clean round, 14 Dec: its pnpm recipe runs pnpm through corepack itself, because the worker image has no `pnpm` command; yarn1 uses the image's own yarn.)",
    tableChose: "`install.enablesPackageManager` is true for pnpm, yarn1 and yarn-berry (task prepare's step); the clean round's pnpm lines carry their own corepack call (`PNPM_PREFETCH_LINE`, `PNPM_INSTALL_LINE`).", proof: "ran the real code",
  },
  {
    id: "python-interpreter", between: "table 2 vs table 1",
    what: "Get ready makes the virtual environment with `python3.12` (or `python3.11` when the project's files rule 3.12 out); the clean round's pip recipe uses the bare `python3`.",
    tableChose: "Both lines are kept (`install.online` and `install.offline`).", proof: "ran the real code",
  },
  {
    id: "gradle-nine", between: "table 2 vs table 1",
    what: "A Gradle build with no wrapper that names Gradle 9: Get ready runs `gradle9`; the clean round's prefetch runs the image's `gradle` (8.14).",
    tableChose: "Both are kept (`install.online` and `install.prefetch`).", proof: "ran the real code",
  },
  {
    id: "maven-wrapper", between: "table 2 vs table 1",
    what: "A Maven build with a complete wrapper: Get ready runs `./mvnw -B test-compile`; the clean round's prefetch always runs `mvn -B -q dependency:go-offline` and never the wrapper.",
    tableChose: "Both are kept.", proof: "ran the real code",
  },
  {
    id: "private-registry-installs", between: "install paths: task prepare vs Get ready",
    what: "A task's private-registry install (`private-install-formats.ts`: `mvn dependency:go-offline` with a token settings file, `uv sync --frozen --no-build`, a two-index `pip download`) is a third set of install lines, picked by the company's registry settings, not by the repository's files.",
    tableChose: "Not a table field in T1: it is chosen by registry holdings the row cannot know. Named so T2 does not assume two install paths.", proof: "read the source",
  },
  {
    id: "env-detect-node-manager", between: "table 3 (env-detect/node.ts) vs table 2",
    what: "The second detector guesses the package manager for a seed command by pnpm-lock.yaml, then yarn.lock, then npm (it never reads package-lock.json, packageManager or bun), so a repository with package-lock.json and pnpm-lock.yaml seeds with pnpm while Get ready installs with npm.",
    tableChose: "Not modelled: T4 merges the detectors and the merged one reads the rows' precedence.", proof: "ran the real code",
  },
];
