// R3-2 wiring of the three session paths (RUNG3-SPIKE-1210.md section 4) into one signed-in run on the e2e host: which path the run uses, and the driver's hook for it.
//   c  Rovara mints the session (R3-3, `signed-in-minters.ts`): the minter for the app's stack, run in the checkout inside the sandbox.
//   b  Rovara signs the accounts up through the app's own form (R3-4, `signed-in-signup.ts`): needs a way to give the roles different roles (the agent-written role commands and the sandbox runner), else it is not available.
//   a  The repo's own test login (R3-5, `signed-in-repo-login.ts`) when the repo has one; else the app's own form with the accounts Rovara seeds (R3-2's driver).
// The order is c, then b, then a. A hosted provider is never one of them: its stand-in is `signed-in-hosted-auth.ts`.
// A path whose hook cannot be built here is a path with no hook, which R3-2's driver reads as "unavailable": "couldn't check", never a pass. Every hook reports the values it issued, and the run tells the register before it goes on.
// `record()` is what the sandbox ran to sign in, for the proof record: role command text as written, the kind of mail source, the repo login's command and exit code. It holds no value of the run.
import type { AuthFacts, SessionPath, SignedInRecipe, SignedInRecord } from "@agentx/contracts";
import type { SignedInMinter, SignedInRepoLogin, SignedInSignUp } from "../executor/signed-in-chromium.js";
import { signedInMinterFor, sessionPathOf, sweepStaleSignedInHelpers, type SandboxRunner, type SignedInSandboxServices, type SignedInStackMinter } from "../executor/signed-in-minters.js";
import { createRepoLogin, type RepoLoginMaterialOf, type RepoLoginPlanResult, type RepoLoginRunner } from "../executor/signed-in-repo-login.js";
import type { SignedInSecrets } from "../executor/signed-in-secrets.js";
import { createSignUp, signUpAllowedBy, type MailSource, type SandboxCommandRunner, type SignUpParts } from "../executor/signed-in-signup.js";

/** What the host knows for path b, from the recipe or the profile. Anything it cannot fill is left out, and a role that then cannot be told apart makes path b unavailable. */
export type SignedInSignUpFacts = Readonly<{
  /** The agent-written command by `roleRef`, with `{{email}}`, that gives a signed-up account its role. */
  roleCommands?: Readonly<Record<string, string>>;
  /** The agent-written command by `roleRef`, with `{{email}}` (and `{{password}}`), that MAKES the account with its role: the browser does not sign that role up. */
  createCommands?: Readonly<Record<string, string>>;
  /** The sandbox's own runner (never the host). */
  runCommand?: SandboxCommandRunner;
  mail?: MailSource;
  serviceHosts?: readonly string[];
  paths?: readonly string[];
  extraFields?: ReadonlyArray<Readonly<{ label: string; value: string }>>;
}>;

export type SignedInHookInput = Readonly<{
  recipe: SignedInRecipe;
  /** The profile's `app.auth` (R3-1). */
  auth: AuthFacts | undefined;
  secrets: SignedInSecrets;
  /** The env the app is started with (`signedInAppEnv`). */
  appEnv: Readonly<Record<string, string>>;
  /** The app's checkout in the sandbox, for path c's helper. */
  cwd: string;
  baseEnv?: Readonly<Record<string, string>>;
  /** The SANDBOX's runner, for path c's helper (never the host's own `execFile`). Without it path c has no minter and no sweep: the run is "couldn't check". */
  runner?: SandboxRunner;
  /** The sandbox's own database, Redis, Django settings and service names, for path c's helper (from the sandbox recipe). */
  sandbox?: SignedInSandboxServices;
  signUp?: SignedInSignUpFacts;
  repoLogin?: Readonly<{ planResult: RepoLoginPlanResult; run: RepoLoginRunner }>;
}>;

export type SignedInHooks = Readonly<{
  minter?: SignedInMinter;
  signUp?: SignedInSignUp;
  /** Path b without a browser in this process (the hosted worker: the browser is a step container, the commands run in the sandbox): the parts of the sign-up, each run where it belongs. */
  signUpParts?: SignUpParts;
  repoLogin?: SignedInRepoLogin;
  /** The repo's login without a browser (path a): runs its command once per side in the sandbox and gives back what a browser needs to sign the role in. For a driver whose browser is in another container (the hosted worker's step). */
  repoLoginMaterial?: RepoLoginMaterialOf;
  /** What the sandbox ran, read after the run. */
  record(): SignedInRecord;
  /** For `runSignedInCheck`'s `housekeeping`: sweeps helpers a stopped run left in the checkout's test folder, before the run and before the result is published. */
  housekeeping(): Promise<void>;
}>;

/**
 * Whether path b can tell the roles apart. The roles are different roles of the app, and a fresh sign-up has the app's default one: at most one role may rely on it, and every other role needs a command that sets it,
 * which needs the sandbox runner.
 */
