# OP-ROWS 1228: mutants

## Item 1: "Changed N files the plan did not name"

Run against `tests/unit/outside-plan-card-list-1228.test.ts`.

| # | Location | Mutant | Result |
|---|---|---|---|
| R1 | tier-checks.ts `plannedPathsOf` | the `repo/<name>/` folder is not kept | killed |
| R2 | `outsidePlanCodeFiles` | any repository's plan path covers | killed |
| R3 | `outsidePlanCodeFiles` | a plan path with no repository covers in a change of several repositories | killed |
| R4 | `repositoryNameOf` | `owner/name` is not read as `name` | killed after a test with `org/alpha` was added |
| R5 | `globOf` | patterns are not read | killed |
| R6 | `globOf` | a pattern of only wildcards covers everything | killed |
| R7 | `plannedPathsOf` | the plan's cited evidence counts as planned | killed |
| R8 | `outsidePlanCodeFiles` | the previous path of a rename is not matched against patterns | equivalent (only the new path is ever named), so the code that did it was removed |
| R9 | `outsidePlanCodeFiles` | the change is never several repositories | killed |
| R10 | `globOf` | `*` crosses folders | killed after a test with a deeper folder was added |
| R11 | `globOf` | the pattern is not tied to the start of the path | killed after a test was added |
| R12 | `globOf` | the pattern is not tied to the end of the path | killed after a test was added |
| R13 | `plannedPathsOf` | the files the request and Understand name are dropped | killed after a test was added |

## Item 2: a keep row from a Gradle or Maven report

Run against `tests/unit/proof/keep-build-folder-report-1228.test.ts` and `tests/unit/proof/old-code-sides-p1.test.ts`.

| # | Location | Mutant | Result |
|---|---|---|---|
| K1 | `old-code-control.ts` `ownReport` | no exemption (equal digests always refused) | killed |
| K2 | `ownReport` | exempt when either side is a build folder | killed |
| K3 | `ownReport` | exempt on the control side only | killed |
| K4 | `ownReport` | exempt on the head side only | killed |
| K5 | `ownReport` | exempt for any source | killed |
| K6 | `ownReport` | exempt for any two reports of one source (flagged reports too) | killed |
| K7 | `ownReport` | the digest test dropped | killed |

## Item 3: the words of `test_not_among_new`

Run against `tests/unit/test-not-among-new-words-1228.test.ts`.

| # | Location | Mutant | Result |
|---|---|---|---|
| W1 | `TEST_REQUIREMENT_WORDS.test_not_among_new` | the old words back | killed |
| W2 | `TEST_REQUIREMENT_REASONS` | a new reason code added | killed |
| W3 | `linkedTestItemsOf` | a check with no per-test item still scoped (the reason could be said with no new test) | killed |
| W4 | `linkedTestItemsOf` | a check-wide item counted as a per-test one | killed |
