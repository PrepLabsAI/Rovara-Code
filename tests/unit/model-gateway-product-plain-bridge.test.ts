// PRODUCT-AI S3: the two bridge contracts of the plain-token wires (OpenAI + OpenRouter, Anthropic): each shared JSON equals its module, its SHA-256 is pinned (the same literal is the pin in Cloud's copy), and what it says
// is what the worker's egress and the product family table do. The Gemini, Vertex and Bedrock contracts are untouched.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PRODUCT_FAMILIES, PRODUCT_PLAIN_ROWS, modelEgressAllowedHeaders, productPlainTarget } from "@agentx/contracts";
import { PRODUCT_ANTHROPIC_BRIDGE, PRODUCT_BEDROCK_BRIDGE, PRODUCT_BRIDGE, PRODUCT_OPENAI_BRIDGE, PRODUCT_VERTEX_BRIDGE } from "../../packages/model-gateway/src/product-bridge.js";

const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const OPENAI = "contracts/shared/model-gateway-product-openai.v1.json";
const ANTHROPIC = "contracts/shared/model-gateway-product-anthropic.v1.json";
/** Cloud pins these two literals (PRODUCT-AI S3 hand-off): a byte changed in either file changes the pin there too. */
const PINS = { [OPENAI]: "68552a1f6808826f754f4406bbbdf63e5b947d6ac3227cf0b9d1d489746d1fc2", [ANTHROPIC]: "509a9f1cf81bbe035c2e2923620300f765015393f87ed2f776411ff0103f27a3" } as const;

describe("the two new bridge contracts", () => {
  it.each([[OPENAI, PRODUCT_OPENAI_BRIDGE], [ANTHROPIC, PRODUCT_ANTHROPIC_BRIDGE]] as const)("%s equals its module byte for byte (LF, one trailing newline) and its SHA-256 is pinned", (path, module) => {
    const bytes = readFileSync(path);
    expect(bytes.toString()).toEqual(JSON.stringify(module, null, 2) + "\n");
    expect(bytes.toString()).not.toContain("\r");
    expect(sha(path)).toBe(PINS[path]);
  });
  it("each is its own file with its own version: the Gemini contract (version 1), Vertex and Bedrock are unchanged", () => {
    expect(PRODUCT_OPENAI_BRIDGE.version).toBe(1); expect(PRODUCT_ANTHROPIC_BRIDGE.version).toBe(1);
    expect(PRODUCT_OPENAI_BRIDGE.bridge).toBe("model-gateway-product-ai.v1.json"); expect(PRODUCT_ANTHROPIC_BRIDGE.bridge).toBe("model-gateway-product-ai.v1.json");
    expect(sha("contracts/shared/model-gateway-product-ai.v1.json")).toBe("edf5eab5748e1e8f4ba204cbede6b0c2140424cd9fc5ef7ef2b487213bf871c8");
    expect(sha("contracts/shared/model-gateway-product-bedrock.v2.json")).toBe("56de3ce598616737dd4bec9fe74dd3ab01ef6b14d2171487c35c280117bc04ca");
    expect(readFileSync("contracts/shared/model-gateway-product-ai.v1.json").toString()).toEqual(JSON.stringify(PRODUCT_BRIDGE, null, 2) + "\n");
    expect(readFileSync("contracts/shared/model-gateway-product-vertex.v1.json").toString()).toEqual(JSON.stringify(PRODUCT_VERTEX_BRIDGE, null, 2) + "\n");
    expect(PRODUCT_BEDROCK_BRIDGE.version).toBe(2);
  });
  it("its paths and queries are exactly what the family table lets the worker send, per row", () => {
    const providers = [...PRODUCT_OPENAI_BRIDGE.providers, PRODUCT_ANTHROPIC_BRIDGE.provider];
    expect(providers.map((p) => p.name)).toEqual([...PRODUCT_PLAIN_ROWS]);
    for (const provider of providers) {
      const row = provider.name; const spec = PRODUCT_FAMILIES[row];
      const fromTable = spec.plain!.paths.map((path) => `/v1/product/${spec.segment}${productPlainTarget(row, path, "")!.path}`).sort();
      expect(provider.paths.map((path) => path.replace("[?beta=true]", "")).sort(), row).toEqual(fromTable);
      expect([...provider.queries].sort(), row).toEqual([...spec.plain!.queries].sort());
    }
  });
  it("it names the headers the worker forwards (the family's allow list, no credential) and the credentials it removes", () => {
    for (const provider of [...PRODUCT_OPENAI_BRIDGE.providers, PRODUCT_ANTHROPIC_BRIDGE.provider]) {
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
});
