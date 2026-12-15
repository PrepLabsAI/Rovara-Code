// PROD smoke 12-14, D1 (second half): an app whose own contract declares a seed step cannot start without it. The orders fixture's server reads its users from `ROVARA_DATA_DIR` at startup and exits
// ("run scripts/seed.mjs first"); its package.json declares that step (`agentx.e2e.recipe.seed`, under the `rovara-accounts-file/v1` seed profile). The task-time e2e host already runs it: it writes an accounts file, runs
// the declared seed with `ROVARA_ACCOUNTS_FILE` and `ROVARA_DATA_DIR`, and starts the app with the same two. This file is Get ready's and the task-time browser run's ONE reading of that step and ONE way to run it:
//   - `declaredSeedOf(manifest)`: the declared step, read leniently and within bounds (plain words only, a time the contract allows). Nothing is guessed: no declaration, no seed.
//   - `seedPrelude(seed)`: the shell lines that make a run folder, write the accounts (random passwords made on the spot, so no secret is in the command text or in "Show commands"), run the seed with its declared env and
//     time limit, and leave `ROVARA_ACCOUNTS_FILE` and `ROVARA_DATA_DIR` exported for the app that starts next. A seed that fails prints a fixed marker and ends the script, so the app is never started over a missing seed.
//   - `seedFailureOf(output, seed)`: the plain sentence for that failure, for the row ("Run the app: ...").
import { E2E_ACCOUNTS_FILE_SEED_PROFILE, E2E_SEED_COMMAND_MAX_TIMEOUT_MS, isE2EServiceEnvName, redactText } from "@agentx/contracts";
import { ownEntries, ownGet } from "../safe-yaml.js";

export type DeclaredSeedProfile = { profileId: string; tenantRef: string; roleRef: string };
/** The seed step a repository declares: its command (plain words), where it runs (relative to the app's folder), its env and time limit, and the accounts it seeds. */
export type DeclaredSeed = { program: string; args: string[]; cwd: string; env: Record<string, string>; timeoutSeconds: number; profiles: DeclaredSeedProfile[] };

/** What a failed seed prints, and what the failure sentence is read from. */
export const SEED_FAILED_MARK = "ROVARA_SEED_FAILED=";
export const SEED_LAST_MARK = "ROVARA_SEED_LAST=";

// Neither the program nor the folder may start with `-`: it would read as an option of `timeout` or `cd`.
const PROGRAM = /^[A-Za-z0-9_./@][A-Za-z0-9_./@-]{0,199}$/u;
const SHELL_PROGRAM = /(?:^|\/)(?:sh|bash|zsh|dash|ash|fish|cmd|powershell|pwsh)(?:\.exe)?$/iu;
const WORD = /^[A-Za-z0-9_./:=@%+,-]{1,200}$/u;
const CWD = /^(?:\.|[A-Za-z0-9_@][A-Za-z0-9._@-]*(?:\/[A-Za-z0-9_@][A-Za-z0-9._@-]*)*)$/u;
const REF = /^[A-Za-z0-9._@-]{1,120}$/u;
/** The variables Rovara sets itself (every `ROVARA_` name, and PORT, the app start's): a variable the repository declares never replaces them. */
export const isHostSetEnvName = (name: string): boolean => name === "PORT" || name.startsWith("ROVARA_");
const MAX_ARGS = 16;
const MAX_ENV = 8;
const MAX_PROFILES = 8;

const profilesOf = (contract: unknown): DeclaredSeedProfile[] => {
  const list = ownGet(contract, "accountProfiles");
  return (Array.isArray(list) ? list : []).flatMap((entry: unknown) => {
    const [profileId, tenantRef, roleRef, scope] = ["profileId", "tenantRef", "roleRef", "scope"].map((key) => ownGet(entry, key));
    return scope === "synthetic-test" && [profileId, tenantRef, roleRef].every((value) => typeof value === "string" && REF.test(value)) ? [{ profileId: profileId as string, tenantRef: tenantRef as string, roleRef: roleRef as string }] : [];
  }).slice(0, MAX_PROFILES);
};

/**
 * The seed step a package.json declares in its application contract (`agentx.e2e`): `recipe.seed` under the accounts-file seed profile, with the accounts the contract declares. Undefined unless the step reads whole:
 * a plain program (never a shell), plain arguments, a plain relative folder, env names the contract accepts and plain values, a time limit, and at least one declared account (the seed has nothing to read without one).
 */
export function declaredSeedOf(manifest: unknown): DeclaredSeed | undefined {
  const contract = ownGet(ownGet(manifest, "agentx"), "e2e");
  const recipe = ownGet(contract, "recipe");
  const seed = ownGet(recipe, "seed");
  if (seed === undefined || ownGet(recipe, "seedProfileId") !== E2E_ACCOUNTS_FILE_SEED_PROFILE) return undefined;
  const program = ownGet(seed, "program");
  const args = ownGet(seed, "args");
  const cwd = ownGet(seed, "cwd");
  const timeoutMs = ownGet(seed, "timeoutMs");
  const declaredEnv = ownEntries(ownGet(seed, "env"));
  const profiles = profilesOf(contract);
  if (typeof program !== "string" || !PROGRAM.test(program) || SHELL_PROGRAM.test(program) || !Array.isArray(args) || args.length > MAX_ARGS || !args.every((arg: unknown) => typeof arg === "string" && WORD.test(arg))) return undefined;
  if (typeof cwd !== "string" || !CWD.test(cwd) || cwd.split("/").includes("..") || typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 1) return undefined;
  if (declaredEnv.length > MAX_ENV || profiles.length === 0) return undefined;
  const env: Record<string, string> = {};
  for (const [name, value] of declaredEnv) {
    if (!isE2EServiceEnvName(name) || typeof value !== "string" || !WORD.test(value)) return undefined;
    if (!isHostSetEnvName(name)) env[name] = value;
  }
  return { program, args: args as string[], cwd, env, timeoutSeconds: Math.ceil(Math.min(timeoutMs, E2E_SEED_COMMAND_MAX_TIMEOUT_MS) / 1000), profiles };
}

