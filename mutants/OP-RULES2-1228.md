# OP-RULES2 1228: mutants

## R-a: the openings "Calling <METHOD> /path" and "Requesting <METHOD> /path"

Run against `tests/unit/proof/api-requirement-openings-1228.test.ts` and `api-requirement-screen-rule-1227.test.ts`.

| # | Mutant (`api-requirement.ts` `CALL_SUBJECT` / `isApiRequirement`) | Result |
|---|---|---|
| A1 | the two openings removed | killed |
| A2 | the method optional after an opening | killed |
| A3 | "Calling to GET /path" allowed | killed |
| A4 | a determiner before the opening | killed |
| A5 | the subject not anchored at the start | killed |
| A6 | the requirement's page words ignored | killed |
| A7 | "Requesting" dropped | killed |

## Planned test names (wording only)

Run against `tests/unit/planned-test-names-1228.test.ts` and `planned-test-names-dispatch-1228.test.ts`.

| # | Mutant | Result |
|---|---|---|
| N1 | the names not added at the coding run | killed |
| N2 | the names not read from the approved plan | killed |
| N3 | newlines kept in a name | killed |
| N4 | a name not redacted | killed |
| N5 | no bound on the list | killed |
| N6 | no bound on the plan's size with the list | killed |
| N7 | the section added for a plan that names none | killed |

## Planned test names: follow-up

| # | Mutant | Result |
|---|---|---|
| F1 | a single backtick fence for every name | killed |
| F2 | no space inside the fence for a name that starts or ends with a backtick | killed |
| F3 | U+2028 and U+2029 kept in a name | killed |
| F4 | a test id redacted whole | killed |
| F5 | the prompt limit not applied at the coding run | killed |
| F6 | a list left out for the prompt limit not logged | killed |
| F7 | a list left out for its size not logged | killed |
| F8 | the section not kept through compaction | killed |
| F9 | the section cut in the middle by compaction | killed |
| F10 | the node:test and JUnit sentence removed | killed |
