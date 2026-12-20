// R3-2 wiring: the worker side of a task's signed-in checks. The approved plan's checks arrive in the dispatch (`SignedInDispatch`: the checks, the requirements' words, the verified app and its sign-in facts, names only); this file turns them
// into the host's signed-in runs, one per requirement (a UNIT), and into the rows the evidence pack keeps (`SignedInUnitRow`: verdicts and fixed reasons, never a page's words, an account or a value of the run).
//
//   - A unit of the wrong shape is not run (`check_shape`); more than `SIGNED_IN_UNITS_MAX` units are not run (`too_many_checks`); with no runner here every unit reads `worker_cannot_run`. Each of those is a row, so a signed-in check
//     is never silently missing: the proof table says "Couldn't check: <reason>" from it.
//   - A runner is `runSignedInOnHost` made for this host (`signedInUnitRunnerOf`): it is given the unit's roles, assertions and role checks, the profile's app and auth, and what the host knows (started services, a driver). It adds no network and
//     no secret: those are the recipe's (an internal network, no egress, the run's own secrets, `runSignedInCheck`), exactly as when it is called by itself.
//   - A runner that throws is "couldn't check" (`host_failed`), never a throw out of here.
import {
  SIGNED_IN_ROW_NOT_RUN_REASONS, SIGNED_IN_UNITS_MAX, signedInMeasureRunUnitOf, signedInMeasureUnitIndexOf, signedInMeasureUnitsOf, signedInUnitsOf,
  type AppCapabilityEntry, type SignedInDispatch, type SignedInMeasureUnitRow, type SignedInRowNotRunReason, type SignedInUnit, type SignedInUnitRow,
} from "@agentx/contracts";
import type { SignedInCheckResult } from "../executor/signed-in-check.js";
import { runSignedInOnHost, type SignedInHostRunInput } from "./signed-in-host-run.js";

/** Runs one unit against the verified app of the project's profile. */
export type SignedInUnitRunner = (input: { unit: SignedInUnit; app: AppCapabilityEntry; signal: AbortSignal }) => Promise<SignedInCheckResult>;

/** The profile's app capability, as `runSignedInOnHost` reads it, from what the dispatch carried: the broker sends it only for an app whose start was verified. */
export function verifiedAppOf(dispatch: Pick<SignedInDispatch, "app" | "auth">): AppCapabilityEntry {
  return { state: "verified", source: "run", value: { ...dispatch.app }, auth: dispatch.auth } as unknown as AppCapabilityEntry;
}

const isRowReason = (reason: string): reason is SignedInRowNotRunReason => (SIGNED_IN_ROW_NOT_RUN_REASONS as readonly string[]).includes(reason);

/** The row a finished run keeps: both sides when it has them (the broker judges them), else the fixed reason it could not check. */
export function signedInRowOfResult(claimId: string, result: SignedInCheckResult): SignedInUnitRow {
  const { output } = result;
  if (output.sides !== undefined) return { claimId, status: "ran", sessionPath: output.sessionPath, signIn: output.signIn, sides: output.sides };
  return { claimId, status: "not_run", reason: isRowReason(output.reason) ? output.reason : "host_failed" };
}

/** BVW2: the row a finished measure unit keeps: both measure sides when the run measured them (the broker judges them), else the fixed reason it could not check. */
export function signedInMeasureRowOfResult(claimId: string, result: SignedInCheckResult): SignedInMeasureUnitRow {
  const { output } = result;
  if (result.measureSides !== undefined && output.reason !== "output_leak") return { claimId, status: "ran", sessionPath: output.sessionPath, signIn: output.signIn, sides: { base: result.measureSides.base, candidate: result.measureSides.candidate } };
  return { claimId, status: "not_run", reason: isRowReason(output.reason) ? output.reason : "host_failed" };
}

const claimsOf = (dispatch: SignedInDispatch) => dispatch.claims.map((claim) => ({ claimId: claim.claimId, text: claim.text }));

/**
 * BVW2: one row per requirement a signed-in MEASURE check is linked to, run AFTER the page units and counted against the same cap (`signedInMeasureUnitIndexOf`). A unit of the wrong shape, past the cap, with no runner here, or
 * whose runner threw keeps a "not_run" row with its reason, so a measure check is never silently missing. Never throws.
 */
export async function runSignedInMeasureUnits(input: { dispatch: SignedInDispatch; run: SignedInUnitRunner | undefined; signal: AbortSignal }): Promise<SignedInMeasureUnitRow[]> {
  if (input.dispatch.measures === undefined) return [];
  const pageUnits = signedInUnitsOf(input.dispatch.checks, claimsOf(input.dispatch)).length;
  const app = verifiedAppOf(input.dispatch);
  const rows: SignedInMeasureUnitRow[] = [];
  for (const [index, entry] of signedInMeasureUnitsOf(input.dispatch.measures, claimsOf(input.dispatch)).entries()) {
    const notRun = (reason: SignedInRowNotRunReason): SignedInMeasureUnitRow => ({ claimId: entry.claimId, status: "not_run", reason });
    if (entry.unit === undefined) { rows.push(notRun("check_shape")); continue; }
    if (signedInMeasureUnitIndexOf(pageUnits, index) >= SIGNED_IN_UNITS_MAX) { rows.push(notRun("too_many_checks")); continue; }
    if (input.run === undefined) { rows.push(notRun("worker_cannot_run")); continue; }
    try { rows.push(signedInMeasureRowOfResult(entry.claimId, await input.run({ unit: signedInMeasureRunUnitOf(entry.unit), app, signal: input.signal }))); } catch { rows.push(notRun("host_failed")); }
  }
  return rows;
}

/** One row per requirement a signed-in check is linked to. Never throws. */
export async function runSignedInUnits(input: { dispatch: SignedInDispatch; run: SignedInUnitRunner | undefined; signal: AbortSignal }): Promise<SignedInUnitRow[]> {
  const entries = signedInUnitsOf(input.dispatch.checks, claimsOf(input.dispatch));
  const app = verifiedAppOf(input.dispatch);
  const rows: SignedInUnitRow[] = [];
  for (const [index, entry] of entries.entries()) {
    const notRun = (reason: SignedInRowNotRunReason): SignedInUnitRow => ({ claimId: entry.claimId, status: "not_run", reason });
    if (entry.unit === undefined) { rows.push(notRun("check_shape")); continue; }
    if (index >= SIGNED_IN_UNITS_MAX) { rows.push(notRun("too_many_checks")); continue; }
    if (input.run === undefined) { rows.push(notRun("worker_cannot_run")); continue; }
    try { rows.push(signedInRowOfResult(entry.claimId, await input.run({ unit: entry.unit, app, signal: input.signal }))); } catch { rows.push(notRun("host_failed")); }
  }
  return rows;
}

/** The runner for a host that has what a run needs: `context` gives, per unit, the host's side of the input (the checkout, started services, a port, a driver maker). */
export function signedInUnitRunnerOf<Session>(context: (unit: SignedInUnit) => Omit<SignedInHostRunInput<Session>, "app" | "roles" | "assertions" | "roleChecks" | "measures" | "claimText" | "signal">): SignedInUnitRunner {
  return ({ unit, app, signal }) => runSignedInOnHost<Session>({ ...context(unit), app, roles: unit.roles, assertions: unit.assertions, roleChecks: unit.roleChecks, ...(unit.measures === undefined ? {} : { measures: unit.measures }), claimText: unit.claimText, signal });
}
