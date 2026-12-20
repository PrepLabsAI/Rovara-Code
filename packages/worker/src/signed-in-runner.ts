// R3R, rung 3 in production: the worker's REAL signed-in unit runner. It is rung 2's own arrangement, with nothing new on the host:
//   - the project's app runs ONLY in the task sandbox, through the sandbox's own runners (`runProjectCommand`), once per side (the base code is shown by the run's original-code provider, the candidate's own files are put back after);
//   - Chromium runs ONLY in the executor image, in a container that shares the sandbox's network namespace and nothing else (`--network container:<sandbox>`, the pinned seccomp profile, every capability dropped, the executor's limits);
//   - the customer's session helper (path c) runs ONLY in the sandbox (`SandboxRunner` over `runProjectCommand`): this file has no `execFile`, and the verifier's host runner is never given a default.
// There is NO fallback: a worker with no sandbox, no docker, no executor image or no seccomp profile ends the unit "couldn't check: no way to sign in here", never a run on the worker's own machine.
//
// One side is one callback of the original-code provider: the app starts, each role is one STEP in one executor container (`signed-in-step.ts`: sign in, read the role's two assertions by rung 2's own guards, print verdicts and the values
// the sign-in issued), the app stops and its files are put back. The host's `runSignedInOnHost` (the guards, the register, the rule) is unchanged: this file only gives it a driver whose `startApp` runs the whole side and whose
// `signIn`/`evaluate` read what the side kept. Path a uses the accounts Rovara seeds into the run's own folder in the sandbox; path c a cookie the sandbox's helper minted. A hosted provider (Clerk, Auth0, Supabase, Firebase) is served by Rovara's stand-in on the sandbox's own loopback (`signed-in-stand-in.ts`); path b (sign-up) is "couldn't check" here.
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import {
  ProjectCommandSchema, SIGN_UP_COMMAND_SECONDS, shellCommandWords, signedInRoleAssertionIdsOf, type AppCapability, type AppCapabilityEntry, type PageMeasuredValue, type SignedInMeasureAssertion, type SignedInMeasureRead, type SignedInPageAssertion,
  type SignedInRecipe, type SignedInUnit,
} from "@agentx/contracts";
import {
  SIGNED_IN_STEP_ENTRY, SIGNED_IN_STEP_OUTPUT_MAX_BYTES, SIGNED_IN_STEP_SECRET_ENV, STORAGE_STATE_MAX_CHARS, encodeSignedInStepPlan, encodeSignedInStepSecret, executorContainerArgs, parseSignedInStepOutput, runSignedInOnHost, signedInCouldntCheck, signUpCommandsOf, SIGNED_IN_INBOX_ENTRY,
  verifyExecutorSeccompProfile, type HostedDriverPart, type RepoLoginRunner, type SignedInCheckResult, type SandboxRunInput, type SandboxRunResult, type SandboxRunner, type SignedInDriver, type SignedInHooks, type SignedInRunMaterial, type SignedInSideName, type SignedInStepOutput, type SignedInUnitRunner,
} from "@agentx/verifier";
import { CONTAINER_NAME, EXECUTOR_LABEL, IMAGE_REFERENCE, PROBE_SCRIPT, appRepository, keepingCandidateFiles, type BrowserEvidenceWorkInput } from "./browser-evidence-run.js";
import { isWorkspaceUnsafe } from "./verification/original-code.js";
import type { SealedRoundView } from "./verification/checks.js";
import { standInPlanPart, standInRunDirectory, standInSecretPart, standInSlotOf, STAND_IN_HOST } from "./signed-in-stand-in.js";

/**
 * Whether this worker has what a signed-in runner needs: the executor image its boot configures (`EXECUTOR_IMAGE`, an image reference). There is NO per-environment switch: beta and production run the same worker, and a worker has
 * the runner exactly when it has the executor image. (The task sandbox, the docker client and the pinned seccomp profile are checked again per run, and a run without them is "couldn't check", never a run on the host.)
 */
export const signedInRunnerAvailable = (environment: Readonly<Record<string, string | undefined>>): boolean => IMAGE_REFERENCE.test(environment["EXECUTOR_IMAGE"]?.trim() ?? "");

/** The time one unit has at most (both sides), and what one step may take (the app's boot is part of the first). */
const UNIT_MS = 6 * 60_000;
const STEP_MS = 90_000;
const START_MARGIN_MS = 10_000;
const CLEANUP_RESERVE_MS = 20_000;
const FILE_OP_S = 20;
const PROBE_MS = 5_000;
/** The most the repo's own login command (its seed or its Playwright setup) may take. */
const REPO_LOGIN_S = 120;
/** How often an app that is still starting is asked, before the repo's own login command is run. */
const APP_POLL_MS = 500;
const APP_WAIT_MS = 30_000;
const STOP_MS = 10_000;
/** The removal of a side's folder has this much time of its own, whatever happened to the unit's signal (a cancel must not leave the seeded accounts behind). */
const FOLDER_REMOVAL_MS = FILE_OP_S * 1000 + 5_000;
/** The run's own folder inside the sandbox: the accounts and the app's data, removed when the side is over. */
const RUN_DIR_ROOT = "/tmp";
const CHUNK = 3_000;

/**
 * What `createSignedInRunnerFor` may be given: the clock and the names (tests). There is NO egress option (owner 2026-12-12, "option A"): the task sandbox sits on the gateway network, so the app's outside traffic is limited by the gateway's
 * allow-list, not blocked and not counted. A unit runs anyway and may be "proven"; the proof says so beside the verdict (`SIGNED_IN_NETWORK_NOTE`). The trade: a candidate that calls an allow-listed outside service is not caught here.
 */
export type SignedInRunnerOptions = Readonly<{ now?: () => number; newName?: () => string; seccompProfile?: () => string; environment?: Readonly<Record<string, string | undefined>> }>;

