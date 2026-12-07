// The model each step uses: the owner's setting on the document store (the hosted layout), what each step runs on by default, the fallback, the price rule where a limit is held, what a refused call teaches, and the
// owner's own change (fresh page, current revision, an approval rule for a less-safe one, audited in the same transaction).
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  ModelSelectionStateSchema, agentModelIdentity, canonicalModelName, legacyEngineModelKey, pickLine, modelSelectionLines, orgSettingsKey, when,
  type Approvers, type AuditEvent, type ModelProviderAdapter, type AuditSink, type InvocationModelRoute, type ModelIdentifier, type OrgId, type Principal,
} from "@agentx/contracts";
import { createModelPrices, type CatalogPrices } from "../../packages/broker/src/core/cost/price-table.js";
import { TASK_CHANGE_MAKER_NOT_ALLOWED, TASK_CHANGE_NOT_OFFERED, createModelSelection, type ModelSelectionSeams } from "../../packages/broker/src/core/model-selection/service.js";
import { MODEL_USABILITY_KEY, createUsableModels, withoutUnusable } from "../../packages/broker/src/core/model-selection/usable-models.js";
import { learnModelNotEnabled, modelsNotEnabled } from "../../packages/broker/src/core/model-selection/learn-not-enabled.js";
import { migrateRecord } from "../../packages/broker/src/core/model-selection/migration.js";
import type { ModelRatingsReader } from "../../packages/broker/src/core/model-selection/ratings.js";
import { pinsToOverrides, policyWrite, readModelSelectionPolicy } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";

const ORG = TEST_COMPANY as OrgId;
const owner: Principal = testOwnerPrincipal({ companyId: ORG });
const m = (provider: string, modelId: string): ModelIdentifier => ({ provider, modelId });
const SONNET = m("anthropic", "claude-sonnet-4-6");
const OPUS = m("anthropic", "claude-opus-4-6");
const HAIKU = m("anthropic", "claude-haiku-4-5");
const GPT = m("openai", "gpt-5");
const GEMINI = m("openrouter", "google/gemini-2.5-pro");
const UNPRICED = m("company-gateway", "house-model");
const PRICE: CatalogPrices = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const priced = new Set([SONNET, OPUS, HAIKU, GPT, GEMINI].map((model) => `${model.provider}/${model.modelId}`));

interface Options {
  install?: ModelIdentifier | undefined;
  /** What the install can serve (also what can be called). */
  servable?: ModelIdentifier[];
  cap?: boolean;
  approvers?: Approvers;
  fresh?: boolean;
  /** Plug-in providers (their own price tables). */
  providers?: ModelProviderAdapter[];
  /** What the models are rated for as checkers (absent: no rating data). */
  ratings?: ModelRatingsReader;
  /** The company is on its own key today (the migration starts it on `rovaraAi: "never"`); "unknown" when the host cannot say; "throws" for a seam that fails. */
  onOwnKey?: boolean | "unknown" | "throws";
}

/** A reader with no rating data (tests only: every product host gives the gate's ratings, GATE_RATINGS). */
const NO_RATING_DATA: ModelRatingsReader = { ratingFor: () => undefined };

function world(options: Options = {}) {
  const store = new MemoryDocumentStore();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { stage: (event) => { events.push(event); return []; }, async record() {} };
  let clock = 1_000_000;
  const state = { install: "install" in options ? options.install : SONNET, servable: options.servable ?? [SONNET, OPUS, HAIKU, GPT, GEMINI], cap: options.cap === true, down: new Set<string>() };
  const key = (model: ModelIdentifier): string => `${model.provider}/${model.modelId}`;
  const seams: ModelSelectionSeams = {
    async servable() { return state.servable; },
    async canServe(model) { return !state.down.has(key(model)) && (state.servable.some((other) => key(other) === key(model)) || (state.install !== undefined && key(state.install) === key(model))); },
    async installModel() { return state.install; },
    async route(model): Promise<InvocationModelRoute> { return { alias: key(model), api: "anthropic-messages", catalog: model.modelId }; },
    ...(options.onOwnKey === undefined ? {} : { onOwnKey: async () => { if (options.onOwnKey === "throws") throw new Error("gateway down"); return options.onOwnKey as boolean | "unknown"; } }),
  };
  const usable = createUsableModels({ store, now: () => clock });
  const approvers: Approvers = options.approvers ?? { async requirement() { return { methods: ["local-session"], minApprovers: 1, selfApprovalAllowed: true }; }, async verify() { return { approved: false, reason: "unused" }; } };
  const selection = createModelSelection({
    store, companyId: ORG, audit, approvers, usable, now: () => clock, capApplies: () => state.cap, ratings: options.ratings ?? NO_RATING_DATA,
    prices: createModelPrices({ providers: () => options.providers ?? [], catalog: (model) => (priced.has(key(model)) ? PRICE : undefined) }),
    seams,
  });
  const apply = (body: unknown, fresh = options.fresh ?? true) => selection.apply(owner, body, { fresh });
  const stage = async (name: Parameters<typeof selection.choose>[0]["stage"], reference?: ModelIdentifier) => selection.choose({ stage: name, ...(reference === undefined ? {} : { reference }) });
  return { store, events, selection, state, usable, apply, stage, tick: (ms: number) => { clock += ms; }, key };
}

const modelOf = async (result: ReturnType<ReturnType<typeof world>["stage"]>) => { const found = await result; return found.ok ? found.step : undefined; };
const ref = (model: ModelIdentifier): { provider: string; modelId: string } => ({ provider: model.provider, modelId: model.modelId });

describe("the model each step uses: what a step runs on with nothing set", () => {

  it("the state is a valid answer, one row per step, and reads as plain lines", async () => {
    const w = world();
    const state = ModelSelectionStateSchema.parse(await w.selection.state());
    expect(state.steps.map((step) => step.stage)).toEqual(["understand", "plan", "plan_check", "build", "code_review", "security_review", "pull_request"]);
    expect(state).toMatchObject({ revision: 0, reviewDefault: "install-model", runLimit: { enforced: false }, install: SONNET });
    expect(state.models.length).toBeGreaterThan(0);
    const lines = modelSelectionLines(state);
    expect(lines[0]).toBe("understand: anthropic:claude-sonnet-4-6 (default; $3.00 in, $15.00 out per million tokens)");
    expect(lines.some((line) => line.startsWith("plan check:") && line.includes("the same model as the step it checks"))).toBe(true);
    expect(lines.at(-1)).toContain("No run limit is held");
  });
});

