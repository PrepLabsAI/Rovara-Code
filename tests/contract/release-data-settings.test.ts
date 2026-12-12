// M5b (plan section 12): Slack, sign-in and Linear settings as release data. One file per environment, loaded strictly, written by the release with was/now printed first, covered by the parity check,
// and tied to the code that reads them (the stack parameters, the secret names, the Linear paths), so a file cannot name something the stacks do not have.
import { readFileSync } from "node:fs";
import type { App } from "aws-cdk-lib";
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LINEAR_APP_SECRET_LEAF, LinearAppSettingsSchema } from "../../packages/broker/src/aws/linear-connections.js";
import { LINEAR_WEBHOOK_PATH } from "../../packages/broker/src/aws/linear-app-webhook.js";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { LINEAR_WEBHOOK_ROUTE } from "../../infra/lib/linear-webhook.js";
import { CONTROL_PLANE_RELEASE_PARAMETERS } from "../../scripts/release-data/control-plane.js";
import { checkParity, loadAllowList, releaseDataFor } from "../../scripts/release-data/parity.js";
import {
  IDENTITY_SOURCES, SETTINGS_ENVIRONMENTS, SETTINGS_IDENTITY_PARAMETERS, SIGN_IN_PARAMETERS, assertSignInConfirmed, controlPlaneSettingsParameters, liveParameters, loadSettings, orchestratorSettingsParameters, parseSettings,
  planRelease, settingsForParity, settingsPath, signInSinceParameters, typedParametersFromEnvironment, wasNowLines, withoutParameters, type LiveParameters, type SettingsEnvironment,
} from "../../scripts/release-data/settings.js";
import { formatCommand, type Runner } from "../../scripts/release-common.js";
import { assertTestServiceMirror, loadPublicApiUrlContracts, parseProductionReleaseArgs, planReleaseSettings, type ProductionReleaseOptions } from "../../scripts/release-production.js";
import { runWasNow, wasNowReport } from "../../scripts/release-data/was-now.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Parameter = { Type: string; AllowedValues?: string[]; AllowedPattern?: string; MinValue?: number; MaxValue?: number; MinLength?: number; MaxLength?: number };
type TemplateJson = { Parameters: Record<string, Parameter>; Resources: Record<string, { Type: string; Properties?: Record<string, unknown> }> };
const synth = (app: App, name: string): TemplateJson => Template.fromStack(app.node.children.find((child): child is Stack => Stack.isStack(child) && child.stackName === name)!).toJSON() as TemplateJson;

let controlPlane: TemplateJson;
let orchestrator: TemplateJson;
beforeAll(() => {
  const legacy = buildAgentXApp();
  controlPlane = synth(legacy, "AgentXControlPlane");
  orchestrator = synth(legacy, "AgentXSlackOrchestrator");
}, 300_000);

/** What the deployed template itself would refuse for a value, so the file cannot hold a value the stack would reject halfway through a deploy. */
function refusals(name: string, value: string, parameter: Parameter): string[] {
  const out: string[] = [];
  if (parameter.AllowedValues !== undefined && !parameter.AllowedValues.includes(value)) out.push(`${name}: ${value} is not one of ${parameter.AllowedValues.join("|")}`);
  if (parameter.AllowedPattern !== undefined && !new RegExp(parameter.AllowedPattern, "u").test(value)) out.push(`${name}: ${value} breaks ${parameter.AllowedPattern}`);
  if (parameter.MaxLength !== undefined && value.length > parameter.MaxLength) out.push(`${name}: longer than ${String(parameter.MaxLength)}`);
  if (parameter.MinLength !== undefined && value.length < parameter.MinLength) out.push(`${name}: shorter than ${String(parameter.MinLength)}`);
  if (parameter.Type === "Number" && (Number(value) < (parameter.MinValue ?? -Infinity) || Number(value) > (parameter.MaxValue ?? Infinity))) out.push(`${name}: ${value} is outside its range`);
  return out;
}

