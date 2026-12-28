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
