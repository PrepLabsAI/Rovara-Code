# Requirement proof rule (L1, Rung 1): mutant evidence

Files: `packages/contracts/src/scenario-proof.ts`, `test-requirement-proof.ts`, `requirement-proof-rule.ts`, `test-review-verdict.ts`, `packages/broker/src/core/build-step/test-review.ts`. Tests: `tests/unit/scenario-proof-1210.test.ts`, `tests/unit/test-requirement-proof-1210.test.ts`, `tests/unit/test-review-1210.test.ts`.
Each mutant was applied singly to the working tree, the two test files run, and the source restored. Killed means at least one test failed.

| Mutant / location | Mutation | Result |
|---|---|---|
| S1 `verdictOf`, candidate failure | the candidate `FAILED` check removed | killed (3) |
| S2 `verdictOf`, negative alone | `positive.length === 0` made false | killed (2) |
| S3 `verdictOf`, witness | a scenario that passed on the base counts as the witness | killed (4) |
| S4 `verdictOf`, naming | the naming check removed | killed (3) |
| S5 `baseStateOf` | a failure before any assertion counts as a positive failure | killed (1) |
| S6 `verdictOf`, AI scenario | an AI-navigated scenario read as run on the base | killed (1) |
| S7 `isPositiveAssertion` | `visible` false counted positive | killed (3) |
| S8 `verdictOf`, candidate row | a missing candidate row read as a pass | killed (2) |
| T1 `measuredVerdict` | a load failure on the original code counts as proof | killed (2) |
| T2 `measuredVerdict`, weakening | a rise in skipped tests ignored | killed (1) |
| T3 `visualVerdict`, rule N | the naming check removed | killed (5) |
| T4 `visualVerdict`, import | "imports a source file the change touched" removed | killed (2) |
| T5 `visualVerdict`, negative | the positive-expectation check removed | killed (3) |
| T6 `visualVerdict`, reviewer | the reviewer's answer not required | killed (2) |
| T7 `NEGATION` | `.not.` not recognised | killed (2) |
| T8 `measuredVerdict`, candidate | a check with no result not stopping the proof | killed (1) |
| T9 `measuredVerdict`, base | "passes on the original code too" ignored | killed (3) |
| T10 `NAME_CALL` | the role argument of `getByRole` read as a name | survived the first run (the requirement quoted a text, so the role could not matter); a case with an unquoted requirement was added, then killed (1) |
| C1 `RANK` | a failure of one kind outranked by a proof of another | killed (1) |
| R1 `reviewVerdict` | the independent review not required (no review reads as proven) | killed (3) |
| R2 `reviewVerdict` | a review that could not run counted as proven | killed (1) |
| R3 `testReviewPasses` | one passing question is enough (`some` for `every`) | killed (3) |
| R4 `backedChecksOf` | every check read as carrying Rovara's own tests | killed (2) |
| R5 `reviewRovaraTest` | the call sent under another purpose than `code_review` | killed (1) |
| R6 `reviewRovaraTest` | the meter not passed to the call | killed (2) |
| R7 `readTestReviewVerdict` | an extra top-level key accepted | killed (1) |
| R8 `oneLineReason` | the reason not cut | killed (1) |
| R9 `backedChecksOf` | a "not a test runner" item counted as a Rovara test | killed (2) |