describe("the files", () => {
  it("load for both environments, and hold no secret value, ARN, account id or id (pool, audience, client)", () => {
    for (const env of SETTINGS_ENVIRONMENTS) {
      expect(() => loadSettings(env), env).not.toThrow();
      const raw = readFileSync(settingsPath(env), "utf8");
      expect(raw).not.toMatch(/arn:aws/u);
      expect(raw).not.toMatch(/(?<![0-9])[0-9]{12}(?![0-9])/u);
      expect(raw).not.toMatch(/cognito-idp|us-east-1_[A-Za-z0-9]{6,}|Ov23li/u);
      expect(raw).not.toMatch(/"[A-Za-z]*(?:Issuer|Audience|ClientId)"\s*:/u);
    }
  });

  it("every control plane parameter they write is declared by the stack, and every value passes the stack's own rules", () => {
    for (const env of SETTINGS_ENVIRONMENTS) {
      for (const [name, value] of Object.entries(controlPlaneSettingsParameters(env))) {
        expect(controlPlane.Parameters, `${env} ${name}`).toHaveProperty(name);
        expect(refusals(name, value, controlPlane.Parameters[name]!), `${env} ${name}`).toEqual([]);
      }
    }
    for (const name of [...SETTINGS_IDENTITY_PARAMETERS, ...SIGN_IN_PARAMETERS]) expect(controlPlane.Parameters, name).toHaveProperty(name);
  });

  it("every orchestrator parameter they write is declared by the Slack stack, and every value passes its rules", () => {
    for (const env of SETTINGS_ENVIRONMENTS) {
      for (const [name, value] of Object.entries(orchestratorSettingsParameters(env))) {
        expect(orchestrator.Parameters, `${env} ${name}`).toHaveProperty(name);
        expect(refusals(name, value, orchestrator.Parameters[name]!), `${env} ${name}`).toEqual([]);
      }
    }
  });

  it("the settings and the install parameters (#2068) never write the same name", () => {
    for (const env of SETTINGS_ENVIRONMENTS) {
      expect(Object.keys(controlPlaneSettingsParameters(env)).filter((name) => name in CONTROL_PLANE_RELEASE_PARAMETERS[env])).toEqual([]);
      expect(Object.keys(controlPlaneSettingsParameters(env)).filter((name) => SETTINGS_IDENTITY_PARAMETERS.has(name))).toEqual([]);
    }
  });

  it("the names they hold are the names the code uses: secrets, the Slack adapter, Linear's route and redirect", () => {
    const body = JSON.stringify(controlPlane);
    for (const env of SETTINGS_ENVIRONMENTS) {
      const s = loadSettings(env);
      // The legacy layout names every secret under agentx/production/, in the beta account too (infra's `props.env` is "production" there).
      expect(body, env).toContain(s.signIn.company!.secretName);
      expect(body, env).toContain(s.signIn.github!.secretName);
      expect(body, env).toContain(s.slack.adapterSecretName);
      expect(s.linear.appSecretName.endsWith(`/${LINEAR_APP_SECRET_LEAF}`)).toBe(true);
      expect(s.linear.webhookPath).toBe(LINEAR_WEBHOOK_PATH);
      expect(LINEAR_WEBHOOK_ROUTE).toBe(`POST ${s.linear.webhookPath}`);
      const app = { clientId: "abcdefgh12345678", clientSecret: "x", webhookSecret: "y", redirectUri: `https://${s.linear.redirectHost}${s.linear.redirectPath}` };
      expect(LinearAppSettingsSchema.safeParse(app).success, `${env} Linear redirect`).toBe(true);
    }
  });

  it("Slack's team id is the same on both (one workspace), and both environments keep the same sign-in methods on", () => {
    const [beta, production] = [loadSettings("beta"), loadSettings("production")];
    expect(beta.signIn.slack).toEqual(production.signIn.slack);
    expect([beta.signIn.company !== null, beta.signIn.github !== null]).toEqual([production.signIn.company !== null, production.signIn.github !== null]);
  });
});

describe("the loader refuses what release data must not hold", () => {
  const good = readFileSync(settingsPath("beta"), "utf8");
  /** The beta file with each `path` set to its value (undefined deletes the key), as text. */
  const edit = (...changes: [string, unknown][]): string => {
    const file = JSON.parse(good) as Record<string, unknown>;
    for (const [path, value] of changes) {
      const keys = path.split(".");
      const last = keys.pop()!;
      const holder = keys.reduce<Record<string, unknown>>((node, key) => node[key] as Record<string, unknown>, file);
      if (value === undefined) delete holder[last]; else holder[last] = value;
    }
    return JSON.stringify(file);
  };

  it("accepts today's file", () => expect(() => parseSettings(good)).not.toThrow());
  it("refuses an ARN", () => expect(() => parseSettings(edit(["linear.appSecretName", "arn:aws:secretsmanager:us-east-1:111111111111:secret:x"]))).toThrow(/ARN/u));
  it("refuses a 12-digit number", () => expect(() => parseSettings(edit(["signIn.company.displayName", "Acct 123456789012"]))).toThrow(/12-digit/u));
  it("refuses a key named for a secret's value", () => expect(() => parseSettings(edit(["signIn.company.clientSecret", "hunter2"]))).toThrow(/secret/iu));
  it("refuses an id: a pool, an audience or a client id, by key and by shape", () => {
    expect(() => parseSettings(edit(["signIn.pool.issuer", "https://example.test/pool"]))).toThrow(/holds an id|not a known setting/u);
    expect(() => parseSettings(edit(["signIn.pool.audience", "abc"]))).toThrow(/holds an id|not a known setting/u);
    expect(() => parseSettings(edit(["signIn.github.clientId", "x"]))).toThrow(/holds an id|not a known setting/u);
    expect(() => parseSettings(edit(["signIn.company.displayName", "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_AbCdEf123"]))).toThrow(/holds an id/u);
    expect(() => parseSettings(edit(["signIn.company.displayName", "Ov23liAbCdEfGh"]))).toThrow(/holds an id/u);
  });
  it("refuses an unknown key and a missing one", () => {
    expect(() => parseSettings(edit(["slack.newSwitch", true]))).toThrow(/slack\.newSwitch is not a known setting/u);
    expect(() => parseSettings(edit(["slack.viaChannel", undefined]))).toThrow(/slack\.viaChannel is missing/u);
  });
  it("refuses a value the stack would refuse", () => {
    expect(() => parseSettings(edit(["signIn.slack.teamId", "x1"]))).toThrow(/Slack team id/u);
    expect(() => parseSettings(edit(["slack.appPostedMessages", "maybe"]))).toThrow(/accept or ignore/u);
    expect(() => parseSettings(edit(["slack.threadTurnsPerMinute", 6.5]))).toThrow(/whole number/u);
  });
  it("refuses Slack sign-in on with no team id", () => expect(() => parseSettings(edit(["signIn.slack.teamId", ""]))).toThrow(/needed while Slack sign-in is on/u));
  it("a method switched off is written as off, not left out", () => {
    const off = parseSettings(edit(["signIn.company", null], ["signIn.github", null], ["signIn.slack.enabled", false]));
    const parameters = controlPlaneSettingsParameters("beta", off);
    expect([parameters.DeveloperSignInGithub, parameters.DeveloperSignInSlack, parameters.DeveloperOidcRequiredValues]).toEqual(["disabled", "disabled", "[]"]);
  });
});

