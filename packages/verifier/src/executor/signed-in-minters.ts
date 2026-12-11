// R3-3 (RUNG3-SPIKE-1210.md section 4): path (c), where Rovara mints a signed-in session itself inside the sandbox. This file is the `minter` that R3-2's driver (`SignedInMinter`, signed-in-chromium.ts) takes for session path `c`.
//
// One helper per stack (`signed-in-minter-sources.ts`). For one mint the minter:
//   1. writes the helper into the test folder of the checkout under a random name (`rovara-session-mint-<16 hex>.<py|cjs>`, mode 0600, no secret in the text);
//   2. runs it in the checkout with the app's own env, the run's signing secret under the app's own env name, and the account of the role (email, role; the password only for a Django user it has to create);
//   3. reads the one `ROVARA_MINT_OK` line, and tells the session-secret register the cookie (and its decoded spelling) BEFORE the cookie is returned, so no output of the run can carry it;
//   4. deletes the helper, and the test folder if the minter made it, whether or not the helper worked.
// The helper is never in the customer's repo after the run. If it cannot be deleted the mint fails (a helper left behind is a bypass left behind).
//
// A failure of any step throws a `SignedInMintError` with a fixed code and a fixed message: nothing the helper printed, no path, no value of the run. R3-2's driver reads a throw from the minter as a sign-in that did not work, which the run
// reports as "Couldn't check". A stack with no helper (MemoryStore, `cookie-session`, the Rails cookie store, a hosted provider) has no minter at all (`signedInMinterFor` returns undefined) and `sessionPathOf` says `b`.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SIGNED_IN_HELPER_NAME, SIGNED_IN_HELPER_PREFIX, type AuthFacts, type SessionPath, type SignedInRecipe } from "@agentx/contracts";
import type { SignedInMinter } from "./signed-in-chromium.js";
import { externalEnvNames } from "./signed-in-egress.js";
import { MINT_ERR_MARKER, MINT_OK_MARKER, SIGNED_IN_STACKS, signedInHelperSource, type SignedInStack } from "./signed-in-minter-sources.js";
import type { SignedInSecrets } from "./signed-in-secrets.js";

export { SIGNED_IN_STACKS, signedInHelperSource, type SignedInStack } from "./signed-in-minter-sources.js";

/** The name every helper is written under (contracts, so that the login-bypass guard shares it). */
export { SIGNED_IN_HELPER_NAME, SIGNED_IN_HELPER_PREFIX };
/** The folder the helper is written into when the caller names none, under the checkout. */
export const SIGNED_IN_HELPER_DIR = "test";

export const SIGNED_IN_MINT_CODES = ["no_secret", "no_cookie_name", "write_failed", "helper_failed", "timeout", "bad_output", "cleanup_failed", "external_service", "no_sandbox_service"] as const;
export type SignedInMintCode = (typeof SIGNED_IN_MINT_CODES)[number];
const MINT_MESSAGES: Readonly<Record<SignedInMintCode, string>> = Object.freeze({
  no_secret: "the run has no signing secret to mint a session with",
  no_cookie_name: "the recipe names no cookie to set the minted session under",
  write_failed: "the sign-in helper could not be written into the sandbox's test folder",
  helper_failed: "the sign-in helper could not make a session",
  timeout: "the sign-in helper took too long",
  bad_output: "the sign-in helper gave an answer that is not a session",
  cleanup_failed: "the sign-in helper could not be removed from the sandbox's test folder",
  external_service: "the sign-in helper would reach a database or service outside Rovara's sandbox, which is not allowed",
  no_sandbox_service: "the sandbox recipe names no database or settings for the sign-in helper",
});
export class SignedInMintError extends Error {
  readonly code: SignedInMintCode;
  /** A short code word the helper itself gave (`app_not_ready`, `no_user`, ...), when it gave a plain one. Never a message. */
  readonly helperCode: string | undefined;
  constructor(code: SignedInMintCode, helperCode?: string) {
    super(`couldn't check: ${MINT_MESSAGES[code]}`);
    this.name = "SignedInMintError";
    this.code = code;
    this.helperCode = helperCode;
  }
}

