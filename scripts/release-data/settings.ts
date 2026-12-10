// Slack, sign-in and Linear settings as release data (plan section 12, M5b). One checked-in file per environment (settings/beta.json, settings/production.json) says what each of these is, where it
// used to be set by hand (a console edit of a stack parameter, an environment variable typed into a release, a value kept from the last deploy), and the release now writes it and prints was/now.
//
// Secrets stay in Secrets Manager: the files hold the NAME a secret lives under, never a value and never an ARN (an ARN carries the account id, which the public repository must not hold). The loader
// refuses a file with an unknown key, a value that breaks the pattern the stack parameter enforces, an ARN, a 12-digit number, or a name that looks like it carries a secret.
//
// Imports only node's own modules: scripts/release-production.ts loads this before the build, and tests/contract/release-fresh-checkout.test.ts keeps the static closure free of packages/.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type SettingsEnvironment = "beta" | "production";
export const SETTINGS_ENVIRONMENTS: readonly SettingsEnvironment[] = ["beta", "production"];
export const settingsPath = (env: SettingsEnvironment): string => fileURLToPath(new URL(`./settings/${env}.json`, import.meta.url));

export interface SettingsFile {
  readonly signIn: {
    readonly pool: { readonly issuer: string; readonly audience: string; readonly adminClaim: string; readonly adminValues: readonly string[] };
    readonly slack: { readonly enabled: boolean; readonly teamId: string };
    readonly company: null | { readonly issuer: string; readonly clientId: string; readonly displayName: string; readonly requiredClaim: string; readonly requiredValues: readonly string[]; readonly secretName: string };
    readonly github: null | { readonly clientId: string; readonly secretName: string };
  };
  readonly slack: {
    readonly viaChannel: boolean; readonly channelAdapters: boolean; readonly appPostedMessages: "accept" | "ignore";
    readonly memberWorkspaceLimit: number; readonly organizationWorkspaceLimit: number; readonly threadTurnsPerMinute: number;
    readonly adapterSecretName: string; readonly slashCommands: readonly string[];
    readonly orchestrator: { readonly modelProvider: string; readonly modelId: string; readonly modelFallback: string; readonly gateClassifierProvider: string; readonly gateClassifierModelId: string; readonly slowTurnMinutes: number };
  };
  readonly linear: { readonly appSecretName: string; readonly webhookPath: string; readonly redirectHost: string; readonly redirectPath: string };
}

type Json = Record<string, unknown>;
const NOT_SET = "(not set)";
const fail = (path: string, rule: string): never => { throw new Error(`release settings: ${path} ${rule}`); };
const at = (path: string, key: string): string => (path === "" ? key : `${path}.${key}`);
const object = (value: unknown, path: string): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : fail(path, "must be an object"));
/** Every key present and no other: a misspelt or new key is refused, so a setting cannot hide in the file. */
function exact(value: unknown, path: string, keys: readonly string[]): Json {
  const record = object(value, path);
  for (const key of keys) if (!(key in record)) fail(at(path, key), "is missing");
  for (const key of Object.keys(record)) if (!keys.includes(key) && !(path === "" && key === "about")) fail(at(path, key), "is not a known setting");
  return record;
}
const text = (value: unknown, path: string, pattern: RegExp, rule: string): string => (typeof value === "string" && pattern.test(value) ? value : fail(path, rule));
const flag = (value: unknown, path: string): boolean => (typeof value === "boolean" ? value : fail(path, "must be true or false"));
const whole = (value: unknown, path: string, min: number, max: number): number => (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fail(path, `must be a whole number from ${String(min)} to ${String(max)}`));
const list = (value: unknown, path: string, item: RegExp, rule: string): string[] => (Array.isArray(value) ? value.map((entry, index) => text(entry, `${path}[${String(index)}]`, item, rule)) : fail(path, "must be a list"));

// The patterns mirror the stack parameters' own (infra/lib/developer-signin.ts, channel-adapters.ts, control-plane.ts, slack-orchestrator.ts), so a bad value fails here and not halfway through a deploy.
const HTTPS = /^https:\/\/\S+$/u;
const SECRET_NAME = /^(?!arn:)[A-Za-z0-9/_+=.@-]{3,512}$/u;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const PATH = /^\/[A-Za-z0-9/_.-]{1,128}$/u;
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/u;
const SHORT = /^[A-Za-z0-9._:-]{1,64}$/u;
const ONE_LINE = /^[^\n]{0,128}$/u;

