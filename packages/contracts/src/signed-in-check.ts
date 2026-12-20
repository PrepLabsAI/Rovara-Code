// R3-2 of the zero-setup browser proof (rung 3, RUNG3-SPIKE-1210.md section 4): signed-in page checks on the e2e host, with no repo contract.
//
// What a Rovara-derived recipe carries (never a file of the customer's repo): the seed profile, the session path (`a`, `b` or `c`), the name of the env the app signs its sessions with (Rovara picks its value per run), the
// synthetic roles, and, for a form sign-in, the labels of the app's own form. The e2e host keeps what it has: the per-run internal network, the per-run accounts and the session-secret register.
//
// The proof rule (`signedInProofOf`) is pure and written to be read next to rung 2's `pageCheckProofOf`: the same frozen plan assertions, the same base-against-change rule, the same sentences. What this rung adds is the role:
//   1. At least one positive and exactly one negative assertion per role (`signedInRoleCheckIssues`): the positives say what that role sees (BV6: up to `SIGNED_IN_ROLE_POSITIVES_MAX`, so a role can be shown to see
//      both the thing the requirement names and something that proves its sign-in worked), the negative says what it must not see.
//   2. Any sign-in that did not work, on either side, is "couldn't check": a base that failed at sign-in is never a failed positive. So is an app that did not start, an assertion with no verdict, an attempted egress and a
//      value of the run found in the output.
//   3. Candidate: every assertion of every role passed. A failure is "not proven".
//   4. Base: some positive assertion FAILED on the base code in the same run. A negative never proves: it passes on the base by nature.
//   5. Naming: the positive that carries the proof names what the requirement names (rung 2's rule).
//   6. Contrast: that positive's element is the one another role's negative says is NOT there ("the admin sees it, the member does not").
// Browser-safe and pure: nothing here imports a Node module, reads a file or runs anything.
import { z } from "zod";
import { PageAssertionSchema, PageLocatorSchema } from "./page-checks.js";
import { APP_SIGN_IN, SignInMarkSchema, signedInStandInWords, type SignInMark } from "./sign-in-mark.js";
import type { ProvenBy } from "./proof-record.js";
import { E2E_EXECUTOR_APP_ORIGIN, E2EExecutorAccountSchema } from "./e2e-executor.js";
import { E2E_ACCOUNTS_FILE_SEED_PROFILE } from "./e2e-node.js";
import { SIGNED_IN_ASSERTION_ID, SIGNED_IN_ASSERTION_RESULTS, assertionsNameTheClaimLike, isPositiveSignedInAssertion, type SignedInAssertionResult, type SignedInPageAssertion } from "./signed-in-check-reconcile.js";

export const SESSION_PATHS = ["a", "b", "c"] as const;
export const SessionPathSchema = z.enum(SESSION_PATHS);
export type SessionPath = z.infer<typeof SessionPathSchema>;

/** The most roles a signed-in recipe has, and the most assertions its run evaluates (rung 2's `PAGE_ASSERTIONS_MAX`). */
export const SIGNED_IN_ROLES_MAX = 4;
export const SIGNED_IN_ASSERTIONS_MAX = 20;
const PLAIN_ID = /^[a-z][a-z0-9-]{0,39}$/u;
const NO_HIDDEN = /^[^\p{Cc}\p{Cf}]*$/u;
const Label = z.string().min(1).max(80).regex(NO_HIDDEN, "one plain line");
/** An env name the host sets itself. Never one of the names that would change how the process is run or reached. */
const SecretEnv = z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/u).refine((name) => !/^(?:PATH|HOME|PWD|SHELL|NODE_OPTIONS|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|PORT)$/u.test(name), "not a process env name");

/** One synthetic account of the run: made per run, with a random password, in the app's own seed (`rovara-accounts-file/v1`). */
export const SignedInRoleSchema = z.object({
  profileId: z.string().regex(PLAIN_ID),
  roleRef: z.string().regex(PLAIN_ID),
  tenantRef: z.string().regex(PLAIN_ID),
}).strict();
export type SignedInRole = z.infer<typeof SignedInRoleSchema>;

