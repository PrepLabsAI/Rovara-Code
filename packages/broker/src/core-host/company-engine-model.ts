// The company's engine model, as the runtime reads it (DEC 254n item 1, guided onboarding PR 14; contracts company-engine-model.ts). The install's core agent model (ROVARA_CORE_AGENT_MODEL) is the default;
// a company's own model, when it set one, replaces it for that company's tasks only.
//
// DEPRECATED (model system slice 3, "one company record"): there is no engine-model setting of its own any more. The company's choice is the PIN a person made on the build job in the company record
// (`core/model-selection/policy-store.ts`, `MODEL_SELECTION_POLICY` version 2); this file only READS that record and keeps the answers the old readers gave, so the dispatcher, the task start and the old route do not change.
// A pin the migration kept from before (`keptFromBefore`) is the install default, not the company's own choice, and reads as no engine model. Cloud follow-up: the web model dialog moves to the record's preview and save;
// then the old route (`aws/company-engine-model-routes.ts`) and this file's engine words are deleted.
//
//   The route    `companyEngineModelRoute`: the company's model on the gateway's agent route (the same route shape as the install's), else the install's route exactly as it was; except that a company which
//                chose none and whose sources do not offer the install's model runs on the BEST offered model (the gateway's first), resolved on every read and saved nowhere. A model the company CHOSE is never replaced.
//                The broker (task start, the task token's description) and the dispatcher (each step's route) both read it per company.
//   The start    `companyEngineModelStartCheck`: before a task starts, the gateway's live list for that company must offer the model in use, the company's own or else the install's; otherwise the start is
//                refused before anything is written (MODEL_NOT_ALLOWED with ENGINE_MODEL_NOT_OFFERED: the company's to fix, in its settings). A company's OWN model whose list cannot be read refuses too
//                (ENGINE_MODEL_UNCHECKED, never a guess); a company on the install's model whose list cannot be read starts as before (the signed price read next is the gateway's own readiness check).
//
// A record that is there but is not exactly this company's is unreadable: the route and the start fail closed (never the install default in its place).
import { ENGINE_MODEL_NOT_OFFERED, ENGINE_MODEL_UNCHECKED, OfferedAgentModelsSchema, type RetiredAgentModel, modelDisplayName, OrgIdSchema, agentXError, agentModelIdentity, agentModelName, isCoreAgentModelId,
  type AgentXError, type DocumentStore, type InvocationModelRoute, type ModelPins, type OrgId, type OrgKey, type StageId, type StoredDocument } from "@agentx/contracts";
import { retiredModelWords, retiredRowOf } from "@preplabsai/rovara-gateway-client/retired-models";
import { DEFAULT_PIN_SOURCE, ENGINE_STAGES, readModelSelectionPolicy } from "../core/model-selection/policy-store.js";
import { gatewayRouteOf, onOwnKeyOf } from "./gateway-model-selection.js";
import { readGatewayModelAccess } from "./gateway-model-access.js";

/** How long the company's list is remembered while the default is resolved (a step asks for its route on every dispatch). */
const DEFAULT_LIST_MEMO_MS = 60_000;
export const COMPANY_ENGINE_MODEL_UNREADABLE = "the company's engine model setting could not be read";

/** Anything that reads one row by its key (the registry's DocumentStore, or the route's table reader). */
export interface EngineModelRowReader {
  get(key: OrgKey): Promise<StoredDocument | Record<string, unknown> | undefined>;
}

export class CompanyEngineModelUnreadable extends Error {
  constructor() { super(COMPANY_ENGINE_MODEL_UNREADABLE); this.name = "CompanyEngineModelUnreadable"; }
}

/** The engine model a record's pins stand for: the model of the pins the old engine-model setting wrote (`via: "engine-model"`), as the gateway names it. A step a person pinned, a pin kept from before, or no pin, is no engine model (the install default applies). */
export function engineModelOf(pins: ModelPins): string | undefined {
  for (const stage of ENGINE_STAGES) {
    const pin = pins[stage];
    if (pin?.via !== "engine-model" || pin.model === undefined) continue;
    const name = agentModelName(pin.model);
    if (name !== undefined && isCoreAgentModelId(name)) return name;
  }
  return undefined;
}

/**
 * The pins after the old engine-model change: `chosen` set (or cleared, with null) as the pin of the steps the engine model stood for. A step the company set on its own (a pin that is not the engine model, nor kept from before) keeps
 * its pin, as a step setting always won over the engine model. `undefined`: nothing changes.
 */
