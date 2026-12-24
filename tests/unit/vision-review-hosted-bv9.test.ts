// BV9: the hosted transport of the picture check (core-host/hosted-tier-review.ts with purpose `vision_review`): the pictures go to the customer's model gateway as inline JPEG blocks before the prompt, under the slot
// `tier_vision` of the task's own reviewer grant, priced on the pictures' token bound; pictures never ride on any other review, and a picture check never goes without them. Stubs as in hosted-tier-review-call.test.ts.
import { describe, expect, it, vi } from "vitest";
import { applyUpdateOps, evaluateCondition, VISION_CALL_PICTURE_BYTES_MAX, VISION_MAX_OUTPUT_TOKENS, type Condition, type StoredDocument, type UpdateOp } from "@agentx/contracts";
import { TierReviewAnswerCut, TierReviewNoRetry, callWithDeadline, tierReviewTask, type TierReviewImage } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { inlineImageBound } from "../../packages/model-gateway/src/inline-image.js";
import { MAX_BODY_BYTES } from "../../packages/model-gateway/src/guard.js";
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

function world(input: { store?: ReturnType<typeof rowsStore>["store"]; taskLimitMicros?: number; taskLimitSupported?: () => Promise<boolean>; room?: number; reply?: () => Promise<Response> | Response; booking?: (report: unknown) => Promise<boolean>; timeoutMs?: number } = {}) {
  const posts: Array<{ headers: Headers; body: string }> = [];
  const booked: unknown[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const fetchStub = (async (url: string | URL, init?: RequestInit) => {
    const where = new URL(String(url));
    if (where.pathname.endsWith("/rate-quote")) return Response.json({ runPrice: { ...price, expiresAt: Date.now() + 300_000 } });
    posts.push({ headers: new Headers(init?.headers), body: init?.body as string });
    if (input.reply === undefined) return Response.json({ content: [{ type: "text", text: "{\"findings\":[]}" }], usage: { input_tokens: 10, output_tokens: 5 } });
    const reply = input.reply;
    return new Promise<Response>((resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))); Promise.resolve(reply()).then(resolve, reject); });
  }) as unknown as typeof fetch;
  const flow = { log: (entry: Record<string, unknown>) => { logs.push(entry); }, store: input.store ?? (input.taskLimitMicros === undefined ? rowsStore().store : { ...rowsStore().store, get: async () => ({ ...TASK, taskLimitMicros: input.taskLimitMicros }) }), companyId: COMPANY, admission: { admit: async () => ({ allowed: true }) }, modelAccess: { route: async () => ({ alias: MODEL }) } };
  const built = hostedTierReview({
    env: { ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example", ROVARA_CORE_AGENT_MODEL: MODEL }, taskTokens: () => ({ signer, issuer: "https://api.example/v1/auth" }), flow: flow as never, companyId: COMPANY, now: () => new Date(),
    taskRoomUsd: async () => input.room ?? 5, booking: { bookUsageReport: input.booking ?? (async (report) => { booked.push(report); return true; }) }, fetch: fetchStub, ...(input.taskLimitSupported === undefined ? {} : { taskLimitSupported: input.taskLimitSupported }), ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  })!;
  const run = (prompt = PROMPT) => tierReviewTask.run({ taskId: "t1" }, () => built.call({ model: undefined, prompt, purpose: "code_review", signal: new AbortController().signal }));
  return { built, run, posts, booked, logs };
}
/** A JPEG header of the given size (a whole start of frame, then start of scan), as the gateway reads one (inline-image.ts). */
function jpeg(width: number, height: number): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9]);
}
const IMAGE: TierReviewImage = { mediaType: "image/jpeg", data: jpeg(1280, 720).toString("base64"), width: 1280, height: 720 };
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { op: string; reviewer?: { kind: string; slot: string; ceilingUsd: number } };
const callAs = (w: ReturnType<typeof world>, input: { purpose: "vision_review" | "code_review"; images?: TierReviewImage[] }) => tierReviewTask.run({ taskId: "t1" }, () => w.built.call({ model: undefined, prompt: PROMPT, signal: new AbortController().signal, ...input }));