/** The runner for one run, from what the run holds. `onFault` is told the one kind of error that must stop the task (`isWorkspaceUnsafe`). */
export type SignedInRunnerFor = (work: BrowserEvidenceWorkInput, onFault: (error: Error) => void) => SignedInUnitRunner;

type Admitted = Readonly<{
  sandboxName: string; executorImage: string; seccompPath: string; docker: Required<Pick<NonNullable<BrowserEvidenceWorkInput["docker"]>, "run" | "execBytes">>;
  repositoryDirectory: string; cwd: string; originalRepositories: Array<{ directory: string; commit: string }>;
}>;

/** Where a unit can run: the task sandbox (or the open sealed round's check sandbox, which the caller names), an executor image and the pinned seccomp profile, a docker client, and the one repository the app lives in. Undefined otherwise (never a guess, never the host). */
function admit(work: BrowserEvidenceWorkInput, options: SignedInRunnerOptions): Admitted | undefined {
  const { docker, sandboxName, executorImage } = work;
  if ((work.runners.kind !== "sandbox" && work.runners.kind !== "sealed") || sandboxName === undefined || !CONTAINER_NAME.test(sandboxName) || docker?.execBytes === undefined || executorImage === undefined || !IMAGE_REFERENCE.test(executorImage)) return undefined;
  let seccompPath: string;
  try { seccompPath = (options.seccompProfile ?? work.seccompProfile ?? verifyExecutorSeccompProfile)(); } catch { return undefined; }
  const app = appRepository(work);
  if (app === undefined) return undefined;
  const originalRepositories = work.repositories.map((repository) => ({ directory: repository.directory, commit: repository.baseCommitSha ?? "" }));
  if (originalRepositories.some((repository) => !/^[a-f0-9]{40,64}$/u.test(repository.commit))) return undefined;
  return { sandboxName, executorImage, seccompPath, docker: docker as Admitted["docker"], repositoryDirectory: app.repository.directory, cwd: app.cwd, originalRepositories };
}

/** How long the fake inbox has to answer after it is started. */
const INBOX_WAIT_MS = 10_000;
/** The inbox ends itself after this long if the worker never removed it (a unit is at most six minutes). */
const INBOX_LIFETIME_MS = 15 * 60_000;

/** The `docker run` arguments of the fake inbox: the executor image on the task sandbox's network namespace, no capability, a read-only root, small limits, a self-expiry. Pure, so a test reads every flag. */
export function inboxArgs(input: { image: string; sandbox: string; name: string; smtpPort: number; httpPort: number }): string[] {
  if (!IMAGE_REFERENCE.test(input.image) || !CONTAINER_NAME.test(input.sandbox) || !CONTAINER_NAME.test(input.name) || ![input.smtpPort, input.httpPort].every((port) => Number.isInteger(port) && port >= 1_024 && port <= 65_535)) throw new Error("inbox arguments are not valid");
  return ["run", "-d", "--rm", "--name", input.name, "--pull=never", "--label", `${EXECUTOR_LABEL}=1`, "--network", `container:${input.sandbox}`, "--cap-drop=ALL", "--security-opt", "no-new-privileges", "--read-only", "--init",
    "--memory", "128m", "--memory-swap", "128m", "--pids-limit", "64", "--cpus", "0.5", "-e", `ROVARA_INBOX_LIFETIME_MS=${String(INBOX_LIFETIME_MS)}`, input.image, "node", SIGNED_IN_INBOX_ENTRY, String(input.smtpPort), String(input.httpPort)];
}

/** The `docker run` arguments of one step. Pure, so a test reads every flag. The one shared thing is the sandbox's network namespace; the account rides in ONE variable named here and valued in the docker CLI's own environment. */
export function signedInStepArgs(input: { image: string; sandbox: string; name: string; seccompProfile: string; plan: string }): string[] {
  if (!IMAGE_REFERENCE.test(input.image) || !CONTAINER_NAME.test(input.sandbox) || !CONTAINER_NAME.test(input.name) || !/^[A-Za-z0-9_-]{1,65536}$/u.test(input.plan)) throw new Error("signed-in step arguments are not valid");
  return ["run", "--rm", "--pull=never", "--name", input.name, "--label", `${EXECUTOR_LABEL}=1`, "--network", `container:${input.sandbox}`, "-e", SIGNED_IN_STEP_SECRET_ENV,
    ...executorContainerArgs(input.seccompProfile), input.image, "node", SIGNED_IN_STEP_ENTRY, input.plan];
}

