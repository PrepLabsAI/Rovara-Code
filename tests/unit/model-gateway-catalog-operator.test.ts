import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { describeCatalog, runOperatorHide, runOperatorRequest, type OperatorPorts } from "../../packages/model-gateway/src/model-catalog-operator.js";
import { DynamoCatalogOperatorStore } from "../../packages/model-gateway/src/model-catalog-store.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
beforeAll(denyNetwork);

const T = 1_800_000_000_000;
const ACTOR = "arn:aws:sts::111111111111:assumed-role/RovaraOperator/abhishek";
let tick = 0;
function rig(over: Partial<OperatorPorts> = {}) {
  const wire = new WireDynamo(["gw-prices"]);
  const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport });
  const store = new DynamoCatalogOperatorStore(db, "gw-prices", () => T + tick++);
  const shown: unknown[] = []; const asked: string[] = [];
  const ports = { store, identity: async () => ACTOR, interactive: true, preview: (v: unknown) => { shown.push(v); }, confirm: async (p: string) => { asked.push(p); return true; }, ...over };
  return { store, ports, shown, asked, wire };
}

describe("hide and unhide", () => {
  it("shows what it will do, asks for the exact phrase, then writes the decision and the audit row with the STS identity", async () => {
    const { store, ports, shown, asked } = rig();
    expect(await runOperatorHide({ source: "rovara", name: "us.amazon.ergo-1.0", hide: true, reason: "answers cut off" }, ports)).toBe(true);
    expect(asked).toEqual(["HIDE rovara us.amazon.ergo-1.0"]);
    expect(shown[0]).toMatchObject({ actor: ACTOR, previous: "no decision" });
    expect((await store.overlay()).entries["rovara/us.amazon.ergo-1.0"]).toMatchObject({ hidden: true, actor: ACTOR, reason: "answers cut off" });
    expect(await runOperatorHide({ source: "rovara", name: "us.amazon.ergo-1.0", hide: false, reason: "provider fixed it" }, ports)).toBe(true);
    expect(asked[1]).toBe("UNHIDE rovara us.amazon.ergo-1.0");
    expect((await store.audit()).map((a) => [a.action, a.actor])).toEqual([["unhide", ACTOR], ["hide", ACTOR]]);
  });
  it("writes nothing when the operator does not confirm", async () => {
    const { store, ports, wire } = rig({ confirm: async () => false });
    expect(await runOperatorHide({ source: "openai", name: "gpt-5", hide: true, reason: "r" }, ports)).toBe(false);
    expect(wire.items("gw-prices")).toHaveLength(0);
    expect((await store.overlay()).version).toBe(0);
  });
  it.each([
    ["not a terminal", { interactive: false }], ["an identity that is not an AWS user or role", { identity: async () => "arn:aws:iam::111111111111:root" }], ["a typed name", { identity: async () => "me" }],
  ])("refuses %s before reading or writing anything", async (_n, over) => {
    const { ports, wire } = rig(over);
    await expect(runOperatorHide({ source: "rovara", name: "a.b", hide: true, reason: "r" }, ports)).rejects.toThrow(/operator hide/u);
    expect(wire.calls).toHaveLength(0);
  });
  it("refuses an unknown source, a bad name and an empty reason", async () => {
    const { ports } = rig();
    await expect(runOperatorHide({ source: "bogus" as never, name: "a.b", hide: true, reason: "r" }, ports)).rejects.toThrow("operator hide refused");
    await expect(runOperatorHide({ source: "rovara", name: "bad name", hide: true, reason: "r" }, ports)).rejects.toThrow("operator hide refused");
    await expect(runOperatorHide({ source: "rovara", name: "a.b", hide: true, reason: "" }, ports)).rejects.toThrow("operator hide refused");
  });
});

describe("discover and probe requests", () => {
  it("are audited and left for the next catalog run; a probe names its model, a discovery does not", async () => {
    const { store, ports } = rig();
    expect(await runOperatorRequest({ kind: "discover", source: "openai", reason: "new model announced" }, ports)).toEqual(expect.any(String));
    expect(await runOperatorRequest({ kind: "probe", source: "rovara", name: "us.amazon.ergo-1.0", reason: "again" }, ports)).toEqual(expect.any(String));
    expect((await store.audit()).map((a) => a.action).sort()).toEqual(["request_discover", "request_probe"]);
    await expect(runOperatorRequest({ kind: "probe", source: "rovara", reason: "no model" }, ports)).rejects.toThrow("operator request refused");
    await expect(runOperatorRequest({ kind: "discover", source: "rovara", name: "a.b", reason: "extra" }, ports)).rejects.toThrow("operator request refused");
    await expect(runOperatorRequest({ kind: "discover", source: "openrouter" as never, reason: "r" }, ports)).rejects.toThrow("operator request refused");
  });
  it("returns nothing and writes nothing without confirmation", async () => {
    const { ports, wire } = rig({ confirm: async () => false });
    expect(await runOperatorRequest({ kind: "discover", source: "anthropic", reason: "r" }, ports)).toBeUndefined();
    expect(wire.items("gw-prices")).toHaveLength(0);
  });
});

describe("the operator's list", () => {
  it("shows each model's state with hidden decisions applied, its exact price in dollars and its probe", () => {
    const price = { inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, origin: "aws" as const, fetchedAt: T, pricedAt: T };
    const ergo = { name: "us.amazon.ergo-1.0", id: "us.amazon.ergo-1.0", version: "v", origin: "discovered" as const, discoveredAt: T, seenAt: T, price, probe: { version: "v", at: T, passed: true, by: "auto" as const, inputTokens: 1, outputTokens: 1, costMicros: 1, reasoning: "redacted" as const } };
    const rows = describeCatalog([{ version: 1, source: "rovara", savedAt: T, models: [ergo, { ...ergo, name: "b", id: "b", probe: undefined }] }], { version: 1, entries: { "rovara/us.amazon.ergo-1.0": { hidden: true, reason: "r", actor: ACTOR, at: T } } });
    expect(rows).toEqual([
      { source: "rovara", name: "us.amazon.ergo-1.0", id: "us.amazon.ergo-1.0", state: "hidden", origin: "discovered", priceInputUsdPerMillion: 1.1, priceOutputUsdPerMillion: 3.3, probe: "passed", reasoning: "redacted" },
      { source: "rovara", name: "b", id: "b", state: "priced", origin: "discovered", priceInputUsdPerMillion: 1.1, priceOutputUsdPerMillion: 3.3 },
    ]);
  });
  it("marks a retiring model in the operator's list", () => {
    const row = describeCatalog([{ version: 1, source: "rovara", savedAt: T, models: [{ name: "a.b", id: "a.b", version: "v", origin: "discovered", retiring: true, discoveredAt: T, seenAt: T }] }], { version: 1, entries: {} });
    expect(row).toEqual([{ source: "rovara", name: "a.b", id: "a.b", state: "discovered", origin: "discovered", retiring: true }]);
  });
});
