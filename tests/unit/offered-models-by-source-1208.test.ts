// MODELS BY SOURCE (2026-12-08), Code's side: the contract of the grouped list, the broker's reader asking for it, the view holding it with the list, and `GET /v1/app/agent-models` passing it on as `offered.sources`.
// A gateway older than the groups sends none: the page then reads exactly as before (the flat list alone).
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { OFFERED_AGENT_MODELS_BODY_MAX_BYTES, OFFERED_GROUPS_HEADER, OFFERED_GROUPS_HEADER_VALUE, OFFERED_SOURCE_LABEL_KEYS, OfferedAgentModelsSchema, TASK_KEY_PURPOSE, type OrgId } from "@agentx/contracts";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { createCoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { createCoreDevRoutes, type CoreDevWiring, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { AGENT_MODELS_PATH } from "../../packages/broker/src/core-host/agent-model-routes.js";
import { createAgentModelChoice, createOfferedModelsView } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { offeredModelsReader } from "../../packages/broker/src/core-host/offered-models-http.js";
import type { TokenSigner } from "../../packages/broker/src/developer/tokens.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { FAKE_COMPANY, createFakeWorld } from "../support/core-host-fakes.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

const GROUPED = {
  version: 1,
  models: [{ model: "claude-sonnet-5-5" }, { model: "qwen.qwen3-coder-480b-a35b-v1:0" }, { model: "claude-haiku-5-5" }, { model: "us.amazon.nova-pro-v1:0" }, { model: "claude-opus-5-5" }],
  sources: [
    { source: "bedrock_byo", labelKey: "own_bedrock", models: ["claude-sonnet-5-5", "qwen.qwen3-coder-480b-a35b-v1:0"] },
    { source: "rovara", labelKey: "rovara_ai", models: ["claude-haiku-5-5", "us.amazon.nova-pro-v1:0"] },
    { source: "anthropic_key", labelKey: "own_anthropic_key", models: ["claude-opus-5-5"] },
  ],
};
const FLAT = { version: 1, models: GROUPED.models };

describe("the contract of the grouped list", () => {
  it("takes the groups beside the flat list, and a list without them", () => {
    expect(OfferedAgentModelsSchema.safeParse(GROUPED).success).toBe(true);
    expect(OfferedAgentModelsSchema.safeParse(FLAT).success).toBe(true);
  });
  it("has one label word per source, and refuses a label that is not the source's own", () => {
    expect(OFFERED_SOURCE_LABEL_KEYS).toEqual({ rovara: "rovara_ai", anthropic_key: "own_anthropic_key", bedrock_byo: "own_bedrock", openai_key: "own_openai_key", openrouter_key: "own_openrouter_key", custom_endpoint: "own_endpoint" });
    const wrong = { ...GROUPED, sources: [{ ...GROUPED.sources[0]!, labelKey: "rovara_ai" }] };
    expect(OfferedAgentModelsSchema.safeParse(wrong).success).toBe(false);
  });
  it("refuses a group that names an unlisted model, a model in two groups, a source twice, an empty group, an unknown source or an extra member", () => {
    const bad: unknown[] = [
      { ...GROUPED, sources: [{ source: "rovara", labelKey: "rovara_ai", models: ["not-listed"] }] },
      { ...GROUPED, sources: [GROUPED.sources[0], { source: "rovara", labelKey: "rovara_ai", models: ["claude-sonnet-5-5"] }] },
      { ...GROUPED, sources: [GROUPED.sources[1], { ...GROUPED.sources[1]!, models: ["claude-opus-5-5"] }] },
      { ...GROUPED, sources: [{ source: "rovara", labelKey: "rovara_ai", models: [] }] },
      { ...GROUPED, sources: [{ source: "mystery", labelKey: "rovara_ai", models: ["claude-opus-5-5"] }] },
      { ...GROUPED, sources: [{ ...GROUPED.sources[0]!, extra: true }] },
      { ...GROUPED, sources: [] },
    ];
    for (const value of bad) expect(OfferedAgentModelsSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
  });
  it("still fits the reader's size limit at the worst case (512 longest names, grouped)", () => {
    const name = (i: number) => `${"a".repeat(62)}/${String(i).padStart(3, "0")}${"b".repeat(59)}:${"c".repeat(31)}`;
    const long = "z".repeat(511);
    const models = Array.from({ length: 512 }, (_, i) => ({ model: name(i), displayName: "n".repeat(100), identity: { provider: "openrouter", sourceId: `s${long}`, connectionRevision: `r${long}`, modelId: name(i) }, maker: "m".repeat(64) }));
    const sources = [{ source: "openrouter_key", labelKey: "own_openrouter_key", models: models.map((entry) => entry.model) }];
    const body = JSON.stringify({ version: 1, models, sources });
    expect(OfferedAgentModelsSchema.safeParse({ version: 1, models, sources }).success).toBe(true);
    expect(body.length).toBeLessThanOrEqual(OFFERED_AGENT_MODELS_BODY_MAX_BYTES);
  });
});

describe("the broker's reader and view", () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const exported = pair.publicKey.export({ format: "jwk" }) as { n: string; e: string };
  const KID = createHash("sha256").update(pair.publicKey.export({ type: "spki", format: "der" })).digest("base64url").slice(0, 16);
  const signer: TokenSigner = { publicJwk: async () => ({ kty: "RSA", n: exported.n, e: exported.e, kid: KID, alg: "RS256", use: "sig", rovara_purpose: TASK_KEY_PURPOSE }) as never, sign: async (input) => sign("sha256", input, pair.privateKey) };
  const ORG = "org_bysource000000000000" as OrgId;
  const readerOver = (body: unknown) => {
    const seen: Array<Record<string, string>> = [];
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => { seen.push(init?.headers as Record<string, string>); return new Response(JSON.stringify(body), { status: 200 }); }) as unknown as typeof fetch;
    return { seen, reader: offeredModelsReader({ gatewayUrl: "https://gateway.example", issuer: "https://api.example/v1/auth", signer, fetch: fetchImpl, now: () => 1_800_000_000_000, timeoutMs: 100 }) };
  };
  it("asks the gateway for the groups (opt-in: an older broker never sends the header and is answered without them)", async () => {
    const r = readerOver(GROUPED);
    await r.reader.offered(ORG);
    expect(r.seen[0]![OFFERED_GROUPS_HEADER]).toBe(OFFERED_GROUPS_HEADER_VALUE);
    expect(OFFERED_GROUPS_HEADER).toBe("x-rovara-offered-groups");
  });
  it("holds the groups with the list from the same read, and a gateway older than the groups gives none", async () => {
    const reads = vi.fn(async () => GROUPED);
    const view = createOfferedModelsView({ reader: { offered: reads }, companyId: ORG, now: () => 1 });
    expect((await view.groups()) ?? []).toEqual(GROUPED.sources);
    expect((await view.list()).map((m) => m.model)).toEqual(GROUPED.models.map((m) => m.model));
    expect(reads).toHaveBeenCalledTimes(1);
    const old = createOfferedModelsView({ reader: { offered: async () => FLAT }, companyId: ORG, now: () => 1 });
    expect(await old.groups()).toBeUndefined();
    const broken = createOfferedModelsView({ reader: { offered: async () => ({ ...GROUPED, sources: [{ source: "rovara", labelKey: "rovara_ai", models: ["not-listed"] }] }) }, companyId: ORG, now: () => 1 });
    await expect(broken.groups()).rejects.toThrow();
  });
});

describe("GET /v1/app/agent-models", () => {
  function page(answer: unknown) {
    const world = createFakeWorld();
    const app = createCoreHostApp({
      modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
      runtime: () => ({ callbackSigningKey: Buffer.alloc(32, 7), access: createOwnerTaskAccess(), repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } }), ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const } }),
    });
    const choices = new Map<string, ReturnType<typeof createAgentModelChoice>>();
    const wiring = (runtime: { companyId: string; flow: { deps: { store: never; audit: never } } }): CoreDevWiring => {
      const companyId = runtime.companyId as never;
      if (!choices.has(companyId)) choices.set(companyId, createAgentModelChoice({ store: runtime.flow.deps.store, companyId, audit: runtime.flow.deps.audit, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId }), now: () => new Date(world.clock.now) }), reader: { offered: async () => answer }, defaultModel: async () => "claude-sonnet-5-5", now: () => world.clock.now, readTimeoutMs: 25 }));
      return { origin: () => "https://api.example", modelChoice: choices.get(companyId)!, scriptTokens: {} };
    };
    const routes = createCoreDevRoutes({ app, companyOf: async () => ({ companyId: FAKE_COMPANY, role: "member" }), wiring: (runtime) => wiring(runtime as never) });
    const caller: DeployedCaller = { principal: testOwnerPrincipal({ companyId: FAKE_COMPANY }), client: "web" };
    return async () => JSON.parse((await routes.route({ method: "GET", path: AGENT_MODELS_PATH, headers: {}, body: "" }, caller))!.body) as { offered: { version: number; models: Array<{ model: string }>; sources?: unknown } };
  }
  it("carries offered.sources, in the gateway's order, beside the whole flat list", async () => {
    const read = await page(GROUPED)();
    expect(read.offered.version).toBe(1);
    expect(read.offered.models.map((m) => m.model)).toEqual(GROUPED.models.map((m) => m.model));
    expect(read.offered.sources).toEqual(GROUPED.sources);
  });
  it("from a gateway older than the groups the answer is exactly as before: no offered.sources", async () => {
    const read = await page(FLAT)();
    expect(Object.keys(read.offered).sort()).toEqual(["models", "version"]);
  });
});