/** The sandbox's own file and process operations, over the sandbox's runner: each is one small `node` command inside the sandbox (as the sandbox's user, so a file it makes is the one its processes can read). */
export function sandboxRunnerOver(work: BrowserEvidenceWorkInput, cwd: string, signal: AbortSignal): SandboxRunner {
  const command = (executable: string, args: readonly string[], env: Readonly<Record<string, string>>, seconds: number) => ProjectCommandSchema.parse({ cwd, executable, args: [...args], env: { ...env }, timeoutSeconds: seconds });
  const node = async (script: string, env: Record<string, string>): Promise<{ ok: boolean; code: number | null; stdout: string }> => {
    const result = await work.runners.runProjectCommand(command("node", ["-e", script], env, FILE_OP_S), signal);
    return { ok: result.exitCode === 0 && !result.timedOut, code: result.exitCode, stdout: result.stdout };
  };
  const must = async (script: string, env: Record<string, string>): Promise<string> => { const done = await node(script, env); if (!done.ok) throw new Error("sandbox file operation failed"); return done.stdout; };
  return Object.freeze({
    async ensureDir(path) { const made = await must("const r=require('fs').mkdirSync(process.env.ROVARA_P,{recursive:true});if(r)process.stdout.write(r)", { ROVARA_P: path }); return made === "" ? undefined : made; },
    async writeFile(path, content) {
      const encoded = Buffer.from(content, "utf8").toString("base64");
      const env: Record<string, string> = { ROVARA_P: path };
      for (let index = 0; index * CHUNK < encoded.length; index += 1) env[`ROVARA_C${String(index)}`] = encoded.slice(index * CHUNK, (index + 1) * CHUNK);
      if (Object.keys(env).length > 9) throw new Error("the file is too large to write into the sandbox");
      await must("const c=[];for(let i=0;process.env['ROVARA_C'+i]!==undefined;i++)c.push(process.env['ROVARA_C'+i]);require('fs').writeFileSync(process.env.ROVARA_P,Buffer.from(c.join(''),'base64'),{mode:0o600,flag:'wx'})", env);
    },
    async removeFile(path) { await must("require('fs').rmSync(process.env.ROVARA_P,{force:true})", { ROVARA_P: path }); },
    async removeEmptyDir(path) { await must("require('fs').rmdirSync(process.env.ROVARA_P)", { ROVARA_P: path }); },
    async listDir(path) {
      const out = await node("let n=[];try{n=require('fs').readdirSync(process.env.ROVARA_P)}catch{}process.stdout.write(JSON.stringify(n))", { ROVARA_P: path });
      try { const parsed: unknown = JSON.parse(out.stdout); return out.ok && Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === "string") : []; } catch { return []; }
    },
    async readTextIfExists(path) { const out = await node("try{process.stdout.write(require('fs').readFileSync(process.env.ROVARA_P,'utf8'))}catch{process.exit(3)}", { ROVARA_P: path }); return out.ok ? out.stdout : undefined; },
    async run(input: SandboxRunInput): Promise<SandboxRunResult> {
      // The minter's default interpreter is this process's own Node: inside the sandbox it is the sandbox's `node`.
      const executable = input.command === process.execPath ? "node" : input.command;
      try {
        const done = await work.runners.runProjectCommand(command(executable, input.args, input.env, Math.max(1, Math.ceil(input.timeoutMs / 1000))), signal);
        return { code: done.exitCode, timedOut: done.timedOut, stdout: done.stdout, stderr: done.stderr };
      } catch (error) { if (isWorkspaceUnsafe(error)) throw error; return { code: null, timedOut: false, stdout: "", stderr: "" }; }
    },
  });
}

/** One step's container: run, read its lines strictly, and always remove it (the docker CLI being killed does not stop it). Undefined when no answer could be read. */
async function runStepContainer(admitted: Admitted, input: { name: string; plan: string; secret: string; runMs: number; assertionIds: readonly string[]; measureIds?: readonly string[]; signal: AbortSignal }): Promise<SignedInStepOutput | undefined> {
  try {
    const run = await admitted.docker.execBytes(signedInStepArgs({ image: admitted.executorImage, sandbox: admitted.sandboxName, name: input.name, seccompProfile: admitted.seccompPath, plan: input.plan }),
      { signal: input.signal, timeoutMs: input.runMs + START_MARGIN_MS, maxStdoutBytes: SIGNED_IN_STEP_OUTPUT_MAX_BYTES, env: { [SIGNED_IN_STEP_SECRET_ENV]: input.secret } });
    return run.exitCode === 0 && run.tooLarge !== true && run.timedOut !== true && run.aborted !== true ? parseSignedInStepOutput(run.stdout, input.assertionIds, input.measureIds ?? []) : undefined;
  } catch (error) { if (isWorkspaceUnsafe(error)) throw error; return undefined; } finally {
    await admitted.docker.run(["rm", "--force", input.name], { timeoutMs: STOP_MS }).catch(() => undefined);
  }
}

type RoleOutcome = Readonly<{ output: SignedInStepOutput | undefined; unavailable?: true }>;
/** `measures` and `policyId` (BVW2): the role's signed-in measure reads the step printed, and the policy it measured them under. */
type Session = Readonly<{ verdicts: ReadonlyMap<string, "pass" | "fail" | "not_run">; measures: ReadonlyMap<string, SignedInMeasureRead>; policyId: string | undefined }>;

/** BVW2: one role's signed-in measure assertions of the unit, as the step program takes them (none for a page unit). */
export function roleMeasuresOf(unit: Pick<SignedInUnit, "measures">, profileId: string): SignedInMeasureAssertion[] {
  return (unit.measures ?? []).filter((measure) => measure.role === profileId).map(({ id, route, viewport, steps, expectation }) => ({ id, route, ...(viewport === undefined ? {} : { viewport }), steps, expectation }) as SignedInMeasureAssertion);
}

/** BVW2: the base side's first read of each of the role's measure assertions, for the change's side only (its canary plants the old value first). Numbers and enums only; nothing on the base side. */
export function measureBaseOf(side: SignedInSideName, base: SignedInStepOutput | undefined, measures: readonly SignedInMeasureAssertion[]): { measureBase?: Array<{ id: string; read: PageMeasuredValue }> } {
  if (side !== "candidate" || base === undefined || measures.length === 0) return {};
  const reads = measures.flatMap((measure) => {
    const held = base.measures.get(measure.id)?.side;
    return held === undefined || held.result === "could_not_check" || held.reads[0] === undefined ? [] : [{ id: measure.id, read: held.reads[0] }];
  });
  return reads.length === 0 ? {} : { measureBase: reads };
}

/** The app capability of the verified profile, or undefined when it is not one (the host refuses those itself; this only reads the port, the start command and the ready path). */
const appValueOf = (app: AppCapabilityEntry): AppCapability | undefined => (app.state === "verified" ? app.value : undefined);

/** Whether the app reads Rovara's accounts file (the accounts-file seed profile): the profile's scan lists `ROVARA_ACCOUNTS_FILE` among the env the sign-in reads. Without it path a has no accounts the app knows. */
const readsAccountsFile = (app: AppCapabilityEntry): boolean => app.auth?.env.some((entry) => entry.name === "ROVARA_ACCOUNTS_FILE") === true;