// The ids below are invented markers: a report or an error that carried one would be a leak into public CI output.
const IDS = { OidcIssuer: "https://marker-pool.invalid/pool", OidcAudience: "marker-audience", DeveloperOidcIssuer: "https://marker-company.invalid/pool", DeveloperOidcClientId: "marker-company-client", DeveloperGithubClientId: "marker-github-client" };
const MARKERS = Object.values(IDS);
const liveFor = (env: SettingsEnvironment, change: Record<string, string | undefined> = {}): LiveParameters => ({ ...CONTROL_PLANE_RELEASE_PARAMETERS[env], ...controlPlaneSettingsParameters(env), ...IDS, ...change });
const NOW = 1_800_000_000_000;
const ID_ARGUMENT = /:(?:OidcIssuer|OidcAudience|DeveloperOidcIssuer|DeveloperOidcClientId|DeveloperGithubClientId)=/u;
const planFor = (env: SettingsEnvironment, live: LiveParameters | undefined, typed: Record<string, string> = {}, orchestratorLive: LiveParameters | undefined = orchestratorSettingsParameters(env)) =>
  planRelease({ env, controlPlaneStack: "AgentXControlPlane", orchestratorStack: "AgentXSlackOrchestrator", controlPlane: live, orchestrator: orchestratorLive, typed, nowMs: NOW });

describe("was/now lines", () => {
  const planned = { A: "1", B: "2" };
  it("say nothing for a value that is already right, and name was and now for one that is not", () => {
    expect(wasNowLines("S", planned, { A: "1", B: "2" })).toEqual([]);
    expect(wasNowLines("S", planned, { A: "1", B: "9" })).toEqual(['S B: was "9" now "2"']);
  });
  it("a parameter the deployed stack lacks is not set, and a stack that does not exist says so", () => {
    expect(wasNowLines("S", { A: "1" }, {})).toEqual(['S A: was "(not set)" now "1"']);
    expect(wasNowLines("S", { A: "1" }, undefined)).toEqual(['S A: was "(stack does not exist yet)" now "1"']);
  });
  it("an id is only ever set or not set, even when it changes", () => {
    expect(wasNowLines("S", { OidcIssuer: "https://new.invalid" }, { OidcIssuer: "https://old.invalid" })).toEqual(['S OidcIssuer: was "set" now "set, a different one"']);
    expect(wasNowLines("S", { DeveloperGithubClientId: "" }, { DeveloperGithubClientId: "marker" })).toEqual(['S DeveloperGithubClientId: was "set" now "not set"']);
    expect(wasNowLines("S", { DeveloperGithubClientId: "marker" }, { DeveloperGithubClientId: "" })).toEqual(['S DeveloperGithubClientId: was "not set" now "set"']);
  });
  it("liveParameters reads a described stack, and is undefined for no stack", () => {
    expect(liveParameters({ Parameters: [{ ParameterKey: "A", ParameterValue: "1" }, { ParameterKey: "B" }] })).toEqual({ A: "1", B: undefined });
    expect(liveParameters(undefined)).toBeUndefined();
  });
});

