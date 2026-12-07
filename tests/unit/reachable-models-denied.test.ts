// C-DISCOVER: a call to one model on a company's own source that the provider refused marks that model in the company's snapshot at once. It is a notice only: it never changes the call, never throws, and carries nothing but the
// source, the model name the call used and a fixed reason. Fakes only.
import { describe, expect, it } from "vitest";
import { notifyModelDenied } from "../../packages/model-gateway/src/model-denied.js";
import { reachableService } from "../../packages/model-gateway/src/reachable-models-service.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { DynamoReachableStore } from "../../packages/model-gateway/src/reachable-models-store.js";
import type { ReachableSnapshot } from "../../packages/gateway-client/src/reachable-models.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";

const ISS = "https://install.example/v1/auth";
const A = `org_${"a".repeat(20)}`;
const NOW = Date.parse("2026-12-07T12:00:00Z");

describe("the notice a refused call sends", () => {
  it("passes the company, source, model and a fixed reason to the hook, and nothing else", () => {
    const seen: unknown[][] = [];
    notifyModelDenied((...args) => { seen.push(args); }, 403, { iss: ISS, cid: A }, "openai", "gpt-5.1", "key_cannot_use");
    expect(seen).toEqual([[ISS, A, "openai", "gpt-5.1", "key_cannot_use"]]);
  });
  it("does nothing without a hook, a company or a model, and a throwing hook never reaches the call", () => {
    const seen: unknown[] = [];
    const hook = (...args: unknown[]) => { seen.push(args); };
    notifyModelDenied(undefined, 403, { iss: ISS, cid: A }, "openai", "m", "key_cannot_use");
    notifyModelDenied(hook, 403, undefined, "openai", "m", "key_cannot_use");
    notifyModelDenied(hook, 403, { iss: ISS, cid: A }, "openai", undefined, "key_cannot_use");
    // A 401 is the key (marked elsewhere), a 429 or 500 is not about the model.
    for (const status of [401, 404, 429, 500]) notifyModelDenied(hook, status, { iss: ISS, cid: A }, "openai", "m", "key_cannot_use");
    expect(seen).toEqual([]);
    expect(() => notifyModelDenied(() => { throw new Error("store down"); }, 403, { iss: ISS, cid: A }, "bedrock", "m", "not_switched_on")).not.toThrow();
  });
});

describe("the service the serving process mounts", () => {
  const dynamo = () => {
    const wire = new WireDynamo(["records"]);
    const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport });
    return { db, store: new DynamoReachableStore(db, "records") };
  };
  const base = (db: Dynamo) => ({ db, now: () => NOW, install: { issuer: ISS, jwksUrl: `${ISS}/.well-known/jwks.json`, taskKids: ["k1"] }, fetchFn: (async () => new Response("{}")) as typeof fetch, log: () => undefined });
  it("is not mounted without company keys or the records table", () => {
    const { db } = dynamo();
    const prices = { priceFor: async () => undefined } as never;
    expect(reachableService({ ...base(db), keys: undefined, records: "records", prices })).toBeUndefined();
    expect(reachableService({ ...base(db), keys: {} as never, records: undefined, prices })).toBeUndefined();
  });
  it("a refused model is marked unavailable in that company's stored snapshot and the snapshot is made stale", async () => {
    const { db, store } = dynamo();
    const service = reachableService({ ...base(db), keys: {} as never, records: "records", prices: { priceFor: async () => undefined } as never })!;
    const snapshot: ReachableSnapshot = { v: 1, companyId: A, takenAt: NOW, sources: [], models: [{ source: "openai", name: "gpt-5.1", id: "gpt-5.1", identity: "gpt-5.1", availability: { state: "ready" }, toolUse: "passed", structuredOutput: "tool" }] };
    await store.write(ISS, A, snapshot);
    service.denied(ISS, A, "openai", "gpt-5.1", "key_cannot_use");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = (await store.read(ISS, A))!;
    expect(after.models[0]!.availability).toMatchObject({ state: "unavailable", reason: "key_cannot_use" });
    expect(after.takenAt).toBeLessThan(NOW);
  });
});
