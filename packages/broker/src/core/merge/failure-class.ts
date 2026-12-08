// Why a merge-tracking pass failed, as one of a fixed list of words. A failed pass used to leave only a growing `attempts` number on its row (and a log line the host dropped), so nobody could tell a spent time slice from a
// GitHub refusal. The class is chosen from the error's own name, code and HTTP status number only: the error's message is read, never copied, so the words that reach a log carry no token, path or customer text.
import { hostRateLimitRetryAt } from "@agentx/contracts";

export const PASS_FAILURE_CLASSES = [
  "rate_limited", "budget_exhausted", "request_cap", "timeout", "github_not_connected", "config_invalid", "unauthorized", "forbidden", "not_found", "rejected", "github_unavailable", "unreadable_answer", "runtime_unavailable", "unknown",
] as const;
export type PassFailureClass = (typeof PASS_FAILURE_CLASSES)[number];

/** The class of a pass failure. Fixed words only: the same error always gives the same class, and nothing of the error but its name, code and HTTP status number is looked at. */
export function failureClassOf(error: unknown): PassFailureClass {
  if (hostRateLimitRetryAt(error) !== undefined) return "rate_limited";
  if (!(error instanceof Error)) return "unknown";
  if (error.name === "GithubBudgetExhaustedError") return "budget_exhausted";
  if (error.name === "TrackingRequestCapError") return "request_cap";
  if (error.name === "AbortError" || error.name === "TimeoutError") return "timeout";
  if (error.name === "ZodError" || error.name === "SyntaxError") return "unreadable_answer";
  const code = (error as { code?: unknown }).code;
  if (code === "GITHUB_NOT_CONNECTED") return "github_not_connected";
  if (code === "CONFIG_INVALID") return "config_invalid";
  const status = Number(/\bHTTP (\d{3})\b/u.exec(error.message)?.[1]);
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409 || status === 422) return "rejected";
  if (status >= 500 && status <= 599) return "github_unavailable";
  if (code === "RUNTIME_UNAVAILABLE") return "runtime_unavailable";
  return "unknown";
}