describe("the one report and the sign-in stop", () => {
  it("a live stack that already has today's values changes nothing, stops nothing and passes no id, for either environment", () => {
    for (const env of SETTINGS_ENVIRONMENTS) {
      const plan = planFor(env, liveFor(env));
      expect(plan.signInChanges, env).toEqual([]);
      expect(plan.report).toContain("AgentXControlPlane");
      expect(plan.report).toContain("AgentXSlackOrchestrator");
      expect(plan.report).toContain("none would change");
      expect(plan.report).toContain("nothing differs from the live stack");
      expect(plan.controlPlaneArguments.filter((a) => ID_ARGUMENT.test(a))).toEqual([]);
      expect(plan.controlPlaneArguments.some((a) => a.includes("Since"))).toBe(false);
      expect(() => assertSignInConfirmed(plan, false)).not.toThrow();
    }
  });

  it("is one report for the control plane settings and the orchestrator, in the order a release deploys them, and leaves the install parameters to their one source", () => {
    const live = liveFor("beta", { CoreAgentModel: "old-model", SlackViaChannel: "disabled" });
    const plan = planFor("beta", live, {}, { ...orchestratorSettingsParameters("beta"), ModelId: "old-orchestrator-model" });
    const lines = plan.report.split("\n");
    const at = (text: string): number => lines.findIndex((line) => line.includes(text));
    expect(at("AgentXControlPlane SlackViaChannel: was \"disabled\" now \"enabled\"")).toBeGreaterThan(-1);
    expect(at("AgentXControlPlane SlackViaChannel")).toBeLessThan(at("AgentXSlackOrchestrator ModelId: was \"old-orchestrator-model\""));
    expect(plan.report.match(/Release settings, was\/now/gu)).toHaveLength(1);
    // The install parameters are #2071's lines (parameterWasNowLines, also in the approval summary): not listed, so never contradicted or doubled here.
    expect(plan.report).not.toContain("CoreAgentModel: was");
    expect(plan.report).not.toContain("TestServiceImages: was");
    expect(plan.controlPlaneArguments.some((argument) => /:(?:CoreAgentModel|TestServiceImages)=/u.test(argument))).toBe(false);
  });

  it("a change that is not about sign-in (a Slack switch, the orchestrator) is reported and does not stop the release", () => {
    const plan = planFor("beta", liveFor("beta", { SlackViaChannel: "disabled", SlackThreadTurnsPerMinute: "9" }), {}, { ...orchestratorSettingsParameters("beta"), SlowTurnMinutes: "9" });
    expect(plan.signInChanges).toEqual([]);
    expect(plan.report).toContain("SlackViaChannel");
    expect(plan.report).toContain("SlowTurnMinutes");
    expect(() => assertSignInConfirmed(plan, false)).not.toThrow();
    expect(plan.controlPlaneArguments).toContain("AgentXControlPlane:SlackViaChannel=enabled");
    expect(plan.orchestratorArguments).toContain("AgentXSlackOrchestrator:SlowTurnMinutes=5");
  });

  it.each([
    ["AdminClaim", "other-claim"], ["AdminValues", '["someone-else"]'], ["SlackTeamId", "T0OTHER12"], ["DeveloperSignInSlack", "disabled"], ["DeveloperSignInGithub", "disabled"],
    ["DeveloperOidcDisplayName", "Other name"], ["DeveloperOidcRequiredClaim", "groups"], ["DeveloperOidcRequiredValues", '["x"]'],
  ])("a live %s that differs from the file stops the release with was/now, and --confirm-sign-in-change lets it go", (name, liveValue) => {
    const plan = planFor("production", liveFor("production", { [name]: liveValue }));
    expect(plan.signInChanges.some((line) => line.includes(`AgentXControlPlane ${name}: was`))).toBe(true);
    expect(plan.report).toContain("the release stops unless it is run with --confirm-sign-in-change");
    expect(() => assertSignInConfirmed(plan, false)).toThrow(new RegExp(`${name}: was`, "u"));
    expect(() => assertSignInConfirmed(plan, false)).toThrow(/nothing is deployed/u);
    expect(() => assertSignInConfirmed(plan, true)).not.toThrow();
    // The file's value is what the release writes once confirmed.
    expect(plan.controlPlaneArguments).toContain(`AgentXControlPlane:${name}=${controlPlaneSettingsParameters("production")[name]!}`);
  });

  it("an id typed into the release that differs from the stack stops it, shows set to a different one, and prints neither value", () => {
    for (const name of Object.keys(IDENTITY_SOURCES)) {
      const plan = planFor("beta", liveFor("beta"), { [name]: "https://typed-marker.invalid/other" });
      expect(plan.signInChanges, name).toEqual([`AgentXControlPlane ${name}: was "set" now "set, a different one"`]);
      expect(() => assertSignInConfirmed(plan, false), name).toThrow(/--confirm-sign-in-change/u);
      expect(plan.controlPlaneArguments).toContain(`AgentXControlPlane:${name}=https://typed-marker.invalid/other`);
      for (const text of [plan.report, plan.signInChanges.join("\n"), (() => { try { assertSignInConfirmed(plan, false); return ""; } catch (error) { return String(error); } })()]) {
        for (const marker of [...MARKERS, "typed-marker"]) expect(text, `${name} ${marker}`).not.toContain(marker);
      }
    }
  });

  it("an id typed that equals the stack's is no change and is not passed", () => {
    const plan = planFor("beta", liveFor("beta"), { ...IDS });
    expect(plan.signInChanges).toEqual([]);
    expect(plan.controlPlaneArguments.filter((a) => ID_ARGUMENT.test(a))).toEqual([]);
  });

  it("a method the file has on but the stack has off needs its id from the environment, and says which variable", () => {
    const live = liveFor("beta", { DeveloperGithubClientId: "", DeveloperSignInGithub: "disabled" });
    expect(() => planFor("beta", live)).toThrow(/DeveloperGithubClientId is on in the release data but the stack holds no value.*AGENTX_DEVELOPER_GITHUB_CLIENT_ID/u);
    const plan = planFor("beta", live, { DeveloperGithubClientId: "marker-new-client" });
    expect(plan.signInChanges.map((line) => line.replace(/^AgentXControlPlane /u, "").replace(/:.*/u, ""))).toEqual(["DeveloperGithubClientId", "DeveloperGithubSince", "DeveloperSignInGithub"]);
    expect(plan.controlPlaneArguments).toContain("AgentXControlPlane:DeveloperGithubClientId=marker-new-client");
    expect(plan.controlPlaneArguments).toContain(`AgentXControlPlane:DeveloperGithubSince=${String(NOW / 1000 - 60)}`);
    expect(plan.report).not.toContain("marker-new-client");
    expect(() => assertSignInConfirmed(plan, false)).toThrow();
  });

  it("a method the file has off but the stack has on is turned off with an empty id, and stops until confirmed", () => {
    const off = parseSettings(readFileSync(settingsPath("beta"), "utf8").replace(/"github": \{[^}]*\}/u, '"github": null'));
    const plan = planRelease({ env: "beta", settings: off, controlPlaneStack: "AgentXControlPlane", orchestratorStack: "AgentXSlackOrchestrator", controlPlane: liveFor("beta"), orchestrator: undefined, typed: {}, nowMs: NOW });
    expect(plan.signInChanges).toContain('AgentXControlPlane DeveloperGithubClientId: was "set" now "not set"');
    expect(plan.signInChanges).toContain('AgentXControlPlane DeveloperSignInGithub: was "enabled" now "disabled"');
    expect(plan.controlPlaneArguments).toContain("AgentXControlPlane:DeveloperGithubClientId=");
    expect(() => assertSignInConfirmed(plan, false)).toThrow(/DeveloperSignInGithub/u);
  });

  it("the admin claim and values typed into the release must equal release data, which is the one place they are written", () => {
    expect(() => planFor("beta", liveFor("beta"), { AdminClaim: "typed-claim" })).toThrow(/AdminClaim is typed into this release's environment \(AGENTX_ADMIN_CLAIM\)/u);
    expect(() => planFor("beta", liveFor("beta"), { AdminValues: '["typed"]' })).toThrow(/AdminValues is typed/u);
    expect(() => planFor("beta", liveFor("beta"), { AdminClaim: "cognito:groups", AdminValues: '["agentx-admin"]' })).not.toThrow();
  });

  it("a stack that does not exist yet is all sign-in change", () => {
    const plan = planFor("beta", undefined, { OidcIssuer: "https://marker.invalid", DeveloperOidcIssuer: "https://marker.invalid", DeveloperOidcClientId: "marker-c", DeveloperGithubClientId: "marker-g" });
    expect(plan.signInChanges.length).toBeGreaterThan(5);
    expect(() => assertSignInConfirmed(plan, false)).toThrow();
  });

  it("the typed values are read from the release's environment variables, an empty one counting as none", () => {
    expect(typedParametersFromEnvironment({ AGENTX_OIDC_ISSUER: "i", AGENTX_ADMIN_CLAIM: "c", AGENTX_DEVELOPER_OIDC_CLIENT_ID: "", AGENTX_DEVELOPER_GITHUB_CLIENT_ID: "g" })).toEqual({ OidcIssuer: "i", AdminClaim: "c", DeveloperGithubClientId: "g" });
  });
});

