// C-DISCOVER (2026-12-07): a company's own Bedrock may offer any maker's text model to its agents, not only Claude: the limit of 8 Claude models and the Claude-only guard were lifted. Each test holds a promise: a connection saved before
// still reads byte for byte as it did; a longer list never makes a set-up command that AWS would refuse; `global.` is only for a connection that allows it; a model that is not Claude is called through Converse, never InvokeModel;
// the role gets exactly three read-only list actions more; and nothing about Rovara's own Bedrock account changes.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  allowedAgentConverseModel, BEDROCK_BYO_ALL_MODELS_MAX, BEDROCK_BYO_MODELS_MAX, bedrockResourceArns, bedrockRoleTemplate, bedrockRoleTemplateText, bedrockSetupCommand, parseBedrockConnect, serializeBedrockConnection,
} from "../../packages/gateway-client/src/bedrock-byo.js";
import { BEDROCK_DISCOVERY_ACTIONS, sourceMessage } from "../../packages/gateway-client/src/reachable-models.js";
import { BEDROCK_GLOBAL_CONVERSE_ID } from "../../packages/gateway-client/src/bedrock-model-ids.js";
import { bedrockConversePath, createBedrockTransport } from "../../packages/model-gateway/src/bedrock-transport.js";
import { converseCall, BYO_BEDROCK_FEATURE } from "../../packages/model-gateway/src/rovara-ai-call.js";
import { rovaraGuard } from "../../packages/model-gateway/src/rovara-ai-call.js";
import { offeredByoModels } from "../../packages/model-gateway/src/offered-models.js";
import { NotSentError } from "../../packages/model-gateway/src/provider.js";
import { OFFERED_EMPTY } from "../../packages/model-gateway/src/offered-models.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa";
const ROLE = `arn:aws:iam::111111111111:role/RovaraBedrockInvoke-${A}`;
const SONNET = "us.anthropic.claude-sonnet-5-5";
const NOVA = "us.amazon.nova-pro-v1:0";
const QWEN = "qwen.qwen3-coder-480b-a35b-v1:0";
const text = (over: Record<string, unknown> = {}) => JSON.stringify({ scheme: "assume_role", roleArn: ROLE, region: "us-west-2", models: { "claude-sonnet-5-5": SONNET }, allowGlobal: false, ...over });

