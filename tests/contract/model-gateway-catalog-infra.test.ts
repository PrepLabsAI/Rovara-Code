// The live model catalog in the gateway stack: the size limit that replaced the fixed 24 and 32, the price job's own grants for listing and probing, and the settings the process reads.
// Nothing is deployed: these read the synthesized template only.
import type { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { GATEWAY_ENV } from "../../packages/model-gateway/src/deploy.js";
import { ROVARA_AI_ALLOWED_PROVIDERS as PROCESS_PROVIDERS } from "../../packages/model-gateway/src/model-catalog-discovery.js";
import { parseRovaraAiModels, ROVARA_AI_MODELS_MAX as PROCESS_MAX, ROVARA_AI_MODELS_MAX_CEILING as PROCESS_CEILING, ROVARA_AI_US_CONVERSE_MODELS, ROVARA_AI_US_MODELS } from "../../packages/model-gateway/src/agent-ai.js";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { rovaraAiCatalogContext, rovaraAiContext } from "../../infra/lib/model-gateway-app.js";
import { MODEL_GATEWAY_CONTEXT_KEY, MODEL_GATEWAY_ENV, MODEL_GATEWAY_PRODUCT_CONTEXT_KEY, MODEL_GATEWAY_ROVARA_AI_CATALOG_CONTEXT_KEY, MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY, MODEL_GATEWAY_ROVARA_AI_MODELS_MAX_CONTEXT_KEY, MODEL_GATEWAY_CATALOG_OPENAI_SECRET_CONTEXT_KEY, MODEL_GATEWAY_CATALOG_PROBE_CAP_CONTEXT_KEY, ROVARA_AI_ALLOWED_PROVIDERS, ROVARA_AI_MODELS_MAX, ROVARA_AI_MODELS_MAX_CEILING, rovaraAiModelIds } from "../../infra/lib/model-gateway.js";

type Resource = { Type: string; Properties: Record<string, unknown> };
type Synth = { Resources: Record<string, Resource>; Outputs?: Record<string, unknown> };
type Statement = { Sid?: string; Effect: string; Action: string | string[]; Resource: unknown; Condition?: Record<string, unknown> };
const synth = (context: Record<string, string>): Synth => Template.fromStack(buildAgentXApp({ [MODEL_GATEWAY_CONTEXT_KEY]: "staging", agentxRegion: "us-west-2", ...context }).node.findChild("RovaraModelGateway") as Stack).toJSON() as Synth;
const productOn = { [MODEL_GATEWAY_PRODUCT_CONTEXT_KEY]: "on", [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: "on" };
const OPENAI_SECRET = "arn:aws:secretsmanager:us-west-2:111111111111:secret:rovara/catalog-openai-AbCdEf";
const roleOf = (t: Synth, prefix: string) => Object.keys(t.Resources).find((id) => id.startsWith(prefix) && t.Resources[id]!.Type === "AWS::IAM::Role")!;
const statementsOf = (t: Synth, rolePrefix: string): Statement[] => {
  const role = roleOf(t, rolePrefix);
  return Object.values(t.Resources).filter((r) => (r.Type === "AWS::IAM::Policy" || r.Type === "AWS::IAM::ManagedPolicy") && ((r.Properties.Roles ?? []) as Array<{ Ref: string }>).some((x) => x.Ref === role)).flatMap((r) => (r.Properties.PolicyDocument as { Statement: Statement[] }).Statement);
};
const taskEnv = (t: Synth, prefix: string): Record<string, unknown> => {
  const task = Object.entries(t.Resources).find(([id, r]) => r.Type === "AWS::ECS::TaskDefinition" && id.startsWith(prefix))![1];
  return Object.fromEntries((task.Properties.ContainerDefinitions as Array<{ Environment: Array<{ Name: string; Value: unknown }> }>)[0]!.Environment.map((e) => [e.Name, e.Value]));
};
const actions = (s: Statement) => [s.Action].flat();

describe("no fixed cap of 24 (or 32): one default, configurable, equal in the stack and the process", () => {
  it("the stack's limits equal the process's, and the built-in list (Ergo included) is far below them", () => {
    expect(ROVARA_AI_MODELS_MAX).toBe(PROCESS_MAX);
    expect(ROVARA_AI_MODELS_MAX_CEILING).toBe(PROCESS_CEILING);
    expect([...ROVARA_AI_ALLOWED_PROVIDERS].sort()).toEqual([...PROCESS_PROVIDERS].sort());
    expect(ROVARA_AI_MODELS_MAX).toBeGreaterThan(32);
    expect(rovaraAiModelIds(`${ROVARA_AI_US_MODELS},${ROVARA_AI_US_CONVERSE_MODELS}`, "us-west-2").length).toBeLessThan(ROVARA_AI_MODELS_MAX);
  });
  const list = (n: number) => Array.from({ length: n }, (_, i) => `qwen.m${String(i)}=qwen.m${String(i)}`).join(",");
  it("a list longer than the old caps synthesizes and is accepted by the process too; one past the default is refused by both", () => {
    expect(() => synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: list(40) })).not.toThrow();
    expect(parseRovaraAiModels(list(40), "us-west-2").size).toBe(40);
    expect(() => synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: list(ROVARA_AI_MODELS_MAX + 1) })).toThrow();
    expect(() => parseRovaraAiModels(list(ROVARA_AI_MODELS_MAX + 1), "us-west-2")).toThrow();
  });
  it("the limit is raised in the stack and handed to the process (GATEWAY_ROVARA_AI_MODELS_MAX), within the ceiling", () => {
    const t = synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: list(80), [MODEL_GATEWAY_ROVARA_AI_MODELS_MAX_CONTEXT_KEY]: "100" });
    expect(taskEnv(t, "ServeTask")[GATEWAY_ENV.rovaraAiModelsMax]).toBe("100");
    expect(MODEL_GATEWAY_ENV.rovaraAiModelsMax).toBe(GATEWAY_ENV.rovaraAiModelsMax);
    expect(() => synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_MODELS_MAX_CONTEXT_KEY]: String(ROVARA_AI_MODELS_MAX_CEILING + 1) })).toThrow();
    expect(() => synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_MODELS_MAX_CONTEXT_KEY]: "0" })).toThrow();
    expect(taskEnv(synth(productOn), "ServeTask")[GATEWAY_ENV.rovaraAiModelsMax]).toBeUndefined();
  });
  it("the size limit and the catalog never stand alone", () => {
    expect(() => rovaraAiContext(undefined, undefined, undefined, { modelsMax: 40 })).toThrow(/need/u);
    expect(() => rovaraAiContext(undefined, undefined, undefined, { catalog: {} })).toThrow(/need/u);
    expect(() => rovaraAiContext("a=us.anthropic.a", undefined, undefined, { modelsMax: 1.5 })).toThrow();
  });
});

