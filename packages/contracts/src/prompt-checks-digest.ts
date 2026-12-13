// AI behaviour checks: the digest of the approved plan's checks and runner (their own words, whatever the order of their keys). The broker computes it when it dispatches a verification run; the worker recomputes it from what it was
// sent and refuses a payload whose digest differs; the artifact carries it, and the proof rule reads an artifact only for a plan with this same digest (a plan approved again with other cases must never be answered by old results).
import { canonicalJson } from "./canonical-json.js";
import { sha256HexOf } from "./service-catalog-verify.js";
import type { PromptCheck, PromptRunner } from "./prompt-checks.js";

export function promptChecksDigestOf(checks: readonly PromptCheck[], runner: PromptRunner | undefined): string {
  return sha256HexOf(new TextEncoder().encode(canonicalJson({ checks, runner: runner ?? null })));
}
