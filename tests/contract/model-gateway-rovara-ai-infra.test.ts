// DEC 240 in the gateway stack: Rovara's AI for agents. Made only with -c rovaraModelGatewayRovaraAi=<allow-list> beside
// -c rovaraModelGatewayProductAi=on, refused for production at synth. The serving role then gets EXACTLY bedrock:InvokeModel and
// bedrock:InvokeModelWithResponseStream on the allow-listed system inference profiles in its Region and, only through those
// profiles (bedrock:InferenceProfileArn), their foundation models in the profile's Regions. No other Bedrock action or resource.
import type { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { GATEWAY_ENV } from "../../packages/model-gateway/src/deploy.js";
import { parseRovaraAiModels, ROVARA_AI_US_CONVERSE_MODELS as GATEWAY_US_CONVERSE_MODELS, ROVARA_AI_US_MODELS as GATEWAY_US_MODELS } from "../../packages/model-gateway/src/agent-ai.js";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { rovaraAiContext } from "../../infra/lib/model-gateway-app.js";
import { MODEL_GATEWAY_CONTEXT_KEY, MODEL_GATEWAY_ENV, MODEL_GATEWAY_PRODUCT_CONTEXT_KEY, MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY, MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY, MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY, ROVARA_AI_ALLOWED_PROVIDERS, ROVARA_AI_PROFILE_ROUTES, ROVARA_AI_PROVIDER_ACCESS, ROVARA_AI_STATEMENT_CHARS_MAX, ROVARA_AI_US_CONVERSE_MODELS, rovaraAiStatementChars, ROVARA_AI_US_MODELS, rovaraAiModelIds } from "../../infra/lib/model-gateway.js";

type Resource = { Type: string; Properties: Record<string, unknown> };
type Statement = { Sid?: string; Effect: string; Action: string | string[]; Resource: unknown; Condition?: Record<string, Record<string, unknown>> };
const app = (context: Record<string, string>, env = "staging") => buildAgentXApp({ [MODEL_GATEWAY_CONTEXT_KEY]: env, agentxRegion: "us-west-2", ...context });
const synth = (context: Record<string, string>) => Template.fromStack(app(context).node.findChild("RovaraModelGateway") as Stack).toJSON() as { Resources: Record<string, Resource> };
const MODELS = "claude-sonnet-5-5=us.anthropic.claude-sonnet-5-5,claude-haiku-4-5=us.anthropic.claude-haiku-4-5-20251001-v1:0";
const FOUNDERS = `org_${"f".repeat(20)}`;
const productOn = { [MODEL_GATEWAY_PRODUCT_CONTEXT_KEY]: "on" };
const on = synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: MODELS, [MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY]: FOUNDERS });
const without = synth(productOn);

// CDK moves statements past the inline size limit into a managed "overflow" policy on the same role: both are read.
// The role boundary (model-gateway-boundary.ts) is a ManagedPolicy attached to no role: a ceiling, not a grant, so it is not read here.
const statements = (t: { Resources: Record<string, Resource> }): Statement[] => Object.values(t.Resources).filter((r) => r.Type === "AWS::IAM::Policy" || (r.Type === "AWS::IAM::ManagedPolicy" && r.Properties.Roles !== undefined)).flatMap((p) => (p.Properties.PolicyDocument as { Statement: Statement[] }).Statement);
const actionsOf = (s: Statement) => [s.Action].flat();
const bedrock = (t: { Resources: Record<string, Resource> }) => statements(t).filter((s) => actionsOf(s).some((a) => a.startsWith("bedrock:")));
const join = (parts: unknown[]) => ({ "Fn::Join": ["", parts] });
const profileArn = (id: string) => join(["arn:", { Ref: "AWS::Partition" }, ":bedrock:us-west-2:", { Ref: "AWS::AccountId" }, `:inference-profile/${id}`]);
const modelArn = (region: string, model: string) => join(["arn:", { Ref: "AWS::Partition" }, `:bedrock:${region}::foundation-model/${model}`]);
const serveEnv = (t: { Resources: Record<string, Resource> }) => {
  const task = Object.entries(t.Resources).find(([id, r]) => r.Type === "AWS::ECS::TaskDefinition" && id.startsWith("ServeTask"))![1];
  const container = (task.Properties.ContainerDefinitions as Array<{ Environment: Array<{ Name: string; Value: unknown }> }>)[0]!;
  return Object.fromEntries(container.Environment.map((e) => [e.Name, e.Value]));
};