/** The stack whose helper mints a session for this app, or undefined when no helper can (the run then falls back to path `b`). */
export function signedInStackOf(auth: Pick<AuthFacts, "library" | "stack" | "sessionKind"> | undefined): SignedInStack | undefined {
  if (auth === undefined) return undefined;
  const { library, stack, sessionKind } = auth;
  if (sessionKind === "hosted" || sessionKind === "memory" || stack === "rails" || library === "cookie-session") return undefined;
  if (stack === "django") return sessionKind === "db" || sessionKind === "cookie-store" ? "django-session" : undefined;
  if (library === "next-auth") return nextAuthStack(sessionKind);
  if (sessionKind === "jwt") return "express-jwt";
  return sessionKind === "db" && (library === "express-session" || library === "passport") ? "express-session-db" : undefined;
}

function nextAuthStack(sessionKind: AuthFacts["sessionKind"]): SignedInStack | undefined {
  if (sessionKind === "jwt") return "nextauth-jwt";
  return sessionKind === "db" ? "nextauth-db" : undefined;
}

/** The session path the run uses for this app, from the profile's `auth`: `c` when a helper exists for its stack, else `b` when the app has a sign-up, else none (rung 4's sentence). Path `a` is lane R3-5's. */
export function sessionPathOf(auth: Pick<AuthFacts, "library" | "stack" | "sessionKind" | "signUp"> | undefined): SessionPath | undefined {
  if (auth === undefined || auth.sessionKind === "hosted") return undefined;
  if (signedInStackOf(auth) !== undefined) return "c";
  return auth.signUp ? "b" : undefined;
}

export type SandboxRunInput = Readonly<{ command: string; args: readonly string[]; cwd: string; env: Readonly<Record<string, string>>; timeoutMs: number }>;
export type SandboxRunResult = Readonly<{ code: number | null; timedOut: boolean; stdout: string; stderr: string }>;
/**
 * The sandbox, as the minter sees it: a few files and one process, ALWAYS supplied by the caller (the sandbox's own runner, never a default). The helper imports the customer's settings and packages, so a runner that is just
 * `execFile` on the machine that calls it would run customer code outside the sandbox: no function of this file makes one for the caller.
 */
export type SandboxRunner = Readonly<{
  /** Makes the folder (and its parents) and returns the first one it made (undefined when it was all there), so that only a folder the minter made is removed. */
  ensureDir(path: string): Promise<string | undefined>;
  writeFile(path: string, content: string): Promise<void>;
  removeFile(path: string): Promise<void>;
  /** Removes an EMPTY folder; fails (and does nothing) for one with something in it. */
  removeEmptyDir(path: string): Promise<void>;
  /** The names in a folder, or none when it is not there. */
  listDir(path: string): Promise<string[]>;
  /** The text of a file, or undefined when it is not there or not readable. */
  readTextIfExists(path: string): Promise<string | undefined>;
  run(input: SandboxRunInput): Promise<SandboxRunResult>;
}>;

const OUTPUT_MAX = 64 * 1024;
/**
 * A runner on the machine that runs THIS code: files and `execFile` here. For code that already runs INSIDE the sandbox (and for tests); nothing in the host path calls it, and nothing defaults to it. Handing it to the minter
 * from the e2e host would run the customer's helper on the host, outside the sandbox.
 */
export function createNodeSandboxRunner(): SandboxRunner {
  return Object.freeze({
    ensureDir: (path: string) => mkdir(path, { recursive: true }),
    writeFile: (path: string, content: string) => writeFile(path, content, { mode: 0o600, flag: "wx" }),
    removeFile: (path: string) => rm(path, { force: true }),
    removeEmptyDir: (path: string) => rmdir(path),
    listDir: (path: string) => readdir(path).catch(() => []),
    readTextIfExists: (path: string) => readFile(path, "utf8").catch(() => undefined),
    run: (input: SandboxRunInput) => new Promise<SandboxRunResult>((resolve) => {
      execFile(input.command, [...input.args], { cwd: input.cwd, env: { ...input.env }, timeout: input.timeoutMs, maxBuffer: OUTPUT_MAX, killSignal: "SIGKILL", windowsHide: true }, (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        resolve({ code: failure === null ? 0 : typeof failure.code === "number" ? failure.code : null, timedOut: failure?.killed === true, stdout: String(stdout), stderr: String(stderr) });
      });
    }),
  });
}

