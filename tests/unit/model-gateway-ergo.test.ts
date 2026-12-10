// Amazon Ergo 1.0 on Rovara's AI (Bedrock inference profile `us.amazon.ergo-1.0`). Fakes only: nothing here calls Bedrock or any model.
//
// PRICE SOURCE (fetched 2026-12-05): AWS's own Amazon Ergo pricing page, https://aws.amazon.com/products/ergo/pricing/ (linked from
// https://aws.amazon.com/products/ergo/ "Ergo is priced at $1 per million input tokens, $3 per million output tokens, and $0.03 per million
// cached input tokens", the Global figure). All prices are US dollars per million tokens:
//   Standard  Global Cross-region Inference  input $1.00   output $3.00   cache read $0.03    cache write (30 minutes) $1.25
//   Standard  US Cross-region Inference      input $1.10   output $3.30   cache read $0.033   cache write (30 minutes) $1.375
// (Flex and Batch list the same figures.) `us.amazon.ergo-1.0` is a US cross-Region profile, so the US row is its price. The AWS Bedrock
// pricing page (https://aws.amazon.com/bedrock/pricing/) names Amazon Ergo but holds no Ergo price table; it points to the page above.
// Second AWS source, the AWS Price List API (service AmazonBedrock, offer 20261204184017, us-east-1), model "Amazon Ergo 1.0",
// usage types amazon.ergo-1.0-mantle-*-standard, dollars per 1K tokens: input 0.0011, output 0.0033, cache read 0.000033, cache write 30m 0.001375
// (the -global- types: 0.001, 0.003, 0.00003, 0.00125); the AWS pages, the AWS Price List and LiteLLM agree to the digit. The gateway's own AWS fetch reads the service
// AmazonBedrockFoundationModels, which holds no Ergo row, so the gateway prices Ergo from LiteLLM's Bedrock rows, which equal the page: the
// rows below were read from raw.githubusercontent.com/BerriAI/litellm main on 2026-12-05.
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type https from "node:https";
import { beforeAll, describe, expect, it } from "vitest";
import { agentModelIdentity, canonicalModelName } from "@agentx/contracts";
import { parseRovaraAiModels, ROVARA_AI_MODELS_MAX, ROVARA_AI_US_CONVERSE_MODELS, ROVARA_AI_US_MODELS, standaloneBedrockModels, type AgentAiSource, type AgentAiSourceReader } from "../../packages/model-gateway/src/agent-ai.js";
import { anthropicUsage, BEDROCK_CONVERSE_ID, ConverseStreamToSse, fromConverse, REASONING_CARRYOVER_MODEL, REDACTED_REASONING_MODEL, toConverse } from "../../packages/model-gateway/src/bedrock-converse.js";
import { EventStreamDecoder } from "../../packages/model-gateway/src/bedrock-event-stream.js";
import { createBedrockTransport } from "../../packages/model-gateway/src/bedrock-transport.js";
import type { LearningKeySource } from "../../packages/model-gateway/src/learning-route.js";
import { identityKey, normalizeBedrockModel } from "../../packages/model-gateway/src/price-identity.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { PriceRefresher } from "../../packages/model-gateway/src/price-refresh.js";
import { InMemoryPriceSnapshotStore } from "../../packages/model-gateway/src/price-snapshot.js";
import { fetchAWS, fetchLiteLLM } from "../../packages/model-gateway/src/price-sources.js";
import { resolvePrice, type PriceSource } from "../../packages/model-gateway/src/price.js";
import { carriesUnsignedReasoning } from "../../packages/model-runtime/src/transport.js";
import { offeredModelPrice, offeredModelsFor } from "../../packages/model-gateway/src/offered-models.js";
import { PROFILE_PRICED_BEDROCK_IDS } from "../../packages/model-gateway/src/price-index.js";
import { call, claims, mint, setup, containing } from "./model-gateway-fixture.js";
import { converseEvent } from "./model-gateway-converse-fixture.js";

const ERGO = "us.amazon.ergo-1.0";
/** A Converse `redactedContent` as the wire gives it: a base64 string, here with `+`, `/`, and padding, which only an exact copy keeps. */
const REDACTED = Buffer.from([0xfb, 0xef, 0xff, 0x00, 0x41, 0x7f, 0x80, 0x10, 0x20]).toString("base64");
const ALL = `${ROVARA_AI_US_MODELS},${ROVARA_AI_US_CONVERSE_MODELS}`;

