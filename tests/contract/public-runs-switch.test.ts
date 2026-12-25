// PUBLIC-RUNS (the PublicRuns and RovaraPublicSignup switches as install rows): both default to off, and "off" is what a missing, empty, unreadable or unknown value means in every function that reads
// them. The broker gets PublicRuns from its packed AGENTX_SETTINGS (`pr`, read as ROVARA_PUBLIC_RUNS) and hands it to public-machines.ts as an argument; the dispatcher and the two session functions get the
// same variable whole; the sign-in function keeps ROVARA_PUBLIC_SIGNUP. Synth only: nothing here deploys.
import { execFileSync } from "node:child_process";
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { BROKER_SETTINGS, INSTALL_ROWS } from "@agentx/contracts";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { hydrateBrokerEnvironment } from "../../packages/broker/src/aws/broker-environment.js";
import { publicRunsOn } from "../../packages/broker/src/core/public-compute.js";
import { packedPiecesOf } from "../support/broker-environment-template.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Resource = { Type: string; Properties?: Record<string, unknown> & { Environment?: { Variables?: Record<string, unknown> } } };
type TemplateJson = { Parameters: Record<string, { Type: string; Default?: string; AllowedValues?: string[]; Description?: string }>; Resources: Record<string, Resource> };
const controlPlane = (context: Record<string, unknown>, stackName: string): TemplateJson => {
  const stack = buildAgentXApp(context).node.children.find((child): child is Stack => Stack.isStack(child) && child.stackName === stackName)!;
  return Template.fromStack(stack).toJSON() as TemplateJson;
};
const functionsOf = (template: TemplateJson, prefix: string) => Object.entries(template.Resources)
  .filter(([id, resource]) => resource.Type === "AWS::Lambda::Function" && new RegExp(`^${prefix}[0-9A-F]{8}$`, "u").test(id)).map(([, resource]) => resource);
const variablesOf = (fn: Resource): Record<string, unknown> => fn.Properties?.Environment?.Variables ?? {};
const row = (parameter: string) => INSTALL_ROWS.find((each) => each.install.part === "control-plane" && each.install.parameter === parameter)!;

describe("the two public switches are install rows that default to off", () => {
  it("both are two-valued choices, off by default, kept by no upgrade rule, and PublicRuns is packed as `pr`", () => {
    for (const name of ["PublicRuns", "RovaraPublicSignup"]) {
      expect(row(name), name).toMatchObject({ default: "off", type: { kind: "choice", values: ["off", "on"] }, install: { part: "control-plane", declaredIn: "both", class: "operator" } });
    }
    expect(row("PublicRuns").install.packed).toMatchObject({ key: "publicRuns", code: "pr", variable: "ROVARA_PUBLIC_RUNS" });
    expect(row("RovaraPublicSignup").install.packed).toBeUndefined();
    expect(BROKER_SETTINGS.publicRuns).toMatchObject({ code: "pr", variable: "ROVARA_PUBLIC_RUNS" });
  });
});

describe("only the exact value on is on", () => {
  it.each([[undefined], [""], ["off"], ["ON"], ["On"], ["true"], ["1"], [" on"], ["on "], ["unknown"]])("%j is off", (value) => {
    expect(publicRunsOn({ ROVARA_PUBLIC_RUNS: value })).toBe(false);
  });
  it("on is on, and an environment without the variable is off", () => {
    expect(publicRunsOn({ ROVARA_PUBLIC_RUNS: "on" })).toBe(true);
    expect(publicRunsOn({})).toBe(false);
  });
});

describe("the broker reads PublicRuns from its packed settings", () => {
  const hydrated = (settings: string | undefined) => {
    const env: Record<string, string | undefined> = settings === undefined ? {} : { AGENTX_SETTINGS: settings };
    hydrateBrokerEnvironment(env);
    return env;
  };
  it("pr=on turns it on, pr=off and an empty value leave it off", () => {
    expect(publicRunsOn(hydrated("pr=on"))).toBe(true);
    expect(publicRunsOn(hydrated("pr=off"))).toBe(false);
    expect(publicRunsOn(hydrated("pr="))).toBe(false);
    expect(publicRunsOn(hydrated("pr=unknown"))).toBe(false);
  });
  it("an old release's AGENTX_SETTINGS without the key, and an environment with none at all, leave it off", () => {
    expect(publicRunsOn(hydrated("bt=false,wo=app.example.com"))).toBe(false);
    expect(hydrated("bt=false").ROVARA_PUBLIC_RUNS).toBeUndefined();
    expect(publicRunsOn(hydrated(undefined))).toBe(false);
  });
});

describe.each([
  ["the legacy install", {}, "AgentXControlPlane"],
  ["a named environment", { agentxEnv: "staging" }, "agentx-staging-control-plane"],
] as Array<[string, Record<string, unknown>, string]>)("%s, template", (_name, context, stackName) => {
  let template: TemplateJson;
  beforeAll(() => { template = controlPlane(context, stackName); }, 300_000);

  it("declares both parameters under their names, off by default, with the rows' words", () => {
    expect(template.Parameters.PublicRuns).toStrictEqual({ Type: "String", Default: "off", AllowedValues: ["off", "on"], Description: row("PublicRuns").words });
    expect(template.Parameters.RovaraPublicSignup).toStrictEqual({ Type: "String", Default: "off", AllowedValues: ["off", "on"], Description: "Enable GitHub workspace creation only when the operator has also opened public signup" });
  });

  it("gives the broker the switch inside its packed settings only, and the other three functions the variable whole", () => {
    const [broker] = functionsOf(template, "Broker");
    expect(variablesOf(broker!)).not.toHaveProperty("ROVARA_PUBLIC_RUNS");
    expect(packedPiecesOf(variablesOf(broker!).AGENTX_SETTINGS).get("pr")).toStrictEqual({ Ref: "PublicRuns" });
    for (const prefix of ["Dispatcher", "SessionsSteps", "SessionsReaper"]) {
      const found = functionsOf(template, prefix);
      expect(found, prefix).toHaveLength(1);
      expect(variablesOf(found[0]!).ROVARA_PUBLIC_RUNS, prefix).toStrictEqual({ Ref: "PublicRuns" });
    }
  });

  it("gives the sign-in function the signup switch and no other function", () => {
    const withSignup = Object.values(template.Resources).filter((resource) => resource.Type === "AWS::Lambda::Function" && "ROVARA_PUBLIC_SIGNUP" in variablesOf(resource));
    if (stackName === "AgentXControlPlane") expect(withSignup).toHaveLength(1);
    for (const fn of withSignup) expect(variablesOf(fn).ROVARA_PUBLIC_SIGNUP).toStrictEqual({ Ref: "RovaraPublicSignup" });
  });
});

describe("every reader asks the one helper", () => {
  it("no source file reads ROVARA_PUBLIC_RUNS by name except the helper and the declarations", () => {
    const out = execFileSync("git", ["grep", "-ln", "ROVARA_PUBLIC_RUNS", "--", "packages", "infra/lib"], { cwd: new URL("../..", import.meta.url).pathname, encoding: "utf8" }).split("\n").filter(Boolean).sort();
    expect(out).toEqual(["infra/lib/control-plane.ts", "packages/broker/src/core/public-compute.ts", "packages/contracts/src/settings/install-rows.ts"]);
  });
});
