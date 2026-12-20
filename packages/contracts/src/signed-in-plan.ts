// R3-2 wiring (op-integ-wire 1210): how a SIGNED-IN browser check travels from the approved plan to the proof table, the same way rung 2's signed-out page checks do.
//   plan `signedInChecks` -> dispatch `browserEvidenceSignedIn` (with the verified app and its `auth`) -> the worker runs one unit per requirement -> one row per unit in the evidence pack (`signedIn`, bound by `signedInFor` to the digest
//   of the checks the broker sent) -> the proof table recomputes the verdict here, from the plan's own frozen checks, and never from the worker's word.
//
// A signed-in check is a page check with a ROLE (`admin` or `member`): the same locators and expectations as rung 2 (a role and a name, or a text; never a selector), run on the base code and on the change as that role. The plan's
// checks are grouped by requirement into UNITS; a unit is one run of the signed-in runner (`runSignedInOnHost`), and its shape is what the runner's proof rule needs: for every role one to `SIGNED_IN_ROLE_POSITIVES_MAX`
// positive assertions and exactly one negative (`signedInRoleCheckIssues`; BV6 lifted "exactly one positive"). A unit of any other shape is not run: it reads "Couldn't check: ...".
//
// The proof of a requirement from its unit's row is `signedInProofOf` (signed-in-check.ts): Proven only when a positive assertion FAILED on the base for a role, passed on the change, names what the requirement names, and another
// role's negative says the same element is not there (the admin/member contrast). Every other reading is "checked, not proven", "not proven" (a failure), or "Couldn't check: <reason>". A requirement a signed-in scenario was planned for
// and that has no row, no unit or a row kept for other checks reads "Couldn't check" too: never Proven, never silently missing.
// Browser-safe and pure.
import { z } from "zod";
import { isBrowserEvidenceRoute } from "./browser-evidence.js";
import { E2E_SIGNED_IN_ROLES } from "./e2e-node.js";
import { LEDGER_VERDICT_WORDS, isLedgerVerdictReason, type LedgerVerdictReason } from "./proof-ledger.js";
import { PAGE_EXPECTATIONS_MAX, PageExpectationSchema, isPositivePageExpectation, type PageAssertion } from "./page-checks.js";
import { pageMeasureCheckFields } from "./page-measures.js";
import { AuthFactsSchema } from "./project-profile.js";
import type { ScenarioProofResult } from "./scenario-proof.js";
import { SignInMarkSchema, type SignInMark } from "./sign-in-mark.js";
import { SignUpSetupSchema } from "./signed-in-sign-up-setup.js";
import type { SignedInRoleMeasureAssertion } from "./signed-in-measure.js";
import { SIGNED_IN_ASSERTIONS_MAX, SIGNED_IN_ROLE_POSITIVES_MAX, SIGNED_IN_WORDS, SignedInSideSchema, signedInProofOf, signedInRoleCheckIssues, type SignedInProofInput, type SignedInReason, type SignedInRole, type SignedInRoleCheck, SessionPathSchema } from "./signed-in-check.js";

/** Most signed-in checks a plan holds, and most units (requirements) a task runs: each unit starts the app on both sides. */
export const SIGNED_IN_CHECKS_MAX = 6;
export const SIGNED_IN_UNITS_MAX = 3;
export const SIGNED_IN_CHECK_ID = /^sc[1-9]$/u;
const ClaimRef = z.string().min(1).max(60);
export const SIGNED_IN_ROLE_NAMES = E2E_SIGNED_IN_ROLES;

/** The plan's member: one page as one role, what that role must see (a positive) or must not (a negative), and the requirements it proves. */
export const SignedInCheckSchema = z.object({
  id: z.string().regex(SIGNED_IN_CHECK_ID, "should be sc1, sc2 and so on"),
  proves: z.array(ClaimRef).min(1).max(10),
  role: z.enum(SIGNED_IN_ROLE_NAMES),
  route: z.string().refine(isBrowserEvidenceRoute, "a path on the app's own origin"),
  expect: z.array(PageExpectationSchema).min(1).max(PAGE_EXPECTATIONS_MAX),
}).strict();
export type SignedInCheck = z.infer<typeof SignedInCheckSchema>;

