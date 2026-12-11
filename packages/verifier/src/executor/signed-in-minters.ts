// R3-3 (RUNG3-SPIKE-1210.md section 4): path (c), where Rovara mints a signed-in session itself inside the sandbox. This file is the `minter` that R3-2's driver (`SignedInMinter`, signed-in-chromium.ts) takes for session path `c`.
//
// One helper per stack (`signed-in-minter-sources.ts`). For one mint the minter:
//   1. writes the helper into the test folder of the checkout under a random name (`rovara-mint-<16 hex>.<py|cjs>`, mode 0600, no secret in the text);
//   2. runs it in the checkout with the app's own env, the run's signing secret under the app's own env name, and the account of the role (email, role; the password only for a Django user it has to create);
//   3. reads the one `ROVARA_MINT_OK` line, and tells the session-secret register the cookie (and its decoded spelling) BEFORE the cookie is returned, so no output of the run can carry it;
//   4. deletes the helper, and the test folder if the minter made it, whether or not the helper worked.
// The helper is never in the customer's repo after the run. If it cannot be deleted the mint fails (a helper left behind is a bypass left behind).
//
// A failure of any step throws a `SignedInMintError` with a fixed code and a fixed message: nothing the helper printed, no path, no value of the run. R3-2's driver reads a throw from the minter as a sign-in that did not work, which the run
// reports as "Couldn't check". A stack with no helper (MemoryStore, `cookie-session`, the Rails cookie store, a hosted provider) has no minter at all (`signedInMinterFor` returns undefined) and `sessionPathOf` says `b`.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AuthFacts, SessionPath, SignedInRecipe } from "@agentx/contracts";
import type { SignedInMinter } from "./signed-in-chromium.js";
import { MINT_ERR_MARKER, MINT_OK_MARKER, SIGNED_IN_STACKS, signedInHelperSource, type SignedInStack } from "./signed-in-minter-sources.js";
import type { SignedInSecrets } from "./signed-in-secrets.js";

export { SIGNED_IN_STACKS, signedInHelperSource, type SignedInStack } from "./signed-in-minter-sources.js";

/** The name every helper is written under. R3-6's guard blocks a pull request that adds a file with a name like this. */
export const SIGNED_IN_HELPER_NAME = /^rovara-mint-[0-9a-f]{16}\.(?:py|cjs)$/u;
/** The folder the helper is written into when the caller names none, under the checkout. */
export const SIGNED_IN_HELPER_DIR = "test";