/** The app's own sign-in form, found by the label a person reads and the name of its button: never a test id, never a selector. */
export const SignedInFormSchema = z.object({
  path: z.string().regex(/^\/[A-Za-z0-9._~\-/]{0,119}$/u).refine((path) => !path.includes("//") && !path.split("/").includes(".."), "a plain path"),
  emailLabel: Label,
  passwordLabel: Label,
  submitName: Label,
}).strict();
export type SignedInForm = z.infer<typeof SignedInFormSchema>;

/**
 * What shows a person IS signed in, by the page it is on: a link or button a signed-in person sees (its role and name, or its text), on a plain path (default `/`). Without one, the run looks for a sign-out control (a link or
 * button named "Sign out", "Log out"). A sign-in the page does not confirm this way is "couldn't check": a form that merely moved the person off the sign-in path is not a sign-in (FABLE-E2E-REVIEW-1211 2.7).
 */
export const SignedInMarkerSchema = z.object({
  path: z.string().regex(/^\/[A-Za-z0-9._~\-/]{0,119}$/u).refine((path) => !path.includes("//") && !path.split("/").includes(".."), "a plain path").optional(),
  by: PageLocatorSchema,
}).strict();
export type SignedInMarker = z.infer<typeof SignedInMarkerSchema>;

/**
 * The recipe Rovara derives from the verified project profile. `origin` is "project-profile" and nothing else: a recipe read from the customer's repo is not this recipe, and a key that names a repo file (a contract path, a
 * login script, a `.env` file) is refused by the strict shape. The network is the run's internal one and nothing leaves it: both are literals so that no recipe can ask for less. (That is the e2e host's own network; the hosted worker's sandbox sits behind the gateway allow-list instead, and its results say so: `SIGNED_IN_NETWORK_NOTE`.)
 */
export const SignedInRecipeSchema = z.object({
  schemaVersion: z.literal("signed-in-recipe/v1"),
  origin: z.literal("project-profile"),
  seedProfileId: z.literal(E2E_ACCOUNTS_FILE_SEED_PROFILE),
  sessionPath: SessionPathSchema,
  /** The env the app signs its sessions with (`NEXTAUTH_SECRET`, `SECRET_KEY`, `SESSION_SECRET`...). Its value is made per run by the host and registered as a session secret. Path `c` needs it. */
  secretEnv: SecretEnv.optional(),
  /** The cookie the app keeps its session in. Path `c` needs it: the minted value is set under this name. */
  sessionCookieName: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/u).optional(),
  /** The form of paths `a` and `b`. */
  form: SignedInFormSchema.optional(),
  /** What shows a person is signed in (see `SignedInMarkerSchema`). Optional: the default is a sign-out control. */
  signedInMarker: SignedInMarkerSchema.optional(),
  /** Path `c` for an app that signs in through a hosted service: the session is the one Rovara's stand-in makes for the role, so no signing secret or cookie name is needed. */
  hostedSession: z.literal(true).optional(),
  roles: z.array(SignedInRoleSchema).min(2).max(SIGNED_IN_ROLES_MAX),
  network: z.literal("internal"),
  egress: z.literal("none"),
}).strict().superRefine((recipe, context) => {
  if (new Set(recipe.roles.map((role) => role.profileId)).size !== recipe.roles.length) context.addIssue({ code: "custom", path: ["roles"], message: "each role has its own account profile" });
  if (recipe.sessionPath === "c" && recipe.hostedSession === true) return;
  if (recipe.hostedSession === true) context.addIssue({ code: "custom", path: ["hostedSession"], message: "a stand-in session is path c" });
  if (recipe.sessionPath === "c") {
    if (recipe.secretEnv === undefined) context.addIssue({ code: "custom", path: ["secretEnv"], message: "a minted session needs the env the app signs with" });
    if (recipe.sessionCookieName === undefined) context.addIssue({ code: "custom", path: ["sessionCookieName"], message: "a minted session needs the cookie it is set under" });
  } else {
    if (recipe.form === undefined) context.addIssue({ code: "custom", path: ["form"], message: "a sign-in through the app's own form needs the form" });
  }
});
export type SignedInRecipe = z.infer<typeof SignedInRecipeSchema>;

