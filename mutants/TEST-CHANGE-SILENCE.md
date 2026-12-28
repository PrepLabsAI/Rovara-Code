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


## Round 2 (the fix of the independent review: B1 to B4, old records, the exit, notes-only, plain words)

Each mutant applied singly (a contracts mutant after `tsc -b packages/contracts`), then these suites (--maxWorkers=2): `plan-checked-test-changes`, `plan-checked-test-changes-flow`, `test-change-answer-words`, `test-change-answer-reading`,
`worker-review-questions`, `second-review-plan`, `core-host-lessons`, `core-proof-pr-check-verdict`; then restored. 46 mutants applied, 44 killed, 2 survive as equivalent (R15, W5), reasons below. (The first run left 12 alive; each was killed by a test added
for it, except those two.)

| # | Location | Mutation | Killed by |
|---|---|---|---|
| N1 | gate criticAfterAnswers | the exit at the third run is gone (a gated model only) | flow "after a person's own Retry is silent too ..." |
| N2 | criticAfterAnswers | a gated (notes-only) model's silence is not a note | flow "a code review by a model that is not rated ..." |
| N3 | criticAfterAnswers | silence beside nothing is not a review that gave no answer | flow "the first run, and Rovara's own retry ..." |
| N4 | criticAfterAnswers | the exit comes at the second run | same (the automatic retry must stay silent first) |
| N5 | task-workflow-node codeReviewRound | the automatic retry and a person's retry are swapped | flow rounds |
| N6 | gate rebuiltTestChanges | a skip with no reason is not put back as unacceptable | flow "a refusal in this build's words ..." |
| N7 | rebuiltTestChanges | a finding a person accepted is put back | flow "nothing is put back for a finding the person accepted" |
| N8 | rebuiltTestChanges | a record for other code is rebuilt | flow "a record made for other code is not rebuilt ..." |
| R1 | test-change-check verdictAt | a no is never read | reading "a no keeps blocking ..." and others |
| R2 | verdictAt | a yes with no reason counts | reading "a number past the list, or with no reason ..." |
| R3 | verdictAt | a yes that is not sole counts | reading "by name, a yes covers the listed name exactly ..." |
| R4 | readPiece | the number is never read | reading "a yes by number accepts that change and no other" |
| R5 | readPiece | a number may point at a change that can never be accepted | reading "a number past the asked changes ..." |
| R6 | readPiece | "yes :: no, it does not follow" stays a yes | reading "a yes whose reason says no is a no" |
| R7 | readPiece | the shortest listed name wins | reading "the longest listed name ..." |
| R8 | readPiece | a name that could be several is taken as one | reading "by name, a yes covers the listed name exactly ..." |
| R9 | asNo | a no keeps the origin and advisory flags the reviewer gave it | reading "a no keeps blocking whatever origin ..." |
| R10 | textBeforeMarker | the reviewer's own text in front of an answer is dropped | reading "a finding of its own in front of an answer ..." |
| R11 | piecesIn | only the first marker of a finding is read | reading "one finding that holds two answers ..." |
| R12 | settleReviewFindings | a second no for one change is said again | reading "two answers for one change say it once ..." |
| R13 | settleReviewFindings | a yes beside a no is kept as a finding | same |
| R14 | settleReviewFindings | our own finding repeats a no the reviewer gave | reading "a yes for a change that can never be accepted ..." |
| R16 | readPiece | number 0 is a number | reading "... 0 names nothing" (it threw) |
| W1 | task-workflow-node reviewHold | accepting other findings settles an unanswered test | flow "the real finding is accepted, the silent change is still open ..." |
| W2 | unansweredTestChangeList | another code's record is asked about | flow "the stop never names a test that another code's record asked about" |
| W3 | workflowFindingProblem | the person's Fix note is lost (raw text compared with plain) | flow "a stored answer is found again where the note was written for it" |
| W4 | unansweredTestChangeList | a test already answered is still open | flow "a no the person accepts ..." |
| A1 | workflow-autofix oneReviewSignals | the coder is sent back for "could not check" | flow "... the coder is not sent back by Rovara" |
| A2 | workflow-autofix reviewSignals | a held, unanswered test is not retried | flow "the real finding is accepted, the silent change is still open ..." |
| P1 | prompts.ts reviewPrompt | the test-change question also goes to the security review | worker-review-questions |
| P2 | review.ts | reviewers are given no questions | worker-review-questions |
| P3 | run-task.ts finishReview | the worker does not pass the prompt on | worker-review-questions |
| P4 | review.ts | the second reviewer gets the questions | worker-review-questions "a second reviewer is not given the questions ..." |
| P5 | prompts.ts | the sign-in question reaches the code review only | worker-review-questions |
| S1 | second-review/store.ts | the task page shows the marker | second-review-plan "the task page lists ..." |
| S2, S3 | second-review/plan.ts | the PR lines / verdict show the marker | second-review-plan |
| L1 | core-host/app/lessons-sources.ts | the lessons span keeps the marker | core-host-lessons "taught in plain words" |
| V1 | proof/pull-request-layout.ts | the verdict's accepted findings keep the marker | core-proof-pr-check-verdict "accepted findings say ..." |
| Y1 | proof/workflow-pull-request-body.ts | the body's accepted lines keep the marker | test-change-answer-words "the accepted findings the pull request lists ..." |
| T1 | test-changes.ts plainFindingText | the plain text is not capped | answer-words "never longer than a finding may be" |

