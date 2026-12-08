// MODELS BY SOURCE (2026-12-08): the offered list also says which source offers which model, so an admin sees which source would run and pay for each. The groups are in the company's saved
// order, a model is under the FIRST source that offers it (the one the agent route admits a call on) and is not repeated under a later one, the pin and switched-on rules are the flat list's own,
// and only a reader that asks (x-rovara-offered-groups) gets them: the offered list is strict, so every older broker is answered exactly as before.
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { randomUUID, sign } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { AgentAiSource, AgentAiSourceReader } from "../../packages/model-gateway/src/agent-ai.js";
import { StaticInstallRegistry } from "../../packages/model-gateway/src/installs.js";
import { ANTHROPIC_KEY_AGENT_MODELS, answerOfferedModels, OFFERED_FACTS_HEADER, OFFERED_FACTS_HEADER_VALUE, OFFERED_GROUPS_HEADER, OFFERED_GROUPS_HEADER_VALUE, OFFERED_SOURCE_LABEL_KEYS, SERVICE_TOKEN_AUDIENCE, SERVICE_TOKEN_KIND, SERVICE_TOKEN_SECONDS, SERVICE_TOKEN_TYPE, type OfferedModelsHandlerOptions } from "../../packages/model-gateway/src/offered-models.js";
import { createSignedTokenVerifier } from "../../packages/model-gateway/src/token.js";
import { OFFERED_GROUPS_HEADER as CODE_GROUPS_HEADER, OFFERED_GROUPS_HEADER_VALUE as CODE_GROUPS_VALUE, OFFERED_SOURCE_LABEL_KEYS as CODE_LABEL_KEYS, OfferedAgentModelsSchema } from "../../packages/contracts/src/agent-model-choice.js";
import { claims, jwk, keys, kid, now } from "./model-gateway-fixture.js";