// ---- the cited rates ------------------------------------------------------------------------------------------------------------
const AWS_PAGE = {
  us: { input: 1.1, output: 3.3, cacheRead: 0.033, cacheWrite30m: 1.375 },
  global: { input: 1.0, output: 3.0, cacheRead: 0.03, cacheWrite30m: 1.25 },
} as const;
const micros = (usdPerMillion: number) => Math.round(usdPerMillion * 1_000_000);
/** LiteLLM's real Bedrock rows for Ergo (2026-12-05), dollars per token. */
const LITELLM_ERGO: Record<string, Record<string, unknown>> = {
  "us.amazon.ergo-1.0": { litellm_provider: "bedrock_converse", mode: "chat", cache_creation_input_token_cost: 1.375e-6, cache_read_input_token_cost: 3.3e-8, input_cost_per_token: 1.1e-6, max_input_tokens: 868928, max_output_tokens: 131072, output_cost_per_token: 3.3e-6 },
  "global.amazon.ergo-1.0": { litellm_provider: "bedrock_converse", mode: "chat", cache_creation_input_token_cost: 1.25e-6, cache_read_input_token_cost: 3e-8, input_cost_per_token: 1e-6, max_input_tokens: 868928, max_output_tokens: 131072, output_cost_per_token: 3e-6 },
};
const NOW = Date.UTC(2026, 11, 5);
const transport = (body: unknown) => ({ get: async () => ({ status: 200, body: Buffer.from(JSON.stringify(body)) }) });
const awsOffer = { products: { S1: { attributes: { model: "Claude Haiku 5.5", usagetype: "USW2-MP:USW2_input_tokens_standard-Units" } }, S2: { attributes: { model: "Claude Haiku 5.5", usagetype: "USW2-MP:USW2_output_tokens_standard-Units" } } },
  terms: { OnDemand: { S1: { T: { priceDimensions: { D: { unit: "1M tokens", pricePerUnit: { USD: "0.11" } } } } }, S2: { T: { priceDimensions: { D: { unit: "1M tokens", pricePerUnit: { USD: "0.55" } } } } } } } };
async function pricesFrom(litellm: Record<string, unknown>) {
  const store = new InMemoryPriceSnapshotStore(); const prices = new SnapshotPriceSource(store, { now: () => NOW, overrides: [] });
  const r = await new PriceRefresher({ store, prices,
    litellm: (previous) => fetchLiteLLM(transport(litellm), { previous, now: NOW, minModels: 1 }),
    aws: (previous) => fetchAWS(transport(awsOffer), { previous, now: NOW, minModels: 1, regions: ["us-west-2"] }),
  }).run(NOW);
  expect(r.ok).toBe(true);
  return prices;
}
const offeredIds = [...new Set(parseRovaraAiModels(ALL, "us-east-1").values())];

describe("the catalog lists Ergo", () => {
  it("the allow-list holds Ergo on its US inference profile, named exactly by the id that is called", () => {
    expect(ROVARA_AI_US_CONVERSE_MODELS.split(",")).toContain(`${ERGO}=${ERGO}`);
    expect(parseRovaraAiModels(ALL, "us-east-1").get(ERGO)).toBe(ERGO);
    expect(parseRovaraAiModels(ALL, "us-west-2").get(ERGO)).toBe(ERGO);
    expect(offeredIds.filter((id) => id.includes("ergo"))).toEqual([ERGO]);
    expect(BEDROCK_CONVERSE_ID.test(ERGO)).toBe(true);
  });
  it("only the US profile is offered: the Global profile and another geography's are refused", () => {
    for (const bad of ["global.amazon.ergo-1.0", "eu.amazon.ergo-1.0"]) expect(() => parseRovaraAiModels(`${bad}=${bad}`, "us-east-1")).toThrow("invalid rovara ai models");
    expect(() => parseRovaraAiModels(`ergo=${ERGO}`, "us-east-1")).toThrow("invalid rovara ai models");
  });
  it("the whole list fits the cap, and a self-hosted install in a US Region gets Ergo too (not cut off by the cap)", () => {
    expect(parseRovaraAiModels(ALL, "us-east-1").size).toBeLessThanOrEqual(ROVARA_AI_MODELS_MAX);
    const standalone = standaloneBedrockModels("us-east-1");
    expect(standalone.get(ERGO)).toBe(ERGO);
    expect(standalone.size).toBeLessThanOrEqual(ROVARA_AI_MODELS_MAX);
    expect(standaloneBedrockModels("eu-west-1").has(ERGO)).toBe(false);
  });
  it("the agent AI choice reads the id as an Amazon Bedrock model of Amazon, and the engine keeps its unsigned reasoning", () => {
    expect(agentModelIdentity(ERGO)).toEqual({ provider: "amazon-bedrock", modelId: ERGO });
    expect(canonicalModelName({ provider: "amazon-bedrock", modelId: ERGO })).toBe("ergo-1-0");
    expect(carriesUnsignedReasoning(ERGO)).toBe(true);
    expect(carriesUnsignedReasoning("us.amazon.nova-pro-v1:0")).toBe(false);
  });
  it("Ergo carries its reasoning (readable and encrypted); no other model carries encrypted reasoning", () => {
    for (const id of [ERGO, "amazon.ergo-1.0"]) expect([id, REASONING_CARRYOVER_MODEL.test(id), REDACTED_REASONING_MODEL.test(id)]).toEqual([id, true, true]);
    for (const id of ["global.amazon.ergo-1.0", "us.amazon.ergo-1.00", "us.amazon.ergo-1.0-x", "us.amazon.ergo-2.0", "us.amazon.nova-pro-v1:0", "us.moonshotai.kimi-k3.1", "minimax.minimax-m2.5", "deepseek.v3.2"]) expect([id, REDACTED_REASONING_MODEL.test(id)]).toEqual([id, false]);
  });
});

