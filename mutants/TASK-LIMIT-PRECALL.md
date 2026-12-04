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
