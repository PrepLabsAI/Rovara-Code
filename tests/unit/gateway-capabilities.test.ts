import { describe, expect, it } from "vitest";
import { createGatewayTaskLimitProbe } from "../../packages/broker/src/core-host/gateway-capabilities.js";

const answer = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

// The deploy-order guard: the task token carries the limit only once the live gateway says it knows the claim (pricing review PR 12).
describe("the gateway's task-limit capability", () => {
  it("is yes only when the health answer says taskLimit: true", async () => {
    const probe = (fetch: typeof globalThis.fetch) => createGatewayTaskLimitProbe({ gatewayUrl: "https://gateway.example", fetch });
    expect(await probe(answer({ ok: true, taskLimit: true }))()).toBe(true);
    // An older gateway answers health without the capability: no.
    expect(await probe(answer({ ok: true }))()).toBe(false);
    expect(await probe(answer({ ok: true, taskLimit: "yes" }))()).toBe(false);
    expect(await probe(answer({ ok: true, taskLimit: true }, 503))()).toBe(false);
    expect(await probe(async () => { throw new Error("down"); })()).toBe(false);
    expect(await probe(async () => new Response("not json", { status: 200 }))()).toBe(false);
  });

  it("asks the gateway's own health path, never follows a redirect, and is asked once at a time", async () => {
    const seen: Array<{ url: string; redirect: string | undefined }> = [];
    let release: (() => void) | undefined;
    const fetch: typeof globalThis.fetch = async (input, init) => { seen.push({ url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, redirect: init?.redirect }); await new Promise<void>((resolve) => { release = resolve; }); return new Response(JSON.stringify({ taskLimit: true })); };
    const probe = createGatewayTaskLimitProbe({ gatewayUrl: "https://gateway.example/", fetch });
    const both = Promise.all([probe(), probe()]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    release!();
    expect(await both).toEqual([true, true]);
    expect(seen).toEqual([{ url: "https://gateway.example/healthz", redirect: "error" }]);
  });

  it("remembers a yes for minutes and a no for seconds, so a gateway deployed later is noticed", async () => {
    let clock = 1_000_000, calls = 0, taskLimit = false;
    const probe = createGatewayTaskLimitProbe({ gatewayUrl: "https://gateway.example", now: () => clock, fetch: async () => { calls++; return new Response(JSON.stringify({ taskLimit })); } });
    expect(await probe()).toBe(false);
    expect(await probe()).toBe(false);
    expect(calls).toBe(1);
    taskLimit = true; clock += 16_000;
    expect(await probe()).toBe(true);
    expect(calls).toBe(2);
    taskLimit = false; clock += 60_000;
    expect(await probe()).toBe(true);
    expect(calls).toBe(2);
    clock += 5 * 60_000;
    expect(await probe()).toBe(false);
    expect(calls).toBe(3);
  });
});
