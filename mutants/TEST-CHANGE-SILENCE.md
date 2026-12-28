# TEST-CHANGE-SILENCE mutants (branch m2/op-fix-testanswer-1227)

Each mutant applied singly (a contracts mutant after `tsc -b packages/contracts`), then `tests/unit/plan-checked-test-changes.test.ts`, `-flow.test.ts` and `test-change-answer-words.test.ts` (--maxWorkers=2), then restored. 30 of 30 killed
(K5 and G8 survived the first run and were killed after one more assertion each).

| # | Location | Mutation | Killed by |
|---|---|---|---|
| G1 | build-step/test-change-gate.ts criticAfterAnswers | silence never makes the review one that gave no answer | "no answer is not a finding about the code ..." |
| G2 | criticAfterAnswers | silence leaves the status as it was (a pass) | same |
| G3 | criticAfterAnswers | no `RESPONSE_MISSING` reason on the silent review | same, "silence is asked again by itself ..." |
| G4 | recordAfterAnswers | the open changes are not kept | "a no keeps its change open ...", "the review asked again ..." |
| G5 | recordAfterAnswers | a change that cannot be accepted is not kept | "a change that cannot be accepted stays on the record ..." |
| G6 | criticAfterAnswers | silence beside a real finding also turns the review into "no answer" | "silence beside a real finding ..." |
| G7 | recordAfterAnswers | a yes does not close its change | "with two changes asked, a yes for one is kept ..." |
| G8 | sameChange | the kind of change is not compared | "an earlier acceptance of an update ... never closes ... its removal" |
| C1 | test-change-check.ts applyReviewerAnswers | silence is a yes | "no answer is no finding ...", flow "no answer is not a finding ..." |
| C2 | applyReviewerAnswers | silence is a no (a finding about the code) | same |
| C3 | answersIn | a no that names only its test is not read | "reads a no ...", "says every answer in plain words ..." |
| C4 | plainFinding | the marker is kept in the stored text | "says every answer in plain words ...", flow "a no reads as a plain sentence ..." |
| C5 | settleReviewFindings | a yes about a change that can never be accepted stays beside our refusal | "never allows a skip with no stated reason ..." |
| C6 | readReviewerAnswers | a test with no answer reads as a yes | "no answer, an answer for another test ... is silence" |
| C7 | readReviewerAnswers | a no is never read | "reads a no ...", "a no is a blocking finding ..." |
| C8 | reviewerQuestion | the reviewer is not told that every test needs an answer | "asks one yes-or-no question per change ..." |
| C9 | settleReviewFindings | a bare no stays as the reviewer's own (non-blocking) line | "says every answer in plain words ..." |
| R1 | build-step/results.ts recordReviewed | the reviews are recorded on the record from before the answers | flow "no answer is not a finding ..." (the stop does not name the test) |
| K1 | contracts/test-changes.ts readTestChangeAnswer | backticks and quotes around the test are kept | "reads the marker, the test and the reason ...", "reads an answer the way a model writes it" |
| K2 | testChangeAnswerWords | the older build's stand-in reason is said as an ordinary no | "says a record an older build kept for silence ..." |
| K3 | plainFindingText | the "Not fixed from the last review round" lead is not kept | "changes only the answers ..." |
| K4 | typed-stop-words.ts reviewStopOf | the security review's missing answer names the test too | "the stop for a review that gave no answer names the changed test ..." |
| K5 | reviewStopOf | any failure reason carries the test | same (params assertion) |
| K6 | task-workflow-node.ts submitWorkflowReview | the stop is built without the open changes | flow "no answer is not a finding ..." |
| K7 | openReviewFindings | the owner's list shows the stored marker | "the findings the owner accepts or sends back" |
| B1 | task-view/blocked-why.ts | the page's blocking finding shows the marker | flow "a no reads as a plain sentence ...", "a record an older build stored ..." |
| B2 | task-view/checks.ts | the review row's finding shows the marker | "the task's review row, its blocking findings and its notes" |
| B3 | task-view/checks.ts | the review row's note shows the marker | same |
| B4 | proof/workflow-pull-request-body.ts | the pull request's notes show the marker | "the pull request description's notes" |
