# never-quietly-unverified-1203 mutants (branch m2/never-quietly-unverified-1203)

STATUS: RUN 2026-12-03. Each mutation applied singly to the file named, the tests below run with `--maxWorkers=1`, then the file restored (checked by `git diff`). 7 of 7 killed. Contracts were not mutated (they run from `dist`),
so every mutation is in the worker, the broker, or the scan, which the tests load from source.

| # | Location | Mutation | Test that fails | Result |
|---|---|---|---|---|
| M1 | packages/worker/src/verification/checks.ts (`planChecks`, the fallback condition) | `readiness.length > 0` to `readiness.length >= 0` (an empty list of selected checks stays `project`, so the builder's own tests are never reran) | never-quietly-unverified "the worker reruns the builder's own tests whenever no check is selected" (both cases) | killed |
| M2 | packages/broker/src/core/build-step/start.ts | `findTests` is always false (the builder is never told to find and run tests) | journey 14 "the builder of a task with no selected check is told to find and run the repository's tests" | killed |
| M3 | packages/broker/src/core/build-step/check-results.ts (`reviewOnlyMarks`, called by results.ts) | the rerun is never recorded (`agentRerun` always undefined) | journey 14 "a task with no selected check is checked by rerunning the test the builder found and ran" | killed |
| M4 | packages/broker/src/core/build-step/check-results.ts (`agentRerunOf`) | a failed or timed out rerun is recorded as PASS | never-quietly-unverified "keeps each command with how its rerun ended" | killed |
| M5 | packages/broker/src/core/playbook/check-coverage.ts | a detector's check no longer counts as something Rovara can run (warn although checks exist) | never-quietly-unverified "a saved check, or a detector's check in any repository ..." | killed |
| M6 | packages/broker/src/core/playbook/check-coverage.ts | a repository that could not be read (or read in part) no longer leaves the answer open (warn on a guess) | never-quietly-unverified "says nothing about running when it could not tell" and playbook-core "a repository it could not read ..." | killed |
| M7 | packages/broker/src/core/build-step/prompts.ts | `FIND_TESTS_NOTE` drops "write tests for your change" (the no-tests case is no longer asked for) | never-quietly-unverified "asks for the repository's own tests, then for tests of its own change ..." | killed |

M3 was first run on the inline form in results.ts and run again, killed by the same test, on `reviewOnlyMarks` after the complexity ratchet moved the logic there.
