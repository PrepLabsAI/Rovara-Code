# never-quietly-unverified-1203 follow-up mutants (rerun Check, reviewers, parallel parts)

STATUS: RUN 2026-12-04. Each applied singly, tests run with `--maxWorkers=1` (the files named), file restored. 13 of 13 killed (MJ survived the first version of the test, which matched the title only, and was killed once the test pinned the Check's own "Rovara's test run" section).

| # | Location | Mutation | Result |
|---|---|---|---|
| MI | contracts rovara-check.ts `rovaraCheckOf` | the failed or partly failed rerun branch dropped (a failed rerun reads Ready) | killed |
| MJ | contracts rovara-check.ts | the Check's text leaves out the "Rovara's test run" section | killed (test tightened) |
| MK | broker merge/summary-check.ts `agentRerunFieldOf` | the earlier-candidate guard inverted | killed |
| ML | broker merge/summary-check.ts `agentRerunFieldOf` | the rerun never reaches the Check | killed |
| MM | broker build-step/start.ts `reviewRerunOf` | the reviewers get no rerun | killed |
| MN | broker build-step/start.ts `reviewRerunOf` | every rerun status sent as PASS | killed |
| MO | worker verification/review.ts `rerunNote` | a failing rerun is told to the reviewers as passing | killed (workflow-review) |
| MP | worker verification/review.ts `rerunNote` | the "evidence against the change" sentence dropped | killed (workflow-review) |
| MQ | worker verification/recorder.ts `adopt` | takes nothing | killed |
| MR | worker verification/part-recorder.ts `recordPart.finish` | never adopts the part's commands | killed |
| MS | worker verification/part-recorder.ts `cdTarget` | a cd into the part's copy never mapped | killed |
| MT | worker run-task.ts `runOnePart` | a part never finishes its recording | killed (source pin) |
| MU | worker run-task.ts `runOnePart` | a part session carries no recording extension | killed (source pin) |

The run-task wiring (MT, MU) is pinned in the source by `never-unverified-followups.test.ts`: a real parallel-parts run needs a model, and no existing test drives one.
