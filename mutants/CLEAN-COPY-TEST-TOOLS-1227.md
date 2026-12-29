# CLEAN-COPY-TEST-TOOLS-1227: mutants on the new lines

Tests: `tests/unit/worker-runner-missing-1227.test.ts`, `tests/unit/worker-dependency-test-tools-1227.test.ts`, `tests/unit/worker-clean-copy-runner-missing-1227.test.ts`. Each mutant was applied alone, the three files run, the source restored.

| Location | Mutant | Result |
|---|---|---|
| verification/runner-missing.ts `missingRunnerOf` | lines that are not the runner's own start-up error are allowed (closed whole-output rule removed) | killed (3 tests: real failure beside the same words on the new side, on the original side, and the unit cases) |
| verification/runner-missing.ts | the runner need not be one of the command's own words | killed (1) |
| verification/runner-missing.ts | exit 126 and 127 are read here too | killed (1) |
| verification/runner-missing.ts `tailOf` | the kept tail is not redacted | killed (2) |
| verification/test-proof.ts `runOnOriginal` | a missing runner on the original code is not turned into "did not run" | killed (1: it would read as a failure there) |
| verification/clean-build-proof.ts | the missing-runner words are never made | killed (2) |
| verification/build-test-proof-run.ts `sayCleanProof` | the words never reach the proof's clean re-run note | killed (1) |
| dependency-store.ts `planOf` | the declaring files (tox.ini, requirements files) are left out of the key's files | killed (2) |
| dependency-store.ts `entryScope` | a requirements file with non-plain lines does not make the entry commit-scoped | killed (1) |
| dependency-store.ts `planOf` | the tool steps are left out of the key | SURVIVES: the steps are a pure function of the declaring files, which are already in the key, so within one code version the key is identical. The line only keeps an entry made by an older or newer step builder from being read as holding the tools; no single-version test can see it. |

## Second pass (the independent review's NO-GO): mutants on the new lines

Each applied alone, the named tests run (`--maxWorkers=2`), the source restored by the script (`git diff` checked afterwards). The five survivors of the first pass are rows M13 to M17.

| # | Location | Mutant | Result |
|---|---|---|---|
| M1 | fails-without-change.ts `guardedTest` | a per-test credit is not confirmed by BH | killed (proof/fails-without-change tests) |
| M2 | `guardedTest` | no BH counts as a credit | killed |
| M3 | `buildGuarded` | the guard also applies when no code file changed | killed |
| M4 | `guardedCheck` | the whole-check credit is not confirmed by BH | SURVIVED first, killed after the check-level test was added |
| M5 | `isBuildFile` | requirements files are not build files | SURVIVED first (the mutant was wrong), killed after it removed the real clause |
| M6 | test-proof.ts `sortedAsTest` | tox `-r` targets are not build files | killed |
| M7 | proof-round.ts `recordToolsOf` | the symmetry check throws in one direction only | SURVIVED first (flow assertion too weak), killed after the strong two-direction cases (original-only and candidate-only failures) |
| M8 | dependency-store.ts `storedDependencies` | an entry whose prefetch had a failed tool is a hit | killed |
| M9 | dependency-test-tools.ts | the tool step has no `-c` constraints | killed |
| M10 | `toolArguments` | `--group dev` is asked for | killed (first-pass survivor) |
| M11 | `PIP_LOCAL_LINE` | an `@` address is not local | killed |
| M12 | `readRegular` | the regular-file check is removed | killed (first-pass survivor) |
| M13 | proof-round.ts `noteTools` | the failed-install note is not kept | killed (first-pass survivor) |
| M14 | clean-build-proof.ts `runnerMissingWords` | the install reason is dropped from the missing-runner note | killed (first-pass survivor) |
| M15 | runner-missing.ts `missingRunnerOf` | the filler of another runner's form is accepted | killed (first-pass survivor) |
| M16 | `tailOf` | the scratch path is not replaced by `<workspace>` | killed |
| M17 | `testToolsNote` | the note names tools that failed | killed |
| M19 | proof-round.ts `installPlans` | the offline step's words replace the prefetch's real reason | SURVIVED first, killed after case M (prefetch reason) was added |

Not mutated: the per-tool fallback loop (its calls are pinned one by one in the fake-uv test, so a removed loop changes the logged calls).

## Third pass (the recheck's NO-GO): mutants on the new lines

Each applied alone, the named tests run (`--maxWorkers=2`), the source restored by the script.