describe("the sign-in cutoff (FR-045)", () => {
  const on = { DeveloperSignInSlack: "enabled", DeveloperOidcIssuer: "marker", DeveloperSignInGithub: "enabled" };
  const now = 1_800_000_000;
  it("is set, a minute before now, for each method this release turns on", () => {
    expect(signInSinceParameters(on, { DeveloperSignInSlack: "disabled", DeveloperOidcIssuer: "", DeveloperSignInGithub: "disabled" }, now)).toEqual({
      DeveloperSignInSlackSince: String(now - 60), DeveloperOidcSince: String(now - 60), DeveloperGithubSince: String(now - 60),
    });
  });
  it("is left alone for a method that stays on, goes off, or stays off", () => {
    expect(signInSinceParameters(on, { DeveloperSignInSlack: "enabled", DeveloperOidcIssuer: "marker", DeveloperSignInGithub: "enabled" }, now)).toEqual({});
    const off = { DeveloperSignInSlack: "disabled", DeveloperOidcIssuer: "", DeveloperSignInGithub: "disabled" };
    expect(signInSinceParameters(off, on, now)).toEqual({});
    expect(signInSinceParameters(off, {}, now)).toEqual({});
  });
  it("a first deploy (no stack) counts as off to on", () => expect(Object.keys(signInSinceParameters(on, undefined, now))).toHaveLength(3));
  it("the plan carries the cutoff as an argument and as a sign-in change when Slack sign-in is turned on", () => {
    const plan = planFor("beta", liveFor("beta", { DeveloperSignInSlack: "disabled" }));
    expect(plan.controlPlaneArguments).toContain(`AgentXControlPlane:DeveloperSignInSlackSince=${String(NOW / 1000 - 60)}`);
    expect(plan.signInChanges.some((line) => line.includes("DeveloperSignInSlackSince"))).toBe(true);
  });
});

