// R3-2: the signed-in page check of one run, on the e2e host's executor, with no repo contract.
//
// The run starts the app for the base code and then for the change (the same two sides as rung 2's page checks), signs each role in by the recipe's session path, evaluates the plan's frozen assertions for that role on that
// side, and hands the two sides to the pure rule (`signedInProofOf`, contracts). This file owns the order of those steps and four guards; the driver (`signed-in-chromium.ts` in the executor, a fake in a test) owns the
// browser and the app process.
//   - A sign-in that does not work is the result "couldn't check", never a fail: the driver says `failed` or `unavailable`, and the rule reads both as "couldn't check".
//   - Every value a session path issues or mints is told to the register BEFORE it is used (`registerIssued`), so nothing the run writes can carry one.
//   - Nothing leaves the run but verdicts: a driver's diagnostic line is redacted, and a line that held a value of the run (an account or a session value, in any spelling) ends the run as "couldn't check: output_leak" with the
//     line and the sides dropped. The finished output is scanned once more as bytes.
//   - The app is only started with env the recipe allows (`signedInAppEnv`, host side), and a run whose env points outside the run's network never starts (`recipe_refused`).
// The check writes nothing to the customer's repo and holds no value of the run after it returns.
//
// BVW2: a unit may also carry signed-in MEASURE assertions (`measures`, `signed-in-measure.ts`), or only those. Each role that has some is signed in the same way and, after its page assertions, the driver reads them (`measureRole`: the
// typed steps after the sign-in, then BV1's reads). The run keeps them as the measure sides (`measureSides`: numbers, booleans and enums per role, and the policy they were measured under); the broker judges them with
// `signedInMeasureProofOf`. A role whose sign-in failed has no reads, and the leak scan covers the measure sides as it covers the output.
import {
  APP_SIGN_IN, SIGNED_IN_PATH_WORDS, type SignedInMeasureAssertion, type SignedInMeasureRead, type SignedInMeasureSide, type SignedInRoleMeasureAssertion, SIGNED_IN_WORDS, SignedInRecordSchema, SignedInRunOutputSchema, signedInProofOf, signedInRoleAssertionIdsOf, signedInRoleCheckIssues, signedInSentenceOf,
  type SessionPath, type SignInMark, type SignedInAssertionResult, type SignedInPageAssertion, type SignedInProof, type SignedInRecipe, type SignedInRecord, type SignedInRoleCheck, type SignedInRunOutput, type SignedInSide,
} from "@agentx/contracts";
import { externalEnvNames } from "./signed-in-egress.js";
import type { SignedInIssuedValue, SignedInSecrets } from "./signed-in-secrets.js";

export type SignedInSideName = "base" | "candidate";
/** What a driver hands back for one sign-in. `session` is opaque to this file. `detail` is a diagnostic line for the log: it is redacted and scanned here. */
export type SignedInSignInResult<Session> =
  | Readonly<{ status: "ok"; session: Session; issued: readonly SignedInIssuedValue[]; detail?: string }>
  | Readonly<{ status: "failed" | "unavailable"; issued?: readonly SignedInIssuedValue[]; detail?: string }>;

export type SignedInDriver<Session> = Readonly<{
  startApp(side: SignedInSideName, env: Readonly<Record<string, string>>): Promise<"ready" | "app_did_not_start" | "time_limit">;
  stopApp(side: SignedInSideName): Promise<void>;
  /** Connections the app's own process tried to open outside the run's network on this side (counted by the host's network, never by the app). */
  egressAttempts(side: SignedInSideName): number;
  /** Requests the browser tried to make outside the app's origin, refused. */
  blockedBrowserRequests(): number;
  signIn(input: { side: SignedInSideName; path: SessionPath; recipe: SignedInRecipe; roleProfileId: string }): Promise<SignedInSignInResult<Session>>;
  /** `group` is every assertion of this role: the driver may read those on one page together, so that a "hidden" is read after the same page has shown what the role's positive looks for (rung 2's way). */
  evaluate(session: Session, assertion: SignedInPageAssertion, group?: readonly SignedInPageAssertion[]): Promise<SignedInAssertionResult>;
  /**
   * BVW2: reads the role's signed-in measure assertions in the session (their typed steps after the sign-in, then the reads), and says the policy they were measured under. An assertion with no read is "couldn't check" for the rule.
   * Absent on a driver that cannot measure: every measure of the run then has no read.
   */
  measureRole?(session: Session, assertions: readonly SignedInMeasureAssertion[]): Promise<{ policyId?: string | undefined; reads: ReadonlyMap<string, SignedInMeasureRead> }>;
  closeSession(session: Session): Promise<void>;
}>;

