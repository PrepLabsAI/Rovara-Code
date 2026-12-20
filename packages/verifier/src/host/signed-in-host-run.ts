// R3-2, the host's entry point for a signed-in check of a hosted task: from the verified project profile (the app capability and the `auth` the scan read) and the approved plan's page checks, to a signed-in verdict.
//
// What it does, in order, and every step that cannot be done ends "couldn't check" with a plain, fixed reason (never a silent skip, never a pass):
//   1. The app must be one the profile verified (Get ready started it and the ready path answered). Else `app_did_not_start`.
//   2. A hosted sign-in (Clerk, Auth0, Supabase, Firebase) goes to Rovara's stand-in (`runHostedSignedInCheck`). No stand-in runtime given, or none for the provider: `stand_in_unavailable`.
//   3. The repo's text files (`.env*`, database and cache configs, settings, the login files) are read from the checkout, unless the caller already has them (`files`). Nothing is written there.
//   4. The session path is chosen: c (Rovara mints it), then b (sign-up, when the roles can be told apart), then a (the repo's own login, or the accounts Rovara seeds). None possible: `no_session_path`.
//   5. For path c the sandbox's own services are derived from what Rovara started for this run (`startedServices`) and the checkout's settings: the database URL, the Redis URL, Django's settings module and the service names.
//      A stack that writes sessions to a database or reads Django settings, with none of them in the sandbox: `sandbox_services_missing`. The helper never gets a service of the customer's.
//   6. The hooks are built (`buildSignedInHooks`), the driver is made by the caller (the browser lives in the executor), and `runSignedInCheck` runs: the register is told every issued value, the egress is guarded, the output is
//      scanned, and the record of what the sandbox ran is in the output.
import {
  SignedInRecipeSchema, E2E_ACCOUNTS_FILE_SEED_PROFILE,
  type AppCapabilityEntry, type AuthFacts, type SessionPath, type SignedInPageAssertion, type SignedInRecipe, type SignedInRole, type SignedInRoleCheck, type SignedInRoleMeasureAssertion,
} from "@agentx/contracts";
import { runSignedInCheck, signedInCouldntCheck, type SignedInCheckResult, type SignedInDriver } from "../executor/signed-in-check.js";
import { signedInStackOf, type SandboxRunner, type SignedInSandboxServices, type SignedInStack } from "../executor/signed-in-minters.js";
import { planRepoLogin, type RepoLoginPlanResult, type RepoLoginRunner } from "../executor/signed-in-repo-login.js";
import { createSignedInRunMaterial, createSignedInSecrets, type SignedInRunMaterial, type SignedInSecrets } from "../executor/signed-in-secrets.js";
import { buildSignedInHooks, chooseSignedInPath, type SignedInHooks, type SignedInSignUpFacts } from "./signed-in-host-hooks.js";
import { runHostedSignedInCheck, type HostedSignedInInput } from "./signed-in-hosted-auth.js";
import { signedInAppEnv } from "./signed-in-host-plan.js";
import { readRepoTextFiles } from "./signed-in-repo-files.js";

/** A service Rovara started in the run's sandbox for the app (a database, a cache), as the host knows it: its name on the internal network and the env it provides (`DATABASE_URL`, `REDIS_URL`). */
export type StartedService = Readonly<{ name: string; host: string; env: Readonly<Record<string, string>> }>;

export type SandboxDerivation = Readonly<{ ok: true; sandbox: SignedInSandboxServices }> | Readonly<{ ok: false }>;

const DJANGO_SETTINGS = /DJANGO_SETTINGS_MODULE["']\s*,\s*["']([A-Za-z_][\w.]*)["']/u;

/** The sandbox's services for the helper of `stack`, or `ok: false` when the stack needs one the sandbox does not have. Pure. */
export function signedInSandboxFor(stack: SignedInStack, startedServices: readonly StartedService[], files: Readonly<Record<string, string>>): SandboxDerivation {
  const provided = (name: string): string | undefined => startedServices.find((service) => service.env[name] !== undefined)?.env[name];
  const djangoSettingsModule = DJANGO_SETTINGS.exec(files["manage.py"] ?? "")?.[1];
  const databaseUrl = provided("DATABASE_URL");
  const redisUrl = provided("REDIS_URL");
  if ((stack === "nextauth-db" || stack === "express-session-db") && databaseUrl === undefined) return { ok: false };
  if (stack === "django-session" && djangoSettingsModule === undefined) return { ok: false };
  return {
    ok: true,
    sandbox: {
      serviceHosts: startedServices.map((service) => service.host),
      ...(databaseUrl === undefined ? {} : { databaseUrl }), ...(redisUrl === undefined ? {} : { redisUrl }), ...(djangoSettingsModule === undefined ? {} : { djangoSettingsModule }),
    },
  };
}