/** The services of the run's own sandbox that the helper may use. Set from the sandbox recipe; they override anything the checkout's own files or settings would pick. */
export type SignedInSandboxServices = Readonly<{
  /** The database of the sandbox (`DATABASE_URL`). Needed by the stacks that write to a database. */
  databaseUrl?: string;
  /** The Redis of the sandbox (`REDIS_URL`). */
  redisUrl?: string;
  /** Django's settings module (`DJANGO_SETTINGS_MODULE`). Needed by the Django stack, here or in `appEnv`. */
  djangoSettingsModule?: string;
  /** The names of the run's own services on its internal network (the host of a database URL must be one of these, `app`, or loopback). */
  serviceHosts?: readonly string[];
  /** True when the app's own admin role is Django's superuser. By default `admin` is a staff user only. */
  adminIsSuperuser?: boolean;
}>;

export type SignedInMinterOptions = Readonly<{
  stack: SignedInStack;
  /** The app's checkout in the sandbox: the helper runs here, so it finds the app's own libraries and settings. */
  cwd: string;
  /** The register of the run (`createSignedInSecrets`): told the minted cookie before it is returned. */
  secrets: SignedInSecrets;
  /** The env the app is started with (`signedInAppEnv`), so that the helper sees the same data directory and settings. The signing secret is added from the mint's own input. */
  appEnv: Readonly<Record<string, string>>;
  /** The sandbox's own database, Redis and settings, set explicitly in the helper's env. */
  sandbox?: SignedInSandboxServices;
  /** What the process needs to run at all (PATH, HOME). Nothing else is inherited. Default: PATH only, from this process. */
  baseEnv?: Readonly<Record<string, string>>;
  /** Where the helper is written. Default: `test` under `cwd`. */
  testDir?: string;
  /** The sandbox's runner. Required, with no default: without one there is no minter (the run is "couldn't check"). */
  runner: SandboxRunner;
  /** The interpreters. Default `python3` and this process's own Node. */
  commands?: Readonly<{ python?: string; node?: string }>;
  timeoutMs?: number;
}>;

const PLAIN_VALUE = /^[\x21-\x7e]{8,8192}$/u;
const HELPER_CODE = /^[a-z][a-z_]{0,31}$/u;
const FLAG = /^[a-z][a-z_]{0,31}$/u;
const SPELLINGS = (value: string): string[] => {
  let decoded = value;
  try { decoded = decodeURIComponent(value); } catch { /* not encoded */ }
  return decoded === value ? [value] : [value, decoded];
};

/** What the helper's output holds: the cookie value and the flags on its one good line, or a plain code word on a failing run. Never any other text. */
function readHelperOutput(result: SandboxRunResult): { value: string; flags: string[] } {
  if (result.timedOut) throw new SignedInMintError("timeout");
  if (result.code !== 0) {
    const line = result.stderr.split("\n").find((item) => item.startsWith(MINT_ERR_MARKER));
    const word = line?.slice(MINT_ERR_MARKER.length).trim();
    throw new SignedInMintError("helper_failed", word !== undefined && HELPER_CODE.test(word) ? word : undefined);
  }
  const line = result.stdout.split("\n").find((item) => item.startsWith(MINT_OK_MARKER));
  if (line === undefined) throw new SignedInMintError("bad_output");
  let parsed: { value?: unknown; flags?: unknown };
  try { parsed = JSON.parse(line.slice(MINT_OK_MARKER.length)) as { value?: unknown; flags?: unknown }; } catch { throw new SignedInMintError("bad_output"); }
  if (typeof parsed.value !== "string" || !PLAIN_VALUE.test(parsed.value)) throw new SignedInMintError("bad_output");
  const flags = parsed.flags === undefined ? [] : parsed.flags;
  if (!Array.isArray(flags) || flags.length > 8 || !flags.every((flag) => typeof flag === "string" && FLAG.test(flag))) throw new SignedInMintError("bad_output");
  return { value: parsed.value, flags: flags as string[] };
}

