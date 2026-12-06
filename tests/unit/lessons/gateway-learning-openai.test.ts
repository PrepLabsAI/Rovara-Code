// The learning call on the company's own OpenAI key: the Anthropic Messages shape of a learning call is converted to Chat Completions and the answer back, on the gateway's
// /v1/learning/openai/chat/completions path. An injected fetch stands in for the gateway; nothing reaches a network.
import { describe, expect, it, vi } from "vitest";
import { ROVARA_AI_PAUSED_MESSAGE } from "@agentx/contracts";
import { LEARNING_CALL_FAILED, createGatewayLearningModel } from "../../../packages/broker/src/lessons/gateway-learning.js";
import { LEARNING_MESSAGES_PATH, LEARNING_OPENAI_EFFORT, LEARNING_OPENAI_PATH, LEARNING_WIRES, learningOpenAiEffort } from "../../../packages/broker/src/lessons/gateway-learning-wire.js";
import { LearningRefusal } from "../../../packages/broker/src/lessons/pause.js";

const CALL = { purpose: "reflect" as const, system: "You write lessons.", user: "What did this task teach?", maxOutputTokens: 800, workspaceId: "org_staging0000000000001", project: "payments" };
const TOKEN = "learning-token-for-one-call";
const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const chatAnswer = (content: unknown, over: Record<string, unknown> = {}) => ({ id: "c1", model: "gpt-5-2025-08-07", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 }, ...over });

function openai(reply: () => Response | Promise<Response>, issued: { token: string; model: string } | null = { token: TOKEN, model: "gpt-5" }) {
  const fetch = vi.fn<(url: URL | string, init?: RequestInit) => Promise<Response>>(async () => await reply());
  return { fetch, model: createGatewayLearningModel({ gatewayUrl: "https://gateway.example", provider: "openai", token: async () => issued ?? undefined, fetch: fetch as unknown as typeof globalThis.fetch }) };
}

