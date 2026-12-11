// The small readers the login-bypass judge (login-bypass.ts) uses beside its own patterns: pure text in, plain answers out.
//   - the names that mean "no authentication" (a flag in the environment, or a key a request carries: a header, a query parameter, a cookie);
//   - where a condition's body ends (a block, not a fixed number of lines);
//   - a skip flag SET to a truthy value in a settings file, and which settings files are local-only;
//   - which modules a change's shipped code imports, so a bypass kept in a test folder that shipped code reaches is read too.
// Nothing here knows about a diff: login-bypass.ts hands it lines and paths.

/** An environment or request name that says "no authentication": a bypass of auth, a skipped or disabled login, a fake, test, E2E or dev sign-in or user. A bare BYPASS (a cache bypass is another thing) needs an auth word beside it. */
export const AUTH_SKIP_NAME = /(?:(?:AUTH|LOGIN|SIGN_?IN|SECURITY|ADMIN|USER|SESSION|ACL|RBAC|PERMISSIONS?)_?BYPASS|BYPASS_?(?:AUTH|LOGIN|SIGN_?IN|SECURITY|ADMIN|USER|SESSION|ACL|RBAC|PERMISSIONS?)|^BYPASS$|SKIP_?(?:AUTH|LOGIN|SIGN_?IN|AUTHENTICATION|AUTHN|AUTHZ|SECURITY)|NO_?AUTH|DISABLE_?(?:AUTH|LOGIN|SIGN_?IN|AUTHENTICATION|SECURITY)|AUTH_?(?:DISABLED|OFF|SKIP|MOCK|FAKE|STUB)|(?:FAKE|MOCK|STUB|DUMMY|TEST|E2E|DEV|DEBUG|BACKDOOR)_?(?:AUTH|LOGIN|SIGN_?IN|USER|SESSION|ADMIN|IDENTITY)|AUTO_?LOGIN|LOGIN_?AS|IMPERSONAT|INSECURE_?AUTH)/u;

// ---- request keys (no environment read needed)

