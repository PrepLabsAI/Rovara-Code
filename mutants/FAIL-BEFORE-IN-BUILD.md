# FAIL-BEFORE-IN-BUILD mutant evidence

Lane: fail before, pass after as part of Build (branch `m2/fail-before-in-build-1203`). Production code under test: `packages/worker/src/verification/build-test-proof.ts`, `build-test-proof-run.ts`, the `newTests` part of `extension.ts`, the wiring in `run-task.ts`, and `newTestsNote` in `packages/contracts/src/checks-section.ts`.

The whole list was run twice: once on the first version of the code, and once more after the extension's new-tests step was moved into the helpers `newTestsStep`, `candidateMoved` and `flakyOfRound` (to keep the complexity baseline from rising) and the run-task wiring into `newTestsOption`. The table is the second run, on the final code; all 19 are killed. Each mutant was applied singly to the working tree, the named test files were run, and the file was restored from a saved copy. A mutant counts as killed only by a failing assertion. Runner: `vitest run` on `tests/unit/worker-build-test-proof.test.ts` (U) and `tests/integration/worker-build-test-proof.test.ts` (I).

| # | Location | Mutation | Result |
|---|---|---|---|
| M1 | `unprovenTests` | keeps `proves_change` items instead of `does_not_prove` | killed (U) |
| M2 | `unprovenTests` | ignores whether the comparison was made | killed (U) |
| M3 | `newTestsStep`, turn guard | `unproven.length > 0` becomes `>= 0` (a turn when nothing is unproven) | killed (U) |
| M4 | `newTestsStep`, turn guard | drops the one-turn limit (`proofTurn === "not_needed"`) | killed (U) |
| M5 | `newTestsStep`, turn guard | ignores `canGrantTurn` | killed (U) |
| M6 | `newTestsStep`, comparison guard | compares on a round that did not pass | killed (U), after adding a compare-call count |
| M7 | `newTestsComparison` | exempt when only some changed paths are documentation or configuration (`every` becomes `some`) | killed (U) |
| M8 | `newTestsComparison` | no exemption at all | killed (U) |
| M9 | `newTestsRecord` | records `proved` whatever was found | killed (U) |
| M10 | `newTestsComparison` | compares against the new code instead of the original code | killed (U) |
| M11 | extension | the record forgets that the extra turn was given | killed (U) |
| M12 | extension | no timeline line when the result stands | killed (U) |
| M13 | extension | the earlier report is not marked stale when the turn is given | killed (U) |
| M14 | `newTestsNote` | says it for `proved` instead of `did_not_prove` | killed (U) |
| M15 | extension | the report omits the record | killed (U) |
| M16 | `newTestsOption` in `run-task.ts` | the comparison is not limited to the build step (IMPLEMENT) | killed (I) |
| M17 | `newTestsOption` in `run-task.ts` | the turn allowance is not tied to the tool-call limit | killed (U, I), after adding `toolCallLimit` and a test |
| M18 | `newTestsFeedback` | tells the builder about every item, not only the unproven ones | killed (U), after adding a mixed-items test |
| M19 | `newTestsStep` | a candidate that moved while the original code was shown is not caught | killed (U), after adding a drift test |

M1, M6, M17, M18 and M19 were first run before their tests existed or with a wrong pattern (M1: the pattern did not match, so nothing was applied; M19: no test was targeted) and survived or were not applied. Tests were added or the pattern was fixed, and all five were re-run and killed.

Review round (#1851): four more mutants. M20-M22 survived the tests above and are killed by the new "the comparison's own guards" tests; M23 survives and is accepted (an off-by-one on a reserve of 20 calls out of 200).

| # | Location | Mutation | Result |
|---|---|---|---|
| M20 | `newTestsStep` | compares a round checked only by the builder's own commands (`plan.source !== "project"` dropped) | killed (U) |
| M21 | `newTestsStep` | ignores a stop that came during the comparison | killed (U) |
| M22 | `newTestsComparison` | swallows a workspace that cannot be trusted (`isWorkspaceUnsafe` rethrow dropped) | killed (U) |
| M23 | `newTestsOption` | `>= NEW_TESTS_TURN_TOOL_CALL_RESERVE` becomes `>` | survived (accepted) |

## Release-order gate (`checkReportNewTests`)

- G1: worker ignores `checkReportNewTests` (compares whenever the run is IMPLEMENT): killed by the older-broker test in tests/integration/worker-build-test-proof.test.ts.
- G2: broker sends the flag to a worker that does not list the feature: killed by tests/unit/check-report-new-tests-dispatch.test.ts.
