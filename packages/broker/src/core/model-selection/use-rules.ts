// What the company's "Use AI from" choice means for the steps, in one place the hosted resolver, the Preview and the Save all read (owner decision, 2026-12-07; the derivation itself is `effectiveModelRules` in the contracts):
// whether a model is turned off, the words that say so, and which changes of the choice or of the two models of a setup send the company's data somewhere new.
import {
  effectiveModelRules, makerAllowedBy, modelCompany, modelDisplayName, modelOffBy, sourceWords,
  type EffectiveModelRules, type ModelIdentifier, type ModelPins, type ModelRules, type ModelSetup, type SetupSlot,
} from "@agentx/contracts";

/** Said when a person's change for one task names a model from a source the company's "Use AI from" choice does not allow. */
export const TASK_CHANGE_SOURCE_OFF = "The model chosen for this task is not from an AI source this company uses (the Use AI from choice). Choose another model, or ask an owner or admin to change that choice.";

/** Why the rules turn a model off. Without a saved setup only the AI company is judged (the old rules, unchanged); with one the sources decide everything. */
export function turnedOffBy(effective: EffectiveModelRules, model: ModelIdentifier): "maker" | "source" | undefined {
  if (effective.fromSources) return modelOffBy(effective.rules, model);
  return makerAllowedBy(effective.rules, model) ? undefined : "maker";
}

/** The words of a refused Save: the model is from an AI company the company does not allow, or from a source its "Use AI from" choice does not use. */
export function turnedOffWords(model: ModelIdentifier, off: "maker" | "source"): string {
  const name = modelDisplayName(model.modelId);
  return off === "maker" ? `${name} is from an AI company this company does not allow. Allow it in the rules first.` : `${name} is not from an AI source this company uses. Change the Use AI from choice first.`;
}

/** The first slot of a setup whose model the rules turn off, or undefined: a setup can never be saved standing on a model it cannot use. */
export function offSlotOf(rules: ModelRules, setup: ModelSetup | undefined): { slot: SetupSlot; model: ModelIdentifier; off: "maker" | "source" } | undefined {
  const effective = effectiveModelRules(rules, setup);
  for (const slot of ["strong", "fast"] as const) {
    const model = setup?.slots?.[slot];
    const off = model === undefined ? undefined : turnedOffBy(effective, model);
    if (model !== undefined && off !== undefined) return { slot, model, off };
  }
  return undefined;
}

/** The changes of the "Use AI from" choice that send the company's data to a source it did not use: every connected source, or one more source. Only once a setup decides by it (the old rules keep their own lines). */
export function sourcesLessSafe(before: EffectiveModelRules, after: EffectiveModelRules): string[] {
  if (!after.fromSources) return [];
  const was = before.rules.sources, now = after.rules.sources;
  if (now === "all") return was === "all" ? [] : ["Lets Rovara use every connected AI source"];
  return was === "all" ? [] : now.filter((source) => !was.includes(source)).map((source) => `Lets Rovara use a new AI source (${sourceWords(source)})`);
}

const sameRoute = (a: ModelIdentifier, b: ModelIdentifier): boolean => a.provider === b.provider && modelCompany(a) === modelCompany(b);

/** The models a company's steps run on today without a setup: its pins (and their backups) and the install's own model. A first setup is judged against them. */
export function modelsInUse(pins: ModelPins, install: ModelIdentifier | undefined): ModelIdentifier[] {
  const models = Object.values(pins).flatMap((pin) => [pin?.model, pin?.fallbackModel]);
  return [...models, install].filter((model): model is ModelIdentifier => model !== undefined);
}

/**
 * What a change to the two models of a setup does to who sees the code: a slot moved to another provider or AI company sends data somewhere new. Moving between models of the same company is not. A slot with no model before
 * (no setup yet, or a Customize one) is judged against the models the company's steps run on today (`inUse`): a first setup that puts a step on an AI company none of them uses is a move too. Nothing in use: nothing to move from.
 */
export function setupLessSafe(before: ModelSetup | undefined, after: ModelSetup | undefined, inUse: readonly ModelIdentifier[]): string[] {
  const found: string[] = [];
  for (const slot of ["strong", "fast"] as const) {
    const was = before?.slots?.[slot], now = after?.slots?.[slot];
    if (now === undefined) continue;
    const moved = was === undefined ? inUse.length > 0 && !inUse.some((used) => sameRoute(used, now)) : !sameRoute(was, now);
    if (moved) found.push(`Uses a new AI provider for the ${slot === "strong" ? "Strong" : "Fast"} model of the setup`);
  }
  return found;
}
