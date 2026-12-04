# PLAN-CHECKED-TEST-CHANGES mutants (branch m2/plan-checked-test-changes-1203)

Each mutant applied singly, then `tests/unit/plan-checked-test-changes.test.ts`, `-flow.test.ts` and `-build.test.ts` (--maxWorkers=2), then restored. 26 of 26 killed. (First runs of M5, M15 and M24 were a bad mutation or a weak test: M5 survived and got two added `sameTest` cases; M15 and M24 had a syntax error in the mutant and were re-run correctly.)

| # | Location | Mutation | Killed by |
|---|---|---|---|
| M1 | core/proof/test-change-check.ts sameTest | drop the 3-character minimum | "is not the same test ..." |
| M2 | sameTest | prefix match only | "is the same test ..." |
| M3 | sameTest | suffix match only | "is the same test ...", "finds the first entry ..." |
| M4 | startsWithPart | no boundary at the cut | "is not the same test ..." |
| M5 | endsWithPart | no boundary at the cut | "is not the same test ..." (after adding two cases) |
| M6 | kindCovers | every kind covers every kind | "covers the kind it names ..." |
| M7 | kindCovers | a removal no longer covers an update | same |
| M8 | kindCovers | an update also covers a removal | same |
| M9 | kindCovers | a removal covers a skip | same |
| M10 | decideTestChanges | the builder turn is given every time | "never gives a second turn ..." |
| M11 | decideTestChanges | never a builder turn | "gives an unplanned delete the coder's one extra turn ..." |
| M12 | decideTestChanges | the plan's list is used with no approved plan | "judges a Quick change ..." |
| M13 | decideTestChanges | a skip with no stated reason is asked, not blocked | "never allows a skip with no stated reason ..." |
| M14 | decideTestChanges | a planned skip is not put to the reviewer | "asks the reviewer about a skip ..." |
| M15 | decideTestChanges | an earlier acceptance is never kept | "does not ask again ..." |
| M16 | decideTestChanges | an accepted change is asked again | same |
| M17 | applyReviewerAnswers | a no is accepted | "a no blocks ...", "no answer at all blocks ..." |
| M18 | observedTestChanges | any test file with additions is an update | "reads a deleted, skipped, changed and moved test file ..." |
| M19 | observedTestChanges | a net loss with additions is a removal | same |
| M20 | observedTestChanges | skips ignored | same |
| M21 | observedTestChanges | test ids gone from the new report ignored | same |
| M22 | recordOfStep | the turn can be taken back | "keeps the turn for the whole task ..." |
| M23 | build-step/test-change-gate.ts | the request basis is never used | "judges against the request ..." |
| M24 | test-change-gate.ts | the coder's stated reasons ignored | "gives an unplanned delete one extra turn, then asks the reviewer ..." |
| M25 | applyTestChangeAnswers | a passing review is not turned into findings by a no | "a no turns a passing review into one with a blocking finding ..." |
| M26 | applyTestChangeAnswers | a review with only an accepted yes stays blocked | "a yes the reviewer forgot to mark advisory ..." |

## Senior review mutants (on 71d6b7d1b)

| # | Location | Mutation | Killed by |
|---|---|---|---|
| R1 | build-step/test-change-gate.ts builtTestChanges | a record with a pending turn counts as already judged for the same digest (the pre-fix code) | "asks the reviewer when the coder answers its extra turn with a reason only ..." (new) |
| R2 | readReviewerAnswers | a yes beats a no for the same test | "a no blocks ..." |
| R3 | decideTestChanges | a skip with no stated reason is asked | "never allows a skip with no stated reason ..." |
| R4 | settleReviewFindings | a no the reviewer marked advisory stays advisory | existing |
| R5 | hasAccepted | an acceptance ignores the kind of change | "an accepted update of a test file never excuses a removal of a test in it" (new; survived before) |
| R6 | applyTestChangeAnswers | any reviewer role answers, not only the code review | existing |
| R7 | settleReviewFindings | no answer blocks only for skips | existing (3) |
| R8 | decideTestChanges | Quick trusts the plan's list | existing (2) |
| R9 | settleReviewFindings | a no keeps the reviewer's `blocking: false` (review-loop PR #1850 note flag) | "a no the reviewer marked as a note ... still blocks" (new) |
