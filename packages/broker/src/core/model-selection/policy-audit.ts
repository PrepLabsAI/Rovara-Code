// The audit event of a Save (`model.policy.changed`): the record before and after, each change in the words the person was shown, who accepted what, and whether this write was the migration. No secret, no code, no company name.
import type { JsonValue, ModelPin, ModelRules } from "@agentx/contracts";
import type { RecordView } from "./policy-words.js";

const nameOf = (model: { provider: string; modelId: string } | undefined): string | null => (model === undefined ? null : `${model.provider}/${model.modelId}`);

function pinJson(pin: ModelPin): JsonValue {
  return {
    model: nameOf(pin.model), by: pin.by, at: pin.at,
    ...(pin.fallbackModel === undefined ? {} : { fallbackModel: nameOf(pin.fallbackModel) }),
    ...(pin.thinkingLevel === undefined ? {} : { thinkingLevel: pin.thinkingLevel }),
    ...(pin.differentFrom === undefined ? {} : { differentFrom: { stage: pin.differentFrom.stage, level: pin.differentFrom.level } }),
    ...(pin.locked === true ? { locked: true } : {}), ...(pin.keptFromBefore === true ? { keptFromBefore: true } : {}), ...(pin.via === undefined ? {} : { via: pin.via }),
    ...(pin.accept === undefined ? {} : { accept: { by: pin.accept.by, at: pin.accept.at, wordsVersion: pin.accept.wordsVersion } }),
  };
}

const rulesJson = (rules: ModelRules): JsonValue => ({ sources: rules.sources, rovaraAi: rules.rovaraAi, makersAllowed: rules.makersAllowed, minimumTier: rules.minimumTier });

const setupJson = (setup: NonNullable<RecordView["setup"]>): JsonValue => ({
  pattern: setup.pattern, stepUp: setup.stepUp, by: setup.by, at: setup.at,
  ...(setup.slots === undefined ? {} : { slots: { strong: nameOf(setup.slots.strong), fast: nameOf(setup.slots.fast) } }),
  ...(setup.replaced === undefined ? {} : { replaced: { ...(setup.replaced.strong === undefined ? {} : { strong: nameOf(setup.replaced.strong) }), ...(setup.replaced.fast === undefined ? {} : { fast: nameOf(setup.replaced.fast) }) } }),
});

/** The record as the audit holds it: the rules, the setup when there is one, and per job the pin (a model as `provider/id`). */
export function viewJson(view: RecordView): JsonValue {
  const pins: Record<string, JsonValue> = {};
  for (const [stage, pin] of Object.entries(view.pins)) if (pin !== undefined) pins[stage] = pinJson(pin);
  return { rules: rulesJson(view.rules), pins, ...(view.setup === undefined ? {} : { setup: setupJson(view.setup) }) };
}

/** The accepts a write makes (a pin that carries an accept it did not carry before): the words version is recorded with the name and the date. */
export function newAccepts(before: RecordView, after: RecordView): JsonValue[] {
  const found: JsonValue[] = [];
  for (const [stage, pin] of Object.entries(after.pins)) {
    if (pin?.accept === undefined || JSON.stringify(before.pins[stage as keyof typeof before.pins]?.accept) === JSON.stringify(pin.accept)) continue;
    found.push({ stage, model: nameOf(pin.model), by: pin.accept.by, at: pin.accept.at, wordsVersion: pin.accept.wordsVersion });
  }
  return found;
}
