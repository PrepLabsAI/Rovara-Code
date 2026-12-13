// R3-5 (rung 3, path a, RUNG3-SPIKE-1210.md section 4): the repo's own test login. It plugs into the `SignedInRepoLogin` hook of signed-in-chromium.ts (R3-2's driver).
//
// Two ways the repository signs a test user in are used, both only when the repo already has them (nothing is added to the customer's code):
//   - a Playwright setup project: run it in the sandbox (`npx playwright test --project=<setup>`), read the `storageState` file it writes, and put its cookies and local storage into the role's browser context;
//   - a seed (`npm run db:seed`, `prisma db seed`, `rails db:seed`): run it in the sandbox, then sign in through the app's own form with the credentials the seed file itself holds (a dev seed's literal email and password).
// What is refused, before anything runs (`planRepoLogin`), and read as "couldn't check":
//   - a login that reads a CI secret from the environment (`E2E_PASSWORD`, a token, an API key, a user name from CI) that the run does not itself provide;
//   - a login whose files name a URL that is not the local app, a loopback host, `app` or one of the run's own services, or whose env URL in the run points outside the run's network;
//   - an app whose sign-in is hosted by a provider, and an app the profile says has no repo login of that kind.
// Every value a session holds goes to the issued list, so that R3-2's register is told before the session is used. The text of the command is kept in the record: it is the repo's own script name, and holds no value of the run.
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { z } from "zod";
import type { AuthFacts } from "@agentx/contracts";
import type { SignedInRepoLogin } from "./signed-in-chromium.js";
import { externalEnvNames } from "./signed-in-egress.js";
import type { SignedInIssuedValue } from "./signed-in-secrets.js";

export type RepoLoginRefusal = "hosted" | "no_repo_login" | "ci_secret" | "non_local_url" | "no_credentials";
export type SeedCredential = Readonly<{ email: string; password: string; hints: readonly string[] }>;
export type RepoLoginPlan =
  | Readonly<{ kind: "playwright_setup"; command: string; storageStates: readonly string[] }>
  | Readonly<{ kind: "seed"; command: string; credentials: readonly SeedCredential[] }>;
export type RepoLoginPlanResult = Readonly<{ ok: true; plan: RepoLoginPlan }> | Readonly<{ ok: false; reason: RepoLoginRefusal }>;

export type RepoLoginInput = Readonly<{
  /** The profile's `app.auth` (R3-1). */
  auth: AuthFacts | undefined;
  /** The files of the repository the login is made of, by path: the Playwright config and setup files, `package.json`, the seed files. Read by the caller from the checkout. */
  files: Readonly<Record<string, string>>;
  /** The env the run gives the login (the same one it starts the app with). Names in it are Rovara's; a name that is not in it is not. */
  runEnv: Readonly<Record<string, string>>;
  serviceHosts?: readonly string[];
  /** Roles the run signs in, by `roleRef`. Used to pick a storage state file or a seed user for each. */
  roleRefs: readonly string[];
}>;

