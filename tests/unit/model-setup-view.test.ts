// The setup a company's page draws (C-SETUP): the offered list as the proposal reads it (open-weight models marked and kept out of the default Fast; the facts passed through), the "Use AI from" choice leaving models on or off,
// and what each pattern's price is of, in words.
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, agentModelIdentity, type OfferedAgentModel } from "@agentx/contracts";
import { PATTERN_PRICE_BASIS_WORDS, setupViewWith, slotCandidatesOf } from "../../packages/broker/src/core-host/setup-view.js";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");
/** A model with a list price whose call (on Rovara's mix, no cached price listed) costs `call` dollars. */
const priced = (model: string, call: number, extra: Partial<OfferedAgentModel> = {}): OfferedAgentModel => ({ model, price: { inputUsdPerMillion: call * 500, outputUsdPerMillion: call * 2_500 }, ...extra });
const CLAUDE = [priced("claude-fable-5-2", 0.128), priced("claude-opus-5-5", 0.068), priced("claude-sonnet-5-5", 0.034), priced("claude-haiku-5-5", 0.0019)];
const OPEN = [priced("openai.gpt-oss-20b-1:0", 0.004), priced("moonshotai.kimi-k2.5", 0.02), priced("zai.glm-5", 0.012), priced("mistral.devstral-2-123b", 0.01), priced("us.amazon.ergo-1-0-v1:0", 0.015)];
const OPENAI = [priced("gpt-6.2-astra", 0.128), priced("gpt-6.2-sol", 0.032), priced("gpt-6.1-terra", 0.016), priced("gpt-6-luna", 0.0018)];
const state = { setup: { pattern: null, stepUp: true } } as never;
const id = (model: { modelId: string }): string => model.modelId;

describe("slotCandidatesOf: the offered list as the proposal reads it", () => {
  it("marks a model that is not a closed maker's own as open-weight (from its id, or the list's maker word), and no closed model", () => {
    const marked = Object.fromEntries(slotCandidatesOf([...CLAUDE, ...OPEN, ...OPENAI, priced("house-1", 0.01, { maker: "meta" }), priced("house-2", 0.01, { maker: "anthropic" })]).map((entry) => [entry.model.modelId, entry.open === true]));
    for (const name of OPEN.map((entry) => entry.model)) expect(marked[name], name).toBe(true);
    expect(marked["house-1"]).toBe(true);
    for (const name of [...CLAUDE, ...OPENAI].map((entry) => entry.model)) expect(marked[name], name).toBe(false);
    expect(marked["house-2"]).toBe(false);
  });

  it("passes the facts Rovara has (structured output, launch day, tasks run, extra rounds, connected order), and none for a model it has none for", () => {
    const [known, unknown] = slotCandidatesOf([priced("zai.glm-5", 0.012), priced("moonshotai.kimi-k2.5", 0.02)], { "zai.glm-5": { structured: "tool", launchedOn: "2026-06-01", tasksRun: 30, extraRounds: 0.1, connectedRank: 1 } });
    expect(known).toMatchObject({ structured: "tool", launchedOn: "2026-06-01", tasksRun: 30, extraRounds: 0.1, connectedRank: 1, open: true });
    expect(unknown).not.toHaveProperty("structured");
    expect(unknown).not.toHaveProperty("tasksRun");
  });

  it("a model with a clean check is `probe: ok`, one that failed its check is `probe: failed`, one never checked has neither", () => {
    const list = slotCandidatesOf([priced("a-1", 0.01, { status: { state: "ok" } } as never), priced("a-2", 0.01, { status: { state: "failed_check" } } as never), priced("a-3", 0.01)]);
    expect(list.map((entry) => entry.probe)).toEqual(["ok", "failed", undefined]);
  });
});

