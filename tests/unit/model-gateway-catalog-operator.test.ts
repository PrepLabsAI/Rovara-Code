import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { describeCatalog, retirementDayMs, runOperatorHide, runOperatorRequest, runOperatorRetire, type OperatorPorts } from "../../packages/model-gateway/src/model-catalog-operator.js";
import { DynamoCatalogOperatorStore, DynamoCatalogRetirements } from "../../packages/model-gateway/src/model-catalog-store.js";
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
    expect(await runOperatorRequest({ kind: "discover", source: "openrouter", reason: "list now" }, ports)).toEqual(expect.any(String));
    await expect(runOperatorRequest({ kind: "discover", source: "bogus" as never, reason: "r" }, ports)).rejects.toThrow("operator request refused");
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
    expect(row).toEqual([{ source: "rovara", name: "a.b", id: "a.b", state: "discovered", origin: "discovered", retiring: true, retirementFrom: "legacy" }]);
  });
  it("shows a dated retirement with its day and who gave it, and a retired model's state once the day has passed", () => {
    const dated = (extra: object) => describeCatalog([{ version: 1, source: "openai", savedAt: T, models: [{ name: "gpt-5", id: "gpt-5", version: "v", origin: "discovered", discoveredAt: T, seenAt: T, ...extra }] }], { version: 1, entries: {} }, T);
    expect(dated({ retirement: { on: Date.UTC(2026, 11, 11), page: "https://developers.openai.com/api/docs/deprecations", actor: ACTOR, at: T } })[0]).toMatchObject({ retiring: true, retiresOn: "2026-12-11", retirementFrom: "operator" });
    expect(dated({ endOfLifeAt: Date.UTC(2027, 0, 5) })[0]).toMatchObject({ retiresOn: "2027-01-05", retirementFrom: "provider" });
    expect(describeCatalog([{ version: 1, source: "openai", savedAt: T, models: [{ name: "gpt-5", id: "gpt-5", version: "v", origin: "discovered", discoveredAt: T, seenAt: T, endOfLifeAt: T - 1 }] }], { version: 1, entries: {} }, T)[0]!.state).toBe("retired");
  });
});

describe("retire: a dated retirement from the vendor's page", () => {
  const PAGE = "https://developers.openai.com/api/docs/deprecations";
  it("shows what it will do, asks for the exact phrase, then writes the dated row and the audit row with the STS identity", async () => {
    const { store, ports, shown, asked, wire } = rig();
    expect(await runOperatorRetire({ source: "openai", name: "gpt-5", on: "2026-12-11", replacement: "gpt-6.2-sol", page: PAGE, reason: "OpenAI deprecations page" }, ports)).toBe(true);
    expect(asked).toEqual(["RETIRE openai gpt-5"]);
    expect(shown[0]).toMatchObject({ actor: ACTOR, on: "2026-12-11" });
    expect((await store.audit()).map((a) => [a.action, a.name, a.actor])).toEqual([["retire", "gpt-5", ACTOR]]);
    const rows = await new DynamoCatalogRetirements(new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport }), "gw-prices").all();
    expect(rows["openai/gpt-5"]).toMatchObject({ on: Date.UTC(2026, 11, 11), replacement: "gpt-6.2-sol", page: PAGE, actor: ACTOR });
  });
  it("retire-clear takes the entry back, and it is audited too", async () => {
    const { store, ports, wire } = rig();
    await runOperatorRetire({ source: "openai", name: "gpt-5", on: "2026-12-11", page: PAGE, reason: "r" }, ports);
    expect(await runOperatorRetire({ source: "openai", name: "gpt-5", clear: true, reason: "date moved" }, ports)).toBe(true);
    const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport });
    expect(await new DynamoCatalogRetirements(db, "gw-prices").all()).toEqual({});
    expect((await store.audit()).map((a) => a.action).sort()).toEqual(["retire", "retire_clear"]);
  });
  it("writes nothing without the confirming phrase, and refuses a bad day, page, name, source or an empty reason before touching anything", async () => {
    const { ports, wire } = rig({ confirm: async () => false });
    expect(await runOperatorRetire({ source: "openai", name: "gpt-5", on: "2026-12-11", page: PAGE, reason: "r" }, ports)).toBe(false);
    expect(wire.items("gw-prices")).toHaveLength(0);
    const ok = rig().ports;
    for (const bad of [{ on: "2026-02-30" }, { on: "11/12/2026" }, { on: undefined }, { page: "http://insecure.example/x" }, { page: undefined }, { page: "not a url" }, { name: "bad name" }, { source: "bogus" as never }, { reason: "" }, { replacement: "bad name" }]) {
      await expect(runOperatorRetire({ source: "openai", name: "gpt-5", on: "2026-12-11", page: PAGE, reason: "r", ...bad } as never, ok), JSON.stringify(bad)).rejects.toThrow("operator retire refused");
    }
    expect(retirementDayMs("2026-12-11")).toBe(Date.UTC(2026, 11, 11));
    expect(retirementDayMs("2019-12-11")).toBeUndefined();
  });
});