describe("a connection saved before this change reads exactly as it did", () => {
  const OLD: Array<{ text: string; parsed: unknown }> = [
    { text: text(), parsed: { scheme: "assume_role", roleArn: ROLE, region: "us-west-2", models: { "claude-sonnet-5-5": SONNET }, allowGlobal: false } },
    // Sorted by name, productModels sorted and kept, allowGlobal kept as given.
    { text: text({ allowGlobal: true, models: { "claude-sonnet-5-5": "global.anthropic.claude-sonnet-5-5", "claude-haiku-4-5": "us.anthropic.claude-haiku-4-5" }, productModels: ["us.amazon.nova-pro-v1:0", "amazon.titan-embed-text-v2:0"] }),
      parsed: { scheme: "assume_role", roleArn: ROLE, region: "us-west-2", models: { "claude-haiku-4-5": "us.anthropic.claude-haiku-4-5", "claude-sonnet-5-5": "global.anthropic.claude-sonnet-5-5" }, allowGlobal: true, productModels: ["amazon.titan-embed-text-v2:0", "us.amazon.nova-pro-v1:0"] } },
    { text: text({ region: "eu-west-1", models: { "claude-sonnet-5-5": "eu.anthropic.claude-sonnet-5-5" } }), parsed: { scheme: "assume_role", roleArn: ROLE, region: "eu-west-1", models: { "claude-sonnet-5-5": "eu.anthropic.claude-sonnet-5-5" }, allowGlobal: false } },
    { text: text({ models: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`claude-m${String(i)}`, `us.anthropic.claude-m${String(i)}`])) }),
      parsed: { scheme: "assume_role", roleArn: ROLE, region: "us-west-2", allowGlobal: false, models: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`claude-m${String(i)}`, `us.anthropic.claude-m${String(i)}`])) } },
  ];
  it("parses to the same connection, and seals to the same canonical text", () => {
    for (const { text: t, parsed } of OLD) {
      const got = parseBedrockConnect(t);
      expect(got).toEqual(parsed);
      // The canonical text the saved connection was always sealed as: scheme, role, Region, models, allowGlobal, then product models.
      const p = parsed as { roleArn: string; region: string; models: object; allowGlobal: boolean; productModels?: string[] };
      expect(serializeBedrockConnection(got!)).toBe(JSON.stringify({ scheme: "assume_role", roleArn: p.roleArn, region: p.region, models: p.models, allowGlobal: p.allowGlobal, ...(p.productModels === undefined ? {} : { productModels: p.productModels }) }));
    }
  });
  it("the old refusals still refuse (a Claude name for another maker's id, a wrong geography, global without the switch, a cheaper name for a dearer model)", () => {
    for (const t of [text({ models: { "claude-sonnet-5-5": "meta.llama3" } }), text({ models: { "claude-sonnet-5-5": "eu.anthropic.claude-sonnet-5-5" } }), text({ models: { "claude-sonnet-5-5": "global.anthropic.claude-sonnet-5-5" } }),
      text({ models: { "claude-haiku-4-5": SONNET } }), text({ models: { "gpt-4": SONNET } }), text({ models: {} })]) expect(parseBedrockConnect(t), t).toBeUndefined();
  });
  it("a connection of up to the old 12 ids is never held to the new size check, and the old caps on product models stand", () => {
    expect(BEDROCK_BYO_MODELS_MAX).toBe(24);
    expect(BEDROCK_BYO_ALL_MODELS_MAX).toBe(24);
    const eight = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`claude-model-${String(i)}-${"x".repeat(60)}`, `us.anthropic.claude-model-${String(i)}-${"x".repeat(60)}`]));
    expect(parseBedrockConnect(text({ models: eight, productModels: ["amazon.titan-embed-text-v2:0", "us.amazon.nova-pro-v1:0", "us.amazon.nova-lite-v1:0", "us.amazon.nova-micro-v1:0"] }))).toBeDefined();
    expect(parseBedrockConnect(text({ productModels: Array.from({ length: 9 }, (_, i) => `us.amazon.nova-m${String(i)}-v1:0`) }))).toBeUndefined();
  });
});

describe("any maker's model on the company's own Bedrock", () => {
  it("is named by its id (never a Claude name), in the Region or a profile of the Region's geography", () => {
    expect(parseBedrockConnect(text({ models: { "claude-sonnet-5-5": SONNET, [NOVA]: NOVA, [QWEN]: QWEN } }))?.models).toEqual({ "claude-sonnet-5-5": SONNET, [NOVA]: NOVA, [QWEN]: QWEN });
    for (const models of [{ nova: NOVA }, { "claude-nova": NOVA }, { [NOVA]: QWEN }, { "eu.amazon.nova-pro-v1:0": "eu.amazon.nova-pro-v1:0" }, { "us.anthropic.claude-sonnet-5-5": "us.anthropic.claude-sonnet-5-5" }]) {
      expect(parseBedrockConnect(text({ models })), JSON.stringify(models)).toBeUndefined();
    }
  });
  it("a `global.` profile of another maker only when the connection allows global routing", () => {
    const g = "global.amazon.nova-pro-v1:0";
    expect(BEDROCK_GLOBAL_CONVERSE_ID.test(g)).toBe(true);
    expect(BEDROCK_GLOBAL_CONVERSE_ID.test("global.anthropic.claude-sonnet-5-5")).toBe(false);
    expect(parseBedrockConnect(text({ models: { [g]: g } }))).toBeUndefined();
    expect(parseBedrockConnect(text({ allowGlobal: true, models: { [g]: g } }))?.models).toEqual({ [g]: g });
    expect(allowedAgentConverseModel(g, "us-west-2", false)).toBe(false);
    expect(allowedAgentConverseModel(g, "us-west-2", true)).toBe(true);
    expect(allowedAgentConverseModel(SONNET, "us-west-2", true)).toBe(false);
  });
  it("up to 24 models, and a list that would not fit the role's one 4,096-byte parameter is refused at save (so a set-up command can always be made)", () => {
    const short = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => { const id = `us.amazon.nova-${String(i)}-v1:0`; return [id, id]; }));
    expect(parseBedrockConnect(text({ models: short(24) }))).toBeDefined();
    expect(parseBedrockConnect(text({ models: short(25) }))).toBeUndefined();
    const long = Object.fromEntries(Array.from({ length: 24 }, (_, i) => { const id = `us.amazon.nova-${String(i)}-${"z".repeat(70)}`; return [id, id]; }));
    expect(parseBedrockConnect(text({ models: long }))).toBeUndefined();
    // What is accepted always makes a set-up command.
    const accepted = parseBedrockConnect(text({ models: short(24) }))!;
    const command = bedrockSetupCommand({ templateUrl: "https://docs.rovara.example/bedrock/rovara-bedrock-role.json", brokerRoleArn: "arn:aws:iam::123456789012:role/RovaraBedrockBroker-staging", externalId: `rvb-${"a1".repeat(20)}`, cid: A, region: accepted.region, models: accepted.models, allowGlobal: false });
    expect(command.command).toContain("ModelResourceArns=");
    expect(bedrockResourceArns(accepted).join(",").length).toBeLessThanOrEqual(4096);
  });
});

