// The six provider bridge contracts (packages/model-gateway/contracts/, a Code-only folder: the gateway and the worker that read them are both in this repository, and Cloud
// holds none of them since Cloud #385). ONE pin table, bridge-contracts.sha256.json: a changed byte in any contract fails here, before it ships. Each contract's own tests
// (the file equals its module, what it says is what the worker and the gateway do) are in the model-gateway-product-* and product-* tests; none repeats a hash.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const DIRECTORY = "packages/model-gateway/contracts";
const PIN_FILE = "bridge-contracts.sha256.json";
const pins = JSON.parse(readFileSync(`${DIRECTORY}/${PIN_FILE}`, "utf8")) as Record<string, string>;
const contracts = readdirSync(DIRECTORY).filter((name) => name !== PIN_FILE).sort();

describe("the bridge contract pin table", () => {
  it("lists exactly the six contracts of the folder, nothing more and nothing less", () => {
    expect(Object.keys(pins).sort()).toEqual(contracts);
    expect(contracts).toEqual([
      "model-gateway-product-ai.v1.json", "model-gateway-product-anthropic.v1.json", "model-gateway-product-bedrock.v2.json", "model-gateway-product-endpoint.v1.json",
      "model-gateway-product-openai.v1.json", "model-gateway-product-vertex.v1.json",
    ]);
  });
  it.each(contracts)("%s is the pinned bytes (LF, one trailing newline)", (name) => {
    const bytes = readFileSync(`${DIRECTORY}/${name}`);
    expect(bytes.toString()).not.toContain("\r");
    expect(bytes.toString().endsWith("}\n")).toBe(true);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(pins[name]);
  });
  it("none of them is under contracts/shared (that folder is for what Code and Cloud both hold)", () => {
    expect(readdirSync("contracts/shared").filter((name) => name.startsWith("model-gateway-product-"))).toEqual([]);
  });
});
