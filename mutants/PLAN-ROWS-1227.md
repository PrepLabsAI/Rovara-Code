# PLAN-ROWS-1227: mutants on the new lines

Production lines this lane adds: `packages/broker/src/developer/plan-row-checks.ts` (A1: rows tagged `detail` that name the request's file or are a safety rule or a document's text, in a task's first plan only; C2 keep words; the memory of the rows a send-back asked to tag `keep`), their wiring in `plan-quality.ts`, `core/plan/process.ts`, `plan-self-check.ts` (`planRowsSentBack`, an attribute of its own), the one line in `core/task-flow/stage-machine.ts` that stores it, the four finding codes in `packages/contracts/src/plan-quality.ts` (`asked-place-not-placement`, `detail-claim-says-behaviour`, `keep-claim-tagged-new`, `keep-claim-dropped`) and the rewritten `implementation-claim-test-linked` line, `plan-instructions.ts` and `NEW_TESTS_NOTE` in `core/build-step/prompts.ts`. Removed after review: `request-part-lost`, `structure-claim-not-requirement` and `moved-claim-gone` (no send-back asks a row to leave the claims) and the allow list of place shapes.

Each mutant was applied alone and run against `tests/unit/plan-row-checks-1227.test.ts`, `proven-rate-n1a-n2-n3-1214`, `requirement-kind-plan-check-1216`, `step-prompts` and `task-flow-replan-understand-off` (contracts mutants after `tsc -b`, which the tests read). The tree was restored after each.

| # | Location | Mutation | Result |
|---|---|---|---|
| P1 | detailRowsOf | the skip set (rows another finding already names) ignored | killed |
| P2 | requestAsksFor | the path match dropped | killed |
| P3 | requestAsksFor | content-word overlap 0.75 loosened to 0.1 | killed |
| P4 | requestNamesPathOf | generic file names (`main`, `index`) allowed as a stem | killed |
| P5 | detailRowsOf | detail rows read in a plan that is not the first | killed |
| P6 | saysWhatCodeDoes | rows about tests also told to stay | killed |
| P7 | saysWhatCodeDoes | the safety floor reading dropped | killed |
| P8 | saysWhatCodeDoes | the document-text reading dropped | killed |
| P9 | detailRowsOf | a row with no file path read as asked | killed (added case) |
| P10 | detailRowsOf | a row read as asked before it is read as a safety rule | killed (added case) |
| P11 | detailRowsOf | a detail row with parts read | killed (added case) |
| P12 | KEEP_TODAY | a bare "still" counts as a keep | killed |
| P13 | saysBehaviourStillHolds | the "also asks for something new" guard dropped | killed |
| P14 | keepTaggedNewFindings | the tag test dropped (any row with keep words) | killed |
| P15 | keepDroppedFindings | present/absent inverted | killed |
| P16 | rowsSentBackOf | keep IDs not remembered | killed |
| P17 | planQualityFindings | row findings not appended | killed |
| P18 | planQualityFindings | the already-named set not passed | killed |
| P19 | planQualityFindings | detail rows read in every plan (`firstPlan` always true) | killed |
| P20 | planQualityFindings | remembered keep IDs not passed | killed |
| P21 | contracts REVISABLE | `keep-claim-dropped` made revisable | killed |
| P22 | contracts REVISABLE | `detail-claim-says-behaviour` made not revisable | killed |
| P23 | contracts REVISABLE | `asked-place-not-placement` made not revisable | killed |
| P24 | process.ts rowFactsOf | `firstPlan` forced true (was M27, the survivor of the first commit) | killed |
| P25 | process.ts rowFactsOf | the memory read by a first answer too | killed |
| P26 | process.ts | the memory not sent with the revision | killed |
| P27 | planRowsSentBackOf | the version check dropped | killed |
| P28 | stage-machine.ts | the memory not committed to `planRowsSentBack` | killed |
| P29 | implement prompt | `NEW_TESTS_NOTE` dropped | killed |
| P30 | plan-instructions | the asked-place line left in for a worker without the new kinds | killed |
| P31 | contracts implementation-claim-test-linked | the line asks again for the row to be taken out of the claims | killed |
| P32 | contracts detail-claim-says-behaviour | the line stops saying "Do not delete it" | killed |

32 of 32 killed. P9, P10 and P11 first survived and were killed by one added case.