| # | Location | Mutant | Result |
|---|---|---|---|
| M20 | proof-round.ts `toolsDifference` | a failed step that no declared tool names is ignored | killed (flow I2 and the unit cases) |
| M21 | `toolsDifference` | a tool only one side declares is compared too | killed (flow I3, I4) |
| M22 | fails-without-change.ts `toolsUnequal` | always false (no-code change with differing declared tools still credits) | killed |
| M23 | test-proof.ts `changedTestFiles` | `toolsChanged` never computed | killed |
| M24 | dependency-store.ts `localHit` | a flagged entry is a local hit for ever (no one-hour limit) | killed |
| M25 | `localHit` | a flagged entry is never a local hit | killed |
| M26 | dependency-test-tools.ts `PIP_LOCAL_LINE` | option lines (`-...`) are not local | killed |
| M27 | `PIP_LOCAL_LINE` | `://` anywhere is not local | killed |
| M28 | proof-round.ts `installPlans` | the prefetch's report (not the offline step) decides that a tool failed | killed (flow M2) |
| M29 | `toolKey` | the repository is left out of the key | killed |
| M30 | clean-build-proof.ts `withBuildFilesNote` | the "build files alone" note is never said | killed (flow P) |
| M31 | `declaredToolsFingerprint` | the dev group table's own text is not compared | SURVIVED first (the plain group specs were enough in the test), killed after a marker entry was added |
| M32 | `declaredToolsFingerprint` | the test extras table's own text is not compared | killed |

## Fourth pass (the second recheck's NO-GO): the installed-names design

The declared-tools fingerprint (`declaredToolsFingerprint`, `toolsChanged`, `toolsUnequal`, `declaredToolsChanged`) and the block-rule `PIP_LOCAL_LINE` are gone, so mutants M22, M23, M26, M27, M31 and M32 no longer have code to apply to (their cases are now the unit and flow tests of the installed lists and of the allow-list). The survivor "a revision that cannot be read counts as the same" has no code left; its replacement is "a list that cannot be read counts as the same" (N2, N16, N17, N19). Each mutant below applied alone, the named test files run (`--maxWorkers=2`), the source restored by the script.

| # | Location | Mutant | Result |
|---|---|---|---|
| N1 | fails-without-change.ts `toolsLack` | never lacks | killed |
| N2 | `toolsLack` | an unreadable list credits | killed |
| N3 | `guardedCheck` | the guard run's credit reads B's list | killed (the runtime-dependency case) |
| N4 | `guardedTest` | the same, per test | killed |
| N5 | `headBuildAsBase` | BH in B's place keeps B's list | killed |
| N6 | installed-names.ts `installedNamesOf` | the project's own editable install is counted | killed |
| N7 | `normalisedName` | names are not lower-cased | killed |
| N8 | `combinedNames` | one unreadable list is ignored | killed |
| N9 | dependency-test-tools.ts `sharedRequirementLine` | `--hash=` entries are not taken out of a line | killed |
| N10 | `INDEX_OPTION` | credentials (`@`) allowed in an index address | killed |
| N11 | `sharedRequirementLine` | the environment marker is not checked | killed |
| N12 | proof-round.ts `refetchWanted` | not limited to once per entry in the round | killed (flow V2) |
| N13 | `buildSide` | never fetched again | killed (flow V) |
| N14 | clean-build-proof.ts `withBuildFilesNote` | not tied to the check that passed | killed (new unit file) |
| N15 | `withBuildFilesNote` | said with no guard run (any passing run counts) | killed (new unit file; first-pass survivor) |
| N16 | test-proof.ts `installedOf` | a list that cannot be had reads as absent | killed |
| N17 | `installedFactsOf` | the change "could not have altered the packages" always | killed |
| N18 | dependency-store.ts `discardFlaggedDependencies` | a flagged entry is kept | killed |
| N19 | proof-round.ts `installedOn` | a list command that failed is read from its output | killed (flow W) |
| N20 | test-proof.ts `addHeadBuild` | the guard run's list is not stored | killed |

## Fifth pass (the fourth recheck's NO-GO): the guard run's own scope, repository-tied names, versions, the allow-list