/** The most positive assertions one role has (BV6: "more than one positive per role"). */
export const SIGNED_IN_ROLE_POSITIVES_MAX = 4;

/**
 * One role's assertions, by the ids of the plan's page assertions: `positive` (the first), `morePositives` (BV6: the rest, absent when there is one) and the one `negative`. An executor or worker built before BV6 refuses
 * `morePositives` (the schema is strict), which reads as "couldn't check", never as a pass.
 */
export const SignedInRoleCheckSchema = z.object({
  profileId: z.string().regex(PLAIN_ID),
  positive: z.string().regex(SIGNED_IN_ASSERTION_ID),
  morePositives: z.array(z.string().regex(SIGNED_IN_ASSERTION_ID)).min(1).max(SIGNED_IN_ROLE_POSITIVES_MAX - 1).optional(),
  negative: z.string().regex(SIGNED_IN_ASSERTION_ID),
}).strict();
export type SignedInRoleCheck = z.infer<typeof SignedInRoleCheckSchema>;

/** Every positive assertion id of one role, the first one first. */
export const signedInRolePositivesOf = (check: Pick<SignedInRoleCheck, "positive" | "morePositives">): string[] => [check.positive, ...(check.morePositives ?? [])];
/** Every assertion id of one role: its positives, then its negative (the order a role's page is read in: a "hidden" is read after the positives of its page had their time). */
export const signedInRoleAssertionIdsOf = (check: Pick<SignedInRoleCheck, "positive" | "morePositives" | "negative">): string[] => [...signedInRolePositivesOf(check), check.negative];

const sameLocator = (a: SignedInPageAssertion["by"], b: SignedInPageAssertion["by"]): boolean => {
  const key = (by: SignedInPageAssertion["by"]) => ("name" in by ? `role:${by.role}:${by.name}` : `text:${by.text}`).replace(/\s+/gu, " ").trim().toLowerCase();
  return key(a) === key(b);
};

/** The problems of one role's assertions: it has exactly one role check, every positive is a visible or text assertion and the negative a hidden one. Marks the ids it uses. */
function roleIssues(profileId: string, roleChecks: readonly SignedInRoleCheck[], byId: ReadonlyMap<string, SignedInPageAssertion>, used: Set<string>): string[] {
  const checks = roleChecks.filter((check) => check.profileId === profileId);
  if (checks.length !== 1) return [`role ${profileId} has one role check: its positive assertions and one negative assertion`];
  const check = checks[0]!;
  const positives = signedInRolePositivesOf(check);
  const negative = byId.get(check.negative);
  const issues: string[] = [];
  if (positives.length > SIGNED_IN_ROLE_POSITIVES_MAX) issues.push(`role ${profileId} has at most ${String(SIGNED_IN_ROLE_POSITIVES_MAX)} positive assertions`);
  for (const id of positives) {
    const positive = byId.get(id);
    if (positive === undefined || !isPositiveSignedInAssertion(positive)) issues.push(`role ${profileId}: the positive assertion ${id} is a visible or text assertion of the plan`);
  }
  if (negative === undefined || isPositiveSignedInAssertion(negative)) issues.push(`role ${profileId}: the negative assertion is a hidden assertion of the plan`);
  for (const id of signedInRoleAssertionIdsOf(check)) {
    if (used.has(id)) issues.push(`assertion ${id} belongs to one role`);
    used.add(id);
  }
  return issues;
}