const cid = claims.cid;
const secs = now / 1000;
const NOVA = "us.amazon.nova-pro-v1:0";
const mintService = (changes: Record<string, unknown> = {}): string => {
  const body = { iss: claims.iss, aud: SERVICE_TOKEN_AUDIENCE, jti: randomUUID(), iat: secs, nbf: secs - 30, exp: secs + SERVICE_TOKEN_SECONDS, cid, ...changes };
  const input = [JSON.stringify({ alg: "RS256", typ: SERVICE_TOKEN_TYPE, kid }), JSON.stringify(body)].map((v) => Buffer.from(v).toString("base64url")).join(".");
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), keys.privateKey).toString("base64url")}`;
};
const verify = () => createSignedTokenVerifier({ registry: new StaticInstallRegistry([{ issuer: claims.iss, jwksUrl: `${claims.iss}/.well-known/jwks.json`, taskKids: [kid] }]), readJwks: async () => [jwk], now: () => now }, SERVICE_TOKEN_KIND);

class Order implements AgentAiSourceReader {
  constructor(private readonly order: { source: AgentAiSource; fallback: AgentAiSource[] } | undefined) {}
  async sourceFor(): Promise<AgentAiSource | undefined> { return this.order?.source; }
  async orderFor() { return this.order; }
}
/** Own Bedrock holds Sonnet and Qwen; Rovara's AI holds Haiku, Sonnet and Nova; the Anthropic key holds Anthropic's five. Sonnet and Haiku are offered by more than one source. */
function setup(order: { source: AgentAiSource; fallback: AgentAiSource[] } | undefined, extra: Partial<OfferedModelsHandlerOptions> = {}): OfferedModelsHandlerOptions {
  return {
    verify: verify(), sources: new Order(order), disabled: new Set(), now: () => now,
    rovara: { models: new Map([["claude-haiku-5-5", "us.anthropic.claude-haiku-5-5-v1:0"], ["claude-sonnet-5-5", "us.anthropic.claude-sonnet-5-5-v1:0"], [NOVA, NOVA]]) },
    keys: { connected: async () => true, bedrockConnected: async () => true },
    byo: { connection: async () => ({ row: {} as never, connection: { scheme: "assume_role", roleArn: "arn:aws:iam::111122223333:role/RovaraBedrockInvoke-x", region: "us-west-2", models: { "claude-sonnet-5-5": "us.anthropic.claude-sonnet-5-5", "qwen.qwen3-coder-480b-a35b-v1:0": "qwen.qwen3-coder-480b-a35b-v1:0" }, allowGlobal: false } as const }) },
    ...extra,
  };
}
const ask = (opts: OfferedModelsHandlerOptions, headers: Record<string, string>, token = mintService()) =>
  answerOfferedModels(opts, { method: "GET", url: `/v1/service/companies/${cid}/offered-models`, headers: { authorization: `Bearer ${token}`, ...headers } });
const withGroups = { [OFFERED_FACTS_HEADER]: OFFERED_FACTS_HEADER_VALUE, [OFFERED_GROUPS_HEADER]: OFFERED_GROUPS_HEADER_VALUE };
type Body = { models: Array<{ model: string }>; sources?: Array<{ source: string; labelKey: string; models: string[] }> };
const names = (body: unknown) => (body as Body).models.map((m) => m.model);
const groupsOf = (body: unknown) => (body as Body).sources;
const THREE: { source: AgentAiSource; fallback: AgentAiSource[] } = { source: "bedrock_byo", fallback: ["rovara", "anthropic_key"] };

describe("the offered list, grouped by source", () => {
  it("one group per usable source in the company's saved order, each with its own label word", async () => {
    const answer = await ask(setup(THREE), withGroups);
    expect(answer.status).toBe(200);
    expect(groupsOf(answer.body)!.map((g) => [g.source, g.labelKey])).toEqual([["bedrock_byo", "own_bedrock"], ["rovara", "rovara_ai"], ["anthropic_key", "own_anthropic_key"]]);
    // A different saved order gives a different group order, never a fixed one.
    const reversed = await ask(setup({ source: "anthropic_key", fallback: ["rovara", "bedrock_byo"] }), withGroups);
    expect(groupsOf(reversed.body)!.map((g) => g.source)).toEqual(["anthropic_key", "rovara", "bedrock_byo"]);
  });
  it("a model is under the FIRST source that offers it and is not repeated under a later one (the source that would run it)", async () => {
    const groups = groupsOf((await ask(setup(THREE), withGroups)).body)!;
    expect(groups[0]!.models).toEqual(["claude-sonnet-5-5", "qwen.qwen3-coder-480b-a35b-v1:0"]);
    // Rovara's AI also offers Sonnet, but own Bedrock is first in the order: Sonnet is not listed again.
    expect(groups[1]!.models).toEqual(["claude-haiku-5-5", NOVA]);
    // The Anthropic key offers its five; Sonnet (own Bedrock) and Haiku 5.5 (Rovara's AI) are already placed.
    expect(groups[2]!.models).toEqual(ANTHROPIC_KEY_AGENT_MODELS.filter((name) => name !== "claude-sonnet-5-5" && name !== "claude-haiku-5-5"));
    const all = groups.flatMap((g) => g.models);
    expect(new Set(all).size).toBe(all.length);
  });
  it("with the order reversed the same model moves to the source now first (Sonnet runs on Rovara's AI, not own Bedrock)", async () => {
    const groups = groupsOf((await ask(setup({ source: "rovara", fallback: ["bedrock_byo"] }), withGroups)).body)!;
    expect(groups[0]!.models).toContain("claude-sonnet-5-5");
    expect(groups[1]!.models).toEqual(["qwen.qwen3-coder-480b-a35b-v1:0"]);
  });
  it("the groups are exactly the flat list, in the same order, each name once", async () => {
    const answer = await ask(setup(THREE), withGroups);
    expect(groupsOf(answer.body)!.flatMap((g) => g.models)).toEqual(names(answer.body));
  });
  it("applies the flat list's own rules: a pin leaves a source out; a source not connected has no group; one that serves nothing has none", async () => {
    const pinned = await ask(setup(THREE), withGroups, mintService({ srcs: ["rovara", "anthropic_key"] }));
    expect(groupsOf(pinned.body)!.map((g) => g.source)).toEqual(["rovara", "anthropic_key"]);
    expect(names(pinned.body)).not.toContain("qwen.qwen3-coder-480b-a35b-v1:0");
    const noKey = await ask(setup(THREE, { keys: { connected: async () => false, bedrockConnected: async () => true } }), withGroups);
    expect(groupsOf(noKey.body)!.map((g) => g.source)).toEqual(["bedrock_byo", "rovara"]);
    const noByo = await ask(setup(THREE, { byo: { connection: async () => undefined } }), withGroups);
    expect(groupsOf(noByo.body)!.map((g) => g.source)).toEqual(["rovara", "anthropic_key"]);
    // An install that names its kinds without Bedrock has own Bedrock switched off: no group for it, as in the flat list.
    const off = await ask(setup(THREE, { switchedOn: new Set(["anthropic"]) }), withGroups);
    expect(groupsOf(off.body)!.map((g) => g.source)).toEqual(["rovara", "anthropic_key"]);
    expect(names(off.body)).not.toContain("qwen.qwen3-coder-480b-a35b-v1:0");
  });
  it("one source is one group; no saved choice is the company's own Anthropic key group (company-key mode)", async () => {
    const one = await ask(setup({ source: "rovara", fallback: [] }), withGroups);
    expect(groupsOf(one.body)).toEqual([{ source: "rovara", labelKey: "rovara_ai", models: ["claude-haiku-5-5", "claude-sonnet-5-5", NOVA] }]);
    const none = await ask(setup(undefined), withGroups, mintService());
    expect(groupsOf(none.body)).toEqual([{ source: "anthropic_key", labelKey: "own_anthropic_key", models: [...ANTHROPIC_KEY_AGENT_MODELS] }]);
  });
  it("every source has a label word, the same as Code's", () => {
    expect(OFFERED_SOURCE_LABEL_KEYS).toEqual(CODE_LABEL_KEYS);
    expect(Object.keys(OFFERED_SOURCE_LABEL_KEYS).sort()).toEqual(["anthropic_key", "bedrock_byo", "custom_endpoint", "openai_key", "openrouter_key", "rovara"]);
  });
  it("a group is cut with the rows when the answer must fit its size limit, and an emptied group goes", async () => {
    const full = await ask(setup(THREE), withGroups);
    const total = names(full.body).length;
    const small = await ask(setup(THREE, { bodyMaxBytes: JSON.stringify(full.body).length - 400 }), withGroups);
    expect(names(small.body).length).toBeLessThan(total);
    expect(groupsOf(small.body)!.flatMap((g) => g.models)).toEqual(names(small.body));
    for (const g of groupsOf(small.body)!) expect(g.models.length).toBeGreaterThan(0);
  });
});

describe("only a reader that asks gets the groups (every older broker is answered as before)", () => {
  it("without the header the answer has no `sources`, with or without the facts header, and its rows are unchanged", async () => {
    const asked = await ask(setup(THREE), withGroups);
    for (const headers of [{}, { [OFFERED_FACTS_HEADER]: OFFERED_FACTS_HEADER_VALUE }]) {
      const old = await ask(setup(THREE), headers);
      expect(Object.keys(old.body as object)).not.toContain("sources");
      expect(names(old.body)).toEqual(names(asked.body));
    }
    // Asking for the groups alone changes nothing else in the answer.
    expect(JSON.stringify({ ...(asked.body as object), sources: undefined })).toBe(JSON.stringify((await ask(setup(THREE), { [OFFERED_FACTS_HEADER]: OFFERED_FACTS_HEADER_VALUE })).body));
  });
  it("the header words are Code's", () => {
    expect([OFFERED_GROUPS_HEADER, OFFERED_GROUPS_HEADER_VALUE]).toEqual([CODE_GROUPS_HEADER, CODE_GROUPS_VALUE]);
    expect(OFFERED_GROUPS_HEADER).toBe("x-rovara-offered-groups");
  });
  it("the grouped answer is the contract Code's reader parses", async () => {
    const answer = await ask(setup(THREE), withGroups);
    const parsed = OfferedAgentModelsSchema.safeParse(JSON.parse(JSON.stringify(answer.body)));
    expect(parsed.success).toBe(true);
    expect(OfferedAgentModelsSchema.safeParse(JSON.parse(JSON.stringify((await ask(setup(THREE), {})).body))).success).toBe(true);
  });
});