describe("the hosted picture check call", () => {
  it("sends the pictures as inline image blocks before the prompt, with the picture check's output bound, under the tier_vision slot", async () => {
    const w = world();
    await callAs(w, { purpose: "vision_review", images: [IMAGE, IMAGE] });
    const body = JSON.parse(w.posts[0]!.body) as { max_tokens: number; messages: Array<{ content: Array<{ type: string; source?: unknown; text?: string }> }> };
    expect(body.max_tokens).toBe(VISION_MAX_OUTPUT_TOKENS);
    expect(body.messages[0]!.content.map((block) => block.type)).toEqual(["image", "image", "text"]);
    expect(body.messages[0]!.content[0]!.source).toEqual({ type: "base64", media_type: "image/jpeg", data: IMAGE.data });
    expect(body.messages[0]!.content[2]!.text).toBe(PROMPT);
    expect(claimsOf(w.posts[0]!.headers.get("x-api-key")!).reviewer).toMatchObject({ kind: "tier_review", slot: "tier_vision" });
  });

  it("prices the pictures into the call's ceiling (more pictures, a higher worst case)", async () => {
    const one = world(); await callAs(one, { purpose: "vision_review", images: [IMAGE] });
    const four = world(); await callAs(four, { purpose: "vision_review", images: [IMAGE, IMAGE, IMAGE, IMAGE] });
    const ceiling = (w: ReturnType<typeof world>) => claimsOf(w.posts[0]!.headers.get("x-api-key")!).reviewer!.ceilingUsd;
    expect(ceiling(four)).toBeGreaterThan(ceiling(one));
  });

  it("the meter prices the pictures' tokens too: a room that fits the prompt alone does not fit the pictures", async () => {
    const w = world({ room: 1 });
    expect(await w.built.meter({ taskId: "t1", purpose: "vision_review", model: undefined, promptChars: PROMPT.length, prompt: PROMPT })).toBe(true);
    expect(await w.built.meter({ taskId: "t1", purpose: "vision_review", model: undefined, promptChars: PROMPT.length, prompt: PROMPT, pictures: [{ mediaType: "image/jpeg", tokens: 2_000_000 }] })).not.toBe(true);
  });

  it("never sends pictures on another review, and never sends a picture check without pictures", async () => {
    const w = world();
    await expect(callAs(w, { purpose: "code_review", images: [IMAGE] })).rejects.toThrow();
    await expect(callAs(w, { purpose: "vision_review" })).rejects.toThrow();
    await expect(callAs(w, { purpose: "vision_review", images: [] })).rejects.toThrow();
    expect(w.posts).toHaveLength(0);
  });

  it("every other review still sends the prompt alone, as before", async () => {
    const w = world();
    await callAs(w, { purpose: "code_review" });
    expect((JSON.parse(w.posts[0]!.body) as { messages: Array<{ content: unknown }> }).messages[0]!.content).toBe(PROMPT);
  });

  it("the call's ceiling covers what the gateway holds for the very body it is sent (body less the pictures' base64, plus their header bound), so the gateway never refuses a picture check on its ceiling", async () => {
    for (const count of [1, 3, 6]) {
      const w = world();
      await callAs(w, { purpose: "vision_review", images: Array.from({ length: count }, () => IMAGE) });
      const body = w.posts[0]!.body;
      const blocks = (JSON.parse(body) as { messages: Array<{ content: Array<Record<string, unknown>> }> }).messages[0]!.content.filter((block) => block["type"] === "image");
      const bounds = blocks.map((block) => inlineImageBound(block)!);
      expect(bounds.every((bound) => bound !== undefined), "the gateway reads every picture's size").toBe(true);
      // model-gateway server.ts `inputBytes`: the body's bytes less the base64 data, plus the pictures' tokens; held at the widest input rate.
      const inputBytes = Buffer.byteLength(body) - bounds.reduce((sum, bound) => sum + bound.dataBytes, 0) + bounds.reduce((sum, bound) => sum + bound.tokens, 0);
      const gatewayMicros = Math.ceil(inputBytes * Math.max(price.inputUsdPerMillion, price.cacheWriteUsdPerMillion, price.cacheReadUsdPerMillion) + VISION_MAX_OUTPUT_TOKENS * price.outputUsdPerMillion);
      expect(Math.floor(claimsOf(w.posts[0]!.headers.get("x-api-key")!).reviewer!.ceilingUsd * 1_000_000), `${String(count)} pictures`).toBeGreaterThanOrEqual(gatewayMicros);
    }
  });

  it("billed exactly once, as every tier review: each picture check is its own billing run (TE2), and a paid answer is booked once under that run", async () => {
    const w = world();
    await callAs(w, { purpose: "vision_review", images: [IMAGE] });
    await callAs(w, { purpose: "vision_review", images: [IMAGE] });
    const runs = w.posts.map((post) => claimsOf(post.headers.get("x-api-key")!).op);
    expect(new Set(runs).size, "one run per call").toBe(2);
    expect(w.booked).toHaveLength(2);
    expect((w.booked as Array<{ entryId: string }>).map((report) => report.entryId)).toEqual(runs.map((run) => `tier-review:${run}`));
  });

  it("a picture check cut after it was sent is held at its worst case (with its pictures) once and never repeated or booked as spend (TE3: settled at the gateway's figure for its own run)", async () => {
    const shared = rowsStore();
    const w = world({ store: shared.store, reply: () => Promise.reject(new TypeError("fetch failed")) });
    await expect(callWithDeadline((input) => tierReviewTask.run({ taskId: "t1" }, () => w.built.call(input)), { model: undefined, prompt: PROMPT, purpose: "vision_review", images: [IMAGE, IMAGE] }, 10_000)).rejects.toBeInstanceOf(TierReviewNoRetry);
    expect(w.posts, "one request").toHaveLength(1);
    expect(w.booked).toHaveLength(0);
    const held = [...shared.rows.values()].filter((row) => row["entityType"] === "TIER_REVIEW_HELD");
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ taskId: "t1", callId: claimsOf(w.posts[0]!.headers.get("x-api-key")!).op });
    expect(held[0]!["worstMicros"]).toBe(Math.ceil(claimsOf(w.posts[0]!.headers.get("x-api-key")!).reviewer!.ceilingUsd * 1_000_000));
  });

  /** The gateway's reply to an answer, with why it stopped and its counts (as the 12-24 logs have them). */
  const answered = (text: string, stop: string, tokens: { output: number; thinking: number }) => () => Response.json({
    content: [{ type: "thinking", thinking: "" }, { type: "text", text }], stop_reason: stop, usage: { input_tokens: 3_822, output_tokens: tokens.output, output_tokens_details: { thinking_tokens: tokens.thinking } },
  });
  it("an answer cut off at the limit is booked once at its real counts, thrown as a cut answer and logged with its counts, never with its text", async () => {
    const partial = '{"pictures":[{"id":"p1","verdict":"looks_wrong","reason":"other_defect","region":{"x":0.24';
    const w = world({ reply: answered(partial, "max_tokens", { output: VISION_MAX_OUTPUT_TOKENS, thinking: 2_900 }) });
    const error: unknown = await callWithDeadline((input) => tierReviewTask.run({ taskId: "t1" }, () => w.built.call(input)), { model: undefined, prompt: PROMPT, purpose: "vision_review", images: [IMAGE] }, 10_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TierReviewAnswerCut);
    expect((error as TierReviewAnswerCut).text).toBe(partial);
    expect(w.posts, "never repeated at once").toHaveLength(1);
    expect(w.booked).toMatchObject([{ payload: { tokens: { input: 3_822, output: VISION_MAX_OUTPUT_TOKENS } } }]);
    // One line, and none that says the call itself failed.
    expect(w.logs).toHaveLength(1);
    expect(w.logs[0]).toMatchObject({ event: "vision_review.answer_cut", taskId: "t1", maxTokens: VISION_MAX_OUTPUT_TOKENS, outputTokens: VISION_MAX_OUTPUT_TOKENS, thinkingTokens: 2_900 });
    expect(JSON.stringify(w.logs)).not.toContain("looks_wrong");
  });

  it("a long answer that ended by itself is returned whole and not logged as cut; another review's cut answer is returned as before", async () => {
    const long = `{"pictures":[]}${" ".repeat(9_000)}`;
    const w = world({ reply: answered(long, "end_turn", { output: 2_990, thinking: 2_600 }) });
    expect(await callAs(w, { purpose: "vision_review", images: [IMAGE] })).toBe(long);
    expect(w.logs).toEqual([]);
    const other = world({ reply: answered("{", "max_tokens", { output: 4_096, thinking: 0 }) });
    expect(await callAs(other, { purpose: "code_review" })).toBe("{");
  });

  it("the money held for a call covers the whole limit: the grant's ceiling is at least the limit at the output price, and a room under it sends nothing", async () => {
    const w = world();
    await callAs(w, { purpose: "vision_review", images: [IMAGE] });
    const ceiling = claimsOf(w.posts[0]!.headers.get("x-api-key")!).reviewer!.ceilingUsd;
    const output = VISION_MAX_OUTPUT_TOKENS * price.outputUsdPerMillion / 1_000_000;
    expect(ceiling).toBeGreaterThan(output);
    const short = world({ room: output });
    await expect(callAs(short, { purpose: "vision_review", images: [IMAGE] })).rejects.toThrow();
    expect(short.posts).toHaveLength(0);
    expect(await short.built.meter({ taskId: "t1", purpose: "vision_review", model: undefined, promptChars: PROMPT.length, prompt: PROMPT, pictures: [{ mediaType: "image/jpeg", tokens: 1_500 }] })).toBe("room_short");
    expect(await w.built.meter({ taskId: "t1", purpose: "vision_review", model: undefined, promptChars: PROMPT.length, prompt: PROMPT, pictures: [{ mediaType: "image/jpeg", tokens: 1_500 }] })).toBe(true);
  });

  it("the call's pictures, at their bound and in base64, with a large prompt and the JSON around them, stay under the gateway's body bound (a larger body is refused unpaid)", () => {
    expect(Math.ceil(VISION_CALL_PICTURE_BYTES_MAX / 3) * 4 + 64 * 1024).toBeLessThan(MAX_BODY_BYTES);
  });
});