/** Plain-English problems in a run's roles, role checks and assertions: one or more positives and one negative per role, on a page each, and no assertion that is not a role's. */
export function signedInRoleCheckIssues(recipe: Pick<SignedInRecipe, "roles">, roleChecks: readonly SignedInRoleCheck[], assertions: readonly SignedInPageAssertion[]): string[] {
  const issues: string[] = [];
  const byId = new Map(assertions.map((assertion) => [assertion.id, assertion]));
  if (byId.size !== assertions.length) issues.push("assertion ids are unique");
  if (assertions.length > SIGNED_IN_ASSERTIONS_MAX) issues.push(`a run holds at most ${String(SIGNED_IN_ASSERTIONS_MAX)} assertions`);
  const used = new Set<string>();
  for (const role of recipe.roles) issues.push(...roleIssues(role.profileId, roleChecks, byId, used));
  for (const check of roleChecks) if (!recipe.roles.some((role) => role.profileId === check.profileId)) issues.push(`role checks name a role the recipe does not have: ${check.profileId}`);
  for (const assertion of assertions) if (!used.has(assertion.id)) issues.push(`assertion ${assertion.id} is not a role's`);
  return issues;
}

/** What one role's session did on one side: the sign-in, and one verdict per assertion of that role. */
export type SignedInRoleSide = Readonly<{ signIn: "ok" | "failed"; assertions: Readonly<Record<string, SignedInAssertionResult>> }>;
/** One side of the run (base or candidate), from the same run. Verdicts only: no page text, no cookie, no locator echoed back. */
export type SignedInSide = Readonly<{
  app: "ready" | "app_did_not_start" | "time_limit";
  roles: Readonly<Record<string, SignedInRoleSide>>;
  /** Connections the app's own process tried to open outside the run's network, counted by the host. */
  egressAttempts: number;
}>;

export const SIGNED_IN_STATUSES = ["proven", "not_proven", "couldnt_check"] as const;
export type SignedInStatus = (typeof SIGNED_IN_STATUSES)[number];
export const SIGNED_IN_REASONS = [
  "proven",
  "app_did_not_start", "sign_in_failed", "session_path_not_available", "assertion_not_run", "egress_attempted", "output_leak", "recipe_refused", "stand_in_unavailable", "stand_in_failed", "sandbox_services_missing", "no_session_path", "issued_not_registered",
  "candidate_fails", "passes_without_the_change", "test_does_not_name_it", "no_role_contrast",
  "host_failed",
] as const;
export type SignedInReason = (typeof SIGNED_IN_REASONS)[number];

/**
 * What every signed-in result that ran says about the network (owner 2026-12-12, "option A": signed-in checks run without shutting the app off from the network). On the hosted worker the sandbox sits behind the gateway's
 * allow-list: outside traffic is limited, not blocked and not counted. The proof table puts this beside the verdict, a "Proven" included; it is the one fixed phrase, so every surface words it the same.
 */
export const SIGNED_IN_NETWORK_NOTE = "network limited by allow-list, not blocked";