describe("typed parameters the plan now carries", () => {
  it("withoutParameters drops exactly the named ones", () => {
    const args = ["--parameters", "AgentXControlPlane:OidcIssuer=x", "--parameters", "AgentXControlPlane:GitHubAppId=12", "--parameters", "AgentXControlPlane:AdminClaim=y"];
    expect(withoutParameters(args, "AgentXControlPlane", ["OidcIssuer", "AdminClaim"])).toEqual(["--parameters", "AgentXControlPlane:GitHubAppId=12"]);
    expect(withoutParameters(args, "AgentXControlPlane", [])).toEqual(args);
  });
  it("the plan names every typed parameter it carries", () => {
    expect(planFor("beta", liveFor("beta")).suppliedNames.slice().sort()).toEqual(["AdminClaim", "AdminValues", ...Object.keys(IDENTITY_SOURCES)].sort());
  });
});

describe("parity covers them", () => {
  it("both environments render every settings key, and the real differences are on the allow-list with a reason", () => {
    const [beta, production] = [releaseDataFor("beta"), releaseDataFor("production")];
    for (const key of ["controlPlane.parameter.DeveloperSignInSlack", "controlPlane.parameter.DeveloperOidcIssuer", "controlPlane.parameter.DeveloperSignInGithub", "controlPlane.parameter.SlackViaChannel", "slackOrchestrator.parameter.ModelId", "linear.appSecretName", "slack.app.slashCommands", "signIn.github.secretName"]) {
      expect(Object.keys(beta), key).toContain(key);
      expect(Object.keys(production), key).toContain(key);
    }
    const result = checkParity(beta, production, loadAllowList());
    expect(result.allowed.map((d) => d.key)).toEqual(expect.arrayContaining(["slack.app.slashCommands", "controlPlane.context.agentxSigninEnvLabel"]));
    expect(result.failures).toEqual([]);
  });

  it("an id is rendered from the file's structure as set or not set, and a method that is on in one environment only fails", () => {
    const [beta, production] = [releaseDataFor("beta"), releaseDataFor("production")];
    for (const name of SETTINGS_IDENTITY_PARAMETERS) expect(beta[`controlPlane.parameter.${name}`], name).toBe("(set)");
    expect(checkParity(beta, { ...production, "controlPlane.parameter.DeveloperGithubClientId": "(not set)" }, loadAllowList()).failures.map((d) => d.key)).toEqual(["controlPlane.parameter.DeveloperGithubClientId"]);
    const off = parseSettings(readFileSync(settingsPath("production"), "utf8").replace(/"github": \{[^}]*\}/u, '"github": null'));
    const rendered = settingsForParity("production", off);
    expect(checkParity(beta, { ...production, ...rendered }, loadAllowList()).failures.map((d) => d.key)).toEqual(expect.arrayContaining(["controlPlane.parameter.DeveloperSignInGithub", "controlPlane.parameter.DeveloperGithubClientId", "signIn.github.secretName"]));
  });
});