describe("the model each step uses: the owner's setting", () => {
  it("a model set for the plan steps is used by both of its group and kept as pins in the company record; the others keep the default", async () => {
    const w = world();
    const done = await w.apply({ action: "set", stage: "plan", choice: { model: ref(GPT), thinkingLevel: "high" }, expectedRevision: 0 });
    expect(done).toEqual({ ok: true, revision: 1, lessSafe: [] });
    for (const name of ["understand", "plan"] as const) expect(await modelOf(w.stage(name))).toMatchObject({ model: GPT, thinkingLevel: "high", reason: "COMPANY_DEFAULT" });
    expect(await modelOf(w.stage("build"))).toMatchObject({ model: SONNET, thinkingLevel: null });
    // The row is the company record, version 2: its key, its rules and its pins (the person's, and the install defaults the migration kept).
    const item = await w.store.get(orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"));
    expect(item).toMatchObject({
      pk: `ORG#${ORG}#SETTINGS`, sk: "MODEL_SELECTION_POLICY", entityType: "MODEL_SELECTION_POLICY", orgId: ORG, version: 2, revision: 1, rankingVersion: "g3-v1", updatedBy: "local-owner",
      rules: { sources: "all", rovaraAi: "fallback", makersAllowed: "all", minimumTier: "small" },
      pins: {
        understand: { model: ref(GPT), thinkingLevel: "high", by: "local-owner" }, plan: { model: ref(GPT), thinkingLevel: "high", by: "local-owner" },
        build: { model: ref(SONNET), by: "migration", keptFromBefore: true }, pull_request: { model: ref(SONNET), by: "migration", keptFromBefore: true },
      },
    });
    expect(Object.keys(item!).sort()).toEqual(["entityType", "orgId", "pins", "pk", "rankingVersion", "revision", "rules", "sk", "updatedAt", "updatedBy", "version"]);
    expect(item!["reviewDefault"]).toBeUndefined();
    expect(await readModelSelectionPolicy(w.store, ORG)).toMatchObject({ revision: 1, stored: "v2" });
    // Audited in the same transaction.
    expect(w.events.map((event) => event.action)).toEqual(["model.policy.changed"]);
  });

  it("security review is its own job: a pin on it does not move code review, and the other way round; clearing a step goes back to the default", async () => {
    const w = world();
    expect((await w.apply({ action: "set", stage: "security_review", choice: { model: ref(GPT) }, expectedRevision: 0 })).ok).toBe(true);
    expect(await modelOf(w.stage("security_review"))).toMatchObject({ model: GPT });
    expect(await modelOf(w.stage("code_review"))).toMatchObject({ model: SONNET, sameModelAsChecked: true });
    expect((await w.apply({ action: "set", stage: "code_review", choice: { model: ref(GEMINI) }, expectedRevision: 1 })).ok).toBe(true);
    expect(await modelOf(w.stage("security_review"))).toMatchObject({ model: GPT });
    expect((await w.apply({ action: "clear", stage: "code_review", expectedRevision: 2 })).ok).toBe(true);
    expect(await modelOf(w.stage("code_review"))).toMatchObject({ model: SONNET, sameModelAsChecked: true });
    expect(await modelOf(w.stage("security_review"))).toMatchObject({ model: GPT });
    expect(Object.keys((await readModelSelectionPolicy(w.store, ORG)).stepOverrides).filter((stage) => stage.endsWith("review")).sort()).toEqual(["security_review"]);
  });

  it("a backup model is used when the first cannot be called, and the step says so", async () => {
    const w = world();
    expect((await w.apply({ action: "set", stage: "build", choice: { model: ref(GPT), fallbackModel: ref(OPUS) }, expectedRevision: 0 })).ok).toBe(true);
    expect(await modelOf(w.stage("build"))).toMatchObject({ model: GPT, reason: "COMPANY_DEFAULT" });
    w.state.down.add(w.key(GPT));
    const step = (await modelOf(w.stage("build")))!;
    expect(step.model).toEqual(OPUS);
    expect(step.fallback).toMatchObject({ stage: "build", used: "anthropic/claude-opus-4-6", wanted: "openai/gpt-5", reasonCode: "CONFIGURED_FALLBACK" });
    // With neither callable the owner's choice is not quietly replaced by another model: the step has none, and says why.
    w.state.down.add(w.key(OPUS));
    expect(await w.stage("build")).toMatchObject({ ok: false, code: "MODEL_NOT_VERIFIED" });
  });

  it("a checking step set to a different company's model, or to be different from the step it checks, is held to it", async () => {
    const w = world();
    expect((await w.apply({ action: "set", stage: "plan_check", choice: { differentFrom: { stage: "plan", level: "vendor" } }, expectedRevision: 0 })).ok).toBe(true);
    const checked = (await modelOf(w.stage("plan_check")))!;
    expect(checked.model.provider).not.toBe("anthropic");
    expect(checked).toMatchObject({ sameModelAsChecked: false });
    // The model the plan ran on is told, and the check differs from it.
    expect((await modelOf(w.stage("plan_check", GPT)))!.model.provider).not.toBe("openai");
  });

  it("a checking step nobody set runs on the install's model and says it is the same one: there is no different-company default (owner decision 2026-12-07)", async () => {
    const w = world();
    const step = (await modelOf(w.stage("plan_check")))!;
    expect(step).toMatchObject({ model: SONNET, reason: "INSTALL_MODEL", sameModelAsChecked: true });
    expect(step.pick).toBeUndefined();
    expect(ModelSelectionStateSchema.parse(await w.selection.state()).reviewDefault).toBe("install-model");
    // The pool the page offers still holds the strongest models the install can serve, up to its limit, strongest first.
    const state = ModelSelectionStateSchema.parse(await w.selection.state());
    expect(state.models.map((entry) => canonicalModelName(entry.model))).toEqual(expect.arrayContaining([GPT, GEMINI, OPUS].map((model) => canonicalModelName(model))));
  });
});

describe("the model each step uses: what a refused call teaches, and the price rule where a limit is held", () => {
  it("a model a call to which was refused is left out of a choice that carries a rule for a while, then comes back", async () => {
    const w = world();
    expect((await w.apply({ action: "set", stage: "plan_check", choice: { differentFrom: { stage: "plan", level: "vendor" } }, expectedRevision: 0 })).ok).toBe(true);
    const first = (await modelOf(w.stage("plan_check")))!;
    expect(first.model.provider).not.toBe("anthropic");
    await w.usable.markUnusable(first.model);
    const second = (await modelOf(w.stage("plan_check")))!;
    expect(canonicalModelName(second.model)).not.toBe(canonicalModelName(first.model));
    w.tick(31 * 60_000);
    expect(canonicalModelName((await modelOf(w.stage("plan_check")))!.model)).toBe(canonicalModelName(first.model));
  });

  it("a step's own earlier tries that the account refused leave their models out of its next choice; the one model of a laptop, once refused, leaves nothing", async () => {
    const w = world();
    expect((await w.apply({ action: "set", stage: "plan_check", choice: { differentFrom: { stage: "plan", level: "vendor" } }, expectedRevision: 0 })).ok).toBe(true);
    const first = (await modelOf(w.stage("plan_check")))!;
    const retried = await w.selection.choose({ stage: "plan_check", denied: [first.model] });
    expect(retried.ok).toBe(true);
    const second = (retried as { step: { model: ModelIdentifier } }).step.model;
    expect(canonicalModelName(second)).not.toBe(canonicalModelName(first.model));
    // Every other company's model refused: no model fits the rule, and none that failed is chosen again (the planner's own is never taken back).
    const others = [GPT, GEMINI, first.model, second];
    expect((await w.selection.choose({ stage: "plan_check", denied: others })).ok).toBe(false);
    // A model the owner set explicitly that already failed is not chosen again either: the step has no model.
    expect((await w.apply({ action: "set", stage: "plan_check", choice: { model: ref(GPT) }, expectedRevision: 1 })).ok).toBe(true);
    expect((await w.selection.choose({ stage: "plan_check", denied: [GPT] })).ok).toBe(false);
    // On a laptop's default (the install's one model for every step) a refused model leaves nothing to try, and the words are never a model failure's.
    const laptop = world();
    expect(await modelOf(laptop.stage("plan_check"))).toMatchObject({ model: SONNET, reason: "INSTALL_MODEL" });
    const none = await laptop.selection.choose({ stage: "plan_check", denied: [SONNET] });
    expect(none).toMatchObject({ ok: false, code: "NO_VERIFIED_CANDIDATE" });
    expect((none as { words: string }).words).not.toMatch(/the model call failed|is not available on this install/u);
  });

  it("learns a model from a failed step only when the failure says the model cannot be used", async () => {
    const w = world();
    const refusedCall = { model: GPT };
    expect(modelsNotEnabled(refusedCall, "FAILED", "the model call failed: key-rejected ModelNotEnabled HTTP 403", undefined)).toEqual([GPT]);
    expect(modelsNotEnabled(refusedCall, "FAILED", "the model call failed: key-rejected attempt 1", undefined)).toEqual([]);
    expect(modelsNotEnabled(refusedCall, "SUCCEEDED", "the model call failed: key-rejected ModelNotEnabled", undefined)).toEqual([]);
    expect(modelsNotEnabled({ model: undefined }, "FAILED", "the model call failed: key-rejected ModelNotEnabled", undefined)).toEqual([]);
    await learnModelNotEnabled(w.usable, refusedCall, "FAILED", "the model call failed: key-rejected attempt 1", undefined);
    expect([...(await w.usable.unusable())]).toEqual([]);
    await learnModelNotEnabled(w.usable, refusedCall, "FAILED", "the model call failed: key-rejected ModelNotEnabled HTTP 403", undefined);
    expect([...(await w.usable.unusable())]).toEqual([canonicalModelName(GPT)]);
    // The record is one row under the hosted layout's key, and a mark from the future never counts.
    expect(Object.keys((await w.store.get(MODEL_USABILITY_KEY))!).filter((name) => name.startsWith("failed#"))).toEqual([`failed#${canonicalModelName(GPT)}`]);
    await w.store.update({ key: MODEL_USABILITY_KEY, ops: [{ op: "set", path: ["failed#claude-opus-4-6"], value: 10_000_000_000_000 }] });
    expect([...(await w.usable.unusable())]).toEqual([canonicalModelName(GPT)]);
    expect(withoutUnusable([GPT, SONNET], new Set([canonicalModelName(GPT)]))).toEqual([SONNET]);
    // Never narrowed to nothing.
    expect(withoutUnusable([GPT], new Set([canonicalModelName(GPT)]))).toEqual([GPT]);
  });
});

const gatewayWith = (prices: ModelProviderAdapter["prices"]): ModelProviderAdapter => ({
  kind: "company-gateway", name: "Gateway", address: "https://models.example.test/v1", signIn: { kind: "bearer-key" },
  formats: [{ format: "openai-completions", capabilities: { forcedToolChoice: true, parallelToolCalls: true, reasoning: "none", reasoningReturned: false, promptCaching: false, streamUsage: true } }],
  ...(prices === undefined ? {} : { prices }),
});

describe("the model each step uses: prices in another currency, and what a missing setting reads as", () => {
  it("a model priced in another currency is no price to a dollar cap: it is not offered under a limit and cannot be set, and without a limit it runs", async () => {
    const euro = gatewayWith({ currency: "EUR", models: { "house-model": { inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 2_000_000 } } });
    const capped = world({ install: UNPRICED, servable: [UNPRICED, OPUS], cap: true, providers: [euro] });
    const refused = await capped.stage("build");
    expect(refused).toMatchObject({ ok: false });
    expect((refused as { words: string }).words).toContain("company-gateway/house-model has no price");
    expect(await capped.apply({ action: "set", stage: "build", choice: { model: ref(UNPRICED) }, expectedRevision: 0 })).toMatchObject({ ok: false, code: "model_unavailable" });
    expect(ModelSelectionStateSchema.parse(await capped.selection.state()).models.find((entry) => entry.model.modelId === "house-model")).toMatchObject({ priced: false });
    expect((await modelOf(world({ install: UNPRICED, servable: [UNPRICED], providers: [euro] }).stage("build")))?.model).toEqual(UNPRICED);
    // In dollars the same table is a price.
    const dollars = gatewayWith({ currency: "USD", models: { "house-model": { inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 2_000_000 } } });
    expect((await modelOf(world({ install: UNPRICED, servable: [UNPRICED], cap: true, providers: [dollars] }).stage("build")))?.model).toEqual(UNPRICED);
  });

});

describe("the model each step uses: the owner's change", () => {
  it("is refused outside a page opened lately, against an old revision, or for something the setting does not offer", async () => {
    const w = world();
    expect(await w.apply({ action: "set", stage: "plan", choice: { model: ref(GPT) }, expectedRevision: 0 }, false)).toMatchObject({ ok: false, code: "reauth_required" });
    expect(await w.apply({ action: "set", stage: "plan", choice: { model: ref(GPT) }, expectedRevision: 3 })).toMatchObject({ ok: false, code: "stale" });
    expect(await w.apply({ action: "set", stage: "nonsense", choice: {}, expectedRevision: 0 })).toMatchObject({ ok: false, code: "invalid" });
    // A choice that sets nothing is not a setting (clearing a step is its own action).
    expect(await w.apply({ action: "set", stage: "plan", choice: {}, expectedRevision: 0 })).toMatchObject({ ok: false, code: "invalid" });
    expect(await w.apply({ action: "set", stage: "plan", choice: { differentFrom: { stage: "plan", level: "model" } }, expectedRevision: 0 })).toMatchObject({ ok: false, code: "invalid" });
    expect(await w.apply({ action: "set", stage: "plan", choice: { model: { provider: "nowhere", modelId: "ghost" } }, expectedRevision: 0 })).toMatchObject({ ok: false, code: "model_unavailable" });
    expect(await readModelSelectionPolicy(w.store, ORG)).toMatchObject({ revision: 0 });
    expect(w.events).toEqual([]);
    // A change made against the revision it read goes through once; the same page sent again is stale, not a second write.
    expect((await w.apply({ action: "set", stage: "plan", choice: { model: ref(GPT) }, expectedRevision: 0 })).ok).toBe(true);
    expect(await w.apply({ action: "set", stage: "plan", choice: { model: ref(GPT) }, expectedRevision: 0 })).toMatchObject({ ok: false, code: "stale" });
  });

  it("two changes made against the same revision at once: one is made, the other is told the setting moved, and nothing is lost", async () => {
    const w = world();
    const [first, second] = await Promise.all([
      w.apply({ action: "set", stage: "plan", choice: { model: ref(GPT) }, expectedRevision: 0 }),
      w.apply({ action: "set", stage: "build", choice: { model: ref(OPUS) }, expectedRevision: 0 }),
    ]);
    expect([first.ok, second.ok].sort()).toEqual([false, true]);
    expect([first, second].find((result) => !result.ok)).toMatchObject({ code: "stale" });
    // Exactly one of the two settings is there (the other was not written over it).
    const saved = await readModelSelectionPolicy(w.store, ORG);
    expect(saved).toMatchObject({ revision: 1 });
    const people = Object.entries(saved.pins).filter(([, pin]) => pin?.keptFromBefore !== true).map(([stage]) => stage).sort();
    expect(people.join() === "plan,understand" || people.join() === "build").toBe(true);
  });

  it("a checking step cannot be set to the model of the step it checks", async () => {
    const w = world();
    await w.apply({ action: "set", stage: "build", choice: { model: ref(OPUS) }, expectedRevision: 0 });
    const refused = await w.apply({ action: "set", stage: "code_review", choice: { model: ref(OPUS) }, expectedRevision: 1 });
    expect(refused).toMatchObject({ ok: false, code: "same_model" });
    // Another model of the same maker is another model; the company is a different rule (differentFrom).
    expect((await w.apply({ action: "set", stage: "code_review", choice: { model: ref(GPT) }, expectedRevision: 1 })).ok).toBe(true);
  });

  it("a weaker model for a check that had none set is said to be less safe, and needs the approval rules", async () => {
    const w = world();
    const weaker = await w.apply({ action: "set", stage: "plan_check", choice: { model: ref(HAIKU) }, expectedRevision: 0 });
    expect(weaker).toMatchObject({ ok: true, lessSafe: ["Moves the company plan_check default to a weaker model"] });
    // Rules that need another person stop it.
    const strict = world({ approvers: { async requirement() { return { methods: ["local-session"], minApprovers: 2, selfApprovalAllowed: false }; }, async verify() { return { approved: false, reason: "no" }; } } });
    expect(await strict.apply({ action: "set", stage: "plan_check", choice: { model: ref(HAIKU) }, expectedRevision: 0 })).toMatchObject({ ok: false, code: "second_person_required" });
  });

  it("a less-safe change (a weaker model for a check) needs the approval rules to let the owner approve it, and says what is less safe", async () => {
    const w = world();
    await w.apply({ action: "set", stage: "plan_check", choice: { model: ref(OPUS) }, expectedRevision: 0 });
    const weaker = await w.apply({ action: "set", stage: "plan_check", choice: { model: ref(HAIKU) }, expectedRevision: 1 });
    expect(weaker).toMatchObject({ ok: true, revision: 2 });
    expect((weaker as { lessSafe: string[] }).lessSafe).toEqual(["Moves the company plan_check default to a weaker model"]);
    expect(w.events.at(-1)?.details).toMatchObject({ lessSafe: 1, revision: 2 });
    // Rules that need a different person cannot be met on a laptop: the change is not made.
    const strict = world({ approvers: { async requirement() { return { methods: ["local-session"], minApprovers: 2, selfApprovalAllowed: false }; }, async verify() { return { approved: false, reason: "no" }; } } });
    await strict.apply({ action: "set", stage: "plan_check", choice: { model: ref(OPUS) }, expectedRevision: 0 });
    expect(await strict.apply({ action: "set", stage: "plan_check", choice: { model: ref(HAIKU) }, expectedRevision: 1 })).toMatchObject({ ok: false, code: "second_person_required" });
    expect(await readModelSelectionPolicy(strict.store, ORG)).toMatchObject({ revision: 1, stepOverrides: { plan_check: { model: ref(OPUS) } } });
    // A rule that cannot be read is not an approval.
    const broken = world({ approvers: { async requirement() { throw new Error("down"); }, async verify() { return { approved: false, reason: "no" }; } } });
    await broken.apply({ action: "set", stage: "plan_check", choice: { model: ref(OPUS) }, expectedRevision: 0 });
    expect(await broken.apply({ action: "set", stage: "plan_check", choice: { model: ref(HAIKU) }, expectedRevision: 1 })).toMatchObject({ ok: false, code: "approval_unavailable" });
  });

  it("binds a less-safe change (more of Rovara's AI) into the approval digest", async () => {
    let captured: unknown;
    const w = world({ onOwnKey: true, approvers: {
      async requirement(request) { captured = request; return { methods: ["local-session"], minApprovers: 1, selfApprovalAllowed: true }; },
      async verify() { return { approved: false, reason: "unused" }; },
    } });
    const draft = (revision: number, rovaraAi: "never" | "fallback") => ({ expectedRevision: revision, rules: { sources: "all", rovaraAi, makersAllowed: "all", minimumTier: "small" }, pins: { build: { model: ref(GPT) } } });
    // The first write migrates an own-key company to "never"; a change back to "fallback" is the less-safe one.
    expect(await w.selection.save(owner, draft(0, "never"), { fresh: true })).toMatchObject({ ok: true, lessSafe: [] });
    const saved = await w.selection.save(owner, draft(1, "fallback"), { fresh: true });
    expect(saved).toMatchObject({ ok: true, lessSafe: ["Lets a job your own key cannot do run on Rovara's AI"] });
    const rules = { sources: "all", rovaraAi: "fallback", makersAllowed: "all", minimumTier: "small" };
    // The draft is a merge: the pins the first write kept from before stay in the record the change is bound to.
    const overrides = pinsToOverrides((await readModelSelectionPolicy(w.store, ORG)).pins);
    expect(overrides.build).toEqual({ model: ref(GPT), locked: false });
    const digest = createHash("sha256").update(JSON.stringify(["model-selection", 1, overrides, rules])).digest("hex");
    expect(captured).toMatchObject({ requestId: `model-selection:${digest.slice(0, 32)}`, artifactDigest: digest, companyId: ORG });
  });

  it("a row the hosted product wrote (no review default, a lock) is read, and a row that cannot be read is an error, never the default", async () => {
    const w = world();
    await w.store.put({ item: {
      ...orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"), entityType: "MODEL_SELECTION_POLICY", orgId: ORG, version: 1, revision: 4, rankingVersion: "g3-v1",
      stepOverrides: { build: { model: ref(OPUS), thinkingLevel: "low", locked: true } }, updatedAt: "2026-11-10T00:00:00.000Z", updatedBy: "someone",
    } });
    const step = (await modelOf(w.stage("build")))!;
    expect(step).toMatchObject({ model: OPUS, thinkingLevel: "low", reason: "COMPANY_LOCK" });
    await w.store.put({ item: { ...orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"), entityType: "MODEL_SELECTION_POLICY", orgId: ORG, version: 7, revision: -1 } });
    await expect(readModelSelectionPolicy(w.store, ORG)).rejects.toThrow("could not be read");
    expect(await w.stage("build")).toMatchObject({ ok: false, code: "MODEL_STALE" });
    expect(await w.apply({ action: "clear", stage: "build", expectedRevision: 0 })).toMatchObject({ ok: false, code: "settings_unreadable" });
  });
});

const RULES = { sources: "all", rovaraAi: "fallback", makersAllowed: "all", minimumTier: "small" } as const;
const draft = (expectedRevision: number, pins: Record<string, unknown>, rules: Record<string, unknown> = RULES) => ({ expectedRevision, rules, pins });
/** Only GPT is rated "notes only" for checking jobs; every other model is "full". */
const NOTES_ONLY_GPT: ModelRatingsReader = { ratingFor: (model) => (model.modelId === GPT.modelId ? "notes only" : "full") };
const admin: Principal = { ...owner, roles: ["admin"] };

describe("the company record: the migration of 2.4 (run on the first write, never again)", () => {
  /** A company that saved a step in the hosted version 1 shape, by someone. */
  const seedV1 = (w: ReturnType<typeof world>) => w.store.put({ item: {
    ...orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"), entityType: "MODEL_SELECTION_POLICY", orgId: ORG, version: 1, revision: 4, rankingVersion: "g3-v1",
    stepOverrides: { plan: { model: ref(GPT), locked: false } }, updatedAt: "2026-11-01T00:00:00.000Z", updatedBy: "p".repeat(64),
  } });

  it("a step a person saved becomes a pin by that person, and stays theirs through the first Save", async () => {
    const w = world();
    await seedV1(w);
    const read = await readModelSelectionPolicy(w.store, ORG);
    expect(read).toMatchObject({ stored: "v1", revision: 4, pins: { plan: { model: ref(GPT), by: "p".repeat(64), at: "2026-11-01T00:00:00.000Z" } } });
    expect((await w.apply({ action: "set", stage: "build", choice: { model: ref(OPUS) }, expectedRevision: 4 })).ok).toBe(true);
    const saved = await readModelSelectionPolicy(w.store, ORG);
    expect(saved).toMatchObject({ stored: "v2", revision: 5, pins: { plan: { model: ref(GPT), by: "p".repeat(64) }, build: { model: ref(OPUS), by: "local-owner" } } });
    expect(saved.pins.plan?.keptFromBefore).toBeUndefined();
  });

  it("a job on the install default becomes keptFromBefore on the model it runs today, written by the migration and not by a person", async () => {
    const w = world();
    expect((await w.apply({ action: "set", stage: "plan", choice: { model: ref(GPT) }, expectedRevision: 0 })).ok).toBe(true);
    const { pins } = await readModelSelectionPolicy(w.store, ORG);
    for (const stage of ["build", "pull_request"] as const) expect(pins[stage]).toMatchObject({ model: ref(SONNET), by: "migration", keptFromBefore: true });
    // The job runs on the same model as before, and a checking job nobody set is not pinned (it keeps being picked).
    expect(await modelOf(w.stage("build"))).toMatchObject({ model: SONNET });
    expect(pins.code_review).toBeUndefined();
    expect(pins.security_review).toBeUndefined();
  });

  it("a company on its own key starts on rovaraAi never; any other starts on fallback", async () => {
    const own = world({ onOwnKey: true });
    expect((await own.apply({ action: "set", stage: "plan", choice: { model: ref(GPT) }, expectedRevision: 0 })).ok).toBe(true);
    expect((await readModelSelectionPolicy(own.store, ORG)).rules).toEqual({ ...RULES, rovaraAi: "never" });
    const hosted = world({ onOwnKey: false });
    expect((await hosted.apply({ action: "set", stage: "plan", choice: { model: ref(GPT) }, expectedRevision: 0 })).ok).toBe(true);
    expect((await hosted.store.get(orgSettingsKey(ORG, "MODEL_SELECTION_POLICY")))!["rules"]).toEqual(RULES);
  });

  it("running it twice changes nothing", async () => {
    const w = world({ onOwnKey: true });
    await seedV1(w);
    const first = await w.selection.save(owner, draft(4, { plan: { model: ref(OPUS) } }, { ...RULES, rovaraAi: "never" }), { fresh: true });
    expect(first).toMatchObject({ ok: true, revision: 5 });
    const row = await w.store.get(orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"));
    // The pure step: a record that is already version 2 comes back as it is.
    const policy = await readModelSelectionPolicy(w.store, ORG);
    expect(migrateRecord(policy, { installDefault: { build: SONNET }, onOwnKey: false }, "2026-12-06T00:00:00.000Z")).toEqual({ rules: policy.rules, pins: policy.pins, kept: [] });
    // And a Save that asks for the record as it is writes nothing: the revision, the row and the audit trail stay.
    const events = w.events.length;
    expect(await w.selection.save(owner, draft(5, Object.fromEntries(Object.entries(policy.pins).map(([stage, pin]) => [stage, { model: pin.model }])), policy.rules), { fresh: true })).toMatchObject({ ok: true, revision: 5, changes: [] });
    expect(await w.store.get(orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"))).toEqual(row);
    expect(w.events).toHaveLength(events);
  });
});

describe("the company record: Preview and Save", () => {
  it("a stale Save is refused, and nothing is written", async () => {
    const w = world();
    expect(await w.selection.save(owner, draft(0, { plan: { model: ref(GPT) } }), { fresh: true })).toMatchObject({ ok: true, revision: 1 });
    const before = await w.store.get(orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"));
    const stale = await w.selection.save(owner, draft(0, { plan: { model: ref(OPUS) } }), { fresh: true });
    expect(stale).toMatchObject({ ok: false, code: "stale" });
    expect(await w.store.get(orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"))).toEqual(before);
    expect(w.events).toHaveLength(1);
  });

  it("a pin on security review does not move code review (and Save says so in its effects)", async () => {
    const w = world();
    const saved = await w.selection.save(owner, draft(0, { security_review: { model: ref(GPT) } }), { fresh: true });
    expect(saved).toMatchObject({ ok: true });
    const pins = (await readModelSelectionPolicy(w.store, ORG)).pins;
    expect(pins.security_review).toMatchObject({ model: ref(GPT), by: "local-owner" });
    expect(pins.code_review).toBeUndefined();
    const change = (saved as { changes: Array<{ what: string; effects: string[] }> }).changes.find((entry) => entry.what === "Security review");
    expect(change?.effects).toContain("Code review is not changed.");
    expect(await modelOf(w.stage("code_review"))).not.toMatchObject({ model: GPT });
  });

  it("an accept needs an owner, and records who and when; without rating data there is nothing to accept", async () => {
    const w = world({ ratings: NOTES_ONLY_GPT });
    const asked = draft(0, { code_review: { model: ref(GPT), accept: true } });
    expect(await w.selection.save(admin, asked, { fresh: true })).toMatchObject({ ok: false, code: "accept_needs_owner" });
    expect(await w.store.get(orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"))).toBeUndefined();
    const done = await w.selection.save(owner, asked, { fresh: true });
    expect(done).toMatchObject({ ok: true });
    expect((await readModelSelectionPolicy(w.store, ORG)).pins.code_review).toMatchObject({ model: ref(GPT), accept: { by: "local-owner", wordsVersion: 1 } });
    // A model rated for the job needs no accept, and an install with no rating data refuses to take one.
    expect(await w.selection.save(owner, draft(1, { code_review: { model: ref(OPUS), accept: true } }), { fresh: true })).toMatchObject({ ok: false, code: "invalid" });
    expect(await world().selection.save(owner, asked, { fresh: true })).toMatchObject({ ok: false, code: "invalid" });
  });

  it("a model below the bar with no accept is said to give notes only, and cannot block", async () => {
    const w = world({ ratings: NOTES_ONLY_GPT });
    const shown = await w.selection.preview(draft(0, { code_review: { model: ref(GPT) } }));
    expect(shown).toMatchObject({ ok: true });
    const effects = (shown as { preview: { changes: Array<{ what: string; effects: string[] }> } }).preview.changes.find((entry) => entry.what === "Code review")!.effects;
    expect(effects.some((line) => line.includes("notes only and cannot block"))).toBe(true);
  });

  it("Preview and Save agree: the same revision, the same before and after, the same words", async () => {
    const w = world({ ratings: NOTES_ONLY_GPT });
    const asked = draft(0, { plan: { model: ref(OPUS), thinkingLevel: "high" }, code_review: { model: ref(GPT), accept: true } }, { ...RULES, minimumTier: "standard" });
    const shown = await w.selection.preview(asked, owner);
    // A reader with no say sees an accept refused, as a Save by a non-owner would.
    expect(await w.selection.preview(asked)).toMatchObject({ ok: false, code: "accept_needs_owner" });
    expect(shown).toMatchObject({ ok: true });
    // Preview changes nothing.
    expect(await w.store.get(orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"))).toBeUndefined();
    expect(w.events).toHaveLength(0);
    const saved = await w.selection.save(owner, asked, { fresh: true });
    expect(saved).toMatchObject({ ok: true });
    if (!shown.ok || !saved.ok) throw new Error("both succeed");
    expect(saved.changes).toEqual(shown.preview.changes);
    expect(saved.lessSafe).toEqual(shown.lessSafe);
    expect(saved.revision).toBe(shown.preview.after.revision);
    const record = await readModelSelectionPolicy(w.store, ORG);
    expect(record.rules).toEqual(shown.preview.after.rules);
    expect(JSON.parse(JSON.stringify(record.pins))).toMatchObject(JSON.parse(JSON.stringify(shown.preview.after.pins)));
    // The audit event holds before and after, and the same words.
    expect(w.events).toHaveLength(1);
    expect(w.events[0]).toMatchObject({ action: "model.policy.changed" });
  });

  it("the audit event of a Save records the revision, what it was, what it became and every accept", async () => {
    const w = world({ ratings: NOTES_ONLY_GPT });
    await w.selection.save(owner, draft(0, { code_review: { model: ref(GPT), accept: true } }), { fresh: true });
    const details = JSON.stringify(w.events[0]);
    expect(details).toContain("before");
    expect(details).toContain("after");
    expect(details).toContain("accepts");
  });
});

// ---- Final review (Opus): unknown own key, the merge, the read, nothing written by a read, one record from concurrent first Saves, the old row with no updatedAt ----
describe("the company record: what the final review fixed", () => {
  it("a company whose own key is NOT KNOWN (the host cannot say, or the seam fails) starts on rovaraAi never; only a company known to run on Rovara's AI starts on fallback", async () => {
    for (const onOwnKey of ["unknown", "throws", true] as const) {
      const w = world({ onOwnKey });
      expect((await w.apply({ action: "set", stage: "plan", choice: { model: ref(GPT) }, expectedRevision: 0 })).ok, String(onOwnKey)).toBe(true);
      expect((await readModelSelectionPolicy(w.store, ORG)).rules.rovaraAi, String(onOwnKey)).toBe("never");
    }
    const known = world({ onOwnKey: false });
    expect((await known.apply({ action: "set", stage: "plan", choice: { model: ref(GPT) }, expectedRevision: 0 })).ok).toBe(true);
    expect((await readModelSelectionPolicy(known.store, ORG)).rules.rovaraAi).toBe("fallback");
    // The pure rule says the same, and "fallback" then needs the owner's explicit, less-safe change.
    expect(migrateRecord({ stored: "none", rules: RULES, pins: {} }, { installDefault: {}, onOwnKey: "unknown" }, "2026-12-06T00:00:00.000Z").rules.rovaraAi).toBe("never");
    const own = world({ onOwnKey: "unknown" });
    expect((await own.selection.save(owner, { expectedRevision: 0, pins: { plan: { model: ref(GPT) } } }, { fresh: true })).ok).toBe(true);
    const back = await own.selection.preview({ expectedRevision: 1, rules: RULES, pins: {} }, owner);
    expect(back).toMatchObject({ ok: true, lessSafe: ["Lets a job your own key cannot do run on Rovara's AI"] });
  });

  it("a Save is a merge: a job the draft does not name keeps its pin (kept from before included), null is the explicit reset, and no rules keeps the rules", async () => {
    const w = world({ onOwnKey: true });
    // The first write: plan pinned by the person; build and pull_request kept from before; rules on never.
    expect(await w.selection.save(owner, { expectedRevision: 0, pins: { plan: { model: ref(GPT) } } }, { fresh: true })).toMatchObject({ ok: true, revision: 1 });
    const first = await readModelSelectionPolicy(w.store, ORG);
    expect(first.pins.build).toMatchObject({ model: ref(SONNET), keptFromBefore: true, by: "migration" });
    // A draft that names only code review: every other pin, and the rules, stay exactly as they were.
    expect(await w.selection.save(owner, { expectedRevision: 1, pins: { code_review: { model: ref(OPUS) } } }, { fresh: true })).toMatchObject({ ok: true, revision: 2 });
    const second = await readModelSelectionPolicy(w.store, ORG);
    for (const stage of ["understand", "plan", "build", "pull_request"] as const) expect(second.pins[stage], stage).toEqual(first.pins[stage]);
    expect(second.pins.code_review).toMatchObject({ model: ref(OPUS), by: owner.personId });
    expect(second.rules).toEqual(first.rules);
    // Only an explicit null clears a pin (here the kept one): Rovara picks that job again.
    expect(await w.selection.save(owner, { expectedRevision: 2, pins: { build: null } }, { fresh: true })).toMatchObject({ ok: true, revision: 3 });
    const third = await readModelSelectionPolicy(w.store, ORG);
    expect(third.pins.build).toBeUndefined();
    expect(third.pins.pull_request).toEqual(first.pins.pull_request);
    // A draft that names nothing changes nothing and writes nothing.
    const events = w.events.length;
    expect(await w.selection.save(owner, { expectedRevision: 3, pins: {} }, { fresh: true })).toMatchObject({ ok: true, revision: 3, changes: [] });
    expect(w.events).toHaveLength(events);
  });

  it("the record read and Preview never write: before the first Save they show what the migration would write, and the first write is the Save", async () => {
    const w = world({ onOwnKey: true });
    const read = await w.selection.record();
    expect(read).toMatchObject({ ok: true, current: { revision: 0, migratesOnSave: true, rules: { rovaraAi: "never" }, pins: { build: { model: ref(SONNET), keptFromBefore: true } } } });
    expect(await w.selection.preview({ expectedRevision: 0, pins: { plan: { model: ref(GPT) } } }, owner)).toMatchObject({ ok: true });
    await w.selection.state();
    expect(await w.store.get(orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"))).toBeUndefined();
    expect(w.events).toEqual([]);
    expect(await w.selection.save(owner, { expectedRevision: 0, pins: { plan: { model: ref(GPT) } } }, { fresh: true })).toMatchObject({ ok: true, revision: 1 });
    const after = await w.selection.record();
    expect(after).toMatchObject({ ok: true, current: { revision: 1, migratesOnSave: false, pins: { plan: { model: ref(GPT), by: owner.personId } } } });
    expect(after.ok && after.current.pins).toEqual((await readModelSelectionPolicy(w.store, ORG)).pins);
  });

  it("two first Saves at once make ONE record: one is written, the other is refused as stale", async () => {
    const w = world({ onOwnKey: true });
    const [a, b] = await Promise.all([
      w.selection.save(owner, { expectedRevision: 0, pins: { plan: { model: ref(GPT) } } }, { fresh: true }),
      w.selection.save(owner, { expectedRevision: 0, pins: { plan: { model: ref(OPUS) } } }, { fresh: true }),
    ]);
    expect([a, b].filter((result) => result.ok)).toHaveLength(1);
    expect([a, b].find((result) => !result.ok)).toMatchObject({ ok: false, code: "stale" });
    // The one row is the winner's (its audit row rode in the same transaction; the loser's never committed).
    const row = await readModelSelectionPolicy(w.store, ORG);
    expect(row.revision).toBe(1);
    expect(row.pins.plan?.model).toEqual(ref(a.ok ? GPT : OPUS));
  });

  it("the old engine-model row with no updatedAt is still folded and deleted by the first write (never a write refused forever); one changed since makes the write stale", async () => {
    const legacy = (extra: Record<string, unknown>) => ({ ...legacyEngineModelKey(ORG), entityType: "COMPANY_ENGINE_MODEL", orgId: ORG, version: 1, model: "claude-haiku-5-5", ...extra });
    const w = world();
    await w.store.put({ item: legacy({}) });
    expect((await readModelSelectionPolicy(w.store, ORG)).legacyEngine).toEqual({ model: "claude-haiku-5-5", at: new Date(0).toISOString() });
    expect(await w.selection.save(owner, { expectedRevision: 0, pins: { code_review: { model: ref(OPUS) } } }, { fresh: true })).toMatchObject({ ok: true, revision: 1 });
    expect(await w.store.get(legacyEngineModelKey(ORG))).toBeUndefined();
    expect((await readModelSelectionPolicy(w.store, ORG)).pins.build).toMatchObject({ model: agentModelIdentity("claude-haiku-5-5"), via: "engine-model" });
    // The condition itself: absent stamp is attribute_not_exists, a stamp is equality.
    expect(policyWrite({ orgId: ORG, seenRevision: 0, rules: RULES, pins: {}, by: "x", at: "2026-12-06T00:00:00.000Z", legacyEngine: {} })[1]).toMatchObject({ kind: "delete", condition: when.notExists("updatedAt") });
    expect(policyWrite({ orgId: ORG, seenRevision: 0, rules: RULES, pins: {}, by: "x", at: "2026-12-06T00:00:00.000Z", legacyEngine: { stamp: "2026-11-01T00:00:00.000Z" } })[1]).toMatchObject({ kind: "delete", condition: when.eq("updatedAt", "2026-11-01T00:00:00.000Z") });
    // A row that gained an updatedAt after it was read is not the row that was read: the whole write is refused and nothing moves.
    const raced = world();
    await raced.store.put({ item: legacy({}) });
    const store = raced.store;
    const transact = store.transact.bind(store);
    store.transact = async (items) => { await store.put({ item: legacy({ updatedAt: "2026-12-06T00:00:00.000Z" }) }); return transact(items); };
    expect(await raced.selection.save(owner, { expectedRevision: 0, pins: { code_review: { model: ref(OPUS) } } }, { fresh: true })).toMatchObject({ ok: false, code: "stale" });
    expect(await store.get(orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"))).toBeUndefined();
  });
});

describe("who decided a step's model: a company pin, and a person's change for one task (model system slice 4)", () => {
  const AT = "2026-12-07T09:00:00.000Z";
  const change = (job: "plan" | "build" | "plan_check" | "code_review" | "security_review", model: ModelIdentifier) => ({ mode: "one_job" as const, job, model: { provider: model.provider, modelId: model.modelId }, by: "Priya", at: AT });

  it("a step nobody set has no record; a company pin is recorded in its own words, on the choice and on the state the pages read", async () => {
    const w = world();
    expect((await modelOf(w.stage("build")))!.pick).toBeUndefined();
    expect((await w.apply({ action: "set", stage: "code_review", choice: { model: ref(GPT) }, expectedRevision: 0 })).ok).toBe(true);
    const pinned = (await modelOf(w.stage("code_review", SONNET)))!;
    expect(pinned).toMatchObject({ model: GPT, reason: "COMPANY_DEFAULT", pick: { job: "code_review", rule: "PINNED", by: "pin", who: { by: "local-owner" } } });
    expect(pickLine(pinned.pick!)).toMatch(/^Code review: .+ \(pinned by local-owner on \d{4}-\d{2}-\d{2}\)$/u);
    const shown = ModelSelectionStateSchema.parse(await w.selection.state()).steps.find((step) => step.stage === "code_review")!;
    expect(shown.effective?.pick).toMatchObject({ rule: "PINNED" });
    // The first Save writes the install's model down for every job nobody set: those read "kept from your earlier settings", and a step before any Save has no record (above).
    expect(ModelSelectionStateSchema.parse(await w.selection.state()).steps.find((step) => step.stage === "build")!.effective?.pick).toMatchObject({ rule: "KEPT_FROM_BEFORE" });
  });

  it("a person's change for the task names the model of one job: it runs there, is recorded as the person's, and is above a company pin for this task only", async () => {
    const w = world();
    expect((await w.apply({ action: "set", stage: "build", choice: { model: ref(GPT) }, expectedRevision: 0 })).ok).toBe(true);
    const changed = await w.selection.choose({ stage: "build", change: change("build", OPUS) });
    expect(changed.ok && changed.step).toMatchObject({ model: OPUS, reason: "COMPANY_DEFAULT", thinkingLevel: null, pick: { job: "build", rule: "CHANGED_FOR_TASK", by: "task_override", who: { by: "Priya", at: AT } } });
    expect(changed.ok && pickLine(changed.step.pick!)).toMatch(/\(changed for this task by Priya\)$/u);
    // Another task (no change) still runs on the company's pin, and a change for another job does not move this one.
    expect((await modelOf(w.stage("build")))).toMatchObject({ model: GPT, pick: { rule: "PINNED" } });
    expect((await w.selection.choose({ stage: "build", change: change("code_review", OPUS) }))).toMatchObject({ ok: true, step: { model: GPT, pick: { rule: "PINNED" } } });
    // The job named is the step's job: plan covers the understand and plan steps, build covers the pull request step.
    for (const stage of ["understand", "plan"] as const) expect((await w.selection.choose({ stage, change: change("plan", HAIKU) }))).toMatchObject({ ok: true, step: { model: HAIKU, pick: { job: "plan", rule: "CHANGED_FOR_TASK" } } });
    expect((await w.selection.choose({ stage: "pull_request", change: change("build", OPUS) }))).toMatchObject({ ok: true, step: { model: OPUS } });
  });

  it("a change for a step nobody pinned runs the change; a checking step is told the model it checks as changed; a model the install cannot serve stops the step with the reason, never a quiet swap", async () => {
    const w = world();
    const review = await w.selection.choose({ stage: "code_review", change: change("code_review", GPT) });
    expect(review.ok && review.step).toMatchObject({ model: GPT, sameModelAsChecked: false, pick: { rule: "CHANGED_FOR_TASK" } });
    // The review of a build that a person moved to Opus is told it checks Opus.
    const checks = await w.selection.choose({ stage: "code_review", change: change("build", OPUS) });
    expect(checks.ok && checks.step).toMatchObject({ model: SONNET, sameModelAsChecked: false });
    // A model the install cannot serve (not offered) is not run.
    expect(await w.selection.choose({ stage: "build", change: change("build", m("fakeco", "not-offered-1")) })).toMatchObject({ ok: false, code: "model_not_offered", words: TASK_CHANGE_NOT_OFFERED });
    await w.usable.markUnusable(GEMINI);
    // What the account recently refused does not override what a person chose, as for a pin: the change still runs there (the step's own refused tries are left out by `denied`).
    const refused = await w.selection.choose({ stage: "build", change: change("build", GEMINI) });
    expect(refused.ok && refused.step).toMatchObject({ model: GEMINI, pick: { rule: "CHANGED_FOR_TASK" } });
    expect((await w.selection.choose({ stage: "build", change: change("build", GEMINI), denied: [GEMINI] })).ok).toBe(false);
  });

  it("a company lock beats a person's change for the task: the locked model runs, not the person's", async () => {
    const w = world();
    await w.store.put({ item: {
      ...orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"), entityType: "MODEL_SELECTION_POLICY", orgId: ORG, version: 1, revision: 4, rankingVersion: "g3-v1",
      stepOverrides: { build: { model: ref(SONNET), thinkingLevel: "low", locked: true } }, updatedAt: "2026-11-10T00:00:00.000Z", updatedBy: "someone",
    } });
    const locked = await w.selection.choose({ stage: "build", change: change("build", OPUS) });
    expect(locked).toMatchObject({ ok: true, step: { model: SONNET, reason: "COMPANY_LOCK" } });
    expect(locked.ok && locked.step.pick?.rule).not.toBe("CHANGED_FOR_TASK");
  });

  it("a person's change never goes past the company's makers rule: a model of a maker the company does not allow is refused with the reason, never run or swapped", async () => {
    const w = world();
    expect(await w.selection.save(owner, draft(0, { code_review: { model: ref(OPUS) } }, { ...RULES, makersAllowed: ["anthropic"] }), { fresh: true })).toMatchObject({ ok: true });
    expect(await w.selection.choose({ stage: "code_review", change: change("code_review", HAIKU) })).toMatchObject({ ok: true, step: { model: HAIKU, pick: { rule: "CHANGED_FOR_TASK" } } });
    expect(await w.selection.choose({ stage: "code_review", change: change("code_review", GPT) })).toEqual({ ok: false, code: "maker_not_allowed", words: TASK_CHANGE_MAKER_NOT_ALLOWED });
    expect(await w.selection.choose({ stage: "build", change: change("build", GEMINI) })).toMatchObject({ ok: false, words: TASK_CHANGE_MAKER_NOT_ALLOWED });
  });
});
