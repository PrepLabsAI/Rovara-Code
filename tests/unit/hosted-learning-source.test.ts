// A company whose AI is its own OpenAI key learns on that key: the saved AI choice picks the gateway's learning path and the model (company-learning-source.ts, hosted-learning.ts). An injected fetch stands in
// for the gateway; nothing reaches a network and no key exists. Proved: routing per source, the model per purpose, the token's `mdl` binding, the pause on the OpenAI path, and fail-closed for every source with no path.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { CORE_LEARNING_MODEL_DEFAULT, CORE_LEARNING_MODEL_VARIABLE, type OrgId } from "@agentx/contracts";
import type { TokenSigner } from "../../packages/broker/src/developer/tokens.js";
import { CORE_AGENT_MODEL_VARIABLE, CORE_MODEL_GATEWAY_URL_VARIABLE, taskKeySigner } from "../../packages/broker/src/core-host/gateway-model-access.js";
import { hostedLessonsLearning } from "../../packages/broker/src/core-host/hosted-learning.js";
import { OPENAI_LEARNING_MODELS, companyLearningProvider, learningProviderOfChoice } from "../../packages/broker/src/core-host/company-learning-source.js";
import { LEARNING_CALL_FAILED, LEARNING_NOT_AVAILABLE, LEARNING_PAUSE_HEADER } from "../../packages/broker/src/lessons/gateway-learning.js";
import { isLearningRefusal } from "../../packages/broker/src/lessons/pause.js";
import { companyRecordsGateway } from "../../packages/broker/src/core-host/company-records-gateway.js";
import { aiView, learningView } from "../../packages/model-gateway/src/company-records-route.js";
import { signedRunPriceResponse } from "../support/signed-run-price-fetch.js";

const ORG = "org_lsource00000000a0000" as OrgId;
const OTHER = "org_lsource00000000b0000" as OrgId;
const GATEWAY = "https://gateway.staging.example";
const NOW = 1_800_000_000_000;
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const exported = pair.publicKey.export({ format: "jwk" }) as { n: string; e: string };
const KID = createHash("sha256").update(pair.publicKey.export({ type: "spki", format: "der" })).digest("base64url").slice(0, 16);
const bareKey = (): TokenSigner => ({
  publicJwk: async () => ({ kty: "RSA", n: exported.n, e: exported.e, kid: KID, alg: "RS256", use: "sig" }) as never,
  sign: async (input) => sign("sha256", input, pair.privateKey),
});
const tokens = () => ({ signer: taskKeySigner(bareKey()), issuer: "https://api.staging.example/v1/auth" });
const ENV = { [CORE_MODEL_GATEWAY_URL_VARIABLE]: GATEWAY, [CORE_AGENT_MODEL_VARIABLE]: "claude-sonnet-5-5", [CORE_LEARNING_MODEL_VARIABLE]: "claude-sonnet-5-5" };
const MODELS = ["claude-sonnet-5-5", CORE_LEARNING_MODEL_DEFAULT, "gpt-6.2-sol", "gpt-6.1-terra"];

