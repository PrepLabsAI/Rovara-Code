// The company record of the model system (design 2.4): limits, rules and pins in ONE row, written as version 2, changed by one Save against a revision.
//   `ORG#<company>#SETTINGS` / `MODEL_SELECTION_POLICY`   { entityType, orgId, version: 2, revision, rankingVersion: "g3-v1", rules, pins, updatedAt, updatedBy }
// `rules` are the company's limits (sources, Rovara's AI as a fallback or never, makers allowed, the lowest tier of checks); `pins` are the models a person fixed for a job, by stage (security review is its own job).
//
// What the row replaced, and how nothing moves for a company that already saved something (the migration of 2.4, `migration.ts`, run on the FIRST write of version 2):
//   - a version 1 row (`stepOverrides`, the hosted product's shape) reads as pins "by that person", unchanged, until that first write;
//   - the old `ENGINE_MODEL` row (the company's own engine model, DEPRECATED, `legacyEngineModelKey`) reads as pins "by that person" on the steps it stood for (`ENGINE_STAGES`), and is deleted by the first write;
//   - `reviewDefault` is gone as a setting: a check nobody pinned runs on the install's model (there is no different-company default, owner decision 2026-12-07), not by a column of the company.
// No row is a virtual default (revision 0); a row that cannot be read is an error, never the default. A write is conditional on the revision it was made against.
import {
  DEFAULT_MODEL_RULES, ModelPolicyRecordSchema, ModelSelectionPolicyResponseSchema, agentModelIdentity, isCoreAgentModelId, legacyEngineModelKey, orgSettingsKey, when,
  type DocumentStore, type JsonValue, type ModelPin, type ModelPins, type ModelRules, type ModelSetup, type OrgId, type StageId, type StoredDocument, type TransactItem,
} from "@agentx/contracts";
import type { z } from "zod";

export type StepOverrides = z.infer<typeof ModelSelectionPolicyResponseSchema>["stepOverrides"];

/** The steps the old company engine model stood for (the checking steps took it only as the step they compare with). */
export const ENGINE_STAGES: readonly StageId[] = ["understand", "plan", "build", "pull_request"];
/** The source a pin runs on while the install has one (a laptop's providers and the hosted gateway both read as Rovara's catalog). */
export const DEFAULT_PIN_SOURCE = "rovara";

export interface ModelSelectionPolicy {
  revision: number;
  rules: ModelRules;
  pins: ModelPins;
  /** The company's setup (two models and a pattern, or Customize), when a person saved one. Absent: pins alone decide, as before. */
  setup?: ModelSetup | undefined;
  /** The pins as the choice function reads a setting (what `stepOverrides` always was). Derived, never stored. */
  stepOverrides: StepOverrides;
  /** What the row is today: absent, the hosted version 1 shape, or version 2. A write always makes version 2. */
  stored: "none" | "v1" | "v2";
  /** Set only when the old engine-model row was read: the first write of version 2 deletes it in the same transaction. `stamp`: the row's `updatedAt` exactly as stored, or absent when the row has none (the delete is
   * conditional on it either way: equal to it, or `updatedAt` not existing), so a row written without one is still deleted. */
  legacyEngine?: { model: string; at: string; stamp?: JsonValue | undefined };
}

export const modelSelectionPolicyKey = (orgId: OrgId) => orgSettingsKey(orgId, "MODEL_SELECTION_POLICY");

export class PolicyUnreadable extends Error {
  constructor() { super("the model setting could not be read"); this.name = "PolicyUnreadable"; }
}

/** A pin as the choice function's setting: the model, the effort, the backup and the rule, with the lock flag (false unless the pin says so). */
export function pinToSetting(pin: ModelPin): NonNullable<StepOverrides[StageId]> {
  return {
    ...(pin.model === undefined ? {} : { model: pin.model }), ...(pin.thinkingLevel === undefined ? {} : { thinkingLevel: pin.thinkingLevel }),
    ...(pin.fallbackModel === undefined ? {} : { fallbackModel: pin.fallbackModel }), ...(pin.differentFrom === undefined ? {} : { differentFrom: pin.differentFrom }), locked: pin.locked === true,
  };
}