function parseSignIn(raw: unknown): SettingsFile["signIn"] {
  const signIn = exact(raw, "signIn", ["pool", "slack", "company", "github"]);
  const pool = exact(signIn.pool, "signIn.pool", ["issuer", "audience", "adminClaim", "adminValues"]);
  const slack = exact(signIn.slack, "signIn.slack", ["enabled", "teamId"]);
  const enabled = flag(slack.enabled, "signIn.slack.enabled");
  const teamId = text(slack.teamId, "signIn.slack.teamId", /^$|^[TE][A-Z0-9]{2,31}$/u, "must be a Slack team id (T or E, then letters and digits) or empty");
  if (enabled && teamId === "") fail("signIn.slack.teamId", "is needed while Slack sign-in is on");
  const companyRaw = signIn.company === null ? null : exact(signIn.company, "signIn.company", ["issuer", "clientId", "displayName", "requiredClaim", "requiredValues", "secretName"]);
  const githubRaw = signIn.github === null ? null : exact(signIn.github, "signIn.github", ["clientId", "secretName"]);
  return {
    pool: {
      issuer: text(pool.issuer, "signIn.pool.issuer", HTTPS, "must be an https URL"), audience: text(pool.audience, "signIn.pool.audience", SHORT, "must be a client id"),
      adminClaim: text(pool.adminClaim, "signIn.pool.adminClaim", SHORT, "must be a claim name"), adminValues: list(pool.adminValues, "signIn.pool.adminValues", SHORT, "must be a plain value"),
    },
    slack: { enabled, teamId },
    company: companyRaw === null ? null : {
      issuer: text(companyRaw.issuer, "signIn.company.issuer", HTTPS, "must be an https URL"), clientId: text(companyRaw.clientId, "signIn.company.clientId", /^[A-Za-z0-9._-]{1,256}$/u, "must be a client id"),
      displayName: text(companyRaw.displayName, "signIn.company.displayName", /^[^\n]{1,40}$/u, "must be 1 to 40 characters"), requiredClaim: text(companyRaw.requiredClaim, "signIn.company.requiredClaim", /^[^\n]{0,128}$/u, "must be at most 128 characters"),
      requiredValues: list(companyRaw.requiredValues, "signIn.company.requiredValues", ONE_LINE, "must be one line"), secretName: text(companyRaw.secretName, "signIn.company.secretName", SECRET_NAME, "must be a secret NAME, not an ARN"),
    },
    github: githubRaw === null ? null : { clientId: text(githubRaw.clientId, "signIn.github.clientId", /^[A-Za-z0-9._-]{1,64}$/u, "must be a client id"), secretName: text(githubRaw.secretName, "signIn.github.secretName", SECRET_NAME, "must be a secret NAME, not an ARN") },
  };
}