describe("the role gets three read-only list actions more, and nothing else", () => {
  type Statement = Record<string, unknown>;
  const statements = (): Statement[] => (bedrockRoleTemplate() as { Resources: { RovaraBedrockInvokeRole: { Properties: { Policies: Array<{ PolicyDocument: { Statement: Statement[] } }> } } } }).Resources.RovaraBedrockInvokeRole.Properties.Policies[0]!.PolicyDocument.Statement;
  it("keeps the invoke statement exactly, adds the list statement, and the docs-site file is the generated one", () => {
    const [invoke, list] = statements();
    expect(invoke).toEqual({ Sid: "InvokeChosenModels", Effect: "Allow", Action: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"], Resource: { Ref: "ModelResourceArns" } });
    expect(list).toEqual({ Sid: "ListModelsReadOnly", Effect: "Allow", Action: ["bedrock:ListFoundationModels", "bedrock:ListInferenceProfiles", "bedrock:GetFoundationModelAvailability"], Resource: "*" });
    expect([...BEDROCK_DISCOVERY_ACTIONS]).toEqual(list!.Action);
    expect(readFileSync(new URL("../../docs/bedrock/rovara-bedrock-role.json", import.meta.url), "utf8")).toBe(bedrockRoleTemplateText());
    // Nothing that can call a model through another door, change anything or read data.
    expect(bedrockRoleTemplateText()).not.toMatch(/aws-marketplace|CallWithBearerToken|bedrock:\*|"Action": "\*"|Create|Delete|Put|Update|Tag/u);
  });
  it("the words to a company with an older role name the exact statement, and the docs page shows it", () => {
    const docs = readFileSync(new URL("../../docs/bedrock/README.md", import.meta.url), "utf8");
    const words = sourceMessage("role_needs_update");
    for (const action of BEDROCK_DISCOVERY_ACTIONS) { expect(words).toContain(action); expect(docs).toContain(action); }
    expect(docs).toContain('"Sid": "ListModelsReadOnly"');
    expect(docs).toMatch(/update your Rovara role/u);
  });
});

describe("a model that is not Claude is called through Converse", () => {
  const body = (extra: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ model: "x", max_tokens: 8000, messages: [{ role: "user", content: "hi" }], tools: [{ name: "t", description: "d", input_schema: { type: "object", properties: {} } }], ...extra }));
  const call = (extra: Record<string, unknown> = {}) => ({ ok: true as const, hasTools: true, inputBounded: true, model: NOVA, maxTokens: 8000, streaming: false, bytes: body(extra), headers: { "x-api-key": "dummy" } });
  it("sends the picked id on the Converse path, with no cache markers, held to the model's own output limit, and drops the caller's own headers", () => {
    const sent = converseCall(call(), NOVA, 5000, BYO_BEDROCK_FEATURE);
    expect(sent).toMatchObject({ ok: true, model: NOVA, maxTokens: 5000, usesPromptCache: false, path: `/model/${encodeURIComponent(NOVA)}/converse`, headers: { "content-type": "application/json" } });
    expect(JSON.parse((sent as { bytes: Buffer }).bytes.toString("utf8"))).toMatchObject({ inferenceConfig: { maxTokens: 5000 } });
    expect(converseCall({ ...call(), streaming: true }, NOVA, undefined, BYO_BEDROCK_FEATURE)).toMatchObject({ path: `/model/${encodeURIComponent(NOVA)}/converse-stream` });
  });
  it("a request Converse cannot carry is refused in plain words, never silently changed", () => {
    expect(converseCall(call({ tool_choice: { type: "auto", disable_parallel_tool_use: true } }), NOVA, undefined, BYO_BEDROCK_FEATURE)).toBe(BYO_BEDROCK_FEATURE);
    expect(BYO_BEDROCK_FEATURE.message).toMatch(/text and tools/u);
  });
  it("a `global.` id is sent only when the connection allows global routing; Rovara's own account never sends one", () => {
    const g = "global.amazon.nova-pro-v1:0";
    expect(() => bedrockConversePath(g, false)).toThrow();
    expect(bedrockConversePath(g, false, true)).toBe(`/model/${encodeURIComponent(g)}/converse`);
    expect(() => converseCall(call(), g, undefined, BYO_BEDROCK_FEATURE)).toThrow();
    expect(converseCall(call(), g, undefined, BYO_BEDROCK_FEATURE, true)).toMatchObject({ path: `/model/${encodeURIComponent(g)}/converse` });
    // Rovara's own list never names a global profile: its guard refuses an id that is not in its allow-list, whatever it says.
    expect(rovaraGuard({ ...call(), model: "x" }, { models: new Map([["x", NOVA]]), maxOutputTokens: () => undefined })).toMatchObject({ ok: true, model: NOVA });
    expect(() => rovaraGuard({ ...call(), model: "x" }, { models: new Map([["x", g]]), maxOutputTokens: () => undefined })).toThrow();
  });
  it("the transport sends a global profile only when it was built for a company's own Bedrock", async () => {
    let reached = 0;
    const make = (allowGlobalConverse?: boolean) => createBedrockTransport({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), request: (() => { reached++; throw new Error("would send"); }), ...(allowGlobalConverse === undefined ? {} : { allowGlobalConverse }) });
    const input = { path: `/model/${encodeURIComponent("global.amazon.nova-pro-v1:0")}/converse`, body: new Uint8Array(), headers: {}, signal: new AbortController().signal } as never;
    await expect(make()(input)).rejects.toBeInstanceOf(NotSentError);
    await expect(make(false)(input)).rejects.toBeInstanceOf(NotSentError);
    // Built for a company's own Bedrock it gets past the id check and reaches the (fake) network request.
    expect(reached).toBe(0);
    await make(true)(input).catch(() => undefined);
    expect(reached).toBe(1);
  });
});

describe("the agents' offered list for a company on its own Bedrock", () => {
  const byo = (models: Record<string, string>) => ({ connection: async () => ({ row: {} as never, connection: { scheme: "assume_role" as const, roleArn: ROLE, region: "us-west-2", models, allowGlobal: true } }) });
  it("names every model the company picked, Claude by its name and any other maker by its id", async () => {
    const picked = { "claude-sonnet-5-5": SONNET, [NOVA]: NOVA, "global.amazon.nova-lite-v1:0": "global.amazon.nova-lite-v1:0" };
    // byoModels is the whole connection map (metering prices every name that stands for the same id), so the offered names are a subset of it.
    expect(await offeredByoModels(byo(picked), "iss", A)).toEqual({ ok: true, models: ["claude-sonnet-5-5", NOVA, "global.amazon.nova-lite-v1:0"], byoModels: new Map(Object.entries(picked)) });
    expect(await offeredByoModels(byo({}), "iss", A)).toBe(OFFERED_EMPTY);
  });
});
