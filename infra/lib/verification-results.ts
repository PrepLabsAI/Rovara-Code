// infra/lib/verification-results.ts
/**
 * Known-failing and verification results (broker core/test-env/known-failing.ts `verificationResultsEnabled`) are behind ROVARA_VERIFICATION_RESULTS=1, which no stack set until now, so the path
 * never ran on a hosted environment (plan 6.1, M6a). Both releases turn it on through this context (beta first; production by the owner's go of 2026-12-12); a self-hosted deploy passes none, so its template is unchanged.
 * app.ts reads the context from the merged context object it already holds (no tryGetContext: the settings lint's count is unchanged) and gives it to the control plane as a prop;
 * scripts/release-data/control-plane.ts is the release data that says which environment passes it (tests/contract/release-data-verification-results.test.ts keeps the two names in step).
 */
import type { aws_lambda as lambda } from "aws-cdk-lib";

export const VERIFICATION_RESULTS_CONTEXT_KEY = "agentxVerificationResults";
/** The variable the broker and the dispatcher read. */
export const VERIFICATION_RESULTS_VARIABLE = "ROVARA_VERIFICATION_RESULTS";

/** On only for the exact context value "1" (the CLI sends strings) or true; absent or "0" or false is off; anything else is refused. */
export function verificationResultsFromContext(value: unknown): boolean {
  if (value === undefined || value === "0" || value === false) return false;
  if (value === "1" || value === true) return true;
  throw new Error(`${VERIFICATION_RESULTS_CONTEXT_KEY} must be 1 or 0`);
}

/** The control plane's prop: present only when on, so a template without the context is unchanged. */
export function verificationResultsProps(contextValue: unknown): { verificationResults?: true } {
  return verificationResultsFromContext(contextValue) ? { verificationResults: true } : {};
}

/** Puts the variable on the functions that read it (the broker and the dispatcher run the core): nothing at all when off, so a template without the context is unchanged. */
export function addVerificationResults(on: boolean | undefined, ...functions: readonly lambda.Function[]): void {
  if (on !== true) return;
  for (const fn of functions) fn.addEnvironment(VERIFICATION_RESULTS_VARIABLE, "1");
}
