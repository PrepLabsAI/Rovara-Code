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