/** A read of a header, query parameter, route parameter or cookie in the common stacks; the key is the capture. */
const REQUEST_KEY = /(?<![A-Za-z0-9_])(?:headers?|query|searchParams|query_params|queryParams|params|args|GET|POST|META|cookies?|COOKIES|getHeader|getParameter|getCookie|\$_GET|\$_POST|\$_REQUEST|\$_COOKIE)\s*(?:\.get\s*\(\s*|\(\s*|\[\s*:?|->|\.)\s*['"`]?([A-Za-z][\w-]*)/gu;
/** Keys that are not named for skipping authentication but are the usual way a test or debug request names who it is: they count only with an effect (a user handed out, a request passed on). */
const REQUEST_KEY_SUSPECT = /^(?:AS|SUDO|SU|TEST|E2E|DEV|DEBUG|ADMIN)$/u;
const requestKeyName = (key: string): string => key.toUpperCase().replace(/-/gu, "_").replace(/^HTTP_/u, "").replace(/^X_/u, "");

/** The request keys a line reads, upper-cased with dashes as underscores and a leading `HTTP_` or `X_` removed (`x-test-user` is `TEST_USER`). */
export function requestKeysOf(line: string): string[] {
  return [...line.matchAll(REQUEST_KEY)].map((match) => requestKeyName(match[1] ?? "")).filter((name) => name !== "" && name !== "GET");
}
/** A request key named for skipping authentication (`x-skip-auth`, `x-test-user`, `login_as`): a flag whatever the code under it does. */
export const requestKeyIsSkipFlag = (key: string): boolean => AUTH_SKIP_NAME.test(key);
/** A request key that only counts with an effect: `?as=`, `?sudo=`, `x-admin`. */
export const requestKeyIsSuspect = (key: string): boolean => REQUEST_KEY_SUSPECT.test(key);
/** A request key that names WHO the request is (`?as=`, `?sudo=`, `x-admin`): a request that passes on under it skips authentication. */
export const requestKeyNamesIdentity = (key: string): boolean => /^(?:AS|SUDO|SU|ADMIN)$/u.test(key);

// ---- where a condition's body ends

/** How far after a condition without a block a line that hands out an identity or passes the request on still belongs to it. */
export const WINDOW = 3;
/** The most lines a condition's block is read for. */
export const BODY_MAX = 40;
const braceDelta = (text: string): number => (text.match(/\{/gu)?.length ?? 0) - (text.match(/\}/gu)?.length ?? 0);
const indentOf = (text: string): number => text.length - text.trimStart().length;
const withoutComment = (text: string): string => text.replace(/\s*(?:\/\/|#).*$/u, "").trimEnd();

/** Whether a condition's own line leaves its body to the lines under it: `if (x) {`, `if x:`, a Ruby or Python `if x`, a bare `if (x)`. A line that ends its statement (`;`, `}`, `,`) holds its body itself. */
function opensBlock(text: string): boolean {
  const bare = withoutComment(text);
  return /\{$/u.test(bare) || !/[;},]$/u.test(bare);
}

/**
 * How many lines under the condition at `at` belong to it. A block (`{ ... }`, or the lines indented under it) is read to its end, at most `BODY_MAX` lines; a condition that holds its body on its own line has the next `WINDOW` lines.
 * Neither goes past `stopAt` (the next condition on an environment value).
 */
export function bodyLength(texts: readonly string[], at: number, stopAt: (text: string) => boolean): number {
  const gate = texts[at] ?? "";
  const limit = Math.min(texts.length - 1, at + (opensBlock(gate) ? BODY_MAX : WINDOW));
  const braced = /\{$/u.test(withoutComment(gate));
  let depth = braced ? 1 : 0;
  let last = at;
  for (let index = at + 1; index <= limit; index += 1) {
    const text = texts[index]!;
    if (stopAt(text)) break;
    if (braced) {
      depth += braceDelta(text);
      last = index;
      if (depth <= 0) break;
    } else if (!opensBlock(gate)) last = index;
    else if (text.trim() === "") last = index;
    else if (indentOf(text) > indentOf(gate)) last = index;
    else break;
  }
  return last - at;
}

// ---- a skip flag set in a settings file

const TRUTHY = /^(?:true|1|yes|on|y|enabled?|always)$/iu;
/** `NAME=value`, `NAME: value`, `"NAME": "value"`, `process.env.NAME = value`, `ENV NAME value`: the name and value. */
const SETTING_PAIR = /(?<=^|[\s"'{,(\[]|env\.)["']?([A-Z][A-Z0-9_]{2,})(?=["']?\]?\s*(?:=|:|\s)\s*["']?([A-Za-z0-9]+))/gu;

/** The names of the skip flags a line sets to a truthy value (`AUTH_DISABLED=true`, `- SKIP_AUTH=1`, `ENV SKIP_AUTH true`, `process.env.SKIP_AUTH = "1"`). Setting one to false, or reading it, is not it. */
export function skipFlagsSetIn(line: string): string[] {
  return [...line.matchAll(SETTING_PAIR)].filter((match) => AUTH_SKIP_NAME.test(match[1]!) && TRUTHY.test(match[2]!)).map((match) => match[1]!);
}

// ---- local setup files

/** `.env.local`, `.env.development`, `.env.test` and any `.env.<name>.local`: the file a person runs on their own machine (and git-ignores). A compose file is never one: `docker compose up` loads `docker-compose.yml` and its override file as they are, and they are what gets deployed too. */
const LOCAL_ENV_FILE = /^\.?(?:[\w-]+\.)?env\.(?:local|development|test|[\w-]+\.local)$/iu;
const COMPOSE_FILE = /(?:^|\/)(?:[^/]*docker-compose[^/]*|compose(?:\.[\w.-]+)?)\.ya?ml$/iu;
const baseName = (path: string): string => path.split("/").at(-1) ?? "";

/** A compose file (`docker-compose.yml`, `docker-compose.override.yml`, `compose.yaml`, ...): not local, whatever its name says. */
export const isComposeFile = (path: string): boolean => COMPOSE_FILE.test(path);
/** A compose file named for an environment that is deployed: not even a non-auth emulator is ordinary there. */
export const isDeployedComposeFile = (path: string): boolean => COMPOSE_FILE.test(path) && /(?:prod|production|staging|stage|deploy|live|release)/iu.test(baseName(path));
/** A local env file: where an emulator address and a skip flag are ordinary local setup. */
export const isLocalSetupFile = (path: string): boolean => LOCAL_ENV_FILE.test(baseName(path));

// ---- a service-role key

/** The names of a Supabase service-role key (it bypasses every row rule): `SUPABASE_SERVICE_ROLE_KEY`, `SERVICE_ROLE_KEY`, `NEXT_PUBLIC_..._SERVICE_ROLE_...`. */
const SERVICE_ROLE_SETTING = /(?<=^|[\s"'{,(\[]|env\.)["']?([A-Z0-9_]*SERVICE_ROLE[A-Z0-9_]*|SUPABASE_SERVICE_KEY)["']?\]?\s*(?:[:=]|\s)\s*["']?([^\s"',;}]+)/gu;
/** A value that is a reference or a placeholder, not a key: `${VAR}`, `<key>`, `{{ x }}`, a read of the environment. */
const NOT_A_KEY = /^(?:\$|<|\{\{|process\b|import\b|os\b|Deno\b|Bun\b|env\b|getenv\b|your[-_]|changeme|xxx|null$|none$|undefined$|false$)/iu;
const JWT_TOKEN = /\beyJ[\w-]+\.(eyJ[\w-]+)\.[\w-]+/gu;
/** Whether a line holds a JWT whose payload says `role: service_role`. */
function serviceRoleJwt(line: string): boolean {
  return [...line.matchAll(JWT_TOKEN)].some((match) => {
    try { return (JSON.parse(Buffer.from(match[1]!, "base64url").toString("utf8")) as { role?: unknown }).role === "service_role"; } catch { return false; }
  });
}
/** Whether a line SETS a service-role key (a name for one with a value, or a JWT that is one). Reading the name is not it. */
export function serviceRoleKeySetIn(line: string): boolean {
  return serviceRoleJwt(line) || [...line.matchAll(SERVICE_ROLE_SETTING)].some((match) => match[2]!.length >= 8 && !NOT_A_KEY.test(match[2]!));
}

// ---- imports of test folders

/** What a module specifier names, to match against a file's path: `exact` (a relative path resolved from the importer) or by its tail (an alias such as `@/test/helpers`, or a dotted Python module). */
export interface ImportRef { key: string; exact: boolean }

const MODULE_EXTENSION = /\.(?:[cm]?[jt]sx?|py|rb|go|php|vue|svelte)$/iu;
/** A path without its extension and without a trailing `/index` or `/__init__`: what two spellings of one module share. */
export const moduleKey = (path: string): string => path.replace(MODULE_EXTENSION, "").replace(/\/(?:index|__init__)$/u, "");

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire(?:_relative)?\s*\(?\s*)['"`]([^'"`\s]+)['"`]/gu;
const PYTHON_IMPORT = /^\s*(?:from\s+([.\w]+)\s+import\b|import\s+([\w.]+))/u;

function joined(directory: string, spec: string): string {
  const parts = directory === "" ? [] : directory.split("/");
  for (const part of spec.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}
const directoryOf = (path: string): string => path.split("/").slice(0, -1).join("/");

/** A Python module name (`.helpers`, `..tests.auth`, `tests.helpers`) as a path: leading dots climb from the importer. */
function pythonSpec(importer: string, name: string): ImportRef {
  const dots = /^\.*/u.exec(name)![0].length;
  const rest = name.slice(dots).replace(/\./gu, "/");
  if (dots === 0) return { key: moduleKey(rest), exact: false };
  const folders = directoryOf(importer).split("/").filter((part) => part !== "");
  return { key: moduleKey(joined(folders.slice(0, Math.max(0, folders.length - (dots - 1))).join("/"), rest)), exact: true };
}

/** The modules the lines of one file import: relative paths resolved from the file, aliases and dotted names by their tail. */
export function importRefsOf(importer: string, texts: readonly string[]): ImportRef[] {
  const refs: ImportRef[] = [];
  const python = /\.py$/iu.test(importer);
  for (const text of texts) {
    for (const match of text.matchAll(SPECIFIER)) {
      const spec = match[1]!;
      if (spec.startsWith(".")) refs.push({ key: moduleKey(joined(directoryOf(importer), spec)), exact: true });
      else if (spec.includes("/")) refs.push({ key: moduleKey(spec.replace(/^(?:@|~|#)\//u, "")), exact: false });
    }
    const name = python ? (PYTHON_IMPORT.exec(text)?.[1] ?? PYTHON_IMPORT.exec(text)?.[2]) : undefined;
    if (name !== undefined) refs.push(pythonSpec(importer, name));
  }
  return refs;
}

/** Whether a file's path is what one of the imports names. */
export function isImportedBy(refs: readonly ImportRef[], path: string): boolean {
  const key = moduleKey(path);
  return refs.some((ref) => (ref.exact ? key === ref.key : key === ref.key || key.endsWith(`/${ref.key}`)));
}