describe("the catalog on the price job", () => {
  const withCatalog = synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CATALOG_CONTEXT_KEY]: "on" });
  it("absent: the price job has no Bedrock action, no catalog setting and no run-now output (the template as before)", () => {
    const without = synth(productOn);
    expect(statementsOf(without, "PriceFetchTaskRole").flatMap(actions).filter((a) => a.startsWith("bedrock:"))).toEqual([]);
    expect(taskEnv(without, "PriceFetchTask")[GATEWAY_ENV.catalogSources]).toBeUndefined();
    expect(Object.keys(without.Outputs ?? {}).filter((k) => k.startsWith("CatalogRunNow"))).toEqual([]);
  });
  it("on: the job may list Bedrock (read-only) and probe through the same patterns, and nothing else of Bedrock", () => {
    const grants = statementsOf(withCatalog, "PriceFetchTaskRole").filter((s) => actions(s).some((a) => a.startsWith("bedrock:")));
    const list = grants.find((s) => s.Sid === "CatalogListBedrock")!;
    expect([...actions(list)].sort()).toEqual(["bedrock:ListFoundationModels", "bedrock:ListInferenceProfiles"]);
    expect([list.Resource].flat()).toEqual(["*"]);
    const probes = grants.filter((s) => s.Sid?.startsWith("CatalogProbe"));
    expect(probes.map((s) => s.Sid).sort()).toEqual(["CatalogProbeModels", "CatalogProbeProfileModels", "CatalogProbeProfiles"]);
    for (const s of probes) expect([...actions(s)].sort()).toEqual(["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]);
    expect(grants).toHaveLength(4);
    // The probe grant is the serving grant's patterns: same resources, same condition.
    const serve = statementsOf(withCatalog, "ServeTaskRole").filter((s) => s.Sid?.startsWith("RovaraAi"));
    const byKind = (list: Statement[], prefix: string) => Object.fromEntries(list.map((s) => [s.Sid!.slice(prefix.length), [s.Resource, s.Condition]]));
    expect(byKind(probes, "CatalogProbe")).toEqual(byKind(serve, "RovaraAi"));
    expect(JSON.stringify(grants)).not.toMatch(/bedrock:\*|Create|Delete|Put|Update|Agent/u);
  });
  it("on: the serving role gains no list action and no secret, and the job's environment names the providers and the seeds", () => {
    expect(statementsOf(withCatalog, "ServeTaskRole").flatMap(actions).filter((a) => /^bedrock:(List|Get)/u.test(a))).toEqual([]);
    const env = taskEnv(withCatalog, "PriceFetchTask");
    expect(env[GATEWAY_ENV.catalogSources]).toBe("rovara");
    expect(env[GATEWAY_ENV.rovaraAiModels]).toBe(`${ROVARA_AI_US_MODELS},${ROVARA_AI_US_CONVERSE_MODELS}`);
    expect(Object.keys(MODEL_GATEWAY_ENV)).toEqual(expect.arrayContaining(["catalogSources", "catalogProbeDailyCapMicros", "catalogOpenAiKeySecret", "catalogAnthropicKeySecret", "rovaraAiModelsMax"]));
    for (const key of ["catalogSources", "catalogProbeDailyCapMicros", "catalogOpenAiKeySecret", "catalogAnthropicKeySecret", "rovaraAiModelsMax"] as const) expect(MODEL_GATEWAY_ENV[key]).toBe(GATEWAY_ENV[key]);
  });
  it("on: the operator's run-now task is described by outputs (cluster, task definition, network)", () => {
    expect(Object.keys(withCatalog.Outputs ?? {}).filter((k) => k.startsWith("CatalogRunNow")).sort()).toEqual(["CatalogRunNowCluster", "CatalogRunNowNetwork", "CatalogRunNowTaskDefinition"]);
  });
  it("a discovery key is one named secret, read by the job only, and adds its provider; a wildcard or another service is refused", () => {
    const t = synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CATALOG_CONTEXT_KEY]: "on", [MODEL_GATEWAY_CATALOG_OPENAI_SECRET_CONTEXT_KEY]: OPENAI_SECRET, [MODEL_GATEWAY_CATALOG_PROBE_CAP_CONTEXT_KEY]: "500000" });
    const read = statementsOf(t, "PriceFetchTaskRole").find((s) => s.Sid === "CatalogReadDiscoveryKeys")!;
    expect(read).toMatchObject({ Effect: "Allow", Action: "secretsmanager:GetSecretValue", Resource: OPENAI_SECRET });
    expect(statementsOf(t, "ServeTaskRole").some((s) => s.Sid === "CatalogReadDiscoveryKeys")).toBe(false);
    const env = taskEnv(t, "PriceFetchTask");
    expect(env[GATEWAY_ENV.catalogSources]).toBe("rovara,openai");
    expect(env[GATEWAY_ENV.catalogOpenAiKeySecret]).toBe(OPENAI_SECRET);
    expect(env[GATEWAY_ENV.catalogProbeDailyCapMicros]).toBe("500000");
    for (const bad of ["arn:aws:secretsmanager:us-west-2:111111111111:secret:*", "arn:aws:iam::111111111111:role/x", "x"]) {
      expect(() => synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CATALOG_CONTEXT_KEY]: "on", [MODEL_GATEWAY_CATALOG_OPENAI_SECRET_CONTEXT_KEY]: bad })).toThrow();
    }
    expect(() => synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CATALOG_CONTEXT_KEY]: "on", [MODEL_GATEWAY_CATALOG_PROBE_CAP_CONTEXT_KEY]: "0" })).toThrow();
  });
  it("the switch is exactly on or absent; its settings never stand without it", () => {
    expect(rovaraAiCatalogContext({ node: { tryGetContext: () => undefined } })).toEqual({});
    expect(() => rovaraAiCatalogContext({ node: { tryGetContext: (k: string) => (k === MODEL_GATEWAY_ROVARA_AI_CATALOG_CONTEXT_KEY ? "yes" : undefined) } })).toThrow(/"on" or absent/u);
  });
});
