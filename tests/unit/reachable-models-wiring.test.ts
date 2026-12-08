// C-DISCOVER pre-review (m2): the wiring of one company's own Bedrock role and own endpoint into the refresh. The promise: the role is assumed for the company in the call (never another's), a refused role is the
// fixed `role_refused` word and reaches nothing, the role's own agent names decide what is "allowed", and an endpoint address the agent route's guard refuses is never read and never sent a key. Fakes only.
import { describe, expect, it } from "vitest";
import { reachableAdapters } from "../../packages/model-gateway/src/reachable-models-wiring.js";
import { refreshReachable } from "../../packages/model-gateway/src/reachable-models-refresh.js";
import { MemoryReachableStore } from "../../packages/model-gateway/src/reachable-models-store.js";
import type { JsonFetch } from "../../packages/model-gateway/src/model-catalog-ports.js";
import type { LearningKeySource } from "../../packages/model-gateway/src/learning-route.js";
import type { ByoBedrock } from "../../packages/model-gateway/src/agent-ai.js";
import { parseBedrockConnect } from "../../packages/model-gateway/src/bedrock-byo.js";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const A = `org_${"a".repeat(20)}`, B = `org_${"b".repeat(20)}`;
const ISS = "https://install.example/v1/auth";
const KEY = ["sk", "endpoint", "key123456"].join("-");
const connectionFor = (cid: string) => parseBedrockConnect(JSON.stringify({ scheme: "assume_role", roleArn: `arn:aws:iam::111111111111:role/RovaraBedrockInvoke-${cid}`, region: "us-west-2", models: { "claude-sonnet-5-5": "us.anthropic.claude-sonnet-5-5" }, allowGlobal: false }))!;
const row = (cid: string) => ({ iss: ISS, cid }) as never;
const awsList = { modelSummaries: [{ modelId: "anthropic.claude-sonnet-5-5", providerName: "Anthropic", modelName: "Claude", outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["INFERENCE_PROFILE"], modelLifecycle: { status: "ACTIVE" } }], inferenceProfileSummaries: [{ inferenceProfileId: "us.anthropic.claude-sonnet-5-5", status: "ACTIVE", type: "SYSTEM_DEFINED" }] };

describe("the company's own Bedrock role", () => {
  const keys: LearningKeySource = { connected: async () => false, keyFor: async () => undefined };
  it("assumes the role of the company in the call only, and signs the control-plane reads with that session", async () => {
    const assumed: string[] = []; const asked: string[] = [];
    const byo: Pick<ByoBedrock, "connection" | "sessions"> = {
      connection: async (_iss, cid) => { asked.push(cid); return { row: row(cid), connection: connectionFor(cid) }; },
      sessions: { forget: () => undefined, credentials: async (r) => { assumed.push((r as unknown as { cid: string }).cid); return { ok: true, credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real", sessionToken: "test-session" } }; } },
    };
    const seen: Array<{ method: string; host: string; path: string; signed: boolean }> = [];
    const http: JsonFetch = async (request) => { const url = new URL(request.url); seen.push({ method: request.method, host: url.hostname, path: url.pathname, signed: /^AWS4-HMAC-SHA256 /u.test(request.headers.authorization ?? "") }); return { status: 200, json: url.pathname === "/foundation-model-availability/anthropic.claude-sonnet-5-5" ? { agreementAvailability: { status: "AVAILABLE" }, authorizationStatus: "AUTHORIZED", entitlementAvailability: "AVAILABLE", regionAvailability: "AVAILABLE" } : awsList }; };
    const adapters = await reachableAdapters({ keys, byo, http, now: () => NOW })(ISS, A);
    expect(adapters.map((a) => a.source)).toEqual(["bedrock"]);
    const read = await adapters[0]!.read(NOW, new AbortController().signal);
    expect(read).toMatchObject({ state: "ok", region: "us-west-2" });
    expect(read.models.map((m) => [m.name, m.id, m.availability.state])).toEqual([["claude-sonnet-5-5", "us.anthropic.claude-sonnet-5-5", "ready"]]);
    expect(asked).toEqual([A]); expect(assumed).toEqual([A, A, A]);
    expect(seen.every((s) => s.method === "GET" && s.host === "bedrock.us-west-2.amazonaws.com" && s.signed)).toBe(true);
    expect(seen.map((s) => s.path)).toContain("/foundation-model-availability/anthropic.claude-sonnet-5-5");
  });
  it("a role AWS refused is the fixed role_refused word and reaches nothing; an unreachable one only says it did not answer", async () => {
    const byo = (reason: "refused" | "unavailable"): Pick<ByoBedrock, "connection" | "sessions"> => ({
      connection: async (_iss, cid) => ({ row: row(cid), connection: connectionFor(cid) }),
      sessions: { forget: () => undefined, credentials: async () => ({ ok: false, reason }) },
    });
    const http: JsonFetch = async () => { throw new Error("no call may be made without a session"); };
    for (const [reason, expected] of [["refused", "role_refused"], ["unavailable", "list_unavailable"]] as const) {
      const adapters = await reachableAdapters({ keys, byo: byo(reason), http, now: () => NOW })(ISS, B);
      const snap = await refreshReachable({ store: new MemoryReachableStore(), now: () => NOW, adapters: async () => adapters }, ISS, B);
      expect(snap.sources[0]).toMatchObject({ source: "bedrock", state: "failed", reason: expected });
      expect(snap.models).toEqual([]);
    }
  });
  it("a company with no Bedrock connection gets no Bedrock adapter", async () => {
    const byo: Pick<ByoBedrock, "connection" | "sessions"> = { connection: async () => undefined, sessions: { forget: () => undefined, credentials: async () => { throw new Error("never"); } } };
    expect(await reachableAdapters({ keys, byo, http: async () => ({ status: 200, json: {} }) })(ISS, A)).toEqual([]);
  });
});

describe("the company's own endpoint", () => {
  const endpointKeys = (baseUrl: string): LearningKeySource => ({
    connected: async (_iss, _cid, provider) => provider === "endpoint",
    keyFor: async (_iss, _cid, provider) => (provider === "endpoint" ? JSON.stringify({ scheme: "openai_compatible", baseUrl, key: KEY, models: [{ name: "my-model", catalog: { provider: "openai", modelId: "gpt-5.1" } }] }) : undefined),
  });
  it("an address the agent route's guard refuses (private, loopback, link-local, plain http, a port) offers nothing and is never called", async () => {
    let calls = 0;
    const http: JsonFetch = async () => { calls++; return { status: 200, json: {} }; };
    for (const baseUrl of ["https://10.0.0.5/v1", "https://127.0.0.1/v1", "https://169.254.169.254/v1", "http://models.example.com/v1", "https://models.example.com:8443/v1", "https://localhost/v1", "https://intranet.corp/v1"]) {
      expect(await reachableAdapters({ keys: endpointKeys(baseUrl), http })(ISS, A), baseUrl).toEqual([]);
    }
    expect(calls).toBe(0);
  });
});