// ---- the sandbox's own services only

/** Names that point at a database, a cache or a session store, in any spelling a framework uses (`DATABASE_URL`, `PGHOST`, `DB_HOST`, `REDIS_URL`, `MONGODB_URI`, ...). */
const SERVICE_NAME = /^(?:[A-Z0-9]+_)*(?:DATABASE|DB|POSTGRES(?:QL)?|PG[A-Z]*|MYSQL|MONGO(?:DB)?|REDIS|CACHE|SESSION_STORE)(?:_[A-Z0-9_]+)?$/u;
const HOST_NAME = /(?:HOST|HOSTNAME|ADDR|ADDRESS|SERVER)$/u;
const LOCAL_HOSTS = ["app", "localhost", "127.0.0.1", "::1", "[::1]"];

/** The names (never the values) of the helper's env that name a database or cache host that is not the sandbox's own. Covers URLs (`externalEnvNames`) and bare hosts (`PGHOST=db.example.com`). */
export function externalServiceNames(env: Readonly<Record<string, string>>, serviceHosts: readonly string[] = []): string[] {
  const own = new Set([...LOCAL_HOSTS, ...serviceHosts.map((host) => host.toLowerCase())]);
  const names = new Set(externalEnvNames(env, serviceHosts));
  for (const [name, value] of Object.entries(env)) {
    if (!SERVICE_NAME.test(name) || !HOST_NAME.test(name)) continue;
    const host = value.trim().toLowerCase();
    if (host !== "" && !host.startsWith("/") && !own.has(host) && !/^127\.\d+\.\d+\.\d+$/u.test(host)) names.add(name);
  }
  return [...names].sort();
}

