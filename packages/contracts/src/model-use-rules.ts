// "Use AI from": the one choice that decides which AI a company's steps may run on (owner decision, 2026-12-07). Once a company has saved a model setup, its sources choice (`rules.sources`) decides everything:
//
//   - "Only <provider>": steps run only on that source, never on Rovara's AI as a stand-in, and only on models of that provider's own AI company (an OpenAI key serves OpenAI models only).
//   - "Everything connected": every connected source may serve a step. Rovara's AI is a source like any other (it is used when it is connected and chosen), never a fallback for a key that cannot do a job.
//   - The old rules go: `rovaraAi` is "never" (no stand-in), `makersAllowed` is read off the sources, and `minimumTier` is "small" (a rating gates nothing).
//
// A company that has not saved a setup keeps its old rules exactly as they are (nothing here changes what runs for it). One function (`effectiveModelRules`) is the single derivation: the choice of a model for a step (the hosted resolver),
// the Preview and the Save all read through it, so they can never disagree.
import type { ModelRules } from "./app-model-selection.js";
import type { ModelSetup } from "./model-setup.js";
import { modelCompany, type ModelIdentifier } from "./models-node.js";

/** The sources a company's own key serves, and the one AI company each serves. Every other source (Rovara's AI, an own Bedrock, OpenRouter, an own endpoint) serves several AI companies. */
const SOURCE_MAKER: Readonly<Record<string, string>> = { anthropic_key: "anthropic", openai_key: "openai" };
/** What a source is called to people. */
export const SOURCE_WORDS: Readonly<Record<string, string>> = {
  rovara: "Rovara's AI", anthropic_key: "your Anthropic key", openai_key: "your OpenAI key", bedrock_byo: "your own Amazon Bedrock", openrouter_key: "your OpenRouter key", custom_endpoint: "your own endpoint",
};
export const sourceWords = (source: string): string => SOURCE_WORDS[source] ?? source;

/** The AI companies the chosen sources serve: "all" when any source serves several (or the choice is everything), else the companies of the own keys chosen. */
export function makersOfSources(sources: ModelRules["sources"]): ModelRules["makersAllowed"] {
  if (sources === "all") return "all";
  const makers: string[] = [];
  for (const source of sources) {
    const maker = SOURCE_MAKER[source];
    if (maker === undefined) return "all";
    if (!makers.includes(maker)) makers.push(maker);
  }
  return makers;
}

/** The rules a company's steps run under, and whether the sources choice derived them (a setup is saved) or they are the old rules kept as they were. */
export interface EffectiveModelRules {
  rules: ModelRules;
  /** True: a setup is saved and the "Use AI from" choice decides everything. False: the old rules, unchanged. */
  fromSources: boolean;
}

/**
 * What the record's rules mean for its steps. Without a saved setup: the rules as saved. With one: the sources as saved, Rovara's AI never a stand-in, the AI companies those sources serve, no minimum tier.
 * Pure; the same answer for the hosted resolver, the Preview and the Save.
 */
export function effectiveModelRules(rules: ModelRules, setup: ModelSetup | undefined): EffectiveModelRules {
  if (setup === undefined) return { rules, fromSources: false };
  return deriveFromSources(rules);
}

/** The rules the sources choice alone gives (what a company would run under once it saves a setup). */
export function deriveFromSources(rules: ModelRules): EffectiveModelRules {
  return { rules: { sources: rules.sources, rovaraAi: "never", makersAllowed: makersOfSources(rules.sources), minimumTier: "small" }, fromSources: true };
}

/** The sources that can serve a model, read from its identity: an own key serves its own AI company's models; Claude (by engine name) comes through Anthropic's key, Rovara's AI or the company's Bedrock; a Bedrock id through Rovara's AI or the company's Bedrock. */
export function sourcesServing(model: ModelIdentifier): readonly string[] {
  switch (model.provider.toLowerCase()) {
    case "anthropic": return ["anthropic_key", "rovara", "bedrock_byo"];
    case "openai": return ["openai_key"];
    case "openrouter": return ["openrouter_key"];
    case "amazon-bedrock": return ["rovara", "bedrock_byo"];
    default: return ["custom_endpoint"];
  }
}

/** Whether the rules allow the model's AI company. */
export const makerAllowedBy = (rules: ModelRules, model: ModelIdentifier): boolean => rules.makersAllowed === "all" || rules.makersAllowed.includes(modelCompany(model));
/** Whether one of the chosen sources can serve the model. */
export const sourceAllowedBy = (rules: ModelRules, model: ModelIdentifier): boolean => rules.sources === "all" || sourcesServing(model).some((source) => (rules.sources as readonly string[]).includes(source));

/** Why the rules turn a model off: its AI company is not allowed, or none of the chosen sources serves it. Undefined: the rules allow it. */
export function modelOffBy(rules: ModelRules, model: ModelIdentifier): "maker" | "source" | undefined {
  if (!makerAllowedBy(rules, model)) return "maker";
  return sourceAllowedBy(rules, model) ? undefined : "source";
}
