// OP 1228 step 2, the transport half (the stub gateway and task records are those of hosted-tier-review-call.test.ts). Copied world: TIER-GROWTH-MERGE: the hosted call itself (core-host/hosted-tier-review.ts `call`), after the meter has let it through: its own worst-case check before anything is sent, what it books and when, that nothing is repeated once a
// request may have reached the model, and what the token it mints says. The task's records are stubbed (the payer and workspace reads); the gateway is a stub `fetch`.
import { describe, expect, it, vi } from "vitest";
import { applyUpdateOps, evaluateCondition, type Condition, type StoredDocument, type UpdateOp } from "@agentx/contracts";
import { TEST_REVIEW_FORMAT, KIND_REVIEW_FORMAT } from "../../packages/broker/src/core/build-step/review-reply-schemas.js";
import { gatewayCallUsd } from "../../packages/broker/src/core-host/gateway-call-price.js";
import { TierReviewCapError, TierReviewNoRetry, tierReviewTask, type SchemaTrace } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { hostedTierReview } from "../../packages/broker/src/core-host/hosted-tier-review.js";
import { runPriceFor } from "../support/hosted-run-price.js";
import { signingWorld } from "../support/model-gateway.js";

vi.mock("../../packages/broker/src/core/task-flow/stage-machine.js", async (original) => ({ ...(await original<object>()), readWorkspace: async () => ({ id: "11111111-1111-4111-8111-111111111111", projectName: "demo" }) }));
vi.mock("../../packages/broker/src/core/task-flow/reads.js", async (original) => ({ ...(await original<object>()), workspaceOperations: async () => [{ kind: "task", id: "22222222-2222-4222-8222-222222222222", fence: 3, companyId: "org_corehost00000000000a" }] }));
vi.mock("../../packages/broker/src/core/model-gateway/describer.js", async (original) => ({ ...(await original<object>()), taskPayerOf: async () => ({ payer: { kind: "project", project: "demo" }, person: undefined, origin: "app", repairDraft: false }) }));

const COMPANY = "org_corehost00000000000a";
const MODEL = "claude-sonnet-4-6";
const signer = signingWorld().signer;
const price = { ...runPriceFor(MODEL), companyId: COMPANY };
const TASK = { pk: "TASK#t1", sk: "TASK", taskId: "t1", companyId: COMPANY, project: "demo", workspaceId: "w1", workflow: { stage: "WAIT_FOR_MERGE" } };
const PROMPT = "review this ".repeat(50);

/** A store with the rows a restart would keep: the task, and whatever the adapter puts. */
function rowsStore() {
  const rows = new Map<string, Record<string, unknown>>();
  return { rows, store: {
    get: async () => TASK,
    put: async ({ item }: { item: { pk: string; sk: string } }) => { rows.set(`${item.pk}|${item.sk}`, item); },
    query: async ({ pk }: { pk: string }) => ({ items: [...rows.values()].filter((row) => row["pk"] === pk) }),
    delete: async ({ key }: { key: { pk: string; sk: string } }) => { rows.delete(`${key.pk}|${key.sk}`); },
    // The port's `update` (L2's run key record flips through it): the same rules as the port's in-memory store: the condition is read against the row as it is (an absent row is `undefined`), the steps apply to it
    // (an absent row is created from its key and the steps), and `return: "new"` answers with the result.
    update: async ({ key, ops, condition, return: wanted }: { key: { pk: string; sk: string }; ops: readonly UpdateOp[]; condition?: Condition; return?: "old" | "new" }) => {
      const at = `${key.pk}|${key.sk}`;
      const before = rows.get(at) as StoredDocument | undefined;
      if (condition !== undefined && !evaluateCondition(before, condition)) return { applied: false, reason: "condition_failed" };
      const after = applyUpdateOps(before, key, ops);
      rows.set(at, after);
      return wanted === "new" ? { applied: true, item: after } : wanted === "old" && before !== undefined ? { applied: true, item: before } : { applied: true };
    },
  } };
}

