// M5b (plan section 12): Slack, sign-in and Linear settings as release data. One file per environment, loaded strictly, written by the release with was/now printed first, covered by the parity check,
// and tied to the code that reads them (the stack parameters, the secret names, the Linear paths), so a file cannot name something the stacks do not have.
import { readFileSync } from "node:fs";
import type { App } from "aws-cdk-lib";
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { LINEAR_APP_SECRET_LEAF, LinearAppSettingsSchema } from "../../packages/broker/src/aws/linear-connections.js";
import { LINEAR_WEBHOOK_PATH } from "../../packages/broker/src/aws/linear-app-webhook.js";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { LINEAR_WEBHOOK_ROUTE } from "../../infra/lib/linear-webhook.js";
import { CONTROL_PLANE_RELEASE_PARAMETERS } from "../../scripts/release-data/control-plane.js";
import { checkParity, loadAllowList, releaseDataFor } from "../../scripts/release-data/parity.js";
import {
  SETTINGS_ENVIRONMENTS, SETTINGS_IDENTITY_PARAMETERS, controlPlaneSettingsParameters, liveParameters, loadSettings, orchestratorSettingsParameters, parseSettings, planControlPlaneSettings, planOrchestratorSettings,
  renderWasNow, settingsPath, signInSinceParameters, wasNowLines, withoutSuppliedParameters, type SettingsEnvironment,
} from "../../scripts/release-data/settings.js";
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
  it("load for both environments, and nothing in them is a secret value, an ARN or an account id", () => {
    for (const env of SETTINGS_ENVIRONMENTS) {
      expect(() => loadSettings(env), env).not.toThrow();
      const raw = readFileSync(settingsPath(env), "utf8");
      expect(raw).not.toMatch(/arn:aws/u);
      expect(raw).not.toMatch(/(?<![0-9])[0-9]{12}(?![0-9])/u);
    }
  });

  it("every control plane parameter they write is declared by the stack, and every value passes the stack's own rules", () => {
    for (const env of SETTINGS_ENVIRONMENTS) {
      for (const [name, value] of Object.entries(controlPlaneSettingsParameters(env))) {
        expect(controlPlane.Parameters, `${env} ${name}`).toHaveProperty(name);
        expect(refusals(name, value, controlPlane.Parameters[name]!), `${env} ${name}`).toEqual([]);
      }
    }
  });

  it("every orchestrator parameter they write is declared by the Slack stack, and every value passes its rules", () => {
    for (const env of SETTINGS_ENVIRONMENTS) {
      for (const [name, value] of Object.entries(orchestratorSettingsParameters(env))) {
        expect(orchestrator.Parameters, `${env} ${name}`).toHaveProperty(name);
        expect(refusals(name, value, orchestrator.Parameters[name]!), `${env} ${name}`).toEqual([]);
      }
    }
  });

  it("the settings and the install parameters (#2055) never write the same name", () => {
    for (const env of SETTINGS_ENVIRONMENTS) expect(Object.keys(controlPlaneSettingsParameters(env)).filter((name) => name in CONTROL_PLANE_RELEASE_PARAMETERS[env])).toEqual([]);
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
  it("refuses an unknown key and a missing one", () => {
    expect(() => parseSettings(edit(["slack.newSwitch", true]))).toThrow(/slack\.newSwitch is not a known setting/u);
    expect(() => parseSettings(edit(["slack.viaChannel", undefined]))).toThrow(/slack\.viaChannel is missing/u);
  });
  it("refuses a value the stack would refuse", () => {
    expect(() => parseSettings(edit(["signIn.slack.teamId", "x1"]))).toThrow(/Slack team id/u);
    expect(() => parseSettings(edit(["slack.appPostedMessages", "maybe"]))).toThrow(/accept or ignore/u);
    expect(() => parseSettings(edit(["slack.threadTurnsPerMinute", 6.5]))).toThrow(/whole number/u);
    expect(() => parseSettings(edit(["signIn.company.issuer", "http://insecure"]))).toThrow(/https/u);
  });
  it("refuses Slack sign-in on with no team id", () => expect(() => parseSettings(edit(["signIn.slack.teamId", ""]))).toThrow(/needed while Slack sign-in is on/u));
  it("a method switched off is written as off, not left out", () => {
    const off = parseSettings(edit(["signIn.company", null], ["signIn.github", null], ["signIn.slack.enabled", false]));
    const parameters = controlPlaneSettingsParameters("beta", off);
    expect([parameters.DeveloperOidcIssuer, parameters.DeveloperOidcClientId, parameters.DeveloperSignInGithub, parameters.DeveloperGithubClientId, parameters.DeveloperSignInSlack]).toEqual(["", "", "disabled", "", "disabled"]);
    expect(parameters.DeveloperOidcRequiredValues).toBe("[]");
  });
});