function parseSlack(raw: unknown): SettingsFile["slack"] {
  const slack = exact(raw, "slack", ["viaChannel", "channelAdapters", "appPostedMessages", "memberWorkspaceLimit", "organizationWorkspaceLimit", "threadTurnsPerMinute", "adapterSecretName", "slashCommands", "orchestrator"]);
  const orchestrator = exact(slack.orchestrator, "slack.orchestrator", ["modelProvider", "modelId", "modelFallback", "gateClassifierProvider", "gateClassifierModelId", "slowTurnMinutes"]);
  return {
    viaChannel: flag(slack.viaChannel, "slack.viaChannel"), channelAdapters: flag(slack.channelAdapters, "slack.channelAdapters"),
    appPostedMessages: text(slack.appPostedMessages, "slack.appPostedMessages", /^(accept|ignore)$/u, "must be accept or ignore") as "accept" | "ignore",
    memberWorkspaceLimit: whole(slack.memberWorkspaceLimit, "slack.memberWorkspaceLimit", 1, 10_000), organizationWorkspaceLimit: whole(slack.organizationWorkspaceLimit, "slack.organizationWorkspaceLimit", 1, 100_000),
    threadTurnsPerMinute: whole(slack.threadTurnsPerMinute, "slack.threadTurnsPerMinute", 1, 60),
    adapterSecretName: text(slack.adapterSecretName, "slack.adapterSecretName", SECRET_NAME, "must be a secret NAME, not an ARN"), slashCommands: list(slack.slashCommands, "slack.slashCommands", /^\/[a-z0-9_-]{1,32}$/u, "must be a slash command such as /name"),
    orchestrator: {
      modelProvider: text(orchestrator.modelProvider, "slack.orchestrator.modelProvider", /^[a-z0-9-]{1,40}$/u, "must be a provider name"), modelId: text(orchestrator.modelId, "slack.orchestrator.modelId", MODEL_NAME, "must be a model id"),
      modelFallback: text(orchestrator.modelFallback, "slack.orchestrator.modelFallback", /^(none|[A-Za-z0-9][A-Za-z0-9._:-]{0,79})$/u, "must be none or a model id"),
      gateClassifierProvider: text(orchestrator.gateClassifierProvider, "slack.orchestrator.gateClassifierProvider", /^[a-z0-9-]{1,40}$/u, "must be a provider name"),
      gateClassifierModelId: text(orchestrator.gateClassifierModelId, "slack.orchestrator.gateClassifierModelId", MODEL_NAME, "must be a model id"), slowTurnMinutes: whole(orchestrator.slowTurnMinutes, "slack.orchestrator.slowTurnMinutes", 1, 60),
    },
  };
}

/** Refuses a file that holds what release data must never hold: an ARN, an account id, or a key named for a secret's value. */
function assertNoSecretShapes(raw: string, path: string): void {
  if (/arn:aws/u.test(raw)) fail(path, "holds an ARN: write the secret's name, the release looks the ARN up");
  if (/(?<![0-9])[0-9]{12}(?![0-9])/u.test(raw)) fail(path, "holds a 12-digit number (an account id?)");
  if (/"[A-Za-z]*(?:Password|Token|PrivateKey|ClientSecret|SigningSecret|webhookSecret)[A-Za-z]*"\s*:/iu.test(raw)) fail(path, "has a key named for a secret's value: only a secret's name may be written here");
}

export function parseSettings(raw: string, path = "settings"): SettingsFile {
  assertNoSecretShapes(raw, path);
  const file = exact(JSON.parse(raw) as unknown, "", ["signIn", "slack", "linear"]);
  const linear = exact(file.linear, "linear", ["appSecretName", "webhookPath", "redirectHost", "redirectPath"]);
  return {
    signIn: parseSignIn(file.signIn), slack: parseSlack(file.slack),
    linear: {
      appSecretName: text(linear.appSecretName, "linear.appSecretName", SECRET_NAME, "must be a secret NAME, not an ARN"), webhookPath: text(linear.webhookPath, "linear.webhookPath", PATH, "must be a path"),
      redirectHost: text(linear.redirectHost, "linear.redirectHost", HOST, "must be a host name"), redirectPath: text(linear.redirectPath, "linear.redirectPath", PATH, "must be a path"),
    },
  };
}

export const loadSettings = (env: SettingsEnvironment): SettingsFile => parseSettings(readFileSync(settingsPath(env), "utf8"), `${env}.json`);

const onOff = (value: boolean): string => (value ? "enabled" : "disabled");

/** The control plane's stack parameters these settings write (`--parameters AgentXControlPlane:<name>=<value>`): sign-in (Slack, company, GitHub, and the pool the CLI signs in against) and the Slack service's switches and limits. */
export function controlPlaneSettingsParameters(env: SettingsEnvironment, settings: SettingsFile = loadSettings(env)): Readonly<Record<string, string>> {
  const { signIn, slack } = settings;
  return Object.freeze({
    OidcIssuer: signIn.pool.issuer, OidcAudience: signIn.pool.audience, AdminClaim: signIn.pool.adminClaim, AdminValues: JSON.stringify(signIn.pool.adminValues),
    SlackTeamId: signIn.slack.teamId, DeveloperSignInSlack: onOff(signIn.slack.enabled),
    DeveloperOidcIssuer: signIn.company?.issuer ?? "", DeveloperOidcClientId: signIn.company?.clientId ?? "", DeveloperOidcDisplayName: signIn.company?.displayName ?? "Company sign-in",
    DeveloperOidcRequiredClaim: signIn.company?.requiredClaim ?? "", DeveloperOidcRequiredValues: JSON.stringify(signIn.company?.requiredValues ?? []),
    DeveloperSignInGithub: onOff(signIn.github !== null), DeveloperGithubClientId: signIn.github?.clientId ?? "",
    ChannelAdapters: onOff(slack.channelAdapters), SlackViaChannel: onOff(slack.viaChannel), SlackAppPostedMessages: slack.appPostedMessages,
    SlackMemberWorkspaceLimit: String(slack.memberWorkspaceLimit), SlackOrganizationWorkspaceLimit: String(slack.organizationWorkspaceLimit), SlackThreadTurnsPerMinute: String(slack.threadTurnsPerMinute),
  });
}

