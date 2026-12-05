import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { DynamoCatalogOperatorStore, DynamoCatalogRequests, DynamoCatalogStore, DynamoProbeSpend, readOverlay } from "../../packages/model-gateway/src/model-catalog-store.js";
import { mergeDiscovery } from "../../packages/model-gateway/src/gateway-model-catalog.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
beforeAll(denyNetwork);

const PRICES = "gw-prices";
const T = 1_800_000_000_000;
const ANY_NUMBER: unknown = expect.any(Number);
const ACTOR = "arn:aws:sts::111111111111:assumed-role/RovaraOperator/abhishek";
let tick = 0;
function make(now = () => T + tick++) {
  const wire = new WireDynamo([PRICES]);
  const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport });
  return { wire, db, ops: new DynamoCatalogOperatorStore(db, PRICES, now) };
}

describe("the catalog in the prices table", () => {
  it("saves and loads one provider's catalog under its own keys, each provider apart, moving only from the version it read", async () => {
    const { db, wire } = make();
    const rovara = new DynamoCatalogStore(db, PRICES, "rovara"); const openai = new DynamoCatalogStore(db, PRICES, "openai");
    const one = mergeDiscovery(undefined, "rovara", [{ name: "x.one", id: "x.one", version: "x.one" }], new Map(), T);
    expect(await rovara.save(one, 0)).toBe(true);
    expect(await rovara.save(one, 0)).toBe(false);
    expect(await rovara.load()).toEqual(one);
    expect(await openai.load()).toBeUndefined();
    expect(wire.items(PRICES).every((i) => String(i.sk).startsWith("CATALOG#ROVARA#"))).toBe(true);
  });
  it("refuses a catalog of another provider under this one's keys", async () => {
    const { db } = make();
    const store = new DynamoCatalogStore(db, PRICES, "rovara");
    expect(await store.save(mergeDiscovery(undefined, "openai", [], new Map(), T), 0)).toBe(true);
  });
});

describe("the operator's overlay, audit and requests", () => {
  it("hide writes the decision and its audit row together, with the caller's identity and the reason", async () => {
    const { ops, wire } = make();
    expect(await ops.setHidden({ source: "rovara", name: "us.amazon.ergo-1.0", hidden: true, reason: "answers are cut off", actor: ACTOR })).toBe(true);
    const overlay = await ops.overlay();
    expect(overlay).toMatchObject({ version: 1, entries: { "rovara/us.amazon.ergo-1.0": { hidden: true, reason: "answers are cut off", actor: ACTOR, at: ANY_NUMBER } } });
    const audit = await ops.audit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "hide", source: "rovara", name: "us.amazon.ergo-1.0", reason: "answers are cut off", actor: ACTOR, at: ANY_NUMBER });
    expect(wire.calls.map((c) => c.operation).filter((op) => op === "DeleteItem")).toEqual([]);
  });
  it("unhide is its own audit row; two operators cannot overwrite each other (the second writes from the version it read)", async () => {
    const { ops, db } = make();
    await ops.setHidden({ source: "openrouter", name: "vendor/model", hidden: true, reason: "r", actor: ACTOR });
    expect(await ops.setHidden({ source: "openrouter", name: "vendor/model", hidden: false, reason: "fixed upstream", actor: ACTOR })).toBe(true);
    expect((await ops.overlay()).entries["openrouter/vendor/model"]?.hidden).toBe(false);
    expect((await ops.audit()).map((a) => a.action)).toEqual(["unhide", "hide"]);
    // A stale writer: its transaction (version 1 expected) now fails whole, with no audit row either.
    const stale = new DynamoCatalogOperatorStore(db, PRICES, () => T);
    const race = stale.overlay.bind(stale);
    stale.overlay = async () => ({ version: 1, entries: {} });
    expect(await stale.setHidden({ source: "rovara", name: "a.b", hidden: true, reason: "r", actor: ACTOR })).toBe(false);
    stale.overlay = race;
    expect(await ops.audit()).toHaveLength(2);
    expect((await ops.overlay()).entries["rovara/a.b"]).toBeUndefined();
  });
  it.each([
    ["no reason", { reason: "  " }], ["a typed name instead of an AWS identity", { actor: "abhishek" }], ["a bad model name", { name: "bad name!" }], ["a control character in the reason", { reason: "a\nb" }],
  ])("refuses %s before writing anything", async (_n, over) => {
    const { ops, wire } = make();
    await expect(ops.setHidden({ source: "rovara", name: "a.b", hidden: true, reason: "r", actor: ACTOR, ...over })).rejects.toThrow("catalog change refused");
    expect(wire.items(PRICES)).toHaveLength(0);
  });
  it("a malformed overlay item is an error, never a guess", () => {
    expect(() => readOverlay({ pk: "PRICES", sk: "CATALOG#OVERLAY", version: 1, entries: { "rovara/a.b": { hidden: "yes" } } })).toThrow();
    expect(readOverlay(undefined)).toEqual({ version: 0, entries: {} });
  });
  it("a request is audited, listed as pending until the job stamps it, and a probe request names its model", async () => {
    const { ops, db } = make();
    const requests = new DynamoCatalogRequests(db, PRICES, () => T + 5);
    await ops.request({ kind: "probe", source: "rovara", name: "us.amazon.ergo-1.0", reason: "re-check after the provider's fix", actor: ACTOR });
    await ops.request({ kind: "discover", source: "openai", reason: "new model announced", actor: ACTOR });
    await expect(ops.request({ kind: "probe", source: "rovara", reason: "no model", actor: ACTOR })).rejects.toThrow("catalog request refused");
    const pending = await requests.pending();
    expect(pending.map((r) => [r.kind, r.source, r.name])).toEqual(expect.arrayContaining([["probe", "rovara", "us.amazon.ergo-1.0"], ["discover", "openai", undefined]]));
    expect((await ops.audit()).map((a) => a.action).sort()).toEqual(["request_discover", "request_probe"]);
    await requests.done(pending[0]!);
    expect(await requests.pending()).toHaveLength(1);
  });
});

describe("Rovara's own probe spend", () => {
  it("reserves atomically under the day's cap, settles to the real cost, and starts a new row each UTC day", async () => {
    let now = T;
    const { db } = make();
    const spend = new DynamoProbeSpend(db, PRICES, () => now);
    expect(await spend.reserve(600, 1000)).toBe(true);
    expect(await spend.reserve(500, 1000)).toBe(false);
    await spend.settle(-400);
    expect(await spend.today()).toBe(200);
    expect(await spend.reserve(800, 1000)).toBe(true);
    expect(await spend.reserve(1, 1000)).toBe(false);
    now += 86_400_000;
    expect(await spend.today()).toBe(0);
    expect(await spend.reserve(1000, 1000)).toBe(true);
  });
  it("never reserves more than the cap even on an empty day", async () => {
    const { db } = make();
    expect(await new DynamoProbeSpend(db, PRICES, () => T).reserve(1001, 1000)).toBe(false);
  });
});
