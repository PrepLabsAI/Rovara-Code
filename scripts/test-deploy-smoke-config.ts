// The beta smoke's config and its locks (H-HARNESS; see test-deploy-smoke.ts). Everything here runs BEFORE any request: a config that is not exactly a beta config is refused with sentences, and a sentence
// never repeats a value that could be a secret (an environment variable name that is not a plain name is not echoed).
export const SMOKE_SOURCES = ["web", "slack", "linear"] as const;
export type SmokeSource = (typeof SMOKE_SOURCES)[number];

export interface WebSmokeConfig { apiUrl: string; tokenEnv: string; project: string; instructions?: string; timeoutSeconds?: number; cancelAfter?: boolean }
/** `channel` is the channel's id; the channel's name must still say test (a whole word) before anything is posted. */
export interface SlackSmokeConfig { channel: string; botUserId: string; userTokenEnv: string; apiUrl?: string; message?: string; timeoutSeconds?: number; slowSeconds?: number }
/** `teamId`, when given, pins the team: the team found by `teamKey` must have this id. The team's name must still say test. */
export interface LinearSmokeConfig { teamKey: string; delegateId: string; tokenEnv: string; teamId?: string; apiUrl?: string; title?: string; description?: string; taskLinkHost?: string; timeoutSeconds?: number; slowSeconds?: number }
export interface SmokeConfig {
  environment: "beta";
  /** Every host a request may go to besides the chat and tracker vendors' own API hosts. */
  betaHosts: string[];
  /** Hosts that are prod (or a customer's): refused even if listed in betaHosts. Required and not empty: a second lock beside the allowlist, so the config states what it must never reach. */
  prodHosts: string[];
  web?: WebSmokeConfig;
  slack?: SlackSmokeConfig;
  linear?: LinearSmokeConfig;
}

/** No prod host is written in this public file. The protection is the allowlist (`betaHosts`) plus the config's own `prodHosts`. */
export const PROD_HOSTS: readonly string[] = [];
/** The vendors' API hosts the smoke may call (the chat and tracker services themselves; which workspace is decided by the token and the test channel or team). */
export const VENDOR_HOSTS: Readonly<Record<"slack" | "linear", string>> = { slack: "slack.com", linear: "api.linear.app" };
export const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/u;
/** Longest waits: a web task may take 30 minutes to reach a card; a chat or tracker answer five. */
export const MAX_TIMEOUT_SECONDS = { web: 1800, slack: 300, linear: 300 } as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A host as the guard compares it: lowercase, no trailing dot. */
export const normalizeHost = (host: string): string => host.trim().toLowerCase().replace(/\.+$/u, "");

/** Whether a channel or team name says test: a whole word between separators or at an end ("rovara-beta-test", "Beta Test Team"), never inside another word ("latest", "contest", "attestations"). */
export const nameSaysTest = (name: string): boolean => name.toLowerCase().split(/[^a-z0-9]+/u).some((word) => word === "test" || word === "tests");

function hostProblem(name: string, value: string, beta: Set<string>, prod: Set<string>, vendor: string | undefined): string | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return `${name} is not a web address`; }
  if (url.protocol !== "https:") return `${name} must be https`;
  if (url.username !== "" || url.password !== "") return `${name} must not carry a user name or password`;
  const host = normalizeHost(url.hostname);
  if (prod.has(host)) return `${name} points at ${host}, which is prod`;
  if (vendor !== undefined && (host === vendor || host.endsWith(`.${vendor}`))) return undefined;
  return beta.has(host) ? undefined : `${name} points at ${host}, which is not in betaHosts`;
}

function hostListProblems(name: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) return [`${name} must be a list with at least one host`];
  return value.every((entry) => typeof entry === "string" && entry.trim() !== "" && !/[/:@\s]/u.test(entry)) ? [] : [`${name} must hold host names only (no scheme, path or port)`];
}

function numberProblem(name: string, value: unknown, max: number): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max ? undefined : `${name} must be a whole number from 1 to ${max}`;
}

function stringProblems(section: string, source: Record<string, unknown>, required: readonly string[], optional: readonly string[]): string[] {
  const problems: string[] = [];
  for (const key of required) if (typeof source[key] !== "string" || source[key].trim() === "") problems.push(`${section}.${key} is required and must be text`);
  for (const key of optional) if (source[key] !== undefined && typeof source[key] !== "string") problems.push(`${section}.${key} must be text`);
  return problems;
}

function envNameProblem(section: string, key: string, value: unknown): string | undefined {
  return typeof value === "string" && ENV_NAME.test(value) ? undefined : `${section}.${key} must be the NAME of an environment variable (capitals, digits and underscores); the value is not shown`;
}

const KNOWN_KEYS: Record<string, readonly string[]> = {
  top: ["environment", "betaHosts", "prodHosts", "web", "slack", "linear"],
  web: ["apiUrl", "tokenEnv", "project", "instructions", "timeoutSeconds", "cancelAfter"],
  slack: ["channel", "botUserId", "userTokenEnv", "apiUrl", "message", "timeoutSeconds", "slowSeconds"],
  linear: ["teamKey", "delegateId", "tokenEnv", "teamId", "apiUrl", "title", "description", "taskLinkHost", "timeoutSeconds", "slowSeconds"],
};