/** `KEY=value` lines of an env file, for the names of services only. Never a name or value is kept past the check. */
function serviceEntriesOf(text: string): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/u.exec(line);
    if (match === null || !SERVICE_NAME.test(match[1]!)) continue;
    entries[match[1]!] = match[2]!.replace(/^(["'])(.*)\1$/u, "$2");
  }
  return entries;
}
const ENV_FILES = [".env", ".env.local", ".env.development", ".env.development.local", ".env.test", ".env.test.local"] as const;

/** The env of one helper run: the process basics, the app's own env, the sandbox's own services (which win over every other source), the run's secret under the app's own name, and the account of the role. */
function helperEnv(options: SignedInMinterOptions, recipe: SignedInRecipe, role: { roleRef: string }, account: { email: string; password: string }, signingSecret: string, cookieName: string): Record<string, string> {
  const base = options.baseEnv ?? (process.env.PATH === undefined ? {} : { PATH: process.env.PATH });
  const sandbox = options.sandbox ?? {};
  const hosts = [...LOCAL_HOSTS, ...(sandbox.serviceHosts ?? [])];
  return {
    ...base, ...options.appEnv,
    // Python must not leave `__pycache__` files of the app's own modules in the checkout.
    PYTHONDONTWRITEBYTECODE: "1",
    ...(sandbox.databaseUrl === undefined ? {} : { DATABASE_URL: sandbox.databaseUrl }),
    ...(sandbox.redisUrl === undefined ? {} : { REDIS_URL: sandbox.redisUrl }),
    ...(sandbox.djangoSettingsModule === undefined ? {} : { DJANGO_SETTINGS_MODULE: sandbox.djangoSettingsModule }),
    ...(sandbox.adminIsSuperuser === true ? { ROVARA_MINT_ADMIN_IS_SUPERUSER: "1" } : {}),
    ROVARA_MINT_ALLOWED_HOSTS: hosts.join(","),
    [recipe.secretEnv!]: signingSecret,
    ROVARA_MINT_SECRET_ENV: recipe.secretEnv!, ROVARA_MINT_COOKIE: cookieName,
    ROVARA_MINT_EMAIL: account.email, ROVARA_MINT_PASSWORD: account.password, ROVARA_MINT_ROLE: role.roleRef,
  };
}

/** The checkout's own env files, read for the service names the helper's env does not set. */
async function serviceEntriesFromEnvFiles(options: SignedInMinterOptions, runner: SandboxRunner, env: Readonly<Record<string, string>>): Promise<Record<string, string>> {
  const fromFiles: Record<string, string> = {};
  for (const name of ENV_FILES) {
    const text = await runner.readTextIfExists(join(options.cwd, name));
    if (text === undefined) continue;
    for (const [key, value] of Object.entries(serviceEntriesOf(text))) if (env[key] === undefined) fromFiles[key] = value;
  }
  return fromFiles;
}

/** The stacks that write to a database must be told which one: the checkout's own settings and env files are never the source. */
function sandboxServiceMissing(stack: SignedInStack, env: Readonly<Record<string, string>>): boolean {
  if (stack === "nextauth-db" || stack === "express-session-db") return env["DATABASE_URL"] === undefined;
  return stack === "django-session" && env["DJANGO_SETTINGS_MODULE"] === undefined;
}

/** Refuses a helper run that could reach a database, cache or service outside the sandbox: the env it would get, and the checkout's own env files for the names the env does not set. */
async function refuseExternalServices(options: SignedInMinterOptions, runner: SandboxRunner, env: Readonly<Record<string, string>>): Promise<void> {
  const hosts = options.sandbox?.serviceHosts ?? [];
  if (externalServiceNames(env, hosts).length > 0) throw new SignedInMintError("external_service");
  if (sandboxServiceMissing(options.stack, env)) throw new SignedInMintError("no_sandbox_service");
  if (externalServiceNames(await serviceEntriesFromEnvFiles(options, runner, env), hosts).length > 0) throw new SignedInMintError("external_service");
}

/** Removes every helper left in the test folder by a run that was stopped between writing and deleting. Returns how many it removed. Fails (`cleanup_failed`) if one cannot be removed. */
export async function sweepStaleSignedInHelpers(input: { cwd: string; testDir?: string; runner: SandboxRunner }): Promise<number> {
  const runner = input.runner;
  const dir = input.testDir ?? join(input.cwd, SIGNED_IN_HELPER_DIR);
  const stale = (await runner.listDir(dir)).filter((name) => SIGNED_IN_HELPER_NAME.test(name));
  let failed = false;
  for (const name of stale) if (!(await runner.removeFile(join(dir, name)).then(() => true, () => false))) failed = true;
  // A folder that held only helpers is theirs: it goes with them. A folder with anything else in it stays.
  if (stale.length > 0 && !failed && (await runner.listDir(dir)).length === 0) await runner.removeEmptyDir(dir).catch(() => undefined);
  if (failed) throw new SignedInMintError("cleanup_failed");
  return stale.length;
}

/** What a role was signed in as, in words the proof can show: `admin (Django staff)`, `member (no flags)`. For stacks that set no flag it is the role claim. */
export function signedInGrantLabel(stack: SignedInStack, roleRef: string, flags: readonly string[]): string {
  if (stack !== "django-session") return `${roleRef} (role claim)`;
  const words = flags.map((flag) => (flag === "is_superuser" ? "superuser" : flag === "is_staff" ? "staff" : flag));
  return `${roleRef} (Django ${words.length === 0 ? "no staff or superuser flag" : words.join(" and ")})`;
}

/** The minter, with what it learned about the accounts it made. */
export type SignedInStackMinter = SignedInMinter & Readonly<{
  /** The flags the role's user ended with (`is_staff`, `is_superuser` for Django), after its mint. Undefined before one. */
  flagsOf(profileId: string): readonly string[] | undefined;
  /** The words for what the role was signed in as, after its mint. */
  grantLabelOf(profileId: string, roleRef: string): string | undefined;
  /** Removes helpers left behind by a stopped run. Called before the first mint of a run, and by the caller before it publishes. */
  sweep(): Promise<number>;
}>;

/** Only the folders the minter made, leaf first, and only while they are empty: a folder with something else in it is left alone. */
async function removeMadeFolders(runner: SandboxRunner, dir: string, madeRoot: string): Promise<void> {
  for (let path = dir; path.length >= madeRoot.length; path = dirname(path)) {
    if (await runner.removeEmptyDir(path).then(() => false, () => true)) break;
    if (path === madeRoot) break;
  }
}

/** The `minter` for session path `c` (R3-2's hook, `createChromiumSignedInDriver({ minter })`). */
export function createSignedInMinter(options: SignedInMinterOptions): SignedInStackMinter {
  if (!SIGNED_IN_STACKS.includes(options.stack)) throw new Error("no sign-in helper for this stack");
  const runner = options.runner;
  if (runner === undefined) throw new Error("the sign-in helper needs the sandbox runner");
  const dir = options.testDir ?? join(options.cwd, SIGNED_IN_HELPER_DIR);
  const helper = signedInHelperSource(options.stack);
  const command = helper.runtime === "python" ? options.commands?.python ?? "python3" : options.commands?.node ?? process.execPath;
  const flags = new Map<string, readonly string[]>();
  const sweep = () => sweepStaleSignedInHelpers({ cwd: options.cwd, testDir: dir, runner });
  // Once, before the first helper of the run is written: every mint waits for it, so a sweep never meets a helper of this run.
  let swept: Promise<number> | undefined;

  const mint: SignedInMinter = async ({ recipe, role, account, signingSecret }) => {
    if (signingSecret === undefined || signingSecret === "" || recipe.secretEnv === undefined) throw new SignedInMintError("no_secret");
    const cookieName = recipe.sessionCookieName;
    if (cookieName === undefined) throw new SignedInMintError("no_cookie_name");
    const env = helperEnv(options, recipe, role, account, signingSecret, cookieName);
    await refuseExternalServices(options, runner, env);
    swept ??= sweep();
    await swept;
    const file = join(dir, `${SIGNED_IN_HELPER_PREFIX}${randomBytes(8).toString("hex")}.${helper.extension}`);
    let madeRoot: string | undefined;
    let written = false;
    let minted: { name: string; value: string } | undefined;
    let failure: unknown;
    try {
      try {
        madeRoot = await runner.ensureDir(dir);
        written = true; // from here a file may exist, even if the write itself fails half way
        await runner.writeFile(file, helper.source);
      } catch { throw new SignedInMintError("write_failed"); }
      const result = await runner.run({ command, args: [file], cwd: options.cwd, env, timeoutMs: options.timeoutMs ?? 30_000 });
      const output = readHelperOutput(result);
      // Told to the register before the value goes anywhere: the cookie in every spelling it may later be written in.
      options.secrets.registerIssued(SPELLINGS(output.value).map((spelling) => ({ kind: "cookie" as const, name: cookieName, value: spelling, httpOnly: true, minted: true })));
      flags.set(role.profileId, Object.freeze(output.flags));
      minted = { name: cookieName, value: output.value };
    } catch (error) { failure = error; }
    // The helper goes whether or not it worked. A helper that cannot be removed fails the mint, even a good one.
    let removed = true;
    if (written) removed = await runner.removeFile(file).then(() => true, () => false);
    if (removed && madeRoot !== undefined) await removeMadeFolders(runner, dir, madeRoot);
    if (!removed) throw new SignedInMintError("cleanup_failed");
    if (failure !== undefined) throw failure as Error;
    return minted!;
  };
  return Object.assign(mint, {
    flagsOf: (profileId: string) => flags.get(profileId),
    grantLabelOf: (profileId: string, roleRef: string) => { const found = flags.get(profileId); return found === undefined ? undefined : signedInGrantLabel(options.stack, roleRef, found); },
    sweep,
  });
}

/** The minter for an app whose profile says `auth`, or undefined when its stack has no helper (R3-2's driver then reports path `c` as unavailable). */
export function signedInMinterFor(auth: Pick<AuthFacts, "library" | "stack" | "sessionKind"> | undefined, options: Omit<SignedInMinterOptions, "stack">): SignedInStackMinter | undefined {
  const stack = signedInStackOf(auth);
  return stack === undefined ? undefined : createSignedInMinter({ ...options, stack });
}
