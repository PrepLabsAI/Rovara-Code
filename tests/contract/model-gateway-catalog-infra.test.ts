// The live model catalog in the gateway stack: the size limit that replaced the fixed 24 and 32, the price job's own grants for listing and probing, and the settings the process reads.
// Nothing is deployed: these read the synthesized template only.
import { App, type Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it, vi } from "vitest";
import { GATEWAY_ENV } from "../../packages/model-gateway/src/deploy.js";
import { offeredModelsFor, parseDisabledAgentModels } from "../../packages/model-gateway/src/offered-models.js";
import { ROVARA_AI_ALLOWED_PROVIDERS as PROCESS_PROVIDERS } from "../../packages/model-gateway/src/model-catalog-discovery.js";
import { parseRovaraAiModels, ROVARA_AI_MODELS_MAX as PROCESS_MAX, ROVARA_AI_MODELS_MAX_CEILING as PROCESS_CEILING, ROVARA_AI_US_CONVERSE_MODELS, ROVARA_AI_US_MODELS } from "../../packages/model-gateway/src/agent-ai.js";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { ROVARA_AI_PROVIDER_ACCESS as PROCESS_ACCESS } from "../../packages/model-gateway/src/model-catalog-discovery.js";
import { rovaraAiContext } from "../../infra/lib/model-gateway-app.js";
import { MODEL_GATEWAY_ROVARA_AI, MODEL_GATEWAY_ROVARA_AI_DISABLED, modelGatewayCdkContext } from "../../scripts/model-gateway-release/context.js";
import { CloudModelGatewayStack, MODEL_GATEWAY_CONTEXT_KEY, MODEL_GATEWAY_ENV, MODEL_GATEWAY_PRODUCT_CONTEXT_KEY, MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY, MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY, ModelGatewayImagesStack, CATALOG_KEY_PROVIDERS, catalogKeySecretName, ROVARA_AI_ALLOWED_PROVIDERS, ROVARA_AI_MODELS_ENV_MAX_BYTES, ROVARA_AI_MODELS_MAX, ROVARA_AI_MODELS_MAX_CEILING, ROVARA_AI_PROVIDER_ACCESS, rovaraAiModelIds, type RovaraAiProps } from "../../infra/lib/model-gateway.js";