describe("Ergo is added, not made a default; every company's choice stays as it was", () => {
  it("it is the last name offered; every earlier name keeps its place, so the default (the first name) and each saved model are unchanged", () => {
    const names = (models: ReadonlyMap<string, string>) => { const o = offeredModelsFor("rovara", { models }, new Set()); if (!("models" in o)) throw new Error("no list"); return o.models; };
    const all = names(parseRovaraAiModels(ALL, "us-west-2"));
    // Ergo is followed only by the three GPT-6 Bedrock models, added after it (beta; production holds them back).
    const GPT6 = ["us.openai.gpt-6.1-terra", "us.openai.gpt-6.2-sol", "us.openai.gpt-6-luna"];
    expect(all.slice(-3)).toEqual(GPT6);
    expect(all.at(-4)).toBe(ERGO);
    expect(all[0]).toBe("claude-haiku-4-5");
    const before = ALL.split(",").filter((pair) => !pair.startsWith(`${ERGO}=`)).join(",");
    expect(all.filter((name) => name !== ERGO)).toEqual(names(parseRovaraAiModels(before, "us-west-2")));
    // A company on its own key sees no Ergo; the Claude list of the default allow-list is as before.
    expect(JSON.stringify(offeredModelsFor("anthropic_key", { models: parseRovaraAiModels(ALL, "us-west-2") }, new Set()))).not.toContain("ergo");
  });
});

describe("Ergo is priced from the rates AWS publishes", () => {
  it("the price identity folds both profiles to one name", () => {
    expect(normalizeBedrockModel(ERGO)).toBe("ergo-1-0");
    expect(identityKey("bedrock", ERGO)).toBe(identityKey("bedrock", "global.amazon.ergo-1.0"));
  });
  it("every offered Ergo id is charged AWS's US cross-Region rates (the dearer of the pooled profiles), never an estimate", async () => {
    const prices = await pricesFrom(LITELLM_ERGO);
    const ergo = offeredIds.filter((id) => id.includes("ergo"));
    expect(ergo).toEqual([ERGO]);
    for (const id of ergo) {
      const p = await resolvePrice(prices, "bedrock", id);
      expect([id, p.estimated, p.inputMicrosPerMTok, p.outputMicrosPerMTok, p.cacheReadMicrosPerMTok, p.cacheWrite5mMicrosPerMTok])
        .toEqual([id, false, micros(AWS_PAGE.us.input), micros(AWS_PAGE.us.output), micros(AWS_PAGE.us.cacheRead), micros(AWS_PAGE.us.cacheWrite30m)]);
    }
  });
  it("the Global rates on the page are lower, so the US figure, not the Global one, holds for the US profile", async () => {
    expect(AWS_PAGE.global.input).toBeLessThan(AWS_PAGE.us.input);
    const prices = await pricesFrom({ "global.amazon.ergo-1.0": LITELLM_ERGO["global.amazon.ergo-1.0"]!, "us.amazon.ergo-1.0": LITELLM_ERGO["us.amazon.ergo-1.0"]! });
    const p = await resolvePrice(prices, "bedrock", ERGO);
    expect([p.inputMicrosPerMTok, p.outputMicrosPerMTok]).toEqual([1_100_000, 3_300_000]);
  });
  it("its own output limit (131,072) holds the call, and an unpriced Ergo is never free (the cautious estimate)", async () => {
    const prices = await pricesFrom(LITELLM_ERGO);
    expect(prices.maxOutputTokens("bedrock", ERGO)).toBe(131_072);
    const none = await pricesFrom({ "gpt-x": { litellm_provider: "openai", mode: "chat", input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 } });
    const p = await resolvePrice(none, "bedrock", ERGO);
    expect(p.estimated).toBe(true);
    expect(p.inputMicrosPerMTok).toBeGreaterThan(0);
  });
});

