// Rung 2: the digest of a plan's page checks. The verdicts of a browser evidence run are kept with the digest of the checks that run was sent (the broker's own dispatch record, never the worker's word), and are read only
// for a plan whose checks have the same digest: a plan approved again with other checks on the same code must not be answered by the verdicts of the old ones (the ids `pc1.1`... are the same in both).
import { createHash } from "node:crypto";
import { BrowserEvidencePageChecksPayloadSchema, canonicalJson, type BrowserEvidenceCaptured, type PageCheck } from "@agentx/contracts";

/** The digest of these page checks (their own words, whatever the order of their keys), or undefined when there are none. */
export function pageChecksDigestOf(checks: readonly PageCheck[] | undefined): string | undefined {
  return checks === undefined || checks.length === 0 ? undefined : createHash("sha256").update(canonicalJson(checks), "utf8").digest("hex");
}

/** The digest of the page checks a run's dispatch carried (`payload.browserEvidencePageChecks`), or undefined when it carried none or they do not read as page checks. */
export function pageChecksDigestOfDispatch(payload: unknown): string | undefined {
  const sent = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>)["browserEvidencePageChecks"] : undefined;
  if (sent === undefined) return undefined;
  const parsed = BrowserEvidencePageChecksPayloadSchema.safeParse(sent);
  return parsed.success ? pageChecksDigestOf(parsed.data) : undefined;
}

/**
 * A run's capture with its verdicts tied to the page checks the broker sent: `assertionsFor` is set from `digest` (anything the worker put there is replaced), and a run whose dispatch carried no readable page checks keeps
 * no verdicts at all (they answer nothing the broker asked).
 */
export function withPageChecksDigest(captured: BrowserEvidenceCaptured, digest: string | undefined): BrowserEvidenceCaptured {
  const { assertions, assertionsFor: _claimed, ...rest } = captured;
  void _claimed;
  return assertions === undefined || digest === undefined ? rest : { ...rest, assertions, assertionsFor: digest };
}
