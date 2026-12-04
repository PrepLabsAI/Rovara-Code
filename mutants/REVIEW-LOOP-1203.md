# REVIEW-LOOP-1203 mutants (branch m2/review-loop-1203)

STATUS: RUN 2026-12-03. Each mutation applied singly to the working tree; for a change under `packages/contracts` the build was refreshed with `tsc -b` before the run (the tests read the built contracts), then the file was restored. Selected tests: `tests/contract/review-loop-blocking-1203.test.ts`, `tests/contract/review-context-1203.test.ts`, `tests/unit/review-loop-flow-1203.test.ts`.

The first mutation pass ran M1 to M6 without rebuilding the contracts, so they all survived for that reason only (the mutant never reached the tests). Those six were run again with the rebuild; the results below are from that run.

| # | Location | Mutation | Result (failing tests) |
|---|---|---|---|
| M1 | packages/contracts/src/task-workflow.ts `findingBlocks` | remove the line that makes `blocking: false` a note | killed (10: the blocking filter, notes-only passes, a blocking finding goes back, and more) |
| M2 | task-workflow.ts `findingBlocks` | drop the HIGH exception (a HIGH finding may be a note) | killed (1: "a HIGH finding is never a note") |
| M3 | packages/contracts/src/review-output.ts `parseWorkflowReviewerResponse` | status from the old rule (introduced and not advisory), ignoring `blocking` | killed (3: notes-only review, security note, worker notes-only answer) |
| M4 | review-output.ts | a finding not fixed no longer stands again as a blocking finding | killed (3: not fixed blocks, skipped number, worker round two report) |
| M5 | packages/contracts/src/task-workflow-node.ts `recordWorkflowVerification` | keep the old `earlierReview` instead of capturing the replaced code's blocking findings | killed (1: remembers the blocking findings) |
| M6 | task-workflow.ts `findingBlocks` | a security finding marked advisory no longer blocks | killed (1: the blocking filter) |
| M7 | packages/worker/src/verification/review.ts | leave the request and check summary out of the reviewer prompt | killed (1: prompt includes the request and capped output) |
| M8 | packages/broker/src/core/build-step/start.ts | do not send `workflowReviewContext` | killed (3) |

The maxRounds hold is pinned by "the third round with a blocking finding blocks the step instead of going back" (program `review` step, `onFindings: { backTo: "build", maxRounds: 3 }`); no mutant was run on `nextProgramStep`, which this lane does not change.

## Senior review follow-up (2026-12-04)

Fixes on top of fa8204352: a security reviewer's finding is never a note (`findingBlocks`); round one's blocking findings are carried past code that was replaced before its review finished (checks failed, or a role's review had no answer) instead of being dropped; the worker asks for and keeps `blocking` only when the broker sent `workflowReviewContext` (an older broker's strict report schema refuses the flag). Each mutation applied singly, contracts rebuilt, `review-loop-blocking-1203.test.ts` run, file restored and touched:

| # | Location | Mutation | Result |
|---|---|---|---|
| X1 | task-workflow.ts `findingBlocks` | a security finding marked `blocking: false` is a note | killed |
| X2 | review-output.ts `readEarlierVerdicts` | a skipped number reads as fixed | killed |
| X3 | review-output.ts | a `not_fixed` verdict no longer re-raises the finding | killed |
| X4 | task-workflow-node.ts `earlierReviewAfter` | unanswered roles' earlier findings dropped | killed |
| X5 | review-output.ts `readFindings` | `notes: false` keeps the flag | killed |
| X6 | review-output.ts `readAnswerParts` | a malformed `earlier` part accepted | killed |
