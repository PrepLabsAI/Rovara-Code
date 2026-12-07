// C-DISCOVER: the tool-use and structured-output check made with the company's own credential: what counts as passing, what a refusal does, how much one run may spend and which models go first. Fakes only: no key, no network.
import { describe, expect, it } from "vitest";
import { callPriceMicros, REACHABLE_PROBE_AGAIN_AFTER_MS, type ReachableModel } from "../../packages/gateway-client/src/reachable-models.js";
import { checkDue, classifyStructuredProbe, filledShape, PROBE_RETRY_AFTER_MS, runCompanyProbes, toolCallsOf } from "../../packages/model-gateway/src/reachable-models-probe.js";
import { PROBE_MAX_COST_MICROS, probeRequest, STRUCTURED_TOOL } from "../../packages/model-gateway/src/model-catalog-probe.js";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const model = (id: string, over: Partial<ReachableModel> = {}): ReachableModel => ({ source: "openai", name: id, id, identity: id, availability: { state: "ready" }, toolUse: "unchecked", structuredOutput: "unchecked", prices: { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 4_000_000, basis: "list" }, ...over });
const GOOD = { ok: true, count: 3, label: "beta" };
const openaiAnswer = (input: unknown) => ({ status: 200, json: { choices: [{ message: { tool_calls: [{ function: { name: STRUCTURED_TOOL.name, arguments: JSON.stringify(input) } }] } }], usage: { prompt_tokens: 200, completion_tokens: 30 } } });
const anthropicAnswer = (input: unknown) => ({ status: 200, json: { content: [{ type: "tool_use", name: STRUCTURED_TOOL.name, input }], usage: { input_tokens: 200, output_tokens: 30 } } });
const converseAnswer = (input: unknown) => ({ status: 200, json: { output: { message: { content: [{ toolUse: { name: STRUCTURED_TOOL.name, input } }] } }, usage: { inputTokens: 200, outputTokens: 30 } } });
/** The same model with no exact price (a model nothing priced is never checked or proposed). */
const unpriced = (m: ReachableModel): ReachableModel => { const copy = { ...m }; delete copy.prices; return copy; };

describe("reading one answer", () => {
  it("a tool call that fills the shape exactly passes both facts, on every provider's own answer shape", () => {
    expect(classifyStructuredProbe("openai", openaiAnswer(GOOD))).toMatchObject({ toolUse: "passed", structuredOutput: "tool" });
    expect(classifyStructuredProbe("anthropic", anthropicAnswer(GOOD))).toMatchObject({ toolUse: "passed", structuredOutput: "tool" });
    expect(classifyStructuredProbe("invoke", anthropicAnswer(GOOD))).toMatchObject({ toolUse: "passed", structuredOutput: "tool" });
    expect(classifyStructuredProbe("converse", converseAnswer(GOOD))).toMatchObject({ toolUse: "passed", structuredOutput: "tool" });
  });
  it("a tool call with the wrong types or values passes the tool fact and fails the shape", () => {
    for (const wrong of [{ ok: "true", count: 3, label: "beta" }, { ok: true, count: "3", label: "beta" }, { ok: true, count: 3, label: "gamma" }, { ok: true, count: 3 }, {}]) {
      expect(classifyStructuredProbe("openai", openaiAnswer(wrong))).toMatchObject({ toolUse: "passed", structuredOutput: "none" });
    }
    expect(filledShape(GOOD)).toBe(true);
    expect(filledShape(undefined)).toBe(false);
  });
  it("an answer with no call fails the tool fact; arguments that are not JSON fail the shape only", () => {
    expect(classifyStructuredProbe("openai", { status: 200, json: { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } } })).toMatchObject({ toolUse: "failed", structuredOutput: "none" });
    const broken = { status: 200, json: { choices: [{ message: { tool_calls: [{ function: { name: STRUCTURED_TOOL.name, arguments: "{not json" } }] } }], usage: { prompt_tokens: 5, completion_tokens: 2 } } };
    expect(classifyStructuredProbe("openai", broken)).toMatchObject({ toolUse: "passed", structuredOutput: "none" });
    expect(toolCallsOf("openai", broken.json)[0]!.input).toBeUndefined();
  });
  it("a 400 is the request not suiting the model (nothing settled, asked again soon); 403 and 404 mean this company cannot use it; throttling and provider errors learn nothing", () => {
    expect(classifyStructuredProbe("openai", { status: 400, json: { error: {} } })).toMatchObject({ toolUse: "unchecked", structuredOutput: "unchecked", badRequest: true });
    expect(classifyStructuredProbe("openai", { status: 403, json: {} })).toMatchObject({ refused: true });
    expect(classifyStructuredProbe("openai", { status: 404, json: {} })).toMatchObject({ refused: true });
    for (const status of [429, 500, 503]) expect(classifyStructuredProbe("openai", { status, json: {} })).toMatchObject({ retry: true });
    expect(classifyStructuredProbe("openai", { status: 200, json: "nonsense" })).toMatchObject({ retry: true });
  });
});