const messagesAnswer = () => Response.json({ model: "claude-sonnet-5-5", content: [{ type: "text", text: "from claude" }] });
const chatAnswer = () => Response.json({ model: "gpt-6.2-sol", choices: [{ message: { role: "assistant", content: "from openai" } }] });
interface Seen { url: string; init: RequestInit }
function recording(answer: (url: string) => Response = (url) => (url.endsWith("/chat/completions") ? chatAnswer() : messagesAnswer())) {
  const seen: Seen[] = [];
  const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
    const quote = signedRunPriceResponse(String(url), [ORG, OTHER], MODELS, NOW, GATEWAY);
    if (quote !== undefined) return quote;
    seen.push({ url: String(url), init: init ?? {} });
    return answer(String(url));
  }) as unknown as typeof fetch;
  return { seen, fetchImpl };
}
const claimsOf = (seen: Seen) => JSON.parse(Buffer.from((seen.init.headers as Record<string, string>)["x-api-key"]!.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
const bodyOf = (seen: Seen) => JSON.parse(seen.init.body as string) as Record<string, unknown>;
const call = (purpose: "reflect" | "judge" | "distill" | "outcome" = "reflect", over: Record<string, unknown> = {}) =>
  ({ purpose, system: "fixed rules", user: "the task, framed as data", maxOutputTokens: 400, workspaceId: ORG, project: "payments", budgetUsd: 0.15, ...over });
const choice = (source: unknown, state: unknown = "chosen") => ({ source, state });
const portFor = (fetchImpl: typeof fetch, ai: { source?: unknown; state?: unknown } | (() => Promise<never>), env: NodeJS.ProcessEnv = ENV) => {
  const read = typeof ai === "function" ? ai : async () => ({ company: ORG, ai });
  const source = companyLearningProvider({ read: read as never });
  return hostedLessonsLearning(env, tokens, { fetch: fetchImpl, now: () => NOW, timeoutMs: 500 })(ORG, { source })!;
};
const refusedWith = async (action: Promise<unknown>) => {
  const error = await action.then(() => undefined, (caught: unknown) => caught);
  expect(isLearningRefusal(error)).toBe(true);
  return error as { code: string; message: string };
};

describe("which provider a saved AI choice learns on", () => {
  it.each([
    [choice("openai_key"), "openai"], [choice("anthropic_key"), "anthropic"], [choice("rovara"), "anthropic"], [{ state: "none", version: 0 }, "anthropic"],
    [choice("bedrock_byo"), undefined], [choice("openrouter_key"), undefined], [choice("custom_endpoint"), undefined], [choice("gemini_key"), undefined], [choice(undefined), undefined], [choice(7), undefined],
  ])("%j -> %s", (ai, provider) => { expect(learningProviderOfChoice(ai)).toBe(provider); });

  it.each([[{ state: "unreadable", version: 3 }], [choice("openai_key", "unreadable")], [choice("openai_key", "unknown-state")], [{ source: "openai_key" }], [{}]])("%j does not read: a fault, never a provider", (ai) => {
    expect(() => learningProviderOfChoice(ai)).toThrow();
  });

  it("one OpenAI model per purpose: gpt-6.2-sol writes the lessons, gpt-6.1-terra judges", () => {
    expect(OPENAI_LEARNING_MODELS).toEqual({ reflect: "gpt-6.2-sol", distill: "gpt-6.2-sol", judge: "gpt-6.1-terra", outcome: "gpt-6.1-terra" });
  });

  it("the reader asks the gateway for THIS company's record and passes a read failure on (a fault, not a pause)", async () => {
    const read = vi.fn(async (company: string) => ({ company, ai: choice("openai_key") }));
    expect(await companyLearningProvider({ read: read as never })(ORG)).toBe("openai");
    expect(read).toHaveBeenCalledWith(ORG);
    await expect(companyLearningProvider({ read: async () => { throw new Error("down"); } })(ORG)).rejects.toThrow("down");
  });
});

describe("provider routing per source", () => {
  it("an OpenAI-key company: reflect goes to the OpenAI path on gpt-6.2-sol; judge and outcome on gpt-6.1-terra; the token's mdl is that one model and the request names it", async () => {
    const r = recording();
    const port = portFor(r.fetchImpl, choice("openai_key"));
    const answers = [await port.model.complete(call("reflect")), await port.model.complete(call("judge")), await port.model.complete(call("outcome"))];
    expect(answers.map((a) => a.text)).toEqual(["from openai", "from openai", "from openai"]);
    expect(r.seen.map((s) => s.url)).toEqual(Array(3).fill(`${GATEWAY}/v1/learning/openai/chat/completions`));
    expect(r.seen.map((s) => claimsOf(s).mdl)).toEqual([["gpt-6.2-sol"], ["gpt-6.1-terra"], ["gpt-6.1-terra"]]);
    expect(r.seen.map((s) => bodyOf(s).model)).toEqual(["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-terra"]);
    // GPT-6 lists no `minimal`: gpt-6.2-sol rejects `none` (so `low`), gpt-6.1-terra takes `none` (the judges keep their whole token ceiling for the verdict).
    expect(r.seen.map((s) => bodyOf(s).reasoning_effort)).toEqual(["low", "none", "none"]);
    for (const s of r.seen) {
      expect(claimsOf(s)).toMatchObject({ stp: "rovara-lessons-learning-call", cid: ORG, pid: "payments" });
      expect(bodyOf(s)).toMatchObject({ max_completion_tokens: 400, messages: [{ role: "system", content: "fixed rules" }, { role: "user", content: "the task, framed as data" }] });
      expect(JSON.stringify(s.init)).not.toContain("claude");
    }
  });

  it.each([[choice("anthropic_key")], [choice("rovara")], [{ state: "none", version: 0 }]])("%j: the Anthropic path on the company's Claude learning model, as before", async (ai) => {
    const r = recording();
    const port = portFor(r.fetchImpl, ai);
    expect((await port.model.complete(call("judge"))).text).toBe("from claude");
    expect(r.seen.map((s) => s.url)).toEqual([`${GATEWAY}/v1/learning/messages`]);
    expect(claimsOf(r.seen[0]!).mdl).toEqual(["claude-sonnet-5-5"]);
    expect(bodyOf(r.seen[0]!)).toMatchObject({ model: "claude-sonnet-5-5", max_tokens: 400, system: "fixed rules" });
  });

  it("no source reader (an install without company records): the Anthropic path, as before", async () => {
    const r = recording();
    const port = hostedLessonsLearning(ENV, tokens, { fetch: r.fetchImpl, now: () => NOW })(ORG)!;
    await port.model.complete(call());
    expect(r.seen.map((s) => s.url)).toEqual([`${GATEWAY}/v1/learning/messages`]);
  });

  it("the source is read for every call: a company that changes its choice learns on the new one at once", async () => {
    const r = recording();
    let now = choice("anthropic_key");
    const source = companyLearningProvider({ read: (async () => ({ company: ORG, ai: now })) as never });
    const port = hostedLessonsLearning(ENV, tokens, { fetch: r.fetchImpl, now: () => NOW })(ORG, { source })!;
    await port.model.complete(call());
    now = choice("openai_key");
    await port.model.complete(call());
    expect(r.seen.map((s) => s.url.slice(GATEWAY.length))).toEqual(["/v1/learning/messages", "/v1/learning/openai/chat/completions"]);
  });
});

describe("fail closed: a source with no learning path, an unreadable record or no connected provider is a pause or a fault, never another provider", () => {
  it.each([[choice("bedrock_byo")], [choice("openrouter_key")], [choice("custom_endpoint")], [choice("something-new")]])("%j: no_provider with the fixed words, quote and complete both, and nothing is sent", async (ai) => {
    const r = recording();
    const port = portFor(r.fetchImpl, ai);
    expect(await port.model.quote!(call())).toEqual({ ok: false, code: "no_provider" });
    const refused = await refusedWith(port.model.complete(call()));
    expect(refused.code).toBe("no_provider");
    expect(refused.message).toBe(LEARNING_NOT_AVAILABLE);
    expect(r.seen).toEqual([]);
  });

  it("a record that cannot be read is a failure in fixed words (never a pause, never the Anthropic path in its place): nothing is sent", async () => {
    const r = recording();
    const port = portFor(r.fetchImpl, async () => { throw new Error("gateway sk-ant-secret"); });
    for (const action of [port.model.quote!(call()), port.model.complete(call())]) {
      const error = await action.then(() => undefined, (caught: unknown) => caught);
      expect(isLearningRefusal(error)).toBe(false);
      expect((error as Error).message).toBe("The learning model could not be chosen.");
    }
    expect(r.seen).toEqual([]);
  });

  it("another company's workspace is refused before the source is read", async () => {
    const r = recording();
    const read = vi.fn(async () => ({ company: ORG, ai: choice("openai_key") }));
    const port = hostedLessonsLearning(ENV, tokens, { fetch: r.fetchImpl, now: () => NOW })(ORG, { source: companyLearningProvider({ read: read as never }) })!;
    expect((await refusedWith(port.model.complete(call("reflect", { workspaceId: OTHER })))).code).toBe("no_provider");
    expect(read).not.toHaveBeenCalled();
    expect(r.seen).toEqual([]);
  });

  it("the gateway's own pause on the OpenAI path (no OpenAI key connected, no room, lessons off) is the same pause code, and nothing is echoed", async () => {
    for (const [status, reason] of [[403, "no_provider"], [422, "monthly_limit"], [422, "no_budget"], [422, "cost_too_high"], [403, "lessons_off"], [403, "something_new"]] as const) {
      const r = recording(() => new Response(JSON.stringify({ error: { type: "lessons_paused", message: "gateway words sk-ant-secret" } }), { status, headers: { "content-type": "application/json", [LEARNING_PAUSE_HEADER]: reason } }));
      const refused = await refusedWith(portFor(r.fetchImpl, choice("openai_key")).model.complete(call()));
      expect(refused.code).toBe(reason === "something_new" ? "model_failed" : reason);
      expect(refused.message).not.toMatch(/sk-ant|gateway words/u);
      expect(r.seen.map((s) => s.url)).toEqual([`${GATEWAY}/v1/learning/openai/chat/completions`]);
    }
  });

  it("a fault on the OpenAI path (502, a Messages-shaped body, an unreachable gateway) is an ordinary failure, never a pause", async () => {
    for (const answer of [() => Response.json({ error: { type: "provider_error" } }, { status: 502 }), () => messagesAnswer(), () => { throw new Error("connect ECONNREFUSED"); }]) {
      const r = recording(answer);
      const error = await portFor(r.fetchImpl, choice("openai_key")).model.complete(call()).then(() => undefined, (caught: unknown) => caught);
      expect(isLearningRefusal(error)).toBe(false);
      expect((error as Error).message).toBe(LEARNING_CALL_FAILED);
    }
  });

  it("the per-call cap is still Code's on the OpenAI path: a call above its cap is refused before any token is minted", async () => {
    const r = recording();
    const port = portFor(r.fetchImpl, choice("openai_key"));
    expect((await refusedWith(port.model.complete(call("reflect", { user: "x".repeat(200_000), maxHoldUsd: 0.15 })))).code).toBe("cost_too_high");
    expect(await port.model.quote!(call("judge", { maxHoldUsd: 0.000001 }))).toEqual({ ok: false, code: "cost_too_high" });
    expect(r.seen).toEqual([]);
  });
});

// The gateway's OWN record answers (company-records-route.ts aiView, learningView) through the real records client and the real reader: `{state:"none"}` and `{state:"unreadable"}` carry no `source`.
describe("the real gateway's company records, end to end", () => {
  const item = (over: Record<string, string> = {}) => ({ companyId: ORG, source: "rovara", version: 2, updatedAt: "2026-12-03T10:00:00.000Z", updatedBy: "person-1", ...over });
  const run = (record: Parameters<typeof aiView>[0]) => {
    const r = recording();
    const posted: unknown[] = [];
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url) === `${GATEWAY}/v1/service/company-records`) {
        posted.push(JSON.parse(init?.body as string));
        return Response.json({ company: ORG, limits: [], unreadable: [], ai: aiView(record, ORG), learning: learningView(undefined, ORG) });
      }
      return r.fetchImpl(url as string, init);
    }) as unknown as typeof fetch;
    const records = companyRecordsGateway({ gatewayUrl: GATEWAY, signing: tokens, fetch: fetchImpl, now: () => NOW });
    const port = hostedLessonsLearning(ENV, tokens, { fetch: fetchImpl, now: () => NOW, timeoutMs: 500 })(ORG, { source: companyLearningProvider(records) })!;
    return { port, seen: r.seen, posted };
  };

  it("the gateway's output for a company with NO saved choice has no source: it reads, and learns on the Anthropic path as it always did", () => {
    expect(aiView(undefined, ORG)).toEqual({ state: "none", version: 0 });
    return run(undefined).port.model.complete(call()).then((answer) => { expect(answer.text).toBe("from claude"); });
  });

  it("no saved choice: the Anthropic path on the Claude learning model, and the records read named this company", async () => {
    const w = run(undefined);
    await w.port.model.complete(call("judge"));
    expect(w.seen.map((s) => s.url)).toEqual([`${GATEWAY}/v1/learning/messages`]);
    expect(claimsOf(w.seen[0]!).mdl).toEqual(["claude-sonnet-5-5"]);
    expect(w.posted).toEqual([{ company: ORG, op: "records.read" }]);
  });

  it("a stored record the gateway cannot read (another company's row, an unknown source) has no source either: a fault in fixed words, nothing sent, never a pause and never another provider", async () => {
    for (const record of [item({ companyId: OTHER }), item({ source: "not-a-source" })]) {
      expect(aiView(record, ORG).state).toBe("unreadable");
      expect("source" in aiView(record, ORG)).toBe(false);
      const w = run(record);
      for (const action of [w.port.model.quote!(call()), w.port.model.complete(call())]) {
        const error = await action.then(() => undefined, (caught: unknown) => caught);
        expect(isLearningRefusal(error)).toBe(false);
        expect((error as Error).message).toBe("The learning model could not be chosen.");
      }
      expect(w.seen).toEqual([]);
    }
  });

  it("a saved choice: openai_key learns on the OpenAI path; rovara and anthropic_key on the Anthropic path; own Bedrock, OpenRouter and an own endpoint pause with nothing sent", async () => {
    for (const [source, url] of [["openai_key", "/v1/learning/openai/chat/completions"], ["rovara", "/v1/learning/messages"], ["anthropic_key", "/v1/learning/messages"]] as const) {
      const w = run(item({ source }));
      await w.port.model.complete(call());
      expect(w.seen.map((s) => s.url.slice(GATEWAY.length)), source).toEqual([url]);
    }
    for (const source of ["bedrock_byo", "openrouter_key", "custom_endpoint"]) {
      const w = run(item({ source }));
      expect((await refusedWith(w.port.model.complete(call()))).code, source).toBe("no_provider");
      expect(w.seen, source).toEqual([]);
    }
  });
});