describe("money is never guessed: a missing US-profile row means no price, never the Global one", () => {
  const GLOBAL = "global.amazon.ergo-1.0";
  it("only the Global row in the snapshot: the US profile has no price (refused before any charge), the list shows none, no run price can be signed", async () => {
    const prices = await pricesFrom({ [GLOBAL]: LITELLM_ERGO[GLOBAL]! });
    const p = await resolvePrice(prices, "bedrock", ERGO);
    expect([p.estimated, p.operatorReview]).toEqual([true, true]);
    expect(p.inputMicrosPerMTok).not.toBe(micros(AWS_PAGE.global.input));
    expect(prices.priceFor("bedrock", ERGO)).toBeUndefined();
    expect(prices.quoteBasis("bedrock", ERGO)).toBeUndefined();
    expect(prices.correctionFor("bedrock", ERGO)).toBeUndefined();
    expect(await offeredModelPrice(prices, ERGO, "rovara", parseRovaraAiModels(ALL, "us-east-1"))).toBeUndefined();
  });
  it("only the Global row: a call to Ergo is no longer refused (D7); it is sent and billed an estimate at the Global row raised by the unknown-price caution (fakes)", async () => {
    const answer = Buffer.concat([converseEvent("messageStart", { role: "assistant" }), converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "ok" } }), stopOf(0), converseEvent("messageStop", { stopReason: "end_turn" }), converseEvent("metadata", { usage: { inputTokens: 1, outputTokens: 1 } })]);
    const g = gateway([answer], new Set(), await pricesFrom({ [GLOBAL]: LITELLM_ERGO[GLOBAL]! }));
    const r = await call(g.deps, { model: ERGO, max_tokens: 1000, stream: true, messages: [{ role: "user", content: "hi" }] }, mint({ mdl: [ERGO] }));
    expect(r.status).toBe(200);
    expect(g.bedrock.sent).toHaveLength(1);
    expect(g.logs).toContainEqual(expect.objectContaining({ event: "price_doubt_charged", reasons: containing("price_operator_review") }));
    const billed = g.meter.billedCalls(claims.iss, cid);
    expect(billed).toHaveLength(1);
    expect(billed[0]!.settledMicros).toBeGreaterThan(0);
  });
  it("both rows: the US profile is priced from its own row exactly; the Global id, which pooling would price at the US row, has no price rather than another profile's", async () => {
    const prices = await pricesFrom(LITELLM_ERGO);
    expect(prices.priceFor("bedrock", ERGO)).toMatchObject({ inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, cacheReadMicrosPerMTok: 33_000, cacheWrite5mMicrosPerMTok: 1_375_000 });
    expect(prices.priceFor("bedrock", GLOBAL)).toBeUndefined();
    expect((await resolvePrice(prices, "bedrock", GLOBAL)).estimated).toBe(true);
  });
  it("the Global profile alone (if it is ever offered) is priced from its own cited row", async () => {
    const prices = await pricesFrom({ [GLOBAL]: LITELLM_ERGO[GLOBAL]! });
    expect(prices.priceFor("bedrock", GLOBAL)).toMatchObject({ inputMicrosPerMTok: micros(AWS_PAGE.global.input), outputMicrosPerMTok: micros(AWS_PAGE.global.output), cacheReadMicrosPerMTok: micros(AWS_PAGE.global.cacheRead), cacheWrite5mMicrosPerMTok: micros(AWS_PAGE.global.cacheWrite30m) });
  });
  it("only the US row: priced at the US row; the guard covers exactly the two Ergo profiles and no other model", async () => {
    const prices = await pricesFrom({ [ERGO]: LITELLM_ERGO[ERGO]! });
    expect(prices.priceFor("bedrock", ERGO)).toMatchObject({ inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000 });
    expect([...PROFILE_PRICED_BEDROCK_IDS].filter((id) => id.includes("ergo")).sort()).toEqual([GLOBAL, ERGO]);
    // The only others are the three GPT-6 models' US and Global profiles (OpenAI on Bedrock: the US profile is 10% dearer), each a profile-priced id like Ergo.
    expect([...PROFILE_PRICED_BEDROCK_IDS].filter((id) => !id.includes("ergo")).sort()).toEqual(["global.openai.gpt-6-luna", "global.openai.gpt-6.1-terra", "global.openai.gpt-6.2-sol", "us.openai.gpt-6-luna", "us.openai.gpt-6.1-terra", "us.openai.gpt-6.2-sol"]);
  });
});