/** The app's mail settings, set to the fake inbox's own address on the sandbox's loopback. The plan named only the NAMES of the settings. */
function mailEnvOf(mail: { hostEnv?: string | undefined; portEnv?: string | undefined; urlEnv?: string | undefined } | undefined, smtpPort: number): Record<string, string> {
  if (mail === undefined) return {};
  if (mail.urlEnv !== undefined) return { [mail.urlEnv]: `smtp://127.0.0.1:${String(smtpPort)}` };
  return { ...(mail.hostEnv === undefined ? {} : { [mail.hostEnv]: "127.0.0.1" }), ...(mail.portEnv === undefined ? {} : { [mail.portEnv]: String(smtpPort) }) };
}

/** What a role's step reads: its page unit's assertions (at least two, every id found), or, in a measure unit (no role check), its measure assertions. */
const roleReads = (check: unknown, ids: readonly string[], assertions: readonly SignedInPageAssertion[], measures: readonly SignedInMeasureAssertion[]): boolean =>
  check === undefined ? measures.length > 0 : ids.length >= 2 && assertions.length === ids.length;

/** The production runner. */
export function createSignedInRunnerFor(options: SignedInRunnerOptions = {}): SignedInRunnerFor {
  const now = options.now ?? Date.now;
  return (work, onFault) => {
    let faulted = false;
    /** One unit, run in the sandbox it is given (the task's own, or the open sealed round's check sandbox beside its test services). */
    const runUnit = async ({ unit, app, signal }: Parameters<SignedInUnitRunner>[0], round: SealedRoundView | undefined): Promise<SignedInCheckResult> => {
      // Each unit has its own window: the units of one run do not share one.
      const unitStart = now();
      if (faulted) return signedInCouldntCheck("a", "host_failed");
      const admitted = admit(work, options);
      const value = appValueOf(app);
      if (admitted === undefined) return signedInCouldntCheck("a", "session_path_not_available");
      if (value === undefined) return signedInCouldntCheck("a", "app_did_not_start");
      // Fixed here, so the helpers below (function declarations lose a check made above them) read them without a guess.
      const sandboxSide: Admitted = round === undefined ? admitted : { ...admitted, sandboxName: round.sandboxName };
      const appSide: AppCapability = value;
      const unitDeadline = unitStart + Math.min(work.budgetMs, UNIT_MS);
      const sandbox = sandboxRunnerOver(work, sandboxSide.cwd, signal);
      let fault: Error | undefined;
      const outcomes = new Map<SignedInSideName, Map<string, RoleOutcome>>();
      let blocked = 0;
      /** The env the app of the side that is up was started with: the repo's own login command runs with it (its accounts file and data folder are this side's). */
      let appStartEnv: Readonly<Record<string, string>> = {};
      const repoLoginRun: RepoLoginRunner = async ({ command, env }) => {
        const done = await work.runners.runProjectCommand(ProjectCommandSchema.parse({ cwd: sandboxSide.cwd, executable: "/bin/sh", args: ["-c", command], timeoutSeconds: REPO_LOGIN_S, env: { ...env, ...appStartEnv } }), signal);
        return { exitCode: done.timedOut ? -1 : done.exitCode ?? -1 };
      };
      /**
       * Path b: the approved plan's sign-up setup, as the facts the host's path b runs on. A setup that cannot serve the unit's roles is no facts: path b is then not chosen (`no_session_path`). The fake inbox's ports are picked once per unit
       * (a sandbox has a loopback of its own; a port in use ends the side). The commands run in the sandbox, never on this host, and with NO shell: the one line the record keeps (a program and its quoted arguments) is read back
       * into its program and arguments (`shellCommandWords`), which run directly. A line that is not exactly that shape (a `;`, a `$(...)`, a redirect) is not run.
       */
      const signUpPlan = signUpCommandsOf(work.signedIn?.signUp, unit.roles.map((role) => role.roleRef));
      const needsInbox = signUpPlan !== undefined && Object.values(signUpPlan.forms).some((form) => form.confirmByEmail);
      const inboxPorts = { smtp: randomInt(41_000, 45_000), http: randomInt(46_000, 50_000) };
      const inboxUrl = `http://127.0.0.1:${String(inboxPorts.http)}`;
      const mailEnv = needsInbox ? mailEnvOf(signUpPlan?.mailEnv, inboxPorts.smtp) : {};
      const signUpRun = async (command: string): Promise<{ exitCode: number }> => {
        const words = shellCommandWords(command);
        if (words === undefined) return { exitCode: -1 };
        try {
          const done = await work.runners.runProjectCommand(ProjectCommandSchema.parse({ cwd: sandboxSide.cwd, executable: words.executable, args: words.args, timeoutSeconds: SIGN_UP_COMMAND_SECONDS, env: { ...appStartEnv } }), signal);
          return { exitCode: done.timedOut ? -1 : done.exitCode ?? -1 };
        } catch (error) { if (isWorkspaceUnsafe(error)) fault ??= error as Error; throw error; }
      };
      const base = work.originalCode(sandboxSide.originalRepositories);

      /** The browser side of one run, from the hooks of the chosen path (the run's own paths) or from the started stand-in (a hosted provider). */
      const driverOf = ({ recipe, material, hooks, hosted }: { recipe: SignedInRecipe; material: SignedInRunMaterial; hooks?: SignedInHooks; hosted?: HostedDriverPart }): SignedInDriver<Session> => {
      const assertionById = new Map<string, SignedInPageAssertion>(unit.assertions.map((assertion) => [assertion.id, assertion]));
      const readyPath = /^\/[\x21-\x7e]{0,255}$/u.test(appSide.health) ? appSide.health : "/";

      /** BVW2: the step's measure members for one role: its measure assertions, and on the change's side the base side's first reads (`measureBaseOf`). Nothing for a role with none. */
      function measuresPart(side: SignedInSideName, profileId: string, measures: readonly SignedInMeasureAssertion[]): { measures?: SignedInMeasureAssertion[]; measureBase?: Array<{ id: string; read: PageMeasuredValue }> } {
        if (measures.length === 0) return {};
        return { measures: [...measures], ...measureBaseOf(side, outcomes.get("base")?.get(profileId)?.output, measures) };
      }

      /** Path c: the sandbox's own helper makes the cookie (the minter tells the register before it returns). No minter: this role cannot be signed in here; a helper that fails: its sign-in failed. */
      async function mintCookie(role: (typeof recipe.roles)[number], account: (typeof material.accounts)[number]): Promise<{ name: string; value: string } | "unavailable" | "failed"> {
        const minter = hooks?.minter;
        if (minter === undefined) return "unavailable";
        try { return await minter({ recipe, role, account, signingSecret: material.signingSecret }); } catch (error) { if (isWorkspaceUnsafe(error)) throw error; return "failed"; }
      }

      /** What one role's step is made of, or the outcome that ends it before a container is started (a role, an account or two assertions it lacks; no session path here; a session that cannot be made). */
      async function roleParts(side: SignedInSideName, profileId: string, deadline: number) {
        const check = unit.roleChecks.find((item) => item.profileId === profileId);
        const account = material.accounts.find((item) => item.profileId === profileId);
        const role = recipe.roles.find((item) => item.profileId === profileId);
        const ids = check === undefined ? [] : signedInRoleAssertionIdsOf(check);
        const assertions = ids.flatMap((id) => { const found = assertionById.get(id); return found === undefined ? [] : [found]; });
        const measures = roleMeasuresOf(unit, profileId);
        const unavailable: RoleOutcome = { output: undefined, unavailable: true };
        if (account === undefined || role === undefined || !roleReads(check, ids, assertions, measures) || (recipe.sessionPath !== "a" && recipe.sessionPath !== "c")) return unavailable;
        // Path c: the session the stand-in made for this role when the app signs in through a hosted provider (none for a role it does not know), else the cookie the sandbox's own helper makes.
        const standInSession = hosted === undefined || recipe.sessionPath !== "c" ? undefined : hosted.standIn.mintSignIn(role.roleRef);
        if (standInSession === null) return unavailable;
        const minted = recipe.sessionPath === "c" && hosted === undefined ? await mintCookie(role, account) : undefined;
        if (minted === "unavailable") return unavailable;
        if (minted === "failed") return { output: undefined } satisfies RoleOutcome;
        const repo = await repoLoginParts(side, role.roleRef, deadline);
        if (typeof repo === "string" || "output" in repo) return repo;
        return { account, assertions, measures, path: recipe.sessionPath, minted, standInSession, ...repo };
      }

      /** Path a through the repo's own login: its command runs in the sandbox (once per side, while the app is up), and the browser gets what it left: a seed's credential to type, or the saved browser state to load. Nothing for any other path. */
      async function repoLoginParts(side: SignedInSideName, roleRef: string, deadline: number): Promise<RoleOutcome | "app_did_not_start" | { login?: { email: string; password: string }; storageState?: string }> {
        if (recipe.sessionPath !== "a" || hooks?.repoLoginMaterial === undefined) return {};
        if (!(await appAnswers(Math.min(deadline, now() + APP_WAIT_MS)))) return "app_did_not_start";
        const got = await hooks.repoLoginMaterial({ side, origin: `http://127.0.0.1:${String(appSide.port)}`, role: { roleRef } });
        if (got.status !== "ok") return got.status === "refused" ? { output: undefined, unavailable: true } : { output: undefined };
        if (got.login.kind === "form") return { login: { email: got.login.credential.email, password: got.login.credential.password } };
        return got.login.text.length > STORAGE_STATE_MAX_CHARS ? { output: undefined } : { storageState: got.login.text };
      }

      /** One role on the side whose app is up: one container. */
      async function step(side: SignedInSideName, profileId: string, deadline: number): Promise<RoleOutcome | "app_did_not_start" | "time_limit"> {
        if (recipe.sessionPath === "b") return signUpStep(side, profileId, deadline);
        const parts = await roleParts(side, profileId, deadline);
        if (typeof parts === "string" || "output" in parts) return parts;
        const runMs = Math.min(STEP_MS, deadline - now() - CLEANUP_RESERVE_MS - START_MARGIN_MS);
        if (runMs < 1_000) return "time_limit";
        const name = options.newName?.() ?? `rovara-si-${randomBytes(6).toString("hex")}`;
        const plan = encodeSignedInStepPlan({ schemaVersion: "signed-in-step/v1", side, port: appSide.port, readyPath, path: parts.path, recipe, roleProfileId: profileId, assertions: parts.assertions, runMs, ...standInPlanPart(hosted?.standIn),
          ...measuresPart(side, profileId, parts.measures) });
        const secret = encodeSignedInStepSecret({ account: { email: parts.account.email, password: parts.account.password }, ...(parts.minted === undefined ? {} : { minted: parts.minted }), ...standInSecretPart(parts.standInSession),
          ...(parts.login === undefined ? {} : { login: parts.login }), ...(parts.storageState === undefined ? {} : { storageState: parts.storageState }) });
        const parsed = await runStepContainer(sandboxSide, { name, plan, secret, runMs, assertionIds: parts.assertions.map((assertion) => assertion.id), measureIds: parts.measures.map((measure) => measure.id), signal });
        if (parsed === undefined) return { output: undefined };
        blocked += parsed.blocked;
        // A real provider's host the page asked for is the stand-in's contact: the run ends "egress_attempted" whatever the sides said.
        for (const host of parsed.contact) hosted?.standIn.recordAppEgress(host);
        if (parsed.signIn === "app_did_not_start" || parsed.signIn === "time_limit") return parsed.signIn;
        return { output: parsed };
      }

      /** One container of path b: the sign-up stage or the sign-in stage of one role. Undefined when no answer could be read. */
      async function signUpContainer(side: SignedInSideName, input: { profileId: string; stage: "sign_up" | "sign_in"; account: { email: string; password: string }; assertions: SignedInPageAssertion[]; measures: SignedInMeasureAssertion[]; form: { path: string; fields: ReadonlyArray<{ label: string; value: string }> }; mail: boolean; runMs: number }): Promise<SignedInStepOutput | undefined> {
        const name = options.newName?.() ?? `rovara-si-${randomBytes(6).toString("hex")}`;
        // BVW2: the role's measure assertions ride in both stages, as its page assertions do (the sign-up stage reads none of them; the step program ends it before any read).
        const measures = input.measures;
        const plan = encodeSignedInStepPlan({ schemaVersion: "signed-in-step/v1", side, port: appSide.port, readyPath, path: "b", recipe, roleProfileId: input.profileId, assertions: input.assertions, runMs: input.runMs,
          signUp: { stage: input.stage, paths: [input.form.path], fields: input.form.fields.map((field) => ({ label: field.label, value: field.value })), ...(input.mail ? { mail: { baseUrl: inboxUrl } } : {}) }, ...measuresPart(side, input.profileId, measures) });
        const secret = encodeSignedInStepSecret({ account: { email: input.account.email, password: input.account.password } });
        return runStepContainer(sandboxSide, { name, plan, secret, runMs: input.runMs, assertionIds: input.assertions.map((assertion) => assertion.id), measureIds: measures.map((measure) => measure.id), signal });
      }

      /** One stage of path b with its own time: a container, the count of requests it was refused, and why it ended when it did not give a usable answer. */
      type StageInput = Parameters<typeof signUpContainer>[1];
      async function signUpStage(side: SignedInSideName, deadline: number, input: Omit<StageInput, "runMs">): Promise<{ ended: RoleOutcome | "app_did_not_start" | "time_limit" } | { output: SignedInStepOutput }> {
        const runMs = Math.min(STEP_MS, deadline - now() - CLEANUP_RESERVE_MS - START_MARGIN_MS);
        if (runMs < 1_000) return { ended: "time_limit" };
        const output = await signUpContainer(side, { ...input, runMs });
        if (output === undefined) return { ended: { output: undefined } };
        blocked += output.blocked;
        return output.signIn === "app_did_not_start" || output.signIn === "time_limit" ? { ended: output.signIn } : { output };
      }

      /** What path b needs of one role: its role, account and two assertions, and the sign-up parts. Undefined when any is missing or the parts cannot serve it. */
      function signUpRoleOf(profileId: string) {
        const check = unit.roleChecks.find((item) => item.profileId === profileId);
        const account = material.accounts.find((item) => item.profileId === profileId);
        const role = recipe.roles.find((item) => item.profileId === profileId);
        const ids = check === undefined ? [] : signedInRoleAssertionIdsOf(check);
        const assertions = ids.flatMap((id) => { const found = assertionById.get(id); return found === undefined ? [] : [found]; });
        const measures = roleMeasuresOf(unit, profileId);
        const sign = hooks?.signUpParts;
        if (account === undefined || role === undefined || !roleReads(check, ids, assertions, measures) || sign === undefined || signUpPlan === undefined || !sign.plan(role, account).ok) return undefined;
        return { account, role, assertions, measures, sign, form: signUpPlan.forms[role.roleRef] };
      }

      /**
       * Path b, one role: the command that makes the account (when the plan says so), then the browser signs the account up through the app's form (and follows the confirmation mail of the fake inbox), then the role's command runs in the
       * sandbox, then the account signs in through the app's form and the assertions are read. Each part runs where it belongs: the browser in a step container, the commands in the task sandbox. A part that does not work is "sign-in failed" for the role.
       */
      async function signUpStep(side: SignedInSideName, profileId: string, deadline: number): Promise<RoleOutcome | "app_did_not_start" | "time_limit"> {
        const parts = signUpRoleOf(profileId);
        if (parts === undefined) return { output: undefined, unavailable: true };
        const { account, role, assertions, measures, sign, form } = parts;
        const failed = (issued: SignedInStepOutput["issued"]): RoleOutcome => ({ output: { signIn: "failed", issued, verdicts: new Map(), blocked: 0, contact: [], measures: new Map() } });
        // A command that makes the account runs first, in the sandbox, with the app up (a seed may need its data folder).
        if (!(await appAnswers(Math.min(deadline, now() + APP_WAIT_MS)))) return "app_did_not_start";
        if (!(await sign.before(role, account))) return failed([]);
        let earlier: SignedInStepOutput["issued"] = [];
        if (form !== undefined) {
          const made = await signUpStage(side, deadline, { profileId, stage: "sign_up", account, assertions, measures, form, mail: form.confirmByEmail });
          if ("ended" in made) return made.ended;
          earlier = made.output.issued;
          if (made.output.signIn !== "ok") return failed(earlier);
        }
        if (!(await sign.after(role, account, form?.confirmByEmail === true))) return failed(earlier);
        const entered = await signUpStage(side, deadline, { profileId, stage: "sign_in", account, assertions, measures, form: form ?? { path: "/", fields: [] }, mail: false });
        return "ended" in entered ? entered.ended : { output: { ...entered.output, issued: [...earlier, ...entered.output.issued] } };
      }

      /** Whether anything answers on the app's port inside the sandbox: a stale app of the other side must never be read as this one. */
      async function portFree(): Promise<boolean> { return (await probePort()) === 0; }

      /** The probe's answer: 0 nothing listens, 1 something does, anything else (or a probe that failed) is not known. */
      async function probePort(port: number = appSide.port): Promise<number | null> {
        try {
          const done = await work.runners.runProjectCommand(ProjectCommandSchema.parse({ cwd: sandboxSide.cwd, executable: "node", args: ["-e", PROBE_SCRIPT, String(port)], timeoutSeconds: Math.ceil(PROBE_MS / 1000) }), AbortSignal.any([signal, AbortSignal.timeout(PROBE_MS)]));
          return done.timedOut ? null : done.exitCode;
        } catch (error) { if (isWorkspaceUnsafe(error)) throw error; return null; }
      }

      /** Whether the app of this side answers on its port within `deadline`: the repo's login command (a Playwright setup signs in through the app) runs only against an app that is up. */
      async function appAnswers(deadline: number): Promise<boolean> {
        while (now() < deadline) {
          if ((await probePort()) === 1) return true;
          await new Promise((done) => setTimeout(done, APP_POLL_MS));
        }
        return false;
      }

      /** The fake inbox of this side when the setup needs one: false when it did not start. A setup that needs none is up. */
      let sideInbox: string | undefined;
      async function inboxUp(): Promise<boolean> {
        if (!needsInbox) return true;
        sideInbox = await startInbox();
        return sideInbox !== undefined;
      }
      /** A side may start when its port is free and the inbox its setup needs is up. */
      const sideReady = async (): Promise<boolean> => (await portFree()) && (await inboxUp());
      const removeInbox = async (): Promise<void> => { if (sideInbox !== undefined) await sandboxSide.docker.run(["rm", "--force", sideInbox], { timeoutMs: STOP_MS }).catch(() => undefined); sideInbox = undefined; };

      /** The fake inbox of one side: a container of the executor image on the sandbox's network namespace (SMTP and the read API on its loopback), ready when its read API answers. Its name, or undefined when it did not start (it is removed then). */
      async function startInbox(): Promise<string | undefined> {
        const name = options.newName?.() ?? `rovara-si-inbox-${randomBytes(6).toString("hex")}`;
        if (!CONTAINER_NAME.test(name)) return undefined;
        try {
          const started = await sandboxSide.docker.run(inboxArgs({ image: sandboxSide.executorImage, sandbox: sandboxSide.sandboxName, name, smtpPort: inboxPorts.smtp, httpPort: inboxPorts.http }), { signal, timeoutMs: STOP_MS * 3 });
          if (started.exitCode !== 0) throw new Error("the inbox did not start");
          const until = now() + INBOX_WAIT_MS;
          while (now() < until) {
            if ((await probePort(inboxPorts.http)) === 1) return name;
            await new Promise((done) => setTimeout(done, APP_POLL_MS));
          }
        } catch (error) { if (isWorkspaceUnsafe(error)) fault ??= error as Error; }
        await sandboxSide.docker.run(["rm", "--force", name], { timeoutMs: STOP_MS }).catch(() => undefined);
        return undefined;
      }

      /** One side, inside the original-code provider's callback: the run's folder, the app, every role's step, then everything taken down again. */
      async function sideBody(side: SignedInSideName, env: Readonly<Record<string, string>>, deadline: number): Promise<"ready" | "app_did_not_start" | "time_limit"> {
        const dir = `${RUN_DIR_ROOT}/rovara-signed-in-${randomBytes(6).toString("hex")}`;
        let answer: "ready" | "app_did_not_start" | "time_limit";
        const stopApp = new AbortController();
        let ended = false;
        let appRun: Promise<unknown> = Promise.resolve();
        try {
          if (!(await sideReady())) return "app_did_not_start";
          // The accounts the app reads and its data folder: made by the sandbox's own user, in a folder of its own, removed below.
          await sandbox.ensureDir(`${dir}/data`);
          await sandbox.writeFile(`${dir}/accounts.json`, JSON.stringify(material.accountsFile));
          // A sign-up that confirms by email: the fake inbox is started in the sandbox's own network namespace BEFORE the app, and the app is pointed at it by the settings the plan named. No inbox, no app: the side ends "app did not start".
          appStartEnv = { ...env, ...mailEnv, ROVARA_ACCOUNTS_FILE: `${dir}/accounts.json`, ROVARA_DATA_DIR: `${dir}/data` };
          const command = ProjectCommandSchema.parse({ cwd: sandboxSide.cwd, executable: "/bin/sh", args: ["-c", appSide.start], timeoutSeconds: Math.max(1, Math.ceil((deadline - now()) / 1000) + 5), env: appStartEnv });
          // The app is one long command of the sandbox's runners, ended by aborting it (the runners stop its whole process group). It ending by itself before the steps are over is an app that did not stay up.
          appRun = work.runners.runProjectCommand(command, AbortSignal.any([signal, stopApp.signal])).then(() => { ended = true; }, (error: unknown) => { ended = true; if (isWorkspaceUnsafe(error)) throw error; });
          appRun.catch(() => undefined);
          const roles = new Map<string, RoleOutcome>();
          answer = "ready";
          for (const role of recipe.roles) {
            signal.throwIfAborted();
            const done = await step(side, role.profileId, deadline);
            if (typeof done === "string") { answer = done; break; }
            roles.set(role.profileId, done);
          }
          // Verdicts of a page read while the app we started was not running were read of something else.
          if (ended && answer === "ready") answer = "app_did_not_start";
          if (answer === "ready") outcomes.set(side, roles);
        } catch (error) {
          if (isWorkspaceUnsafe(error)) fault ??= error as Error;
          answer = "app_did_not_start";
        } finally {
          stopApp.abort();
          await removeInbox();
          try { await appRun; } catch (error) { if (isWorkspaceUnsafe(error)) fault ??= error as Error; }
          // The run's folder goes with the side, whatever happened (its own removal never hides an earlier result).
          // With its own signal, which only a timeout ends: the unit's signal is the one a cancel aborts, and a removal run with it would leave the seeded accounts in the sandbox.
          await sandboxRunnerOver(work, sandboxSide.cwd, AbortSignal.timeout(FOLDER_REMOVAL_MS)).run({ command: "node", args: ["-e", "require('fs').rmSync(process.env.ROVARA_P,{recursive:true,force:true})"], cwd: sandboxSide.repositoryDirectory, env: { ROVARA_P: dir }, timeoutMs: FILE_OP_S * 1000 }).catch(() => undefined);
        }
        // The port must be free again before the other side starts: an app that left its group would answer for the next code.
        if (fault === undefined && !(await portFree().catch(() => false))) return "app_did_not_start";
        return answer;
      }

      return Object.freeze({
        async startApp(side: SignedInSideName, recipeEnv: Readonly<Record<string, string>>) {
          // A fault that must stop the task (the base side's files not put back): the other side is not started.
          if (fault !== undefined) return "app_did_not_start" as const;
          // A hosted provider's app is pointed at the stand-in by its env (the provider's address, keys and names), over the recipe's own.
          const env = hosted === undefined ? recipeEnv : { ...recipeEnv, ...hosted.standIn.appEnvironment() };
          // The base side gets half of what is left, the candidate's the rest: the first side can never use the second one's time.
          const left = unitDeadline - now();
          const deadline = now() + (side === "base" ? Math.floor(left / 2) : left);
          const answered = await (side === "base" ? base.run(() => sideBody(side, env, deadline)) : keepingCandidateFiles(work, () => sideBody(side, env, deadline))).catch((error: unknown) => {
            if (isWorkspaceUnsafe(error)) { fault ??= error as Error; }
            return "app_did_not_start" as const;
          });
          return answered;
        },
        // The side took its own app down before it answered.
        async stopApp() { /* nothing is left running */ },
        // Nothing counts the app's own connections on this host (the sandbox is on the gateway network, see `SignedInRunnerOptions`), so this always says 0; the proof words the limit instead (`SIGNED_IN_NETWORK_NOTE`).
        egressAttempts: () => 0,
        blockedBrowserRequests: () => blocked,
        async signIn({ side, roleProfileId }) {
          const outcome = outcomes.get(side)?.get(roleProfileId);
          if (outcome === undefined) return { status: "failed" as const };
          if (outcome.unavailable === true) return { status: "unavailable" as const };
          const output = outcome.output;
          if (output === undefined) return { status: "failed" as const };
          if (output.signIn === "ok") return { status: "ok" as const, session: { verdicts: output.verdicts, measures: output.measures, policyId: output.measurePolicyId }, issued: output.issued };
          return { status: output.signIn === "unavailable" ? "unavailable" as const : "failed" as const, issued: output.issued };
        },
        async evaluate(session: Session, assertion) { return session.verdicts.get(assertion.id) ?? "not_run"; },
        // BVW2: what the role's step measured signed in; an assertion it printed no read for has none ("couldn't check" for the rule).
        async measureRole(session: Session) { return { policyId: session.policyId, reads: session.measures }; },
        async closeSession() { /* the step's browser is gone with its container */ },
      });
      };

      // A hosted provider's stand-in files live in a folder of the worker's own for this unit only.
      const hostedUnit = app.auth?.sessionKind === "hosted" ? await standInRunDirectory(options.environment ?? process.env) : undefined;
      let result: Awaited<ReturnType<typeof runSignedInOnHost<Session>>>;
      try {
        result = await runSignedInOnHost<Session>({
          app, roles: unit.roles, assertions: unit.assertions, roleChecks: unit.roleChecks, claimText: unit.claimText, checkoutDir: sandboxSide.repositoryDirectory, startedServices: round?.services ?? [], seededAccounts: readsAccountsFile(app), repoLoginRun,
          ...(signUpPlan === undefined ? {} : { signUp: { ...signUpPlan.commands, runCommand: signUpRun, ...(needsInbox ? { mail: { kind: "mailpit" as const, baseUrl: inboxUrl } } : {}) } }),
          runner: sandbox, baseEnv: {}, port: appSide.port, runId: randomUUID(), signal,
          makeDriver: ({ hooks, recipe, material }) => driverOf({ recipe, material, hooks }),
          ...(hostedUnit === undefined ? {} : { hosted: {
            slot: standInSlotOf({ docker: sandboxSide.docker, runDir: hostedUnit.directory, executorImage: sandboxSide.executorImage, sandbox: sandboxSide.sandboxName }),
            appOrigin: `http://127.0.0.1:${String(appSide.port)}`, standInHost: STAND_IN_HOST, makeDriver: (part) => driverOf({ recipe: part.recipe, material: part.material, hosted: part }),
          } }),
        });
      } finally { await hostedUnit?.remove(); }
      // A fault that must stop the task is told after the unit; no other unit starts once it is.
      if (fault !== undefined) { faulted = true; onFault(fault); }
      return result;
    };
    return async (input) => {
      const { freshServices, sealedRound, endRound } = work.runners;
      // No test services in this task: the task's own sandbox, and no service for the app (a stack that keeps sessions in a database is "sandbox_services_missing").
      if (freshServices === undefined) return runUnit(input, undefined);
      // Test services: the unit runs in a sealed round of its own (fresh helpers from the pinned images, seeded by the candidate's code), closed when the unit is over. A round that cannot be opened is an app that did not start.
      let round: SealedRoundView | undefined;
      try {
        await freshServices.call(work.runners, input.signal);
        round = sealedRound?.call(work.runners);
      } catch (error) {
        if (isWorkspaceUnsafe(error)) { faulted = true; onFault(error as Error); }
      }
      try {
        return round === undefined ? signedInCouldntCheck("a", "app_did_not_start") : await runUnit(input, round);
      } finally { await endRound?.call(work.runners).catch(() => undefined); }
    };
  };
}