export const SignedInChecksSchema = z.array(SignedInCheckSchema).min(1).max(SIGNED_IN_CHECKS_MAX).superRefine((checks, context) => {
  if (new Set(checks.map((check) => check.id)).size !== checks.length) context.addIssue({ code: "custom", message: "each signed-in check id is used once" });
  if (checks.reduce((sum, check) => sum + check.expect.length, 0) > SIGNED_IN_ASSERTIONS_MAX) context.addIssue({ code: "custom", message: `signed-in checks hold at most ${String(SIGNED_IN_ASSERTIONS_MAX)} expectations in all` });
});

/**
 * BV1 (shape) and BV6 (units and proof, `signed-in-measure.ts`): a signed-in MEASURE check, the signed-in twin of a plan's `pageMeasures` (`page-measures.ts`): one page as one role, at one screen size, with typed steps after
 * the sign-in and before the reads. The step program reads it (`signed-in-step.ts`) and `signedInMeasureProofOf` judges it. Not yet a member of the plan document, the dispatch or the proof table (that wiring follows BV4's
 * review hook), so nothing reads it in a task yet, and it cannot carry a proof.
 */
export const SIGNED_IN_MEASURE_CHECK_ID = /^sm[1-9]$/u;
export const SignedInMeasureCheckSchema = z.object({ id: z.string().regex(SIGNED_IN_MEASURE_CHECK_ID, "should be sm1, sm2 and so on"), role: z.enum(SIGNED_IN_ROLE_NAMES), ...pageMeasureCheckFields }).strict();
export type SignedInMeasureCheck = z.infer<typeof SignedInMeasureCheckSchema>;
export const SignedInMeasureChecksSchema = z.array(SignedInMeasureCheckSchema).min(1).max(SIGNED_IN_CHECKS_MAX).superRefine((checks, context) => {
  if (new Set(checks.map((check) => check.id)).size !== checks.length) context.addIssue({ code: "custom", message: "each signed-in measure check id is used once" });
  if (checks.reduce((sum, check) => sum + check.expect.length, 0) > SIGNED_IN_ASSERTIONS_MAX) context.addIssue({ code: "custom", message: `signed-in measure checks hold at most ${String(SIGNED_IN_ASSERTIONS_MAX)} expectations in all` });
});

// ---- units

/** `measures` (BVW2): the signed-in measure assertions of a measure unit (`signedInMeasureRunUnitOf`); such a unit has no page assertions and no role checks. Absent on a page unit. */
export type SignedInUnit = Readonly<{ claimId: string; claimText: string; roles: SignedInRole[]; assertions: PageAssertion[]; roleChecks: SignedInRoleCheck[]; checkIds: string[]; measures?: SignedInRoleMeasureAssertion[] }>;
export type SignedInUnitEntry = Readonly<{ claimId: string; claimText: string; /** Undefined when the checks linked to the requirement are not the shape the runner needs. */ unit: SignedInUnit | undefined }>;

/** The assertion id of the nth expectation (from 1) of the nth check (from 1): the runner's own id shape, never the check's. */
const assertionIdOf = (checkNumber: number, expectationNumber: number): string => `pc${String(checkNumber)}.${String(expectationNumber)}`;

