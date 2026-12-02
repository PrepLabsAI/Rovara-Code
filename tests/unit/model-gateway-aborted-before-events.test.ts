// INFRA-BETA-1202: a call the gateway CUT before the provider answered at all (the client left, or the run price expired: cause "aborted", phase "before_events")
// produced nothing to bill, so it settles at zero on every route, even for a call that can reason without streaming it. It used to settle at the whole hold, and
// the worker's retry of that call (model-runtime) then paid a second time. A call that produced events is charged as before.
import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { answer, MemorySink, mint, requestBody, scope, setup } from "./model-gateway-fixture.js";
import { handleGateway } from "../../packages/model-gateway/src/server.js";
import type { ProviderRequest, ProviderTransport } from "../../packages/model-gateway/src/provider.js";
beforeAll(denyNetwork);

const hang = (): Promise<never> => new Promise<never>(() => undefined);
const reasons = (logs: unknown[]) => (logs as Array<{ event: string; reason?: string }>).filter((entry) => entry.event === "provider_error").map((entry) => entry.reason);
const REASONING = { thinking: { type: "enabled", budget_tokens: 1_024 } };

/** A gateway whose provider takes the listed answers in turn: "hang" never answers; "answer" sends a whole answer with usage. */
function world(answers: Array<"hang" | "answer">) {
  const reached: ProviderRequest[] = [];
  const transport: ProviderTransport = async (request) => {
    reached.push(request);
    return answers.shift() === "answer" ? { status: 200, body: answer() } : hang();
  };
  return { ...setup({ transport }), reached };
}

async function cutWhileWaiting(w: ReturnType<typeof world>, extra: Record<string, unknown> = {}) {
  const controller = new AbortController();
  const sink = new MemorySink();
  const body = Buffer.from(JSON.stringify({ ...requestBody, ...extra, max_tokens: 4_096, stream: true, messages: [{ role: "user", content: "Please read a.ts. ".repeat(20) }] }));
  const before = w.reached.length;
  const done = handleGateway(w.deps, { method: "POST", url: "/v1/messages", headers: { "content-type": "application/json", "x-api-key": mint() }, body: (async function* () { yield body; })(), signal: controller.signal }, sink);
  for (let i = 0; i < 400 && w.reached.length === before; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(w.reached.length).toBe(before + 1);
  controller.abort();
  await done;
}

const rows = async (w: ReturnType<typeof world>) => (await w.meter.read(scope)).map((row) => ({ spent: row.spentMicros, estimated: row.estimatedMicros }));

describe("a call cut before the provider answered settles at zero", () => {
  it("a call that cannot reason: zero, not estimated, and the log says why", async () => {
    const w = world(["hang"]);
    await cutWhileWaiting(w);
    expect(reasons(w.logs)).toEqual(["aborted_before_events"]);
    expect((await rows(w)).every((row) => row.spent === 0 && row.estimated === 0)).toBe(true);
  });

  it("a call that CAN reason without streaming it is zero too: no head came, so nothing was produced (it used to settle at the whole hold)", async () => {
    const w = world(["hang"]);
    await cutWhileWaiting(w, REASONING);
    expect(reasons(w.logs)).toEqual(["aborted_before_events"]);
    expect((await rows(w)).every((row) => row.spent === 0 && row.estimated === 0)).toBe(true);
  });

  it("a cut call and its retry are charged once in all: the cut one nothing, the retry what the provider reported", async () => {
    const w = world(["hang", "answer"]);
    await cutWhileWaiting(w, REASONING);
    const sink = new MemorySink();
    await handleGateway(w.deps, { method: "POST", url: "/v1/messages", headers: { "content-type": "application/json", "x-api-key": mint() }, body: (async function* () { yield Buffer.from(JSON.stringify({ ...requestBody, ...REASONING, max_tokens: 4_096, stream: true })); })() }, sink);
    expect(sink.status).toBe(200);
    // answer(): 2 input, 3 cache-read, 4 cache-write, 5 output tokens at $1 and $2 a million, the cut call adding nothing.
    const spent = (await rows(w)).map((row) => row.spent);
    expect(spent.length).toBeGreaterThan(0);
    const once = spent[0]!;
    expect(once).toBeGreaterThan(0);
    expect(once).toBeLessThan(100);
    expect(spent.every((value) => value === once)).toBe(true);
    expect((await rows(w)).every((row) => row.estimated === 0)).toBe(true);
  });

  it("a call that produced events and completed is charged normally", async () => {
    const w = world(["answer"]);
    const sink = new MemorySink();
    await handleGateway(w.deps, { method: "POST", url: "/v1/messages", headers: { "content-type": "application/json", "x-api-key": mint() }, body: (async function* () { yield Buffer.from(JSON.stringify({ ...requestBody, ...REASONING, max_tokens: 4_096, stream: true })); })() }, sink);
    expect(sink.status).toBe(200);
    expect((await rows(w)).every((row) => row.spent > 0 && row.estimated === 0)).toBe(true);
    expect(reasons(w.logs)).toEqual([]);
  });
});
