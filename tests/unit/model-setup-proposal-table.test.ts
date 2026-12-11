// The proposal rule against the example scenarios of MODEL-COMBOS-1207.md (section 2.4 table, section 3.2 scenarios, section 3.3 open-weight rows), as a TABLE: one row per scenario, the list a company can reach in, the two
// models the rule must give. The prices are built so each model's CALL price equals the doc's figure (4K input + 1.2K output + 40K cached input + 4K cache write; output 5x input, cache read 0.1x, cache write 1.25x), so only the
// ratios the rule reads are under test. Real model names are used on purpose here: this file pins the DOC's examples; the rule itself holds no id (model-setup.test.ts holds that with invented ones).
import { describe, expect, it } from "vitest";
import { agentModelIdentity, callMicrosOf, callPriceOf, modelHasPromptCache, proposeSlots, type SlotCandidate } from "@agentx/contracts";
import { slotCandidatesOf } from "../../packages/broker/src/core-host/setup-view.js";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");
/** A price whose call price on Rovara's mix is `call` dollars: a model with a prompt cache (Claude) is listed with its cache prices, any other model without (its cached tokens are priced at full input, the one per-model cache rule). */
const priced = (call: number, cache = true) => {
  const input = (call * 1_000_000) / (cache ? 19_000 : 54_000);
  return cache ? { input, output: 5 * input, cacheRead: 0.1 * input, cacheWrite: 1.25 * input } : { input, output: 5 * input };
};
const model = (name: string, call: number, extra: Partial<SlotCandidate> = {}): SlotCandidate => {
  const identity = agentModelIdentity(name);
  return { model: identity, priceUsdPerMillion: priced(call, modelHasPromptCache(identity)), ...extra };
};
const rank = (list: SlotCandidate[], connectedRank: number): SlotCandidate[] => list.map((entry) => ({ ...entry, connectedRank }));

const ANTHROPIC = [model("claude-fable-5-2", 0.128), model("claude-opus-5-5", 0.068), model("claude-sonnet-5-5", 0.034), model("claude-haiku-5-5", 0.0019)];
const OPENAI = [model("gpt-6.2-astra", 0.136), model("gpt-6.2-sol", 0.032), model("gpt-6.1-terra", 0.016), model("gpt-6-luna", 0.0018)];
/** Bedrock `us.` profiles cost about 10% more than the maker's own key (doc 3.1). */
const bedrock = (name: string, call: number): SlotCandidate => model(`us.anthropic.${name}-v1:0`, call * 1.1);
const BEDROCK_CLAUDE = [bedrock("claude-fable-5-2", 0.128), bedrock("claude-opus-5-5", 0.068), bedrock("claude-sonnet-5-5", 0.034), bedrock("claude-haiku-5-5", 0.0019)];
const GOOGLE = [model("gemini-4-carbon", 0.064), model("gemini-4-neon", 0.048), model("gemini-4-hydrogen", 0.024)];
const BEDROCK_OPENAI = [["gpt-6.2-astra", 0.136], ["gpt-6.2-sol", 0.032], ["gpt-6.1-terra", 0.016], ["gpt-6-luna", 0.0018]].map(([name, call]) => model(`us.openai.${name as string}-v1:0`, (call as number) * 1.1));
const ergo = (extra: Partial<SlotCandidate> = {}): SlotCandidate => model("us.amazon.ergo-1-0-v1:0", 0.015, { open: true, probe: "ok", structured: "tool", ...extra });

const id = (m: { modelId: string } | undefined): string | undefined => m?.modelId;
interface Row { name: string; list: SlotCandidate[]; reference?: SlotCandidate[]; strong: string; fast: string; stepUp?: string; cheaper?: string; differentMakers?: boolean; sameMaker?: [string, string]; oneModel?: boolean; onlyKind?: boolean; newHere?: string[] }

