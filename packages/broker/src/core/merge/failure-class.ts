// Why a merge-tracking pass failed, as one of a fixed list of words. A failed pass used to leave only a growing `attempts` number on its row (and a log line the host dropped), so nobody could tell a spent time slice from a
// GitHub refusal. The class is chosen from the error's own name, code and HTTP status number only: the error's message is read, never copied, so the words that reach a log carry no token, path or customer text.
import { hostRateLimitRetryAt } from "@agentx/contracts";

export const PASS_FAILURE_CLASSES = [
  "rate_limited", "budget_exhausted", "request_cap", "pass_allowance", "timeout", "github_not_connected", "config_invalid", "unauthorized", "forbidden", "not_found", "rejected", "github_unavailable", "unreadable_answer", "runtime_unavailable", "verify_unfinished", "unknown",
] as const;
export type PassFailureClass = (typeof PASS_FAILURE_CLASSES)[number];

const CLASS_OF_NAME: Readonly<Record<string, PassFailureClass>> = {
  GithubBudgetExhaustedError: "budget_exhausted", TrackingRequestCapError: "request_cap", PassBudgetExhausted: "pass_allowance", AbortError: "timeout", TimeoutError: "timeout", ZodError: "unreadable_answer", SyntaxError: "unreadable_answer",
};
const CLASS_OF_CODE: Readonly<Record<string, PassFailureClass>> = { GITHUB_NOT_CONNECTED: "github_not_connected", CONFIG_INVALID: "config_invalid" };

/** The class of an HTTP status number the error's message names ("HTTP 403"): only the three digits are read. */
function classOfStatus(error: Error): PassFailureClass | undefined {
  const status = Number(/\bHTTP (\d{3})\b/u.exec(error.message)?.[1]);
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409 || status === 422) return "rejected";
  return status >= 500 && status <= 599 ? "github_unavailable" : undefined;
}

/** The class of a pass failure. Fixed words only: the same error always gives the same class, and nothing of the error but its name, code and HTTP status number is looked at. */
export function failureClassOf(error: unknown): PassFailureClass {
  if (hostRateLimitRetryAt(error) !== undefined) return "rate_limited";
  if (!(error instanceof Error)) return "unknown";
  const code = (error as { code?: unknown }).code;
  const byName = Object.hasOwn(CLASS_OF_NAME, error.name) ? CLASS_OF_NAME[error.name] : undefined;
  const byCode = typeof code === "string" && Object.hasOwn(CLASS_OF_CODE, code) ? CLASS_OF_CODE[code] : undefined;
  return byName ?? byCode ?? classOfStatus(error) ?? (code === "RUNTIME_UNAVAILABLE" ? "runtime_unavailable" : "unknown");
}
