// PRODUCT-AI S3: the two bridge contracts of the plain-token wires (OpenAI + OpenRouter, Anthropic): each contract JSON equals its module (its SHA-256 is pinned in bridge-contracts-pins.test.ts), and what it says
// is what the worker's egress and the product family table do. The Gemini, Vertex and Bedrock contracts are untouched.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PRODUCT_FAMILIES, PRODUCT_PLAIN_ROWS, modelEgressAllowedHeaders, productPlainTarget } from "@agentx/contracts";
import { PRODUCT_ANTHROPIC_BRIDGE, PRODUCT_BEDROCK_BRIDGE, PRODUCT_BRIDGE, PRODUCT_ENDPOINT_BRIDGE, PRODUCT_OPENAI_BRIDGE, PRODUCT_VERTEX_BRIDGE } from "../../packages/model-gateway/src/product-bridge.js";

const OPENAI = "packages/model-gateway/contracts/model-gateway-product-openai.v1.json";
const ANTHROPIC = "packages/model-gateway/contracts/model-gateway-product-anthropic.v1.json";
const ENDPOINT = "packages/model-gateway/contracts/model-gateway-product-endpoint.v1.json";

describe("the bridge contracts of the plain-token wires", () => {
  it.each([[OPENAI, PRODUCT_OPENAI_BRIDGE], [ANTHROPIC, PRODUCT_ANTHROPIC_BRIDGE], [ENDPOINT, PRODUCT_ENDPOINT_BRIDGE]] as const)("%s equals its module byte for byte (LF, one trailing newline)", (path, module) => {
    const bytes = readFileSync(path);
    expect(bytes.toString()).toEqual(JSON.stringify(module, null, 2) + "\n");
    expect(bytes.toString()).not.toContain("\r");
  });
  it("each is its own file with its own version: the Gemini contract (version 1), Vertex and Bedrock are unchanged", () => {
    expect(PRODUCT_OPENAI_BRIDGE.version).toBe(1); expect(PRODUCT_ANTHROPIC_BRIDGE.version).toBe(1); expect(PRODUCT_ENDPOINT_BRIDGE.version).toBe(1);
    for (const bridge of [PRODUCT_OPENAI_BRIDGE, PRODUCT_ANTHROPIC_BRIDGE, PRODUCT_ENDPOINT_BRIDGE]) expect(bridge.bridge).toBe("model-gateway-product-ai.v1.json");
    expect(readFileSync("packages/model-gateway/contracts/model-gateway-product-ai.v1.json").toString()).toEqual(JSON.stringify(PRODUCT_BRIDGE, null, 2) + "\n");
    expect(readFileSync("packages/model-gateway/contracts/model-gateway-product-vertex.v1.json").toString()).toEqual(JSON.stringify(PRODUCT_VERTEX_BRIDGE, null, 2) + "\n");
    expect(PRODUCT_BEDROCK_BRIDGE.version).toBe(2);
  });
  it("its paths and queries are exactly what the family table lets the worker send, per row", () => {
    const providers = [...PRODUCT_OPENAI_BRIDGE.providers, PRODUCT_ANTHROPIC_BRIDGE.provider, PRODUCT_ENDPOINT_BRIDGE.provider];
    expect(providers.map((p) => p.name)).toEqual([...PRODUCT_PLAIN_ROWS]);
    for (const provider of providers) {
      const row = provider.name; const spec = PRODUCT_FAMILIES[row];
      const fromTable = spec.plain!.paths.map((path) => `/v1/product/${spec.segment}${productPlainTarget(row, path, "")!.path}`).sort();
      expect(provider.paths.map((path) => path.replace("[?beta=true]", "")).sort(), row).toEqual(fromTable);
      expect([...provider.queries].sort(), row).toEqual([...spec.plain!.queries].sort());
    }
  });
  it("it names the headers the worker forwards (the family's allow list, no credential) and the credentials it removes", () => {
    for (const provider of [...PRODUCT_OPENAI_BRIDGE.providers, PRODUCT_ANTHROPIC_BRIDGE.provider, PRODUCT_ENDPOINT_BRIDGE.provider]) {
      const wire = PRODUCT_FAMILIES[provider.name].wire;
      expect([...provider.workerForwardsHeaders].sort(), provider.name).toEqual([...modelEgressAllowedHeaders(wire)].sort());
      for (const credential of ["authorization", "x-api-key", "api-key", "cookie"]) { expect(provider.workerRemovesHeaders).toContain(credential); expect(provider.workerForwardsHeaders).not.toContain(credential); }
      expect(provider.workerRemovesQuery).toEqual([]);
      expect(provider.sandbox.credentials).toBe("dummy");
      expect(provider.sandbox.baseUrlEnvironment).toBe(PRODUCT_FAMILIES[provider.name].plain!.sandbox.baseUrl);
      expect([...provider.sandbox.keyEnvironment]).toEqual([...PRODUCT_FAMILIES[provider.name].plain!.sandbox.keys]);
    }
  });
  it("lists the refusal types the worker's map reads, with the gateway's own words where they are fixed", () => {
    const types = PRODUCT_OPENAI_BRIDGE.refusals.map((r) => r.type);
    for (const type of ["authentication_error", "task_ended", "not_set_up", "budget_exceeded", "busy", "budget_held", "provider_limited", "provider_quota", "provider_overloaded", "provider_refused", "invalid_request", "request_too_large", "product_key_refused"]) expect(types, type).toContain(type);
    expect(PRODUCT_ANTHROPIC_BRIDGE.refusals).toEqual(PRODUCT_OPENAI_BRIDGE.refusals);
  });
  it("AI-STORES V3-4: the endpoint contract is Chat Completions only on the gateway's one path, adds the address refusal to the plain list, and names no address, key or host of anyone", () => {
    const provider = PRODUCT_ENDPOINT_BRIDGE.provider;
    expect(provider.paths).toEqual(["/v1/product/endpoint/v1/chat/completions"]); expect(provider.queries).toEqual([""]);
    expect(PRODUCT_ENDPOINT_BRIDGE.refusals.slice(0, PRODUCT_OPENAI_BRIDGE.refusals.length)).toEqual(PRODUCT_OPENAI_BRIDGE.refusals);
    expect(PRODUCT_ENDPOINT_BRIDGE.refusals.slice(PRODUCT_OPENAI_BRIDGE.refusals.length)).toEqual([{ status: 403, type: "endpoint_refused", message: "This address can't be used: it must be an https address on port 443 of a public host." }]);
    const text = readFileSync(ENDPOINT, "utf8");
    expect(text).not.toMatch(/https?:\/\/|:\d{2,5}\b|\.com|\.ai\b|sk-|Bearer|api\.openai|openrouter\.ai|litellm/iu);
    // the OpenAI-shaped wire: the same header allow list as OpenAI's, the same removed credentials
    expect(provider.workerForwardsHeaders).toEqual(PRODUCT_OPENAI_BRIDGE.providers[0].workerForwardsHeaders);
    expect(provider.workerRemovesHeaders).toEqual(PRODUCT_OPENAI_BRIDGE.providers[0].workerRemovesHeaders);
  });
});
