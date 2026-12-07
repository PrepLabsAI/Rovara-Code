// A world for the model setup tests (C-SETUP): one company, a document store, a model-selection service over an invented one-provider list, and a clock. The models are INVENTED (provider "acme"): nothing in the setup rule
// may depend on a real model's id, and a test that passes here with these ids shows the rule reads only the list it is handed.
import { expect } from "vitest";
import type { Approvers, AuditEvent, AuditSink, InvocationModelRoute, ModelIdentifier, OrgId, Principal } from "@agentx/contracts";
import { createModelPrices } from "../../packages/broker/src/core/cost/price-table.js";
import { createModelSelection, type ModelSelectionSeams } from "../../packages/broker/src/core/model-selection/service.js";
import { createUsableModels } from "../../packages/broker/src/core/model-selection/usable-models.js";
import type { ModelRatingsReader } from "../../packages/broker/src/core/model-selection/ratings.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { TEST_COMPANY, testOwnerPrincipal } from "./test-owner.js";

export const ORG = TEST_COMPANY as OrgId;
export const owner: Principal = testOwnerPrincipal({ companyId: ORG });
export const m = (provider: string, modelId: string): ModelIdentifier => ({ provider, modelId });
/** A one-provider company: a dear model, a cheaper one, an old one that retires, and a small one. */
export const SOL = m("acme", "acme-sol");
export const TERRA = m("acme", "acme-terra");
export const OLD = m("acme", "acme-old");
export const MINI = m("acme", "acme-mini");
/** A model of another provider (data would go to a new AI company). */
export const OTHER = m("othercorp", "other-1");
export const key = (model: ModelIdentifier): string => `${model.provider}/${model.modelId}`;
const NO_RATING_DATA: ModelRatingsReader = { ratingFor: () => undefined };

export interface WorldOptions {
  servable?: ModelIdentifier[];
  install?: ModelIdentifier | undefined;
  cap?: boolean;
  approvers?: Approvers;
}

export function world(options: WorldOptions = {}) {
  const store = new MemoryDocumentStore();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { stage: (event) => { events.push(event); return []; }, async record() {} };
  let clock = Date.parse("2026-12-07T12:00:00.000Z");
  const state = { install: "install" in options ? options.install : SOL, servable: options.servable ?? [SOL, TERRA, OLD, MINI], down: new Set<string>() };
  const seams: ModelSelectionSeams = {
    async servable() { return state.servable; },
    async canServe(model) { return !state.down.has(key(model)) && (state.servable.some((other) => key(other) === key(model)) || (state.install !== undefined && key(state.install) === key(model))); },
    async installModel() { return state.install; },
    async route(model): Promise<InvocationModelRoute> { return { alias: key(model), api: "anthropic-messages", catalog: model.modelId }; },
    onOwnKey: async () => true,
  };
  const approvers: Approvers = options.approvers ?? { async requirement() { return { methods: ["local-session"], minApprovers: 1, selfApprovalAllowed: true }; }, async verify() { return { approved: false, reason: "unused" }; } };
  const selection = createModelSelection({
    store, companyId: ORG, audit, approvers, usable: createUsableModels({ store, now: () => clock }), now: () => clock, capApplies: () => options.cap === true, ratings: NO_RATING_DATA,
    prices: createModelPrices({ providers: () => [], catalog: () => ({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }) }), seams,
  });
  const revision = async (): Promise<number> => (await selection.record()).ok ? ((await selection.record()) as { ok: true; current: { revision: number } }).current.revision : -1;
  /** A Save of a draft against the revision now; a draft names its pins and (optionally) a setup. */
  const save = async (draft: Record<string, unknown>) => selection.save(owner, { expectedRevision: await revision(), pins: {}, ...draft }, { fresh: true });
  const saveOk = async (draft: Record<string, unknown>) => { const result = await save(draft); expect(result).toMatchObject({ ok: true }); return result; };
  const choose = (stage: Parameters<typeof selection.choose>[0]["stage"], extra: Partial<Parameters<typeof selection.choose>[0]> = {}) => selection.choose({ stage, ...extra });
  const modelOf = async (stage: Parameters<typeof selection.choose>[0]["stage"], extra: Partial<Parameters<typeof selection.choose>[0]> = {}) => { const found = await choose(stage, extra); return found.ok ? found.step : undefined; };
  return { store, events, selection, state, revision, save, saveOk, choose, modelOf, tick: (ms: number) => { clock += ms; }, now: () => clock };
}
export const ref = (model: ModelIdentifier): { provider: string; modelId: string } => ({ provider: model.provider, modelId: model.modelId });
