# PLAN-ROWS-1227: mutants on the new lines

Production lines this lane adds: `packages/broker/src/developer/plan-row-checks.ts` (A1 detail rows, C2 keep words, the lost-part check), their wiring in `plan-quality.ts`, `core/plan/process.ts`, `kept-checks.ts`, `plan-self-check.ts`, the five finding codes in `packages/contracts/src/plan-quality.ts`, and `NEW_TESTS_NOTE` in `core/build-step/prompts.ts`.

Each mutant was applied alone and run against `tests/unit/plan-row-checks-1227.test.ts`, `proven-rate-n1a-n2-n3-1214`, `requirement-kind-plan-check-1216` and `step-prompts` (contracts mutants after `tsc -b`, which the tests read). The tree was restored after each.

| # | Location | Mutation | Result |
|---|---|---|---|
| M1 | detailRowsOf | the skip set (rows another finding already names) ignored | killed |
| M2 | requestAsksFor | the path match dropped | killed |
| M3 | requestAsksFor | content-word overlap 0.75 loosened to 0.1 | killed |
| M4 | requestNamesPathOf | generic file names (`main`, `index`) allowed as a stem | killed (added case) |
| M5 | detailRowsOf | `moved` always empty | killed |
| M6 | KEEP_TODAY | a bare "still" counts as a keep | killed |
| M7 | saysBehaviourStillHolds | the "also asks for something new" guard dropped | killed |
| M8 | keepTaggedNewFindings | the tag test dropped (any row with keep words) | killed |
| M9 | keepDroppedFindings | present/absent inverted | killed |
| M10 | requestPartsOf | the 1500-character limit removed | killed |
| M11 | planBodyText | title and why read as plan text | killed |
| M12 | planBodyText | quote evidence read as plan text | killed |
| M13 | namesIn | error class names counted as names to repeat | killed |
| M14 | namesIn | the code-shape test dropped | killed |
| M15 | requestBody | reference sentences read | killed |
| M16 | requestBody | a ticket's header and closing line read | killed |
| M17 | withoutMarks | heading marks kept on a quoted text | killed |
| M18 | name matching | the last segment of a dotted name not accepted | killed (added case) |
| M19 | numbers | the unit requirement dropped | killed |
| M20 | planQualityFindings | row findings not appended | killed |
| M21 | planQualityFindings | the already-named set not passed | killed |
| M22 | planQualityFindings | lost-part check on every plan, not only the first | killed |
| M23 | planQualityFindings | lost-part check never run | killed |
| M24 | planQualityFindings | sent-back keep IDs not passed | killed (added plan-step test) |
| M25 | contracts REVISABLE | `keep-claim-dropped` made revisable | killed |
| M26 | contracts REVISABLE | `request-part-lost` made not revisable | killed |
| M27 | process.ts rowFactsOf | `firstPlan` forced true | SURVIVED: no test builds a task with an earlier plan version; the line is one expression, `earlier.length === 0` |
| M28 | kept-checks revisionState | sent-back keep IDs not stored | killed |
| M29 | planRevisionKeepIds | the version check dropped | killed |
| M30 | implement/send-back prompts | `NEW_TESTS_NOTE` dropped | killed |

29 of 30 killed. M27 is reported, not hidden.