type Resource = { Type: string; Properties: Record<string, unknown> };
type Synth = { Resources: Record<string, Resource>; Outputs?: Record<string, unknown> };
type Statement = { Sid?: string; Effect: string; Action: string | string[]; Resource: unknown; Condition?: Record<string, unknown> };
const synth = (context: Record<string, string>): Synth => Template.fromStack(buildAgentXApp({ [MODEL_GATEWAY_CONTEXT_KEY]: "staging", agentxRegion: "us-west-2", ...context }).node.findChild("RovaraModelGateway") as Stack).toJSON() as Synth;
const productOn = { [MODEL_GATEWAY_PRODUCT_CONTEXT_KEY]: "on", [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: "on" };
/** The one context value that turns the catalog on: the built-in lists plus the catalog (no other context key exists for it). */
const catalogOn = { [MODEL_GATEWAY_PRODUCT_CONTEXT_KEY]: "on", [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: "catalog" };
/** The stack built straight from its properties (the catalog's size limit, discovery keys and probe cap are properties with defaults, not context keys). */
const synthProps = (rovaraAi: RovaraAiProps): Synth => {
  const app = new App();
  const images = new ModelGatewayImagesStack(app, "RovaraModelGatewayImages", { env: { region: "us-west-2", account: "111111111111" }, environmentName: "staging" });
  const stack = new CloudModelGatewayStack(app, "RovaraModelGateway", { env: { region: "us-west-2", account: "111111111111" }, environmentName: "staging", repository: images.repository, productAi: true, rovaraAi });
  return Template.fromStack(stack).toJSON() as Synth;
};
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
    expect(ROVARA_AI_PROVIDER_ACCESS).toEqual(PROCESS_ACCESS);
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
    const t = synthProps({ models: list(80), modelsMax: 100 });
    expect(taskEnv(t, "ServeTask")[GATEWAY_ENV.rovaraAiModelsMax]).toBe("100");
    expect(MODEL_GATEWAY_ENV.rovaraAiModelsMax).toBe(GATEWAY_ENV.rovaraAiModelsMax);
    expect(() => synthProps({ models: "on", modelsMax: ROVARA_AI_MODELS_MAX_CEILING + 1 })).toThrow();
    expect(() => synthProps({ models: "on", modelsMax: 0 })).toThrow();
    expect(taskEnv(synth(productOn), "ServeTask")[GATEWAY_ENV.rovaraAiModelsMax]).toBeUndefined();
  });
  // The ceiling of 512 must fit what the platform holds. ECS takes a task definition of at most 64 KiB in all (the allow-list variable shares it with the other settings), so a synth stops a list over
  // ROVARA_AI_MODELS_ENV_MAX_BYTES; there is no SSM parameter or other store for the list. 512 pairs at the length of the built-in ones pass and the whole task definition stays under the 64 KiB; 512 of
  // the longest names the pair rule allows would not fit and are refused at synth with a plain message (not at the deploy).
  it("at the ceiling (512) a list of the built-in names' length fits the task definition; one at the longest names is refused at synth", () => {
    // The longest built-in pair is `qwen.qwen3-coder-480b-a35b-v1:0` twice (63 bytes); 512 of that length.
    const atLength = Array.from({ length: ROVARA_AI_MODELS_MAX_CEILING }, (_, i) => { const id = `qwen.${"m".repeat(18)}${String(i).padStart(3, "0")}-v1:0`; return `${id}=${id}`; });
    const list512 = atLength.join(",");
    expect(Buffer.byteLength(list512)).toBeLessThan(ROVARA_AI_MODELS_ENV_MAX_BYTES);
    const t = synthProps({ models: list512, modelsMax: ROVARA_AI_MODELS_MAX_CEILING });
    const task = Object.entries(t.Resources).find(([id, r]) => r.Type === "AWS::ECS::TaskDefinition" && id.startsWith("ServeTask"))![1];
    expect(JSON.stringify(task.Properties).length).toBeLessThan(64 * 1024);
    expect(taskEnv(t, "ServeTask")[GATEWAY_ENV.rovaraAiModels]).toBe(list512);
    const longest = Array.from({ length: ROVARA_AI_MODELS_MAX_CEILING }, (_, i) => { const id = `qwen.${String(i).padStart(3, "0")}${"x".repeat(90)}`; return `${"n".repeat(100)}${String(i).padStart(3, "0")}=${id}`; }).join(",");
    expect(Buffer.byteLength(longest)).toBeGreaterThan(ROVARA_AI_MODELS_ENV_MAX_BYTES);
    expect(() => synthProps({ models: longest, modelsMax: ROVARA_AI_MODELS_MAX_CEILING })).toThrow(/bytes/u);
  });
  it("the exempt and disabled lists never stand alone, and `catalog` is the built-in lists with the catalog (one context value, no other key)", () => {
    expect(() => rovaraAiContext(undefined, "org_x")).toThrow(/needs/u);
    expect(() => rovaraAiContext(undefined, undefined, "claude-opus-5-5")).toThrow(/needs/u);
    expect(rovaraAiContext("catalog", undefined)).toEqual({ rovaraAi: { models: "on", catalog: {} } });
    expect(rovaraAiContext("on", undefined)).toEqual({ rovaraAi: { models: "on" } });
  });
});

