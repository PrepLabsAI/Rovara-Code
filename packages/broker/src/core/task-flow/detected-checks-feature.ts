// The detected test commands (build-step/detected-checks.ts) go only to a worker that lists them. Its own file, so the dispatcher does not pull the repository scan into every bundle that builds a worker invocation.
import { DETECTED_CHECKS_FEATURE } from "@agentx/contracts";

/** Detected test commands go only to a worker that lists them (its strict parse would refuse the field); an older one runs the build as before. */
export function withoutUnsupportedDetectedChecks(kind: string, payload: Record<string, unknown>, features: readonly string[], log: (entry: { event: string }) => void): void {
  if (kind !== "task" || payload["detectedChecks"] === undefined || features.includes(DETECTED_CHECKS_FEATURE)) return;
  delete payload["detectedChecks"];
  log({ event: "detected_checks_dropped_unsupported_worker" });
}