Survivors, equivalent:
- R15 (`afterName` keeps a closing quote after the name): the by-name fuzzy fallback reads the same answer, so no input gives a different result; the strip only saves the fallback.
- W5 (`unansweredTestChanges({...current, reviews})` read with `current`): the stop is built only for a review that FAILED (no findings), and then both reads agree; for a review that has findings no stop is kept (asserted in the flow test of the third run).

Round 3 (recheck of 5576b45e8): 25 more mutants, 24 killed, 1 equivalent.

| id | where | mutation | killed by |
|---|---|---|---|
| H1 | task-workflow-node.ts submitWorkflowReview | `clears` ignores the hold (accepted findings alone clear) | plan-checked-test-changes-flow "a repeated accepted finding plus silence ..." |
| H2 | same | `findingsOnly` ignores acceptance | flow "a held change is no round of findings in a program" |
| H3 | same | the stop is built from the reviews as given, not as held | flow (REVIEW_COULD_NOT_RUN stop) |
| H4 | same | a notes-only review is held | flow "a notes-only model is not held" |
| H5 | same | a review by any role is held | flow "a held change is no round ..." |
| H6 | review-questions.ts | heading says each question asks for its answer as a finding | answer-reading "heading" |
| O1 | results.ts | a person's run is read as an automatic one | flow "a person's Retry is the last round" |
| O2 | review-origin.ts | a person's run gets the automatic request id | flow (same) |
| O3 | start.ts reviewIsAutomatic | a manual review counts as automatic | flow "a review a person asked for starts even when ..." |
| L1, L2, L3 | login-bypass.ts | none/no read with a file, a line, or any words after it (only the bare answer is dropped) | answer-reading sign-in tables |
| R4, R5 | task-workflow-node.ts, test-change-gate.ts | an acceptance of another review's finding counts; an accepted change is asked about again | plan-checked "silence on a change a person accepted" |
| L4, L5 | results.ts, login-bypass-gate.ts | the none is kept; the status stays FINDINGS | flow "LOGIN-BYPASS: none passes" |
| Q1, Q2 | review-questions.ts | a tag in the text is not neutralised / not in any case | answer-reading "no part of a question's text ..." |
| C1, C2 | test-change-gate.ts previousRecordFor | a yes carries to new code / the strengthening round loses it | plan-checked-test-changes-diff "a reviewer's yes is for the code it read" |
| P1, P2 | test-change-check.ts openFindingsFirst | no reorder / accepted findings not put last | answer-reading "with more answers than a report can hold", "what a person already accepted ..." |
| P3, P4, P5 | test-change-gate.ts, task-workflow-node.ts | an accepted could-not-check note is shown again / not read from acceptances / read from other code | flow "more unanswered changes ...", "what a person accepted answers for" |
| T1 | test-change-check.ts | the exception to "never list what passed" is dropped | plan-checked-test-changes "asks one yes-or-no question ..." |

Equivalent: Q3 (the tag pattern without the optional spaces): the reader only closes a block on the exact tag, so the spaced forms are defence in depth only.

Outside-plan question (own commit): `outsidePlanQuestion` quotes each name as JSON (a plain join fails "names quoted as data"), says the names are data, says a needed new file, its test or an export is no finding and a doubt is a note (each sentence is asserted), and goes to the code review only (the security review's request holds none of it: worker-review-questions).