export type SignedInCheckInput<Session> = Readonly<{
  recipe: SignedInRecipe;
  /** The approved plan's frozen assertions (rung 2's `pageAssertionsOf(plan.pageChecks)`) and each role's two. */
  assertions: readonly SignedInPageAssertion[];
  roleChecks: readonly SignedInRoleCheck[];
  /** BVW2: the unit's signed-in measure assertions, each with its role (`signedInMeasureAssertionsOf`). A unit may have only these (no page assertions). Absent: none. */
  measures?: readonly SignedInRoleMeasureAssertion[] | undefined;
  claimText: string;
  /** The env the host starts the app with (`signedInAppEnv`). Checked here for an address outside the run's network. */
  appEnv: Readonly<Record<string, string>>;
  /** The run's own services (their names on the internal network), so that a database URL is not read as an outside address. */
  serviceHosts?: readonly string[];
  secrets: SignedInSecrets;
  driver: SignedInDriver<Session>;
  /** What the sandbox ran to sign in (the hooks' records), read once after both sides ran. It goes into the output for the proof record; an entry that does not fit the schema is dropped, never repaired. */
  record?: () => SignedInRecord;
  /** How this run signs in: the app's own sign-in (the default), or a Rovara stand-in for a hosted service. Written onto the result, so that every surface that words it reads it from the data. */
  signIn?: SignInMark;
  /** Runs before anything starts and again when the run ends (a stale helper is swept before the result is published). A throw ends the run "couldn't check": a helper that cannot be removed is a bypass left behind. */
  housekeeping?: () => Promise<void>;
  signal?: AbortSignal;
}>;

export type SignedInCheckResult = Readonly<{
  proof: SignedInProof;
  /** The run's output: fixed shape, verdicts and counts only. */
  output: SignedInRunOutput;
  /** Diagnostic lines, redacted and clean of every value of the run; empty when the run was dropped for a leak. */
  diagnostics: readonly string[];
  /** BVW2: the measure sides of a unit that carried measure assertions and ran (typed values per role only). Absent otherwise, and dropped with the output on a leak. */
  measureSides?: Readonly<{ base: SignedInMeasureSide; candidate: SignedInMeasureSide }>;
}>;

const EMPTY_SIDE: SignedInSide = { app: "app_did_not_start", roles: {}, egressAttempts: 0 };

/** The result of a run that ends "couldn't check" for a reason that is not a verdict of the sides: fixed words and counts, no sides. */
export function signedInCouldntCheck(path: SessionPath, reason: "host_failed" | "output_leak" | "recipe_refused" | "session_path_not_available" | "stand_in_unavailable" | "stand_in_failed" | "egress_attempted" | "sandbox_services_missing" | "no_session_path" | "app_did_not_start" | "issued_not_registered", counts: { blocked: number; egress: number } = { blocked: 0, egress: 0 }, signIn: SignInMark = APP_SIGN_IN): SignedInCheckResult {
  const proof: SignedInProof = { status: "couldnt_check", reason, sentence: SIGNED_IN_WORDS[reason] };
  return { proof, diagnostics: [], output: { schemaVersion: "signed-in-run/v1", ...proof, sessionPath: path, signIn, blockedBrowserRequests: counts.blocked, egressAttempts: counts.egress, sessionPathWords: SIGNED_IN_PATH_WORDS[path] } };
}

/** BVW2: a unit the run refuses before anything starts: a page unit whose roles and assertions are not well formed, or a measure assertion whose role is not one of the recipe's. A unit of measure assertions only has no page roles to check. */
function unitRefused(input: Pick<SignedInCheckInput<unknown>, "recipe" | "roleChecks" | "assertions" | "measures">): boolean {
  const measures = input.measures ?? [];
  const pageChecked = input.roleChecks.length > 0 || measures.length === 0;
  if (pageChecked && signedInRoleCheckIssues(input.recipe, input.roleChecks, input.assertions).length > 0) return true;
  return measures.some((measure) => !input.recipe.roles.some((role) => role.profileId === measure.role));
}

/**
 * BVW2: one side's measure side from its roles' reads. One policy for the whole side: roles measured under different policies (or none said) leave it unset, which the rule reads as "couldn't check" (`policy_mismatch`).
 */
