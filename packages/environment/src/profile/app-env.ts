// ONE-PLAN 1210, M6b (PLAN.md section 6.3, "Environment names sorted three ways", and Appendix B.1 `app.env`): the environment variables an app wants, sorted into
//   rovara_makes  a value Rovara can make itself (a DATABASE_URL for a database Rovara started, a PORT, a NODE_ENV);
//   safe_fake     a value that is safe to fake: it comes from `.env.example` with a placeholder, and nothing in its name or value says it is a secret;
//   person        only a person can give it (a key, a token, a password, a value in `.env.example` that looks real).
// Only the third is ever asked for. NAMES are read; no value is kept: a placeholder is recognised and dropped, and a value that does not look like a placeholder is never stored, only counted as "looks real".
// Pure over the bounded reader.
import { readInOrder, type RepositoryReader } from "../reader.js";

export type AppEnvKind = "rovara_makes" | "safe_fake" | "person";
export type AppEnvName = { name: string; kind: AppEnvKind };

const NAME = /^[A-Z][A-Z0-9_]{1,63}$/u;
const EXAMPLE_FILE = /^\.env(?:\.[A-Za-z0-9_-]+)*\.(?:example|sample|template|dist)$|^(?:example|sample)\.env$/u;
/** Names of a third party's secret: only a real value works, so only a person can give it, whatever `.env.example` shows. */
const STRONG_SECRET_NAME = /(?:TOKEN|PRIVATE|API_?KEY|ACCESS_?KEY|AUTH_?KEY|CLIENT_SECRET|WEBHOOK|DSN|_KEY$|^KEY$)/u;
/** Names of a local secret (a database password, a session signing secret): a development placeholder in `.env.example` is safe to use, an empty value is not. */
const WEAK_SECRET_NAME = /(?:SECRET|PASSWORD|PASSWD|CREDENTIAL|SIGNING|CERT)/u;
/** Names a framework ships to the browser on purpose: public configuration, never a secret. */
const PUBLIC_NAME = /^(?:NEXT_PUBLIC|VITE|PUBLIC|REACT_APP|NUXT_PUBLIC|EXPO_PUBLIC|GATSBY|STORYBOOK)_/u;
/** A value that looks like a real credential: a known key prefix, or one long unbroken token. A short readable word (`demo`, `development`) does not. */
const LOOKS_REAL = /^(?:(?:sk|pk|rk)_(?:live|test)_|ghp_|gho_|ghs_|github_pat_|xox[a-z]-|AKIA|ASIA|eyJ|AIza|SG\.)|^[A-Za-z0-9+/_=-]{24,}$/u;
const DEV_PLACEHOLDER = /^(?:password|passwd|secret|changeme|change[-_ ]me|postgres|root|admin|dev|development|test|example|local|devsecret|dev[-_]secret|your[-_ ].*|<.*>)$/iu;
/** Names Rovara makes: the app's own port and mode. */
const ALWAYS_MADE: ReadonlySet<string> = new Set(["PORT", "HOST", "NODE_ENV", "APP_ENV", "ENVIRONMENT", "CI", "DEBUG", "LOG_LEVEL", "TZ", "LANG"]);
const PLACEHOLDER = /^(?:|""|''|changeme|change[-_ ]me|replace[-_ ]?me|your[-_ ].*|<.*>|xxx+|\.\.\.|todo|example.*|test|dummy|fake|secret|password|localhost|true|false|0|1|\d{1,5}|https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|host\.docker\.internal)(?::\d+)?(?:\/.*)?|(?:postgres(?:ql)?|mysql|mongodb|redis|amqp):\/\/[^@\s]*@?(?:localhost|127\.0\.0\.1|db|postgres|mysql|mongo|redis|rabbitmq)(?::\d+)?(?:\/[\w-]*)?)$/iu;

/** The names a service Rovara starts gives to the app (a family's own setting names), by service family. */
export const SERVICE_SETTING_NAMES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  postgres: ["DATABASE_URL", "POSTGRES_URL", "PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE", "DB_HOST", "DB_PORT", "DB_URL"],
  mysql: ["DATABASE_URL", "MYSQL_URL", "MYSQL_HOST", "MYSQL_PORT", "DB_HOST", "DB_PORT"],
  redis: ["REDIS_URL", "REDIS_HOST", "REDIS_PORT", "CACHE_URL"],
  mongodb: ["MONGODB_URI", "MONGO_URL", "MONGODB_URL", "DATABASE_URL"],
  rabbitmq: ["AMQP_URL", "RABBITMQ_URL", "RABBITMQ_HOST"],
});