/** The sentences the proof record shows (rung 4's words: "Couldn't check", "Checked, not proven", "Not proven"). Fixed text: no page text, no account, no value of the run is in one. */
export const SIGNED_IN_WORDS: Readonly<Record<SignedInReason, string>> = Object.freeze({
  proven: "Proven · Browser check as a test admin and a test member: failed before, passes now. Signed in with accounts Rovara made in its own sandbox. Not your live site.",
  app_did_not_start: "Couldn't check: the app did not start in Rovara's sandbox.",
  sign_in_failed: "Couldn't check: Rovara could not sign in to the app in its sandbox.",
  session_path_not_available: "Couldn't check: Rovara has no way to sign in to this app in its sandbox yet.",
  assertion_not_run: "Couldn't check: a page of the check did not load for a signed-in person.",
  egress_attempted: "Couldn't check: the app tried to reach a service outside Rovara's sandbox, which is not allowed during a signed-in check.",
  output_leak: "Couldn't check: the run's output held a value that must not leave the sandbox, so it was dropped.",
  recipe_refused: "Couldn't check: the sign-in plan for this app was refused.",
  stand_in_unavailable: "Couldn't check: this app signs in through a service Rovara has no stand-in for in its sandbox yet.",
  stand_in_failed: "Couldn't check: Rovara's stand-in for the app's sign-in service did not start in its sandbox.",
  sandbox_services_missing: "Couldn't check: this app keeps its sign-in sessions in a database or settings that Rovara has not set up in its sandbox.",
  no_session_path: "Couldn't check: Rovara found no way to sign in to this app inside its sandbox.",
  issued_not_registered: "Couldn't check: Rovara could not keep track of the sign-in values its stand-in issued, so the run's output could not be shown to be clean.",
  candidate_fails: "Not proven: a signed-in check failed on the change.",
  passes_without_the_change: "Not proven: the check also passes without the change.",
  test_does_not_name_it: "Not proven: the check does not name what the requirement names.",
  no_role_contrast: "Not proven: no role is checked not to see what another role sees.",
  host_failed: "Couldn't check: Rovara's signed-in check hit an error before it could finish.",
});

/** The sentence of a result. A proven result that signed in through a stand-in says so, from the mark (data), and never says it signed in with accounts of the app's own sign-in. */
export function signedInSentenceOf(reason: SignedInReason, signIn: SignInMark = APP_SIGN_IN): string {
  return reason === "proven" && signIn.by === "standin" && signIn.provider !== undefined ? signedInStandInWords(signIn.provider) : SIGNED_IN_WORDS[reason];
}
/** How a proven signed-in check is recorded on the proof record: a stand-in sign-in is the weaker `browser-signed-in-standin`. */
export const signedInProvenBy = (signIn: SignInMark = APP_SIGN_IN): Extract<ProvenBy, "browser-signed-in" | "browser-signed-in-standin"> => (signIn.by === "standin" ? "browser-signed-in-standin" : "browser-signed-in");

export type SignedInProof = Readonly<{ status: SignedInStatus; reason: SignedInReason; sentence: string }>;
const outcome = (status: SignedInStatus, reason: SignedInReason): SignedInProof => ({ status, reason, sentence: SIGNED_IN_WORDS[reason] });
const couldnt = (reason: SignedInReason) => outcome("couldnt_check", reason);

export type SignedInProofInput = Readonly<{
  /** The requirement's own words (the plan's claim text). */
  claimText: string;
  recipe: Pick<SignedInRecipe, "roles">;
  /** The approved plan's assertions, frozen with its digest. */
  assertions: readonly SignedInPageAssertion[];
  roleChecks: readonly SignedInRoleCheck[];
  base: SignedInSide;
  candidate: SignedInSide;
  /** Rung 2's naming rule; the lane's copy until the two are one. */
  namesTheClaim?: typeof assertionsNameTheClaimLike;
}>;

/** Every verdict of every role of one side, in the order of the role checks. A role or an assertion the side has no row for reads as `not_run` (never a pass). */
function verdictsOf(side: SignedInSide, roleChecks: readonly SignedInRoleCheck[]): Array<{ profileId: string; id: string; positive: boolean; result: SignedInAssertionResult }> {
  return roleChecks.flatMap((check) => [...signedInRolePositivesOf(check).map((id) => [id, true] as const), [check.negative, false] as const].map(([id, positive]) => ({ profileId: check.profileId, id, positive, result: side.roles[check.profileId]?.assertions[id] ?? ("not_run" as const) })));
}