describe("request conversion (Anthropic Messages shape in, Chat Completions out)", () => {
  it("posts to the OpenAI learning path with the learning token, the system text as a system message and the output ceiling as max_completion_tokens at minimal reasoning", async () => {
    const { fetch, model } = openai(() => answer(200, chatAnswer("Lesson: pin the retry.")));
    await model.complete(CALL);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(`https://gateway.example${LEARNING_OPENAI_PATH}`);
    expect(LEARNING_OPENAI_PATH).toBe("/v1/learning/openai/chat/completions");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    const headers = init?.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(TOKEN);
    expect(headers["anthropic-version"]).toBeUndefined();
    expect(JSON.parse(init?.body as string)).toEqual({
      model: "gpt-5", max_completion_tokens: 800, reasoning_effort: "minimal",
      messages: [{ role: "system", content: CALL.system }, { role: "user", content: CALL.user }],
    });
    expect(LEARNING_OPENAI_EFFORT).toBe("minimal");
  });

  it("the effort follows the model: gpt-5 minimal; gpt-6.2-sol low (it rejects none); gpt-6.1-terra and gpt-6-luna none; any other model low (GPT-6 lists no minimal)", () => {
    expect(["gpt-5", "gpt-5-mini", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-6.3-astra"].map(learningOpenAiEffort)).toEqual(["minimal", "minimal", "low", "none", "none", "low"]);
    const wire = LEARNING_WIRES.openai.request("gpt-6.2-sol", { system: "s", user: "u", maxOutputTokens: 800 });
    expect(wire).toMatchObject({ model: "gpt-6.2-sol", max_completion_tokens: 800, reasoning_effort: "low" });
    expect(LEARNING_WIRES.openai.request("gpt-6.1-terra", { system: "s", user: "u", maxOutputTokens: 60 })).toMatchObject({ reasoning_effort: "none" });
  });

  it("the Anthropic wire is unchanged: /v1/learning/messages, anthropic-version, system and max_tokens at the top level", async () => {
    const fetch = vi.fn(async () => answer(200, { model: "claude-haiku-5-5", content: [{ type: "text", text: "ok" }] }));
    const model = createGatewayLearningModel({ gatewayUrl: "https://gateway.example", token: async () => ({ token: TOKEN, model: "claude-haiku-5-5" }), fetch: fetch });
    await model.complete(CALL);
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe(`https://gateway.example${LEARNING_MESSAGES_PATH}`);
    expect((init.headers as Record<string, string>)["anthropic-version"]).toBe("2023-06-01");
    expect(JSON.parse(init.body as string)).toEqual({ model: "claude-haiku-5-5", max_tokens: 800, system: CALL.system, messages: [{ role: "user", content: CALL.user }] });
    expect(Object.keys(LEARNING_WIRES).sort()).toEqual(["anthropic", "openai"]);
  });

  it("the model in the request is the model the token was made for (the token's mdl binding), whatever the call says", async () => {
    const { fetch, model } = openai(() => answer(200, chatAnswer("x")), { token: TOKEN, model: "gpt-5-mini" });
    await model.complete({ ...CALL, model: "gpt-5-codex" } as typeof CALL);
    expect((JSON.parse(fetch.mock.calls[0]![1]?.body as string) as { model: string }).model).toBe("gpt-5-mini");
  });
});

describe("answer conversion (Chat Completions in, the pipeline's text out)", () => {
  it("reads the first choice's text, the model that answered, and the call's budget as its cost (the OpenAI path sends no cost header)", async () => {
    const { model } = openai(() => answer(200, chatAnswer("{\"candidates\":[]}")));
    expect(await model.complete({ ...CALL, budgetUsd: 0.05 })).toEqual({ text: "{\"candidates\":[]}", costUsd: 0.05, model: "gpt-5-2025-08-07" });
    expect((await openai(() => answer(200, chatAnswer("x"))).model.complete(CALL)).costUsd).toBe(0);
    // An empty text (the ceiling spent on thinking) is an empty answer for the caller to reject, not a crash here.
    expect((await openai(() => answer(200, chatAnswer(""))).model.complete(CALL)).text).toBe("");
    // No model in the answer: the token's.
    expect((await openai(() => answer(200, chatAnswer("x", { model: undefined }))).model.complete(CALL)).model).toBe("gpt-5");
  });

  it("an answer that holds no text (a refusal, a tool call, no choices, a Messages-shaped body, junk) is an ordinary failure in fixed words", async () => {
    const bodies: unknown[] = [
      chatAnswer(null, { choices: [{ message: { role: "assistant", content: null, refusal: "zzq" } }] }), { choices: [] }, { choices: "zzq" }, { choices: [null] }, { choices: [{ message: null }] },
      { model: "claude-x", content: [{ type: "text", text: "zzq" }] }, "zzq not json", [], null,
    ];
    for (const body of bodies) {
      const failed = await openai(() => answer(200, body)).model.complete(CALL).catch((error: unknown) => error);
      expect(failed).not.toBeInstanceOf(LearningRefusal);
      expect((failed as Error).message).toBe(LEARNING_CALL_FAILED);
    }
  });

  it("429, 502, 503 and a network failure are ordinary failures; nothing the gateway sent is echoed", async () => {
    for (const reply of [() => answer(429, { error: { type: "budget_held", message: "zzq" } }), () => answer(502, { error: { type: "provider_error", message: "zzq" } }), () => answer(503, ""), () => Promise.reject(new Error("zzq socket"))]) {
      const failed = await openai(reply).model.complete(CALL).catch((error: unknown) => error);
      expect(failed).not.toBeInstanceOf(LearningRefusal);
      expect((failed as Error).message).toBe(LEARNING_CALL_FAILED);
    }
  });
});

describe("pauses on the OpenAI path are read as on the Anthropic path", () => {
  it("lessons_paused with its header is a LearningRefusal with that code; an unknown code reads as model_failed; no word of the body is echoed", async () => {
    for (const [header, code] of [["lessons_off", "lessons_off"], ["no_provider", "no_provider"], ["monthly_limit", "monthly_limit"], ["no_budget", "no_budget"], ["cost_too_high", "cost_too_high"], ["something-new", "model_failed"]] as const) {
      const { model } = openai(() => answer(403, { error: { type: "lessons_paused", message: "zzq secret detail" } }, { "x-rovara-lessons-pause": header }));
      const refused = await model.complete(CALL).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(LearningRefusal);
      expect((refused as LearningRefusal).code).toBe(code);
      expect((refused as Error).message).not.toContain("zzq");
    }
  });

  it("the install's Rovara AI pause (403 with its fixed message) is a no_provider refusal with the fixed words", async () => {
    const { model } = openai(() => answer(403, { type: "error", error: { type: "permission_error", message: ROVARA_AI_PAUSED_MESSAGE } }));
    const refused = await model.complete(CALL).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(LearningRefusal);
    expect((refused as LearningRefusal).code).toBe("no_provider");
    expect((refused as Error).message).toBe(ROVARA_AI_PAUSED_MESSAGE);
  });

  it("a pause means nothing reached a provider: the lease's mark is taken back (callNotSent), as on the Anthropic path", async () => {
    const { withLearningAttempt } = await import("../../../packages/broker/src/lessons/learning-deadline.js");
    const calls: string[] = [];
    const attempt = { deadlineAt: Date.now() + 60_000, callStarting: async () => { calls.push("starting"); }, callNotSent: async () => { calls.push("notSent"); } };
    const { model } = openai(() => answer(403, { error: { type: "lessons_paused" } }, { "x-rovara-lessons-pause": "lessons_off" }));
    await withLearningAttempt(attempt as never, async () => { await model.complete(CALL).catch(() => undefined); });
    expect(calls).toEqual(["starting", "notSent"]);
  });

  it("no learning token: no_provider and nothing is sent", async () => {
    const { fetch, model } = openai(() => answer(200, chatAnswer("x")), null);
    const refused = await model.complete(CALL).catch((error: unknown) => error);
    expect((refused as LearningRefusal).code).toBe("no_provider");
    expect(fetch).not.toHaveBeenCalled();
  });
});
