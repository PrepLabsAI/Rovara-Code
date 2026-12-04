# NEUTRAL-DEFAULTS-RESERVED-PATHS mutants (branch m2/neutral-defaults-reserved-paths-1203)

Each applied singly to `packages/contracts/src/project.ts` (`RepositoryCheckoutPathSchema`), then `tests/contract/repository-reserved-paths.test.ts`, then restored.

| # | Mutation | Result |
|---|---|---|
| M1 | match the segment without `toLowerCase()` | killed (4 failed: the case variants) |
| M2 | look at the first segment only | killed (5 failed: nested paths) |
| M3 | drop `.agentx-pkgcache` from the list | killed (6 failed) |
| M4 | match by substring instead of whole segment | killed (6 failed: the look-alikes are refused) |
| M5 | never add the issue | killed (10 failed) |