describe("Rovara's AI in the gateway stack (DEC 240)", () => {
  it("absent: no Bedrock grant and no Rovara's AI setting (the template as before)", () => {
    expect(bedrock(without)).toEqual([]);
    expect(serveEnv(without)[GATEWAY_ENV.rovaraAiModels]).toBeUndefined();
    expect(rovaraAiContext(undefined, undefined)).toEqual({});
  });

  it("on: exactly the two invoke actions, as patterns over the allowed providers' profiles and (only through them) their models", () => {
    const granted = bedrock(on);
    expect(granted.map((s) => s.Sid).sort()).toEqual(["RovaraAiModels", "RovaraAiProfileModels", "RovaraAiProfiles"]);
    for (const s of granted) {
      expect(s.Effect).toBe("Allow");
      expect([...actionsOf(s)].sort()).toEqual(["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]);
    }
    const bySid: Record<string, Statement> = Object.fromEntries(granted.map((s) => [s.Sid ?? "", s]));
    // Each provider gets only the way it is reached (ROVARA_AI_PROVIDER_ACCESS): profile-only providers (Claude, Amazon, Moonshot's K3) have profile and profile-model grants, direct-only providers have the in-Region grant.
    const viaProfile = ROVARA_AI_ALLOWED_PROVIDERS.filter((provider) => ROVARA_AI_PROVIDER_ACCESS[provider]!.includes("profile"));
    const direct = ROVARA_AI_ALLOWED_PROVIDERS.filter((provider) => ROVARA_AI_PROVIDER_ACCESS[provider]!.includes("direct"));
    const profiles = viaProfile.map((provider) => profileArn(`us.${provider}.*`));
    expect(bySid.RovaraAiProfiles!.Resource).toEqual(profiles);
    expect(bySid.RovaraAiProfiles!.Condition).toBeUndefined();
    expect(bySid.RovaraAiProfileModels!.Resource).toEqual([...viaProfile.flatMap((provider) => ["us-east-1", "us-east-2", "us-west-2"].map((r) => modelArn(r, `${provider}.*`))), modelArn("us-west-1", "amazon.ergo-1.0")]);
    expect(bySid.RovaraAiProfileModels!.Condition).toEqual({ StringLike: { "bedrock:InferenceProfileArn": profiles } });
    // Owner decision 2026-12-07, pinned as literals (the lines above derive from the access map): OpenAI, Z.ai and xAI are reached through us. profiles, each provider only (never all of Bedrock).
    expect(bySid.RovaraAiProfiles!.Resource).toEqual(["amazon", "anthropic", "moonshotai", "openai", "xai", "zai"].map((provider) => profileArn(`us.${provider}.*`)));
    expect(bySid.RovaraAiProfileModels!.Resource).toEqual([...["amazon", "anthropic", "moonshotai", "openai", "xai", "zai"].flatMap((provider) => ["us-east-1", "us-east-2", "us-west-2"].map((r) => modelArn(r, `${provider}.*`))), modelArn("us-west-1", "amazon.ergo-1.0")]);
    expect(bySid.RovaraAiModels!.Resource).toEqual(["deepseek", "minimax", "mistral", "moonshot", "moonshotai", "openai", "qwen", "zai"].map((provider) => modelArn("us-west-2", `${provider}.*`)));
    expect(JSON.stringify(bySid.RovaraAiModels!.Resource)).not.toMatch(/xai\./u);
    // Claude is never granted in-Region directly (DEC 243): the in-Region statement leaves `anthropic` out.
    expect(bySid.RovaraAiModels!.Resource).toEqual(direct.map((provider) => modelArn("us-west-2", `${provider}.*`)));
    expect(direct).not.toContain("anthropic");
    expect(direct).not.toContain("amazon");
    expect(bySid.RovaraAiModels!.Condition).toBeUndefined();
    // Nothing else of Bedrock: no wildcard action, no control plane (the serving role never lists), no Marketplace, no other account or provider.
    const all = statements(on).flatMap(actionsOf);
    expect(all.filter((a) => /^(bedrock|aws-marketplace|bedrock-mantle):/u.test(a)).sort()).toEqual(Array(3).fill(["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]).flat().sort());
    expect(JSON.stringify(granted)).not.toContain('"bedrock:*"');
    expect(JSON.stringify(granted)).not.toMatch(/foundation-model\/\*|inference-profile\/\*/u);
  });

  it("the grant does not grow with the model list: any list of allowed providers gives the same statements", () => {
    const shape = (t: { Resources: Record<string, Resource> }) => JSON.stringify(bedrock(t));
    const few = synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: MODELS });
    const many = synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: "on" });
    expect(shape(few)).toBe(shape(many));
    expect(shape(few)).toBe(shape(on));
  });

  it("a list naming a provider the grant does not cover is refused at synth", () => {
    expect(() => synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: "us.cohere.command-r=us.cohere.command-r" })).toThrow();
    expect(() => synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: "cohere.command-r=cohere.command-r" })).toThrow(/allowed provider/u);
  });

  it("on: the process gets the allow-list and the operator's exempt list as set", () => {
    const env = serveEnv(on);
    expect(env[GATEWAY_ENV.rovaraAiModels]).toBe(MODELS);
    expect(MODEL_GATEWAY_ENV.rovaraAiSourceId).toBe(GATEWAY_ENV.rovaraAiSourceId);
    const role = Object.keys(on.Resources).find(id => id.startsWith("ServeTaskRole") && on.Resources[id]!.Type === "AWS::IAM::Role")!;
    expect(env[GATEWAY_ENV.rovaraAiSourceId]).toEqual(join([{ "Fn::GetAtt": [role, "Arn"] }, "@us-west-2"]));
    expect(env[GATEWAY_ENV.rovaraAiExempt]).toBe(FOUNDERS);
    expect(MODEL_GATEWAY_ENV.rovaraAiModels).toBe(GATEWAY_ENV.rovaraAiModels);
    expect(MODEL_GATEWAY_ENV.rovaraAiExempt).toBe(GATEWAY_ENV.rovaraAiExempt);
    expect(serveEnv(synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: MODELS }))[GATEWAY_ENV.rovaraAiExempt]).toBeUndefined();
  });

  it("on: the built-in allow-list (Claude on us. profiles and the other coding models, Ergo included) fits the size limit and the grant, and is the list the process reads", () => {
    const t = synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: "on" });
    expect(ROVARA_AI_US_MODELS).toBe(GATEWAY_US_MODELS);
    expect(ROVARA_AI_US_CONVERSE_MODELS).toBe(GATEWAY_US_CONVERSE_MODELS);
    expect(serveEnv(t)[GATEWAY_ENV.rovaraAiModels]).toBe(`${GATEWAY_US_MODELS},${GATEWAY_US_CONVERSE_MODELS}`);
    const parsed = [...parseRovaraAiModels(`${GATEWAY_US_MODELS},${GATEWAY_US_CONVERSE_MODELS}`, "us-west-2")];
    expect(parsed).toHaveLength(24);
    expect(parsed.map(([name]) => name)).toContain("us.amazon.ergo-1.0");
    // Every built-in model's provider is one the patterns grant, so the grant covers the whole seed list.
    for (const [, id] of parsed) expect(ROVARA_AI_ALLOWED_PROVIDERS).toContain(id.replace(/^us\./u, "").split(".")[0]);
    const bySid: Record<string, Statement> = Object.fromEntries(bedrock(t).map((s) => [s.Sid ?? "", s]));
    expect(Object.keys(bySid).sort()).toEqual(["RovaraAiModels", "RovaraAiProfileModels", "RovaraAiProfiles"]);
    // Every policy that carries a Bedrock action is attached to the serving role only.
    // (Except the role boundary, attached to nothing: it bounds every role and grants nothing.)
    for (const r of Object.values(t.Resources).filter((x) => (x.Type === "AWS::IAM::Policy" || (x.Type === "AWS::IAM::ManagedPolicy" && x.Properties.Roles !== undefined)) && JSON.stringify(x.Properties.PolicyDocument).includes("bedrock:"))) {
      expect((r.Properties.Roles as Array<{ Ref: string }>).map((role) => role.Ref)).toEqual([expect.stringMatching(/^ServeTaskRole/u)]);
      expect(r.Properties.Users).toBeUndefined(); expect(r.Properties.Groups).toBeUndefined();
    }
  });

  // AWS's own answer (beta account, us-east-1, 2026-12-05, read-only): `aws bedrock get-inference-profile --inference-profile-identifier us.amazon.ergo-1.0`, models[].modelArn.
  const ERGO_US_PROFILE_MODEL_ARNS = ["arn:aws:bedrock:us-east-1::foundation-model/amazon.ergo-1.0", "arn:aws:bedrock:us-east-2::foundation-model/amazon.ergo-1.0", "arn:aws:bedrock:us-west-1::foundation-model/amazon.ergo-1.0", "arn:aws:bedrock:us-west-2::foundation-model/amazon.ergo-1.0"];
  it("Ergo: its profile (under the Amazon pattern) and its foundation model in exactly the Regions AWS says the US profile routes to (us-west-1 included, for Ergo alone); no Global profile, no in-Region grant", () => {
    const t = synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: "on" });
    const ergo = (r: unknown) => JSON.stringify(r).includes("ergo");
    const bySid: Record<string, Statement> = Object.fromEntries(bedrock(t).map((s) => [s.Sid ?? "", s]));
    const awsRegions = ERGO_US_PROFILE_MODEL_ARNS.map((arn) => arn.split(":")[3]!);
    expect(ROVARA_AI_PROFILE_ROUTES).toEqual({ "us.amazon.ergo-1.0": awsRegions });
    expect([bySid.RovaraAiProfiles!.Resource].flat()).toContainEqual(profileArn("us.amazon.*"));
    const models = [bySid.RovaraAiProfileModels!.Resource].flat();
    // Ergo's four Regions = the Amazon pattern in the three default Regions + the one extra Region granted for the Ergo model alone.
    const grantedForErgo = ["us-east-1", "us-east-2", "us-west-1", "us-west-2"].filter((r) => models.some((m) => JSON.stringify(m) === JSON.stringify(modelArn(r, "amazon.*")) || JSON.stringify(m) === JSON.stringify(modelArn(r, "amazon.ergo-1.0"))));
    expect(grantedForErgo).toEqual(awsRegions);
    expect(models.filter(ergo)).toEqual([modelArn("us-west-1", "amazon.ergo-1.0")]);
    // us-west-1 is granted for Ergo only: no other model gains it.
    expect(models.filter((r) => JSON.stringify(r).includes("us-west-1")).every(ergo)).toBe(true);
    expect(JSON.stringify(bedrock(t))).not.toContain("global.");
    expect([bySid.RovaraAiModels!.Resource].flat().some((r) => JSON.stringify(r).includes("amazon"))).toBe(false);
    // The other profiles keep all three US Regions.
    expect(models.filter((r) => JSON.stringify(r).includes("moonshotai.*"))).toHaveLength(3);
  });

  // WHY THE LIST CAP IS NOT AN IAM LIMIT ANY MORE, AND WHAT STILL BOUNDS THE POLICY. The grant is a pattern per provider and per way each is reached, so its statements do not grow with the list; a statement
  // cannot be split across policies and a managed policy holds 6,144 characters (CloudFormation refuses a larger one only at deploy), so synth still sizes the statements as deployed (the longest partition
  // name, a 12-digit account) and refuses a grant over ROVARA_AI_STATEMENT_CHARS_MAX. The tests: the shipped grant is well under, it is the same size for a 64-model list as for the shipped one, and the bound
  // itself refuses an oversize statement.
  describe("the IAM statement size", () => {
    const sizeOf = (t: { Resources: Record<string, Resource> }) => {
      const wire = (v: unknown): string => typeof v === "string" ? v : (v as { "Fn::Join"?: [string, unknown[]] })["Fn::Join"] !== undefined ? (v as { "Fn::Join": [string, unknown[]] })["Fn::Join"][1].map(wire).join("") : (v as { Ref: string }).Ref === "AWS::Partition" ? "aws-us-gov" : "123456789012";
      return Object.fromEntries(bedrock(t).map((s) => [s.Sid!, JSON.stringify({ ...s, Resource: [s.Resource].flat().map(wire), ...(s.Condition === undefined ? {} : { Condition: { StringLike: { "bedrock:InferenceProfileArn": [s.Condition.StringLike!["bedrock:InferenceProfileArn"]].flat().map(wire) } } }) }).length]));
    };
    const LIMIT = 6144;
    it("the shipped list: every statement is at most 60% of the 6,144-character managed policy limit, and under the synth bound", () => {
      const sizes = sizeOf(synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: "on" }));
      for (const [sid, n] of Object.entries(sizes)) expect([sid, n]).toEqual([sid, expect.toSatisfy((x: number) => x <= LIMIT * 0.6 && x <= ROVARA_AI_STATEMENT_CHARS_MAX)]);
    });
    it("a list of 64 models grants the same statements, the same size, as the shipped one (a model costs the policy nothing)", () => {
      const list = Array.from({ length: 64 }, (_, i) => `qwen.m${String(i).padStart(2, "0")}-v1:0=qwen.m${String(i).padStart(2, "0")}-v1:0`).join(",");
      expect(sizeOf(synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: list }))).toEqual(sizeOf(synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: "on" })));
    });
    it("the synth bound refuses an oversize statement and sits under the real limit with margin", () => {
      const arn = (i: number) => `arn:aws-us-gov:bedrock:us-west-2:123456789012:inference-profile/us.p${String(i).padStart(3, "0")}.${"m".repeat(25)}-v1:0`;
      expect(rovaraAiStatementChars(Array.from({ length: 10 }, (_, i) => arn(i)))).toBeLessThan(ROVARA_AI_STATEMENT_CHARS_MAX);
      expect(rovaraAiStatementChars(Array.from({ length: 60 }, (_, i) => arn(i)))).toBeGreaterThan(ROVARA_AI_STATEMENT_CHARS_MAX);
      expect(ROVARA_AI_STATEMENT_CHARS_MAX).toBeLessThanOrEqual(LIMIT * 0.85);
    });
  });

  it("DEC 243c: the same statements whatever the list holds; a non-Claude model is granted in-Region and, on its us. profile, only through a profile", () => {
    const list = "claude-haiku-5-5=us.anthropic.claude-haiku-5-5,qwen.qwen3-coder-480b-a35b-v1:0=qwen.qwen3-coder-480b-a35b-v1:0,us.moonshotai.kimi-k3.1=us.moonshotai.kimi-k3.1";
    const t = synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: list });
    const bySid: Record<string, Statement> = Object.fromEntries(bedrock(t).map((s) => [s.Sid ?? "", s]));
    expect(Object.keys(bySid).sort()).toEqual(["RovaraAiModels", "RovaraAiProfileModels", "RovaraAiProfiles"]);
    for (const s of Object.values(bySid)) expect([...actionsOf(s)].sort()).toEqual(["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]);
    expect([bySid.RovaraAiModels!.Resource].flat()).toContainEqual(modelArn("us-west-2", "qwen.*"));
    expect([bySid.RovaraAiModels!.Resource].flat()).not.toContainEqual(modelArn("us-west-2", "anthropic.*"));
    expect(bySid.RovaraAiModels!.Condition).toBeUndefined();
    expect([bySid.RovaraAiProfiles!.Resource].flat()).toEqual(expect.arrayContaining([profileArn("us.anthropic.*"), profileArn("us.moonshotai.*")]));
    expect([bySid.RovaraAiProfileModels!.Resource].flat()).toEqual(expect.arrayContaining(["us-east-1", "us-east-2", "us-west-2"].map((r) => modelArn(r, "moonshotai.*"))));
    expect(bySid.RovaraAiProfileModels!.Condition).toMatchObject({ StringLike: { "bedrock:InferenceProfileArn": expect.arrayContaining([profileArn("us.moonshotai.*")]) as unknown } });
  });

  it("allowed for production with product AI (Rovara-cloud#247), with no exempt companies there", () => {
    const production = Template.fromStack(app({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: MODELS, rovaraAiSourceKinds: "openai" }, "production").node.findChild("RovaraModelGateway") as Stack).toJSON() as { Resources: Record<string, Resource> };
    expect(JSON.stringify(production.Resources)).toContain("GATEWAY_ROVARA_AI_MODELS");
    expect(() => app({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: MODELS, [MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY]: `org_${"a".repeat(20)}`, rovaraAiSourceKinds: "openai" }, "production")).toThrow(/exempt/u);
  });

  it("refused at synth: without product AI (company-key mode), global or another geography, bad lists", () => {
    expect(() => synth({ [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: MODELS })).toThrow(/needs rovaraModelGatewayProductAi=on/u);
    for (const bad of ["claude-sonnet-5-5=anthropic.claude-sonnet-5-5", "claude-sonnet-5-5=global.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5=eu.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5=us.meta.llama3", "x=us.anthropic.claude-a", "claude-a=us.anthropic.claude-a,claude-a=us.anthropic.claude-b"]) {
      expect(() => synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: bad })).toThrow();
    }
    expect(() => synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: MODELS, [MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY]: "founders" })).toThrow();
    expect(() => synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY]: FOUNDERS })).toThrow();
    expect(() => synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: "" })).toThrow();
  });

  it("synth and the process accept and refuse the same allow-lists", () => {
    for (const value of ["qwen.qwen3-coder-480b-a35b-v1:0=qwen.qwen3-coder-480b-a35b-v1:0", "us.moonshotai.kimi-k3.1=us.moonshotai.kimi-k3.1", "moonshotai.kimi-k3.1=us.moonshotai.kimi-k3.1", "kimi=us.moonshotai.kimi-k3.1", "global.moonshotai.kimi-k3.1=global.moonshotai.kimi-k3.1", "eu.xai.grok-4.7=eu.xai.grok-4.7", MODELS, GATEWAY_US_MODELS, "claude-sonnet-5-5=anthropic.claude-sonnet-5-5", "claude-a=global.anthropic.claude-a", "claude-a=eu.anthropic.claude-a", "claude-a=us.anthropic.claude-a=x", "a=us.anthropic.claude-a", ""]) {
      let synthOk = true; let processOk = true;
      try { rovaraAiModelIds(value, "us-west-2"); } catch { synthOk = false; }
      try { parseRovaraAiModels(value, "us-west-2"); } catch { processOk = false; }
      expect([value, synthOk]).toEqual([value, processOk]);
    }
  });
});

