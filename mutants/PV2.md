# PV2 mutants (branch m2/op-pv2-1223)

STATUS: RUN 2026-12-23. Each mutation applied singly, then `npx vitest run --maxWorkers=4 <test file>` (contracts rebuilt with `tsc -b packages/contracts` for the contracts mutants), then reverted. 17 of 17 killed. M13 survived on the first run (no test had an already-OPEN pull request in the sweep); the test "already OPEN at the recorded head" was added and it is killed.

| # | Location | Mutation | Test that fails | Result |
|---|---|---|---|---|
| M1 | packages/broker/src/core/task-flow/re-prepare.ts | drop `resumeAt` from the re-prepare payload | task-flow-parked-volumes "the preparation made again is pinned to the recorded base ..." | killed |
| M2 | re-prepare.ts | drop `prepare.resumeAt.v1` from `requires` | task-flow-parked-volumes "an older worker (no prepare.resumeAt.v1) with this broker is refused with the plain words ..." | killed |
| M3 | re-prepare.ts | start the re-prepare with no recorded head (base only) | task-flow-parked-volumes "is never started without one recorded pull request head and tree ..." | killed |
| M4 | packages/broker/src/core/task-flow/parked-volumes.ts | release a task whose head tree is not known | task-flow-parked-volumes "a task whose one pull request head tree is not known ... is never released" | killed |
| M5 | packages/worker/src/prepare.ts (assertTreeAt) | never refuse a tree other than the recorded head tree | worker-resume-at-pull-request "fails the preparation, never resuming at the base, ..." | killed |
| M6 | prepare.ts (checkoutHeadsAfterClone) | ignore the resume (workspace left at the base) | worker-resume-at-pull-request: head tree / saved-env clone / failure tests | killed |
| M7 | prepare.ts (assertResumedAt) | reuse a finished workspace without checking it is on the head | worker-resume-at-pull-request "a finished workspace is reused ... only while it holds the head and its tree" | killed |
| M8 | packages/broker/src/core/pr-feedback/recovery.ts | re-prepare time counts toward the 12-minute deadline again (`rePrepareWaitMs` = 0) | pr-feedback-re-prepare-deadline: 3 tests | killed |
| M9 | recovery.ts | no cap on the re-prepare allowance (unbounded) | pr-feedback-re-prepare-deadline "stays bounded ..." | killed |
| M10 | recovery.ts | any preparation (not only one made again) stops the clock | pr-feedback-re-prepare-deadline "any other wait still counts ..." | killed |
| M11 | packages/broker/src/aws/sessions.ts | deleter name back to one per workspace (generation 1 always) | session-manager "a second release ... starts its own deletion under a new name" + "a Close after a release ..." | killed |
| M12 | packages/broker/src/services/merge-tracking.ts (confirmOpen) | confirm open at any head | merge-tracking-confirmed-open "open at another head (someone pushed): stays UNKNOWN" | killed |
| M13 | merge-tracking.ts (confirmOpen) | call the fact for any state but closed/merged | merge-tracking-confirmed-open "already OPEN at the recorded head ..." (added after it survived) | killed after fix |
| M14 | packages/contracts/src/task-workflow-node.ts (confirmWorkflowPullRequestOpen) | accept another head | workflow-pull-request-confirmed-open "is refused for another head, ..." | killed |
| M15 | task-workflow-node.ts | accept a pull request that is not UNKNOWN (OPEN, CLOSED, MERGED) | same test | killed |
| M16 | task-workflow-node.ts | the fact bumps the revision | workflow-pull-request-confirmed-open "makes that pull request OPEN and moves nothing else" | killed |
| M17 | packages/contracts/src/protocol.ts (resumeAtIssues) | never refuse a misplaced `resumeAt` | task-flow-parked-volumes "the payload's resume field is refused by the strict contract ..." | killed |
| M18 | packages/broker/src/core/stale-wait/published-work.ts (publishedWorkCheck) | never exclude a task OPEN only by the confirm fact (`confirmedOpenOnly && false`) | stale-wait "a confirmed task gets no 'closes tomorrow' notice ..." + "even with its volume released ..."; merge-tracking-confirmed-open "open at the recorded head ..." | killed (review, 2026-12-23) |
| M19 | packages/broker/src/core/task-flow/stage-machine.ts (workspaceGate) | a released workspace with no recorded head waits silently (no block) | re-prepare-no-head "a step on a released workspace with no recorded pull request head ..." | killed (review, 2026-12-23) |