describe("the catalog on the price job", () => {
  const withCatalog = synth(catalogOn);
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
    // What this account may call: one model's availability, read-only, no resource scope (the quota list is a Service Quotas action, checked below).
    const access = grants.find((s) => s.Sid === "CatalogReadAccess")!;
    expect([...actions(access)].sort()).toEqual(["bedrock:GetFoundationModelAvailability", "servicequotas:ListServiceQuotas"]);
    expect([access.Resource].flat()).toEqual(["*"]);
    expect(grants).toHaveLength(5);
    // The probe grant is the serving grant's patterns: same resources, same condition.
    const serve = statementsOf(withCatalog, "ServeTaskRole").filter((s) => s.Sid?.startsWith("RovaraAi"));
    const byKind = (list: Statement[], prefix: string) => Object.fromEntries(list.map((s) => [s.Sid!.slice(prefix.length), [s.Resource, s.Condition]]));
    expect(byKind(probes, "CatalogProbe")).toEqual(byKind(serve, "RovaraAi"));
    expect(JSON.stringify(grants)).not.toMatch(/bedrock:\*|Create|Delete|Put|Update|Agent/u);
  });
  // A role's effective permissions are its own policy AND its permissions boundary. Beta's price job asked for the Bedrock lists in its own policy, the boundary had no row for them, and every
  // discovery was refused (2026-12-06), so every action the job's role is granted must also be allowed by the boundary the role carries.
  it("on: every Bedrock action the price job's role is granted is also allowed by the permissions boundary it carries (a grant the boundary does not allow does nothing)", () => {
    const boundary = (withCatalog.Resources.RoleBoundary!.Properties.PolicyDocument as { Statement: Statement[] }).Statement.filter((s) => s.Effect === "Allow");
    const role = withCatalog.Resources[roleOf(withCatalog, "PriceFetchTaskRole")]!;
    expect(role.Properties.PermissionsBoundary).toEqual({ Ref: "RoleBoundary" });
    const allowedByBoundary = (action: string): boolean => boundary.some((b) => actions(b).some((a) => new RegExp(`^${a.replace(/\*/gu, ".*")}$`, "u").test(action)));
    const granted = statementsOf(withCatalog, "PriceFetchTaskRole").filter((s) => s.Effect === "Allow").flatMap(actions).filter((a) => a.startsWith("bedrock:") || a === "servicequotas:ListServiceQuotas");
    expect([...new Set(granted)].sort()).toEqual(["bedrock:GetFoundationModelAvailability", "bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream", "bedrock:ListFoundationModels", "bedrock:ListInferenceProfiles", "servicequotas:ListServiceQuotas"]);
    expect(granted.filter((a) => !allowedByBoundary(a))).toEqual([]);
    // The boundary row is the same two read-only lists and nothing wider.
    const row = boundary.find((b) => b.Sid === "CatalogListBedrock")!;
    expect([...actions(row)].sort()).toEqual(["bedrock:ListFoundationModels", "bedrock:ListInferenceProfiles"]);
    expect([row.Resource].flat()).toEqual(["*"]);
    const accessRow = boundary.find((b) => b.Sid === "CatalogReadAccess")!;
    expect([...actions(accessRow)].sort()).toEqual(["bedrock:GetFoundationModelAvailability", "servicequotas:ListServiceQuotas"]);
    expect([accessRow.Resource].flat()).toEqual(["*"]);
  });
  it("on: the serving role gains no list action and no secret, and the job's environment names the providers and the seeds", () => {
    expect(statementsOf(withCatalog, "ServeTaskRole").flatMap(actions).filter((a) => /^bedrock:(List|Get)/u.test(a))).toEqual([]);
    const env = taskEnv(withCatalog, "PriceFetchTask");
    // Every provider is always listed: one with no discovery key is skipped and reported in the daily line, never left out of the settings (OpenRouter's list is public and needs none).
    expect(env[GATEWAY_ENV.catalogSources]).toBe("rovara,openai,anthropic,openrouter");
    expect(env[GATEWAY_ENV.catalogOpenRouterKeySecret]).toBe("rovara-cloud/staging/catalog/openrouter-key");
    expect(env[GATEWAY_ENV.rovaraAiModels]).toBe(`${ROVARA_AI_US_MODELS},${ROVARA_AI_US_CONVERSE_MODELS}`);
    expect(Object.keys(MODEL_GATEWAY_ENV)).toEqual(expect.arrayContaining(["catalogSources", "catalogProbeDailyCapMicros", "catalogOpenAiKeySecret", "catalogAnthropicKeySecret", "catalogOpenRouterKeySecret", "rovaraAiModelsMax"]));
    for (const key of ["catalogSources", "catalogProbeDailyCapMicros", "catalogOpenAiKeySecret", "catalogAnthropicKeySecret", "catalogOpenRouterKeySecret", "rovaraAiModelsMax"] as const) expect(MODEL_GATEWAY_ENV[key]).toBe(GATEWAY_ENV[key]);
  });
  it("on: the operator's run-now task is described by outputs (cluster, task definition, network)", () => {
    expect(Object.keys(withCatalog.Outputs ?? {}).filter((k) => k.startsWith("CatalogRunNow")).sort()).toEqual(["CatalogRunNowCluster", "CatalogRunNowNetwork", "CatalogRunNowTaskDefinition"]);
  });
  it("the probe cap is a whole number of micro-dollars from 1 to 100,000,000", () => {
    expect(taskEnv(synthProps({ models: "on", catalog: { probeDailyCapMicros: 500_000 } }), "PriceFetchTask")[GATEWAY_ENV.catalogProbeDailyCapMicros]).toBe("500000");
    expect(() => synthProps({ models: "on", catalog: { probeDailyCapMicros: 0 } })).toThrow();
  });
  it("the catalog is on only for `catalog`: `on` alone keeps the template as before", () => {
    expect(taskEnv(synth(productOn), "PriceFetchTask")[GATEWAY_ENV.catalogSources]).toBeUndefined();
    expect(taskEnv(withCatalog, "PriceFetchTask")[GATEWAY_ENV.catalogSources]).toBe("rovara,openai,anthropic,openrouter");
  });
});