// ---- redacted reasoning, as units ------------------------------------------------------------------------------------------------
const answerOf = (content: unknown[], usage: Record<string, unknown> = { inputTokens: 10, outputTokens: 5 }) => ({ output: { message: { role: "assistant", content } }, stopReason: "tool_use", usage });
const TOOL = { toolUse: { toolUseId: "tooluse_1", name: "ping", input: {} } };
const sseOf = (bytes: Buffer, model = ERGO) => { const d = new EventStreamDecoder(); const s = new ConverseStreamToSse(model, "msg_1", false, REASONING_CARRYOVER_MODEL.test(model), REDACTED_REASONING_MODEL.test(model)); const out = s.convert(d.push(bytes)); d.finish(); return out.toString("utf8"); };
type Ev = Record<string, unknown> & { type: string; index?: number; content_block?: Record<string, unknown> };
const eventsOf = (text: string) => text.split("\n\n").filter(Boolean).map((b) => JSON.parse(b.split("\n")[1]!.replace(/^data: /u, "")) as Ev);
const streamOf = (...parts: Buffer[]) => Buffer.concat([converseEvent("messageStart", { role: "assistant" }), ...parts, converseEvent("messageStop", { stopReason: "tool_use" }), converseEvent("metadata", { usage: { inputTokens: 5, outputTokens: 7 } })]);
const redactedDelta = (index: number, value: unknown) => converseEvent("contentBlockDelta", { contentBlockIndex: index, delta: { reasoningContent: { redactedContent: value } } });
const stopOf = (index: number) => converseEvent("contentBlockStop", { contentBlockIndex: index });

describe("redacted reasoning passes through exactly", () => {
  it("a whole answer: redactedContent becomes a redacted_thinking block with the same string, in order, before the tool call", () => {
    const message = fromConverse(answerOf([{ reasoningContent: { redactedContent: REDACTED } }, TOOL]), ERGO, "m", false, true, true);
    expect(message.content).toEqual([{ type: "redacted_thinking", data: REDACTED }, { type: "tool_use", id: "tooluse_1", name: "ping", input: {} }]);
  });
  it("a model that is not Ergo still refuses encrypted reasoning (it could not be sent back whole)", () => {
    expect(() => fromConverse(answerOf([{ reasoningContent: { redactedContent: REDACTED } }, TOOL]), "us.moonshotai.kimi-k3.1", "m", false, true, false)).toThrow();
    expect(() => sseOf(streamOf(redactedDelta(0, REDACTED), stopOf(0)), "us.moonshotai.kimi-k3.1")).toThrow();
  });
  it("anything that is not one whole non-empty string is refused, never passed on in part", () => {
    for (const bad of [{ reasoningContent: { redactedContent: "" } }, { reasoningContent: { redactedContent: 5 } }, { reasoningContent: { redactedContent: REDACTED, text: "x" } }, { reasoningContent: { redactedContent: REDACTED }, text: "x" }]) {
      expect(() => fromConverse(answerOf([bad, TOOL]), ERGO, "m", false, true, true)).toThrow();
    }
  });
  it("a stream: one delta is one whole redacted_thinking block (start carries the data, then stop); the data is not split or re-encoded", () => {
    const evs = eventsOf(sseOf(streamOf(redactedDelta(0, REDACTED), stopOf(0), converseEvent("contentBlockStart", { contentBlockIndex: 1, start: { toolUse: { toolUseId: "tooluse_1", name: "ping" } } }), converseEvent("contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: "{}" } } }), stopOf(1))));
    expect(evs.map((e) => e.type)).toEqual(["message_start", "content_block_start", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
    expect(evs[1]).toMatchObject({ index: 0, content_block: { type: "redacted_thinking", data: REDACTED } });
    expect(evs[3]).toMatchObject({ index: 1, content_block: { type: "tool_use", name: "ping" } });
  });
  it("a stream that sends the block in pieces, mixes it with text or readable reasoning, or sends a bad value is a broken stream", () => {
    const text = converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "x" } });
    const readable = converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "t" } } });
    for (const parts of [[redactedDelta(0, REDACTED), redactedDelta(0, REDACTED)], [redactedDelta(0, REDACTED), text], [redactedDelta(0, REDACTED), readable], [readable, redactedDelta(0, REDACTED)], [text, redactedDelta(0, REDACTED)], [redactedDelta(0, "")], [redactedDelta(0, 7)],
      [converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { redactedContent: REDACTED, signature: "s" } } })]]) {
      expect(() => sseOf(streamOf(...parts, stopOf(0)))).toThrow();
    }
  });
  it("the history: a redacted_thinking block goes back as reasoningContent.redactedContent, the same string, in front of its tool call", () => {
    const body = { model: ERGO, messages: [{ role: "user", content: "Call ping." }, { role: "assistant", content: [{ type: "redacted_thinking", data: REDACTED }, { type: "tool_use", id: "tooluse_1", name: "ping", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "tooluse_1", content: "pong" }] }],
      tools: [{ name: "ping", input_schema: { type: "object", properties: {} } }] };
    const converse = toConverse(body, 1000, true, true)!;
    expect((converse.messages as Array<{ content: unknown[] }>)[1]!.content).toEqual([{ reasoningContent: { redactedContent: REDACTED } }, TOOL]);
    // Not Ergo: the block is refused (free, before any hold), as every non-Claude model refuses thinking it cannot carry.
    expect(toConverse(body, 1000, true, false)).toBeUndefined();
    expect(toConverse(body, 1000, false, false)).toBeUndefined();
    // An empty or non-string payload is refused too.
    for (const data of ["", 5, undefined]) expect(toConverse({ ...body, messages: [body.messages[0], { role: "assistant", content: [{ type: "redacted_thinking", data }, { type: "tool_use", id: "tooluse_1", name: "ping", input: {} }] }, body.messages[2]] }, 1000, true, true)).toBeUndefined();
  });
});