export function engineModelPins(pins: ModelPins, chosen: string | null, by: string, at: string): ModelPins | undefined {
  const owned = (stage: StageId): boolean => {
    const pin = pins[stage];
    return pin === undefined || pin.keptFromBefore === true || pin.via === "engine-model";
  };
  const next: ModelPins = { ...pins };
  for (const stage of ENGINE_STAGES.filter(owned)) {
    const pin = pins[stage];
    if (chosen === null) { delete next[stage]; continue; }
    const { keptFromBefore: _kept, accept: _accept, ...rest } = pin ?? { source: DEFAULT_PIN_SOURCE, by, at };
    void _kept; void _accept;
    next[stage] = { ...rest, model: agentModelIdentity(chosen), source: DEFAULT_PIN_SOURCE, by, at, via: "engine-model" };
  }
  return JSON.stringify(next) === JSON.stringify(pins) ? undefined : next;
}

/** The company's own model, `undefined` when it set none. A record that is not exactly this company's well-formed one, or a read that fails, throws CompanyEngineModelUnreadable. */
export async function readCompanyEngineModel(store: EngineModelRowReader, companyId: OrgId): Promise<string | undefined> {
  if (!OrgIdSchema.safeParse(companyId).success) throw new CompanyEngineModelUnreadable();
  try { return engineModelOf((await readModelSelectionPolicy(store as unknown as Pick<DocumentStore, "get">, companyId)).pins); } catch { throw new CompanyEngineModelUnreadable(); }
}

/**
 * The flow's `modelAccess` for one company: its own model on the gateway's agent route when it set one, else the install's route (the same answer, byte for byte). A setting that cannot
 * be read throws (the step is not dispatched on a guess).
 */
export function companyEngineModelRoute(input: {
  store: EngineModelRowReader; companyId: OrgId; install: { route(): Promise<InvocationModelRoute | undefined> }; offered?: EngineModelOfferedReader | undefined;
  /** Where the company's list is read to resolve the install default (the gateway's live list; the dispatcher reads the broker's stored copy of it). Absent: `offered`. */
  defaultList?: EngineModelOfferedReader | undefined; now?: (() => number) | undefined;
}): { route(): Promise<InvocationModelRoute | undefined>; isCompanyModel(): Promise<boolean> } {
  const clock = input.now ?? Date.now;
  let held: { at: number; list: string[] } | undefined;
  /** The install default as this company can run it: the default itself when its sources offer it (or the list cannot be read), else the best offered model (the gateway lists its preferred first). Read on every call, saved nowhere. */
  const resolveDefault = async (route: InvocationModelRoute | undefined): Promise<InvocationModelRoute | undefined> => {
    const reader = input.defaultList ?? input.offered;
    if (route === undefined || reader === undefined) return route;
    if (held === undefined || clock() - held.at >= DEFAULT_LIST_MEMO_MS) {
      try { held = { at: clock(), list: await offeredEngineModels(reader, input.companyId) }; } catch { return route; }
    }
    return held.list.length === 0 || held.list.includes(route.alias) ? route : gatewayRouteOf(held.list[0]!);
  };
  return {
    /** Whether the route is the company's own model (it set one), not the install's. Throws as `route` does when the setting cannot be read. */
    async isCompanyModel() { return (await readCompanyEngineModel(input.store, input.companyId)) !== undefined; },
    async route() {
      const own = await readCompanyEngineModel(input.store, input.companyId);
      const route = own === undefined ? await resolveDefault(await input.install.route()) : gatewayRouteOf(own);
      if (route === undefined || !route.alias.includes("/")) return route;
      try {
        const list = OfferedAgentModelsSchema.parse(await input.offered?.(input.companyId));
        const entry = list.models.find(entry => entry.model === route.alias);
        if (entry?.identity !== undefined) return gatewayRouteOf(route.alias, entry);
      } catch { /* An unreadable or changed source authorizes nothing. */ }
      throw new CompanyEngineModelUnreadable();
    },
  };
}

/** Reads the models the gateway offers one company (the HTTP reader's `offered`, or the admin read's function). The answer is checked against the contract here. */
export type EngineModelOfferedReader = (companyId: OrgId) => Promise<unknown>;

