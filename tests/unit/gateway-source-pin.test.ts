// SOURCE-PIN (Code side): the company's "Use AI from" choice, read from its own policy row and signed into every token Code sends the gateway; the capability probe that keeps the claim off a gateway that cannot read it.
import { describe, expect, it } from "vitest";
import { OrgIdSchema, parseTaskTokenClaims, type ModelSetup, type ModelRules } from "@agentx/contracts";
import { DEFAULT_MODEL_RULES } from "../../packages/contracts/src/app-model-selection.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { policyRow } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { hostedSourcePin, SOURCE_PIN_NOT_CONFIRMED } from "../../packages/broker/src/core-host/gateway-source-pin.js";
import { createGatewaySourcePinProbe, createGatewayTaskLimitProbe, type HealthGet } from "../../packages/broker/src/core-host/gateway-capabilities.js";
import { mintTaskToken, type TaskTokenDescription } from "../../packages/broker/src/core/model-gateway/token.js";
import { signServiceToken, offeredModelsReaderFromEnvironment, OFFERED_MODELS_AUDIENCE } from "../../packages/broker/src/core-host/offered-models-http.js";
import { CORE_AGENT_MODEL_VARIABLE, CORE_MODEL_GATEWAY_URL_VARIABLE } from "../../packages/broker/src/core-host/gateway-model-access.js";
import { claimVector, signingWorld } from "../support/model-gateway.js";

const COMPANY = "org_00000000000000000000";
const OTHER = "org_11111111111111111111";
const org = OrgIdSchema.parse(COMPANY);
const setup: ModelSetup = { pattern: "customize", stepUp: false, by: "someone", at: "2026-12-01T00:00:00.000Z" };
const rules = (sources: ModelRules["sources"]): ModelRules => ({ ...DEFAULT_MODEL_RULES, sources });
async function storeWith(sources: ModelRules["sources"], withSetup: boolean, id = org): Promise<MemoryDocumentStore> {
  const store = new MemoryDocumentStore();
  await store.put({ item: policyRow({ orgId: id, revision: 1, rules: rules(sources), pins: {}, ...(withSetup ? { setup } : {}), by: "someone", at: "2026-12-01T00:00:00.000Z" }) });
  return store;
}
const ready = async () => true;
const decode = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;

describe("hostedSourcePin: what the company's policy row says it allows", () => {
  it("'Only <source>' with a saved setup: exactly that source; 'everything' or no saved setup: no pin (legacy)", async () => {
    expect(await hostedSourcePin({ store: async () => storeWith(["anthropic_key"], true), supported: ready })(COMPANY)).toEqual(["anthropic_key"]);
    expect(await hostedSourcePin({ store: async () => storeWith(["bedrock_byo", "rovara"], true), supported: ready })(COMPANY)).toEqual(["bedrock_byo", "rovara"]);
    expect(await hostedSourcePin({ store: async () => storeWith("all", true), supported: ready })(COMPANY)).toBeUndefined();
    expect(await hostedSourcePin({ store: async () => storeWith(["anthropic_key"], false), supported: ready })(COMPANY)).toBeUndefined();
    expect(await hostedSourcePin({ store: async () => new MemoryDocumentStore(), supported: ready })(COMPANY)).toBeUndefined();
  });
  it("reads the company's own row each time: another company's choice is never used, and a change applies to the next read", async () => {
    const store = await storeWith(["anthropic_key"], true);
    const read = hostedSourcePin({ store: async () => store, supported: ready });
    expect(await read(COMPANY)).toEqual(["anthropic_key"]);
    expect(await read(OTHER)).toBeUndefined();
    await store.put({ item: policyRow({ orgId: org, revision: 2, rules: rules(["rovara"]), pins: {}, setup, by: "someone", at: "2026-12-02T00:00:00.000Z" }) });
    expect(await read(COMPANY)).toEqual(["rovara"]);
  });
  it("an empty list pins to none (fails closed at the gateway), and a name the gateway has no source for is dropped", async () => {
    expect(await hostedSourcePin({ store: async () => storeWith([], true), supported: ready })(COMPANY)).toEqual([]);
    expect(await hostedSourcePin({ store: async () => storeWith(["gemini"], true), supported: ready })(COMPANY)).toEqual([]);
  });
  it("a gateway not confirmed to read the claim: a pinned company's read is refused (never 'no pin'), and logged; a company with no pin is unaffected", async () => {
    const log: Array<Record<string, unknown>> = [];
    const read = hostedSourcePin({ store: async () => storeWith(["anthropic_key"], true), supported: async () => false, log: (entry) => { log.push(entry); } });
    await expect(read(COMPANY)).rejects.toThrow(SOURCE_PIN_NOT_CONFIRMED);
    expect(log).toEqual([{ event: "source_pin_refused", companyId: COMPANY, reason: "gateway_not_confirmed" }]);
    // The probe itself throwing is a no: refused the same way.
    await expect(hostedSourcePin({ store: async () => storeWith(["anthropic_key"], true), supported: async () => { throw new Error("down"); } })(COMPANY)).rejects.toThrow(SOURCE_PIN_NOT_CONFIRMED);
    expect(await hostedSourcePin({ store: async () => storeWith("all", true), supported: async () => false })(COMPANY)).toBeUndefined();
    expect(await hostedSourcePin({ store: async () => storeWith(["anthropic_key"], false), supported: async () => false })(COMPANY)).toBeUndefined();
  });
  it("a policy row that cannot be read is no answer: the read throws, it is never 'no pin'", async () => {
    const broken = { get: async () => { throw new Error("store down"); } };
    await expect(hostedSourcePin({ store: async () => broken, supported: ready })(COMPANY)).rejects.toThrow();
    await expect(hostedSourcePin({ store: async () => new MemoryDocumentStore(), supported: ready })("not-a-company")).rejects.toThrow();
  });
});