describe("reasoning tokens are counted in usage", () => {
  it("outputTokens already holds Ergo's reasoning and is used as is", () => {
    expect(anthropicUsage({ inputTokens: 100, outputTokens: 80, totalTokens: 180 }, true)).toMatchObject({ input_tokens: 100, output_tokens: 80 });
  });
  it("tokens the total counts beyond input, output and cache are billed as output (never under Bedrock's own total)", () => {
    expect(anthropicUsage({ inputTokens: 100, outputTokens: 80, totalTokens: 200 }, true)).toMatchObject({ input_tokens: 100, output_tokens: 100 });
    expect(anthropicUsage({ inputTokens: 100, outputTokens: 80, cacheReadInputTokens: 30, cacheWriteInputTokens: 10, totalTokens: 250 }, true)).toMatchObject({ output_tokens: 110, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 });
    // A total that is smaller (cache not in it) or equal adds nothing; a model that is not Ergo is read as before.
    expect(anthropicUsage({ inputTokens: 100, outputTokens: 80, cacheReadInputTokens: 30, totalTokens: 180 }, true)).toMatchObject({ output_tokens: 80 });
    expect(anthropicUsage({ inputTokens: 100, outputTokens: 80, totalTokens: 200 }, false)).toMatchObject({ output_tokens: 80 });
  });
});

// ---- the two-turn tool loop through the gateway ----------------------------------------------------------------------------------
const cid = claims.cid;
class Choices implements AgentAiSourceReader { saved = new Map<string, AgentAiSource>(); async sourceFor(company: string) { return this.saved.get(company); } }
const noKeys: LearningKeySource = { connected: async () => false, keyFor: async () => undefined };
function fakeBedrock(answers: Buffer[]) {
  const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
  const request = ((options: https.RequestOptions, onResponse: (r: PassThrough & { statusCode: number; headers: Record<string, string> }) => void) => {
    const c = new EventEmitter() as EventEmitter & { end(body: Buffer): void; destroy(): void };
    c.destroy = () => undefined;
    c.end = (body: Buffer) => {
      sent.push({ path: String(options.path), body: JSON.parse(body.toString("utf8")) as Record<string, unknown> });
      const r = Object.assign(new PassThrough(), { statusCode: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } });
      const reply = answers.shift()!;
      setImmediate(() => { onResponse(r); r.end(reply); });
    };
    return c;
  }) as unknown as typeof https.request;
  return { request, sent };
}
function gateway(answers: Buffer[], exempt: ReadonlySet<string>, priceSource?: PriceSource) {
  const bedrock = fakeBedrock(answers); const choices = new Choices();
  const g = setup({
    agentKeys: noKeys,
    agentAi: { sources: choices, rovara: { models: parseRovaraAiModels(`${ERGO}=${ERGO}`, "us-east-1"), exempt, transport: createBedrockTransport({ region: "us-east-1", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), request: bedrock.request, now: () => Date.UTC(2026, 11, 5) }), maxOutputTokens: () => 131_072 } },
    keys: { keyFor: async () => { throw new Error("install key read"); } },
    // Ergo's published US rates (above), in micro-dollars per million tokens.
    prices: priceSource ?? { priceFor: (provider) => provider === "bedrock" ? { inputMicrosPerMTok: micros(AWS_PAGE.us.input), outputMicrosPerMTok: micros(AWS_PAGE.us.output) } : undefined },
  });
  choices.saved.set(cid, "rovara");
  return { ...g, bedrock };
}
const TOOLS = [{ name: "ping", description: "Ping.", input_schema: { type: "object", properties: {} } }];
const turn1Stream = (usage: Record<string, unknown>) => Buffer.concat([
  converseEvent("messageStart", { role: "assistant" }), redactedDelta(0, REDACTED), stopOf(0),
  converseEvent("contentBlockStart", { contentBlockIndex: 1, start: { toolUse: { toolUseId: "tooluse_1", name: "ping" } } }),
  converseEvent("contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: "{}" } } }), stopOf(1),
  converseEvent("messageStop", { stopReason: "tool_use" }), converseEvent("metadata", { usage }),
]);
const turn2Stream = Buffer.concat([
  converseEvent("messageStart", { role: "assistant" }), converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "pong received." } }), stopOf(0),
  converseEvent("messageStop", { stopReason: "end_turn" }), converseEvent("metadata", { usage: { inputTokens: 200, outputTokens: 12, totalTokens: 212 } }),
]);
/** The assistant message an Anthropic client (Pi) builds from turn 1's events, then replays: redacted_thinking keeps its data, a tool_use its input. */
function replay(events: Ev[]): Array<Record<string, unknown>> {
  return events.filter((e) => e.type === "content_block_start").map((e) => ({ ...e.content_block! })).map((b) => b.type === "tool_use" ? { ...b, input: {} } : b);
}