function unitOf(claim: { claimId: string; text: string }, checks: readonly SignedInCheck[], all: readonly SignedInCheck[]): SignedInUnit | undefined {
  const roleNames = [...new Set(checks.map((check) => check.role))];
  const assertions: PageAssertion[] = [];
  const roleChecks: SignedInRoleCheck[] = [];
  for (const role of roleNames) {
    const mine = checks.filter((check) => check.role === role).flatMap((check) => {
      const number = all.indexOf(check) + 1;
      return check.expect.map((expectation, index) => ({ ...expectation, id: assertionIdOf(number, index + 1), route: check.route }));
    });
    const positives = mine.filter((entry) => isPositivePageExpectation(entry.kind));
    const negatives = mine.filter((entry) => !isPositivePageExpectation(entry.kind));
    if (positives.length < 1 || positives.length > SIGNED_IN_ROLE_POSITIVES_MAX || negatives.length !== 1) return undefined;
    for (const entry of mine) assertions.push({ id: entry.id, route: entry.route, kind: entry.kind, by: entry.by, ...(entry.equals === undefined ? {} : { equals: entry.equals }) });
    const [first, ...more] = positives;
    roleChecks.push({ profileId: role, positive: first!.id, ...(more.length === 0 ? {} : { morePositives: more.map((entry) => entry.id) }), negative: negatives[0]!.id });
  }
  const roles: SignedInRole[] = roleNames.map((role) => ({ profileId: role, roleRef: role, tenantRef: "rovara" }));
  if (roles.length < 2 || roles.length > 4 || signedInRoleCheckIssues({ roles }, roleChecks, assertions).length > 0) return undefined;
  return { claimId: claim.claimId, claimText: claim.text, roles, assertions, roleChecks, checkIds: checks.map((check) => check.id) };
}

/** One entry per requirement a signed-in check is linked to, in the order of `claims`. A requirement no check is linked to has none. */
export function signedInUnitsOf(checks: readonly SignedInCheck[] | undefined, claims: ReadonlyArray<{ claimId: string; text: string }>): SignedInUnitEntry[] {
  const held = checks ?? [];
  return claims.flatMap((claim) => {
    const linked = held.filter((check) => check.proves.includes(claim.claimId));
    return linked.length === 0 ? [] : [{ claimId: claim.claimId, claimText: claim.text, unit: unitOf(claim, linked, held) }];
  });
}

// ---- the dispatch (what the broker sends the worker; no secret, no value: names and facts only)

const AppEnvEntry = z.object({ name: z.string().min(1).max(256), kind: z.enum(["rovara_makes", "safe_fake", "person"]) }).strict();
/** The verified app of the project's profile, as the host's signed-in runner reads it (the start Get ready proved, and the auth facts the scan read). Sent only for an app whose start was verified. */
export const SignedInDispatchAppSchema = z.object({
  start: z.string().max(2000), port: z.number().int().min(1).max(65_535), health: z.string().max(2048), pages: z.array(z.string().max(300)).max(100), services: z.array(z.string().max(200)).max(50),
  env: z.array(AppEnvEntry).max(200), framework: z.string().max(64).optional(),
}).strict();
export const SignedInDispatchSchema = z.object({
  schemaVersion: z.literal("signed-in-dispatch/v1"),
  /** The plan's signed-in page checks. BVW2: may be absent when the dispatch carries signed-in measure checks only (an older worker is never sent such a dispatch: the measures are stripped for it, and nothing is left to send). */
  checks: SignedInChecksSchema.optional(),
  /**
   * BVW2: the APPROVED plan's signed-in measure checks (`signedInMeasures`), run by the same runner, one unit per requirement after the page units. Sent only to a worker whose /ping lists `task.signedInMeasures.v1` (its runner and
   * executor image read them); the dispatcher strips them for any other worker, and they then read "Couldn't check".
   */
  measures: SignedInMeasureChecksSchema.optional(),
  /** The requirements the checks prove, in the plan's own words (a requirement's text names what the check must name; the worker's runner reads it). The broker recomputes every verdict from the plan, never from these. */
  claims: z.array(z.object({ claimId: ClaimRef, text: z.string().min(1).max(500).regex(/^[^\p{Cc}\p{Cf}]*$/u, "one plain line") }).strict()).min(1).max(SIGNED_IN_CHECKS_MAX * 2),
  app: SignedInDispatchAppSchema,
  /** The named auth fields only (`AuthFactsSchema` drops an extra key): an extra key of the profile is dropped here, not sent to the worker. */
  auth: AuthFactsSchema,
  /** Path b: how each test account is made, from the APPROVED plan's `signUpSetup`. Sent only to a worker that lists `SIGNED_IN_SIGN_UP_FEATURE`; absent for any other plan. */
  signUp: SignUpSetupSchema.optional(),
}).strict().superRefine((dispatch, context) => {
  if (dispatch.checks === undefined && dispatch.measures === undefined) context.addIssue({ code: "custom", path: ["checks"], message: "a signed-in dispatch carries signed-in checks, signed-in measure checks, or both" });
});
export type SignedInDispatch = z.infer<typeof SignedInDispatchSchema>;
/** What the broker reads from the profile for a dispatch: the verified app and its sign-in facts. */
export type SignedInDispatchApp = Pick<SignedInDispatch, "app" | "auth">;
/** The worker feature that runs a signed-in unit: sent only to a worker whose /ping lists it (an older worker's strict parse would refuse the field), and listed only while the host has a runner for it. */
export const BROWSER_EVIDENCE_SIGNED_IN_FEATURE = "task.browserEvidenceSignedIn.v1" as const;
/**
 * The worker feature that says a REAL signed-in runner (`signedInUnitRunner`) is injected on that worker. `BROWSER_EVIDENCE_SIGNED_IN_FEATURE` only says the worker parses the checks and keeps a row for each (without a runner every row reads
 * "Couldn't check", and weakest-wins then holds back a requirement a plain test would have proved). So the planner is asked for `signedInChecks` only for a worker that lists THIS feature, which a worker advertises only while a runner is set.
 */
