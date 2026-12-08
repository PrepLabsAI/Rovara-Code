import type { ProofTableInput } from "../../packages/broker/src/core/proof/proof-table.js";

/**
 * The plan's dry run on the unchanged code, recorded (`checkBaseRuns`): "failed" for every check the plan predicted to fail there (`expectOnBase: "fail"`) and "passed" for every one it predicted to pass. Since 2026-12-08
 * reading a file proves a requirement only when this record says the check failed on the unchanged code; the prediction alone proves nothing. A test that means "this check failed before the change" passes this record.
 */
export function failedOnBase(plan: unknown): NonNullable<ProofTableInput["checkBaseRuns"]> {
  const expected = (plan as { checks?: { expectOnBase?: Record<string, "pass" | "fail"> } } | undefined)?.checks?.expectOnBase ?? {};
  return Object.fromEntries(Object.entries(expected).map(([id, said]) => [id, said === "fail" ? "failed" as const : "passed" as const]));
}
