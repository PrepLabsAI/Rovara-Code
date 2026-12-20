// Rung 2: the digest of a plan's page checks. The verdicts of a browser evidence run are kept with the digest of the checks that run was sent (the broker's own dispatch record, never the worker's word), and are read only
// for a plan whose checks have the same digest: a plan approved again with other checks on the same code must not be answered by the verdicts of the old ones (the ids `pc1.1`... are the same in both).
import { createHash } from "node:crypto";
import {
  BrowserEvidencePageChecksPayloadSchema, BrowserEvidenceSignedInPayloadSchema, PageMeasureChecksSchema, SignedInMeasureUnitRowSchema, SignedInUnitRowSchema, canonicalJson, readPageMeasureRun, type BrowserEvidenceCaptured, type PageCheck, type PageMeasureCheck,
  type SignedInCheck, type SignedInMeasureCheck,
} from "@agentx/contracts";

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

// Rung 3: the same binding for the signed-in checks. Their digest is its own (the signed-out checks keep theirs, unchanged), taken over the checks only: the app and the sign-in facts the dispatch carries are the profile's, not the plan's.

/** The digest of these signed-in checks (their own words, whatever the order of their keys), or undefined when there are none. */
export function signedInChecksDigestOf(checks: readonly SignedInCheck[] | undefined): string | undefined {
  return checks === undefined || checks.length === 0 ? undefined : createHash("sha256").update(canonicalJson({ signedInChecks: checks }), "utf8").digest("hex");
}

/** The digest of the signed-in checks a run's dispatch carried (`payload.browserEvidenceSignedIn`), or undefined when it carried none or they do not read. */
export function signedInChecksDigestOfDispatch(payload: unknown): string | undefined {
  const sent = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>)["browserEvidenceSignedIn"] : undefined;
  if (sent === undefined) return undefined;
  const parsed = BrowserEvidenceSignedInPayloadSchema.safeParse(sent);
  return parsed.success ? signedInChecksDigestOf(parsed.data.checks) : undefined;
}

/**
 * A run's capture with its signed-in rows tied to the signed-in checks the broker sent: `signedInFor` is set from `digest` (anything the worker put there is replaced), only rows that read strictly as a unit's row are kept, and a run whose
 * dispatch carried no readable signed-in checks keeps no rows at all.
 */
export function withSignedInDigest(captured: BrowserEvidenceCaptured, digest: string | undefined): BrowserEvidenceCaptured {
  const { signedIn, signedInFor: _claimed, ...rest } = captured;
  void _claimed;
  if (signedIn === undefined || digest === undefined) return rest;
  const rows = signedIn.filter((row) => SignedInUnitRowSchema.safeParse(row).success);
  return rows.length === 0 ? rest : { ...rest, signedIn: rows, signedInFor: digest };
}

// BV5: the same binding for the plan's measure checks (`pageMeasures`). Their digest is their own, taken over the checks only.

/** The digest of these measure checks (their own words, whatever the order of their keys), or undefined when there are none. */
export function pageMeasuresDigestOf(checks: readonly PageMeasureCheck[] | undefined): string | undefined {
  return checks === undefined || checks.length === 0 ? undefined : createHash("sha256").update(canonicalJson({ pageMeasures: checks }), "utf8").digest("hex");
}

/** The digest of the measure checks a run's dispatch carried (`payload.browserEvidencePageMeasures`), or undefined when it carried none or they do not read as measure checks. */
export function pageMeasuresDigestOfDispatch(payload: unknown): string | undefined {
  const sent = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>)["browserEvidencePageMeasures"] : undefined;
  if (sent === undefined) return undefined;
  const parsed = PageMeasureChecksSchema.safeParse(sent);
  return parsed.success ? pageMeasuresDigestOf(parsed.data) : undefined;
}

/**
 * A run's capture with its measure run tied to the measure checks the broker sent: `measureRunFor` is set from `digest` (anything the worker put there is replaced), the run is kept only when it reads strictly as BV1's run, and a run whose
 * dispatch carried no readable measure checks keeps none (it answers nothing the broker asked).
 */
export function withPageMeasuresDigest(captured: BrowserEvidenceCaptured, digest: string | undefined): BrowserEvidenceCaptured {
  const { measureRun, measureRunFor: _claimed, ...rest } = captured;
  void _claimed;
  const run = readPageMeasureRun(measureRun);
  return run === undefined || digest === undefined ? rest : { ...rest, measureRun: run, measureRunFor: digest };
}

// BVW2: the same binding for the plan's signed-in MEASURE checks (`signedInMeasures`). Their digest is their own (the signed-in page checks keep theirs, unchanged), taken over the checks only.

/** The digest of these signed-in measure checks (their own words, whatever the order of their keys), or undefined when there are none. */
export function signedInMeasuresDigestOf(checks: readonly SignedInMeasureCheck[] | undefined): string | undefined {
  return checks === undefined || checks.length === 0 ? undefined : createHash("sha256").update(canonicalJson({ signedInMeasures: checks }), "utf8").digest("hex");
}

/** The digest of the signed-in measure checks a run's dispatch carried (`payload.browserEvidenceSignedIn.measures`), or undefined when it carried none or they do not read. */
export function signedInMeasuresDigestOfDispatch(payload: unknown): string | undefined {
  const sent = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>)["browserEvidenceSignedIn"] : undefined;
  if (sent === undefined) return undefined;
  const parsed = BrowserEvidenceSignedInPayloadSchema.safeParse(sent);
  return parsed.success ? signedInMeasuresDigestOf(parsed.data.measures) : undefined;
}

/**
 * A run's capture with its signed-in measure rows tied to the signed-in measure checks the broker sent: `signedInMeasuresFor` is set from `digest` (anything the worker put there is replaced), only rows that read strictly as a
 * measure unit's row are kept, and a run whose dispatch carried no readable signed-in measure checks keeps no rows at all.
 */
export function withSignedInMeasuresDigest(captured: BrowserEvidenceCaptured, digest: string | undefined): BrowserEvidenceCaptured {
  const { signedInMeasures, signedInMeasuresFor: _claimed, ...rest } = captured;
  void _claimed;
  if (signedInMeasures === undefined || digest === undefined) return rest;
  const rows = signedInMeasures.filter((row) => SignedInMeasureUnitRowSchema.safeParse(row).success);
  return rows.length === 0 ? rest : { ...rest, signedInMeasures: rows, signedInMeasuresFor: digest };
}