/** The gateway's offered model ids for the company (the models the engine model may be), in the gateway's order, with the name people read for each (the gateway's own, else Code's prettified id). */
export interface OfferedEngineModelList { ids: string[]; names: ReadonlyMap<string, string>; /** The company is on its own key today: the gateway says every model it may use for a review is served by a key of its own (and says at least one); "unknown" when it says none (`onOwnKeyOf`). */ onOwnKey: boolean | "unknown"; /** Shut-down models the gateway reported (data from the providers), for the words about a saved model that is gone. */ retired?: readonly RetiredAgentModel[]; /** The still-offered models that have a retirement day. */ retiring?: readonly { model: string; on: string; replacement?: string | undefined }[] }
/** Throws (no cause) when the list cannot be read or is not the contract. */
export async function offeredEngineModelList(reader: EngineModelOfferedReader, companyId: OrgId): Promise<OfferedEngineModelList> {
  let answer: unknown;
  try { answer = await reader(companyId); } catch { throw new Error("offered"); }
  const parsed = OfferedAgentModelsSchema.safeParse(answer);
  if (!parsed.success) throw new Error("offered");
  // A vendor/model:variant name (OpenRouter's `:free`) is not offered here: the stack's own model pattern (CORE_AGENT_MODEL_PATTERN) has no ":" for such names, so a company could pick it and be refused.
  const kept = parsed.data.models.filter((entry) => !(entry.model.includes("/") && entry.model.includes(":")));
  const retiring = kept.flatMap((entry) => entry.retiring === undefined ? [] : [{ model: entry.model, ...entry.retiring }]);
  return { ids: kept.map((entry) => entry.model), names: new Map(kept.map((entry) => [entry.model, modelDisplayName(entry.model, entry.displayName)])), onOwnKey: onOwnKeyOf(parsed.data), ...(parsed.data.retired === undefined ? {} : { retired: parsed.data.retired }), ...(retiring.length === 0 ? {} : { retiring }) };
}
/** The gateway's offered model ids for the company, in the gateway's order. */
export async function offeredEngineModels(reader: EngineModelOfferedReader, companyId: OrgId): Promise<string[]> {
  return (await offeredEngineModelList(reader, companyId)).ids;
}
/** The words for a saved model the gateway reported as shut down (undefined: it did not, so the fixed not-offered words stay). */
export function retiredWordsFor(list: Pick<OfferedEngineModelList, "retired">, model: string, nowMs: number = Date.now()): string | undefined {
  const row = retiredRowOf(list.retired, model);
  return row === undefined ? undefined : retiredModelWords(row, nowMs);
}
/** The name people read for each id a view names (an id the list has no name for, such as an install default no source offers, is prettified): `displayNames` of the company model views. */
export function displayNamesOf(ids: readonly (string | null | undefined)[], names: ReadonlyMap<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of ids) if (typeof id === "string") out[id] = names.get(id) ?? modelDisplayName(id);
  return out;
}

/**
 * The task start's check (TaskFlowDeps.startModelCheck): undefined when the start may go on, else the refusal. The model in use is the company's own, or else the install's as the company can run it (`effective`: the
 * company's route, which already swaps an install default its sources do not offer for the best offered model); the gateway's live list for THIS company must hold it, else MODEL_NOT_ALLOWED (a model the company
 * chose that no source in its saved order serves: the company changes it in its settings; it is never rewritten). The company's own model with no list to check against, or a list that cannot be read, refuses (never a
 * guess); the install's model then goes on to the signed price read, which is the gateway's readiness check.
 */
export function companyEngineModelStartCheck(input: { store: EngineModelRowReader; companyId: OrgId; offered: EngineModelOfferedReader | undefined; effective?: { route(): Promise<InvocationModelRoute | undefined> } | undefined }): () => Promise<AgentXError | undefined> {
  return async () => {
    let own: string | undefined;
    try { own = await readCompanyEngineModel(input.store, input.companyId); } catch { return agentXError("RUNTIME_UNAVAILABLE", ENGINE_MODEL_UNCHECKED); }
    const unchecked = own === undefined ? undefined : agentXError("RUNTIME_UNAVAILABLE", ENGINE_MODEL_UNCHECKED);
    const model = own ?? (await input.effective?.route().catch(() => undefined))?.alias;
    if (model === undefined) return unchecked;
    if (input.offered === undefined) return unchecked;
    let list: OfferedEngineModelList;
    try { list = await offeredEngineModelList(input.offered, input.companyId); } catch { return unchecked; }
    // A model its maker has retired says so and names the replacement; any other model that is not offered keeps the fixed words.
    return list.ids.includes(model) ? undefined : agentXError("MODEL_NOT_ALLOWED", retiredWordsFor(list, model) ?? ENGINE_MODEL_NOT_OFFERED);
  };
}

/** The install's default engine model (ROVARA_CORE_AGENT_MODEL, checked with its gateway origin), undefined where the install has none or its settings are broken. */
export function installEngineModel(env: NodeJS.ProcessEnv): string | undefined {
  const settings = readGatewayModelAccess(env);
  return settings === undefined || "problem" in settings ? undefined : settings.route.alias;
}