Four mutants of the fourth pass survived the recheck (no list for pip, no list for Poetry, a timed-out list read, a BH with an unreadable list read with B's): tests are added and the mutants are N22, N23, N24, N25 below. The flow tests of the nested cases (NB, NP, NR) run the offline steps with ONLY the side's own entry (no folder of wheels behind it), because a folder of wheels in the sandbox hid the missing package; with it, N21 survived.

| # | Location | Mutant | Result |
|---|---|---|---|
| N19 | proof-round.ts `installedOn` | a list command that failed is read from its output | killed (flow W) |
| N21 | proof-round.ts `guardScopes` | the guard run is planned with the original commit | killed (flow NB, NP, NR) |
| N22 | dependency-store.ts `FREEZE_SCRIPTS` | pip lists nothing | killed (plan test, flow NB) |
| N23 | `FREEZE_SCRIPTS` | Poetry lists nothing | killed (plan test) |
| N24 | `installedOn` | a timed-out list is read | killed (flow W2) |
| N25 | fails-without-change.ts `headBuildAsBase` | BH in B's place with an unreadable list reads B's | killed (runTestProof test in old-code-sides-p1) |
| N26 | test-proof.ts `installedFactsOf` | versions are never compared | killed (X2 unit and flow) |
| N27 | installed-names.ts `inRepository` | names are not tied to the repository | killed |
| N28 | dependency-test-tools.ts `sharedRequirementLine` | archive names are allowed | killed |
| N29 | `sharedRequirementsText` | line-breaking and control characters are allowed | killed |
| N30 | dependency-store.ts `UV_LIST` | uv lists the interpreter it finds, not the project's `.venv` | killed (plan test) |
| N31 | `guardScopes` | the scope is the original commit's alone | killed (flow NB, NP, NR) |
| N32 | `planOf` | the Python scope is ignored | killed (plan test, flow) |
| N33 | `planOf` | the scope is used for every stack | SURVIVED first (the plan test used a stack with no commit scope), killed after the test used Bundler |

## Sixth pass (the fifth recheck's NO-GO): drift, dependency lists by name

`compareVersions` and the versions in the lists are gone. When only code files changed, two readable lists are not compared (`onlyCode`); `reqs`/`deps`/`dependencies`/`constraints` `.txt`/`.in` files and `*requirements*.in` are build files by name. Two mutants survived the recheck (the guard scope of the candidate's commit alone, a bare carriage return in the allow-list): tests added.

| # | Location | Mutant | Result |
|---|---|---|---|
| N34 | test-proof.ts `installedFactsOf` | `onlyCode` never set | killed (flow DV, DN; unit; runTestProof) |
| N35 | proof-round.ts `guardScopes` | the scope is the candidate's commit alone | killed (flow NB: three entries in the store, not two) |
| N36 | dependency-test-tools.ts `lineBreaking` | a bare carriage return is allowed | SURVIVED first (only a carriage return inside a comment was tested, where the comment swallows it), killed after bare `\r` at the start, the end and between two requirements was tested |
| N37 | fails-without-change.ts `REQUIREMENTS_FILE` | the dependency lists by name are not build files | killed (isBuildFile test, flow NQ, X2) |
| N38 | test-proof.ts `ONLY_CODE_FILE` | every changed file counts as code | killed (runTestProof: a `.cfg` file keeps the comparison) |
| N39 | fails-without-change.ts `toolsLack` | `onlyCode` credits an unreadable list | killed |
| N40 | proof-round.ts `recordToolsOf` | a tool that failed on one side only is not refused | killed (flow V3, V2) |

## DR5 (reviewer): the code-only rule turned around

`ONLY_CODE_FILE` listed the code kinds, so a fix that also touched a `.json`, `.yaml`, `.tsx`, `.png` or shell file compared the names and a drift lost an honest credit. Now a changed file is code unless it can declare packages: no extension, `.txt .in .pip .req .cfg .toml .ini .lock`, a package or archive (`.whl .egg .gz .tgz .zip .tar`), or a conda environment file (`environment*.yml`, `conda*.yaml`). The build files (`setup.py`, `noxfile.py`, `Pipfile`, `pyproject.toml`, `requirements*.txt`, `tox.ini`, ...) are taken out of the sources by `isBuildFile` and one changed is `buildChanged`, never `onlyCode`. `environment.yml` is no build file and ends in `.yml`, so it has its own pattern (`CONDA_ENVIRONMENT_FILE`).

| # | Location | Mutant | Result |
|---|---|---|---|
| D1 | test-proof.ts `onlyCodeChanged` | `every` repository to `some` (the surviving mutant of the last review) | killed (two-repository unit test) |
| D2 | `onlyCodeChanged` | `every` source to `some` | killed |
| D3 | `onlyCodeChanged` | a conda environment file counts as code | killed |
| D4 | `ONLY_CODE_FILE` | archives and wheels count as code | killed |
| D5 | `ONLY_CODE_FILE` | `.txt` counts as code | killed |
| D6 | `ONLY_CODE_FILE` | a file with no extension counts as code | killed |
| D7 | `ONLY_CODE_FILE` | the old list of code kinds back | killed (flow DR5: json, yaml, tsx, png, sh) |

## Review of f92c2d264: the harmless kinds are named

`ONLY_CODE_FILE` listed the unsafe extensions, so a package list with any other extension (`-r requirements.dev`, `-r tools.list` in `requirements-test.txt`) was read as code and a missing tool was credited. `HARMLESS_FILE` names the harmless kinds instead; everything else, and a file with no extension, is compared. `Dockerfile` and `LICENSE` are harmless by exact name. D4 to D7 above are about the old constant. Run against `tests/unit/proof/only-code-changed-1228.test.ts`.

| # | Location | Mutant | Result |
|---|---|---|---|
| E1 | `onlyCodeChanged` | `every` repository to `some` | killed |
| E2 | `onlyCodeChanged` | `every` source to `some` | killed |
| E3 | `onlyCodeChanged` | a conda environment file counts as harmless | killed |
| E4 | `HARMLESS_FILE` | any lower-case extension is harmless | killed |
| E5 | `HARMLESS_FILE` | `.list` is harmless | killed |
| E6 | `HARMLESS_FILE` | the extension is not tied to the end of the path | killed |
| E7 | `HARMLESS_FILE` | `Dockerfile` and `LICENSE` match as the end of a longer name | killed |
| E8 | `HARMLESS_FILE` | `Dockerfile` and `LICENSE` are compared | killed |
| E9 | `onlyCodeChanged` | a changed build file is ignored | killed |
| E10 | `HARMLESS_FILE` | JSON and YAML are compared | killed |