const TABLE: Row[] = [
  { name: "3.2 an Anthropic key that reaches only Fable + Haiku (full list measured): Strong Fable, Fast Haiku. Haiku is in the Fast band (at or under 50% of Opus), so it is never the default Strong; the nearest model above stands in", list: [ANTHROPIC[0]!, ANTHROPIC[3]!], reference: ANTHROPIC, strong: "claude-fable-5-2", fast: "claude-haiku-5-5" },
  { name: "3.2 an OpenAI key that reaches only Astra + Luna (full list measured): Astra + Luna, the same shape", list: [OPENAI[0]!, OPENAI[3]!], reference: OPENAI, strong: "gpt-6.2-astra", fast: "gpt-6-luna" },
  { name: "2.4 / 3.2 only an Anthropic key: Opus + Sonnet, Fable is the step-up swap, Haiku the cheaper swap", list: ANTHROPIC, strong: "claude-opus-5-5", fast: "claude-sonnet-5-5", stepUp: "claude-fable-5-2", cheaper: "claude-haiku-5-5", differentMakers: false },
  { name: "2.4 / 3.2 only an OpenAI key: Sol + Terra, Astra the step-up swap, Luna the cheaper swap", list: OPENAI, strong: "gpt-6.2-sol", fast: "gpt-6.1-terra", stepUp: "gpt-6.2-astra", cheaper: "gpt-6-luna", differentMakers: false },
  { name: "3.2 OpenAI + Anthropic: Fast is the cheapest Fast (Terra), Strong is the other maker's (Opus); the same-maker pair (Sol + Terra) is one click away", list: [...rank(ANTHROPIC, 0), ...rank(OPENAI, 1)], strong: "claude-opus-5-5", fast: "gpt-6.1-terra", differentMakers: true, sameMaker: ["gpt-6.2-sol", "gpt-6.1-terra"], stepUp: "claude-fable-5-2", cheaper: "claude-haiku-5-5" },
  { name: "3.2 the same two keys connected in the other order: the answer does not depend on which was connected first when only one maker is left for Strong", list: [...rank(OPENAI, 0), ...rank(ANTHROPIC, 1)], strong: "claude-opus-5-5", fast: "gpt-6.1-terra", differentMakers: true, sameMaker: ["gpt-6.2-sol", "gpt-6.1-terra"], stepUp: "claude-fable-5-2", cheaper: "claude-haiku-5-5" },
  { name: "3.2 only Rovara's AI (today's Claude list, us. profiles): Opus + Sonnet", list: BEDROCK_CLAUDE, strong: "us.anthropic.claude-opus-5-5-v1:0", fast: "us.anthropic.claude-sonnet-5-5-v1:0", stepUp: "us.anthropic.claude-fable-5-2-v1:0", cheaper: "us.anthropic.claude-haiku-5-5-v1:0", differentMakers: false },
  { name: "3.2 everything connected: each model through its cheapest source (the maker's own key beats Bedrock us. by about 10%), Opus (Anthropic key) + Terra (OpenAI key)", list: [...rank(ANTHROPIC, 0), ...rank(OPENAI, 1), ...rank(BEDROCK_CLAUDE, 2)], strong: "claude-opus-5-5", fast: "gpt-6.1-terra", differentMakers: true },
  { name: "3.2 the same model reachable twice keeps the cheaper source, in either list order", list: [...BEDROCK_CLAUDE, ...ANTHROPIC], strong: "claude-opus-5-5", fast: "claude-sonnet-5-5", stepUp: "claude-fable-5-2", cheaper: "claude-haiku-5-5", differentMakers: false },
  { name: "3.2 OpenRouter only: the routed names are placed by their maker (anthropic/ and openai/), Opus + Terra", list: [model("anthropic/claude-opus-5-5", 0.068), model("anthropic/claude-sonnet-5-5", 0.034), model("anthropic/claude-fable-5-2", 0.128), model("openai/gpt-6.2-sol", 0.032), model("openai/gpt-6.1-terra", 0.016), model("openai/gpt-6.2-astra", 0.128)], strong: "anthropic/claude-opus-5-5", fast: "openai/gpt-6.1-terra", differentMakers: true },
  { name: "2.4 one maker with one model: that model is both slots, and the screen says one model for every step", list: [ANTHROPIC[1]!], strong: "claude-opus-5-5", fast: "claude-opus-5-5", oneModel: true, differentMakers: false },
  { name: "2.4 exactly 50% is inside the line: Sonnet at half of Opus is Fast (no floor model reachable)", list: ANTHROPIC.slice(0, 3), strong: "claude-opus-5-5", fast: "claude-sonnet-5-5" },
  { name: "2.4 the rule is anchored on the maker's TOP model: when the top (Fable) cannot be reached the whole pair shifts down to Sonnet + Haiku (own Bedrock without the data-retention setting is this case)", list: ANTHROPIC.slice(1), strong: "claude-sonnet-5-5", fast: "claude-haiku-5-5" },
  { name: "2.2 a model that shuts down within 60 days is never proposed (the doc's Haiku 4.5 case, with its day)", list: [...ANTHROPIC, model("claude-haiku-4-5", 0.03, { retiring: { on: "2026-12-31" } })], strong: "claude-opus-5-5", fast: "claude-sonnet-5-5", stepUp: "claude-fable-5-2", cheaper: "claude-haiku-5-5" },
  { name: "2.4 Google row (if added): Carbon (top), Neon at 75% of it, Hydrogen at 37.5%: Strong is Carbon, Fast Hydrogen, no step-up and no cheaper swap", list: GOOGLE, strong: "gemini-4-carbon", fast: "gemini-4-hydrogen", differentMakers: false },
  { name: "2.4 / 3.2 on the reachable list alone (no maker reference list given), with Fable not reachable: Sonnet + Haiku, and Opus is the step-up swap (model-setup-reference.test.ts holds the same company with the full list: Opus + Sonnet)", list: ANTHROPIC.slice(1), strong: "claude-sonnet-5-5", fast: "claude-haiku-5-5", stepUp: "claude-opus-5-5" },
  { name: "6 Google added to 'everything connected': Hydrogen ($0.024) is dearer than Terra ($0.016), so the rule picks no Gemini model for Fast and Opus + Terra stand", list: [...rank(ANTHROPIC, 0), ...rank(OPENAI, 1), ...rank(GOOGLE, 2)], strong: "claude-opus-5-5", fast: "gpt-6.1-terra", differentMakers: true },
  { name: "3.3 an open-weight model on OpenRouter with no probe result (DeepSeek V4.1 Flash, listed at $0.003 a call) is an option only: Sol + Terra stay the default", list: [...OPENAI, model("deepseek/deepseek-v4.1-flash", 0.003, { open: true })], strong: "gpt-6.2-sol", fast: "gpt-6.1-terra", stepUp: "gpt-6.2-astra", cheaper: "gpt-6-luna", differentMakers: false },
  { name: "3.3 Bedrock with Ergo as an OPTION: Opus + Sonnet stay the default while Ergo is New here (Sonnet + Ergo is a one-click choice, never the default)", list: [...BEDROCK_CLAUDE, ergo({ launchedOn: "2026-12-01" })], strong: "us.anthropic.claude-opus-5-5-v1:0", fast: "us.anthropic.claude-sonnet-5-5-v1:0", stepUp: "us.anthropic.claude-fable-5-2-v1:0", cheaper: "us.anthropic.claude-haiku-5-5-v1:0", newHere: ["us.amazon.ergo-1-0-v1:0"] },
  { name: "5 Rovara's AI with the second maker added (GPT on Bedrock us. profiles): Opus + GPT 6.1 Terra, the second maker as Fast", list: [...rank(BEDROCK_CLAUDE, 0), ...rank(BEDROCK_OPENAI, 1)], strong: "us.anthropic.claude-opus-5-5-v1:0", fast: "us.openai.gpt-6.1-terra-v1:0", differentMakers: true },
  { name: "3.3 Kimi K3.1 (open-weight, $0.068 a call, the price of Opus) is never the default Fast, whatever its probe says: it is not at or under half of Strong", list: [...ANTHROPIC, model("us.moonshotai.kimi-k3-1-v1:0", 0.068, { open: true, probe: "ok", structured: "tool", launchedOn: "2026-09-01", tasksRun: 30 })], strong: "claude-opus-5-5", fast: "claude-sonnet-5-5", stepUp: "claude-fable-5-2", cheaper: "claude-haiku-5-5" },
  { name: "3.3 Ergo is 'New here' (launched 2026-12-01, no results yet): offered as an option, never the default Fast", list: [...ANTHROPIC, ergo({ launchedOn: "2026-12-01" })], strong: "claude-opus-5-5", fast: "claude-sonnet-5-5", stepUp: "claude-fable-5-2", cheaper: "claude-haiku-5-5", newHere: ["us.amazon.ergo-1-0-v1:0"] },
  { name: "3.3 an open-weight model that passed the probe, is not New here and is at or under half of Strong is the default Fast (Opus + Ergo)", list: [...ANTHROPIC, ergo({ launchedOn: "2026-09-01", tasksRun: 25 })], strong: "claude-opus-5-5", fast: "us.amazon.ergo-1-0-v1:0", differentMakers: true, stepUp: "claude-fable-5-2", cheaper: "claude-haiku-5-5" },
  { name: "3.3 an open-weight model that has not passed the probe is never the default, however cheap and however old", list: [...ANTHROPIC, ergo({ launchedOn: "2026-09-01", tasksRun: 25, probe: undefined })], strong: "claude-opus-5-5", fast: "claude-sonnet-5-5", stepUp: "claude-fable-5-2", cheaper: "claude-haiku-5-5" },
  { name: "3.3 an open-weight model with structured output 'none' is never proposed", list: [...ANTHROPIC, ergo({ launchedOn: "2026-09-01", tasksRun: 25, structured: "none" })], strong: "claude-opus-5-5", fast: "claude-sonnet-5-5", stepUp: "claude-fable-5-2", cheaper: "claude-haiku-5-5" },
  { name: "3.3 only open-weight models reachable: Strong is the dearest eligible one (the screen says 'the only kind of model your source offers'), one model for every step", list: [ergo({ launchedOn: "2026-12-01" })], strong: "us.amazon.ergo-1-0-v1:0", fast: "us.amazon.ergo-1-0-v1:0", oneModel: true, onlyKind: true, newHere: ["us.amazon.ergo-1-0-v1:0"] },
];

