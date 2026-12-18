// Batch TR2 (review of TR, P2): the broker function runs 60 s (the test-review pass needs it), but API Gateway answers an HTTP client 503 at 30 s. These tests hold the HTTP
// request path to its own deadline at the single HTTP entry point: 29 s, or less when the function has less left, then a clean 503 answer; a request that finishes in time is
// answered as before, and a core job (not an HTTP request) is never cut by it.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BROKER_HTTP_DEADLINE_MS, CORE_BROKER_TIMEOUT_SECONDS, HTTP_API_INTEGRATION_TIMEOUT_SECONDS } from "@agentx/contracts";
import { answerWithinHttpDeadline, httpRequestDeadlineMs } from "../../packages/broker/src/aws/broker-router.js";
import { CORE_SCHEDULE_SOURCE } from "../../packages/broker/src/core-host/jobs.js";
import { createBroker, loadSlackBroker } from "../support/slack-broker.js";
import { githubDelivery } from "../support/ports/github-deliveries.js";

beforeAll(loadSlackBroker);
afterEach(() => { vi.useRealTimers(); });

type Context = { awsRequestId?: string; getRemainingTimeInMillis?: () => number };
type Answer = { statusCode: number; body: string };

/** A webhook request whose secret read never ends: a route that is still working when the deadline comes. */
function hangingWebhook() {
  let secretReads = 0;
  const { handler } = createBroker({ extra: { githubWebhookSecret: () => { secretReads += 1; return new Promise<string>(() => undefined); } } });
  // The shared signed delivery port: the route passes its shape checks and then waits on the secret read.
  const delivery = githubDelivery("ping", {}, { deliveryId: "550e8400-e29b-41d4-a716-000000000001" });
  const invoke = (context: Context) => handler({
    rawPath: "/v1/github/webhooks", body: delivery.rawBody, headers: delivery.headers,
    requestContext: { requestId: "slow-request", http: { method: "POST" } },
  }, context);
  return { invoke, secretReads: () => secretReads };
}

describe("the HTTP request path has a deadline inside the gateway's 30 s", () => {
  it("is 29 s: inside the gateway's integration timeout, and well inside the 60 s function", () => {
    expect(BROKER_HTTP_DEADLINE_MS).toBe(29_000);
    expect(BROKER_HTTP_DEADLINE_MS).toBeLessThan(HTTP_API_INTEGRATION_TIMEOUT_SECONDS * 1_000);
    expect(BROKER_HTTP_DEADLINE_MS).toBeLessThan(CORE_BROKER_TIMEOUT_SECONDS * 1_000);
    expect(httpRequestDeadlineMs(undefined)).toBe(29_000);
    expect(httpRequestDeadlineMs(60_000)).toBe(29_000);
    // Less left in the function than the deadline: it ends with time to write its answer.
    expect(httpRequestDeadlineMs(10_000)).toBe(9_000);
    expect(httpRequestDeadlineMs(500)).toBe(0);
  });

  it("answers a request still running at 29 s with a clean 503 (60 s left in the function), never waiting for the handler", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const logged: Array<Record<string, unknown>> = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => { if (typeof line === "string" && line.includes("http.deadline_reached")) logged.push(JSON.parse(line) as Record<string, unknown>); });
    try {
      const w = hangingWebhook();
      let settled: Answer | undefined;
      const answer = w.invoke({ awsRequestId: "r1", getRemainingTimeInMillis: () => 60_000 }).then((value) => { settled = value; return value; });
      await vi.advanceTimersByTimeAsync(28_900);
      expect(w.secretReads()).toBe(1);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(200);
      const done = await answer;
      expect(done.statusCode).toBe(503);
      expect(JSON.parse(done.body)).toMatchObject({ error: { code: "RUNTIME_UNAVAILABLE" } });
      expect(logged).toEqual([expect.objectContaining({ event: "http.deadline_reached", requestId: "slow-request", deadlineMs: 29_000 })]);
    } finally {
      spy.mockRestore();
    }
  });

  it("ends sooner when the function itself has less than 29 s left", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const w = hangingWebhook();
    const started = Date.now();
    const done = await w.invoke({ getRemainingTimeInMillis: () => 1_150 });
    expect(done.statusCode).toBe(503);
    expect(Date.now() - started).toBeLessThan(5_000);
    vi.restoreAllMocks();
  });

  it("answers a request that finishes in time as it was, and clears its timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const done = await answerWithinHttpDeadline(async () => ({ statusCode: 201, headers: {}, body: "{\"ok\":true}" }), 60_000, "fast", () => undefined);
    expect(done).toEqual({ statusCode: 201, headers: {}, body: "{\"ok\":true}" });
    expect(vi.getTimerCount()).toBe(0);
    // A handler that throws is not turned into a deadline answer either.
    await expect(answerWithinHttpDeadline(async () => { throw new Error("boom"); }, 60_000, "fails", () => undefined)).rejects.toThrow("boom");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not apply to a core job: a scheduled pass on the same function keeps its own budget past 29 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let resolveJob!: (value: unknown) => void;
    const core = { handleEvent: vi.fn(() => new Promise((done) => { resolveJob = done; })) };
    const { handler } = createBroker({ extra: { core } });
    let settled: Answer | undefined;
    const sixtySecondsLeft: Context = { getRemainingTimeInMillis: () => 60_000 };
    const answer = handler({ source: CORE_SCHEDULE_SOURCE, job: "test-reviews" }, sixtySecondsLeft)
      .then((value) => { settled = value; return value; });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(core.handleEvent).toHaveBeenCalledTimes(1);
    expect(settled).toBeUndefined();
    resolveJob({ ran: true });
    expect((await answer).statusCode).toBe(200);
  });
});