type Reading = { name: string; value: string };

/** `NAME=value` lines of an example env file: names that are valid, with their value text (read here, never stored beyond this call). Comments and `export` prefixes are skipped. */
export function exampleVariables(text: string): Reading[] {
  const out: Reading[] = [];
  for (const raw of text.slice(0, 64 * 1024).split("\n")) {
    const line = raw.trim().replace(/^export\s+/u, "");
    if (line === "" || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    const name = at < 0 ? line : line.slice(0, at).trim();
    if (NAME.test(name)) out.push({ name, value: at < 0 ? "" : line.slice(at + 1).trim().replace(/\s+#.*$/u, "") });
  }
  return out;
}

function kindOf(reading: Reading, madeBy: ReadonlySet<string>): AppEnvKind {
  if (ALWAYS_MADE.has(reading.name) || madeBy.has(reading.name)) return "rovara_makes";
  const value = reading.value.replace(/^["']|["']$/gu, "");
  if (STRONG_SECRET_NAME.test(reading.name)) return "person";
  if (WEAK_SECRET_NAME.test(reading.name)) return DEV_PLACEHOLDER.test(value) ? "safe_fake" : "person";
  if (PUBLIC_NAME.test(reading.name)) return "safe_fake";
  return PLACEHOLDER.test(value) || !LOOKS_REAL.test(value) ? "safe_fake" : "person";
}

/** The kind of a NAME read where no value is shown (in code, not in an example file): a secret name is `person`, a plain setting is `safe_fake`, a name a started service provides is `rovara_makes`. */
export function envKindOfName(name: string, madeBy: ReadonlySet<string> = new Set<string>()): AppEnvKind { return kindOf({ name, value: "" }, madeBy); }

/**
 * The app's environment names, sorted. They come from the repository's example env files (`.env.example`, `.env.sample`) and from `extraNames` (names read elsewhere, such as a compose service's `environment:`); a name with
 * no example value that is not a secret name is `safe_fake`. `madeBy` is the set of names the services Rovara starts provide (see `serviceMadeNames`). At most 200, in file order.
 */
export async function readAppEnv(reader: RepositoryReader, options: { madeBy?: ReadonlySet<string>; extraNames?: readonly string[] } = {}): Promise<AppEnvName[]> {
  const madeBy = options.madeBy ?? new Set<string>();
  const readings: Reading[] = [];
  const examples = reader.paths.filter((path) => EXAMPLE_FILE.test(path.split("/").at(-1) ?? "") && path.split("/").length <= 2).slice(0, 6);
  const texts = await readInOrder(reader, examples).catch(() => [] as Array<string | undefined>);
  for (const text of texts) {
    try { readings.push(...exampleVariables(text ?? "")); } catch { /* an unreadable example file names nothing */ }
  }
  for (const name of options.extraNames ?? []) if (NAME.test(name)) readings.push({ name, value: "" });
  const seen = new Set<string>();
  const out: AppEnvName[] = [];
  for (const reading of readings) {
    if (seen.has(reading.name)) continue;
    seen.add(reading.name);
    out.push({ name: reading.name, kind: kindOf(reading, madeBy) });
  }
  return out.slice(0, 200);
}

/** The names the given service families provide to the app (a started Postgres gives `DATABASE_URL`). A family Rovara does not know provides none. */
export function serviceMadeNames(families: readonly string[]): Set<string> {
  return new Set(families.flatMap((family) => SERVICE_SETTING_NAMES[family.toLowerCase().split(":")[0] ?? ""] ?? []));
}

/** The names only a person can give that are not stored as project secrets: what an app run "needs" before it can start. */
export function missingSecretNames(env: readonly AppEnvName[], stored: ReadonlySet<string>): string[] {
  return env.filter((entry) => entry.kind === "person" && !stored.has(entry.name)).map((entry) => entry.name);
}