describe("MODEL-COMBOS-1207: the proposal rule on the doc's scenarios", () => {
  it("the doc's call prices are what the test prices work out to (so the ratios under test are the doc's)", () => {
    expect(callPriceOf(priced(0.068))).toBeCloseTo(0.068, 9);
    expect(callPriceOf(priced(0.0019))).toBeCloseTo(0.0019, 9);
  });

  for (const row of TABLE) {
    it(row.name, () => {
      const forward = proposeSlots(row.list, { nowMs: NOW, ...(row.reference === undefined ? {} : { reference: row.reference }) });
      expect(forward, row.name).toBeDefined();
      expect({ strong: id(forward!.slots.strong), fast: id(forward!.slots.fast) }).toEqual({ strong: row.strong, fast: row.fast });
      if (row.stepUp !== undefined) expect(id(forward!.stepUp), "step up").toBe(row.stepUp);
      if (row.cheaper !== undefined) expect(id(forward!.cheaper), "cheaper").toBe(row.cheaper);
      expect(forward!.differentMakers, "different makers").toBe(row.differentMakers ?? false);
      expect(forward!.oneModel, "one model").toBe(row.oneModel ?? false);
      expect(forward!.onlyKind, "only kind").toBe(row.onlyKind ?? false);
      expect(forward!.newHere.map((entry) => entry.modelId), "new here").toEqual(row.newHere ?? []);
      if (row.sameMaker !== undefined) expect([id(forward!.sameMaker?.strong), id(forward!.sameMaker?.fast)]).toEqual(row.sameMaker);
      // The answer reads the list and nothing else: the same list reversed gives the same two models.
      const backward = proposeSlots([...row.list].reverse(), { nowMs: NOW, ...(row.reference === undefined ? {} : { reference: row.reference }) });
      expect({ strong: id(backward!.slots.strong), fast: id(backward!.slots.fast) }).toEqual({ strong: row.strong, fast: row.fast });
    });
  }

  // The doc's own prose and its Google row (section 2.4: "If none exists (... the top two are close), Strong = top"; Carbon .064, Neon .048 = 75%, Hydrogen .024: Strong = Carbon) read as one rule: Strong is the dearest model at or
  // under 60% of the top that leaves room for a Fast under it, else the top. MODEL-COMBOS-1207.md's "Build notes" says so.
  it("DOC EXAMPLE (section 2.4, Google row): Carbon + Hydrogen, with Neon at 75% of Carbon, gives Strong = Carbon (Hydrogen is under the 60% line but leaves no Fast under it)", () => {
    const google = [model("gemini-4-carbon", 0.064), model("gemini-4-neon", 0.048), model("gemini-4-hydrogen", 0.024)];
    const proposed = proposeSlots(google, { nowMs: NOW });
    expect({ strong: id(proposed!.slots.strong), fast: id(proposed!.slots.fast) }).toEqual({ strong: "gemini-4-carbon", fast: "gemini-4-hydrogen" });
  });

  it("DOC PROSE (section 2.4): when the top two are close, Strong is the top, even with a floor model under the line (Opus, Sonnet at 74% of it, Haiku)", () => {
    const proposed = proposeSlots([model("claude-opus-5-5", 0.068), model("claude-sonnet-5-5", 0.05), model("claude-haiku-5-5", 0.0019)], { nowMs: NOW });
    expect(id(proposed!.slots.strong)).toBe("claude-opus-5-5");
  });

  it("the 60% and 50% lines are compared in whole micro-dollars: a model at exactly 60% of the top is Strong, though the same prices in floating point sit a hair over the line", () => {
    // Per-million prices chosen so the second is exactly 60% of the first on Rovara's mix (6,270 against 10,450 micro-dollars a call); as floats 0.00627 > 0.6 x 0.01045.
    const scaled = (factor: number): SlotCandidate["priceUsdPerMillion"] => ({ input: 0.55 * factor, output: 2.75 * factor, cacheRead: 0.055 * factor, cacheWrite: 0.6875 * factor });
    const top = { model: agentModelIdentity("lab-top"), priceUsdPerMillion: scaled(1) };
    const sixty = { model: agentModelIdentity("lab-mid"), priceUsdPerMillion: scaled(0.6) };
    const floor = { model: agentModelIdentity("lab-floor"), priceUsdPerMillion: scaled(0.15) };
    expect(callMicrosOf(top.priceUsdPerMillion!)).toBe(10_450);
    expect(callMicrosOf(sixty.priceUsdPerMillion!)).toBe(6_270);
    expect(callPriceOf(sixty.priceUsdPerMillion!)).toBeGreaterThan(0.6 * callPriceOf(top.priceUsdPerMillion!));
    const proposed = proposeSlots([top, sixty, floor], { nowMs: NOW });
    expect({ strong: id(proposed!.slots.strong), fast: id(proposed!.slots.fast) }).toEqual({ strong: "lab-mid", fast: "lab-floor" });
  });

  it("a model nobody can call, or one with no price, is not proposed: the answer for a list with no priced model is none, never a guess", () => {
    expect(proposeSlots([{ model: agentModelIdentity("claude-opus-5-5") }], { nowMs: NOW })).toBeUndefined();
    expect(proposeSlots([], { nowMs: NOW })).toBeUndefined();
  });
});