describe("was/now", () => {
  const planned = { A: "1", B: "2" };
  it("says nothing for a value that is already right, and names was and now for one that is not", () => {
    expect(wasNowLines("S", planned, { A: "1", B: "2" })).toEqual([]);
    expect(wasNowLines("S", planned, { A: "1", B: "9" })).toEqual(['S B: was "9" now "2"']);
  });
  it("a parameter the deployed stack lacks is was (not set), and a stack that does not exist says so", () => {
    expect(wasNowLines("S", { A: "1" }, {})).toEqual(['S A: was "(not set)" now "1"']);
    expect(wasNowLines("S", { A: "1" }, undefined)).toEqual(['S A: was "(stack does not exist yet)" now "1"']);
  });
  it("renders a count and the lines, or the sentence that nothing changes", () => {
    expect(renderWasNow("S", planned, { A: "1", B: "2" })).toBe("release settings: S: 2 settings, none would change\n");
    expect(renderWasNow("S", planned, { A: "0", B: "9" })).toBe('release settings: S: 2 of 2 settings would change\n  S A: was "0" now "1"\n  S B: was "9" now "2"\n');
  });
  it("liveParameters reads a described stack, and is undefined for no stack", () => {
    expect(liveParameters({ Parameters: [{ ParameterKey: "A", ParameterValue: "1" }, { ParameterKey: "B" }] })).toEqual({ A: "1", B: undefined });
    expect(liveParameters(undefined)).toBeUndefined();
  });
  it("a live stack that already has today's values changes nothing for the settings of either environment", () => {
    for (const env of SETTINGS_ENVIRONMENTS) {
      const live = { ...controlPlaneSettingsParameters(env), ...CONTROL_PLANE_RELEASE_PARAMETERS[env] };
      const plan = planControlPlaneSettings({ env, stack: "AgentXControlPlane", live, nowMs: 1_800_000_000_000, install: CONTROL_PLANE_RELEASE_PARAMETERS[env] });
      expect(plan.report, env).toContain("none would change");
      expect(plan.arguments.some((a) => a.includes("Since"))).toBe(false);
      expect(planOrchestratorSettings({ env, stack: "AgentXSlackOrchestrator", live: orchestratorSettingsParameters(env) }).report).toContain("none would change");
    }
  });
});

describe("the sign-in cutoff (FR-045)", () => {
  const on = { DeveloperSignInSlack: "enabled", DeveloperOidcIssuer: "https://x.example", DeveloperSignInGithub: "enabled" };
  const now = 1_800_000_000;
  it("is set, a minute before now, for each method this release turns on", () => {
    expect(signInSinceParameters(on, { DeveloperSignInSlack: "disabled", DeveloperOidcIssuer: "", DeveloperSignInGithub: "disabled" }, now)).toEqual({
      DeveloperSignInSlackSince: String(now - 60), DeveloperOidcSince: String(now - 60), DeveloperGithubSince: String(now - 60),
    });
  });
  it("is left alone for a method that stays on, goes off, or stays off", () => {
    expect(signInSinceParameters(on, { DeveloperSignInSlack: "enabled", DeveloperOidcIssuer: "https://x.example", DeveloperSignInGithub: "enabled" }, now)).toEqual({});
    expect(signInSinceParameters({ DeveloperSignInSlack: "disabled", DeveloperOidcIssuer: "", DeveloperSignInGithub: "disabled" }, { DeveloperSignInSlack: "enabled", DeveloperOidcIssuer: "https://x.example", DeveloperSignInGithub: "enabled" }, now)).toEqual({});
    expect(signInSinceParameters({ DeveloperSignInSlack: "disabled", DeveloperOidcIssuer: "", DeveloperSignInGithub: "disabled" }, {}, now)).toEqual({});
  });
  it("a first deploy (no stack) counts as off to on", () => expect(Object.keys(signInSinceParameters(on, undefined, now))).toHaveLength(3));
  it("the release's plan carries the cutoff as an argument and in the was/now text", () => {
    const live = { ...controlPlaneSettingsParameters("beta"), DeveloperSignInSlack: "disabled" };
    const plan = planControlPlaneSettings({ env: "beta", stack: "AgentXControlPlane", live, nowMs: now * 1000, install: {} });
    expect(plan.arguments).toContain(`AgentXControlPlane:DeveloperSignInSlackSince=${String(now - 60)}`);
    expect(plan.report).toContain('DeveloperSignInSlack: was "disabled" now "enabled"');
  });
});