describe("models held back from the offered list (GATEWAY_AGENT_MODELS_DISABLED)", () => {
  it("absent: no setting (the gateway's default list applies, and the template is as before); set: passed as given, empty included", () => {
    expect(serveEnv(on)[GATEWAY_ENV.agentModelsDisabled]).toBeUndefined();
    expect(MODEL_GATEWAY_ENV.agentModelsDisabled).toBe(GATEWAY_ENV.agentModelsDisabled);
    expect(serveEnv(synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: MODELS, [MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY]: "claude-opus-5-5" }))[GATEWAY_ENV.agentModelsDisabled]).toBe("claude-opus-5-5");
    expect(serveEnv(synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: MODELS, [MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY]: "" }))[GATEWAY_ENV.agentModelsDisabled]).toBe("");
    expect(rovaraAiContext(MODELS, undefined, undefined)).toEqual({ rovaraAi: { models: MODELS } });
  });
  it("refused: never alone, not a list of model names", () => {
    expect(() => rovaraAiContext(undefined, undefined, "claude-opus-5-5")).toThrow(/needs rovaraModelGatewayRovaraAi/u);
    expect(() => rovaraAiContext(MODELS, undefined, 5)).toThrow();
    for (const bad of ["a b", "../x", "claude-opus-5-5,", "a,a"]) expect(() => synth({ ...productOn, [MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY]: MODELS, [MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY]: bad })).toThrow();
  });
});