describe("the request is the agent route's own, with the typed tool", () => {
  it("is built for each source with the structured tool and its plain instruction, and the same request the tool probe makes otherwise", () => {
    for (const source of ["openai", "anthropic", "openrouter", "rovara"] as const) {
      const request = probeRequest(source, { name: source === "rovara" ? "us.amazon.nova-pro-v1:0" : "claude-sonnet-5-5", id: source === "rovara" ? "us.amazon.nova-pro-v1:0" : "claude-sonnet-5-5" }, undefined, "structured");
      if (request === undefined) { expect(source).toBe("openrouter"); continue; }
      expect(request.body.toString("utf8")).toContain("probe_record");
      expect(request.body.toString("utf8")).not.toContain("probe_ok");
    }
    expect(probeRequest("openai", { name: "gpt-5.1", id: "gpt-5.1" })!.body.toString("utf8")).toContain("probe_ok");
  });
  it("a global profile of a non-Claude model is sent on the Converse path (a company's own Bedrock that allows global routing)", () => {
    const request = probeRequest("rovara", { name: "global.amazon.nova-pro-v1:0", id: "global.amazon.nova-pro-v1:0" }, undefined, "structured");
    expect(request).toMatchObject({ kind: "converse", path: "/model/global.amazon.nova-pro-v1%3A0/converse" });
  });
});