/** The sentence a step is shown by: its program and arguments, as the repository wrote them. */
export const seedWordsOf = (seed: Pick<DeclaredSeed, "program" | "args">): string => [seed.program, ...seed.args].join(" ");

// Writes `rovara-accounts/v1` (one account per declared profile, an address and a password made here, owner-only) into the run folder. It holds no single quote: it sits in single quotes in the shell.
const ACCOUNTS_SCRIPT = [
  'const c=require("crypto"),f=require("fs");const d=process.env.ROVARA_SEED_DIR;const p=JSON.parse(process.env.ROVARA_SEED_PROFILES);',
  'const label=(s)=>s.toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"").slice(0,40)||"account";',
  'f.writeFileSync(d+"/accounts.json",JSON.stringify({schemaVersion:"rovara-accounts/v1",accounts:p.map((a)=>({profileId:a.p,email:"rovara-"+label(a.p)+"-"+c.randomBytes(3).toString("hex")+"@example.test",password:c.randomBytes(24).toString("base64url"),tenantRef:a.t,roleRef:a.r}))}),{mode:0o600});',
].join("");

/**
 * The shell lines that run a declared seed step before the app: a run folder (removed when the script ends), the accounts file, the seed (its declared env and time limit, in its own folder), and the two exported variables the
 * app reads. On any failure it prints `SEED_FAILED_MARK` and the seed's last output line and ends the script with 1. Every value in it is a plain word that `declaredSeedOf` checked.
 */
export function seedPrelude(seed: DeclaredSeed): string {
  const profiles = JSON.stringify(seed.profiles.map((profile) => ({ p: profile.profileId, t: profile.tenantRef, r: profile.roleRef })));
  const env = Object.entries(seed.env).map(([name, value]) => `${name}=${value}`).join(" ");
  return [
    'rovara_seed_dir=$(mktemp -d "${TMPDIR:-/tmp}/rovara-seed.XXXXXX") || exit 1',
    "trap 'rm -rf \"$rovara_seed_dir\"' EXIT",
    // A stopped run (the runners send the group SIGTERM) still removes the folder: a shell ended by a signal it does not trap skips its EXIT trap (dash).
    "trap 'exit 143' HUP INT TERM",
    'mkdir -p "$rovara_seed_dir/data"',
    `ROVARA_SEED_DIR="$rovara_seed_dir" ROVARA_SEED_PROFILES='${profiles}' node -e '${ACCOUNTS_SCRIPT}' || { echo "${SEED_FAILED_MARK}accounts"; exit 1; }`,
    'export ROVARA_ACCOUNTS_FILE="$rovara_seed_dir/accounts.json" ROVARA_DATA_DIR="$rovara_seed_dir/data"',
    `rovara_limit=""; command -v timeout >/dev/null 2>&1 && rovara_limit="timeout ${String(seed.timeoutSeconds)}"`,
    `rovara_out=$(cd ${seed.cwd} && ${env === "" ? "" : `${env} `}$rovara_limit ${seedWordsOf(seed)} 2>&1); rovara_code=$?`,
    `[ $rovara_code -eq 0 ] || { echo "${SEED_FAILED_MARK}$rovara_code"; printf '%s\\n' "$rovara_out" | tail -n 1 | cut -c1-200 | sed 's/^/${SEED_LAST_MARK}/'; exit 1; }`,
  ].join("\n");
}

/** The seed prelude of a package.json's text (the task-time browser run reads the manifest from the sandbox it starts the app in): undefined when it does not parse or declares no seed. */
export function seedPreludeOfManifest(text: string): string | undefined {
  try {
    const seed = declaredSeedOf(JSON.parse(text) as unknown);
    return seed === undefined ? undefined : seedPrelude(seed);
  } catch { return undefined; }
}

const FAILURE_MAX = 300;
/** Whether the broker keeps the sentence as it is: it refuses the whole row when the redactor would change `appFailure`. */
const stable = (text: string): boolean => redactText(text) === text;
/**
 * The plain sentence for a seed that did not pass, read from what the script printed; undefined when it printed no failure. The whole sentence (the repository's own program and arguments too) is redacted, then cut, and only a
 * sentence the redactor leaves unchanged is returned, so the broker never refuses the row over it: else the sentence without the seed's last line, else one without the step's words. Control characters never reach the row.
 */
export function seedFailureOf(output: string, seed: Pick<DeclaredSeed, "program" | "args">): string | undefined {
  const code = new RegExp(`${SEED_FAILED_MARK}(\\w{1,12})`, "u").exec(output)?.[1];
  if (code === undefined) return undefined;
  const last = new RegExp(`${SEED_LAST_MARK}([^\\n]*)`, "u").exec(output)?.[1]?.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
  const why = code === "124" ? "it ran out of time" : code === "accounts" ? "the test accounts could not be made" : `exit ${code}`;
  const head = `the seed step (${seedWordsOf(seed)}) did not pass (${why})`;
  const sentences = [last === undefined || last === "" ? head : `${head}: ${last}`, head].map((text) => redactText(text).slice(0, FAILURE_MAX));
  return sentences.find(stable) ?? `the seed step did not pass (${why})`;
}