describe("a two-turn Ergo tool loop with a redacted reasoning block (fakes)", () => {
  it("turn 1 gives the client the block as redacted_thinking; turn 2 sends it to Bedrock unchanged, in front of the tool call; nothing logs it", async () => {
    const g = gateway([turn1Stream({ inputTokens: 150, outputTokens: 80, totalTokens: 230 }), turn2Stream], new Set([cid]));
    const token = mint({ mdl: [ERGO] });
    const turn1 = { model: ERGO, max_tokens: 32_000, stream: true, system: "You are a coder.", tools: TOOLS, messages: [{ role: "user", content: "Call ping." }] };
    const one = await call(g.deps, turn1, token);
    expect(one.status).toBe(200);
    const e1 = eventsOf(one.text());
    expect(e1.find((e) => e.type === "content_block_start" && (e.content_block as { type: string }).type === "redacted_thinking")).toMatchObject({ index: 0, content_block: { type: "redacted_thinking", data: REDACTED } });
    expect(e1.find((e) => e.type === "message_delta")).toMatchObject({ delta: { stop_reason: "tool_use" }, usage: { input_tokens: 150, output_tokens: 80 } });
    expect(g.bedrock.sent[0]!.path).toBe(`/model/${encodeURIComponent(ERGO)}/converse-stream`);

    const assistant = replay(e1);
    expect(assistant.map((b) => b.type)).toEqual(["redacted_thinking", "tool_use"]);
    const turn2 = { ...turn1, messages: [...turn1.messages, { role: "assistant", content: assistant }, { role: "user", content: [{ type: "tool_result", tool_use_id: "tooluse_1", content: "pong" }] }] };
    const two = await call(g.deps, turn2, token);
    expect(two.status).toBe(200);
    expect(two.text()).toContain('"text":"pong received."');
    expect(g.bedrock.sent[1]!.body.messages).toEqual([
      { role: "user", content: [{ text: "Call ping." }] },
      { role: "assistant", content: [{ reasoningContent: { redactedContent: REDACTED } }, TOOL] },
      { role: "user", content: [{ toolResult: { toolUseId: "tooluse_1", content: [{ text: "pong" }], status: "success" } }] },
    ]);
    // The block is sent as the bytes it came as.
    expect(JSON.stringify(g.bedrock.sent[1]!.body)).toContain(`"redactedContent":${JSON.stringify(REDACTED)}`);
    // Never logged: not in a log line, not in a meter line.
    expect(JSON.stringify(g.logs)).not.toContain(REDACTED);
    expect(JSON.stringify(g.meter.billedCalls(claims.iss, cid))).not.toContain(REDACTED);
    // Never stored: not in a call-ended record nor in the request the gateway keeps; only the bytes to and from Bedrock carry it.
    expect(JSON.stringify(g.ended)).not.toContain(REDACTED);
    expect(JSON.stringify(g.calls)).not.toContain(REDACTED);
  });

  it("spend is recorded from the reported usage at the published rates, reasoning included; tokens only the total counts are billed as output", async () => {
    // Turn 1: 150 in, 80 out (reasoning inside), total 230. Turn 2: 200 in, 12 out. At $1.10 and $3.30 a million:
    //   turn 1: 150 x 1.10 + 80 x 3.30 = 165 + 264 = 429 micro-dollars; turn 2: 200 x 1.10 + 12 x 3.30 = 220 + 39.6, 260 whole.
    const g = gateway([turn1Stream({ inputTokens: 150, outputTokens: 80, totalTokens: 230 }), turn2Stream], new Set());
    const token = mint({ mdl: [ERGO] });
    const turn1 = { model: ERGO, max_tokens: 32_000, stream: true, tools: TOOLS, messages: [{ role: "user", content: "Call ping." }] };
    const one = await call(g.deps, turn1, token);
    const assistant = replay(eventsOf(one.text()));
    await call(g.deps, { ...turn1, messages: [...turn1.messages, { role: "assistant", content: assistant }, { role: "user", content: [{ type: "tool_result", tool_use_id: "tooluse_1", content: "pong" }] }] }, token);
    expect(g.meter.billedCalls(claims.iss, cid).map((l) => [l.line.model, l.line.charge, l.settledMicros, l.estimated])).toEqual([[ERGO, "customer", 429, false], [ERGO, "customer", 260, false]]);

    // A turn whose total counts 20 tokens more than input + output (reasoning outside outputTokens) is billed for them at the output rate: +66.
    const h = gateway([turn1Stream({ inputTokens: 150, outputTokens: 80, totalTokens: 250 })], new Set());
    await call(h.deps, turn1, token);
    expect(h.meter.billedCalls(claims.iss, cid).map((l) => [l.settledMicros, l.estimated])).toEqual([[495, false]]);
  });
});