const SECRETISH = /PASS(?:WORD|WD)?|SECRET|TOKEN|API_?KEY|PRIVATE|CREDENTIAL|(?:^|_)(?:USER(?:NAME)?|EMAIL|LOGIN)(?:_|$)|^CI_|^GITHUB_|^E2E_|^STAGING_|^PROD(?:UCTION)?_/u;
const ENV_READS: readonly RegExp[] = [
  /process\.env\.([A-Z][A-Z0-9_]{1,63})/gu, /process\.env\[\s*["']([A-Z][A-Z0-9_]{1,63})["']\s*\]/gu, /import\.meta\.env\.([A-Z][A-Z0-9_]{1,63})/gu,
  /os\.environ(?:\.get)?\s*[[(]\s*["']([A-Z][A-Z0-9_]{1,63})["']/gu, /os\.getenv\(\s*["']([A-Z][A-Z0-9_]{1,63})["']/gu,
  /\bENV(?:\.fetch\(|\[)\s*["']([A-Z][A-Z0-9_]{1,63})["']/gu, /\benv(?:\.str)?\(\s*["']([A-Z][A-Z0-9_]{1,63})["']/gu,
];
const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|app|[a-z0-9-]+\.localhost)$/iu;
// A URL of any scheme that opens a connection (web, database, cache, queue), with its optional user info. Captures the host (with port) and the path.
const URL_LITERAL = /\b(?:https?|wss?|postgres(?:ql)?|mysql2?|rediss?|mongodb(?:\+srv)?|amqps?):\/\/(?:[^\s"'`/@<>]*@)?([A-Za-z0-9.[\]:-]+)(\/[^\s"'`)<>]*)?/gu;
const ASSET_PATH = /\.(?:png|jpe?g|gif|svg|webp|ico|css|woff2?)(?:[?#]|$)/iu;
const XML_NAMESPACE_HOST = /^(?:www\.w3\.org|schemas\.[a-z.]+|json-schema\.org)$/iu;

/** Names the file reads from the environment. Names only. */
export function envNamesRead(text: string): string[] {
  const names = new Set<string>();
  for (const pattern of ENV_READS) for (const match of text.matchAll(pattern)) if (match[1] !== undefined) names.add(match[1]);
  for (const match of text.matchAll(/\{([^}]{1,300})\}\s*=\s*process\.env\b/gu)) for (const part of (match[1] ?? "").split(",")) {
    const name = part.split(":")[0]?.trim() ?? "";
    if (/^[A-Z][A-Z0-9_]{1,63}$/u.test(name)) names.add(name);
  }
  return [...names];
}

const withoutComments = (text: string): string => text.split("\n").filter((line) => !/^\s*(?:\/\/|#|\*|\/\*)/u.test(line)).join("\n");

/** The hosts of the URL literals a file names, other than assets and XML namespaces. */
export function urlHostsIn(text: string): string[] {
  return [...withoutComments(text).matchAll(URL_LITERAL)]
    .filter((match) => !ASSET_PATH.test(match[2] ?? "") && !XML_NAMESPACE_HOST.test((match[1] ?? "").split(":")[0] ?? ""))
    .map((match) => (match[1] ?? "").replace(/:\d{1,5}$/u, "").toLowerCase());
}

/** A file that reads the env of a person, or a secret-looking name the run does not itself provide, is a CI secret. */
function readsCiSecret(texts: readonly string[], person: ReadonlySet<string>, runEnv: Readonly<Record<string, string>>): boolean {
  return texts.some((text) => envNamesRead(text).some((name) => person.has(name) || (!(name in runEnv) && SECRETISH.test(name))));
}

/** Whether any of the texts names a host that is neither the local app nor one of the run's own services. */
function namesForeignHost(hostsOf: (text: string) => string[], texts: readonly string[], own: ReadonlySet<string>): boolean {
  return texts.some((text) => hostsOf(text).some((host) => !LOCAL_HOST.test(host) && !own.has(host)));
}

/** The first reason the login's files must be refused, or undefined. `serviceHosts` are the run's own services. */
export function refusalOfLoginFiles(input: Pick<RepoLoginInput, "auth" | "runEnv" | "serviceHosts">, texts: readonly string[], configTexts: readonly string[] = []): "ci_secret" | "non_local_url" | undefined {
  const person = new Set((input.auth?.env ?? []).filter((entry) => entry.kind === "person").map((entry) => entry.name));
  const own = new Set((input.serviceHosts ?? []).map((host) => host.toLowerCase()));
  // The run's own env: a URL in it that is outside the run's network is refused like a literal one.
  if (externalEnvNames(input.runEnv, input.serviceHosts).length > 0) return "non_local_url";
  if (readsCiSecret(texts, person, input.runEnv)) return "ci_secret";
  if (namesForeignHost(urlHostsIn, texts, own)) return "non_local_url";
  // Env files and the framework's own database and cache configs: the hosts they name must be the local app or one of the run's services.
  return namesForeignHost(configHostsIn, configTexts, own) ? "non_local_url" : undefined;
}

/** `.env*` files and the framework configs that name a database, cache, queue or API host. */
export const ENV_FILE_PATH = /(?:^|\/)\.env(?:\.[\w.-]+)?$/u;
export const DB_CONFIG_PATH = /(?:^|\/)(?:config\/(?:database|mongoid|redis|cable|cache|queue|sidekiq)\.yml|ormconfig\.(?:json|[cm]?[jt]s)|knexfile\.[cm]?[jt]s|prisma\/schema\.prisma|drizzle\.config\.[cm]?[jt]s|sequelize\.config\.[cm]?[jt]s|config\/config\.json|(?:config\/)?settings(?:\/\w+)?\.py)$/u;
const HOST_KEY = /(?:^|[\s{,(])["']?[\w.-]*host[\w.-]*["']?\s*(?::|=>|=)\s*["']?([^\s"',#}]+)/gimu;
const NOT_A_LITERAL_HOST = /[<$%{]|\benv\b|process\.env|^(?:~|null|none|nil)$/iu;

/** The hosts an env file or a database config names: the host of any connection URL, and the value of any `host`-like key. A value that is computed (ERB, `$VAR`, `env(...)`) names nothing here. Lowercase, port removed. */
export function configHostsIn(text: string): string[] {
  const hosts = new Set<string>(urlHostsIn(text));
  for (const match of withoutComments(text).matchAll(HOST_KEY)) {
    const value = (match[1] ?? "").replace(/^["']|["']$/gu, "");
    if (value.length === 0 || NOT_A_LITERAL_HOST.test(value) || value.startsWith("/") || !/^(?:[A-Za-z0-9][A-Za-z0-9.:-]*|\[[0-9A-Fa-f:]+\])$/u.test(value)) continue;
    hosts.add(value.replace(/:\d{1,5}$/u, "").toLowerCase());
  }
  return [...hosts];
}

const JS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const IMPORT_SPECIFIERS: readonly RegExp[] = [/\bfrom\s+["']([^"']+)["']/gu, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu, /\brequire\s*\(\s*["']([^"']+)["']\s*\)/gu, /^\s*import\s+["']([^"']+)["']/gmu, /\brequire_relative\s+["']([^"']+)["']/gu];
const CLOSURE_DEPTH = 4;
const CLOSURE_FILES = 40;

/** The file of the repo a relative (or `@/`, `~/`, `#/` alias) import names, or undefined for a package and for a file that is not among the files. */
export function resolveImport(from: string, specifier: string, files: Readonly<Record<string, string>>): string | undefined {
  const bases = specifier.startsWith(".") ? [posix.normalize(posix.join(posix.dirname(from), specifier))] : /^[@~#]\//u.test(specifier) ? [`src/${specifier.slice(2)}`, specifier.slice(2), `app/${specifier.slice(2)}`] : [];
  for (const base of bases) {
    if (base.startsWith("..") || base.startsWith("/")) continue;
    const swapped = /\.[cm]?jsx?$/u.test(base) ? JS_EXTENSIONS.map((extension) => base.replace(/\.[cm]?jsx?$/u, extension)) : [];
    const found = [base, ...JS_EXTENSIONS.map((extension) => `${base}${extension}`), ...swapped, ...JS_EXTENSIONS.map((extension) => `${base}/index${extension}`), `${base}.rb`].find((candidate) => candidate in files);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The files of the repo that one file imports (a package and a file that is not among the files are left out). */
function importsOf(path: string, files: Readonly<Record<string, string>>): string[] {
  const found: string[] = [];
  for (const pattern of IMPORT_SPECIFIERS) {
    for (const match of (files[path] ?? "").matchAll(pattern)) {
      const target = match[1] === undefined ? undefined : resolveImport(path, match[1], files);
      if (target !== undefined) found.push(target);
    }
  }
  return found;
}

/** The entry files and every file they import, inside the repo, to a bounded depth and number of files. A login hides its env reads one import away as easily as in its own file. */
export function importClosure(entries: readonly string[], files: Readonly<Record<string, string>>): string[] {
  const seen = new Set<string>(entries.filter((path) => path in files));
  let frontier = [...seen];
  for (let depth = 0; depth < CLOSURE_DEPTH && frontier.length > 0 && seen.size < CLOSURE_FILES; depth += 1) {
    const next: string[] = [];
    for (const target of frontier.flatMap((path) => importsOf(path, files))) {
      if (!seen.has(target) && seen.size < CLOSURE_FILES) { seen.add(target); next.push(target); }
    }
    frontier = next;
  }
  return [...seen];
}

/** Files of the repo a package script's command names (`tsx scripts/seed.ts`). */
const scriptFilesOf = (command: string | undefined, files: Readonly<Record<string, string>>): string[] => (command ?? "").split(/\s+/u).map((token) => posix.normalize(token)).filter((token) => token in files);

const seedFilePath = /(?:^|\/)(?:prisma\/seed\.[cm]?[jt]s|db\/seeds?\.(?:rb|[cm]?[jt]s)|seed\.[cm]?[jt]s|scripts\/seed[\w.-]*\.[cm]?[jt]s|src\/seed\.[cm]?[jt]s)$/u;
const playwrightConfigPath = /(?:^|\/)playwright\.config\.[cm]?[jt]s$/u;
const playwrightSetupPath = /(?:^|\/)(?:[\w.-]*\.setup|auth|global-setup|auth\.setup)\.[cm]?[jt]s$/u;

/** The literal email and password pairs a seed file holds, each with the role words near it. Values are the repo's own dev seeds. */
export function seedCredentialsIn(text: string, roleRefs: readonly string[]): SeedCredential[] {
  const out: SeedCredential[] = [];
  const emails = [...text.matchAll(/["']?email["']?\s*(?::|=>|=)\s*["']([^"'\s@]+@[^"'\s]+)["']/giu)];
  for (const email of emails) {
    const at = email.index ?? 0;
    const after = text.slice(at, at + 500);
    const password = /["']?(?:password|passwd)["']?\s*(?::|=>|=)\s*["']([^"'\n]{4,128})["']/iu.exec(after);
    if (password?.[1] === undefined || email[1] === undefined) continue;
    // The role words of this record only: from the opening of the object or call it is in, to its end.
    const start = Math.max(text.lastIndexOf("{", at), text.lastIndexOf("(", at), text.lastIndexOf("\n\n", at), at - 200);
    const ends = [after.indexOf("}"), after.indexOf(")"), after.indexOf("\n\n")].filter((index) => index >= 0);
    const lower = text.slice(start, at + (ends.length > 0 ? Math.min(...ends) : 400)).toLowerCase();
    out.push({ email: email[1], password: password[1], hints: roleRefs.filter((role) => lower.includes(role.toLowerCase())) });
  }
  return out;
}

const setupProjectName = (config: string): string | undefined => /name\s*:\s*["']([\w.-]*setup[\w.-]*)["']/iu.exec(config)?.[1];
const jsonPathsIn = (text: string): string[] => [...new Set([...text.matchAll(/["'`]([\w./-]*(?:auth|state|session)[\w./-]*\.json)["'`]/giu)].map((match) => match[1] ?? ""))].filter((path) => path.length > 0 && !path.startsWith("/") && !path.includes(".."));

type PackageScripts = { scripts?: Record<string, string>; prisma?: { seed?: string } };
const packageScriptsOf = (packageJson: string | undefined): PackageScripts => { try { return JSON.parse(packageJson ?? "{}") as PackageScripts; } catch { return {}; } };

/** The command that runs the repo's seed, by the name its package gives it (or Rails'), or undefined. */
function seedCommandOf(scripts: PackageScripts, paths: readonly string[]): string | undefined {
  if (scripts.scripts?.["db:seed"] !== undefined) return "npm run db:seed";
  if (scripts.prisma?.seed !== undefined) return "npx prisma db seed";
  if (scripts.scripts?.["seed"] !== undefined) return "npm run seed";
  return paths.includes("db/seeds.rb") ? "bin/rails db:seed" : undefined;
}

type LoginFiles = Readonly<{ input: RepoLoginInput; configTexts: readonly string[]; refuse(reason: RepoLoginRefusal): RepoLoginPlanResult }>;

/** The Playwright setup plan, or undefined when it names no storage state file (the seed is then tried). A refusal is a plan result. */
function planPlaywrightSetup(ctx: LoginFiles, setups: readonly string[], config: string | undefined, project: string | undefined): RepoLoginPlanResult | undefined {
  const { input } = ctx;
  const read = importClosure([...setups, ...(config === undefined ? [] : [config])], input.files).map((path) => input.files[path] ?? "");
  const refused = refusalOfLoginFiles(input, read, ctx.configTexts);
  if (refused !== undefined) return ctx.refuse(refused);
  const storageStates = [...new Set(setups.flatMap((path) => jsonPathsIn(input.files[path] ?? "")))];
  return storageStates.length > 0 ? { ok: true, plan: { kind: "playwright_setup", command: `npx playwright test --project=${project}`, storageStates } } : undefined;
}

function planSeed(ctx: LoginFiles, seeds: readonly string[], scripts: PackageScripts, seedCommand: string): RepoLoginPlanResult {
  const { input } = ctx;
  const scriptFiles = [scripts.scripts?.["db:seed"], scripts.prisma?.seed, scripts.scripts?.["seed"]].flatMap((command) => scriptFilesOf(command, input.files));
  const read = importClosure([...seeds, ...scriptFiles, ...(input.files["package.json"] === undefined ? [] : ["package.json"])], input.files).map((path) => input.files[path] ?? "");
  const refused = refusalOfLoginFiles(input, read, ctx.configTexts);
  if (refused !== undefined) return ctx.refuse(refused);
  const credentials = seeds.flatMap((path) => seedCredentialsIn(input.files[path] ?? "", input.roleRefs));
  return credentials.length === 0 ? ctx.refuse("no_credentials") : { ok: true, plan: { kind: "seed", command: seedCommand, credentials } };
}

/** The plan the repo's own login makes for this app, or the reason it is refused. Pure: reads the files it is given and runs nothing. */
export function planRepoLogin(input: RepoLoginInput): RepoLoginPlanResult {
  const refuse = (reason: RepoLoginRefusal): RepoLoginPlanResult => ({ ok: false, reason });
  if (input.auth === undefined) return refuse("no_repo_login");
  if (input.auth.sessionKind === "hosted") return refuse("hosted");
  const paths = Object.keys(input.files);
  const setups = paths.filter((path) => playwrightSetupPath.test(path) && /storageState/u.test(input.files[path] ?? ""));
  const config = paths.find((path) => playwrightConfigPath.test(path));
  const project = config === undefined ? undefined : setupProjectName(input.files[config] ?? "");
  const seeds = paths.filter((path) => seedFilePath.test(path));
  const scripts = packageScriptsOf(input.files["package.json"]);
  const ctx: LoginFiles = { input, refuse, configTexts: paths.filter((path) => ENV_FILE_PATH.test(path) || DB_CONFIG_PATH.test(path)).map((path) => input.files[path] ?? "") };
  const wantsPlaywright = input.auth.repoLogin.includes("playwright_setup") && setups.length > 0 && project !== undefined;
  const seedCommand = seedCommandOf(scripts, paths);
  const wantsSeed = input.auth.repoLogin.includes("seed") && seedCommand !== undefined && seeds.length > 0;
  if (!wantsPlaywright && !wantsSeed) return refuse("no_repo_login");
  if (wantsPlaywright) {
    const planned = planPlaywrightSetup(ctx, setups, config, project);
    if (planned !== undefined) return planned;
  }
  return wantsSeed ? planSeed(ctx, seeds, scripts, seedCommand) : refuse("no_credentials");
}

/** The seed user for a role: the one whose seed text names the role, else the one whose email does. Never a guess between two. */
export function seedCredentialFor(credentials: readonly SeedCredential[], roleRef: string): SeedCredential | undefined {
  const named = credentials.filter((item) => item.hints.some((hint) => hint.toLowerCase() === roleRef.toLowerCase()));
  const byEmail = credentials.filter((item) => item.email.toLowerCase().includes(roleRef.toLowerCase()));
  const both = named.filter((item) => byEmail.includes(item));
  const picked = named.length === 1 ? named : both.length > 0 ? both : named.length > 0 ? named : byEmail;
  return picked.length === 1 ? picked[0] : undefined;
}

const StorageStateSchema = z.object({
  cookies: z.array(z.object({ name: z.string().max(256), value: z.string().max(8_192), domain: z.string().max(256).optional(), path: z.string().max(256).optional(), httpOnly: z.boolean().optional() }).passthrough()).max(200).default([]),
  origins: z.array(z.object({ origin: z.string().max(512), localStorage: z.array(z.object({ name: z.string().max(256), value: z.string().max(65_536) })).max(200).default([]) }).passthrough()).max(20).default([]),
}).passthrough();

const hostOf = (url: string): string | undefined => { try { return new URL(url).hostname.toLowerCase(); } catch { return undefined; } };
const sameLocalHost = (candidate: string | undefined, origin: string): boolean => candidate !== undefined && (candidate.replace(/^\./u, "") === hostOf(origin) || (LOCAL_HOST.test(candidate.replace(/^\./u, ""))));

/** Puts a Playwright storage state into a context: only cookies and local storage of the app's own host or a loopback one. Anything else in the file is dropped, not carried. Returns false when nothing of the app was in it. */
export async function loadStorageState(context: BrowserContext, page: Page, origin: string, text: string): Promise<boolean> {
  const parsed = StorageStateSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return false;
  const cookies = parsed.data.cookies.filter((cookie) => sameLocalHost(cookie.domain, origin));
  const items = parsed.data.origins.filter((entry) => sameLocalHost(hostOf(entry.origin), origin)).flatMap((entry) => entry.localStorage);
  if (cookies.length === 0 && items.length === 0) return false;
  if (cookies.length > 0) await context.addCookies(cookies.map((cookie) => ({ name: cookie.name, value: cookie.value, url: origin, httpOnly: cookie.httpOnly ?? false, sameSite: "Lax" as const })));
  if (items.length > 0) {
    await page.goto(new URL("/", origin).href, { waitUntil: "load", timeout: 5_000 });
    await page.evaluate((entries) => { const store = (globalThis as unknown as { localStorage: { setItem(name: string, value: string): void } }).localStorage; for (const entry of entries) store.setItem(entry.name, entry.value); }, items);
  }
  return true;
}

/** The values of a storage state that belong to the app (what `loadStorageState` would load), as minted values for the register. Nothing when the text does not read. */
export function storageStateIssued(text: string, origin: string): SignedInIssuedValue[] {
  try {
    const parsed = StorageStateSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return [];
    return [
      ...parsed.data.cookies.filter((cookie) => sameLocalHost(cookie.domain, origin)).map((cookie): SignedInIssuedValue => ({ kind: "cookie", name: cookie.name, value: cookie.value, httpOnly: true, minted: true })),
      ...parsed.data.origins.filter((entry) => sameLocalHost(hostOf(entry.origin), origin)).flatMap((entry) => entry.localStorage.map((item): SignedInIssuedValue => ({ kind: "storage", name: item.name, value: item.value }))),
    ];
  } catch { return []; }
}

/** Signs in through the app's own form with credentials of the repo's own seed. True only when the page moved off the form. */
export async function signInThroughForm(page: Page, origin: string, form: { path: string; emailLabel: string; passwordLabel: string; submitName: string }, credential: { email: string; password: string }): Promise<boolean> {
  const response = await page.goto(new URL(form.path, origin).href, { waitUntil: "load", timeout: 5_000 });
  if (response === null || response.status() >= 400 || new URL(page.url()).origin !== origin) return false;
  await page.getByLabel(form.emailLabel).first().fill(credential.email, { timeout: 5_000 });
  await page.getByLabel(form.passwordLabel).first().fill(credential.password, { timeout: 5_000 });
  await page.getByRole("button", { name: form.submitName }).first().click({ timeout: 5_000 });
  await page.waitForURL((url) => url.origin === origin && url.pathname !== form.path, { timeout: 5_000 });
  return true;
}

/** The largest storage-state file read (a saved browser state is a few kilobytes of cookies). */
const STATE_FILE_MAX_BYTES = 1024 * 1024;

/**
 * Reads a file the repo names (a saved browser state) from the CHECKOUT, never from the folder the process happens to run in: the path is resolved against the checkout and refused (`undefined`) when it leaves it, by its name
 * or by a symbolic link, or is not a plain file of a sane size. A path the repo chooses must not make the host read one of its own files.
 */
export async function readCheckoutFile(checkoutDir: string, path: string): Promise<string | undefined> {
  try {
    const root = await realpath(resolve(checkoutDir));
    const inside = (target: string): boolean => { const from = relative(root, target); return from !== "" && from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from); };
    const wanted = resolve(root, path);
    if (!inside(wanted)) return undefined;
    // The real path, after every link: a link inside the checkout that points outside is outside.
    const real = await realpath(wanted);
    if (!inside(real)) return undefined;
    const info = await stat(real);
    if (!info.isFile() || info.size > STATE_FILE_MAX_BYTES) return undefined;
    // The sandbox's processes (the app is up while this reads) can change the checkout between the checks above and the read: the file is opened without following a link and without waiting on a pipe, and read only when
    // it is still the very file checked inside the checkout (same device and inode), so a folder swapped for a link after `realpath` reads nothing of the host.
    const handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size > STATE_FILE_MAX_BYTES) return undefined;
      const buffer = Buffer.alloc(STATE_FILE_MAX_BYTES + 1);
      let filled = 0;
      for (let got = -1; got !== 0 && filled < buffer.length; filled += got) got = (await handle.read(buffer, filled, buffer.length - filled, filled)).bytesRead;
      return filled > STATE_FILE_MAX_BYTES ? undefined : buffer.subarray(0, filled).toString("utf8");
    } finally { await handle.close(); }
  } catch { return undefined; }
}

/** What the repo's login gives a role, before any browser is involved: the credential to type into the app's form (a seed's), or the saved browser state to load. `refused` and `failed` as for `SignedInRepoLogin`. `issued` is told to the register already. */
export type RepoLoginMaterial = Readonly<{ kind: "form"; credential: { email: string; password: string } } | { kind: "state"; text: string }>;
export type RepoLoginMaterialOf = (input: { side: "base" | "candidate"; origin: string; role: { roleRef: string } }) => Promise<Readonly<{ status: "ok"; login: RepoLoginMaterial; issued: readonly SignedInIssuedValue[] } | { status: "failed" | "refused"; issued: readonly SignedInIssuedValue[] }>>;
export type RepoLoginRunner = (input: { side: "base" | "candidate"; command: string; env: Readonly<Record<string, string>> }) => Promise<{ exitCode: number }>;
export type RepoLoginRecordEntry = Readonly<{ side: "base" | "candidate"; kind: RepoLoginPlan["kind"]; command: string; exitCode: number }>;
export type RepoLoginRecord = Readonly<{ entries(): readonly RepoLoginRecordEntry[] }>;

/**
 * The hook for path a. Runs the plan's command once per side, in the sandbox, with exactly the run's env, then signs the role in. `readState` reads a storage state file of the checkout (default: the file system). A refused plan
 * is `refused` for every role (read as "couldn't check"); a command that did not end well, a role without a login, or a sign-in that did not work is `failed`.
 */
export function createRepoLogin(input: {
  /** The candidate's checkout in the sandbox: the saved browser state the repo names is read from here, and from nowhere else. */
  checkoutDir: string;
  planResult: RepoLoginPlanResult;
  runEnv: Readonly<Record<string, string>>;
  run: RepoLoginRunner;
  form: { path: string; emailLabel: string; passwordLabel: string; submitName: string };
  /** Test seam: reads the file the checkout-relative `path` names. Default: `readCheckoutFile` (the checkout, no link or `..` out of it). */
  readState?: (path: string) => Promise<string | undefined>;
  /** Told every value the login holds BEFORE it is typed or loaded (the check's `secrets.registerIssued`). The same values are also returned in `issued`, on a throw as well. */
  register?: (values: readonly SignedInIssuedValue[]) => void;
}): Readonly<{ repoLogin: SignedInRepoLogin; material: RepoLoginMaterialOf; record: RepoLoginRecord }> {
  const entries: RepoLoginRecordEntry[] = [];
  const ran = new Map<string, Promise<number>>();
  const readState = input.readState ?? ((path: string) => readCheckoutFile(input.checkoutDir, path));
  const material: RepoLoginMaterialOf = async ({ side, origin, role }) => {
    if (!input.planResult.ok) return { status: "refused", issued: [] };
    const plan = input.planResult.plan;
    // What the login holds, known before anything is typed or loaded. Kept in scope so that a throw below still returns it.
    let issued: SignedInIssuedValue[] = [];
    const hold = (values: SignedInIssuedValue[]) => { issued = values; input.register?.(values); };
    try {
      if (!ran.has(side)) {
        ran.set(side, input.run({ side, command: plan.command, env: input.runEnv }).then(
          (done) => { entries.push({ side, kind: plan.kind, command: plan.command, exitCode: done.exitCode }); return done.exitCode; },
          (error: unknown) => { entries.push({ side, kind: plan.kind, command: plan.command, exitCode: -1 }); throw error; },
        ));
      }
      if ((await ran.get(side)!) !== 0) return { status: "failed", issued };
      if (plan.kind === "seed") {
        const credential = seedCredentialFor(plan.credentials, role.roleRef);
        if (credential === undefined) return { status: "failed", issued };
        // The seed's own email and password are told to the register before they are typed: nothing the run writes may carry them.
        hold([credential.email, credential.password].map((value) => ({ kind: "cookie", name: "repo-seed", value, httpOnly: true, minted: true })));
        return { status: "ok", login: { kind: "form", credential }, issued };
      }
      const file = plan.storageStates.filter((path) => path.toLowerCase().includes(role.roleRef.toLowerCase()));
      if (file.length !== 1) return { status: "failed", issued };
      // A path the repo names that leaves the checkout reads nothing: the login did not work.
      const text = await readState(file[0]!);
      if (text === undefined) return { status: "failed", issued };
      hold(storageStateIssued(text, origin));
      return { status: "ok", login: { kind: "state", text }, issued };
    } catch { return { status: "failed", issued }; }
  };
  const repoLogin: SignedInRepoLogin = async ({ side, context, page, origin, role }) => {
    const got = await material({ side, origin, role });
    // A login that held nothing says nothing of it (`issued` only when there is something for the register).
    const held = got.issued.length === 0 ? {} : { issued: got.issued };
    if (got.status !== "ok") return { status: got.status, ...held };
    try {
      const worked = got.login.kind === "form" ? await signInThroughForm(page, origin, input.form, got.login.credential) : await loadStorageState(context, page, origin, got.login.text);
      return { status: worked ? "ok" : "failed", ...held };
    } catch { return { status: "failed", ...held }; }
  };
  return Object.freeze({ repoLogin, material, record: Object.freeze({ entries: () => [...entries] }) });
}
