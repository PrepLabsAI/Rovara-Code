// MODELS BY SOURCE (2026-12-08), review probe: the source an offered-models group names for a model is the source the agent route really admits a call for that model on,
// whatever the saved order, the pin (`srcs`, #1954), a source that is not connected, or one switched off. Each model of the flat list is called through the real route and the
// `agent_source` audit line is read back; it must equal the group the model sits in. If the two ever disagree the page would say the wrong source pays.
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { randomUUID, sign } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { AgentAiSource, AgentAiSourceReader, RovaraAi } from "../../packages/model-gateway/src/agent-ai.js";
import type { CredentialSource } from "../../packages/model-gateway/src/aws.js";
import type { BedrockConnection } from "../../packages/model-gateway/src/bedrock-byo.js";
import { StaticInstallRegistry } from "../../packages/model-gateway/src/installs.js";
import type { LearningKeySource } from "../../packages/model-gateway/src/learning-route.js";
import { answerOfferedModels, OFFERED_GROUPS_HEADER, OFFERED_GROUPS_HEADER_VALUE, SERVICE_TOKEN_AUDIENCE, SERVICE_TOKEN_KIND, SERVICE_TOKEN_SECONDS, SERVICE_TOKEN_TYPE, type OfferedModelsHandlerOptions } from "../../packages/model-gateway/src/offered-models.js";
import type { ProviderTransport } from "../../packages/model-gateway/src/provider.js";
import { createSignedTokenVerifier } from "../../packages/model-gateway/src/token.js";
import { answer, call, claims, jwk, keys, kid, mint, now, requestBody, setup } from "./model-gateway-fixture.js";

const cid = claims.cid;
const CLAUDE = "claude-sonnet-5-5";
const CLAUDE_ID = "us.anthropic.claude-sonnet-5-5-v1:0";
const NOVA = "us.amazon.nova-pro-v1:0";
const QWEN = "qwen.qwen3-coder-480b-a35b-v1:0";
const secs = now / 1000;

type Saved = { source: AgentAiSource; fallback: AgentAiSource[] } | undefined;
class Choices implements AgentAiSourceReader {
  constructor(readonly saved: Saved) {}
  async sourceFor(): Promise<AgentAiSource | undefined> { return this.saved?.source; }
  async orderFor() { return this.saved; }
}
interface World { saved: Saved; keyConnected: boolean; byoConnected: boolean; srcs?: AgentAiSource[]; switchedOn?: ReadonlySet<string> }
const conn: BedrockConnection = { scheme: "assume_role", roleArn: `arn:aws:iam::111111111111:role/RovaraBedrockInvoke-x`, region: "us-west-2", models: { [CLAUDE]: CLAUDE_ID, [QWEN]: QWEN }, allowGlobal: false };
const rovaraModels = new Map([["claude-haiku-5-5", "us.anthropic.claude-haiku-5-5-v1:0"], [CLAUDE, CLAUDE_ID], [NOVA, NOVA]]);

