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
