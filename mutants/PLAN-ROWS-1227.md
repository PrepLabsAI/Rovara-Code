# PLAN-ROWS-1227: mutants on the new lines

Production lines this lane adds: `packages/broker/src/developer/plan-row-checks.ts` (A1: the allow list of rows purely about place, the rows told to stay, C2 keep words, the memory of what a send-back was for), their wiring in `plan-quality.ts`, `core/plan/process.ts`, `plan-self-check.ts` (`planRowsSentBack`, an attribute of its own), the one line in `core/task-flow/stage-machine.ts` that stores it, the six finding codes in `packages/contracts/src/plan-quality.ts`, `plan-instructions.ts` and `NEW_TESTS_NOTE` in `core/build-step/prompts.ts`. `request-part-lost` was removed (0 right of 2 on 147 real plans).

Each mutant was applied alone and run against `tests/unit/plan-row-checks-1227.test.ts`, `proven-rate-n1a-n2-n3-1214`, `requirement-kind-plan-check-1216`, `step-prompts` and `task-flow-replan-understand-off` (contracts mutants after `tsc -b`, which the tests read). The tree was restored after each. Harness: a list of (name, file, old text, new text) applied with one replacement.

| # | Location | Mutation | Result |
|---|---|---|---|
| N1 | detailRowsOf | the skip set (rows another finding already names) ignored | killed |
| N2 | requestAsksFor | the path match dropped | killed |
| N3 | requestAsksFor | content-word overlap 0.75 loosened to 0.1 | killed |
| N4 | requestNamesPathOf | generic file names (`main`, `index`) allowed as a stem | killed |
| N5 | purePlaceOf | a second statement (no, every, all, nothing, n't ...) ignored | killed (added rows) |
| N6 | purePlaceOf | the project's own detail reading (`isImplementationDetail`, so a safety word in the name) dropped | killed (added rows) |
| N7 | purePlaceOf | more than two paths allowed | killed (added row) |
| N8 | purePlaceOf | a row with parts allowed | killed |
| N9 | purePlaceOf | the 220-character limit dropped | killed (added row) |
| N10 | purePlaceOf | the end of the first shape not anchored (a tail after the place allowed) | killed (added rows) |
| N11 | detailRowsOf | rows moved out of a plan that is not the first | killed |
| N12 | requestAsksForPlace | the placing word (export, import, register) reading dropped | killed |
| N13 | requestAsksForPlace | the neighbour reading (after `mean`) dropped | killed |
| N14 | saysWhatCodeDoes | rows about tests also told to stay | killed |
| N15 | saysWhatCodeDoes | the safety floor reading dropped | killed |
| N16 | saysWhatCodeDoes | the file-text reading dropped | killed |
| N17 | saysWhatCodeDoes | the behaviour verbs dropped | killed |
| N18 | KEEP_TODAY | a bare "still" counts as a keep | killed |
| N19 | saysBehaviourStillHolds | the "also asks for something new" guard dropped | killed |
| N20 | keepTaggedNewFindings | the tag test dropped (any row with keep words) | killed |
| N21 | keepDroppedFindings | present/absent inverted | killed |
| N22 | planBodyText | title and why read as plan text | killed |
| N23 | planBodyText | quote evidence read as plan text | killed (added case) |
| N24 | movedGoneFindings | gone when EITHER the file or the thing is unsaid, not both | killed |
| N25 | movedGoneFindings | a generic subject ("Tests") counted as the thing placed | killed (added case) |
| N26 | movedGoneFindings | the file's name alone not accepted for a path written another way | killed (added case) |
| N27 | rowsSentBackOf | moved rows not remembered | killed |
| N28 | rowsSentBackOf | keep IDs not remembered | killed |
| N29 | planQualityFindings | row findings not appended | killed |
| N30 | planQualityFindings | the already-named set not passed | killed |
| N31 | planQualityFindings | rows moved from every plan (`placeRows` always true) | killed |
| N32 | planQualityFindings | remembered keep IDs not passed | killed |
| N33 | planQualityFindings | remembered moved rows not passed | killed |
| N34 | contracts REVISABLE | `keep-claim-dropped` made revisable | killed |
| N35 | contracts REVISABLE | `moved-claim-gone` made revisable | killed |
| N36 | contracts REVISABLE | `detail-claim-says-behaviour` made not revisable | killed |
| N37 | process.ts rowFactsOf | `firstPlan` forced true (was M27, the survivor) | killed (added plan-step test with an earlier plan version) |
| N38 | process.ts rowFactsOf | the memory read by a first answer too | killed (added case) |
| N39 | process.ts | the memory not sent with the revision | killed |
| N40 | planRowsSentBackOf | the version check dropped | killed |
| N41 | stage-machine.ts | the memory not committed to `planRowsSentBack` | killed (added case in task-flow-replan-understand-off) |
| N42 | implement prompt | `NEW_TESTS_NOTE` dropped | killed |
| N43 | plan-instructions | the asked-place line left in for a worker without the new kinds | killed |

43 of 43 killed. Nine of them (N5, N6, N7, N9, N10, N23, N25, N26, N38) first survived and were killed by rows or cases added for them; N9 needed a 250-character neighbour name, because a long path never reaches the shape.
