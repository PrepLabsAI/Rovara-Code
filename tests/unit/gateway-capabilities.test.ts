import { describe, expect, it } from "vitest";
import { createGatewayTaskLimitProbe, type HealthGet } from "../../packages/broker/src/core-host/gateway-capabilities.js";

const yes = { status: 200, body: JSON.stringify({ ok: true, taskLimit: true }) };
const old = { status: 200, body: JSON.stringify({ ok: true }) };
/** A rolling deploy: the load balancer hands each new connection to the next gateway task in turn. */
const rolling = (tasks: Array<typeof yes>): { get: HealthGet; asked: () => number } => { let n = 0; return { get: async () => tasks[n++ % tasks.length], asked: () => n }; };

// The deploy-order guard, both ways (pricing review PR 12, findings F4 and Q3): no call is refused while the gateway and the broker are on different versions.
describe("the gateway's task-limit capability: every gateway task must say yes", () => {
  it("is yes only when every question, each on a new connection, is answered taskLimit: true", async () => {
    const probe = (get: HealthGet) => createGatewayTaskLimitProbe({ gatewayUrl: "https://gateway.example", get });
    expect(await probe(async () => yes)()).toBe(true);
    // A broker newer than the gateway: the old gateway answers health without the capability, and no token carries the claim.
    expect(await probe(async () => old)()).toBe(false);
    expect(await probe(async () => ({ status: 200, body: JSON.stringify({ ok: true, taskLimit: "yes" }) }))()).toBe(false);
    expect(await probe(async () => ({ ...yes, status: 503 }))()).toBe(false);
    expect(await probe(async () => undefined)()).toBe(false);
    expect(await probe(async () => { throw new Error("down"); })()).toBe(false);
    expect(await probe(async () => ({ status: 200, body: "not json" }))()).toBe(false);
  });

  it("a rolling deploy (old and new gateway tasks serving together) is a no: one old task among the answers is enough", async () => {
    for (const tasks of [[yes, yes, old], [old, yes, yes], [yes, old]]) {
      const world = rolling(tasks);
      expect(await createGatewayTaskLimitProbe({ gatewayUrl: "https://gateway.example", get: world.get })(), JSON.stringify(tasks.map((t) => t === yes))).toBe(false);
    }
    // Once every task is the new one, it is a yes after the whole round of questions.
    const settled = rolling([yes, yes, yes]);
    expect(await createGatewayTaskLimitProbe({ gatewayUrl: "https://gateway.example", get: settled.get })()).toBe(true);
    expect(settled.asked()).toBe(6);
  });

  it("stops asking at the first task that does not say yes", async () => {
    const world = rolling([yes, old, yes]);
    expect(await createGatewayTaskLimitProbe({ gatewayUrl: "https://gateway.example", get: world.get })()).toBe(false);
    expect(world.asked()).toBe(2);
  });

  it("asks the gateway's own health path, and concurrent askers share one round", async () => {
    const seen: string[] = [];
    let release: (() => void) | undefined;
    const get: HealthGet = async (url) => { seen.push(url); await new Promise<void>((resolve) => { release = resolve; }); return yes; };
    const probe = createGatewayTaskLimitProbe({ gatewayUrl: "https://gateway.example/", get, asks: 1 });
    const both = Promise.all([probe(), probe()]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    release!();
    expect(await both).toEqual([true, true]);
    expect(seen).toEqual(["https://gateway.example/healthz"]);
  });

  it("remembers a yes for a minute and a no for ten seconds, so a gateway rolled back is noticed within a minute and one deployed later within seconds", async () => {
    let clock = 1_000_000, calls = 0, answer = old;
    const probe = createGatewayTaskLimitProbe({ gatewayUrl: "https://gateway.example", now: () => clock, asks: 1, get: async () => { calls++; return answer; } });
    expect(await probe()).toBe(false);
    expect(await probe()).toBe(false);
    expect(calls).toBe(1);
    answer = yes; clock += 11_000;
    expect(await probe()).toBe(true);
    answer = old; clock += 59_000;
    expect(await probe()).toBe(true);
    expect(calls).toBe(2);
    clock += 2_000;
    expect(await probe()).toBe(false);
    expect(calls).toBe(3);
  });

  it("the real request carries no kept-alive connection (a new connection per question, so the load balancer chooses a task each time)", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("packages/broker/src/core-host/gateway-capabilities.ts", "utf8");
    expect(source).toContain("agent: false");
    expect(source).toContain('connection: "close"');
  });
});