describe("the proposal as the company's page reads it (setup-view's candidates, not hand-built ones)", () => {
  // The offered list carries input and output prices only (no cached-input price), so a call costs 54,000 times the input price in micro-dollars; `call * 500` gives whole-dollar-per-million prices (Opus 34, Sonnet 17), which keep
  // the doc's ratios exact (Sonnet at exactly half of Opus) instead of leaving them to a rounding of fractional prices.
  const entry = (name: string, call: number, extra: Record<string, unknown> = {}) => ({ model: name, price: { inputUsdPerMillion: call * 500, outputUsdPerMillion: call * 2_500 }, ...(name.includes("/") ? { identity: { provider: "openrouter", modelId: name } } : {}), ...extra }) as never;

  it("a long-tail open-weight model on the offered list is NOT made the default Fast by the page: the page marks it open, so the Step E guards (clean probe, structured output, New here) apply", () => {
    // The page builds its candidates from the offered list alone (slotCandidatesOf). A Bedrock Converse model (Rovara's AI lists 18) carries no `open`, `structured`, `launchedOn` or `tasksRun`, so it would be placed as a
    // CLOSED maker's ladder and win Step D's "cheapest Fast". The doc (section 2.6) allows an open model as Fast only after a clean probe with structured output, and not while it is New here.
    const candidates = slotCandidatesOf([entry("claude-fable-5-2", 0.128), entry("claude-opus-5-5", 0.068), entry("claude-sonnet-5-5", 0.034), entry("claude-haiku-5-5", 0.0019), entry("openai.gpt-oss-20b-1:0", 0.004), entry("moonshot.kimi-k2-thinking", 0.02)]);
    const proposed = proposeSlots(candidates, { nowMs: NOW });
    expect({ strong: id(proposed!.slots.strong), fast: id(proposed!.slots.fast) }).toEqual({ strong: "claude-opus-5-5", fast: "claude-sonnet-5-5" });
  });
});
