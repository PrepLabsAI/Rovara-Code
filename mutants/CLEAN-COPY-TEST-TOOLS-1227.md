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