/** The proof of one requirement from the two sides of one signed-in run. Pure. See the top of this file for the six rules. */
export function signedInProofOf(input: SignedInProofInput): SignedInProof {
  const issues = signedInRoleCheckIssues(input.recipe, input.roleChecks, input.assertions);
  if (issues.length > 0) return couldnt("recipe_refused");
  const sides = [input.base, input.candidate];
  if (sides.some((side) => side.app !== "ready")) return couldnt("app_did_not_start");
  if (sides.some((side) => side.egressAttempts > 0)) return couldnt("egress_attempted");
  // A sign-in that failed on the base is "couldn't check", never a failed positive that proves.
  if (sides.some((side) => input.recipe.roles.some((role) => side.roles[role.profileId]?.signIn !== "ok"))) return couldnt("sign_in_failed");
  const base = verdictsOf(input.base, input.roleChecks);
  const candidate = verdictsOf(input.candidate, input.roleChecks);
  if ([...base, ...candidate].some((row) => !(SIGNED_IN_ASSERTION_RESULTS as readonly string[]).includes(row.result) || row.result === "not_run")) return couldnt("assertion_not_run");
  if (candidate.some((row) => row.result === "fail")) return outcome("not_proven", "candidate_fails");
  const failedPositives = base.filter((row) => row.positive && row.result === "fail");
  // A negative never proves: it passes on the base by nature. With no positive failing there, the check holds without the change.
  if (failedPositives.length === 0) return outcome("not_proven", "passes_without_the_change");
  const byId = new Map(input.assertions.map((assertion) => [assertion.id, assertion]));
  const carrying = failedPositives.map((row) => byId.get(row.id)!);
  const names = input.namesTheClaim ?? assertionsNameTheClaimLike;
  const naming = carrying.filter((assertion) => names([assertion], input.claimText));
  if (naming.length === 0) return outcome("not_proven", "test_does_not_name_it");
  // The proving positive is one role's; another role's negative must say the same element is not there.
  const roleOf = (assertionId: string) => input.roleChecks.find((check) => signedInRolePositivesOf(check).includes(assertionId))?.profileId;
  const contrast = naming.some((assertion) => input.roleChecks.some((check) => check.profileId !== roleOf(assertion.id) && sameLocator(byId.get(check.negative)!.by, assertion.by)));
  if (!contrast) return outcome("not_proven", "no_role_contrast");
  return outcome("proven", "proven");
}

const RoleSideSchema = z.object({ signIn: z.enum(["ok", "failed"]), assertions: z.record(z.string().regex(SIGNED_IN_ASSERTION_ID), z.enum(SIGNED_IN_ASSERTION_RESULTS)) }).strict();
export const SignedInSideSchema = z.object({ app: z.enum(["ready", "app_did_not_start", "time_limit"]), roles: z.record(z.string().regex(PLAIN_ID), RoleSideSchema), egressAttempts: z.number().int().min(0).max(1_000_000) }).strict();

/** What a signed-in run puts out: verdicts and counts, fixed words, and nothing else. Strict, so the run cannot carry a page text, an account or a value of the run to a reader. */
/**
 * What the sandbox ran to get signed in, for the PROOF RECORD (R3-4, R3-5): the agent-written role command as written (placeholders unfilled, so no value of the run), the kind of mail source that confirmed a sign-up, and the
 * repo's own login command with its exit code. Plain one-line words only; the output is scanned for the run's secrets before it is returned, like everything else.
 */
const RecordText = z.string().min(1).max(1_000).regex(NO_HIDDEN, "one plain line");
export const SignedInRecordSchema = z.object({
  roleCommands: z.array(z.object({ profileId: z.string().min(1).max(40), roleRef: z.string().min(1).max(40), text: RecordText, exitCode: z.number().int().min(-1).max(255) }).strict()).max(40),
  mail: z.array(z.object({ profileId: z.string().min(1).max(40), kind: z.enum(["stdout", "dir", "mailpit", "none"]), confirmed: z.boolean() }).strict()).max(40),
  /** What each role was signed in as, in words (`admin (Django staff)`); only for a path that mints. */
  grants: z.array(z.object({ profileId: z.string().min(1).max(40), label: RecordText.max(120) }).strict()).max(40).default([]),
  repoLogin: z.array(z.object({ side: z.enum(["base", "candidate"]), kind: z.enum(["playwright_setup", "seed"]), command: RecordText, exitCode: z.number().int().min(0).max(255) }).strict()).max(8),
}).strict();
export type SignedInRecord = z.infer<typeof SignedInRecordSchema>;