export function signUpCanSetRoles(recipe: SignedInRecipe, facts: SignedInSignUpFacts | undefined): boolean {
  const withoutCommand = recipe.roles.filter((role) => facts?.roleCommands?.[role.roleRef] === undefined && facts?.createCommands?.[role.roleRef] === undefined).length;
  const anyCommand = recipe.roles.length - withoutCommand > 0;
  return withoutCommand <= 1 && (!anyCommand || facts?.runCommand !== undefined);
}

/** The session path to use for this app: c when a helper exists for its stack, then b when the app has a sign-up and the roles can be set, then a. None for a hosted provider, and for an app with none of them. */
export function chooseSignedInPath(input: { auth: AuthFacts | undefined; recipe: SignedInRecipe; signUp?: SignedInSignUpFacts; repoLoginOk: boolean; seededAccounts: boolean }): SessionPath | undefined {
  if (input.auth?.sessionKind === "hosted") return undefined;
  const first = sessionPathOf(input.auth);
  if (first === "c") return "c";
  if (first === "b" && signUpAllowedBy(input.auth) && signUpCanSetRoles(input.recipe, input.signUp)) return "b";
  return input.repoLoginOk || input.seededAccounts ? "a" : undefined;
}

function signUpFor(input: SignedInHookInput): ReturnType<typeof createSignUp> | undefined {
  if (!signUpAllowedBy(input.auth) || !signUpCanSetRoles(input.recipe, input.signUp)) return undefined;
  const facts = input.signUp;
  return createSignUp({
    // The confirmation link carries a one-time credential: told to the register before the browser opens it.
    register: (values) => input.secrets.registerIssued(values),
    ...(facts?.paths === undefined ? {} : { paths: facts.paths }), ...(facts?.extraFields === undefined ? {} : { extraFields: facts.extraFields }), ...(facts?.mail === undefined ? {} : { mail: facts.mail }),
    ...(facts?.serviceHosts === undefined ? {} : { serviceHosts: facts.serviceHosts }), ...(facts?.roleCommands === undefined ? {} : { roleCommands: facts.roleCommands }), ...(facts?.createCommands === undefined ? {} : { createCommands: facts.createCommands }), ...(facts?.runCommand === undefined ? {} : { runCommand: facts.runCommand }),
  });
}

function minterFor(input: SignedInHookInput): SignedInStackMinter | undefined {
  // No sandbox runner, no helper: nothing falls back to running the customer's code on this machine.
  if (input.runner === undefined) return undefined;
  return signedInMinterFor(input.auth, {
    cwd: input.cwd, secrets: input.secrets, appEnv: input.appEnv, ...(input.baseEnv === undefined ? {} : { baseEnv: input.baseEnv }), runner: input.runner,
    ...(input.sandbox === undefined ? {} : { sandbox: input.sandbox }),
  });
}

function repoLoginFor(input: SignedInHookInput): ReturnType<typeof createRepoLogin> | undefined {
  if (input.repoLogin === undefined || input.recipe.form === undefined) return undefined;
  // Every value the login holds is told to the register before it is typed or loaded.
  return createRepoLogin({ checkoutDir: input.cwd, planResult: input.repoLogin.planResult, runEnv: input.appEnv, run: input.repoLogin.run, form: input.recipe.form, register: (values) => input.secrets.registerIssued(values) });
}

/** The hook for the recipe's own path. A path that cannot be built here gets no hook. */
export function buildSignedInHooks(input: SignedInHookInput): SignedInHooks {
  const path = input.recipe.sessionPath;
  const minter = path === "c" ? minterFor(input) : undefined;
  const signUp = path === "b" ? signUpFor(input) : undefined;
  const repoLogin = path === "a" ? repoLoginFor(input) : undefined;
  return Object.freeze({
    ...(minter === undefined ? {} : { minter }),
    ...(signUp === undefined ? {} : { signUp: signUp.signUp, signUpParts: signUp.parts }),
    ...(repoLogin === undefined ? {} : { repoLogin: repoLogin.repoLogin, repoLoginMaterial: repoLogin.material }),
    housekeeping: async () => { if (path === "c" && input.runner !== undefined) await sweepStaleSignedInHelpers({ cwd: input.cwd, runner: input.runner }); },
    record: (): SignedInRecord => ({
      grants: minter === undefined ? [] : input.recipe.roles.flatMap((role) => { const label = minter.grantLabelOf(role.profileId, role.roleRef); return label === undefined ? [] : [{ profileId: role.profileId, label }]; }),
      roleCommands: (signUp?.record.entries() ?? []).flatMap((entry) => entry.roleCommand === undefined ? [] : [{ profileId: entry.profileId, roleRef: entry.roleRef, text: entry.roleCommand.text, exitCode: entry.roleCommand.exitCode }]),
      mail: (signUp?.record.entries() ?? []).map((entry) => ({ profileId: entry.profileId, kind: entry.mail, confirmed: entry.confirmed })),
      repoLogin: (repoLogin?.record.entries() ?? []).map((entry) => ({ side: entry.side, kind: entry.kind, command: entry.command, exitCode: entry.exitCode })),
    }),
  });
}