function measureSideOf(app: "ready" | "app_did_not_start" | "time_limit", reads: ReadonlyArray<readonly [string, { measure?: SignedInMeasureSide["roles"][string]; policyId?: string | undefined }]>, egressAttempts: number): SignedInMeasureSide {
  const measured = reads.flatMap(([id, read]) => (read.measure === undefined ? [] : [[id, read] as const]));
  const policies = new Set(measured.filter(([, read]) => read.measure?.signIn === "ok").map(([, read]) => read.policyId));
  const [policyId] = [...policies];
  return { app, roles: Object.fromEntries(measured.map(([id, read]) => [id, read.measure!])), egressAttempts, ...(policies.size === 1 && policyId !== undefined ? { policyId } : {}) };
}

/**
 * Runs the check. Never throws for a driver's failure: a throw from the driver is a sign-in that did not work or an assertion with no verdict. An abort ends the run by throwing, and the sweep still runs: whatever way the run ends
 * (a result, an abort, a throw), the helpers it wrote into the checkout are removed before the caller sees it.
 */
export async function runSignedInCheck<Session>(input: SignedInCheckInput<Session>): Promise<SignedInCheckResult> {
  const path = input.recipe.sessionPath;
  const signIn = input.signIn ?? APP_SIGN_IN;
  const housekeeping = async (): Promise<boolean> => { try { await input.housekeeping?.(); return true; } catch { return false; } };
  if (!(await housekeeping())) return signedInCouldntCheck(path, "session_path_not_available", { blocked: 0, egress: 0 }, signIn);
  let result: SignedInCheckResult;
  let swept: boolean | undefined;
  try {
    result = await runChecked(input, signIn);
    // Before the result is published: nothing the run wrote into the checkout is left behind.
    swept = await housekeeping();
  } finally {
    // An abort (or any throw) skips the line above: the sweep still runs, and its own failure never hides the abort.
    if (swept === undefined) await housekeeping();
  }
  return swept ? result : signedInCouldntCheck(path, "session_path_not_available", { blocked: 0, egress: 0 }, signIn);
}

