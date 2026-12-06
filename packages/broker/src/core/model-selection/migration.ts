// The migration of the company record (design 2.4), run on the FIRST write of version 2 for a company and never again. Pure: the facts it needs (what each job runs on today, whether the company is on its own key)
// are found by the service and handed in. So nothing moves for a company that already works:
//   - what a person saved (a step setting, or the old engine model) is already a pin "by that person" (`readModelSelectionPolicy` reads it so);
//   - a job that runs today through the install default becomes a pin marked `keptFromBefore`, on the model it runs on now, written by the migration and not by a person;
//   - rules start at: every source and maker allowed, minimum tier small, and `rovaraAi: "never"` for a company on its own key today (its code has never gone to Rovara's AI and must not start without a yes).
//     When whether it is on its own key is NOT KNOWN (the gateway attested nothing, or could not be read), it starts on "never" too: Rovara's AI as a fallback is only ever a known Rovara-AI company's start, or an owner's explicit choice.
// Nothing becomes "Rovara picks" until an admin clicks it. A record that is already version 2 comes back as it is, so running the migration twice changes nothing.
import { DEFAULT_MODEL_RULES, STAGE_IDS, STAGE_REFERENCE, canonicalModelName, type ModelIdentifier, type ModelPins, type ModelRules, type StageId } from "@agentx/contracts";
import { DEFAULT_PIN_SOURCE, type ModelSelectionPolicy } from "./policy-store.js";

/** The author of a pin the migration wrote. */
export const MIGRATION_AUTHOR = "migration";

export interface MigrationFacts {
  /** The model each job runs on today through the install default (a job with a saved setting, a rule, or a fallback is not listed). */
  installDefault: Partial<Record<StageId, ModelIdentifier>>;
  /** The company is on its own key today (nothing of its code has gone to Rovara's AI): true; it already runs on Rovara's AI: false; not known (no attestation, or the list could not be read): "unknown", read as true. */
  onOwnKey: boolean | "unknown";
}

/** The rules a company starts on at the first write: Rovara's AI as a fallback ONLY for a company known to run on it already; on its own key, or not known, "never". */
export const startingRules = (onOwnKey: MigrationFacts["onOwnKey"]): ModelRules => ({ ...DEFAULT_MODEL_RULES, ...(onOwnKey === false ? {} : { rovaraAi: "never" as const }) });

const CHECKS: ReadonlySet<StageId> = new Set(Object.keys(STAGE_REFERENCE) as StageId[]);
/**
 * The jobs that run today through the install default, for a host whose default is one model for every unpinned job (the hosted core: the company's route; a laptop: the install's model). The same rule the service's
 * own facts follow (`service.ts`, `migrationFacts`): a job with a pin is not one; a check whose step-it-checks runs on that very model is a rule ("the check follows that model"), not a default, and is not kept.
 * `today`: the model an unpinned job runs on now; `callable`: whether it can be called now (a model that cannot is not what anything runs on). Used by the old engine-model adapter, which has no service.
 */
export function installDefaultJobs(input: { pins: ModelPins; today: ModelIdentifier | undefined; callable: (model: ModelIdentifier) => boolean }): MigrationFacts["installDefault"] {
  const today = input.today;
  if (today === undefined || !input.callable(today)) return {};
  const out: MigrationFacts["installDefault"] = {};
  const same = (a: ModelIdentifier, b: ModelIdentifier): boolean => canonicalModelName(a) === canonicalModelName(b);
  for (const stage of STAGE_IDS) {
    if (input.pins[stage] !== undefined) continue;
    if (CHECKS.has(stage)) {
      const pinned = input.pins[STAGE_REFERENCE[stage as keyof typeof STAGE_REFERENCE]]?.model;
      const checked = pinned !== undefined && input.callable(pinned) ? pinned : today;
      if (same(checked, today)) continue;
    }
    out[stage] = { provider: today.provider, modelId: today.modelId };
  }
  return out;
}

export interface MigratedRecord { rules: ModelRules; pins: ModelPins; /** The jobs the migration pinned, in the order of the record. */ kept: StageId[] }

export function migrateRecord(policy: Pick<ModelSelectionPolicy, "stored" | "rules" | "pins">, facts: MigrationFacts, at: string): MigratedRecord {
  if (policy.stored === "v2") return { rules: policy.rules, pins: policy.pins, kept: [] };
  const rules: ModelRules = startingRules(facts.onOwnKey);
  const pins: ModelPins = { ...policy.pins };
  const kept: StageId[] = [];
  for (const [stage, model] of Object.entries(facts.installDefault) as Array<[StageId, ModelIdentifier]>) {
    if (pins[stage] !== undefined) continue;
    pins[stage] = { model: { provider: model.provider, modelId: model.modelId }, source: DEFAULT_PIN_SOURCE, by: MIGRATION_AUTHOR, at, keptFromBefore: true };
    kept.push(stage);
  }
  return { rules, pins, kept };
}