describe("the task token carries the pin, signed", () => {
  const v = claimVector();
  const operation = { workspaceId: v.ws, operationId: v.op, fence: 1 };
  const description: TaskTokenDescription = { companyId: v.cid, project: v.pid, person: v.per!, payer: v.pay, taskId: v.tid, step: v.stp, origin: "app", models: v.mdl };
  const mint = async (sourcePin: ((id: string) => Promise<readonly string[] | undefined>) | undefined) => {
    const w = signingWorld();
    const result = await mintTaskToken({ signer: w.signer, issuer: v.iss, now: () => v.iat * 1000, describer: { describe: async () => description }, ...(sourcePin === undefined ? {} : { sourcePin }) }, operation);
    return { claims: w.reference(result.token), token: result.token };
  };
  it("a pin is signed in as `srcs`, read for the company the description binds; no pin signs none; an empty list is signed as empty", async () => {
    const asked: string[] = [];
    const pinned = await mint(async (id) => { asked.push(id); return ["anthropic_key"]; });
    expect(pinned.claims?.srcs).toEqual(["anthropic_key"]);
    expect(asked).toEqual([v.cid]);
    expect(parseTaskTokenClaims(decode(pinned.token))?.srcs).toEqual(["anthropic_key"]);
    expect((await mint(async () => undefined)).claims).not.toHaveProperty("srcs");
    expect((await mint(undefined)).claims).not.toHaveProperty("srcs");
    expect((await mint(async () => []))?.claims?.srcs).toEqual([]);
  });
  it("a pin that cannot be read refuses the token; a pin that is not a source name is refused too (nothing is signed)", async () => {
    await expect(mint(async () => { throw new Error("policy unreadable"); })).rejects.toThrow();
    await expect(mint(async () => ["evil"])).rejects.toThrow();
    await expect(mint(async () => ["rovara", "rovara"])).rejects.toThrow();
  });
});

describe("the service calls that pick a source carry the pin; the others do not", () => {
  const w = signingWorld();
  const base = { issuer: "https://install-a.example/v1/auth", signer: w.signer, now: () => 1_800_000_000_000 };
  it("the offered list and the rate quote get `srcs` (an eighth claim); the other audiences stay at seven claims", async () => {
    const sourcePin = async () => ["bedrock_byo"] as const;
    expect(decode(await signServiceToken({ ...base, sourcePin }, COMPANY, OFFERED_MODELS_AUDIENCE)).srcs).toEqual(["bedrock_byo"]);
    expect(decode(await signServiceToken({ ...base, sourcePin }, COMPANY, "rovara-model-gateway-rate-quote")).srcs).toEqual(["bedrock_byo"]);
    const other = decode(await signServiceToken({ ...base, sourcePin }, COMPANY, "rovara-model-gateway-task-ended"));
    expect(Object.keys(other).sort()).toEqual(["aud", "cid", "exp", "iat", "iss", "jti", "nbf"]);
    const none = decode(await signServiceToken({ ...base }, COMPANY));
    expect(Object.keys(none)).toHaveLength(7);
  });
  it("a pin that cannot be read fails the call", async () => {
    await expect(signServiceToken({ ...base, sourcePin: async () => { throw new Error("policy unreadable"); } }, COMPANY)).rejects.toThrow();
  });
  it("the offered-list reader built from the environment's tokens carries the pin", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (_url: unknown, init?: { headers?: Record<string, string> }) => { seen.push(init?.headers?.authorization ?? ""); return new Response(JSON.stringify({ version: 1, models: [{ model: "claude-haiku-5-5" }] }), { status: 200 }); }) as unknown as typeof fetch;
    const reader = offeredModelsReaderFromEnvironment({ [CORE_MODEL_GATEWAY_URL_VARIABLE]: "https://gateway.example", [CORE_AGENT_MODEL_VARIABLE]: "claude-sonnet-5-5" }, () => ({ ...base, signer: w.signer, sourcePin: async () => ["anthropic_key"] }), fetchImpl);
    await reader?.offered(COMPANY);
    expect(seen).toHaveLength(1);
    expect(decode(seen[0]!.replace(/^Bearer /u, "")).srcs).toEqual(["anthropic_key"]);
  });
});

describe("the gateway's source-pin capability: every gateway task must say so", () => {
  const yes = { status: 200, body: JSON.stringify({ ok: true, taskLimit: true, sourcePin: true }) };
  const limitOnly = { status: 200, body: JSON.stringify({ ok: true, taskLimit: true }) };
  const rolling = (tasks: Array<typeof yes>): { get: HealthGet } => { let n = 0; return { get: async () => tasks[n++ % tasks.length] }; };
  const probe = (get: HealthGet) => createGatewaySourcePinProbe({ gatewayUrl: "https://gateway.example", get });
  it("is yes only when every answer says sourcePin: true; a gateway older than this release (task limit only) is a no", async () => {
    expect(await probe(async () => yes)()).toBe(true);
    expect(await probe(async () => limitOnly)()).toBe(false);
    expect(await probe(async () => ({ status: 200, body: JSON.stringify({ ok: true, sourcePin: "yes" }) }))()).toBe(false);
    expect(await probe(async () => undefined)()).toBe(false);
    expect(await probe(async () => { throw new Error("down"); })()).toBe(false);
  });
  it("a rolling deploy with one old task among the answers is a no; the two capabilities are read separately", async () => {
    for (const tasks of [[yes, yes, limitOnly], [limitOnly, yes, yes]]) expect(await probe(rolling(tasks).get)()).toBe(false);
    expect(await createGatewayTaskLimitProbe({ gatewayUrl: "https://gateway.example", get: async () => limitOnly })()).toBe(true);
  });
});
