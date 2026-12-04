# QUEUE-FOLLOWUPS-1204 mutants (branch m2/queue-followups-1204)

STATUS: RUN 2026-12-04. Each mutant applied singly (the source edited, the one named vitest file run, the source put back by copying the saved file over it), then the tree checked clean. 11 of 11 valid mutants killed; one more did not compile and is not counted.

## Fix 1: the queue sweep pages through every person (`task-queue-read.ts`, `task-queue.ts`), test `tests/unit/task-flow-queue-sweep-paging.test.ts`

| # | Location | Mutation | Test that fails | Result |
|---|---|---|---|---|
| M1 | task-queue-read.ts `queuedPeoplePages` | `cursor = page.cursor;` -> `cursor = undefined;` (first page only, the old behaviour) | "450 people waiting: capacity freed for the 430th ..." (page sizes `[200]`, not `[200, 200, 50]`) and "capacity freed for people on every page ..." (person 206 still waiting) | killed |
| M2 | `queuedPeoplePages` | yield `page.people.slice(1)` (the first person of every page is skipped) | first run: only the page-size assertion; after the freed places were moved to the first and last person of every page (indices 0, 199, 200, 399, 400): "capacity freed for people on every page ..." (person 1 still waiting) | killed (only after an added case) |
| M3 | task-queue-read.ts | `QUEUE_SWEEP_PEOPLE_MAX = 200` -> `1000` | "450 people ..." (one page of 450) and "a page holds at most 200 markers ..." | killed |
| M4 | `queuedPeoplePages` | the last page (the one with no cursor) is dropped | "450 people ..." (`[200, 200]`) and "capacity freed for people on every page ..." (person 406 still waiting) | killed |
| M5 | task-queue.ts `sweepQueues` | read only the first page of `queuedPeoplePages` | "450 people ..." (the 430th's task still waiting after the sweep) and "capacity freed ..." | killed |

M5 is the behavioural kill (the sweep itself, with the page helper correct); M1 to M4 are killed by the helper's page sizes and by the sweep.

## Fix 2: the task view carries the lowered limit (`reads.ts`, `task-view.ts`, `task-queue-read.ts`), test `tests/unit/task-flow-queue-recheck.test.ts`

| # | Location | Mutation | Test that fails | Result |
|---|---|---|---|---|
| M6 | core-host/app/task-view.ts | drop `limitLoweredWhileQueued: view.limitLoweredWhileQueued` (the served view loses it) | "the task view carries Code's two sentences ..." | killed |
| M7 | core/task-flow/reads.ts `queueFieldsOf` | the field is never added (`undefined === undefined` guard replaced by `true`) | same test | killed |
| M8 | reads.ts | `cardWords` made from the page sentence | same test | killed |
| M9 | task-queue-read.ts `dollars` | `toFixed(2)` -> `toFixed(1)` | 4 tests in the file (the sentence reads "$6.3") | killed |
| M9b | reads.ts | a syntax-breaking edit | did not compile, not counted | invalid |

## Fix 3: who can decide (`host-approval.ts`), test `tests/unit/core-host-setup-host-approval.test.ts`

The rule is the row `project.addresses.change`: a company owner or admin, or the project's administrator (`addressesChangeAllows`). There is no task owner in it (an address ask belongs to a project's setup run, not to a task), so the sentence names the two groups the rule names.

| # | Location | Mutation | Test that fails | Result |
|---|---|---|---|---|
| M10 | `SETUP_HOST_NEEDS_ADMIN` | back to "only a company owner or admin can allow or refuse it" | "names a company owner or admin and the project's administrator, and the rule lets exactly those decide" | killed |
| M11 | `SETUP_HOST_NEEDS_ADMIN` | "or any project member" in place of the project's administrator | same test | killed |

Note: M6 to M11 were run while a batch of other test files ran in another process; the batch was run again afterwards for any file that failed.

## Review round (2026-12-04, on top of 83043c2a5)

| # | Location | Mutation | Test that fails | Result |
|---|---|---|---|---|
| R1 | task-queue-read.ts `queuedPeoplePages` | the repeated-cursor stop removed | "a store that hands back the same cursor ends the walk ..." | killed |
| R2 | task-queue.ts `sweepQueues` | `except` person: `continue` -> `break` (the rest of the page is skipped) | survived every queue file first; killed by the added "the on-finish sweep skips only the person already pumped ..." | killed (only after an added case) |
| R3 | task-queue-read.ts `listQueuedPeople` | the cursor is not passed to the store (first page every time) | the three paging tests (the repeated-cursor stop ends the walk, so it no longer loops) | killed |
| R4 | core-host/app/task-view.ts | `limitLoweredWhileQueued` served without `revealMoney` (the PR's original) | "the task view carries Code's two sentences ..." (a viewer's view has no lowered limit) | killed |

## Money visibility and the sweep cap (2026-12-04, on top of 2ccc51c8c)

The stop reason ("the project's limit is now $X per task, below the $Y estimate you queued with") and the timeline line ("The limit changed to $X ...") now carry no amounts for a reader who may not see the task's money (the view's `revealMoney`; the timeline asks `taskMoneyVisible`, unknown reads as no). A sweep walks at most 25 pages (`QUEUE_SWEEP_PAGES_MAX`, 5,000 people), saves the store's cursor where it stopped, and the next sweep resumes there; a saved cursor the store rejects is dropped.

| # | Location | Mutation | Test that fails | Result |
|---|---|---|---|---|
| S1 | task-queue.ts `sweepQueues` | the cap is never reached (`false && ...`) | "a sweep capped at one page saves where it stopped ..." and "a sweep that is not capped ..." | killed |
| S2 | `sweepQueues` | the cursor is never saved | same two | killed |
| S3 | `sweepQueues` | the saved cursor is ignored (always the first page) | "a sweep capped at one page ..." | killed |
| S4 | `sweepQueues` | cap off by one (`>` for `>=`) | same two | killed |
| S5 | `sweepQueues` | a cursor the store rejects is not dropped | "a sweep that is not capped ... a saved place the store no longer accepts is dropped" | killed |
| S6 | core-host/app/task-view.ts | the stop reason served with amounts to every reader | "a reader who may not see the task's money gets the stop reason without the two amounts ..." | killed |
| S7 | aws/core-task-rule-routes.ts `coreTimeline` | the timeline line with amounts to every reader | "says the limit changed, in the plain line ..." | killed |
| S8 | task-queue-read.ts `queueStoppedWithoutAmounts` | any other reason with an amount passes unchanged | "the amount-free stop reason ..." | killed |
| S9 | `queueStoppedWithoutAmounts` | the known sentence is not recognised | the two reason tests | killed |

9 of 9 killed. Not covered: the Slack thread and ticket notices for a stopped queued task (`queueStoppedThreadWords`, `TICKET_QUEUE_STOPPED_PREFIX`) post one message to a shared channel or ticket and still name the amounts; they have no per-reader view to apply `revealMoney` to (reported as a gap).
