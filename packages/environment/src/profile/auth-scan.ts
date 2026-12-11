// ONE-PLAN 1210, RUNG 3, R3-1 (RUNG3-SPIKE-1210.md section 1): the AUTH SCAN. What a unit's sign-in is made of, read from its own files: the manifests (package.json, requirements, pyproject, Gemfile), the config files
// (NextAuth, Django settings, Rails session store, express-session), and the NAMES of the env variables it reads (example env files and `process.env.NAME` style reads in the source). DATA ONLY. It never runs anything, and it
// never keeps a value: every pattern here captures a NAME, a path, or a fixed word, and no env value is read into the result. Pure over the bounded reader.
//
// A hosted provider (Clerk, Auth0, Supabase, Firebase) is recorded as data like any other library: its provider and its env names, `sessionKind: "hosted"`. Nothing here decides what a later lane does with it.
//
// The app's own SIGNING secret (`NEXTAUTH_SECRET`, `SECRET_KEY`, `SESSION_SECRET`, `JWT_SECRET`, `SECRET_KEY_BASE`) is classed `rovara_makes`: Rovara picks it per run. A hosted provider's keys belong to the customer and keep the kind the
// app-env rules give them.
import type { AppEnvKind, AuthFacts, AuthProvider, AuthRepoLogin, AuthSessionKind } from "@agentx/contracts";
import type { RepositoryReader } from "../reader.js";
import { envKindOfName, type AppEnvName } from "./app-env.js";

/** Names an app signs its sessions with. Rovara makes the value. */
export const SIGNING_SECRET_NAMES: readonly string[] = Object.freeze(["NEXTAUTH_SECRET", "AUTH_SECRET", "SECRET_KEY", "DJANGO_SECRET_KEY", "SESSION_SECRET", "COOKIE_SECRET", "JWT_SECRET", "JWT_SECRET_KEY", "SECRET_KEY_BASE", "SECRET_TOKEN"]);
const SIGNING: ReadonlySet<string> = new Set(SIGNING_SECRET_NAMES);
const AUTH_NAME = /(?:^|_)(?:NEXTAUTH|AUTH|AUTH0|CLERK|SUPABASE|FIREBASE|SESSION|JWT|COOKIE|DEVISE|OAUTH|SECRET_KEY|SECRET_KEY_BASE|GITHUB_ID|GITHUB_SECRET|GOOGLE_CLIENT_ID|GOOGLE_CLIENT_SECRET|SIGNING)(?:_|$)|^GOOGLE_APPLICATION_CREDENTIALS$/u;
const NAME_AT = "([A-Z][A-Z0-9_]{1,63})";
/** Env reads in code. Each captures the NAME only. */
const ENV_READS: readonly RegExp[] = [
  new RegExp(`process\\.env\\.${NAME_AT}`, "gu"), new RegExp(`process\\.env\\[\\s*["']${NAME_AT}["']\\s*\\]`, "gu"), new RegExp(`import\\.meta\\.env\\.${NAME_AT}`, "gu"),
  new RegExp(`os\\.environ(?:\\.get)?\\s*[\\[(]\\s*["']${NAME_AT}["']`, "gu"), new RegExp(`os\\.getenv\\(\\s*["']${NAME_AT}["']`, "gu"),
  new RegExp(`\\benv(?:\\.(?:str|bool|int))?\\(\\s*["']${NAME_AT}["']`, "gu"), new RegExp(`\\bconfig\\(\\s*["']${NAME_AT}["']`, "gu"),
  new RegExp(`\\bENV(?:\\.fetch\\(|\\[)\\s*["']${NAME_AT}["']`, "gu"),
];
const PROVIDER_NAME: Readonly<Record<AuthProvider, RegExp>> = {
  clerk: /CLERK/u, auth0: /AUTH0/u, supabase: /SUPABASE/u, firebase: /FIREBASE|^GOOGLE_APPLICATION_CREDENTIALS$/u,
};

type Manifest = { deps: Map<string, string> };
type Source = { path: string; text: string };