describe("the release, end to end up to the first deploy", () => {
  beforeAll(async () => { await loadPublicApiUrlContracts(); });
  // The release cannot tell beta from production without a beta account (#2071): the invented one below differs from the account the tests release into.
  const originalBeta = process.env.BETA_ACCOUNT_ID;
  beforeAll(() => { process.env.BETA_ACCOUNT_ID = "222222222222"; });
  afterAll(() => { if (originalBeta === undefined) delete process.env.BETA_ACCOUNT_ID; else process.env.BETA_ACCOUNT_ID = originalBeta; });

  const stack = (live: LiveParameters): { Parameters: { ParameterKey: string; ParameterValue: string }[] } => ({ Parameters: Object.entries(live).map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue: ParameterValue ?? "" })) });
  /** A runner whose aws calls answer describe-stacks for the two stacks, and nothing else: any other call is a failure of the test. */
  const runnerFor = (live: LiveParameters, calls: string[][] = []): Runner => ({
    aws: (args: readonly string[]) => {
      calls.push([...args]);
      if (args[1] !== "describe-stacks") throw new Error(`unexpected aws call: ${args.join(" ")}`);
      const name = args[args.indexOf("--stack-name") + 1];
      const body = name === "AgentXControlPlane" ? stack(live) : stack(orchestratorSettingsParameters("production"));
      return { status: 0, stdout: JSON.stringify(body), stderr: "" };
    },
  }) as unknown as Runner;
  const options = (confirm: boolean): ProductionReleaseOptions => parseProductionReleaseArgs(confirm ? ["--confirm-sign-in-change"] : [], {});
  const capture = (): { restore: () => string } => {
    const written: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((text: string) => { written.push(String(text)); return true; });
    return { restore: () => { process.stdout.write = original; return written.join(""); } };
  };

  it("the confirmation flag is a release option, off unless given, and in the usage text", () => {
    expect(options(false).confirmSignInChange).toBe(false);
    expect(options(true).confirmSignInChange).toBe(true);
    expect(readFileSync("scripts/release-production.ts", "utf8")).toContain("--confirm-sign-in-change   Confirm that a sign-in setting");
  });

  it("with nothing different it prints the report for both stacks and returns the arguments, calling only describe-stacks", () => {
    const calls: string[][] = [];
    const out = capture();
    let plan: ReturnType<typeof planReleaseSettings> | undefined;
    let printed: string;
    try { plan = planReleaseSettings(runnerFor(liveFor("production"), calls), options(false), "111111111111"); } finally { printed = out.restore(); }
    expect(printed).toContain("Release settings, was/now for production");
    expect(printed).toContain("AgentXSlackOrchestrator");
    expect(plan?.orchestratorArguments.length).toBeGreaterThan(0);
    expect(calls.every((call) => call[1] === "describe-stacks")).toBe(true);
  });

  it("a sign-in difference stops it with was/now and without any id, unless --confirm-sign-in-change is given", () => {
    const live = liveFor("production", { AdminClaim: "someone-else", SlackTeamId: "T0OTHER12" });
    const out = capture();
    let message = "";
    let printed: string;
    try { planReleaseSettings(runnerFor(live), options(false), "111111111111"); } catch (error) { message = String(error); } finally { printed = out.restore(); }
    expect(message).toMatch(/AdminClaim: was "someone-else" now "cognito:groups"/u);
    expect(message).toMatch(/SlackTeamId: was "T0OTHER12"/u);
    expect(message).toContain("nothing is deployed");
    expect(printed).toContain("the release stops unless it is run with --confirm-sign-in-change");
    for (const marker of MARKERS) { expect(message).not.toContain(marker); expect(printed).not.toContain(marker); }
    const confirmed = capture();
    try { expect(planReleaseSettings(runnerFor(live), options(true), "111111111111").signInChanges).toHaveLength(2); } finally { confirmed.restore(); }
  });

  it("the install parameters have one source: the deploy prints parameterWasNowLines, the settings plan never does", () => {
    const source = readFileSync("scripts/release-production.ts", "utf8");
    const plan = source.slice(source.indexOf("export function planReleaseSettings("), source.indexOf("function deployControlPlane("));
    expect(plan).not.toContain("parameterWasNowLines");
    expect(source.match(/data\.parameterWasNowLines\(/gu)).toHaveLength(1);
  });

  it("the plan is made before the foundation or any stack is deployed, and the deploys use its arguments", () => {
    const source = readFileSync("scripts/release-production.ts", "utf8");
    const release = source.slice(source.indexOf("export async function releaseProduction("));
    expect(release.indexOf("planReleaseSettings(runner, options, identity.Account)")).toBeGreaterThan(-1);
    expect(release.indexOf("planReleaseSettings(runner")).toBeLessThan(release.indexOf("deployFoundation(runner, options)"));
    expect(release.indexOf("planReleaseSettings(runner")).toBeLessThan(release.indexOf("deployControlPlane(runner"));
    expect(source).toContain("...settings.controlPlaneArguments,");
    expect(source).toContain("...settings.orchestratorArguments,");
    expect(source).toContain("...data.withoutParameters(optionalControlPlaneParameters(), CONTROL_PLANE_STACK, settings.suppliedNames),");
  });

  // B1 (owner 2026-12-12): production's mirror repositories were empty and this release switches TestServiceImages to mirrored: the release must see the copies first.
  describe("the test-service mirror check", () => {
    const empty = (calls: string[][]): Runner => ({ aws: (args: readonly string[]) => { calls.push([...args]); return { status: 255, stdout: "", stderr: "ImageNotFoundException" }; } }) as unknown as Runner;
    const none = { Parameters: [{ ParameterKey: "TestServiceImages", ParameterValue: "none" }] };

    it("refuses a switch to mirrored while the copies are not in the registry, asking ECR only to read", async () => {
      const calls: string[][] = [];
      await expect(assertTestServiceMirror(empty(calls), options(false), "111111111111", none as never)).rejects.toThrow(/TestServiceImages would switch to mirrored[\s\S]*nothing was deployed[\s\S]*FAIL/u);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((call) => call[0] === "ecr" && (call[1] === "describe-images" || call[1] === "batch-get-image"))).toBe(true);
    });

    it("also refuses when the control plane does not exist yet (a first release)", async () => {
      await expect(assertTestServiceMirror(empty([]), options(false), "111111111111", undefined)).rejects.toThrow(/would switch to mirrored/u);
    });

    it("asks nothing when the control plane already runs mirrored", async () => {
      const calls: string[][] = [];
      await expect(assertTestServiceMirror(empty(calls), options(false), "111111111111", { Parameters: [{ ParameterKey: "TestServiceImages", ParameterValue: "mirrored" }] })).resolves.toBeUndefined();
      expect(calls).toEqual([]);
    });

    it("runs before the settings plan and before anything is deployed, and the runtime deploy carries the empty OpenRouter secret", () => {
      const source = readFileSync("scripts/release-production.ts", "utf8");
      const release = source.slice(source.indexOf("export async function releaseProduction("));
      const check = release.indexOf("await assertTestServiceMirror(runner, options, identity.Account");
      expect(check).toBeGreaterThan(-1);
      expect(check).toBeLessThan(release.indexOf("planReleaseSettings(runner"));
      expect(check).toBeLessThan(release.indexOf("deployFoundation(runner, options)"));
      expect(release).toContain("...runtimeData.runtimeParameterArguments(RUNTIME_STACK),");
    });
  });

  it("the command line the release logs never carries an id or a secret", () => {
    const line = formatCommand("npx", ["cdk", "deploy", "--parameters", "AgentXControlPlane:OidcIssuer=https://marker.invalid", "--parameters", "AgentXControlPlane:DeveloperOidcClientId=marker", "--parameters", "AgentXControlPlane:DeveloperGithubClientId=marker", "--parameters", "AgentXControlPlane:CallbackSigningKey=marker", "--parameters", "AgentXControlPlane:SlackTeamId=T0ABCDEFG"]);
    expect(line).not.toContain("marker");
    expect(line).toContain("AgentXControlPlane:OidcIssuer=<redacted>");
    expect(line).toContain("AgentXControlPlane:SlackTeamId=T0ABCDEFG");
  });
});

