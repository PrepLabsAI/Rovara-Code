# TASK-LIMIT-PRECALL (LIMIT-001)

Production guard this lane adds: the pre-call comparison in `runSpendReading` (`packages/broker/src/core-host/hosted-modules.ts`): a run is stopped with its limit's reason when the booked spend plus the most the next call can cost passes the task's limit. The post-booking `spent >= cap` check stays as the backstop.

Each mutant was applied alone, `tests/unit/task-limit-precall.test.ts` was run, and the file was restored from a copy before the next one.

| Mutant / location | Mutation | Failing test (tests/unit/task-limit-precall.test.ts) | Restored result |
|---|---|---|---|
| M1 hosted-modules.ts `runSpendReading`, the pre-call comparison | `spent.micros + next > taskCap.micros` becomes `>=` | "the comparison is spent plus the next call against the limit: exactly the limit still runs, one micro over stops" | 12 of 12 pass |
| M2 same line | `spent.micros + next` becomes `spent.micros - next` | 4 tests: no call at start, the stop after a booking, the comparison, the install's cap | 12 of 12 pass |
| M3 same line | the next call dropped: `spent.micros > taskCap.micros` | the same 4 tests | 12 of 12 pass |
| M4 same line | the check disabled: `false && spent.micros + next > ...` | the same 4 tests | 12 of 12 pass |

The backstop is kept by the "post-booking check is still the backstop" tests (no bound, an unreadable bound, a bound that throws, and a bound beside a task already past its limit).

## The per-call guard (rework): `packages/model-runtime/src/call-limit.ts`

The comparison above runs only when a run starts. The guard that checks before EVERY model call is `CallLimitGuard.check`, called from `safeProviderStream` (the one place every proxied or routed request is issued). It reads the limit and the spend the broker states beside the model key (`taskLimit` in `GET /v1/internal/model-access`), adds the cost of this runtime's own calls since that answer, and bounds the next call from the last call's whole context and the rates in `model.cost`. Each mutant was applied alone, `tests/unit/task-limit-percall.test.ts` was run, and the file was restored before the next one.

| Mutant / location | Mutation | Failing test (tests/unit/task-limit-percall.test.ts) | Restored result |
|---|---|---|---|
| G1 `check`, the comparison | `spent + cents * 10_000 > limit.capMicros` becomes `>=` | the boundary test (a cap equal to one call's bound runs) and the accumulation test | 12 of 12 pass |
| G2 same line | the bound dropped: `spent > limit.capMicros` | 4 tests: the limit below one call makes no call, the boundary, accumulation, the task-scope stop | 12 of 12 pass |
| G3 `observe`, the spend since the answer | `this.since += ...` dropped | the accumulation test (a second call is stopped by the first call's cost) | 12 of 12 pass |
| G4 `check`, the reset when a fresh answer arrives | `if (limit !== this.seen) { this.seen = limit; this.since = 0; }` removed | "a fresh answer replaces what was counted since the old one" (the first run of this mutant survived: the test was added for it) | 12 of 12 pass |
| G5 `check`, the output bound | `Math.min(NEXT_CALL_MAX_OUTPUT_TOKENS, call.maxTokens ?? Infinity)` becomes 0 | "a request that asks for fewer output tokens than the cap is bounded at what it asks" and the boundary test | 12 of 12 pass |
| G6 `check`, the scope | `limit.project ? "project_task" : "task"` becomes always `"task"` | the project-limit stop (typed figures with `project_task`) and the message test | 12 of 12 pass |

Not covered by a mutant: a limit that cannot be read never stops a call (the broker's run-start and post-booking checks stay as the backstop); that is pinned by "a limit that cannot be read" in the same file.

Review follow-up (m2): rates that are not known now bound a call at $1 (`UNKNOWN_RATES_CALL_MICROS`) instead of skipping the check; the dearest long-context band, the request's own size and a floor of the first answer plus this runtime's own calls were added. Each was mutated alone (bound back to 0, base rates only, size dropped, floor dropped, cost rounded to nearest) and each mutant fails one test in `tests/unit/task-limit-percall.test.ts`; restored: 17 of 17 pass.