/** The Slack orchestrator stack's parameters these settings write. */
export function orchestratorSettingsParameters(env: SettingsEnvironment, settings: SettingsFile = loadSettings(env)): Readonly<Record<string, string>> {
  const o = settings.slack.orchestrator;
  return Object.freeze({
    ModelProvider: o.modelProvider, ModelId: o.modelId, ModelFallback: o.modelFallback, GateClassifierProvider: o.gateClassifierProvider, GateClassifierModelId: o.gateClassifierModelId, SlowTurnMinutes: String(o.slowTurnMinutes),
  });
}

/** Names that tell one environment from another by construction (a pool, a client, a team, a host): parity says only whether they are set, never what they are. */
export const SETTINGS_IDENTITY_PARAMETERS: ReadonlySet<string> = new Set([
  "OidcIssuer", "OidcAudience", "SlackTeamId", "DeveloperOidcIssuer", "DeveloperOidcClientId", "DeveloperGithubClientId",
]);

/** Settings the release cannot write to AWS, rendered flat for the parity check: secret names, Linear's paths and host, the Slack app's slash commands (set on Slack's side, so only recorded and diffed). */
export function settingsParityData(env: SettingsEnvironment, settings: SettingsFile = loadSettings(env)): Readonly<Record<string, string>> {
  const { signIn, slack, linear } = settings;
  return Object.freeze({
    "signIn.company.secretName": signIn.company?.secretName ?? NOT_SET, "signIn.github.secretName": signIn.github?.secretName ?? NOT_SET,
    "slack.adapterSecretName": slack.adapterSecretName, "slack.app.slashCommands": slack.slashCommands.join(",") || NOT_SET,
    "linear.appSecretName": linear.appSecretName, "linear.webhookPath": linear.webhookPath, "linear.redirectPath": linear.redirectPath, "linear.redirectHost": linear.redirectHost === "" ? NOT_SET : "(set)",
  });
}

/** The settings as the parity check sees them: parameters by stack (identity values as set or not set) and the settings the release cannot write. */
export function settingsForParity(env: SettingsEnvironment): Record<string, string> {
  const data: Record<string, string> = {};
  for (const [name, value] of Object.entries(controlPlaneSettingsParameters(env))) data[`controlPlane.parameter.${name}`] = SETTINGS_IDENTITY_PARAMETERS.has(name) ? (value === "" ? NOT_SET : "(set)") : value;
  for (const [name, value] of Object.entries(orchestratorSettingsParameters(env))) data[`slackOrchestrator.parameter.${name}`] = value;
  return Object.assign(data, settingsParityData(env));
}

/** Live stack parameters by name (a missing name is a parameter the deployed template does not have). */
export type LiveParameters = Readonly<Record<string, string | undefined>>;

/** The parameters of a described stack, as a name to value map; undefined where the stack does not exist. */
export function liveParameters(stack: { readonly Parameters?: readonly { readonly ParameterKey?: string; readonly ParameterValue?: string }[] } | undefined): LiveParameters | undefined {
  return stack === undefined ? undefined : Object.fromEntries((stack.Parameters ?? []).map((p) => [p.ParameterKey ?? "", p.ParameterValue]));
}

/**
 * FR-045 (the CLI's `agentx signin enable`, packages/cli/src/signin/apply.ts): a method going from off to on gets a new cutoff, a minute before now, so the sessions its disable ended stay ended.
 * Staying on, or going off, keeps the cutoff the stack holds. Returned for the methods this release turns on.
 */