const DEFAULT_FORM = { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" } as const;
/** The cookie each stack's own session library uses, unless the profile names another. */
const DEFAULT_COOKIE: Readonly<Record<SignedInStack, string>> = Object.freeze({
  "django-session": "sessionid", "nextauth-jwt": "next-auth.session-token", "nextauth-db": "next-auth.session-token", "express-jwt": "token", "express-session-db": "connect.sid",
});

/** The recipe Rovara derives from the profile for the chosen path (N3 will store it beside the browser-evidence recipe; until then it is derived here, from the same facts). */
export function buildSignedInRecipe(input: { path: SessionPath; auth: AuthFacts; roles: readonly SignedInRole[]; form?: SignedInRecipe["form"]; sessionCookieName?: string; hostedSession?: true }): SignedInRecipe | undefined {
  // An app that signs in through a hosted service whose own page the app's form does not reach (Auth0, Clerk): the session is the one Rovara's stand-in makes for the role (path c), with no signing secret and no cookie name of ours.
  if (input.hostedSession === true) {
    const hosted = SignedInRecipeSchema.safeParse({ schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: "c", hostedSession: true, roles: input.roles, network: "internal", egress: "none" });
    return hosted.success ? hosted.data : undefined;
  }
  const stack = signedInStackOf(input.auth);
  const secretEnv = input.auth.secretEnv;
  if (input.path === "c" && (stack === undefined || secretEnv === undefined)) return undefined;
  const parsed = SignedInRecipeSchema.safeParse({
    schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: input.path, roles: input.roles, network: "internal", egress: "none",
    ...(secretEnv === undefined ? {} : { secretEnv }),
    ...(input.path === "c" ? { sessionCookieName: input.sessionCookieName ?? DEFAULT_COOKIE[stack!] } : { form: input.form ?? DEFAULT_FORM }),
  });
  return parsed.success ? parsed.data : undefined;
}

export type SignedInHostRunInput<Session> = Readonly<{
  /** The verified project profile's app capability, with the `auth` the scan read. */
  app: AppCapabilityEntry;
  /** The approved plan's roles, frozen assertions, each role's two, and the requirement's own words. */
  roles: readonly SignedInRole[];
  assertions: readonly SignedInPageAssertion[];
  roleChecks: readonly SignedInRoleCheck[];
  /** BVW2: the unit's signed-in measure assertions, each with its role; a unit may have only these. Absent: none. */
  measures?: readonly SignedInRoleMeasureAssertion[] | undefined;
  claimText: string;
  /** The candidate's checkout in the sandbox (read for its files; path c's helper runs here). */
  checkoutDir: string;
  /** The checkout's text files when the caller has them already. Default: read from `checkoutDir`. */
  files?: Readonly<Record<string, string>>;
  /** What Rovara started for the sandbox besides the app (the run's database, cache). */
  startedServices: readonly StartedService[];
  /** What the setup agent wrote for path b (the role commands) and the sandbox's own command runner. */
  signUp?: SignedInSignUpFacts;
  /** The sandbox's runner for the repo's own login (its seed or Playwright setup). */
  repoLoginRun?: RepoLoginRunner;
  /** True when the app reads Rovara's accounts file (the accounts-file seed profile): path a through the recipe's form. */
  seededAccounts?: boolean;
  form?: SignedInRecipe["form"];
  sessionCookieName?: string;
  /** The SANDBOX's runner for path c's minted-session helper (it imports the customer's settings and packages). No default, and no fallback on this machine: without one, path c is "couldn't check". */
  runner?: SandboxRunner;
  baseEnv?: Readonly<Record<string, string>>;
  port: number;
  runId: string;
  signal: AbortSignal;
  /** The browser side, made by the caller (it lives in the executor): given the hooks of the chosen path and the run's material. */
  makeDriver(parts: { hooks: SignedInHooks; recipe: SignedInRecipe; material: SignedInRunMaterial; secrets: SignedInSecrets }): SignedInDriver<Session>;
  /** The hosted-auth stand-in runtime, for an app whose sign-in is a hosted provider. Without it such an app is "couldn't check". */
  hosted?: Readonly<{ slot: HostedSignedInInput<Session>["slot"]; appOrigin: string; standInHost?: string; makeDriver: HostedSignedInInput<Session>["makeDriver"] }>;
}>;

/** BVW2: the measure assertions member, or nothing for a unit with none (the run is then exactly as it was). */
const measuresOf = (input: { measures?: readonly SignedInRoleMeasureAssertion[] | undefined }): { measures?: readonly SignedInRoleMeasureAssertion[] } => (input.measures === undefined || input.measures.length === 0 ? {} : { measures: input.measures });

/** The auth facts of a verified app, or undefined when the app did not verify or the scan read none. */
const verifiedAuth = (app: AppCapabilityEntry): AuthFacts | undefined => (app.state === "verified" && app.value !== undefined ? app.auth : undefined);

/**
 * The services whose sign-in is a page of the service itself (Auth0's universal login, Clerk's hosted components), so the app's own form has nothing to fill: the run takes the session the stand-in makes for the role (path c).
 * Supabase and Firebase sign in through the app's own form, which calls the stand-in (path a).
 */
export const STAND_IN_SESSION_PROVIDERS: readonly string[] = Object.freeze(["auth0", "clerk"]);

async function runHosted<Session>(input: SignedInHostRunInput<Session>, auth: AuthFacts): Promise<SignedInCheckResult> {
  const viaSession = auth.provider !== undefined && STAND_IN_SESSION_PROVIDERS.includes(auth.provider);
  const recipe = viaSession ? buildSignedInRecipe({ path: "c", auth, roles: input.roles, hostedSession: true }) : buildSignedInRecipe({ path: "a", auth, roles: input.roles, ...(input.form === undefined ? {} : { form: input.form }) });
  if (recipe === undefined || input.hosted === undefined || auth.provider === undefined) return signedInCouldntCheck(viaSession ? "c" : "a", "stand_in_unavailable");
  const material = createSignedInRunMaterial(recipe);
  const secrets = createSignedInSecrets(material);
  return runHostedSignedInCheck({
    hosted: { provider: auth.provider, envNames: auth.env.map((entry) => entry.name) }, recipe, assertions: input.assertions, roleChecks: input.roleChecks, ...measuresOf(input), claimText: input.claimText, material, secrets,
    appEnv: signedInAppEnv(recipe, material, input.port), slot: input.hosted.slot, runId: input.runId, appOrigin: input.hosted.appOrigin, ...(input.hosted.standInHost === undefined ? {} : { standInHost: input.hosted.standInHost }), makeDriver: input.hosted.makeDriver, signal: input.signal,
  });
}

/** The repo-login plan, when the profile says the repo has one. */
function repoLoginPlanOf(input: SignedInHostRunInput<unknown>, auth: AuthFacts, files: Readonly<Record<string, string>>, appEnv: Readonly<Record<string, string>>): RepoLoginPlanResult {
  return planRepoLogin({ auth, files, runEnv: appEnv, serviceHosts: input.startedServices.map((service) => service.host), roleRefs: input.roles.map((role) => role.roleRef) });
}

/** The session path and the recipe for it, from the profile's facts and what the caller has (sign-up commands, a repo-login runner, seeded accounts). `recipe` is undefined when there is no path or no recipe for it. */
function chooseRecipe(input: SignedInHostRunInput<unknown>, auth: AuthFacts, files: Readonly<Record<string, string>>): { path?: SessionPath; recipe?: SignedInRecipe; repoPlan?: RepoLoginPlanResult } {
  const repoPlan = input.repoLoginRun === undefined ? undefined : repoLoginPlanOf(input, auth, files, { PORT: String(input.port) });
  // A first recipe only to read the roles' shape: the path is chosen from the facts, then the recipe is derived for that path.
  const shape = SignedInRecipeSchema.parse({ schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: "b", form: DEFAULT_FORM, roles: input.roles, network: "internal", egress: "none" });
  const path = chooseSignedInPath({ auth, recipe: shape, ...(input.signUp === undefined ? {} : { signUp: input.signUp }), repoLoginOk: repoPlan?.ok === true, seededAccounts: input.seededAccounts === true });
  if (path === undefined) return {};
  const recipe = buildSignedInRecipe({ path, auth, roles: input.roles, ...(input.form === undefined ? {} : { form: input.form }), ...(input.sessionCookieName === undefined ? {} : { sessionCookieName: input.sessionCookieName }) });
  return { path, ...(recipe === undefined ? {} : { recipe }), ...(repoPlan === undefined ? {} : { repoPlan }) };
}

/**
 * The signed-in check of a hosted task, from the verified profile to a verdict. Never throws: a step that cannot be done is "couldn't check" with its reason, and an error nobody planned for (a recipe that does not parse, a file that
 * cannot be read, a hook that throws on build) is "couldn't check: host_failed", a named reason, never a throw out of the host.
 */
export async function runSignedInOnHost<Session>(input: SignedInHostRunInput<Session>): Promise<SignedInCheckResult> {
  try { return await runSignedInOnHostChecked(input); } catch { return signedInCouldntCheck("a", "host_failed"); }
}

/** The repo's own login, when path a was chosen and the repo's plan holds and the caller can run it. */
function repoLoginOf(input: SignedInHostRunInput<unknown>, chosen: { path: SessionPath; repoPlan: RepoLoginPlanResult | undefined; auth: AuthFacts; files: Readonly<Record<string, string>>; appEnv: Readonly<Record<string, string>> }): { planResult: RepoLoginPlanResult; run: RepoLoginRunner } | undefined {
  if (chosen.path !== "a" || chosen.repoPlan?.ok !== true || input.repoLoginRun === undefined) return undefined;
  return { planResult: repoLoginPlanOf(input, chosen.auth, chosen.files, chosen.appEnv), run: input.repoLoginRun };
}

async function runSignedInOnHostChecked<Session>(input: SignedInHostRunInput<Session>): Promise<SignedInCheckResult> {
  const auth = verifiedAuth(input.app);
  if (auth === undefined) return signedInCouldntCheck("a", "app_did_not_start");
  if (auth.sessionKind === "hosted") return runHosted(input, auth);

  const files = input.files ?? await readRepoTextFiles(input.checkoutDir);
  const chosen = chooseRecipe(input, auth, files);
  if (chosen.recipe === undefined) return signedInCouldntCheck(chosen.path ?? "a", "no_session_path");
  const { recipe, repoPlan } = chosen;
  const path = recipe.sessionPath;
  const stack = signedInStackOf(auth);
  const derived = path === "c" && stack !== undefined ? signedInSandboxFor(stack, input.startedServices, files) : undefined;
  if (derived?.ok === false) return signedInCouldntCheck(path, "sandbox_services_missing");
  // The minted-session helper runs customer code: only ever in the sandbox, through the runner the caller gives. None given is not a reason to run it here.
  if (path === "c" && input.runner === undefined) return signedInCouldntCheck(path, "session_path_not_available");

  const material = createSignedInRunMaterial(recipe);
  const secrets = createSignedInSecrets(material);
  const appEnv = signedInAppEnv(recipe, material, input.port);
  const repoLogin = repoLoginOf(input, { path, repoPlan, auth, files, appEnv });
  const hooks = buildSignedInHooks({
    recipe, auth, secrets, appEnv, cwd: input.checkoutDir, ...(input.runner === undefined ? {} : { runner: input.runner }), ...(input.baseEnv === undefined ? {} : { baseEnv: input.baseEnv }),
    ...(derived?.ok === true ? { sandbox: derived.sandbox } : {}), ...(input.signUp === undefined ? {} : { signUp: input.signUp }), ...(repoLogin === undefined ? {} : { repoLogin }),
  });
  const driver = input.makeDriver({ hooks, recipe, material, secrets });
  return runSignedInCheck({
    recipe, assertions: input.assertions, roleChecks: input.roleChecks, ...measuresOf(input), claimText: input.claimText, appEnv, serviceHosts: input.startedServices.map((service) => service.host), secrets, driver,
    record: hooks.record, housekeeping: hooks.housekeeping, signal: input.signal,
  });
}
