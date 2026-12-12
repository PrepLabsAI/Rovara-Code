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
    readonly pool: { readonly adminClaim: string; readonly adminValues: readonly string[] };
    readonly slack: { readonly enabled: boolean; readonly teamId: string };
    readonly company: null | { readonly displayName: string; readonly requiredClaim: string; readonly requiredValues: readonly string[]; readonly secretName: string };
    readonly github: null | { readonly secretName: string };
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
const SECRET_NAME = /^(?!arn:)[A-Za-z0-9/_+=.@-]{3,512}$/u;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const PATH = /^\/[A-Za-z0-9/_.-]{1,128}$/u;
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/u;
const SHORT = /^[A-Za-z0-9._:-]{1,64}$/u;
const ONE_LINE = /^[^\n]{0,128}$/u;

function parseSignIn(raw: unknown): SettingsFile["signIn"] {
  const signIn = exact(raw, "signIn", ["pool", "slack", "company", "github"]);
  const pool = exact(signIn.pool, "signIn.pool", ["adminClaim", "adminValues"]);
  const slack = exact(signIn.slack, "signIn.slack", ["enabled", "teamId"]);
  const enabled = flag(slack.enabled, "signIn.slack.enabled");
  const teamId = text(slack.teamId, "signIn.slack.teamId", /^$|^[TE][A-Z0-9]{2,31}$/u, "must be a Slack team id (T or E, then letters and digits) or empty");
  if (enabled && teamId === "") fail("signIn.slack.teamId", "is needed while Slack sign-in is on");
  const companyRaw = signIn.company === null ? null : exact(signIn.company, "signIn.company", ["displayName", "requiredClaim", "requiredValues", "secretName"]);
  const githubRaw = signIn.github === null ? null : exact(signIn.github, "signIn.github", ["secretName"]);
  return {
    pool: { adminClaim: text(pool.adminClaim, "signIn.pool.adminClaim", SHORT, "must be a claim name"), adminValues: list(pool.adminValues, "signIn.pool.adminValues", SHORT, "must be a plain value") },
    slack: { enabled, teamId },
    company: companyRaw === null ? null : {
      displayName: text(companyRaw.displayName, "signIn.company.displayName", /^[^\n]{1,40}$/u, "must be 1 to 40 characters"), requiredClaim: text(companyRaw.requiredClaim, "signIn.company.requiredClaim", /^[^\n]{0,128}$/u, "must be at most 128 characters"),
      requiredValues: list(companyRaw.requiredValues, "signIn.company.requiredValues", ONE_LINE, "must be one line"), secretName: text(companyRaw.secretName, "signIn.company.secretName", SECRET_NAME, "must be a secret NAME, not an ARN"),
    },
    github: githubRaw === null ? null : { secretName: text(githubRaw.secretName, "signIn.github.secretName", SECRET_NAME, "must be a secret NAME, not an ARN") },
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
  if (/cognito-idp\.|\bus-east-1_[A-Za-z0-9]{6,}|\bOv23li|"[A-Za-z]*(?:Issuer|Audience|ClientId)"\s*:/u.test(raw)) fail(path, "holds an id (a pool, an audience or a client id): ids are read from the stack at release time, never written here");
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

/** The control plane's stack parameters these settings write outright (`--parameters AgentXControlPlane:<name>=<value>`): sign-in structure (Slack, company and GitHub on or off, display, claim, admin values) and the Slack service's switches and limits. No id: see IDENTITY_SOURCES. */
export function controlPlaneSettingsParameters(env: SettingsEnvironment, settings: SettingsFile = loadSettings(env)): Readonly<Record<string, string>> {
  const { signIn, slack } = settings;
  return Object.freeze({
    AdminClaim: signIn.pool.adminClaim, AdminValues: JSON.stringify(signIn.pool.adminValues),
    SlackTeamId: signIn.slack.teamId, DeveloperSignInSlack: onOff(signIn.slack.enabled),
    DeveloperOidcDisplayName: signIn.company?.displayName ?? "Company sign-in", DeveloperOidcRequiredClaim: signIn.company?.requiredClaim ?? "", DeveloperOidcRequiredValues: JSON.stringify(signIn.company?.requiredValues ?? []),
    DeveloperSignInGithub: onOff(signIn.github !== null),
    ChannelAdapters: onOff(slack.channelAdapters), SlackViaChannel: onOff(slack.viaChannel), SlackAppPostedMessages: slack.appPostedMessages,
    SlackMemberWorkspaceLimit: String(slack.memberWorkspaceLimit), SlackOrganizationWorkspaceLimit: String(slack.organizationWorkspaceLimit), SlackThreadTurnsPerMinute: String(slack.threadTurnsPerMinute),
  });
}

/** The Slack orchestrator stack's parameters these settings write. */
export function orchestratorSettingsParameters(env: SettingsEnvironment, settings: SettingsFile = loadSettings(env)): Readonly<Record<string, string>> {
  const o = settings.slack.orchestrator;
  return Object.freeze({
    ModelProvider: o.modelProvider, ModelId: o.modelId, ModelFallback: o.modelFallback, GateClassifierProvider: o.gateClassifierProvider, GateClassifierModelId: o.gateClassifierModelId, SlowTurnMinutes: String(o.slowTurnMinutes),
    // PROD-CHECKLIST F4: the install-wide OpenRouter secret is empty on every stack, like the control plane's and the runtime's (control-plane.ts OPENROUTER_SECRET_PARAMETER). Shown as set or not set.
    OpenRouterSecretArn: "",
  });
}

/**
 * The ids the files never hold (a pool, an audience, a client id), and where the release gets one: the stack's current parameter (kept as it is), or the release's environment for a first turn-on or a deliberate change.
 * They are shown as set or not set and never as text (the release's log is public CI output), and a typed value that differs from the stack is a sign-in change.
 */
export const IDENTITY_SOURCES: Readonly<Record<string, string>> = Object.freeze({
  OidcIssuer: "AGENTX_OIDC_ISSUER", OidcAudience: "AGENTX_OIDC_AUDIENCE",
  DeveloperOidcIssuer: "AGENTX_DEVELOPER_OIDC_ISSUER", DeveloperOidcClientId: "AGENTX_DEVELOPER_OIDC_CLIENT_ID", DeveloperGithubClientId: "AGENTX_DEVELOPER_GITHUB_CLIENT_ID",
});
export const SETTINGS_IDENTITY_PARAMETERS: ReadonlySet<string> = new Set(Object.keys(IDENTITY_SOURCES));
/** The pool the CLI signs in against: every stack already has it, and a first release takes it from its environment. Never refused when neither the stack nor the environment holds it. */
const POOL_PARAMETERS: ReadonlySet<string> = new Set(["OidcIssuer", "OidcAudience"]);
/** Typed into the release's environment today, and still taken from there (scripts/release-common.ts optionalControlPlaneParameters): release data is the authority for the two admin ones. */
const TYPED_NAMES: Readonly<Record<string, string>> = Object.freeze({ ...IDENTITY_SOURCES, AdminClaim: "AGENTX_ADMIN_CLAIM", AdminValues: "AGENTX_ADMIN_VALUES" });
/** Every parameter that decides who may sign in or administer: a difference between the files and the live stack stops the release until `--confirm-sign-in-change`. */
export const SIGN_IN_PARAMETERS: ReadonlySet<string> = new Set([
  ...Object.keys(IDENTITY_SOURCES), "AdminClaim", "AdminValues", "SlackTeamId", "DeveloperSignInSlack", "DeveloperSignInGithub",
  "DeveloperOidcDisplayName", "DeveloperOidcRequiredClaim", "DeveloperOidcRequiredValues", "DeveloperSignInSlackSince", "DeveloperOidcSince", "DeveloperGithubSince",
]);

/** The settings as the parity check sees them: parameters by stack (an id as set or not set, from the file's structure), and the settings the release cannot write. */
export function settingsForParity(env: SettingsEnvironment, settings: SettingsFile = loadSettings(env)): Record<string, string> {
  const { signIn, slack, linear } = settings;
  const data: Record<string, string> = {};
  for (const [name, value] of Object.entries(controlPlaneSettingsParameters(env, settings))) data[`controlPlane.parameter.${name}`] = value;
  const wanted: Record<string, boolean> = { OidcIssuer: true, OidcAudience: true, DeveloperOidcIssuer: signIn.company !== null, DeveloperOidcClientId: signIn.company !== null, DeveloperGithubClientId: signIn.github !== null };
  for (const [name, on] of Object.entries(wanted)) data[`controlPlane.parameter.${name}`] = on ? "(set)" : NOT_SET;
  for (const [name, value] of Object.entries(orchestratorSettingsParameters(env, settings))) data[`slackOrchestrator.parameter.${name}`] = value;
  return Object.assign(data, {
    "signIn.company.secretName": signIn.company?.secretName ?? NOT_SET, "signIn.github.secretName": signIn.github?.secretName ?? NOT_SET,
    "slack.adapterSecretName": slack.adapterSecretName, "slack.app.slashCommands": slack.slashCommands.join(",") || NOT_SET,
    "linear.appSecretName": linear.appSecretName, "linear.webhookPath": linear.webhookPath, "linear.redirectPath": linear.redirectPath, "linear.redirectHost": linear.redirectHost === "" ? NOT_SET : "(set)",
  });
}

/** Live stack parameters by name (a missing name is a parameter the deployed template does not have). */
export type LiveParameters = Readonly<Record<string, string | undefined>>;

/** The parameters of a described stack, as a name to value map; undefined where the stack does not exist. */
export function liveParameters(stack: { readonly Parameters?: readonly { readonly ParameterKey?: string; readonly ParameterValue?: string }[] } | undefined): LiveParameters | undefined {
  return stack === undefined ? undefined : Object.fromEntries((stack.Parameters ?? []).map((p) => [p.ParameterKey ?? "", p.ParameterValue]));
}

/** The values typed into the release's environment for the parameters above (an empty one is no value). */
export function typedParametersFromEnvironment(environment: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(TYPED_NAMES).flatMap(([name, variable]) => { const value = environment[variable]; return value === undefined || value === "" ? [] : [[name, value]]; }));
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

/** What a line says for a value: an id (or the OpenRouter secret's ARN, which carries the account id) is only "set" or "not set" (a changed id is "set" to "set, a different one"); anything else is its text. */
function shown(name: string, was: string, now: string): { was: string; now: string } {
  if (!SETTINGS_IDENTITY_PARAMETERS.has(name) && name !== "OpenRouterSecretArn") return { was, now };
  const word = (value: string): string => (value === "" ? "not set" : "set");
  return { was: word(was), now: word(now) === "set" && word(was) === "set" ? "set, a different one" : word(now) };
}

interface Change { readonly stack: string; readonly name: string; readonly line: string }

function changesFor(stack: string, planned: Readonly<Record<string, string>>, live: LiveParameters | undefined): Change[] {
  return Object.entries(planned).sort(([a], [b]) => a.localeCompare(b)).flatMap(([name, now]) => {
    const was = live === undefined ? undefined : live[name] ?? "";
    if (was === now) return [];
    const text = shown(name, was ?? "", now);
    const wasText = was === undefined ? "(stack does not exist yet)" : text.was === "" ? NOT_SET : text.was;
    return [{ stack, name, line: `${stack} ${name}: was ${JSON.stringify(wasText)} now ${JSON.stringify(text.now === "" ? NOT_SET : text.now)}` }];
  });
}

/** One line per value the release would change on a stack: `AgentXControlPlane DeveloperSignInSlack: was "disabled" now "enabled"`. Nothing for a value that is already right. */
export const wasNowLines = (stack: string, planned: Readonly<Record<string, string>>, live: LiveParameters | undefined): string[] => changesFor(stack, planned, live).map((change) => change.line);

export interface ReleasePlanInput {
  readonly env: SettingsEnvironment; readonly settings?: SettingsFile;
  readonly controlPlaneStack: string; readonly orchestratorStack: string;
  readonly controlPlane: LiveParameters | undefined; readonly orchestrator: LiveParameters | undefined;
  readonly typed: Readonly<Record<string, string>>;
  readonly nowMs: number;
}

export interface ReleasePlan {
  /** `--parameters` for the control plane deploy: the settings, the ids that change, and the sign-in cutoffs. The install parameters ride controlPlaneParameterArguments as before and are reported by their own lines (scripts/release-was-now.ts, control-plane.ts parameterWasNowLines): one source, so this report does not list them. */
  readonly controlPlaneArguments: string[];
  readonly orchestratorArguments: string[];
  /** Typed parameters the deploy must not also pass (this plan carries them). */
  readonly suppliedNames: readonly string[];
  /** The was/now lines of every sign-in setting that differs from the live stack: the release stops on them unless confirmed. */
  readonly signInChanges: readonly string[];
  readonly report: string;
}

export const argumentsFor = (stack: string, parameters: Readonly<Record<string, string>>): string[] =>
  Object.entries(parameters).sort(([a], [b]) => a.localeCompare(b)).flatMap(([name, value]) => ["--parameters", `${stack}:${name}=${value}`]);

/** The id each identity parameter takes: nothing where it is off, else the typed value, else the stack's own (kept). A first turn-on with neither is refused by name. */
function identityValues(settings: SettingsFile, live: LiveParameters | undefined, typed: Readonly<Record<string, string>>): Record<string, string> {
  const wanted: Record<string, boolean> = { OidcIssuer: true, OidcAudience: true, DeveloperOidcIssuer: settings.signIn.company !== null, DeveloperOidcClientId: settings.signIn.company !== null, DeveloperGithubClientId: settings.signIn.github !== null };
  const now: Record<string, string> = {};
  for (const [name, on] of Object.entries(wanted)) {
    const kept = live?.[name] ?? "";
    const value = on ? typed[name] ?? kept : "";
    if (on && value === "" && !POOL_PARAMETERS.has(name)) throw new Error(`release settings: ${name} is on in the release data but the stack holds no value; type it into this release's environment as ${IDENTITY_SOURCES[name]!}`);
    now[name] = value;
  }
  return now;
}

/** Typed admin values that disagree with the release data are refused: release data is the one place they are written. */
function refuseTypedAdminConflict(structural: Readonly<Record<string, string>>, typed: Readonly<Record<string, string>>): void {
  for (const name of ["AdminClaim", "AdminValues"]) {
    if (typed[name] !== undefined && typed[name] !== structural[name]) throw new Error(`release settings: ${name} is typed into this release's environment (${TYPED_NAMES[name]!}) as a value that differs from the release data; change the release data (scripts/release-data/settings), not the environment`);
  }
}

/**
 * The whole release's settings in one pass, before anything is deployed: the arguments for both stacks, the one was/now report (control plane settings, orchestrator settings; an id as set or not set),
 * and the sign-in changes that stop the release until `--confirm-sign-in-change`.
 */
export function planRelease(input: ReleasePlanInput): ReleasePlan {
  const settings = input.settings ?? loadSettings(input.env);
  const structural = controlPlaneSettingsParameters(input.env, settings);
  refuseTypedAdminConflict(structural, input.typed);
  const identity = identityValues(settings, input.controlPlane, input.typed);
  const wanted = { ...structural, ...identity };
  const since = signInSinceParameters(wanted, input.controlPlane, Math.floor(input.nowMs / 1000));
  // An id the stack already holds is left as it is; one that changes (typed, or turned off) is passed.
  const identityChanges = Object.fromEntries(Object.entries(identity).filter(([name, value]) => (input.controlPlane?.[name] ?? "") !== value));
  const planned = { ...wanted, ...since };
  const controlPlaneChanges = changesFor(input.controlPlaneStack, planned, input.controlPlane);
  const orchestratorParameters = orchestratorSettingsParameters(input.env, settings);
  const orchestratorChanges = changesFor(input.orchestratorStack, orchestratorParameters, input.orchestrator);
  const signInChanges = controlPlaneChanges.filter((change) => SIGN_IN_PARAMETERS.has(change.name)).map((change) => change.line);
  const section = (stack: string, count: number, changes: readonly Change[]): string => (changes.length === 0 ? `  ${stack}: ${String(count)} settings, none would change\n` : `  ${stack}: ${String(changes.length)} of ${String(count)} would change\n${changes.map((change) => `    ${change.line}`).join("\n")}\n`);
  const report = [
    `Release settings, was/now for ${input.env}. Nothing has been deployed yet. An id is shown as set or not set, never as text. The install parameters (CoreAgentModel, TestServiceImages) are in the approval summary's was/now lines and again just before the control plane deploy.\n`,
    section(input.controlPlaneStack, Object.keys(planned).length, controlPlaneChanges), section(input.orchestratorStack, Object.keys(orchestratorParameters).length, orchestratorChanges),
    signInChanges.length === 0 ? "  sign-in: nothing differs from the live stack\n" : `  sign-in: ${String(signInChanges.length)} setting${signInChanges.length === 1 ? "" : "s"} differ from the live stack; the release stops unless it is run with --confirm-sign-in-change\n`,
  ].join("");
  return {
    controlPlaneArguments: argumentsFor(input.controlPlaneStack, { ...structural, ...identityChanges, ...since }), orchestratorArguments: argumentsFor(input.orchestratorStack, orchestratorParameters),
    suppliedNames: Object.keys(TYPED_NAMES), signInChanges, report,
  };
}

/** Stops the release, with the was/now lines, when a sign-in setting differs from the live stack and the operator did not pass `--confirm-sign-in-change`. */
export function assertSignInConfirmed(plan: Pick<ReleasePlan, "signInChanges">, confirmed: boolean): void {
  if (plan.signInChanges.length === 0 || confirmed) return;
  throw new Error(`release settings: the release data would change who can sign in or administer on the live stack, and nothing is deployed:\n${plan.signInChanges.map((line) => `  ${line}`).join("\n")}\nRead the was/now lines, then run again with --confirm-sign-in-change if every one is intended.`);
}

/** The `--parameters` arguments (pairs) without the named parameters of a stack: the release's own typed values, which the plan carries instead. */
export function withoutParameters(args: readonly string[], stack: string, names: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 2) {
    const pair = args.slice(index, index + 2);
    const name = new RegExp(`^${stack}:([A-Za-z0-9]+)=`, "u").exec(pair[1] ?? "")?.[1];
    if (name === undefined || !names.includes(name)) out.push(...pair);
  }
  return out;
}