describe("cache tokens are charged at Ergo's published cache rates (fakes, the real price index)", () => {
  const answer = (usage: Record<string, unknown>) => Buffer.concat([converseEvent("messageStart", { role: "assistant" }), converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "ok" } }), stopOf(0), converseEvent("messageStop", { stopReason: "end_turn" }), converseEvent("metadata", { usage })]);
  const settle = async (usage: Record<string, unknown>) => {
    const g = gateway([answer(usage)], new Set(), await pricesFrom(LITELLM_ERGO));
    await call(g.deps, { model: ERGO, max_tokens: 32_000, stream: true, messages: [{ role: "user", content: "hi" }] }, mint({ mdl: [ERGO] }));
    return g.meter.billedCalls(claims.iss, cid).map((l) => [l.line.model, l.settledMicros, l.estimated]);
  };
  it("cache reads are charged $0.033 a million, on top of input and output", async () => {
    // 150 x 1.10 + 80 x 3.30 + 1,000 x 0.033 = 165 + 264 + 33
    expect(await settle({ inputTokens: 150, outputTokens: 80, cacheReadInputTokens: 1000, totalTokens: 1230 })).toEqual([[ERGO, 462, false]]);
  });
  it("cache writes are charged $1.375 a million, not the dearer unknown-TTL estimate", async () => {
    // 150 x 1.10 + 80 x 3.30 + 400 x 1.375 = 165 + 264 + 550
    expect(await settle({ inputTokens: 150, outputTokens: 80, cacheWriteInputTokens: 400, totalTokens: 630 })).toEqual([[ERGO, 979, false]]);
  });
  it("reads and writes together, reasoning beyond outputTokens included once", async () => {
    // 100 in, 50 out + 20 unreported (total) = 70 out, 500 read, 200 write: 110 + 231 + 16.5 + 275 = 632.5 (settled whole)
    const [[model, micros, estimated]] = await settle({ inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 500, cacheWriteInputTokens: 200, totalTokens: 870 }) as [[string, number, boolean]];
    expect([model, estimated]).toEqual([ERGO, false]);
    expect(micros).toBeGreaterThanOrEqual(632); expect(micros).toBeLessThanOrEqual(633);
  });
  it("worked receipt: 10,000 in, 2,000 out (reasoning inside, counted once), 100,000 cache read, 20,000 cache write = $0.0484 exactly", async () => {
    // input  10,000 x $1.10 / 1M  = $0.011000 = 11,000 micro-dollars
    // output  2,000 x $3.30 / 1M  = $0.006600 =  6,600   (reasoning is inside outputTokens; totalTokens equals the sum, so nothing is added twice)
    // read  100,000 x $0.033 / 1M = $0.003300 =  3,300
    // write  20,000 x $1.375 / 1M = $0.027500 = 27,500
    // total                                     48,400 micro-dollars = $0.0484
    expect(await settle({ inputTokens: 10_000, outputTokens: 2_000, cacheReadInputTokens: 100_000, cacheWriteInputTokens: 20_000, totalTokens: 132_000 })).toEqual([[ERGO, 48_400, false]]);
    // The same call where Bedrock's total names 1,000 reasoning tokens outside outputTokens: billed once, as output (+3,300), never twice.
    expect(await settle({ inputTokens: 10_000, outputTokens: 2_000, cacheReadInputTokens: 100_000, cacheWriteInputTokens: 20_000, totalTokens: 133_000 })).toEqual([[ERGO, 51_700, false]]);
    // A total that leaves the cache out (smaller than the parts) adds nothing.
    expect(await settle({ inputTokens: 10_000, outputTokens: 2_000, cacheReadInputTokens: 100_000, cacheWriteInputTokens: 20_000, totalTokens: 12_000 })).toEqual([[ERGO, 48_400, false]]);
  });
  it("the usage a whole answer reports names the one write tier for Ergo only", () => {
    expect(anthropicUsage({ inputTokens: 1, outputTokens: 2, cacheWriteInputTokens: 400 }, true)).toMatchObject({ cache_creation_input_tokens: 400, cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 0 } });
    expect(anthropicUsage({ inputTokens: 1, outputTokens: 2, cacheWriteInputTokens: 400 }, false)).not.toHaveProperty("cache_creation");
  });
});