describe("a run of checks", () => {
  const send = (log: string[], answer: (m: ReachableModel) => { status: number; json: unknown }) => async (m: ReachableModel) => { log.push(m.id); return answer(m); };
  const run = (models: ReachableModel[], over: Partial<Parameters<typeof runCompanyProbes>[1]> = {}, log: string[] = [], answer: (m: ReachableModel) => { status: number; json: unknown } = () => openaiAnswer(GOOD)) =>
    runCompanyProbes(models, { request: (m) => probeRequest("openai", { name: m.name, id: m.id }, undefined, "structured"), send: send(log, answer), now: () => NOW, ...over });

  it("checks each maker's dearest and cheapest first, at most the run's limit, and records the facts with the time and version", async () => {
    const log: string[] = [];
    const models = [model("cheap", { prices: { inputMicrosPerMTok: 100_000, outputMicrosPerMTok: 400_000, basis: "list" } }), model("dear", { prices: { inputMicrosPerMTok: 9_000_000, outputMicrosPerMTok: 40_000_000, basis: "list" } }), model("mid")];
    const out = await run(models, { max: 2 }, log);
    expect(log).toEqual(["dear", "cheap"]);
    expect(out).toMatchObject({ ran: 2, skipped: 1 });
    const byId = Object.fromEntries(out.models.map((m) => [m.id, m]));
    expect(byId.dear).toMatchObject({ toolUse: "passed", structuredOutput: "tool", checkedAt: NOW, checkedVersion: "dear", availability: { state: "ready" } });
    expect(byId.cheap).toMatchObject({ toolUse: "passed" });
    expect(byId.mid).toMatchObject({ toolUse: "unchecked" });
    // The order of the models is the order it was given.
    expect(out.models.map((m) => m.id)).toEqual(["cheap", "dear", "mid"]);
    expect(out.spentMicros).toBeGreaterThan(0);
  });
  it("never checks a model with no exact price, one already unavailable, or one with a fresh check of this version; checks again after a week or a new version", async () => {
    const log: string[] = [];
    const fresh = model("fresh", { toolUse: "passed", structuredOutput: "tool", checkedAt: NOW - 1000, checkedVersion: "fresh" });
    const old = model("old", { toolUse: "passed", structuredOutput: "tool", checkedAt: NOW - REACHABLE_PROBE_AGAIN_AFTER_MS, checkedVersion: "old" });
    const newer = model("newer", { toolUse: "passed", structuredOutput: "tool", checkedAt: NOW - 1000, checkedVersion: "newer-v1" });
    await run([unpriced(model("noprice")), model("gone", { availability: { state: "unavailable", reason: "not_switched_on" } }), fresh, old, newer], { versionOf: (m) => (m.id === "newer" ? "newer-v2" : m.id) }, log);
    expect(log.sort()).toEqual(["newer", "old"]);
    expect(checkDue(fresh, "fresh", NOW)).toBe(false);
    expect(checkDue(fresh, "fresh", NOW + REACHABLE_PROBE_AGAIN_AFTER_MS + 1)).toBe(true);
  });
  it("a model whose worst case would pass the cost cap is never sent", async () => {
    const log: string[] = [];
    const out = await run([model("huge", { prices: { inputMicrosPerMTok: 900_000_000_000, outputMicrosPerMTok: 900_000_000_000, basis: "list" } })], {}, log);
    expect(log).toEqual([]);
    expect(out.skipped).toBe(1);
    expect(PROBE_MAX_COST_MICROS).toBeGreaterThan(0);
  });
  it("a refusal marks the model unavailable to this company with the source's own reason and words; a throttle or a throw counts as a request and is recorded as unchecked with a short wait", async () => {
    const out = await run([model("blocked"), model("busy"), model("boom")], { refusedReason: () => "not_switched_on" }, [], (m) => (m.id === "blocked" ? { status: 403, json: {} } : m.id === "busy" ? { status: 429, json: {} } : (() => { throw new Error("socket"); })()));
    const byId = Object.fromEntries(out.models.map((m) => [m.id, m]));
    expect(byId.blocked!.availability).toMatchObject({ state: "unavailable", reason: "not_switched_on" });
    expect(byId.blocked!.availability.message).toMatch(/Amazon Bedrock model catalog/u);
    for (const id of ["busy", "boom"]) {
      expect(byId[id]).toMatchObject({ toolUse: "unchecked", structuredOutput: "unchecked", checkedVersion: id, availability: { state: "ready" } });
      expect(checkDue(byId[id]!, id, NOW + 60_000)).toBe(false);
      expect(checkDue(byId[id]!, id, NOW + PROBE_RETRY_AFTER_MS + 1)).toBe(true);
    }
    // Every request sent counts toward the run's cap, whatever came back.
    expect(out.ran).toBe(3);
  });
  it("a model that fails the tool check is recorded as failed (and is then dropped by the proposal), and a source's own strict word survives a passing check", async () => {
    const out = await run([model("lame"), model("strict", { structuredOutput: "strict" })], {}, [], (m) => (m.id === "lame" ? { status: 200, json: { choices: [{ message: { content: "no" } }], usage: { prompt_tokens: 5, completion_tokens: 1 } } } : openaiAnswer(GOOD)));
    const byId = Object.fromEntries(out.models.map((m) => [m.id, m]));
    expect(byId.lame).toMatchObject({ toolUse: "failed", structuredOutput: "none" });
    expect(byId.strict).toMatchObject({ toolUse: "passed", structuredOutput: "strict" });
    expect(callPriceMicros(byId.lame!.prices!)).toBeGreaterThan(0);
  });
  it("an unchecked-access model (a role that cannot list) becomes ready when the real call works", async () => {
    const out = await run([model("viaRole", { availability: { state: "unchecked" } })]);
    expect(out.models[0]!.availability).toEqual({ state: "ready" });
  });
});
