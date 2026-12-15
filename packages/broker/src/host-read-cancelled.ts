/**
 * What a code host read throws when the budget it runs on has ended (the row's own time, the phase's share, or the pass's requests): the same error, by name, that the budget itself throws on its next request
 * (`GithubBudgetExhaustedError`). It was a `RUNTIME_UNAVAILABLE` "cancelled" error, which a pass named `runtime_unavailable` (a fault of the pull request), so a row that only ran out of time was ordered behind every healthy
 * row as a failing one (beta 2026-12-15: three rows sat at "checking" for 25 to 47 minutes after one such read).
 */
export function hostReadCancelled(): Error {
  const error = new Error("the code host read was cancelled: the time or requests of its pass were used");
  error.name = "GithubBudgetExhaustedError";
  return error;
}