export const SIGNED_IN_MINT_CODES = ["no_secret", "no_cookie_name", "write_failed", "helper_failed", "timeout", "bad_output", "cleanup_failed"] as const;
export type SignedInMintCode = (typeof SIGNED_IN_MINT_CODES)[number];
const MINT_MESSAGES: Readonly<Record<SignedInMintCode, string>> = Object.freeze({
  no_secret: "the run has no signing secret to mint a session with",
  no_cookie_name: "the recipe names no cookie to set the minted session under",
  write_failed: "the sign-in helper could not be written into the sandbox's test folder",
  helper_failed: "the sign-in helper could not make a session",
  timeout: "the sign-in helper took too long",
  bad_output: "the sign-in helper gave an answer that is not a session",
  cleanup_failed: "the sign-in helper could not be removed from the sandbox's test folder",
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
  if (sessionKind === "hosted" || sessionKind === "memory" || stack === "rails") return undefined;
  if (stack === "django") return sessionKind === "db" || sessionKind === "cookie-store" ? "django-session" : undefined;
  if (library === "next-auth") return sessionKind === "jwt" ? "nextauth-jwt" : sessionKind === "db" ? "nextauth-db" : undefined;
  if (library === "cookie-session") return undefined;
  if (sessionKind === "jwt") return "express-jwt";
  if (sessionKind === "db" && (library === "express-session" || library === "passport")) return "express-session-db";
  return undefined;
}

/** The session path the run uses for this app, from the profile's `auth`: `c` when a helper exists for its stack, else `b` when the app has a sign-up, else none (rung 4's sentence). Path `a` is lane R3-5's. */
export function sessionPathOf(auth: Pick<AuthFacts, "library" | "stack" | "sessionKind" | "signUp"> | undefined): SessionPath | undefined {
  if (auth === undefined || auth.sessionKind === "hosted") return undefined;
  if (signedInStackOf(auth) !== undefined) return "c";
  return auth.signUp ? "b" : undefined;
}

export type SandboxRunInput = Readonly<{ command: string; args: readonly string[]; cwd: string; env: Readonly<Record<string, string>>; timeoutMs: number }>;
export type SandboxRunResult = Readonly<{ code: number | null; timedOut: boolean; stdout: string; stderr: string }>;
/** The sandbox, as the minter sees it: a few files and one process. The real one is `createNodeSandboxRunner`; a test can use its own. */
export type SandboxRunner = Readonly<{
  /** Makes the folder (and its parents) and returns the first one it made (undefined when it was all there), so that only a folder the minter made is removed. */
  ensureDir(path: string): Promise<string | undefined>;
  writeFile(path: string, content: string): Promise<void>;
  removeFile(path: string): Promise<void>;
  /** Removes an EMPTY folder; fails (and does nothing) for one with something in it. */
  removeEmptyDir(path: string): Promise<void>;
  run(input: SandboxRunInput): Promise<SandboxRunResult>;
}>;

const OUTPUT_MAX = 64 * 1024;
export function createNodeSandboxRunner(): SandboxRunner {
  return Object.freeze({
    ensureDir: (path: string) => mkdir(path, { recursive: true }),
    writeFile: (path: string, content: string) => writeFile(path, content, { mode: 0o600, flag: "wx" }),
    removeFile: (path: string) => rm(path, { force: true }),
    removeEmptyDir: (path: string) => rmdir(path),
    run: (input: SandboxRunInput) => new Promise<SandboxRunResult>((resolve) => {
      execFile(input.command, [...input.args], { cwd: input.cwd, env: { ...input.env }, timeout: input.timeoutMs, maxBuffer: OUTPUT_MAX, killSignal: "SIGKILL", windowsHide: true }, (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        resolve({ code: failure === null ? 0 : typeof failure.code === "number" ? failure.code : null, timedOut: failure?.killed === true, stdout: String(stdout), stderr: String(stderr) });
      });
    }),
  });
}

export type SignedInMinterOptions = Readonly<{
  stack: SignedInStack;
  /** The app's checkout in the sandbox: the helper runs here, so it finds the app's own libraries and settings. */
  cwd: string;
  /** The register of the run (`createSignedInSecrets`): told the minted cookie before it is returned. */
  secrets: SignedInSecrets;
  /** The env the app is started with (`signedInAppEnv`), so that the helper sees the same data directory, database and settings. The signing secret is added from the mint's own input. */
  appEnv: Readonly<Record<string, string>>;
  /** What the process needs to run at all (PATH, HOME). Nothing else is inherited. Default: PATH only, from this process. */
  baseEnv?: Readonly<Record<string, string>>;
  /** Where the helper is written. Default: `test` under `cwd`. */
  testDir?: string;
  runner?: SandboxRunner;
  /** The interpreters. Default `python3` and this process's own Node. */
  commands?: Readonly<{ python?: string; node?: string }>;
  timeoutMs?: number;
}>;

const PLAIN_VALUE = /^[\x21-\x7e]{8,8192}$/u;
const HELPER_CODE = /^[a-z][a-z_]{0,31}$/u;
const SPELLINGS = (value: string): string[] => {
  let decoded = value;
  try { decoded = decodeURIComponent(value); } catch { /* not encoded */ }
  return decoded === value ? [value] : [value, decoded];
};

/** What the helper's output holds: the cookie value on its one good line, or a plain code word on a failing run. Never any other text. */
function readHelperOutput(result: SandboxRunResult): string {
  if (result.timedOut) throw new SignedInMintError("timeout");
  if (result.code !== 0) {
    const line = result.stderr.split("\n").find((item) => item.startsWith(MINT_ERR_MARKER));
    const word = line?.slice(MINT_ERR_MARKER.length).trim();
    throw new SignedInMintError("helper_failed", word !== undefined && HELPER_CODE.test(word) ? word : undefined);
  }
  const line = result.stdout.split("\n").find((item) => item.startsWith(MINT_OK_MARKER));
  if (line === undefined) throw new SignedInMintError("bad_output");
  let value: unknown;
  try { value = (JSON.parse(line.slice(MINT_OK_MARKER.length)) as { value?: unknown }).value; } catch { throw new SignedInMintError("bad_output"); }
  if (typeof value !== "string" || !PLAIN_VALUE.test(value)) throw new SignedInMintError("bad_output");
  return value;
}

/** The env of one helper run: the process basics, the app's own env, the run's secret under the app's own name, and the account of the role. */
function helperEnv(options: SignedInMinterOptions, recipe: SignedInRecipe, role: { roleRef: string }, account: { email: string; password: string }, signingSecret: string, cookieName: string): Record<string, string> {
  const base = options.baseEnv ?? (process.env.PATH === undefined ? {} : { PATH: process.env.PATH });
  return {
    ...base, ...options.appEnv,
    // Python must not leave `__pycache__` files of the app's own modules in the checkout.
    PYTHONDONTWRITEBYTECODE: "1",
    [recipe.secretEnv!]: signingSecret,
    ROVARA_MINT_SECRET_ENV: recipe.secretEnv!, ROVARA_MINT_COOKIE: cookieName,
    ROVARA_MINT_EMAIL: account.email, ROVARA_MINT_PASSWORD: account.password, ROVARA_MINT_ROLE: role.roleRef,
  };
}

/** The `minter` for session path `c` (R3-2's hook, `createChromiumSignedInDriver({ minter })`). */
export function createSignedInMinter(options: SignedInMinterOptions): SignedInMinter {
  if (!SIGNED_IN_STACKS.includes(options.stack)) throw new Error("no sign-in helper for this stack");
  const runner = options.runner ?? createNodeSandboxRunner();
  const dir = options.testDir ?? join(options.cwd, SIGNED_IN_HELPER_DIR);
  const helper = signedInHelperSource(options.stack);
  const command = helper.runtime === "python" ? options.commands?.python ?? "python3" : options.commands?.node ?? process.execPath;

  return async ({ recipe, role, account, signingSecret }) => {
    if (signingSecret === undefined || signingSecret === "" || recipe.secretEnv === undefined) throw new SignedInMintError("no_secret");
    const cookieName = recipe.sessionCookieName;
    if (cookieName === undefined) throw new SignedInMintError("no_cookie_name");
    const file = join(dir, `rovara-mint-${randomBytes(8).toString("hex")}.${helper.extension}`);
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
      const result = await runner.run({ command, args: [file], cwd: options.cwd, env: helperEnv(options, recipe, role, account, signingSecret, cookieName), timeoutMs: options.timeoutMs ?? 30_000 });
      const value = readHelperOutput(result);
      // Told to the register before the value goes anywhere: the cookie in every spelling it may later be written in.
      options.secrets.registerIssued(SPELLINGS(value).map((spelling) => ({ kind: "cookie" as const, name: cookieName, value: spelling, httpOnly: true, minted: true })));
      minted = { name: cookieName, value };
    } catch (error) { failure = error; }
    // The helper goes whether or not it worked. A helper that cannot be removed fails the mint, even a good one.
    let removed = true;
    if (written) removed = await runner.removeFile(file).then(() => true, () => false);
    if (removed && madeRoot !== undefined) {
      // Only the folders the minter made, leaf first, and only while they are empty: a folder with something else in it is left alone.
      for (let path = dir; path.length >= madeRoot.length; path = dirname(path)) {
        if (await runner.removeEmptyDir(path).then(() => false, () => true)) break;
        if (path === madeRoot) break;
      }
    }
    if (!removed) throw new SignedInMintError("cleanup_failed");
    if (failure !== undefined) throw failure;
    return minted!;
  };
}

/** The minter for an app whose profile says `auth`, or undefined when its stack has no helper (R3-2's driver then reports path `c` as unavailable). */
export function signedInMinterFor(auth: Pick<AuthFacts, "library" | "stack" | "sessionKind"> | undefined, options: Omit<SignedInMinterOptions, "stack">): SignedInMinter | undefined {
  const stack = signedInStackOf(auth);
  return stack === undefined ? undefined : createSignedInMinter({ ...options, stack });
}
