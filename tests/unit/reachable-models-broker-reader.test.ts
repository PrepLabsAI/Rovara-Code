// C-DISCOVER: Code's broker reads one company's reachable models from the gateway with a signed service token of its own audience. A read that fails or does not parse exactly is no answer (never "no models"), the token's company is the path's
// company, and the facts the proposal rule needs come out of the same snapshot the gateway made. Fakes only.
import { describe, expect, it } from "vitest";
import { reachableModelsReader, REACHABLE_MODELS_AUDIENCE } from "../../packages/broker/src/core-host/gateway-reachable-models-http.js";
import type { ReachableModel, ReachableSnapshot } from "../../packages/gateway-client/src/reachable-models.js";
import { signingWorld } from "../support/model-gateway.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";
const NOW = Date.parse("2026-12-07T12:00:00Z");
const row = (name: string, over: Partial<ReachableModel> = {}): ReachableModel => ({ source: "openai", name, id: name, identity: name, availability: { state: "ready" }, toolUse: "passed", structuredOutput: "tool", prices: { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 5_000_000, basis: "list" }, ...over });
const snapshot = (models: ReachableModel[] = [row("gpt-5.1"), row("gpt-5.1-mini", { prices: { inputMicrosPerMTok: 200_000, outputMicrosPerMTok: 800_000, basis: "list" } })]): ReachableSnapshot => ({ v: 1, companyId: COMPANY, takenAt: NOW, sources: [{ source: "openai", state: "ok", checkedAt: NOW, models: models.length }], models });

function setup(answer: () => Response) {
  const world = signingWorld();
  const calls: Array<{ url: string; method: string; token: string }> = [];
  const reader = reachableModelsReader({ gatewayUrl: "https://gateway.example/", now: () => NOW, signing: () => ({ signer: world.signer, issuer: "https://install.example/v1/auth" }),
    fetch: (async (url: string, init: RequestInit) => { calls.push({ url, method: String(init.method), token: String((init.headers as Record<string, string>).authorization).replace(/^Bearer /u, "") }); return answer(); }) as never });
  return { reader, calls };
}
const claimsOf = (token: string): Record<string, unknown> => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;

describe("the broker's reader of the gateway's reachable models", () => {
  it("reads with a service token for this one route (its own audience, the company in it) and gets the snapshot back exactly", async () => {
    const { reader, calls } = setup(() => Response.json({ state: "available", refreshed: false, stale: false, snapshot: snapshot() }));
    expect(await reader.read(COMPANY)).toEqual({ state: "available", refreshed: false, stale: false, snapshot: snapshot() });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: `https://gateway.example/v1/service/companies/${COMPANY}/reachable-models`, method: "GET" });
    expect(claimsOf(calls[0]!.token)).toMatchObject({ aud: REACHABLE_MODELS_AUDIENCE, cid: COMPANY });
    expect(REACHABLE_MODELS_AUDIENCE).toBe("rovara-model-gateway-reachable-models");
  });
  it("a refresh is a POST on the same route and waits longer than a read", async () => {
    const { reader, calls } = setup(() => Response.json({ state: "available", refreshed: true, stale: false, snapshot: snapshot() }));
    expect((await reader.refresh(COMPANY))).toMatchObject({ state: "available", refreshed: true });
    expect(calls[0]!.method).toBe("POST");
  });
  it("says none for a company with nothing, and nothing at all (undefined) for a failed, refused, unparsed, other-company or oversize answer", async () => {
    expect(await setup(() => Response.json({ state: "none" })).reader.read(COMPANY)).toEqual({ state: "none" });
    for (const make of [
      () => new Response("no", { status: 401 }), () => new Response("no", { status: 503 }), () => new Response("not json", { status: 200 }),
      () => Response.json({ state: "available", refreshed: true, stale: false, snapshot: { ...snapshot(), companyId: `org_${"b".repeat(20)}` } }),
      () => Response.json({ state: "available", refreshed: true, stale: false, snapshot: { ...snapshot(), v: 2 } }),
      () => Response.json({ state: "available", snapshot: snapshot() }),
      () => Response.json({ state: "available", refreshed: true, stale: false, snapshot: { ...snapshot(), models: [{ ...row("x"), toolUse: "maybe" }] } }),
      () => new Response("x".repeat(1_200_000), { status: 200, headers: { "content-length": "1200000" } }),
    ]) expect(await setup(make).reader.read(COMPANY)).toBeUndefined();
    expect(await setup(() => Response.json({ state: "none" })).reader.read("org_x")).toBeUndefined();
  });
  it("a deployment with no signer reads nothing, and no request is made", async () => {
    let called = false;
    const reader = reachableModelsReader({ gatewayUrl: "https://gateway.example", signing: () => undefined, fetch: (async () => { called = true; return Response.json({}); }) });
    expect(await reader.read(COMPANY)).toBeUndefined();
    expect(called).toBe(false);
  });
  it("gives the proposal rule its facts: only models the company can call, priced on Rovara's call mix, dearest first", async () => {
    const models = [row("cheap", { prices: { inputMicrosPerMTok: 100_000, outputMicrosPerMTok: 400_000, basis: "list" } }), row("dear", { prices: { inputMicrosPerMTok: 9_000_000, outputMicrosPerMTok: 45_000_000, basis: "list" } }), row("gated", { availability: { state: "unavailable", reason: "not_switched_on" } }), row("untried", { toolUse: "unchecked" })];
    const { reader } = setup(() => Response.json({ state: "available", refreshed: false, stale: false, snapshot: snapshot(models) }));
    const input = await reader.proposalInput(COMPANY, NOW);
    expect(input!.candidates.map((c) => c.name)).toEqual(["dear", "cheap"]);
    expect(input!.dropped.map((d) => [d.name, d.why]).sort()).toEqual([["gated", "unavailable"], ["untried", "tool_unchecked"]]);
    expect(await setup(() => new Response("", { status: 503 })).reader.proposalInput(COMPANY, NOW)).toBeUndefined();
    expect(await setup(() => Response.json({ state: "none" })).reader.proposalInput(COMPANY, NOW)).toEqual({ candidates: [], dropped: [] });
  });
});