// Each provider gets exactly the ways it needs, no wider: a profile-only provider has no in-Region model grant, a direct-only provider has no profile grant. The statements are the same for the serving
// role and the probe job (a probe can reach nothing the serving role cannot).
describe("per-provider IAM patterns grant only the way each provider is reached", () => {
  const t = synth(catalogOn);
  const grant = (sid: string) => statementsOf(t, "ServeTaskRole").find((s) => s.Sid === sid)!;
  // Resources are CloudFormation joins; the ARN text is what the join renders to.
  const flat = (s: Statement) => [s.Resource].flat().map((r) => JSON.stringify(r));
  it("profile grants name only the profile providers; the in-Region model grant names only the direct providers", () => {
    const viaProfile = ROVARA_AI_ALLOWED_PROVIDERS.filter((p) => ROVARA_AI_PROVIDER_ACCESS[p]!.includes("profile"));
    const direct = ROVARA_AI_ALLOWED_PROVIDERS.filter((p) => ROVARA_AI_PROVIDER_ACCESS[p]!.includes("direct"));
    expect(viaProfile.sort()).toEqual(["amazon", "anthropic", "moonshotai", "openai", "xai", "zai"]);
    expect(direct.sort()).toEqual(["deepseek", "minimax", "mistral", "moonshot", "moonshotai", "openai", "qwen", "zai"]);
    const tail = (arn: string, marker: string) => /"([^"]*)"\]\]/u.exec(arn)![1]!.split(marker)[1];
    expect(flat(grant("RovaraAiProfiles")).map((arn) => tail(arn, "inference-profile/"))).toEqual(viaProfile.map((p) => `us.${p}.*`));
    expect(flat(grant("RovaraAiModels")).map((arn) => tail(arn, "foundation-model/"))).toEqual(direct.map((p) => `${p}.*`));
    expect(flat(grant("RovaraAiModels")).every((arn) => arn.includes(":bedrock:us-west-2::"))).toBe(true);
    expect(flat(grant("RovaraAiModels")).some((arn) => /foundation-model\/(anthropic|amazon)\./u.test(arn))).toBe(false);
    expect(flat(grant("RovaraAiProfiles")).some((arn) => /inference-profile\/us\.(qwen|mistral|deepseek|minimax|moonshot)\./u.test(arn))).toBe(false);
  });
  it("the profile-model grant is only through the named profiles, in the profile's Regions, and never a wildcard provider, action or Region", () => {
    const s = grant("RovaraAiProfileModels");
    // Eighteen pattern ARNs (six providers x three default Regions) and the one Region Ergo's route adds, for that model alone (ROVARA_AI_PROFILE_ROUTES).
    expect(flat(s).filter((arn) => !/:bedrock:us-west-1::foundation-model\/amazon\.ergo-1\.0"\]\]/u.test(arn)).every((arn) => /:bedrock:(us-east-1|us-east-2|us-west-2)::foundation-model\/(amazon|anthropic|moonshotai|openai|xai|zai)\.\*"\]\]/u.test(arn))).toBe(true);
    expect(flat(s)).toHaveLength(19);
    expect(JSON.stringify(s.Condition)).toContain("bedrock:InferenceProfileArn");
    expect(JSON.stringify(statementsOf(t, "ServeTaskRole").filter((x) => x.Sid?.startsWith("RovaraAi")))).not.toMatch(/bedrock:\*|"\*"|foundation-model\/\*/u);
  });
  it("a list naming a provider the way it is not reached is refused at synth", () => {
    expect(() => synthProps({ models: "us.qwen.m1-v1:0=us.qwen.m1-v1:0" })).toThrow(/ROVARA_AI_PROVIDER_ACCESS/u);
    expect(() => synthProps({ models: "amazon.nova-pro-v1:0=amazon.nova-pro-v1:0" })).toThrow(/ROVARA_AI_PROVIDER_ACCESS/u);
    expect(() => synthProps({ models: "us.amazon.nova-pro-v1:0=us.amazon.nova-pro-v1:0" })).not.toThrow();
  });
});