describe("a value typed into the release's environment", () => {
  const supplied = { OidcIssuer: "https://pool.example", AdminClaim: "groups" };
  it("is dropped when it equals release data, kept when release data does not write it, and refused when it differs", () => {
    const args = ["--parameters", "AgentXControlPlane:OidcIssuer=https://pool.example", "--parameters", "AgentXControlPlane:GitHubAppId=12"];
    expect(withoutSuppliedParameters(args, "AgentXControlPlane", supplied)).toEqual(["--parameters", "AgentXControlPlane:GitHubAppId=12"]);
    expect(() => withoutSuppliedParameters(["--parameters", "AgentXControlPlane:AdminClaim=other"], "AgentXControlPlane", supplied)).toThrow(/AdminClaim is typed into this release's environment/u);
  });
});

describe("parity covers them", () => {
  it("both environments render every settings key, and the two real differences are on the allow-list with a reason", () => {
    const [beta, production] = [releaseDataFor("beta"), releaseDataFor("production")];
    for (const prefix of ["controlPlane.parameter.DeveloperSignInSlack", "controlPlane.parameter.DeveloperOidcIssuer", "controlPlane.parameter.DeveloperSignInGithub", "controlPlane.parameter.SlackViaChannel", "slackOrchestrator.parameter.ModelId", "linear.appSecretName", "slack.app.slashCommands", "signIn.github.secretName"]) {
      expect(Object.keys(beta), prefix).toContain(prefix);
      expect(Object.keys(production), prefix).toContain(prefix);
    }
    const result = checkParity(beta, production, loadAllowList());
    expect(result.allowed.map((d) => d.key)).toEqual(expect.arrayContaining(["slack.app.slashCommands", "slackOrchestrator.parameter.GateClassifierModelId"]));
    expect(result.failures).toEqual([]);
  });

  it("an identity value is compared as set or not set, so two different pools are not a difference but a missing one is", () => {
    const [beta, production] = [releaseDataFor("beta"), releaseDataFor("production")];
    for (const name of SETTINGS_IDENTITY_PARAMETERS) expect(beta[`controlPlane.parameter.${name}`], name).toBe("(set)");
    expect(checkParity(beta, { ...production, "controlPlane.parameter.DeveloperGithubClientId": "(not set)" }, loadAllowList()).failures.map((d) => d.key)).toEqual(["controlPlane.parameter.DeveloperGithubClientId"]);
  });

  it("a sign-in method on in one environment and off in the other fails parity", () => {
    const [beta, production] = [releaseDataFor("beta"), releaseDataFor("production")];
    const result = checkParity(beta, { ...production, "controlPlane.parameter.DeveloperSignInGithub": "disabled" }, loadAllowList());
    expect(result.failures).toEqual([{ key: "controlPlane.parameter.DeveloperSignInGithub", beta: "enabled", production: "disabled" }]);
  });

  it("the identity names are real parameters the settings write", () => {
    const written = Object.keys(controlPlaneSettingsParameters("beta"));
    for (const name of SETTINGS_IDENTITY_PARAMETERS) expect(written).toContain(name);
  });
});

describe("the release writes them", () => {
  const source = readFileSync("scripts/release-production.ts", "utf8");
  const bodyOf = (start: string): string => { const from = source.slice(source.indexOf(start)); return from.slice(0, from.indexOf("\n}\n")); };

  it("the control plane deploy prints was/now first, writes the settings, and drops environment values release data now writes", () => {
    const body = bodyOf("function deployControlPlane(");
    expect(body).toContain("data.controlPlaneSettingsPlan(environment, CONTROL_PLANE_STACK,");
    expect(body).toContain("process.stdout.write(`\\n${settings.report}`);");
    expect(body).toContain("...settings.arguments,");
    expect(body).toContain("...data.environmentParametersWithoutSettings(optionalControlPlaneParameters(), environment, CONTROL_PLANE_STACK),");
    expect(body.indexOf("settings.report")).toBeLessThan(body.indexOf('runner.run("npx"'));
  });

  it("the Slack orchestrator deploy does the same for its own settings", () => {
    const body = bodyOf("async function releaseSlackOrchestrator(");
    expect(body).toContain("data.orchestratorSettingsPlan(");
    expect(body).toContain("...settings.arguments,");
    expect(body.indexOf("settings.report")).toBeLessThan(body.indexOf('runner.run("npx"'));
  });
});

describe("npm run release:settings (read only)", () => {
  const stacks: Record<string, unknown> = {
    AgentXControlPlane: { Parameters: [{ ParameterKey: "DeveloperSignInSlack", ParameterValue: "disabled" }, { ParameterKey: "TestServiceImages", ParameterValue: "none" }] },
    AgentXSlackOrchestrator: { Parameters: [{ ParameterKey: "SlowTurnMinutes", ParameterValue: "5" }] },
  };
  const describe_ = (stack: string) => stacks[stack] as Parameters<typeof liveParameters>[0];

  it("prints was/now for both stacks from what it reads", () => {
    const text = wasNowReport("beta" satisfies SettingsEnvironment, describe_, 1_800_000_000_000);
    expect(text).toContain('AgentXControlPlane DeveloperSignInSlack: was "disabled" now "enabled"');
    expect(text).toContain('AgentXControlPlane TestServiceImages: was "none" now "mirrored"');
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
