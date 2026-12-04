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

## The per-call guard: `packages/model-runtime/src/call-limit.ts`

The comparison above runs only when a run starts. The guard that checks before EVERY model call is `CallLimitGuard.check`, called from `safeProviderStream` (the one place every proxied or routed request is issued). It reads the limit and the spend the broker states beside the model key (`taskLimit` in `GET /v1/internal/model-access`), adds the cost of this runtime's own calls since that answer (never less than the first answer plus them), sizes the call's input from the last call's whole context and the request itself, and CAPS the call's output: `max_tokens = min(the model's own maximum, floor((limit - spent - input cost) / output rate))`. A room below 1,024 output tokens makes no call. Rates that are not known bound the call at $1. The cap is sent on the request, so the call's cost is within the room by arithmetic. An answer cut short by that cap (stop reason "length") is marked on its message and written into the task's events as an `output-capped` note.

Each mutant was applied alone, the named test files were run, and the file was restored before the next one (13 of 13 killed; the first guard run of the earlier "reset on a fresh answer" mutant survived and got its own test).

| Mutant / location | Mutation | Tests that fail | Result |
|---|---|---|---|
| C1 `check`, whole tokens of room | `Math.floor(room / rates.output)` becomes `Math.ceil` | 5 of 21 in `tests/unit/task-limit-percall.test.ts` (the exact-arithmetic cap, the floor, the evidence) | restored: 21 of 21 pass |
| C2 `check`, the input cost | left out of `room` | 10 of 21 | restored |
| C3 `check`, the spend | left out of `room` | 5 of 21 | restored |
| C4 `check`, the floor | `maxTokens >= min(1,024, wanted)` becomes `maxTokens >= 1` | 3 of 21 (below the floor makes no call; the lagging-answer case) | restored |
| C5 `check`, the cap | `min(wanted, fits)` becomes `wanted` | 12 of 21 | restored |
| C6 `check`, `limited` | always false | 6 of 21 | restored |
| C7 `check`, the rate | output room divided by the input rate | 6 of 21 | restored |
| C8 `index.ts`, the cap on the request | `options = withOutputCap(...)` removed (the cap computed but never sent) | 2 of 21 (`max_tokens` the gateway receives) | restored |
| C9 `index.ts`, the evidence mark | `markOutputCapped` disabled | 1 of 21 | restored |

## The reserve for calls on the company's own key: `packages/model-gateway`

An agent task's call (`holdTask`, set by the agent route, never by the product routes) holds the TASK row at the call's whole estimate even when it is spend-first, so parallel workers on the company's key cannot jointly pass `tlim` by N-1 calls' room; the unused part is released when the call settles. Mutants run against `tests/unit/model-gateway-spend-first-journey.test.ts` and `tests/unit/model-gateway-spend-first-meter.test.ts` (79 tests):

| Mutant / location | Mutation | Tests that fail | Result |
|---|---|---|---|
| R1 `meter.ts` `fitMicrosFor` | the task row held at the shared fit again (`false ? estimateMicros`) | 26 of 79 | restored: 79 of 79 pass |
| R2 same line | the reserve applied to the project row instead of the task row | 26 of 79 | restored |
| R3 `server.ts` `taskHold` | the agent route does not ask for the task hold | 22 of 79 | restored |
| R4 `dynamo-meter.ts`, the conditional write | at the old one-micro fit (check and write disagree) | 1 of 79 (the parallel calls on the deployed meter) | restored |

## Senior money review (2026-12-04): budget-based thinking inside the cap

Pi's Anthropic `streamSimple` ADDS the thinking budget to `max_tokens` for a model without adaptive thinking (claude-sonnet-4-5 and older): a call the guard capped at 6,000 tokens went out at 6,000 + 16,384. The guard now counts the budget in what a call asks for, splits a tightened cap (budget, then the rest as `maxTokens`), and needs room for 2,048 output tokens (a 1,024 budget plus a 1,024 answer) on such a call. Mutants run against `task-limit-percall`, `task-limit-precall`, `model-gateway-spend-first-meter` and `model-gateway-spend-first-journey` (118 tests):

| Mutant / location | Mutation | Result |
|---|---|---|
| T1 `call-limit.ts` tokens | `Math.floor(room / rate)` to `Math.ceil` | killed (8) |
| T2 the floor | `maxTokens >= 1` | killed (4) |
| T3 the thinking floor | 1,024 instead of 2,048 | killed (1) |
| T4 `index.ts` `withOutputCap` | the thinking split skipped | killed (3) |
| T5 what a thinking call asks | `maxTokens` without the budget | killed (1) |
| T6 input cost | rounded down | killed (1, new fractional-rate test; survived before it) |
| T7 observed cost | rounded down | killed (1) |
| T8 the lagging answer | own calls forgotten on a fresh answer | killed (1) |
| T9 room | spend ignored | killed (6) |
| T10 `meter.ts` settleV2 | the unused hold never released | killed (1, model-gateway-charge-receipts / byo-money) |