describe("npm run release:settings (read only)", () => {
  const stacks: Record<string, unknown> = {
    AgentXControlPlane: { Parameters: [{ ParameterKey: "DeveloperSignInSlack", ParameterValue: "disabled" }, { ParameterKey: "TestServiceImages", ParameterValue: "none" }, ...Object.entries(IDS).map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue }))] },
    AgentXSlackOrchestrator: { Parameters: [{ ParameterKey: "SlowTurnMinutes", ParameterValue: "5" }] },
  };
  const describe_ = (stackName: string) => stacks[stackName] as Parameters<typeof liveParameters>[0];

  it("prints the one report for both stacks from what it reads", () => {
    const text = wasNowReport("beta" satisfies SettingsEnvironment, describe_, 1_800_000_000_000, {});
    expect(text).toContain('AgentXControlPlane DeveloperSignInSlack: was "disabled" now "enabled"');
    expect(text).not.toContain("TestServiceImages: was");
    expect(text).toContain("AgentXSlackOrchestrator ModelId: was \"(not set)\" now \"us.anthropic.claude-sonnet-4-6\"");
  });

  it("exits 0 with the report, 2 for a missing or unknown environment or flag, and 1 when a stack cannot be read", () => {
    const out: string[] = [];
    expect(runWasNow(["--env", "production"], (t) => out.push(t), describe_)).toBe(0);
    expect(out.join("")).toContain("was/now for production (read only)");
    expect(runWasNow([], () => undefined, describe_)).toBe(2);
    expect(runWasNow(["--env", "staging"], () => undefined, describe_)).toBe(2);
    expect(runWasNow(["--env", "beta", "--apply"], () => undefined, describe_)).toBe(2);
    const failed: string[] = [];
    expect(runWasNow(["--env", "beta"], (t) => failed.push(t), () => { throw new Error("no access"); })).toBe(1);
    expect(failed.join("")).toContain("was/now: FAILED: no access");
  });

  it("only ever calls describe-stacks", () => {
    const source = readFileSync("scripts/release-data/was-now.ts", "utf8");
    expect(source.match(/"cloudformation", "([a-z-]+)"/gu)).toEqual(['"cloudformation", "describe-stacks"']);
    expect(source).not.toMatch(/secretsmanager|"(?:put|update|delete|create|deploy)[a-z-]*"/u);
  });
});