async function runChecked<Session>(input: SignedInCheckInput<Session>, signIn: SignInMark): Promise<SignedInCheckResult> {
  const { recipe, driver, secrets } = input;
  const path = recipe.sessionPath;
  const none = { blocked: 0, egress: 0 };
  // The recipe and the plan's assertions must be well formed, and the app's env must stay inside the run's network, before anything starts.
  const measures = input.measures ?? [];
  if (unitRefused(input) || externalEnvNames(input.appEnv, input.serviceHosts).length > 0) return signedInCouldntCheck(path, "recipe_refused", none, signIn);

  const diagnostics: string[] = [];
  let leaked = false;
  let unavailable = false;
  const note = (detail: string | undefined) => {
    if (detail === undefined) return;
    const clean = secrets.redact(detail);
    if (clean !== detail || secrets.scan(new TextEncoder().encode(detail))) leaked = true;
    diagnostics.push(clean.slice(0, 500));
  };
  const tell = (values: readonly SignedInIssuedValue[] | undefined) => { if (values !== undefined && values.length > 0) secrets.registerIssued(values); };
  const assertionById = new Map(input.assertions.map((assertion) => [assertion.id, assertion]));

  // Every role the unit reads, in the recipe's order: a role with page assertions, measure assertions or both signs in once per side.
  const roleIds = recipe.roles.map((role) => role.profileId).filter((id) => input.roleChecks.some((check) => check.profileId === id) || measures.some((measure) => measure.role === id));
  const measureSides: Partial<Record<SignedInSideName, SignedInMeasureSide>> = {};

  /** One role's measure reads in its session (none for a role with no measure, a driver that cannot measure, or a read that threw). */
  const measureRole = async (session: Session, profileId: string): Promise<{ policyId?: string | undefined; reads: Record<string, SignedInMeasureRead> }> => {
    const mine = measures.filter((measure) => measure.role === profileId).map(({ id, route, viewport, steps, expectation }) => ({ id, route, viewport, steps, expectation }));
    if (mine.length === 0 || driver.measureRole === undefined) return { reads: {} };
    try {
      const answered = await driver.measureRole(session, mine);
      return { policyId: answered.policyId, reads: Object.fromEntries([...answered.reads].filter(([id]) => mine.some((measure) => measure.id === id))) };
    } catch { return { reads: {} }; }
  };

  type RoleRead = { page?: { signIn: "ok" | "failed"; assertions: Record<string, SignedInAssertionResult> }; measure?: SignedInMeasureSide["roles"][string]; policyId?: string | undefined };

  /** One role on the side whose app is up: its sign-in, then its page assertions, then (BVW2) its measure assertions, in one session. */
  const readRole = async (side: SignedInSideName, profileId: string): Promise<RoleRead> => {
    const check = input.roleChecks.find((item) => item.profileId === profileId);
    const hasMeasures = measures.some((measure) => measure.role === profileId);
    let signed: SignedInSignInResult<Session>;
    try { signed = await driver.signIn({ side, path, recipe, roleProfileId: profileId }); } catch { signed = { status: "failed" }; }
    tell(signed.issued);
    note(signed.detail);
    if (signed.status === "unavailable") unavailable = true;
    if (signed.status !== "ok") return { ...(check === undefined ? {} : { page: { signIn: "failed", assertions: {} } }), ...(hasMeasures ? { measure: { signIn: "failed", measures: {} } } : {}) };
    const results: Record<string, SignedInAssertionResult> = {};
    try {
      const group = check === undefined ? [] : signedInRoleAssertionIdsOf(check).map((id) => assertionById.get(id)!);
      for (const assertion of group) {
        try { results[assertion.id] = await driver.evaluate(signed.session, assertion, group); } catch { results[assertion.id] = "not_run"; }
      }
      const read = hasMeasures ? await measureRole(signed.session, profileId) : undefined;
      return { ...(check === undefined ? {} : { page: { signIn: "ok", assertions: results } }), ...(read === undefined ? {} : { measure: { signIn: "ok", measures: read.reads }, policyId: read.policyId }) };
    } finally { await driver.closeSession(signed.session).catch(() => undefined); }
  };

  const runSide = async (side: SignedInSideName): Promise<SignedInSide> => {
    let app: Awaited<ReturnType<typeof driver.startApp>>;
    try { app = await driver.startApp(side, input.appEnv); } catch { app = "app_did_not_start"; }
    const reads: Array<[string, RoleRead]> = [];
    try {
      if (app !== "ready") return { ...EMPTY_SIDE, app };
      for (const profileId of roleIds) {
        input.signal?.throwIfAborted();
        reads.push([profileId, await readRole(side, profileId)]);
      }
      const egressAttempts = driver.egressAttempts(side);
      return { app: "ready", roles: Object.fromEntries(reads.flatMap(([id, read]) => (read.page === undefined ? [] : [[id, read.page]]))), egressAttempts };
    } finally {
      if (measures.length > 0) measureSides[side] = measureSideOf(app, reads, app === "ready" ? driver.egressAttempts(side) : 0);
      await driver.stopApp(side).catch(() => undefined);
    }
  };

  const base = await runSide("base");
  const candidate = await runSide("candidate");
  const counts = { blocked: driver.blockedBrowserRequests(), egress: base.egressAttempts + candidate.egressAttempts };
  if (leaked) return signedInCouldntCheck(path, "output_leak", counts, signIn);
  if (unavailable) return signedInCouldntCheck(path, "session_path_not_available", counts, signIn);

  const recorded = input.record === undefined ? undefined : SignedInRecordSchema.safeParse(input.record());
  const record = recorded?.success === true && (recorded.data.roleCommands.length + recorded.data.mail.length + recorded.data.repoLogin.length + recorded.data.grants.length) > 0 ? recorded.data : undefined;
  const rule = signedInProofOf({ claimText: input.claimText, recipe, assertions: input.assertions, roleChecks: input.roleChecks, base, candidate });
  // The words of a proven result say, from the mark, that a stand-in was signed in to; every other sentence is the rule's own.
  const proof: SignedInProof = { ...rule, sentence: signedInSentenceOf(rule.reason, signIn) };
  const output = SignedInRunOutputSchema.parse({ schemaVersion: "signed-in-run/v1", ...proof, sessionPath: path, signIn, sides: { base, candidate }, blockedBrowserRequests: counts.blocked, egressAttempts: counts.egress, sessionPathWords: SIGNED_IN_PATH_WORDS[path], ...(record === undefined ? {} : { record }) });
  const sides = measureSides.base !== undefined && measureSides.candidate !== undefined ? { base: measureSides.base, candidate: measureSides.candidate } : undefined;
  // The finished output (and the measure sides), once more, as bytes: nothing of the run may be in it, in any spelling.
  if (secrets.scan(new TextEncoder().encode(JSON.stringify({ output, diagnostics, sides })))) return signedInCouldntCheck(path, "output_leak", counts, signIn);
  return { proof, output, diagnostics, ...(sides === undefined ? {} : { measureSides: sides }) };
}