// The release pipeline's own context: every environment runs the catalog, with no per-environment difference (owner pick 4, 2026-12-11; production's release transition stays its own gate).
describe("the release pipeline turns the catalog on for every environment, the same", () => {
  const pipelineSynth = (env: "beta" | "production"): Synth => Template.fromStack(buildAgentXApp(modelGatewayCdkContext(env, "us-east-1", "a".repeat(40))).node.findChild("RovaraModelGateway") as Stack).toJSON() as Synth;
  it("the context is `catalog` for beta and for production: one value, no per-environment table", () => {
    expect(MODEL_GATEWAY_ROVARA_AI).toBe("catalog");
    expect(modelGatewayCdkContext("beta", "us-east-1", "a".repeat(40))[MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]).toBe("catalog");
    expect(modelGatewayCdkContext("production", "us-east-1", "a".repeat(40))[MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]).toBe("catalog");
    const { rovaraModelGateway: _beta, agentxRegion: _r1, ...betaRest } = modelGatewayCdkContext("beta", "us-east-1", "a".repeat(40)); // eslint-disable-line @typescript-eslint/no-unused-vars -- compared below
    const { rovaraModelGateway: _prod, agentxRegion: _r2, ...prodRest } = modelGatewayCdkContext("production", "us-east-1", "a".repeat(40)); // eslint-disable-line @typescript-eslint/no-unused-vars -- compared below
    // The only per-environment words are the AI source kinds (company-owned Bedrock on beta), which this change does not touch; every model setting is equal.
    for (const key of Object.keys(betaRest).filter((k) => /Rovara(?:Ai|AiDisabled)$/u.test(k) || k === "rovaraModelGatewayOfferedPrices")) expect(prodRest[key], key).toBe(betaRest[key]);
  });
  const GPT_HELD = "us.openai.gpt-6.1-terra,us.openai.gpt-6.2-sol,us.openai.gpt-6-luna";
  const BETA_HELD = `claude-fable-5-2,${GPT_HELD}`;
  const PROD_HELD = BETA_HELD;
  it("beta holds back Claude Fable 5.2 and the three GPT-6 Bedrock models; production holds back the same models as beta (Claude Opus 5.5 and Sonnet 5.5 are offered there since the owner go of 2026-12-10), written out (no typed default in the gateway)", () => {
    expect(MODEL_GATEWAY_ROVARA_AI_DISABLED).toBe(BETA_HELD);
    expect(BETA_HELD).toBe(PROD_HELD);
    for (const id of ["claude-sonnet-5-5", "claude-opus-5-5"]) expect(MODEL_GATEWAY_ROVARA_AI_DISABLED?.split(",")).not.toContain(id);
    expect(MODEL_GATEWAY_ROVARA_AI_DISABLED?.split(",")).toContain("claude-fable-5-2");
    expect(modelGatewayCdkContext("beta", "us-east-1", "a".repeat(40))[MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY]).toBe(BETA_HELD);
    expect(modelGatewayCdkContext("production", "us-east-1", "a".repeat(40))[MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY]).toBe(PROD_HELD);
    expect(taskEnv(pipelineSynth("beta"), "ServeTask")[GATEWAY_ENV.agentModelsDisabled]).toBe(BETA_HELD);
    expect(taskEnv(pipelineSynth("production"), "ServeTask")[GATEWAY_ENV.agentModelsDisabled]).toBe(PROD_HELD);
  });
  // GPT 6.1 Terra, GPT 6.2 Sol and GPT 6 Luna are listed only after a real two-turn tool call on Converse passes, and AWS refuses them on beta today: BOTH environments hold all three. Their seed entries stay in the
  // built-in list, so turning them on is one line (taking the three ids out of beta's value in scripts/model-gateway-release/context.ts) once that call passes on beta.
  it("both environments hold all three GPT-6 models back while their seed entries stay in the built-in list; beta still offers Claude Opus, Sonnet and Haiku 5.5, Ergo and Kimi K3.1, and never Fable 5.2", () => {
    const GPT = GPT_HELD.split(",");
    for (const env of ["beta", "production"] as const) {
      const task = taskEnv(pipelineSynth(env), "ServeTask");
      const models = parseRovaraAiModels(String(task[GATEWAY_ENV.rovaraAiModels]), "us-east-1");
      for (const id of GPT) expect(models.get(id), `${env} seed ${id}`).toBe(id);
      const offered = offeredModelsFor("rovara", { models }, parseDisabledAgentModels(String(task[GATEWAY_ENV.agentModelsDisabled])));
      expect(offered.ok).toBe(true);
      const names = offered.ok ? offered.models : [];
      for (const id of GPT) expect(names, `${env} offers ${id}`).not.toContain(id);
      expect(names).not.toContain("claude-fable-5-2");
      if (env === "beta") for (const name of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "us.amazon.ergo-1.0", "us.moonshotai.kimi-k3.1"]) expect(names).toContain(name);
    }
  });
  // What production's gateway offers a company on Rovara's AI, from the settings the release pipeline gives it (the built-in lists, no catalog), is pinned: same names, same order.
  // Changed 2026-12-10 by owner go: Claude Sonnet 5.5 and Opus 5.5 are now offered (the production account shows both AUTHORIZED with agreement AVAILABLE); Fable 5.2 and the GPT-6 models stay held.
  // (Prices come from the price snapshot, not from this code; the order and the names are what the lists and the hold decide.)
  it("production's offered list for a Rovara AI company is pinned: four Claude models (Haiku 4.5 and 5.5, Sonnet 5.5, Opus 5.5), then the Bedrock coding models, none of the held-back ones (Fable 5.2, the GPT-6 models)", () => {
    const env = taskEnv(pipelineSynth("production"), "ServeTask");
    const resolved = parseRovaraAiModels(String(env[GATEWAY_ENV.rovaraAiModels]), "us-east-1");
    const offered = offeredModelsFor("rovara", { models: resolved }, parseDisabledAgentModels(String(env[GATEWAY_ENV.agentModelsDisabled])));
    expect(offered.ok && offered.models).toEqual([
      "claude-haiku-4-5", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5",
      "qwen.qwen3-coder-480b-a35b-v1:0", "qwen.qwen3-coder-30b-a3b-v1:0", "qwen.qwen3-235b-a22b-2507-v1:0", "mistral.devstral-2-123b", "mistral.mistral-large-3-675b-instruct", "deepseek.v3-v1:0",
      "moonshotai.kimi-k2.5", "zai.glm-5", "zai.glm-4.7", "us.amazon.nova-2-lite-v1:0", "openai.gpt-oss-120b-1:0", "openai.gpt-oss-20b-1:0", "us.amazon.nova-pro-v1:0", "moonshot.kimi-k2-thinking",
      "minimax.minimax-m2.5", "us.moonshotai.kimi-k3", "us.moonshotai.kimi-k3.1", "us.amazon.ergo-1.0",
    ]);
  });
  // The own-key sources on production (no catalog there), derived from mainline de663e6e8 before this change at the same two clocks: OpenAI still serves gpt-5 and gpt-5-mini until its 2026-12-11
  // shutdown, so an own-OpenAI-key company keeps them until that day; Anthropic's key (and no saved source) lists the five Claude models. Same names, same order.
  it("production's offered list for own-key companies is the seed list (the four GPT-6 models, then gpt-5 and gpt-5-mini until OpenAI's shutdown), before and after OpenAI's 2026-12-11 shutdown", () => {
    const env = taskEnv(pipelineSynth("production"), "ServeTask");
    const disabled = parseDisabledAgentModels(String(env[GATEWAY_ENV.agentModelsDisabled]));
    const claude = ["claude-haiku-4-5", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"];
    const at = (iso: string, source: "openai_key" | "anthropic_key" | undefined) => {
      vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.parse(iso));
      try { const offered = offeredModelsFor(source, undefined, disabled); return offered.ok && offered.models; } finally { vi.useRealTimers(); }
    };
    expect(at("2026-12-06T12:00:00Z", "openai_key")).toEqual(["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6-luna", "gpt-5", "gpt-5-mini"]);
    expect(at("2026-12-12T12:00:00Z", "openai_key")).toEqual(["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6-luna"]);
    for (const iso of ["2026-12-06T12:00:00Z", "2026-12-12T12:00:00Z"]) {
      expect(at(iso, "anthropic_key"), iso).toEqual(claude);
      expect(at(iso, undefined), iso).toEqual(claude);
    }
  });
  it("every environment's price job gets the catalog (list, access and quota reads, probe, settings, run-now outputs), and both serve the same built-in list", () => {
    const beta = pipelineSynth("beta");
    const production = pipelineSynth("production");
    for (const [name, t] of [["beta", beta], ["production", production]] as const) {
      expect(taskEnv(t, "PriceFetchTask")[GATEWAY_ENV.catalogSources], name).toBe("rovara,openai,anthropic,openrouter");
      expect(statementsOf(t, "PriceFetchTaskRole").map((s) => s.Sid), name).toContain("CatalogListBedrock");
      expect(Object.keys(t.Outputs ?? {}).filter((k) => k.startsWith("CatalogRunNow")).sort(), name).toEqual(["CatalogRunNowCluster", "CatalogRunNowNetwork", "CatalogRunNowTaskDefinition"]);
      expect(taskEnv(t, "ServeTask")[GATEWAY_ENV.rovaraAiModels], name).toBe(`${ROVARA_AI_US_MODELS},${ROVARA_AI_US_CONVERSE_MODELS}`);
    }
    expect(taskEnv(production, "PriceFetchTask")[GATEWAY_ENV.rovaraAiModels]).toBe(taskEnv(beta, "PriceFetchTask")[GATEWAY_ENV.rovaraAiModels]);
    expect(taskEnv(production, "ServeTask")[GATEWAY_ENV.rovaraAiModels]).toBe(taskEnv(beta, "ServeTask")[GATEWAY_ENV.rovaraAiModels]);
    // The price job's grants and settings are the same for both: only the environment's own secret prefix differs.
    const sameShape = (text: string): string => text.replace(/rovara-cloud\/(?:beta|production)\//gu, "rovara-cloud/<env>/");
    expect(sameShape(JSON.stringify(statementsOf(production, "PriceFetchTaskRole").map((s) => [s.Sid, s.Action])))).toBe(sameShape(JSON.stringify(statementsOf(beta, "PriceFetchTaskRole").map((s) => [s.Sid, s.Action]))));
    for (const key of ["catalogOpenAiKeySecret", "catalogAnthropicKeySecret", "catalogOpenRouterKeySecret"] as const) {
      expect(taskEnv(beta, "PriceFetchTask")[GATEWAY_ENV[key]]).toMatch(/^rovara-cloud\/beta\/catalog\/[a-z]+-key$/u);
      expect(taskEnv(production, "PriceFetchTask")[GATEWAY_ENV[key]]).toMatch(/^rovara-cloud\/production\/catalog\/[a-z]+-key$/u);
    }
  });
  it("the price job can read what this account may call: the access read and the quota list, read-only, and nothing wider", () => {
    for (const env of ["beta", "production"] as const) {
      const t = pipelineSynth(env);
      const reads = statementsOf(t, "PriceFetchTaskRole").filter((s) => s.Sid === "CatalogReadAccess");
      expect(reads, env).toHaveLength(1);
      expect([reads[0]!.Action].flat().sort(), env).toEqual(["bedrock:GetFoundationModelAvailability", "servicequotas:ListServiceQuotas"]);
      expect(reads[0]!.Effect).toBe("Allow");
      expect(statementsOf(t, "ServeTaskRole").flatMap(actions), env).not.toContain("servicequotas:ListServiceQuotas");
    }
  });
});