function world(input: { routeDown?: true; alias?: string; now?: () => Date; store?: ReturnType<typeof rowsStore>["store"]; taskLimitMicros?: number; taskLimitSupported?: () => Promise<boolean>; room?: number; reply?: () => Promise<Response> | Response; booking?: (report: unknown) => Promise<boolean>; timeoutMs?: number } = {}) {
  const posts: Array<{ headers: Headers; body: string }> = [];
  const booked: unknown[] = [];
  const fetchStub = (async (url: string | URL, init?: RequestInit) => {
    const where = new URL(String(url));
    if (where.pathname.endsWith("/rate-quote")) return Response.json({ runPrice: { ...price, ...runPriceFor(input.alias ?? MODEL), companyId: COMPANY, expiresAt: Date.now() + 300_000 } });
    posts.push({ headers: new Headers(init?.headers), body: init?.body as string });
    if (input.reply === undefined) return Response.json({ content: [{ type: "text", text: "{\"findings\":[]}" }], usage: { input_tokens: 10, output_tokens: 5 } });
    const reply = input.reply;
    return new Promise<Response>((resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))); Promise.resolve(reply()).then(resolve, reject); });
  }) as unknown as typeof fetch;
  const logs: Array<Record<string, unknown>> = [];
  const flow = { log: (entry: Record<string, unknown>) => { logs.push(entry); }, store: input.store ?? (input.taskLimitMicros === undefined ? rowsStore().store : { ...rowsStore().store, get: async () => ({ ...TASK, taskLimitMicros: input.taskLimitMicros }) }), companyId: COMPANY, admission: { admit: async () => ({ allowed: true }) }, modelAccess: { route: async () => { if (input.routeDown === true) throw new Error("down"); return { alias: input.alias ?? MODEL }; } } };
  const built = hostedTierReview({
    env: { ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example", ROVARA_CORE_AGENT_MODEL: MODEL }, taskTokens: () => ({ signer, issuer: "https://api.example/v1/auth" }), flow: flow as never, companyId: COMPANY, now: input.now ?? (() => new Date()),
    taskRoomUsd: async () => input.room ?? 5, booking: { bookUsageReport: input.booking ?? (async (report) => { booked.push(report); return true; }) }, fetch: fetchStub, ...(input.taskLimitSupported === undefined ? {} : { taskLimitSupported: input.taskLimitSupported }), ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  })!;
  const run = (prompt = PROMPT, extra: Partial<Parameters<typeof built.call>[0]> = {}) => tierReviewTask.run({ taskId: "t1" }, () => built.call({ model: undefined, prompt, purpose: "code_review", signal: new AbortController().signal, ...extra }));
  return { built, run, posts, booked, logs };
}
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { tlim?: number; stp: string; mdl: string[]; ws: string; op: string; tid: string; exp: number; iat: number; jti: string; runPrice?: unknown; reviewer?: { kind: string; slot: string; ceilingUsd: number } };

const OK = () => Response.json({ content: [{ type: "text", text: "{\"answers\":[]}" }], usage: { input_tokens: 10, output_tokens: 5 } });
const REFUSED_BY_PROVIDER = () => new Response(JSON.stringify({ error: { type: "provider_error", message: "The AI provider refused this request." } }), { status: 502, headers: { "x-rovara-call-released": "1", "x-rovara-provider-error": "rejected", "content-type": "application/json" } });
const bodyOf = (post: { body: string }) => JSON.parse(post.body) as Record<string, unknown>;
const TODAY = { model: MODEL, max_tokens: 4096, messages: [{ role: "user", content: PROMPT }] };
const withFormat = (format: unknown) => ({ ...TODAY, output_config: { format } });
const RATE = { in: Math.max(price.inputUsdPerMillion, price.cacheWriteUsdPerMillion, price.cacheReadUsdPerMillion), out: price.outputUsdPerMillion };
/** The gateway's own figure for a sent body: its bytes (one token a byte) and a margin, at the widest input rate, plus the longest answer at the output rate. */
const heldFor = (body: string, maxTokens = 4096) => (Buffer.byteLength(body) + 256) * RATE.in / 1_000_000 + maxTokens * RATE.out / 1_000_000;