const SKIP_DIR = /(?:^|\/)(?:node_modules|vendor|dist|build|\.next|migrations|__pycache__|tests?|spec|__tests__|e2e|cypress|playwright|fixtures|docs?|examples?|\.git)(?:\/|$)/u;
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|py|rb)$/u;
const AUTHISH = /auth|session|passport|login|signin|sign-in|signup|sign-up|register|settings|urls|routes|server|app|index|main|middleware|devise|supabase|firebase|clerk|user|config|store|db|lib|jwt/iu;
const MAX_SOURCES = 60;
const SIGN_UP_PATH = /(?:^|\/)(?:sign[-_]?up|register|registration|registrations)(?:[/.[]|$)/iu;
const SIGN_UP_TEXT = /["'`/](?:sign[-_]?up|register|registration)["'`/]/iu;

function parseManifest(text: string | undefined): Manifest {
  const deps = new Map<string, string>();
  try {
    const parsed = JSON.parse(text ?? "null") as unknown;
    if (typeof parsed !== "object" || parsed === null) return { deps };
    for (const key of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const group = (parsed as Record<string, unknown>)[key];
      if (typeof group !== "object" || group === null) continue;
      for (const [name, version] of Object.entries(group)) if (typeof version === "string") deps.set(name, version);
    }
  } catch { /* a manifest that does not parse names nothing */ }
  return { deps };
}

const pyHas = (text: string, name: string): boolean => new RegExp(`(?:^|[\\s"'\\[,=<>~!;(])${name.replace(/[-.]/gu, "[-_.]")}(?=$|[\\s"'\\],=<>~!;\\[)])`, "imu").test(text);
const gemHas = (text: string, name: string): boolean => new RegExp(`^\\s*(?:gem\\s+["']${name}["']|${name}\\s+\\()`, "mu").test(text);

async function sourcesOf(reader: RepositoryReader, read: (path: string) => Promise<string | undefined>, extra: readonly string[]): Promise<Source[]> {
  const picked = reader.paths
    .filter((path) => SOURCE_FILE.test(path) && !SKIP_DIR.test(path) && !/\.(?:test|spec)\./u.test(path) && AUTHISH.test(path.split("/").at(-1) ?? "") || /^(?:app\/models\/[\w/]+\.rb)$/u.test(path))
    .sort((left, right) => left.split("/").length - right.split("/").length || left.length - right.length)
    .slice(0, MAX_SOURCES);
  const files = [...new Set([...extra.filter((path) => reader.paths.includes(path)), ...picked])];
  const out: Source[] = [];
  for (const path of files) {
    const text = await read(path);
    if (text !== undefined) out.push({ path, text: text.slice(0, 200 * 1024) });
  }
  return out;
}

function envNamesIn(sources: readonly Source[]): string[] {
  const names = new Set<string>();
  for (const { text } of sources) for (const pattern of ENV_READS) for (const match of text.matchAll(pattern)) if (match[1] !== undefined) names.add(match[1]);
  return [...names];
}

function nodeStack(deps: ReadonlyMap<string, string>): string {
  const order: Array<[string, string]> = [["next", "nextjs"], ["@sveltejs/kit", "sveltekit"], ["nuxt", "nuxt"], ["@remix-run/node", "remix"], ["@nestjs/core", "nestjs"], ["express", "express"], ["fastify", "fastify"], ["koa", "koa"], ["hono", "hono"]];
  return order.find(([dep]) => deps.has(dep))?.[1] ?? "node";
}
/** A dependency is named exactly, or by a prefix that ends in `/` or `-` (a scope or a family of packages). */
const depStarts = (deps: ReadonlyMap<string, string>, ...prefixes: string[]): boolean => [...deps.keys()].some((name) => prefixes.some((prefix) => name === prefix || ((prefix.endsWith("/") || prefix.endsWith("-")) && name.startsWith(prefix))));

type Found = { library: string; stack: string; sessionKind: AuthSessionKind; provider?: AuthProvider; /** The env name the library reads its signing secret from when nothing else says. */ defaultSecret?: string; signUp?: boolean };

function hostedOf(deps: ReadonlyMap<string, string>, sources: readonly Source[]): Found | undefined {
  const stack = nodeStack(deps);
  const code = (pattern: RegExp): boolean => sources.some((source) => pattern.test(source.text));
  if (depStarts(deps, "@clerk/")) return { library: "clerk", stack, sessionKind: "hosted", provider: "clerk" };
  if (depStarts(deps, "@auth0/", "auth0", "auth0-js", "express-openid-connect", "nextjs-auth0")) return { library: "auth0", stack, sessionKind: "hosted", provider: "auth0" };
  if (depStarts(deps, "@supabase/ssr", "@supabase/auth-helpers-", "@supabase/auth-ui-", "@supabase/auth-js") || (deps.has("@supabase/supabase-js") && code(/\bauth\.(?:signIn\w*|signUp|getUser|getSession|signOut|onAuthStateChange)\b/u))) return { library: "supabase", stack, sessionKind: "hosted", provider: "supabase" };
  if (depStarts(deps, "firebase-admin", "@firebase/auth", "firebase") && code(/firebase\/auth|firebase-admin\/auth|\bgetAuth\(|verifyIdToken|\bsignInWith\w+\(|\bfirebase\.auth\(\)/u)) return { library: "firebase", stack, sessionKind: "hosted", provider: "firebase" };
  return undefined;
}

function nextAuthOf(deps: ReadonlyMap<string, string>, sources: readonly Source[]): Found | undefined {
  const version = deps.get("next-auth");
  if (version === undefined && !depStarts(deps, "@auth/core", "@auth/nextjs")) return undefined;
  const v5 = version === undefined || /^[\^~>=\s]*5|beta|^latest$/iu.test(version);
  const config = sources.filter((source) => /next-auth|@auth\/|NextAuth\(/u.test(source.text)).map((source) => source.text).join("\n");
  const adapter = [...deps.keys()].some((name) => /^(?:@auth\/[\w-]+-adapter|@next-auth\/[\w-]+-adapter)$/u.test(name)) || /\badapter\s*:/u.test(config);
  const strategy = /\bstrategy\s*:\s*["'](jwt|database)["']/u.exec(config)?.[1];
  // Auth.js: no adapter means JWT; with an adapter the default is a database session unless `strategy: "jwt"` says otherwise.
  const sessionKind: AuthSessionKind = adapter && strategy !== "jwt" ? "db" : "jwt";
  return { library: "next-auth", stack: "nextjs", sessionKind, defaultSecret: v5 ? "AUTH_SECRET" : "NEXTAUTH_SECRET" };
}

function railsOf(gemfile: string, sources: readonly Source[], files: ReadonlyMap<string, string>): Found | undefined {
  const devise = gemHas(gemfile, "devise");
  if (!devise && !(gemHas(gemfile, "rails") && /has_secure_password/u.test(sources.map((source) => source.text).join("\n")))) return undefined;
  const config = ["config/initializers/session_store.rb", "config/application.rb", "config/environments/production.rb"].map((path) => files.get(path) ?? "").join("\n");
  const store = /session_store\s*[:(]\s*:?(\w+)/u.exec(config)?.[1] ?? "";
  const sessionKind: AuthSessionKind = /cache_store/u.test(store) ? "memory" : /active_record|redis/u.test(store) || gemHas(gemfile, "activerecord-session_store") || gemHas(gemfile, "redis-session-store") ? "db" : "cookie-store";
  const registerable = sources.some((source) => /^app\/models\//u.test(source.path) && /:registerable\b/u.test(source.text));
  return { library: devise ? "devise" : "has_secure_password", stack: "rails", sessionKind, defaultSecret: "SECRET_KEY_BASE", signUp: registerable };
}

function djangoOf(python: string, sources: readonly Source[]): Found | undefined {
  if (!pyHas(python, "django")) return undefined;
  const settings = sources.filter((source) => /(?:^|\/)settings(?:\/[^/]+)?\.py$/u.test(source.path)).map((source) => source.text).join("\n");
  const allauth = pyHas(python, "django-allauth") || /allauth/u.test(settings);
  const engine = /SESSION_ENGINE\s*=\s*["']([\w.]+)["']/u.exec(settings)?.[1] ?? "";
  // A server-side session kept in a file or the database is `db`; a cache-only session is `memory`; a signed cookie is `cookie-store`.
  const sessionKind: AuthSessionKind = /signed_cookies/u.test(engine) ? "cookie-store" : /\.cache$/u.test(engine) ? "memory" : "db";
  const named = new RegExp(`SECRET_KEY\\s*=\\s*(?:os\\.environ(?:\\.get)?\\s*[\\[(]|os\\.getenv\\(|env(?:\\.str)?\\(|config\\()\\s*["']${NAME_AT}["']`, "u").exec(settings)?.[1];
  return { library: allauth ? "django-allauth" : "django.contrib.auth", stack: "django", sessionKind, ...(named === undefined ? {} : { defaultSecret: named }), signUp: allauth };
}

const DB_SESSION_STORES = ["connect-pg-simple", "connect-mongo", "connect-redis", "connect-session-sequelize", "connect-sqlite3", "connect-mongodb-session", "express-mysql-session", "session-file-store", "better-sqlite3-session-store", "@quixo3/prisma-session-store", "connect-typeorm", "connect-session-knex", "connect-dynamodb", "connect-mssql-v2"];

/** A server-side session store for express-session: a known database or file store package, or a `store:` option that is not the in-memory one. */
function hasDbSessionStore(deps: ReadonlyMap<string, string>, code: string): boolean {
  if (DB_SESSION_STORES.some((name) => deps.has(name))) return true;
  return /\bstore\s*:/u.test(code) && !/MemoryStore|memorystore/u.test(code);
}

function expressOf(deps: ReadonlyMap<string, string>, sources: readonly Source[]): Found | undefined {
  const passport = depStarts(deps, "passport");
  const stack = nodeStack(deps);
  const named = (library: string): string => (passport ? "passport" : library);
  if (deps.has("express-session") || deps.has("fastify-session") || deps.has("@fastify/session")) {
    const code = sources.map((source) => source.text).join("\n");
    return { library: named("express-session"), stack, sessionKind: hasDbSessionStore(deps, code) ? "db" : "memory", defaultSecret: "SESSION_SECRET" };
  }
  if (deps.has("cookie-session") || deps.has("@fastify/secure-session")) return { library: named("cookie-session"), stack, sessionKind: "cookie-store", defaultSecret: "SESSION_SECRET" };
  const webby = depStarts(deps, "express", "fastify", "koa", "hono", "@nestjs/core");
  if (webby && (passport || depStarts(deps, "jsonwebtoken", "jose", "passport-jwt"))) return { library: named("jsonwebtoken"), stack, sessionKind: "jwt", defaultSecret: "JWT_SECRET" };
  return undefined;
}

/** The ways the repository signs a test user in, from its file names and the few config files that say. */
async function repoLoginOf(reader: RepositoryReader, read: (path: string) => Promise<string | undefined>, packageText: string): Promise<AuthRepoLogin[]> {
  const paths = reader.paths.filter((path) => !/(?:^|\/)node_modules\//u.test(path));
  const found: AuthRepoLogin[] = [];
  const playwrightConfig = paths.find((path) => /(?:^|\/)playwright\.config\.[cm]?[jt]s$/u.test(path));
  const setupFile = paths.some((path) => /(?:^|\/)(?:[\w.-]+\.setup|global[-.]?setup|auth[-.]?setup)\.[cm]?[jt]s$/u.test(path));
  const configText = playwrightConfig === undefined ? "" : ((await read(playwrightConfig)) ?? "");
  if (setupFile || (playwrightConfig !== undefined && /storageState|globalSetup|["']setup["']/u.test(configText))) found.push("playwright_setup");
  const commands = paths.find((path) => /(?:^|\/)cypress\/support\/commands\.[cm]?[jt]s$/u.test(path));
  if (commands !== undefined && /Commands\.add\(\s*["'](?:login|signIn|logIn)/u.test((await read(commands)) ?? "")) found.push("cypress_login");
  const scripts = /"(?:db:seed|seed|prisma:seed|db:seed:\w+)"\s*:/u.test(packageText);
  if (scripts || paths.some((path) => /(?:^|\/)(?:db\/seeds\.rb|prisma\/seed\.[cm]?[jt]s|seed\.[cm]?[jt]s|seed\.py|scripts\/seed[\w.-]*|[\w/]*management\/commands\/(?:seed|create_test|load_test)\w*\.py)$/u.test(path))) found.push("seed");
  if (paths.some((path) => /(?:^|\/)fixtures\/[\w.-]+\.(?:json|ya?ml)$/u.test(path))) found.push("fixtures");
  if (paths.some((path) => /(?:^|\/)(?:spec|test)\/factories\/|(?:^|\/)factories(?:\.py|\/)/u.test(path))) found.push("factories");
  return found;
}

/**
 * The unit's auth facts, or undefined when no sign-in is found. `env` is the app's example-env reading (names and kinds, already values-free); the names the sign-in reads are picked from it and from the source. Never throws on what
 * a file holds. `confirmed` is false: only a run that started the app may set it (see `appCapability`).
 */
export async function readAuth(reader: RepositoryReader, env: readonly AppEnvName[] = []): Promise<AuthFacts | undefined> {
  const cache = new Map<string, Promise<string | undefined>>();
  const read = (path: string): Promise<string | undefined> => {
    if (!cache.has(path)) cache.set(path, reader.read(path).catch(() => undefined));
    return cache.get(path)!;
  };
  const has = (path: string): boolean => reader.paths.includes(path);
  const packageText = has("package.json") ? ((await read("package.json")) ?? "") : "";
  const manifest = parseManifest(packageText);
  const python = (await Promise.all(["requirements.txt", "requirements/base.txt", "requirements/prod.txt", "pyproject.toml", "Pipfile", "setup.py", "setup.cfg"].filter(has).map(read))).join("\n");
  const gemfile = (await Promise.all(["Gemfile", "Gemfile.lock"].filter(has).map(read))).join("\n");
  const configPaths = ["config/initializers/session_store.rb", "config/initializers/devise.rb", "config/application.rb", "config/environments/production.rb"];
  const sources = await sourcesOf(reader, read, configPaths);
  const files = new Map(sources.map((source) => [source.path, source.text] as const));

  // A local library in the unit's own manifest wins over a hosted one: the session it keeps is the app's own.
  const found = nextAuthOf(manifest.deps, sources) ?? railsOf(gemfile, sources, files) ?? djangoOf(python, sources) ?? hostedOf(manifest.deps, sources) ?? expressOf(manifest.deps, sources);
  if (found === undefined) return undefined;

  const hosted = found.sessionKind === "hosted";
  const provider = found.provider;
  const referenced = new Set([...env.map((entry) => entry.name), ...envNamesIn(sources)]);
  const wanted = (name: string): boolean => AUTH_NAME.test(name) || (provider !== undefined && PROVIDER_NAME[provider].test(name));
  const django = found.stack === "django";
  const candidates = [found.defaultSecret, ...SIGNING_SECRET_NAMES.filter((name) => django || !/SECRET_KEY$/u.test(name) || name === "SECRET_KEY_BASE")].filter((name): name is string => name !== undefined);
  const secretEnv = hosted ? undefined : candidates.find((name) => referenced.has(name)) ?? found.defaultSecret;
  const kinds = new Map(env.map((entry) => [entry.name, entry.kind] as const));
  const names = [...new Set([...referenced].filter(wanted).concat(secretEnv === undefined ? [] : [secretEnv]))].sort();
  const kindOf = (name: string): AppEnvKind => (!hosted && SIGNING.has(name) ? "rovara_makes" : kinds.get(name) ?? envKindOfName(name));
  const signUp = found.signUp === true || reader.paths.some((path) => SIGN_UP_PATH.test(path) && !SKIP_DIR.test(path)) || sources.some((source) => !/(?:^|\/)(?:models|migrations)\//u.test(source.path) && SIGN_UP_TEXT.test(source.text) && /\b(?:route|router|app\.(?:get|post)|path|url|get|post|resources)\b/u.test(source.text));
  return {
    library: found.library, stack: found.stack, sessionKind: found.sessionKind, ...(provider === undefined ? {} : { provider }), ...(secretEnv === undefined ? {} : { secretEnv }),
    env: names.slice(0, 100).map((name) => ({ name, kind: kindOf(name) })), signUp, repoLogin: await repoLoginOf(reader, read, packageText), confirmed: false,
  };
}

/** The unit's app env with the sign-in's signing secret classed `rovara_makes` and added when the library reads it without the example file naming it. */
export function withAuthEnv(env: readonly AppEnvName[], auth: AuthFacts | undefined): AppEnvName[] {
  if (auth === undefined || auth.sessionKind === "hosted") return env.map((entry) => ({ ...entry }));
  const out = env.map((entry): AppEnvName => ({ name: entry.name, kind: SIGNING.has(entry.name) ? "rovara_makes" : entry.kind }));
  if (auth.secretEnv !== undefined && !out.some((entry) => entry.name === auth.secretEnv)) out.push({ name: auth.secretEnv, kind: "rovara_makes" });
  return out;
}
