# Merge gate: implementation details do not keep a task from Ready (owner go 2026-12-14)

The mutants were applied one at a time in the lane worktree. After each contracts mutant, `tsc -b packages/contracts` was rebuilt, because tests read `@agentx/contracts` from `dist`. Then this test file ran: `vitest run tests/unit/merge-detail-ready-1214.test.ts --maxWorkers=1`. Each file was restored with `git checkout --`, and the restored file passes (25/25).

| Mutant | Location | Mutation | Killed by |
|---|---|---|---|
| M1 | proof-words.ts `detailNotDeciding` | accept any shown state (a failed detail is left out) | "a FAILED detail row still blocks" |
| M2 | proof-words.ts `mergeProofStandingOf` | drop `uncheckedCount(ready) === 0` | couldn't-check, not-proven and no-result cases |
| M3 | proof-words.ts `mergeProofStandingOf` | drop `ready.failed === 0` | "a failed check beside only details" |
| M4 | proof-words.ts `onlyDetailsSentence` | ignore checks with no result | "a check with no result beside only details" |
| M5 | merge-ask.ts `mergeCountsOf` | always use the full counts | W1, X5, door W1 |
| M6 | merge-ask.ts `mergeHeadlineOf` | never use the details headline | W1, X5 |
| M7 | proof-summary.ts `detailFieldOf` | drop the weakened-reason exclusion | "no flag on a weakened or failed detail row" |
| M8 | proof-summary.ts `detailFieldOf` | drop `shown !== "failed"` | same |
| M9 | proof-table.ts `markDetails` | never set `implementationDetail` | W1, X5, door W1 |
| M10 | proof-summary.ts `requirementOf` | do not carry the flag | W1, X5, flag test, door W1 |
| M11 | proof-words.ts `proofSafeSentence` | drop the details sentence | W1 |
| M12 | proof-words.ts `detailNotDeciding` | ignore the flag (any unproven row) | couldn't-check, not-proven and note-only cases |

Two guards have no test that kills them on its own. Removing either changes no result, because another check catches the same case:

- the `reviewPending !== true` clause in `detailNotDeciding`: the standing's own pending count already refuses;
- the `deciding.total > 0` guard: an all-detail record then reads `noRequirements` and asks the tick.