function unknownKeys(section: string, value: Record<string, unknown>): string[] {
  const known = KNOWN_KEYS[section] ?? [];
  return Object.keys(value).filter((key) => !known.includes(key)).map((key) => `${section === "top" ? "" : `${section}.`}${key} is not a setting the smoke knows (a setting that loosens a lock is refused, not ignored)`);
}

function webShapeProblems(web: unknown): string[] {
  if (web === undefined) return [];
  if (!isRecord(web)) return ["web must be an object"];
  return [
    ...unknownKeys("web", web), ...stringProblems("web", web, ["apiUrl", "tokenEnv", "project"], ["instructions"]),
    envNameProblem("web", "tokenEnv", web["tokenEnv"]), numberProblem("web.timeoutSeconds", web["timeoutSeconds"], MAX_TIMEOUT_SECONDS.web),
    web["cancelAfter"] !== undefined && typeof web["cancelAfter"] !== "boolean" ? "web.cancelAfter must be true or false" : undefined,
  ].filter((problem): problem is string => problem !== undefined);
}

function slackShapeProblems(slack: unknown): string[] {
  if (slack === undefined) return [];
  if (!isRecord(slack)) return ["slack must be an object"];
  return [
    ...unknownKeys("slack", slack), ...stringProblems("slack", slack, ["channel", "botUserId", "userTokenEnv"], ["apiUrl", "message"]),
    envNameProblem("slack", "userTokenEnv", slack["userTokenEnv"]),
    typeof slack["channel"] === "string" && !/^[CG][A-Z0-9]{6,}$/u.test(slack["channel"]) ? "slack.channel must be the channel's id (it starts with C or G), not its name" : undefined,
    numberProblem("slack.timeoutSeconds", slack["timeoutSeconds"], MAX_TIMEOUT_SECONDS.slack), numberProblem("slack.slowSeconds", slack["slowSeconds"], MAX_TIMEOUT_SECONDS.slack),
  ].filter((problem): problem is string => problem !== undefined);
}

function linearShapeProblems(linear: unknown): string[] {
  if (linear === undefined) return [];
  if (!isRecord(linear)) return ["linear must be an object"];
  return [
    ...unknownKeys("linear", linear), ...stringProblems("linear", linear, ["teamKey", "delegateId", "tokenEnv"], ["teamId", "apiUrl", "title", "description", "taskLinkHost"]),
    envNameProblem("linear", "tokenEnv", linear["tokenEnv"]),
    numberProblem("linear.timeoutSeconds", linear["timeoutSeconds"], MAX_TIMEOUT_SECONDS.linear), numberProblem("linear.slowSeconds", linear["slowSeconds"], MAX_TIMEOUT_SECONDS.linear),
  ].filter((problem): problem is string => problem !== undefined);
}

/** Every URL the config could make a request to, with its name and the vendor host it may use instead of a beta host. */
function urlsOf(config: SmokeConfig): Array<[string, string | undefined, string | undefined]> {
  return [
    ["web.apiUrl", config.web?.apiUrl, undefined],
    ["slack.apiUrl", config.slack === undefined ? undefined : (config.slack.apiUrl ?? `https://${VENDOR_HOSTS.slack}/api`), VENDOR_HOSTS.slack],
    ["linear.apiUrl", config.linear === undefined ? undefined : (config.linear.apiUrl ?? `https://${VENDOR_HOSTS.linear}/graphql`), VENDOR_HOSTS.linear],
  ];
}

function urlProblems(config: SmokeConfig): string[] {
  const prod = new Set([...PROD_HOSTS, ...config.prodHosts].map(normalizeHost));
  const beta = new Set(config.betaHosts.map(normalizeHost));
  const problems = [...beta].filter((host) => prod.has(host)).map((host) => `${host} is a prod host and is in betaHosts`);
  for (const [name, url, vendor] of urlsOf(config)) {
    const problem = url === undefined ? undefined : hostProblem(name, url, beta, prod, vendor);
    if (problem !== undefined) problems.push(problem);
  }
  return problems;
}

/** The problems with a config: its shape, a secret reference left in it, and where it would send requests. Empty when it is a beta test config. */
export function guardProblems(raw: unknown): string[] {
  if (!isRecord(raw)) return ["the smoke config must be one object"];
  const problems = [...unknownKeys("top", raw)];
  if (raw["environment"] !== "beta") problems.push('environment must be "beta": the smoke never runs against anything else');
  problems.push(...hostListProblems("betaHosts", raw["betaHosts"]), ...hostListProblems("prodHosts", raw["prodHosts"]));
  problems.push(...webShapeProblems(raw["web"]), ...slackShapeProblems(raw["slack"]), ...linearShapeProblems(raw["linear"]));
  if (JSON.stringify(raw).includes("{{resolve:")) problems.push("the config holds a secret reference ({{resolve:...}}): it names environment variables only, and asm-exec resolves the secrets into them at run time");
  if (raw["web"] === undefined && raw["slack"] === undefined && raw["linear"] === undefined) problems.push("the config names no source (web, slack, linear)");
  // The URL locks read the config only when its shape is sound.
  return problems.length > 0 ? problems : urlProblems(raw as unknown as SmokeConfig);
}

export function parseSmokeConfig(text: string): SmokeConfig {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Error("the smoke config is not readable JSON"); }
  const problems = guardProblems(raw);
  if (problems.length > 0) throw new Error(`the smoke config is refused:\n- ${problems.join("\n- ")}`);
  return raw as SmokeConfig;
}