export const SignedInRunOutputSchema = z.object({
  schemaVersion: z.literal("signed-in-run/v1"),
  status: z.enum(SIGNED_IN_STATUSES),
  reason: z.enum(SIGNED_IN_REASONS),
  sentence: z.string().max(300),
  sessionPath: SessionPathSchema,
  /** How the run signed in: the app's own sign-in, or a Rovara stand-in for a hosted service. Every surface that words the result reads it from here. */
  signIn: SignInMarkSchema,
  sides: z.object({ base: SignedInSideSchema, candidate: SignedInSideSchema }).strict().optional(),
  /** Requests the browser tried to make outside the app's origin, blocked. Counted, never named. */
  blockedBrowserRequests: z.number().int().min(0).max(1_000_000),
  egressAttempts: z.number().int().min(0).max(1_000_000),
  /** What the sandbox ran, as fixed words (no value of the run). */
  sessionPathWords: z.string().max(120),
  /** What the sandbox ran to sign in (path a's repo login, path b's role commands and mail). Absent when the run ran none. */
  record: SignedInRecordSchema.optional(),
}).strict();
export type SignedInRunOutput = z.infer<typeof SignedInRunOutputSchema>;
export const SIGNED_IN_PATH_WORDS: Readonly<Record<SessionPath, string>> = Object.freeze({
  a: "signed in through the app's own form, with accounts seeded by Rovara",
  b: "signed up through the app's own form, in the sandbox",
  c: "signed in with a session Rovara made for the run",
});

/** One assertion of the plan as the executor takes it: rung 2's own schema. */
export const SignedInPageAssertionSchema = PageAssertionSchema;

/**
 * What the host mounts read-only into the executor for a signed-in run (the e2e host's own plan mount). It holds the credentials of the run, so it is read once and never copied into any file the executor writes. The recipe is the
 * derived one; the plan holds nothing that names a file of the customer's repo.
 */
export const SignedInExecutorPlanSchema = z.object({
  schemaVersion: z.literal("signed-in-executor-plan/v1"),
  runId: z.string().uuid(),
  recipe: SignedInRecipeSchema,
  assertions: z.array(SignedInPageAssertionSchema).min(2).max(SIGNED_IN_ASSERTIONS_MAX),
  roleChecks: z.array(SignedInRoleCheckSchema).min(2).max(SIGNED_IN_ROLES_MAX),
  claimText: z.string().min(1).max(500).regex(NO_HIDDEN, "one plain line"),
  app: z.object({ origin: z.literal(E2E_EXECUTOR_APP_ORIGIN) }).strict(),
  accounts: z.array(E2EExecutorAccountSchema).min(2).max(SIGNED_IN_ROLES_MAX),
  /** The value of the recipe's `secretEnv`, made per run by the host. Present exactly when the recipe has a `secretEnv`. */
  signingSecret: z.string().min(32).max(256).optional(),
  deadlineAt: z.number().int().positive(),
}).strict().superRefine((plan, context) => {
  for (const issue of signedInRoleCheckIssues(plan.recipe, plan.roleChecks, plan.assertions)) context.addIssue({ code: "custom", path: ["roleChecks"], message: issue });
  const profiles = plan.recipe.roles.map((role) => role.profileId).sort();
  if (JSON.stringify(plan.accounts.map((account) => account.profileId).sort()) !== JSON.stringify(profiles)) context.addIssue({ code: "custom", path: ["accounts"], message: "one account for each role of the recipe" });
  if ((plan.signingSecret !== undefined) !== (plan.recipe.secretEnv !== undefined)) context.addIssue({ code: "custom", path: ["signingSecret"], message: "a signing secret goes with the recipe's secret env, and only with it" });
});
export type SignedInExecutorPlan = z.infer<typeof SignedInExecutorPlanSchema>;