it("DEC 328: the sole install-setting grant is GetItem on the exact reserved partition and Companies ARN", () => {
  const grant = statements(on).filter(s => s.Sid === "ReadInstallRovaraAi");
  expect(grant).toEqual([{
    Sid: "ReadInstallRovaraAi", Effect: "Allow", Action: "dynamodb:GetItem",
    Resource: join(["arn:", { Ref: "AWS::Partition" }, ":dynamodb:us-west-2:", { Ref: "AWS::AccountId" }, ":table/", { Ref: "CompanyTableName" }]),
    Condition: { "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": ["INSTALL#ROVARA_AI"] }, Null: { "dynamodb:LeadingKeys": "false" } },
  }]);
  expect(statements(without).filter(s => s.Sid === "ReadInstallRovaraAi")).toEqual(grant);
  // No wildcard/prefix or wider install read/write sneaks into another grant.
  // COMPANY-MOVE: the same single item in the gateway's own CompanyRecords table, read only, after the move; nothing else names the partition.
  const record = statements(on).filter(s => s.Sid === "ReadInstallRovaraAiRecord");
  expect(record).toEqual([{
    Sid: "ReadInstallRovaraAiRecord", Effect: "Allow", Action: "dynamodb:GetItem", Resource: expect.anything() as unknown,
    Condition: { "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": ["INSTALL#ROVARA_AI"] }, Null: { "dynamodb:LeadingKeys": "false" } },
  }]);
  expect(statements(on).filter(s => JSON.stringify(s).includes("INSTALL#"))).toEqual([...grant, ...record]);
});