describe("the proposal on a list that carries open-weight models", () => {
  it("Rovara's AI with Claude reachable proposes Opus + Sonnet, and the open-weight models (however cheap) stay out of the default Fast; the cheapest Claude is the cheaper swap", async () => {
    const view = await setupViewWith({ state, offered: [...CLAUDE, ...OPEN], nowMs: NOW });
    expect([id(view!.proposal!.slots.strong), id(view!.proposal!.slots.fast)]).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(view!.proposal!.onlyKind).toBeFalsy();
  });

  it("an open-weight model with a clean check, structured output and a track record is the one place it can be Fast (Step E): the same list with the facts proposes it", async () => {
    const facts = { "zai.glm-5": { structured: "tool" as const, launchedOn: "2026-05-01", tasksRun: 40 } };
    const view = await setupViewWith({ state, offered: [...CLAUDE, priced("zai.glm-5", 0.012, { status: { state: "ok" } } as never)], nowMs: NOW, facts });
    expect(id(view!.proposal!.slots.fast)).toBe("zai.glm-5");
    expect(id(view!.proposal!.slots.strong)).toBe("claude-opus-5-5");
  });

  it("only open-weight models reachable: with no result for any of them there is no proposal; with clean checks the best is Strong and the view says it is the only kind", async () => {
    expect((await setupViewWith({ state, offered: OPEN, nowMs: NOW }))!.proposal).toBeUndefined();
    const checked = OPEN.map((entry) => ({ ...entry, status: { state: "ok" as const } }));
    const facts = Object.fromEntries(OPEN.map((entry) => [entry.model, { structured: "tool" as const, launchedOn: "2026-05-01", tasksRun: 40 }]));
    const view = await setupViewWith({ state, offered: checked, nowMs: NOW, facts });
    expect(view!.proposal?.onlyKind).toBe(true);
  });
});

describe("the 'Use AI from' choice decides what is proposed", () => {
  const LIST = [...CLAUDE, ...OPENAI, ...OPEN];
  const with_ = (sources: "all" | string[]) => setupViewWith({ state, offered: LIST, nowMs: NOW, rules: { ...DEFAULT_MODEL_RULES, sources } });
  const pair = (view: Awaited<ReturnType<typeof with_>>) => [id(view!.proposal!.slots.strong), id(view!.proposal!.slots.fast)];

  it("'Only OpenAI' proposes OpenAI models only (never Claude, never an open model on another source); 'Only Anthropic' proposes Claude only; 'Everything connected' two makers", async () => {
    expect(pair(await with_(["openai_key"]))).toEqual(["gpt-6.2-sol", "gpt-6.1-terra"]);
    expect(pair(await with_(["anthropic_key"]))).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(pair(await with_("all"))).toEqual(["claude-opus-5-5", "gpt-6.1-terra"]);
  });

  it("a slot model the choice turns off is marked with its replacement and 'was', and a slot it leaves on is not", async () => {
    const base = { pattern: "balanced", slots: { strong: agentModelIdentity("claude-opus-5-5"), fast: agentModelIdentity("gpt-6.1-terra") }, stepUp: true };
    const view = await setupViewWith({ state: { setup: base } as never, offered: LIST, nowMs: NOW, rules: { ...DEFAULT_MODEL_RULES, sources: ["openai_key"] } });
    expect(view!.health!.proposals.map((entry) => [entry.slot, entry.state, id(entry.instead)])).toEqual([["strong", "source_off", "claude-opus-5-5"]]);
    expect(view!.proposal!.was).toEqual({ strong: agentModelIdentity("claude-opus-5-5") });
    expect(view!.health!.banner).toContain("turned off");
  });
});

describe("what a pattern's price is of", () => {
  it("each pattern card that carries a price says, in words, that it is priced as a Quick task; a card with no price says nothing", async () => {
    const price = { small: { typicalMicros: 10, upToMicros: 20 }, standard: { typicalMicros: 50, upToMicros: 90 }, priced: true, basis: "default" as const };
    const view = await setupViewWith({ state, offered: CLAUDE, nowMs: NOW, priceSetup: async () => [{ pattern: "balanced", ...price }, { pattern: "lowest_cost", ...price }] });
    const cards = Object.fromEntries(view!.patterns!.map((card) => [card.pattern, card.price?.basisWords]));
    expect(cards).toEqual({ balanced: PATTERN_PRICE_BASIS_WORDS, lowest_cost: PATTERN_PRICE_BASIS_WORDS, highest_assurance: undefined });
    expect(PATTERN_PRICE_BASIS_WORDS).toMatch(/Quick task/u);
    expect(PATTERN_PRICE_BASIS_WORDS).toMatch(/Step-ups can add to this\./u);
  });
});