export const SIGNED_IN_RUNNER_FEATURE = "task.signedInRunner.v1" as const;
/** The worker feature that says its signed-in runner also runs the plan's sign-up setup (path b): it parses `signUp` in the dispatch and the `signUpSetup` member of a plan. Without it the planner is not asked for the setup and the field is not sent. */
export const SIGNED_IN_SIGN_UP_FEATURE = "task.signedInSignUp.v1" as const;

// ---- the rows the worker keeps (verdict data only: ids and results, never a page's text)

/** Why a unit has no verdicts: a reason of the runner that is a "couldn't check", or one of this wiring's own. */
export const SIGNED_IN_ROW_NOT_RUN_REASONS = [
  "app_did_not_start", "sign_in_failed", "session_path_not_available", "assertion_not_run", "egress_attempted", "output_leak", "recipe_refused", "stand_in_unavailable", "stand_in_failed", "sandbox_services_missing", "no_session_path", "host_failed",
  "worker_cannot_run", "check_shape", "too_many_checks",
] as const;
export type SignedInRowNotRunReason = (typeof SIGNED_IN_ROW_NOT_RUN_REASONS)[number];
export const SignedInUnitRowSchema = z.discriminatedUnion("status", [
  z.object({ claimId: ClaimRef, status: z.literal("ran"), sessionPath: SessionPathSchema, /** How the run signed in (a Rovara stand-in for a hosted service, or the app's own). REQUIRED: a "ran" row with no mark is refused, because an older executor's stand-in run would otherwise read as the app's real sign-in. */ signIn: SignInMarkSchema, sides: z.object({ base: SignedInSideSchema, candidate: SignedInSideSchema }).strict() }).strict(),
  z.object({ claimId: ClaimRef, status: z.literal("not_run"), reason: z.enum(SIGNED_IN_ROW_NOT_RUN_REASONS) }).strict(),
]);
export type SignedInUnitRow = z.infer<typeof SignedInUnitRowSchema>;
export const SIGNED_IN_ROWS_MAX = SIGNED_IN_CHECKS_MAX;

// ---- the verdict of a requirement

export type SignedInProofReason = SignedInReason | "worker_cannot_run" | "check_shape" | "too_many_checks" | "no_verdict" | "no_check_planned" | LedgerVerdictReason;
export interface SignedInRequirementVerdict { claimId: string; result: ScenarioProofResult; reason: SignedInProofReason; /** How the check signed in; set for a stand-in, so that no surface words it as the real service. */ signIn?: SignInMark }

