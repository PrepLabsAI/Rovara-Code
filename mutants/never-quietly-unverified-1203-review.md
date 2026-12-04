# never-quietly-unverified-1203 senior review mutants

STATUS: RUN 2026-12-04. Each applied singly, tests run with `--maxWorkers=1` (never-quietly-unverified, core-proof-pull-request-body, mark-ready-round2, contract/workflow-messages, rd2b1-checks-read), file restored. 8 of 8 killed (MB, MD, MH survived the builder's tests and were killed by tests added in this commit).

| # | Location | Mutation | Result |
|---|---|---|---|
| MA | broker proof/agent-rerun.ts `nothingRanOf` | always false (the "Not verified" decision never fires) | killed |
| MB | broker proof/agent-rerun.ts `ranNoChecks` | `!== "verified"` to `=== "none"` (a failed rerun counts as checks ran) | killed (new test) |
| MC | worker verification/checks.ts `planChecks` | `readiness.length > 0` dropped (an empty list stays `project`) | killed |
| MD | broker build-step/check-results.ts `reviewOnlyMarks` | source test inverted | killed (new test) |
| ME | broker build-step/check-results.ts `rerunStatusOf` | `timed_out` recorded as PASS | killed |
| MF | broker merge/merge.ts `ownChecksPassed` | a partly passed rerun counts as Rovara's own checks passed | killed (new test) |
| MG | broker task-view/checks.ts notes | the "Not verified" headline dropped | killed |
| MH | broker proof/workflow-pull-request-body.ts | a failed or partly passed rerun printed without the warning | killed (new test) |
