// The migration of the company record (design 2.4), run on the FIRST write of version 2 for a company and never again. Pure: the facts it needs (what each job runs on today, whether the company is on its own key)
// are found by the service and handed in. So nothing moves for a company that already works:
//   - what a person saved (a step setting, or the old engine model) is already a pin "by that person" (`readModelSelectionPolicy` reads it so);
//   - a job that runs today through the install default becomes a pin marked `keptFromBefore`, on the model it runs on now, written by the migration and not by a person;
//   - rules start at: every source and maker allowed, minimum tier small, and `rovaraAi: "never"` for a company on its own key today (its code has never gone to Rovara's AI and must not start without a yes).
// Nothing becomes "Rovara picks" until an admin clicks it. A record that is already version 2 comes back as it is, so running the migration twice changes nothing.
import { DEFAULT_MODEL_RULES, type ModelIdentifier, type ModelPins, type ModelRules, type StageId } from "@agentx/contracts";
import { DEFAULT_PIN_SOURCE, type ModelSelectionPolicy } from "./policy-store.js";

/** The author of a pin the migration wrote. */
export const MIGRATION_AUTHOR = "migration";

export interface MigrationFacts {
  /** The model each job runs on today through the install default (a job with a saved setting, a rule, or a fallback is not listed). */
  installDefault: Partial<Record<StageId, ModelIdentifier>>;
  /** The company is on its own key today (nothing of its code has gone to Rovara's AI). */
  onOwnKey: boolean;
}

export interface MigratedRecord { rules: ModelRules; pins: ModelPins; /** The jobs the migration pinned, in the order of the record. */ kept: StageId[] }

export function migrateRecord(policy: Pick<ModelSelectionPolicy, "stored" | "rules" | "pins">, facts: MigrationFacts, at: string): MigratedRecord {
  if (policy.stored === "v2") return { rules: policy.rules, pins: policy.pins, kept: [] };
  const rules: ModelRules = { ...DEFAULT_MODEL_RULES, ...(facts.onOwnKey ? { rovaraAi: "never" as const } : {}) };
  const pins: ModelPins = { ...policy.pins };
  const kept: StageId[] = [];
  for (const [stage, model] of Object.entries(facts.installDefault) as Array<[StageId, ModelIdentifier]>) {
    if (pins[stage] !== undefined) continue;
    pins[stage] = { model: { provider: model.provider, modelId: model.modelId }, source: DEFAULT_PIN_SOURCE, by: MIGRATION_AUTHOR, at, keptFromBefore: true };
    kept.push(stage);
  }
  return { rules, pins, kept };
}