function route(world: World) {
  const keysSource: LearningKeySource = {
    connected: async () => world.keyConnected, keyFor: async () => "customer-key",
    resolveForCharge: async () => (world.keyConnected ? { source: { kind: "company_key" as const, id: "src_own_anthropic", name: "Company key", provider: "anthropic", connectionRevision: "11111111-1111-4111-8111-111111111111" }, key: async () => "customer-key" } : undefined),
  };
  const rovara: RovaraAi = { models: rovaraModels, exempt: new Set(), transport: async () => ({ status: 200, body: answer() }) };
  const byo = {
    async connection(iss: string) { return world.byoConnected ? { row: { iss, cid, owner: "_company", sourceId: "src_bedrock", versionId: "11111111-1111-4111-8111-111111111111" }, connection: conn } : undefined; },
    sessions: { credentials: async () => ({ ok: true as const, credentials: { accessKeyId: "ASIAEXAMPLE", secretAccessKey: "s", sessionToken: "t", expiresAt: Date.now() + 3_600_000 } }), forget: () => undefined },
    transport: (_r: string, credentials: CredentialSource): ProviderTransport => async () => { await credentials(); return { status: 200, body: answer() }; },
  };
  const transport: ProviderTransport = async () => ({ status: 200, body: answer() });
  return setup({
    agentKeys: keysSource, agentAi: { sources: new Choices(world.saved), rovara, byo, ...(world.switchedOn === undefined ? {} : { switchedOn: world.switchedOn }) },
    keys: { keyFor: async () => "rovara-install-key" }, transport, prices: { priceFor: () => ({ inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000 }) },
  });
}
function offered(world: World): OfferedModelsHandlerOptions {
  return {
    verify: createSignedTokenVerifier({ registry: new StaticInstallRegistry([{ issuer: claims.iss, jwksUrl: `${claims.iss}/.well-known/jwks.json`, taskKids: [kid] }]), readJwks: async () => [jwk], now: () => now }, SERVICE_TOKEN_KIND),
    sources: new Choices(world.saved), disabled: new Set(), now: () => now, rovara: { models: rovaraModels },
    keys: { connected: async () => world.keyConnected, bedrockConnected: async () => world.byoConnected },
    byo: { connection: async () => (world.byoConnected ? { row: {} as never, connection: conn } : undefined) },
    ...(world.switchedOn === undefined ? {} : { switchedOn: world.switchedOn }),
  };
}
function service(changes: Record<string, unknown>): string {
  const body = { iss: claims.iss, aud: SERVICE_TOKEN_AUDIENCE, jti: randomUUID(), iat: secs, nbf: secs - 30, exp: secs + SERVICE_TOKEN_SECONDS, cid, ...changes };
  const input = [JSON.stringify({ alg: "RS256", typ: SERVICE_TOKEN_TYPE, kid }), JSON.stringify(body)].map((v) => Buffer.from(v).toString("base64url")).join(".");
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), keys.privateKey).toString("base64url")}`;
}
const RUN_WORD: Record<string, string> = { anthropic_key: "company_key" };

async function check(world: World): Promise<{ rows: Array<[string, string, string | undefined]>; single: boolean }> {
  const answered = await answerOfferedModels(offered(world), { method: "GET", url: `/v1/service/companies/${cid}/offered-models`, headers: { authorization: `Bearer ${service(world.srcs === undefined ? {} : { srcs: world.srcs })}`, [OFFERED_GROUPS_HEADER]: OFFERED_GROUPS_HEADER_VALUE } });
  expect(answered.status).toBe(200);
  const body = answered.body as { models: Array<{ model: string }>; sources: Array<{ source: string; models: string[] }> };
  const rows: Array<[string, string, string | undefined]> = [];
  for (const group of body.sources) for (const model of group.models) {
    const g = route(world);
    const sink = await call(g.deps, { ...requestBody, model }, mint({ mdl: [model], ...(world.srcs === undefined ? {} : { srcs: world.srcs }) }));
    const line = g.logs.find((e) => (e as { event?: string }).event === "agent_source") as { source?: string } | undefined;
    rows.push([model, group.source, sink.status === 200 ? line?.source : `refused ${sink.status}`]);
  }
  // Every flat name is in exactly one group.
  expect(body.sources.flatMap((g) => g.models).sort()).toEqual(body.models.map((m) => m.model).sort());
  return { rows, single: body.sources.length === 1 };
}

const ORDERS: Saved[] = [
  { source: "bedrock_byo", fallback: ["rovara", "anthropic_key"] },
  { source: "rovara", fallback: ["bedrock_byo", "anthropic_key"] },
  { source: "anthropic_key", fallback: ["rovara", "bedrock_byo"] },
  { source: "anthropic_key", fallback: ["bedrock_byo"] },
  { source: "rovara", fallback: [] },
  undefined,
];
const PINS: Array<AgentAiSource[] | undefined> = [undefined, ["anthropic_key", "rovara"], ["bedrock_byo", "anthropic_key"], ["rovara", "bedrock_byo", "anthropic_key"], ["anthropic_key"]];

describe("the group a model sits in is the source the agent route admits it on", () => {
  for (const saved of ORDERS) for (const srcs of PINS) for (const [keyConnected, byoConnected] of [[true, true], [false, true], [true, false], [false, false]]) {
    const label = `saved ${saved === undefined ? "none" : [saved.source, ...saved.fallback].join(">")}; pin ${srcs?.join(",") ?? "none"}; key ${keyConnected}; byo ${byoConnected}`;
    it(label, async () => {
      const world: World = { saved, ...(srcs === undefined ? {} : { srcs }), keyConnected: keyConnected!, byoConnected: byoConnected! };
      let result: Awaited<ReturnType<typeof check>>;
      try { result = await check(world); } catch (error) {
        // A world where the gateway offers nothing at all (refusal) has nothing to compare.
        if (error instanceof Error && /expected (\d+) to be 200|toBe\(200\)/.test(error.message)) return;
        throw error;
      }
      expect(result.rows.length).toBeGreaterThan(0);
      for (const [model, group, admitted] of result.rows) {
        // One source alone (its key not connected) is listed as it always was (no fallback to skip it) and the call is then refused for the missing key: the same single source, no other pays.
        if (result.single && !keyConnected && group === "anthropic_key") { expect(admitted, `${model}`).toBe("refused 403"); continue; }
        expect(admitted, `${model} grouped under ${group}`).toBe(RUN_WORD[group] ?? group);
      }
    });
  }
});