// Rovara's own catalog discovery keys: three secrets at fixed names in the environment's own prefix, read by the price job only; a secret that does not exist is a key that is skipped at run time. No context key, no SSM.
describe("Rovara's own catalog discovery keys are three fixed secret names per named environment", () => {
  const betaSynth = (): Synth => Template.fromStack(buildAgentXApp({ ...modelGatewayCdkContext("beta", "us-east-1", "a".repeat(40)) }).node.findChild("RovaraModelGateway") as Stack).toJSON() as Synth;
  const reads = (t: Synth, rolePrefix: string) => statementsOf(t, rolePrefix).filter((s) => actions(s).some((a) => a.startsWith("secretsmanager:")));
  const arnText = (resource: unknown) => (typeof resource === "string" ? resource : (resource as { "Fn::Join": [string, unknown[]] })["Fn::Join"][1].map((part) => (typeof part === "string" ? part : (part as Record<string, string>).Ref ?? JSON.stringify(part))).join(""));
  it("the names are inside the environment's own prefix, the one its permissions boundary allows secrets to be read from", () => {
    expect(["openai", "anthropic", "openrouter"].map((p) => catalogKeySecretName("beta", p as "openai"))).toEqual(["rovara-cloud/beta/catalog/openai-key", "rovara-cloud/beta/catalog/anthropic-key", "rovara-cloud/beta/catalog/openrouter-key"]);
    expect(CATALOG_KEY_PROVIDERS).toEqual(["openai", "anthropic", "openrouter"]);
  });
  it("beta: the job's environment names the three secrets (the name, not an ARN) and ONE GetSecretValue statement grants exactly those three, with Secrets Manager's own six-character suffix", () => {
    const t = betaSynth();
    const env = taskEnv(t, "PriceFetchTask");
    expect(env[GATEWAY_ENV.catalogOpenAiKeySecret]).toBe("rovara-cloud/beta/catalog/openai-key");
    expect(env[GATEWAY_ENV.catalogAnthropicKeySecret]).toBe("rovara-cloud/beta/catalog/anthropic-key");
    expect(env[GATEWAY_ENV.catalogOpenRouterKeySecret]).toBe("rovara-cloud/beta/catalog/openrouter-key");
    const statements = reads(t, "PriceFetchTaskRole");
    expect(statements.map((s) => s.Sid)).toEqual(["CatalogReadDiscoveryKeys"]);
    expect(statements[0]).toMatchObject({ Effect: "Allow", Action: "secretsmanager:GetSecretValue" });
    const resources = [statements[0]!.Resource].flat().map(arnText);
    expect(resources).toHaveLength(3);
    expect(resources.map((r) => r.replace(/^arn:.*?:secretsmanager:.*?:secret:/u, ""))).toEqual(["rovara-cloud/beta/catalog/openai-key-??????", "rovara-cloud/beta/catalog/anthropic-key-??????", "rovara-cloud/beta/catalog/openrouter-key-??????"]);
    for (const r of resources) expect(r).toMatch(/^arn:.*:secretsmanager:.*:secret:rovara-cloud\/beta\/catalog\/[a-z]+-key-\?{6}$/u);
    expect(JSON.stringify(statements[0]!.Resource)).not.toMatch(/\*/u);
  });
  it("only the price job's role can read them: no other role in the stack has any secret read on the catalog names", () => {
    const t = betaSynth();
    for (const role of Object.keys(t.Resources).filter((id) => t.Resources[id]!.Type === "AWS::IAM::Role" && !id.startsWith("PriceFetchTaskRole"))) {
      expect(JSON.stringify(statementsOf(t, role)), role).not.toContain("catalog/");
    }
  });
  it("the price job's permissions boundary allows secret reads only inside this environment's rovara-cloud/<env>/ prefix and this account, so the three names pass it", () => {
    const t = betaSynth();
    const role = t.Resources[roleOf(t, "PriceFetchTaskRole")]!;
    const boundaryId = (role.Properties.PermissionsBoundary as { Ref: string }).Ref;
    const boundary = (t.Resources[boundaryId]!.Properties.PolicyDocument as { Statement: Statement[] }).Statement;
    const secretAllows = boundary.filter((s) => s.Effect === "Allow" && actions(s).some((a) => a.startsWith("secretsmanager:")));
    expect(secretAllows.map((s) => s.Sid)).toEqual(["OwnSecrets"]);
    const text = JSON.stringify(secretAllows[0]!.Resource);
    expect(text).toContain('{"Ref":"AWS::AccountId"}');
    expect(text).toContain(":secret:rovara-cloud/beta/*");
  });
  it("production gets exactly what beta gets, in its own prefix: the same one statement, the same three names (no per-environment difference)", () => {
    const production = Template.fromStack(buildAgentXApp({ ...modelGatewayCdkContext("production", "us-east-1", "a".repeat(40)) }).node.findChild("RovaraModelGateway") as Stack).toJSON() as Synth;
    const statements = reads(production, "PriceFetchTaskRole");
    expect(statements.map((s) => s.Sid)).toEqual(["CatalogReadDiscoveryKeys"]);
    expect([statements[0]!.Resource].flat().map(arnText).map((r) => r.replace(/^arn:.*?:secretsmanager:.*?:secret:/u, ""))).toEqual(["rovara-cloud/production/catalog/openai-key-??????", "rovara-cloud/production/catalog/anthropic-key-??????", "rovara-cloud/production/catalog/openrouter-key-??????"]);
    expect(taskEnv(production, "PriceFetchTask")[GATEWAY_ENV.catalogOpenAiKeySecret]).toBe("rovara-cloud/production/catalog/openai-key");
    expect(taskEnv(production, "PriceFetchTask")[GATEWAY_ENV.catalogSources]).toBe("rovara,openai,anthropic,openrouter");
  });
  it("an environment name Cloud would refuse stops the synth (the prefix check), and `on` without the catalog has no key names", () => {
    expect(() => catalogKeySecretName("Bad Env!", "openai")).toThrow();
    expect(Object.keys(taskEnv(synth(productOn), "PriceFetchTask")).filter((k) => /CATALOG/u.test(k))).toEqual([]);
  });
});