describe("OP 1228: the reply format on a Claude call", () => {
  it("sends output_config.format with the format's exact bytes after today's three fields, and prices and caps the call with those bytes", async () => {
    const w = world();
    expect(await w.run(PROMPT, { format: TEST_REVIEW_FORMAT })).toBe("{\"findings\":[]}");
    const sent = w.posts[0]!;
    expect(bodyOf(sent)).toEqual(withFormat(TEST_REVIEW_FORMAT));
    expect(Object.keys(bodyOf(sent)), "today's fields keep their place, the format comes last").toEqual(["model", "max_tokens", "messages", "output_config"]);
    const ceiling = claimsOf(sent.headers.get("x-api-key")!).reviewer!.ceilingUsd;
    expect(ceiling, "the ceiling is the price of the body with the format").toBe(gatewayCallUsd(price, { system: "", user: PROMPT, maxOutputTokens: 4096, outputConfig: { format: TEST_REVIEW_FORMAT } }));
    expect(ceiling).toBeGreaterThan(gatewayCallUsd(price, { system: "", user: PROMPT, maxOutputTokens: 4096 })!);
    expect(ceiling, "never under what the gateway holds for the body as sent (its bytes + 256 at the widest rate, plus the answer)").toBeGreaterThanOrEqual(heldFor(sent.body));
  });

  it("the ceiling is exact: the schema's bytes, at the widest input rate, and no more", () => {
    const bare = gatewayCallUsd(price, { system: "", user: PROMPT, maxOutputTokens: 4096 })!;
    const withSchema = gatewayCallUsd(price, { system: "", user: PROMPT, maxOutputTokens: 4096, outputConfig: { format: TEST_REVIEW_FORMAT } })!;
    const extraBytes = Buffer.byteLength(JSON.stringify({ format: TEST_REVIEW_FORMAT })) + Buffer.byteLength(',"output_config":');
    expect(Math.round((withSchema - bare) * 1e6)).toBe(Math.ceil((Buffer.byteLength(JSON.stringify({ model: MODEL, max_tokens: 4096, system: "", messages: [{ role: "user", content: PROMPT }], output_config: { format: TEST_REVIEW_FORMAT } })) + 256) * RATE.in + 4096 * RATE.out) - Math.ceil((Buffer.byteLength(JSON.stringify({ model: MODEL, max_tokens: 4096, system: "", messages: [{ role: "user", content: PROMPT }] })) + 256) * RATE.in + 4096 * RATE.out));
    expect(Math.round((withSchema - bare) * 1e6)).toBeGreaterThanOrEqual(Math.floor(extraBytes * RATE.in));
    expect(Math.round((withSchema - bare) * 1e6)).toBeLessThanOrEqual(Math.ceil(extraBytes * RATE.in) + 1);
  });

  it("a room that fits the call without the format but not with it refuses the call before anything is sent (the ceiling includes the schema)", async () => {
    const bare = gatewayCallUsd(price, { system: "", user: PROMPT, maxOutputTokens: 4096 })!;
    const withSchema = gatewayCallUsd(price, { system: "", user: PROMPT, maxOutputTokens: 4096, outputConfig: { format: TEST_REVIEW_FORMAT } })!;
    const room = (bare + withSchema) / 2;
    const w = world({ room });
    await expect(w.run(PROMPT, { format: TEST_REVIEW_FORMAT })).rejects.toBeInstanceOf(TierReviewCapError);
    expect(w.posts).toHaveLength(0);
    expect(await w.run(PROMPT)).toBe("{\"findings\":[]}");
    expect(w.posts, "the same room serves today's call").toHaveLength(1);
    // exactly at the price with the format: allowed
    const exact = world({ room: withSchema });
    await exact.run(PROMPT, { format: TEST_REVIEW_FORMAT });
    expect(exact.posts).toHaveLength(1);
  });

  it("the meter prices the format too, for a Claude model only", async () => {
    const bare = gatewayCallUsd(price, { system: "", user: PROMPT, maxOutputTokens: 4096 })!;
    const withSchema = gatewayCallUsd(price, { system: "", user: PROMPT, maxOutputTokens: 4096, outputConfig: { format: KIND_REVIEW_FORMAT } })!;
    const room = (bare + withSchema) / 2;
    const meterOf = (alias: string | undefined) => { const w = world({ room, ...(alias === undefined ? {} : { alias }) }); return (format?: typeof KIND_REVIEW_FORMAT) => tierReviewTask.run({ taskId: "t1" }, () => w.built.meter({ taskId: "t1", purpose: "code_review", model: undefined, promptChars: PROMPT.length, prompt: PROMPT, ...(format === undefined ? {} : { format }) })); };
    expect(await meterOf(undefined)(KIND_REVIEW_FORMAT), "a Claude model: priced with the format, over the room").not.toBe(true);
    expect(await meterOf(undefined)(), "no format: as today").toBe(true);
    expect(await meterOf("gpt-5.1")(KIND_REVIEW_FORMAT), "any other model: priced as today").toBe(true);
  });

  it("sends exactly today's body, and prices it as today, to every other model and provider", async () => {
    for (const alias of ["amazon.nova-pro-v1:0", "us.anthropic.claude-sonnet-4-6-v1:0", "meta.llama3-70b-instruct-v1:0"]) {
      const w = world({ alias });
      await w.run(PROMPT, { format: TEST_REVIEW_FORMAT });
      expect(bodyOf(w.posts[0]!), alias).toEqual({ ...TODAY, model: alias });
      expect(w.posts[0]!.body, alias).toBe(JSON.stringify({ model: alias, max_tokens: 4096, messages: [{ role: "user", content: PROMPT }] }));
      expect(claimsOf(w.posts[0]!.headers.get("x-api-key")!).reviewer!.ceilingUsd, alias).toBe(gatewayCallUsd({ ...runPriceFor(alias), companyId: COMPANY }, { system: "", user: PROMPT, maxOutputTokens: 4096 }));
    }
  });

  it("an OpenAI or OpenRouter model is never sent the format, and is priced as today", async () => {
    for (const alias of ["gpt-5.1", "o4-mini", "moonshotai/kimi-k2"]) {
      const bare = gatewayCallUsd({ ...runPriceFor(alias), companyId: COMPANY }, { system: "", user: PROMPT, maxOutputTokens: 4096 })!;
      const w = world({ alias, room: bare });
      expect(await tierReviewTask.run({ taskId: "t1" }, () => w.built.meter({ taskId: "t1", purpose: "code_review", model: undefined, promptChars: PROMPT.length, prompt: PROMPT, format: TEST_REVIEW_FORMAT })), alias).toBe(true);
    }
  });

  it("a call with no format sends exactly today's body to a Claude model too", async () => {
    const w = world();
    await w.run();
    expect(w.posts[0]!.body).toBe(JSON.stringify(TODAY));
  });

  it("a 400 that refuses the format, with nothing charged, is sent ONCE more as today's exact body; nothing is booked for the refused one; the model is not sent the format again within ten minutes", async () => {
    let clock = Date.parse("2026-12-28T10:00:00Z");
    let sent = 0;
    const w = world({ now: () => new Date(clock), reply: () => (++sent === 1 ? new Response("{}", { status: 400 }) : OK()) });
    expect(await w.run(PROMPT, { format: TEST_REVIEW_FORMAT })).toBe("{\"answers\":[]}");
    expect(w.posts).toHaveLength(2);
    expect(bodyOf(w.posts[0]!)).toEqual(withFormat(TEST_REVIEW_FORMAT));
    expect(w.posts[1]!.body, "today's request, byte for byte").toBe(JSON.stringify(TODAY));
    expect(claimsOf(w.posts[1]!.headers.get("x-api-key")!).reviewer!.ceilingUsd, "priced without the schema").toBe(gatewayCallUsd(price, { system: "", user: PROMPT, maxOutputTokens: 4096 }));
    expect(claimsOf(w.posts[1]!.headers.get("x-api-key")!).jti, "a fresh grant").not.toBe(claimsOf(w.posts[0]!.headers.get("x-api-key")!).jti);
    expect(w.booked, "only the answered request is booked").toHaveLength(1);
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT });
    await w.run(PROMPT, { format: KIND_REVIEW_FORMAT });
    expect(w.posts.slice(2).map((post) => post.body), "the same model is not asked with a format again in these ten minutes").toEqual([JSON.stringify(TODAY), JSON.stringify(TODAY)]);
    clock += 599_999;
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT });
    expect(w.posts[4]!.body, "a millisecond before the ten minutes are out: still none").toBe(JSON.stringify(TODAY));
    clock += 1;
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT });
    expect(bodyOf(w.posts[5]!), "when the ten minutes are out it is tried again").toEqual(withFormat(TEST_REVIEW_FORMAT));
    expect(w.logs.filter((line) => line["event"] === "tier_review.reply_format_refused"), "one line, with the status, how many in a row, and no text").toEqual([expect.objectContaining({ taskId: "t1", purpose: "code_review", gatewayStatus: 400, inARow: 1 })]);
  });

  it("the gateway's released 502 that says the provider rejected the request (Bedrock's 400) falls back the same way", async () => {
    let sent = 0;
    const w = world({ reply: () => (++sent === 1 ? REFUSED_BY_PROVIDER() : OK()) });
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT });
    expect(w.posts.map((post) => "output_config" in bodyOf(post))).toEqual([true, false]);
    expect(w.booked).toHaveLength(1);
  });

  it("falls back only when nothing was charged and the refusal is the request's: a 502 with no released mark, a transient provider error, a 401, 403, 422 or 429 are the call's own failures as before", async () => {
    const cases: Array<[string, () => Response]> = [
      ["502 not released", () => new Response("{}", { status: 502, headers: { "x-rovara-provider-error": "rejected" } })],
      ["502 released but transient", () => new Response("{}", { status: 502, headers: { "x-rovara-call-released": "1", "x-rovara-provider-error": "transient" } })],
      ["500", () => new Response("{}", { status: 500 })],
      ["401", () => new Response("{}", { status: 401 })],
      ["403", () => new Response("{}", { status: 403 })],
      ["422", () => new Response("{}", { status: 422 })],
      ["429", () => new Response("{}", { status: 429 })],
    ];
    for (const [name, reply] of cases) {
      const w = world({ reply });
      await expect(w.run(PROMPT, { format: TEST_REVIEW_FORMAT }), name).rejects.toThrow();
      expect(w.posts, name).toHaveLength(1);
    }
  });

  it("falls back at most once: a 400 on today's request too is the call's failure (two requests, no loop, nothing booked)", async () => {
    const w = world({ reply: () => new Response("{}", { status: 400 }) });
    await expect(w.run(PROMPT, { format: TEST_REVIEW_FORMAT })).rejects.toThrow();
    expect(w.posts).toHaveLength(2);
    expect(w.booked).toHaveLength(0);
  });

  it("a refusal of a request that carried no format is the call's own failure, with the gateway's status as before (never read as a format refusal)", async () => {
    const w = world({ reply: () => new Response("{}", { status: 400 }) });
    const error = await w.run(PROMPT).catch((caught: unknown) => caught) as Error;
    expect(error.name).toBe("Error");
    expect((error.cause as { gatewayStatus?: number }).gatewayStatus).toBe(400);
    expect(w.logs.some((line) => line["event"] === "tier_review.reply_format_refused")).toBe(false);
  });

  it("a gateway failure after the send that is not the gateway's own refusal (a 504 from a load balancer) with a format in the request is told as the format's, held as today, and the model is sent none afterwards", async () => {
    let first = true;
    const w = world({ reply: () => (first ? (first = false, new Response("{}", { status: 504 })) : OK()) });
    const trace: SchemaTrace = { schemaSent: false, format: "plain" };
    await expect(w.run(PROMPT, { format: TEST_REVIEW_FORMAT, trace })).rejects.toBeInstanceOf(TierReviewNoRetry);
    expect(trace.schemaSent).toBe(true);
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT });
    expect(w.posts[1]!.body).toBe(JSON.stringify(TODAY));
  });

  it("a failure of a call that carried no format (a 504, or a call cut off) does not silence the format for the model", async () => {
    let n = 0;
    const w = world({ timeoutMs: 30, reply: () => { n += 1; return n === 1 ? new Response("{}", { status: 504 }) : n === 2 ? new Promise<Response>(() => undefined) : OK(); } });
    await expect(w.run(PROMPT)).rejects.toBeInstanceOf(TierReviewNoRetry);
    await expect(w.run(PROMPT)).rejects.toBeInstanceOf(TierReviewNoRetry);
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT });
    expect(bodyOf(w.posts[2]!)).toEqual(withFormat(TEST_REVIEW_FORMAT));
  });

  it("the same 504 without a format is not the format's: trace stays false and no model is silenced", async () => {
    const w = world({ alias: "amazon.nova-pro-v1:0", reply: () => new Response("{}", { status: 504 }) });
    const trace: SchemaTrace = { schemaSent: true, format: "plain" };
    await expect(w.run(PROMPT, { format: TEST_REVIEW_FORMAT, trace })).rejects.toBeInstanceOf(TierReviewNoRetry);
    expect(trace.schemaSent).toBe(false);
  });

  it("a call that goes unanswered with a format is told so (trace), books its worst case as today, and the model is sent no format afterwards", async () => {
    let first = true;
    const w = world({ timeoutMs: 30, reply: () => (first ? (first = false, new Promise<Response>(() => undefined)) : OK()) });
    const trace: SchemaTrace = { schemaSent: false, format: "plain" };
    await expect(w.run(PROMPT, { format: TEST_REVIEW_FORMAT, trace })).rejects.toBeInstanceOf(TierReviewNoRetry);
    expect(trace.schemaSent).toBe(true);
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT });
    expect(w.posts[1]!.body).toBe(JSON.stringify(TODAY));
  });

  it("an answer that came is not the format's failure: trace is false after a 2xx, and after a request sent without a format", async () => {
    const w = world({ reply: () => OK() });
    const trace: SchemaTrace = { schemaSent: false, format: "plain" };
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT, trace });
    expect(trace.schemaSent).toBe(false);
    const other = world({ alias: "gpt-5.1" });
    const again: SchemaTrace = { schemaSent: true, format: "plain" };
    await other.run(PROMPT, { format: TEST_REVIEW_FORMAT, trace: again });
    expect(again.schemaSent).toBe(false);
  });
  it("one timeout of a call with the format pauses it for ten minutes, not an hour: the next call after the ten minutes is sent the format again", async () => {
    let clock = Date.parse("2026-12-28T10:00:00Z");
    let n = 0;
    const w = world({ timeoutMs: 30, now: () => new Date(clock), reply: () => (++n === 1 ? new Promise<Response>(() => undefined) : OK()) });
    await expect(w.run(PROMPT, { format: TEST_REVIEW_FORMAT })).rejects.toBeInstanceOf(TierReviewNoRetry);
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT });
    expect(w.posts[1]!.body, "paused").toBe(JSON.stringify(TODAY));
    clock += 599_999;
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT });
    expect(w.posts[2]!.body, "a millisecond before the ten minutes").toBe(JSON.stringify(TODAY));
    clock += 1;
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT });
    expect(bodyOf(w.posts[3]!), "after the ten minutes").toEqual(withFormat(TEST_REVIEW_FORMAT));
  });

  it("refusals in a row: the third (with no answer carrying the format between) pauses the model for an hour; an answer that carried the format starts the count again", async () => {
    let clock = Date.parse("2026-12-28T10:00:00Z");
    let refuse = true;
    const w = world({ now: () => new Date(clock), reply: () => (refuse ? new Response("{}", { status: 400 }) : OK()) });
    const formatSent = () => w.posts.filter((post) => "output_config" in bodyOf(post)).length;
    // Two refusals, then an answer with the format: the count is back at none.
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined);
    clock += 600_000;
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined);
    clock += 600_000;
    refuse = false;
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT });
    expect(bodyOf(w.posts.at(-1)!), "an answer with the format").toEqual(withFormat(TEST_REVIEW_FORMAT));
    refuse = true;
    // Two more refusals are 1 and 2 in a row, not 3: each pauses ten minutes only.
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined);
    clock += 600_000;
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined);
    clock += 600_000;
    const before = formatSent();
    // The third in a row: an hour.
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined);
    expect(formatSent()).toBe(before + 1);
    expect(w.logs.filter((line) => line["event"] === "tier_review.reply_format_refused").map((line) => line["inARow"])).toEqual([1, 2, 1, 2, 3]);
    clock += 3_599_999;
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined);
    expect(formatSent(), "a millisecond before the hour: none").toBe(before + 1);
    clock += 1;
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined);
    expect(formatSent(), "after the hour: tried again").toBe(before + 2);
  });

  it("a timeout between refusals does not start the count again: refusal, refusal, a timeout, refusal is the third in a row", async () => {
    let clock = Date.parse("2026-12-28T10:00:00Z");
    let n = 0;
    const w = world({ timeoutMs: 30, now: () => new Date(clock), reply: () => (++n === 3 || n === 4 ? new Promise<Response>(() => undefined) : new Response("{}", { status: 400 })) });
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined); // refused (n = 1), plain re-send refused too (n = 2)
    clock += 600_000;
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined); // n = 3: unanswered with the format
    clock += 600_000;
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined); // n = 4: unanswered with the format again
    clock += 600_000;
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined); // n = 5: refused, the second in a row (the first was before the timeouts)
    clock += 600_000;
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined); // n = 7: refused, the third in a row
    expect(w.logs.filter((line) => line["event"] === "tier_review.reply_format_refused").map((line) => line["inARow"])).toEqual([1, 2, 3]);
  });

  it("three unanswered calls with the format in a row pause it for an hour; a pause already on is never shortened; an answer starts the count again", async () => {
    let clock = Date.parse("2026-12-28T10:00:00Z");
    let n = 0;
    const w = world({ timeoutMs: 30, now: () => new Date(clock), reply: () => (++n === 3 ? OK() : new Promise<Response>(() => undefined)) });
    const sent = async (): Promise<boolean> => { await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined); return "output_config" in bodyOf(w.posts.at(-1)!); };
    for (const step of [1, 2, 3]) { expect(await sent(), `call ${String(step)}`).toBe(true); clock += 600_000; }
    // The third was answered: two more silences are 1 and 2 (ten minutes each), the next is the third.
    for (const step of [4, 5, 6]) { expect(await sent(), `call ${String(step)}`).toBe(true); clock += 600_000; }
    expect(await sent(), "an hour after three in a row").toBe(false);
    clock += 3_000_000 - 1;
    expect(await sent(), "a millisecond before the hour").toBe(false);
    clock += 1;
    expect(await sent()).toBe(true);
  });

  it("the two counts do not start each other again, and a shorter pause from a call that was in flight never cuts the hour short", async () => {
    let clock = Date.parse("2026-12-28T10:00:00Z");
    const waiting: Array<(response: Response) => void> = [];
    let mode: "hang" | "refuse" | "held" = "hang";
    // (an unanswered call here is a 504 from a load balancer: counted like a call cut off, with no timer in the test)
    const w = world({ now: () => new Date(clock), reply: () => (mode === "hang" ? new Response("{}", { status: 504 }) : mode === "refuse" ? new Response("{}", { status: 400 }) : new Promise<Response>((resolve) => { waiting.push(resolve); })) });
    const call = () => w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined);
    const sent = () => "output_config" in bodyOf(w.posts.at(-1)!);
    await call(); clock += 600_000;
    await call(); clock += 600_000;
    mode = "refuse";
    await call(); clock += 600_000;
    mode = "hang";
    await call();
    clock += 600_000;
    await call();
    expect(sent(), "two silences, a refusal, a silence: the third silence, an hour").toBe(false);
    // A call sent before the hour began ends after it did: its ten minutes do not replace the hour.
    clock += 3_600_000;
    mode = "held";
    const first = call(); const second = call();
    await vi.waitFor(() => { expect(waiting).toHaveLength(2); });
    waiting[0]!(new Response("{}", { status: 504 }));
    await first;
    mode = "refuse"; // the plain re-send is refused too
    waiting[1]!(new Response("{}", { status: 400 }));
    await second;
    clock += 600_000;
    const withFormatSoFar = () => w.posts.filter((post) => "output_config" in bodyOf(post)).length;
    const before = withFormatSoFar();
    await call();
    expect(withFormatSoFar(), "still inside the hour").toBe(before);
  });

  it("OP 1229: says whether a call made now would carry the format: not while it is paused, and not for a model that cannot be named", async () => {
    let clock = Date.now();
    const w = world({ now: () => new Date(clock), reply: () => new Response("{}", { status: 504 }) });
    expect(await w.built.takesFormat(undefined, { now: true })).toBe(true);
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }).catch(() => undefined);
    expect(await w.built.takesFormat(undefined, { now: true }), "paused").toBe(false);
    expect(await w.built.takesFormat(undefined), "a pause aside").toBe(true);
    clock += 600_001;
    expect(await w.built.takesFormat(undefined, { now: true })).toBe(true);
    expect(await world({ routeDown: true }).built.takesFormat(undefined, { now: true })).toBe(false);
    expect(await world({ alias: "gpt-5.1" }).built.takesFormat({ provider: "openai", modelId: "gpt-5.1" }, { now: true })).toBe(false);
  });

  it("says which models are sent a format: a Claude model, not another, and a model that cannot be named", async () => {
    expect(await world().built.takesFormat(undefined)).toBe(true);
    expect(await world({ routeDown: true }).built.takesFormat(undefined), "cannot be named: yes, never ask it with no time").toBe(true);
    expect(await world({ alias: "gpt-5.1" }).built.takesFormat({ provider: "openai", modelId: "gpt-5.1" })).toBe(false);
    expect(await world().built.takesFormat({ provider: "anthropic", modelId: "claude-sonnet-4-6" })).toBe(true);
  });

  it("an access fault is not a refusal of the format: the gateway's 503 (Bedrock 401 or 403: not enabled, unavailable) and 403 are the call's own failure, with no second request, no line, and the format stays on", async () => {
    const faults: Array<() => Response> = [
      () => new Response("{}", { status: 503, headers: { "x-rovara-call-released": "1", "x-rovara-provider-error": "rejected" } }),
      () => new Response("{}", { status: 403, headers: { "x-rovara-call-released": "1", "x-rovara-provider-error": "rejected" } }),
    ];
    for (const fault of faults) {
      const w = world({ reply: fault });
      await expect(w.run(PROMPT, { format: TEST_REVIEW_FORMAT })).rejects.toThrow();
      expect(w.posts).toHaveLength(1);
      expect(w.logs.some((line) => line["event"] === "tier_review.reply_format_refused")).toBe(false);
      await expect(w.run(PROMPT, { format: TEST_REVIEW_FORMAT })).rejects.toThrow();
      expect(w.posts.map((post) => "output_config" in bodyOf(post)), "asked with the format again").toEqual([true, true]);
    }
  });

  it("a refusal whose plain re-send then times out is still the format's (trace stays set): never the final `sent_unanswered`", async () => {
    let n = 0;
    const w = world({ timeoutMs: 30, reply: () => (++n === 1 ? new Response("{}", { status: 400 }) : new Promise<Response>(() => undefined)) });
    const trace: SchemaTrace = { schemaSent: false, format: "plain" };
    await expect(w.run(PROMPT, { format: TEST_REVIEW_FORMAT, trace })).rejects.toBeInstanceOf(TierReviewNoRetry);
    expect(w.posts).toHaveLength(2);
    expect(w.posts[1]!.body).toBe(JSON.stringify(TODAY));
    expect(trace.schemaSent, "the call's time went to the format").toBe(true);
  });

  it("the call's log lines carry one fixed word for the format: `sent`, `paused` (a pause is on) or `plain` (none asked for)", async () => {
    let clock = Date.parse("2026-12-28T10:00:00Z");
    const w = world({ now: () => new Date(clock), reply: () => new Response("{}", { status: 504 }) });
    const word = async (format: typeof TEST_REVIEW_FORMAT | undefined): Promise<unknown> => {
      const trace: SchemaTrace = { schemaSent: false, format: "plain" };
      await w.run(PROMPT, { ...(format === undefined ? {} : { format }), trace }).catch(() => undefined);
      return w.logs.filter((line) => line["event"] === "tier_review.call_failed").at(-1)!["replyFormat"];
    };
    expect(await word(TEST_REVIEW_FORMAT), "a request that carried it").toBe("sent");
    expect(await word(TEST_REVIEW_FORMAT), "the model is paused now").toBe("paused");
    expect(await word(undefined), "none asked for").toBe("plain");
    clock += 600_000;
    expect(await word(TEST_REVIEW_FORMAT)).toBe("sent");
    expect(JSON.stringify(w.logs.filter((line) => line["event"] === "tier_review.call_failed")), "no reply text").not.toMatch(/findings|answers/u);
  });

  it("a request that carried the format and was answered leaves one line saying `sent`; a plain, refused-then-plain or paused call writes none", async () => {
    let n = 0;
    const w = world({ reply: () => (++n === 3 ? new Response("{}", { status: 400 }) : OK()) });
    const answered = () => w.logs.filter((line) => line["event"] === "tier_review.answered");
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT });
    expect(answered()).toEqual([expect.objectContaining({ taskId: "t1", purpose: "code_review", replyFormat: "sent" })]);
    expect(JSON.stringify(answered()), "no reply text").not.toContain("answers");
    await w.run(PROMPT);
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }); // refused, then plain
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT }); // paused
    expect(answered()).toHaveLength(1);
  });

  it("the cut answer's line carries the word too", async () => {
    const w = world({ reply: () => Response.json({ content: [{ type: "text", text: "{\"answers\":[" }], stop_reason: "max_tokens", usage: { input_tokens: 10, output_tokens: 4096 } }) });
    await w.run(PROMPT, { format: TEST_REVIEW_FORMAT, cutIsFailure: true }).catch(() => undefined);
    expect(w.logs.find((line) => line["event"] === "test_review.answer_cut")).toEqual(expect.objectContaining({ replyFormat: "sent" }));
  });
});