export function signInSinceParameters(planned: Readonly<Record<string, string>>, live: LiveParameters | undefined, nowSeconds: number): Readonly<Record<string, string>> {
  const cutoff = String(nowSeconds - 60);
  const out: Record<string, string> = {};
  if (planned.DeveloperSignInSlack === "enabled" && live?.DeveloperSignInSlack !== "enabled") out.DeveloperSignInSlackSince = cutoff;
  if ((planned.DeveloperOidcIssuer ?? "") !== "" && (live?.DeveloperOidcIssuer ?? "") === "") out.DeveloperOidcSince = cutoff;
  if (planned.DeveloperSignInGithub === "enabled" && live?.DeveloperSignInGithub !== "enabled") out.DeveloperGithubSince = cutoff;
  return out;
}

/** One line per value the release would change on a stack: `AgentXControlPlane DeveloperSignInSlack: was "disabled" now "enabled"`. Nothing for a value that is already right. */
export function wasNowLines(stack: string, planned: Readonly<Record<string, string>>, live: LiveParameters | undefined): string[] {
  return Object.entries(planned).sort(([a], [b]) => a.localeCompare(b)).flatMap(([name, now]) => {
    const was = live === undefined ? "(stack does not exist yet)" : live[name] ?? NOT_SET;
    return was === now ? [] : [`${stack} ${name}: was ${JSON.stringify(was)} now ${JSON.stringify(now)}`];
  });
}

/** The text the release prints for one stack: every change, or the sentence that there is none. */
export function renderWasNow(stack: string, planned: Readonly<Record<string, string>>, live: LiveParameters | undefined): string {
  const lines = wasNowLines(stack, planned, live);
  return lines.length === 0 ? `release settings: ${stack}: ${String(Object.keys(planned).length)} settings, none would change\n` : `release settings: ${stack}: ${String(lines.length)} of ${String(Object.keys(planned).length)} settings would change\n${lines.map((line) => `  ${line}`).join("\n")}\n`;
}

/**
 * The `--parameters` arguments of a release that already carries other parameters from the environment (scripts/release-common.ts optionalControlPlaneParameters, typed into the release's environment):
 * a name these settings write is dropped from them, and an environment value that disagrees with the settings is refused, so a hand input cannot overrule or silently differ from release data.
 */
export function withoutSuppliedParameters(args: readonly string[], stack: string, supplied: Readonly<Record<string, string>>): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 2) {
    const pair = args[index + 1] ?? "";
    const match = new RegExp(`^${stack}:([A-Za-z0-9]+)=(.*)$`, "u").exec(pair);
    const name = match?.[1];
    if (name === undefined || supplied[name] === undefined) { out.push(...args.slice(index, index + 2)); continue; }
    if (match?.[2] !== supplied[name]) throw new Error(`release settings: ${name} is typed into this release's environment as a value that differs from the release data; change the release data (scripts/release-data/settings), not the environment`);
  }
  return out;
}

export const argumentsFor = (stack: string, parameters: Readonly<Record<string, string>>): string[] =>
  Object.entries(parameters).sort(([a], [b]) => a.localeCompare(b)).flatMap(([name, value]) => ["--parameters", `${stack}:${name}=${value}`]);

/** Everything the control plane deploy takes from these settings: the arguments (parameters and the sign-in cutoffs) and the was/now text that goes with them. */
export function planControlPlaneSettings(input: { env: SettingsEnvironment; stack: string; live: LiveParameters | undefined; nowMs: number; install: Readonly<Record<string, string>> }): { parameters: Readonly<Record<string, string>>; arguments: string[]; report: string } {
  const settings = controlPlaneSettingsParameters(input.env);
  const since = signInSinceParameters(settings, input.live, Math.floor(input.nowMs / 1000));
  const parameters = { ...settings, ...since };
  return { parameters, arguments: argumentsFor(input.stack, parameters), report: renderWasNow(input.stack, { ...input.install, ...parameters }, input.live) };
}

/** The Slack orchestrator deploy's counterpart: the arguments and the was/now text. */
export function planOrchestratorSettings(input: { env: SettingsEnvironment; stack: string; live: LiveParameters | undefined }): { arguments: string[]; report: string } {
  const parameters = orchestratorSettingsParameters(input.env);
  return { arguments: argumentsFor(input.stack, parameters), report: renderWasNow(input.stack, parameters, input.live) };
}