const OWN_WORDS: Readonly<Record<"worker_cannot_run" | "check_shape" | "too_many_checks" | "no_verdict" | "no_check_planned", string>> = {
  worker_cannot_run: "Couldn't check: Rovara's signed-in browser check cannot run for this task yet.",
  check_shape: "Couldn't check: a signed-in check needs an admin and a member, each with one to four things they see and one thing they must not see.",
  too_many_checks: "Couldn't check: there were more signed-in checks than Rovara runs at once.",
  no_verdict: "Couldn't check: the signed-in browser check did not run for this change.",
  no_check_planned: "Couldn't check: the plan asks for a signed-in scenario but names no signed-in browser check to run.",
};
/** The fixed sentence of a signed-in verdict; a "couldn't check" reads "Couldn't check: ..." like the other kinds. */
export function signedInProofWords(reason: SignedInProofReason): string {
  // P1: a planned check no run took, with the ledger's reason (`proof-ledger.ts`).
  if (isLedgerVerdictReason(reason)) return LEDGER_VERDICT_WORDS[reason];
  return reason in OWN_WORDS ? OWN_WORDS[reason as keyof typeof OWN_WORDS] : SIGNED_IN_WORDS[reason as SignedInReason];
}
export const SIGNED_IN_PROOF_LABEL = "Browser check as a test admin and a test member";

const COULDNT: ReadonlySet<string> = new Set(["app_did_not_start", "sign_in_failed", "session_path_not_available", "assertion_not_run", "egress_attempted", "output_leak", "recipe_refused", "stand_in_unavailable", "stand_in_failed", "sandbox_services_missing", "no_session_path", "host_failed"]);

function verdictOfRow(entry: SignedInUnitEntry & { unit: SignedInUnit }, row: SignedInUnitRow | undefined): { result: ScenarioProofResult; reason: SignedInProofReason; signIn?: SignInMark } {
  if (row === undefined) return { result: "could_not_check", reason: "no_verdict" };
  if (row.status === "not_run") return { result: "could_not_check", reason: row.reason };
  const { unit } = entry;
  const input: SignedInProofInput = { claimText: unit.claimText, recipe: { roles: unit.roles }, assertions: unit.assertions, roleChecks: unit.roleChecks, base: row.sides.base, candidate: row.sides.candidate };
  const proof = signedInProofOf(input);
  if (proof.status === "proven") return { result: "proven", reason: "proven", ...(row.signIn.by === "standin" ? { signIn: row.signIn } : {}) };
  if (proof.status === "not_proven") return { result: proof.reason === "candidate_fails" ? "failed" : "checked_not_proven", reason: proof.reason };
  return { result: "could_not_check", reason: COULDNT.has(proof.reason) ? proof.reason : "no_verdict" };
}

/**
 * One verdict per requirement a signed-in check is linked to, or that a signed-in scenario was planned for (`plannedClaimIds`: the requirements whose planned proof needs a signed-in browser check). `rows` are the worker's, already
 * read for exactly this code and exactly these checks (`undefined`: none were kept, and every unit reads "Couldn't check"). Pure.
 */
export function signedInRequirementProofOf(input: { checks: readonly SignedInCheck[] | undefined; claims: ReadonlyArray<{ claimId: string; text: string }>; plannedClaimIds?: readonly string[] | undefined; rows: readonly SignedInUnitRow[] | undefined }): SignedInRequirementVerdict[] {
  const entries = signedInUnitsOf(input.checks, input.claims);
  const out: SignedInRequirementVerdict[] = [];
  entries.forEach((entry, index) => {
    if (entry.unit === undefined) { out.push({ claimId: entry.claimId, result: "could_not_check", reason: "check_shape" }); return; }
    if (index >= SIGNED_IN_UNITS_MAX) { out.push({ claimId: entry.claimId, result: "could_not_check", reason: "too_many_checks" }); return; }
    out.push({ claimId: entry.claimId, ...verdictOfRow({ ...entry, unit: entry.unit }, input.rows?.find((row) => row.claimId === entry.claimId)) });
  });
  const planned = (input.plannedClaimIds ?? []).filter((claimId) => !entries.some((entry) => entry.claimId === claimId));
  for (const claimId of [...new Set(planned)]) if (input.claims.some((claim) => claim.claimId === claimId)) out.push({ claimId, result: "could_not_check", reason: "no_check_planned" });
  const order = input.claims.map((claim) => claim.claimId);
  return out.sort((left, right) => order.indexOf(left.claimId) - order.indexOf(right.claimId));
}