export function pinsToOverrides(pins: ModelPins): StepOverrides {
  const out: StepOverrides = {};
  for (const [stage, pin] of Object.entries(pins) as Array<[StageId, ModelPin | undefined]>) if (pin !== undefined) out[stage] = pinToSetting(pin);
  return out;
}

/** A version 1 step setting as a pin made by the person who saved the row. */
function pinOfSetting(setting: NonNullable<StepOverrides[StageId]>, by: string, at: string): ModelPin {
  const { locked, ...choice } = setting;
  return { ...choice, source: DEFAULT_PIN_SOURCE, by, at, ...(locked === true ? { locked: true } : {}) };
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** The old engine-model row, exactly as the old reader accepted it (this company's, version 1, a well formed model); undefined when absent; anything else is unreadable. Read only to migrate it. */
async function readLegacyEngine(store: Pick<DocumentStore, "get">, orgId: OrgId): Promise<{ model: string; by: string; at: string; stamp?: JsonValue } | undefined> {
  const key = legacyEngineModelKey(orgId);
  let row: StoredDocument | undefined;
  try { row = await store.get(key); } catch { throw new PolicyUnreadable(); }
  if (row === undefined) return undefined;
  const model = row["model"];
  if (row["pk"] !== key.pk || row["sk"] !== key.sk || row["entityType"] !== "COMPANY_ENGINE_MODEL" || row["orgId"] !== orgId || row["version"] !== 1 || typeof model !== "string" || !isCoreAgentModelId(model)) throw new PolicyUnreadable();
  // The stamp the delete is conditional on is `updatedAt` exactly as stored (whatever it holds), or nothing when the row has none.
  const stamp = row["updatedAt"];
  return { model, by: isText(row["updatedBy"]) ? row["updatedBy"] : "unknown", at: isText(stamp) ? stamp : new Date(0).toISOString(), ...(stamp === undefined ? {} : { stamp }) };
}

/** Version 2: the record as it is stored. */
function readV2(item: StoredDocument): ModelSelectionPolicy {
  const parsed = ModelPolicyRecordSchema.safeParse({ version: item["version"], revision: item["revision"], rules: item["rules"], pins: item["pins"], ...(item["setup"] === undefined ? {} : { setup: item["setup"] }) });
  if (!parsed.success) throw new PolicyUnreadable();
  return { revision: parsed.data.revision, rules: parsed.data.rules, pins: parsed.data.pins, ...(parsed.data.setup === undefined ? {} : { setup: parsed.data.setup }), stepOverrides: pinsToOverrides(parsed.data.pins), stored: "v2" };
}

/** Version 1: what the company saved reads as pins by the person who saved it. */
function readV1Pins(item: StoredDocument): { revision: number; pins: ModelPins } {
  const parsed = ModelSelectionPolicyResponseSchema.safeParse({ version: item["version"], revision: item["revision"], rankingVersion: item["rankingVersion"], stepOverrides: item["stepOverrides"] });
  if (!parsed.success) throw new PolicyUnreadable();
  const by = isText(item["updatedBy"]) ? item["updatedBy"] : "unknown";
  const at = isText(item["updatedAt"]) ? item["updatedAt"] : new Date(0).toISOString();
  const pins: ModelPins = {};
  for (const [stage, setting] of Object.entries(parsed.data.stepOverrides) as Array<[StageId, NonNullable<StepOverrides[StageId]>]>) pins[stage] = pinOfSetting(setting, by, at);
  return { revision: parsed.data.revision, pins };
}

export async function readModelSelectionPolicy(store: Pick<DocumentStore, "get">, orgId: OrgId): Promise<ModelSelectionPolicy> {
  let item: StoredDocument | undefined;
  try { item = await store.get(modelSelectionPolicyKey(orgId)); } catch { throw new PolicyUnreadable(); }
  if (item !== undefined && (item["orgId"] !== orgId || item["entityType"] !== "MODEL_SELECTION_POLICY")) throw new PolicyUnreadable();
  if (item !== undefined && item["version"] === 2) return readV2(item);
  // Version 1 (or no row at all): what the company saved reads as pins by that person; the old engine-model row, if there is one, as pins on the steps it stood for. Neither is written until the first Save.
  const { revision, pins } = item === undefined ? { revision: 0, pins: {} as ModelPins } : readV1Pins(item);
  const legacy = await readLegacyEngine(store, orgId);
  if (legacy !== undefined) {
    // A step setting is more specific than the engine model: it kept winning, so it keeps its pin; the engine model is a pin only where no step was set.
    for (const stage of ENGINE_STAGES) pins[stage] ??= { model: agentModelIdentity(legacy.model), source: DEFAULT_PIN_SOURCE, by: legacy.by, at: legacy.at, via: "engine-model" };
  }
  return {
    revision, rules: DEFAULT_MODEL_RULES, pins, stepOverrides: pinsToOverrides(pins), stored: item === undefined ? "none" : "v1",
    ...(legacy === undefined ? {} : { legacyEngine: { model: legacy.model, at: legacy.at, ...(legacy.stamp === undefined ? {} : { stamp: legacy.stamp }) } }),
  };
}

/** The row as version 2 (the one place its shape is written). */
export function policyRow(input: { orgId: OrgId; revision: number; rules: ModelRules; pins: ModelPins; setup?: ModelSetup | undefined; by: string; at: string }): StoredDocument {
  return {
    ...modelSelectionPolicyKey(input.orgId), entityType: "MODEL_SELECTION_POLICY", orgId: input.orgId, version: 2, revision: input.revision, rankingVersion: "g3-v1",
    rules: input.rules, pins: input.pins as unknown as JsonValue, ...(input.setup === undefined ? {} : { setup: input.setup as unknown as JsonValue }), updatedAt: input.at, updatedBy: input.by,
  };
}

/** The condition a write holds: the row is the revision it was read at (0: no row yet, or a placeholder at revision 0). */
export const revisionCondition = (seenRevision: number) => (seenRevision === 0 ? when.or(when.absent(), when.eq("revision", 0)) : when.eq("revision", seenRevision));

/** The transaction steps that write the next record, conditional on `seenRevision`; they also delete the old engine-model row when the migration folded it into pins. */
export function policyWrite(input: { orgId: OrgId; seenRevision: number; rules: ModelRules; pins: ModelPins; setup?: ModelSetup | undefined; by: string; at: string; legacyEngine?: { stamp?: JsonValue | undefined } | undefined }): TransactItem[] {
  const put: TransactItem = { kind: "put", item: policyRow({ ...input, revision: input.seenRevision + 1 }), condition: revisionCondition(input.seenRevision) };
  return input.legacyEngine === undefined ? [put] : [put, { kind: "delete", key: legacyEngineModelKey(input.orgId), condition: legacyEngineCondition(input.legacyEngine.stamp) }];
}

/** The old engine-model row is deleted only as it was read: its `updatedAt` equal to the one read, or (a row written without one) still without one. A row changed since makes the whole write stale. */
export const legacyEngineCondition = (stamp: JsonValue | undefined) => (stamp === undefined ? when.notExists("updatedAt") : when.eq("updatedAt", stamp));

/**
 * A read-only copy of the company record whose pins are `pins` (a choice made through a list of models the sources still offer reads the record with the others left out; the saved record is never changed).
 * Always version 2, so reading it never looks for the old engine-model row again.
 */
export function policyViewRow(orgId: OrgId, policy: Pick<ModelSelectionPolicy, "revision" | "rules" | "setup">, pins: ModelPins): StoredDocument {
  return policyRow({ orgId, revision: policy.revision, rules: policy.rules, pins, setup: policy.setup, by: "view", at: new Date(0).toISOString() });
}
