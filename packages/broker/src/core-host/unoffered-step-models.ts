// A company's saved step model that its sources no longer offer (for example an OpenAI model the gateway stopped offering) must not keep failing every step. The saved setting is never rewritten:
// it is read through this view, which leaves the model out, so the step runs on the source's default (the install default as the company can run it: the gateway's first offered model, `gpt-6.2-sol` on an OpenAI key)
// and says so with the contract's own fallback note (`effective.fallback`: wanted, used, DEFAULT_MODEL_UNAVAILABLE) that the models screen shows. A LOCKED setting is a company rule and stays as it is (it refuses).
import { pinToSetting } from "../core/model-selection/policy-store.js";
import { agentModelName, type ModelFallback, type ModelIdentifier, type ModelPins, type StageId } from "@agentx/contracts";

export interface DroppedStepModel { stage: string; wanted: ModelIdentifier }

type Setting = Record<string, unknown>;
const isSetting = (value: unknown): value is Setting => typeof value === "object" && value !== null && !Array.isArray(value);
const isModel = (value: unknown): value is ModelIdentifier => isSetting(value) && typeof value["provider"] === "string" && typeof value["modelId"] === "string";
const offeredName = (model: unknown, offered: ReadonlySet<string>): boolean => isModel(model) && offered.has(agentModelName(model) ?? "");

/** One step's setting with the models not offered left out (see withoutUnofferedModels): undefined when nothing is left of it; `lost` is the model the step lost, if it lost its primary. */
function settingWithout(setting: Setting, offered: ReadonlySet<string>): { kept: Setting | undefined; lost: ModelIdentifier | undefined } {
  const { model, fallbackModel: backup, ...rest } = setting;
  const modelGone = model !== undefined && !offeredName(model, offered);
  const backupOffered = backup !== undefined && offeredName(backup, offered);
  // The company's own backup for the case of an unoffered model is its next choice, when it is offered.
  const standing = modelGone ? (backupOffered ? backup : undefined) : model;
  const kept: Setting = { ...rest, ...(standing === undefined ? {} : { model: standing }) };
  const backupStays = !modelGone && backupOffered;
  if (backupStays) kept["fallbackModel"] = backup;
  return { kept: Object.keys(kept).length > 0 ? kept : undefined, lost: modelGone && isModel(model) ? model : undefined };
}

/**
 * The steps' settings with every model the company's sources do not offer left out, and which steps lost their model. An unoffered backup (`fallbackModel`) is left out too; an offered backup
 * stands in for an unoffered model (it is the company's own choice for exactly that case). A setting left with nothing in it is left out whole. The input is not changed; with nothing to leave out the
 * answer deep-equals it. A LOCKED setting is a company rule and is never changed.
 */
export function withoutUnofferedModels<T>(overrides: T, offered: ReadonlySet<string>): { overrides: T; dropped: DroppedStepModel[] } {
  if (!isSetting(overrides)) return { overrides, dropped: [] };
  const dropped: DroppedStepModel[] = [];
  const next: Record<string, unknown> = {};
  for (const [stage, setting] of Object.entries(overrides)) {
    const affected = isSetting(setting) && setting["locked"] !== true && [setting["model"], setting["fallbackModel"]].some((model) => model !== undefined && !offeredName(model, offered));
    if (!affected) { next[stage] = setting; continue; }
    const { kept, lost } = settingWithout(setting, offered);
    if (lost !== undefined) dropped.push({ stage, wanted: lost });
    if (kept !== undefined) next[stage] = kept;
  }
  return { overrides: next as T, dropped };
}

/**
 * The same view for the company record's pins: every model the sources do not offer left out, the pin kept (with its author and settings) where a model or a backup stands, dropped where nothing is left of it. The record
 * itself is never changed.
 */
export function pinsWithoutUnofferedModels(pins: ModelPins, offered: ReadonlySet<string>): { pins: ModelPins; dropped: DroppedStepModel[] } {
  // The settings a pin asks of the choice (its model, effort, backup and rule), not who made it: a pin with nothing of those left is dropped whole.
  const settings: Record<string, Setting> = {};
  for (const [stage, pin] of Object.entries(pins) as Array<[StageId, NonNullable<ModelPins[StageId]>]>) settings[stage] = pinToSetting(pin);
  const left = withoutUnofferedModels<Record<string, Setting>>(settings, offered);
  const out: ModelPins = {};
  for (const [stage, pin] of Object.entries(pins) as Array<[StageId, NonNullable<ModelPins[StageId]>]>) {
    const kept = left.overrides[stage];
    if (kept === undefined) continue;
    const { model: _model, fallbackModel: _backup, ...rest } = pin;
    void _model; void _backup;
    out[stage] = { ...rest, ...(kept["model"] === undefined ? {} : { model: kept["model"] as ModelIdentifier }), ...(kept["fallbackModel"] === undefined ? {} : { fallbackModel: kept["fallbackModel"] as ModelIdentifier }) };
  }
  return { pins: out, dropped: left.dropped };
}

/** The note a step carries when it ran on another model than the one saved for it: the contract's fallback (`DEFAULT_MODEL_UNAVAILABLE`), which the models screen words as "no longer available, using <model>". */
export function noLongerOfferedNote(stage: StageId, wanted: ModelIdentifier, used: ModelIdentifier): ModelFallback {
  return { stage, used: `${used.provider}/${used.modelId}`, wanted: `${wanted.provider}/${wanted.modelId}`, reasonCode: "DEFAULT_MODEL_UNAVAILABLE" };
}

/** Told once per company, step and model for the life of the process (a step asks on every dispatch): bounded so it can never grow without end. */
const told = new Set<string>();
const TOLD_MAX = 2_000;
export function tellOnce(log: ((entry: Record<string, unknown>) => void) | undefined, companyId: string, dropped: DroppedStepModel, used: string): void {
  if (log === undefined) return;
  const key = `${companyId}\0${dropped.stage}\0${dropped.wanted.provider}/${dropped.wanted.modelId}`;
  if (told.has(key)) return;
  if (told.size >= TOLD_MAX) told.clear();
  told.add(key);
  try { log({ component: "model_choice", event: "core_engine.step_model_no_longer_offered", companyId, stage: dropped.stage, wanted: `${dropped.wanted.provider}/${dropped.wanted.modelId}`, used }); } catch { /* a log never changes a choice */ }
}
