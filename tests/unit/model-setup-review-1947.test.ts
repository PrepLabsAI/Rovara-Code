// Regression tests for the C-SETUP review (PR 1947): Haiku is never the default Strong, the dispatcher never falls back to the install default under a saved setup, a step-up never moves a Customize pin.
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, agentModelIdentity, callMicrosOf, proposeSlots, type ModelRules, type OrgId, type SlotCandidate } from "@agentx/contracts";
import { makerReference } from "../../packages/broker/src/core-host/maker-reference.js";
import { createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { dispatcherStoredAgentModelChoice } from "../../packages/broker/src/core-host/stored-agent-model-choice.js";
import { policyWrite } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { hostedPreviewContext } from "../../packages/broker/src/core-host/start-estimates.js";
import { nextCallReaderOver } from "../../packages/broker/src/core-host/next-call-bound.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { MINI, SOL, TERRA, ref, world } from "../support/model-setup-world.js";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");
const reference = makerReference();
const reach = (names: string[]): SlotCandidate[] => names.map((name) => reference.find((entry) => entry.model.modelId === name)!).map((entry) => ({ ...entry }));
const ids = (result: ReturnType<typeof proposeSlots>) => (result === undefined ? undefined : { strong: result.slots.strong.modelId, fast: result.slots.fast.modelId, oneModel: result.oneModel });

describe("proposal: Haiku is never the default Strong (owner 10:25 ET)", () => {
  it("every reference row is priced, and the call prices keep the doc's order", () => {
    expect(reference.map((entry) => entry.model.modelId)).toEqual(["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]);
    const micros = Object.fromEntries(reference.map((entry) => [entry.model.modelId, callMicrosOf(entry.priceUsdPerMillion!)]));
    // Printed for the report (the doc's call prices: Fable .128, Opus .068, Sonnet .034, Haiku .0019, Astra .128, Sol .032, Terra .016, Luna .0018).
    console.log("REFERENCE CALL MICROS", JSON.stringify(micros));
  });

  it("a company that reaches only Fable and Haiku does not get Haiku as Strong", () => {
    const result = proposeSlots(reach(["claude-fable-5-2", "claude-haiku-5-5"]), { nowMs: NOW, reference });
    console.log("FABLE+HAIKU", JSON.stringify(ids(result)));
    expect(result?.slots.strong.modelId).not.toBe("claude-haiku-5-5");
  });

  it("a company that reaches only Astra and Luna does not get Luna as Strong (same shape, OpenAI)", () => {
    const result = proposeSlots(reach(["gpt-6.2-astra", "gpt-6-luna"]), { nowMs: NOW, reference });
    console.log("ASTRA+LUNA", JSON.stringify(ids(result)));
    expect(result?.slots.strong.modelId).not.toBe("gpt-6-luna");
  });

  it("info: Sonnet + Haiku only, Opus + Haiku only, Bedrock us. Claude without Fable", () => {
    console.log("SONNET+HAIKU", JSON.stringify(ids(proposeSlots(reach(["claude-sonnet-5-5", "claude-haiku-5-5"]), { nowMs: NOW, reference }))));
    console.log("OPUS+HAIKU", JSON.stringify(ids(proposeSlots(reach(["claude-opus-5-5", "claude-haiku-5-5"]), { nowMs: NOW, reference }))));
    const bedrock = reach(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]).map((entry) => ({ ...entry, model: agentModelIdentity(`us.anthropic.${entry.model.modelId}-v1:0`), priceUsdPerMillion: { ...entry.priceUsdPerMillion!, input: entry.priceUsdPerMillion!.input * 1.1, output: entry.priceUsdPerMillion!.output * 1.1 } }));
    const result = proposeSlots(bedrock, { nowMs: NOW, reference });
    console.log("BEDROCK NO FABLE (+10%)", JSON.stringify(ids(result)));
    expect(result?.slots.strong.modelId).toContain("opus");
  });
});

describe("step-up never overrides a Customize pin a person set to another model", () => {
  it("Customize: the code review pinned to a different model than the build is not moved onto the build's model by a High risk step-up", async () => {
    const w = world();
    await w.saveOk({ pins: { build: { model: ref(SOL) }, code_review: { model: ref(MINI) } }, setup: { pattern: "customize", slots: { strong: ref(SOL), fast: ref(TERRA) } } });
    const step = await w.modelOf("code_review", { stepUpFacts: async () => ({ autoSendBacks: 0, formatFailed: false, highRisk: true }) });
    console.log("CUSTOMIZE REVIEW STEP-UP", JSON.stringify({ model: step?.model, rule: step?.pick?.rule, sameModelAsChecked: step?.sameModelAsChecked }));
    expect(step?.model).toEqual(MINI);
  });
});

describe("the dispatcher with a saved setup never runs a step on a source the setup's Use AI from turns off", () => {
  const ORG = "org_probe19470000000000" as OrgId;
  it("after the broker's 60 s validation, a setup 'Only your OpenAI key' company is not run on the install's Claude", async () => {
    const store = new MemoryDocumentStore();
    const reader = createFakeOfferedModels();
    reader.set(ORG, ["claude-sonnet-5-5", "gpt-6.2-sol", "gpt-6.1-terra"]);
    const owner = testOwnerPrincipal({ companyId: ORG });
    const choice = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner, now: () => new Date(NOW) }), reader, defaultModel: async () => "claude-sonnet-5-5", now: () => NOW });
    const rules: ModelRules = { ...DEFAULT_MODEL_RULES, sources: ["openai_key"] };
    const setup = { pattern: "balanced" as const, slots: { strong: agentModelIdentity("gpt-6.2-sol"), fast: agentModelIdentity("gpt-6.1-terra") }, stepUp: true, by: "person-priya", at: "2026-12-07T00:00:00.000Z" };
    await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules, pins: {}, setup, by: "person-priya", at: "2026-12-07T00:00:00.000Z" }));
    const fresh = await choice.stepModels.choose({ stage: "build" });
    expect(fresh).toMatchObject({ ok: true, step: { model: { modelId: "gpt-6.1-terra" } } });
    const later = dispatcherStoredAgentModelChoice({ store, companyId: ORG, now: () => NOW + 61_000, defaultRoute: async () => ({ alias: "claude-sonnet-5-5", api: "anthropic-messages", catalog: "claude-sonnet-5-5" }), log: () => undefined });
    const stale = await later.choose({ stage: "build" });
    console.log("DISPATCHER AFTER 61s", JSON.stringify(stale.ok ? { model: stale.step.model, reason: stale.step.reason } : stale));
    expect(stale.ok && stale.step.model.modelId === "claude-sonnet-5-5").toBe(false);
  });
});

describe("Save approval lines", () => {
  it("info: a first setup on the company's own provider adds no approval line; one on another provider does", async () => {
    const OTHER = { provider: "othercorp", modelId: "other-1" };
    const w = world({ servable: [SOL, TERRA, MINI, OTHER] });
    const same = await w.save({ setup: { pattern: "balanced", slots: { strong: ref(SOL), fast: ref(TERRA) } } });
    console.log("FIRST SETUP SAME PROVIDER", JSON.stringify(same.ok ? same.lessSafe : same));
    const w2 = world({ servable: [SOL, TERRA, MINI, OTHER] });
    const moved = await w2.save({ setup: { pattern: "balanced", slots: { strong: ref(OTHER), fast: ref(TERRA) } } });
    console.log("FIRST SETUP OTHER PROVIDER", JSON.stringify(moved.ok ? moved.lessSafe : moved));
    expect(moved.ok && moved.lessSafe.some((line) => /new AI provider/u.test(line))).toBe(true);
  });

  it("info: switching a pattern to Customize brings an old pin on another provider back into use; is that an approval line?", async () => {
    const OTHER = { provider: "othercorp", modelId: "other-1" };
    const w = world({ servable: [SOL, TERRA, MINI, OTHER] });
    await w.saveOk({ pins: { code_review: { model: ref(OTHER) } } });
    await w.saveOk({ setup: { pattern: "balanced", slots: { strong: ref(SOL), fast: ref(TERRA) } } });
    expect((await w.modelOf("code_review"))?.model).toEqual(SOL);
    const back = await w.save({ setup: { pattern: "customize", slots: { strong: ref(SOL), fast: ref(TERRA) } } });
    console.log("PATTERN TO CUSTOMIZE", JSON.stringify(back.ok ? { lessSafe: back.lessSafe, changes: back.changes } : back));
    expect((await w.modelOf("code_review"))?.model).toEqual(OTHER);
  });
});

describe("a company with a saved setup is never answered with the install's default model (dispatcher, preview, next-call bound)", () => {
  const ORG2 = "org_probe19470000000001" as OrgId;
  const INSTALL = "claude-sonnet-5-5";
  const defaultRoute = async () => ({ alias: INSTALL, api: "anthropic-messages" as const, catalog: INSTALL });
  const setup = { pattern: "balanced" as const, slots: { strong: agentModelIdentity("gpt-6.2-sol"), fast: agentModelIdentity("gpt-6.1-terra") }, stepUp: true, by: "person-priya", at: "2026-12-07T00:00:00.000Z" };
  const rules: ModelRules = { ...DEFAULT_MODEL_RULES, sources: ["openai_key"] };
  const quote = (modelId: string) => ({ model: { provider: "openai", modelId }, source: { kind: "company_key" as const, id: "k", name: "Company AI", provider: "openai", connectionRevision: "1" },
    ref: { authority: "gateway" as const, version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-07T11:59:00.000Z" }, expiresAt: "2026-12-07T13:05:00.000Z",
    rates: { input: 3_000_000, output: 15_000_000, cacheRead: 300_000, cacheWrite: 3_750_000 } });

  async function company(withSetup: boolean, published: boolean) {
    const store = new MemoryDocumentStore();
    const reader = createFakeOfferedModels();
    reader.set(ORG2, [INSTALL, "gpt-6.2-sol", "gpt-6.1-terra"]);
    const clock = { ms: NOW };
    const choice = createAgentModelChoice({ store, companyId: ORG2, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: ORG2 }), now: () => new Date(clock.ms) }), reader, defaultModel: async () => INSTALL, now: () => clock.ms });
    await store.transact(policyWrite({ orgId: ORG2, seenRevision: 0, rules: withSetup ? rules : DEFAULT_MODEL_RULES, pins: {}, ...(withSetup ? { setup } : {}), by: "person-priya", at: "2026-12-07T00:00:00.000Z" }));
    if (published) await choice.stepModels.choose({ stage: "build" });
    const dispatcher = () => dispatcherStoredAgentModelChoice({ store, companyId: ORG2, now: () => clock.ms, defaultRoute, log: () => undefined });
    return { store, clock, dispatcher };
  }

  it("a setup with no validation row yet stops the step with MODEL_STALE (the dispatch retries); it never runs on the install default", async () => {
    const { dispatcher } = await company(true, false);
    for (const stage of ["understand", "plan", "build", "code_review"] as const) expect(await dispatcher().choose({ stage }), stage).toMatchObject({ ok: false, code: "MODEL_STALE" });
  });

  it("a setup whose validation has run out (61 s) stops the step with MODEL_STALE, and runs again once the broker has checked: on the setup's own model", async () => {
    const { dispatcher, clock } = await company(true, true);
    expect(await dispatcher().choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: { modelId: "gpt-6.1-terra" } } });
    clock.ms += 61_000;
    for (const stage of ["understand", "plan", "build", "code_review", "security_review", "pull_request"] as const) {
      const result = await dispatcher().choose({ stage });
      expect(result, stage).toMatchObject({ ok: false, code: "MODEL_STALE" });
      expect(JSON.stringify(result)).not.toContain(INSTALL);
    }
  });

  it("a company with no saved setup keeps the old behaviour: no validation row or an expired one runs on the install default", async () => {
    const none = await company(false, false);
    expect(await none.dispatcher().choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: { modelId: INSTALL }, reason: "INSTALL_MODEL" } });
    const expired = await company(false, true);
    expired.clock.ms += 61_000;
    expect(await expired.dispatcher().choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: { modelId: INSTALL } } });
  });

  it("the preview prices no step on the install default while the setup's check has run out: each step is unknown, and the install default's rates are never asked for", async () => {
    const { store, clock } = await company(true, true);
    clock.ms += 61_000;
    const asked: string[] = [];
    const rateQuote = async (_company: string, alias: string) => { asked.push(alias); return quote(alias); };
    const context = await hostedPreviewContext({ store, companyId: ORG2, project: "web", now: () => new Date(clock.ms), rateQuote, defaultRoute });
    for (const stage of ["understand", "plan", "plan_check", "build", "code_review", "security_review", "pull_request"]) expect(context.stages[stage]?.model, stage).toMatchObject({ state: "unavailable" });
    expect(asked).not.toContain(INSTALL);
  });

  it("while the setup's check has run out, the next-call bound is never priced on the install default alone: each step stands in at the dearest model the company's sources offer (#1936 round 5)", async () => {
    const { store, clock } = await company(true, true);
    const rateQuote = async (_company: string, alias: string) => quote(alias);
    const bound = nextCallReaderOver({ store, now: () => new Date(clock.ms), rateQuote, defaultRoute })!;
    const fresh = await bound(ORG2, "web");
    expect(fresh).toBeGreaterThan(0);
    clock.ms += 61_000;
    expect(await bound(ORG2, "web")).toBeGreaterThanOrEqual(fresh!);
  });
});

describe("a step-up never replaces a Customize pin, and never puts a check on the model of the step it checks", () => {
  const failed = async () => ({ autoSendBacks: 2, formatFailed: false, highRisk: false });
  const risky = async () => ({ autoSendBacks: 0, formatFailed: false, highRisk: true });
  const both = async () => ({ autoSendBacks: 2, formatFailed: false, highRisk: true });
  const customize = { pattern: "customize", slots: { strong: ref(SOL), fast: ref(TERRA) } };

  it("Customize: a build pinned to a model that is not the Fast slot's stays on it when the checks keep failing", async () => {
    const w = world();
    await w.saveOk({ pins: { build: { model: ref(MINI) } }, setup: customize });
    const step = await w.modelOf("build", { stepUpFacts: failed });
    expect(step?.model).toEqual(MINI);
    expect(step?.pick?.rule).not.toMatch(/STEP_UP/u);
  });

  it("Customize: a step pinned to the Fast slot's own model, or not pinned, still moves to Strong on evidence", async () => {
    const pinned = world();
    await pinned.saveOk({ pins: { build: { model: ref(TERRA) } }, setup: customize });
    expect(await pinned.modelOf("build", { stepUpFacts: failed })).toMatchObject({ model: SOL, pick: { rule: "STEP_UP_FAILED_CHECKS" } });
    // Unpinned: the step runs on the install's model (here the Fast slot's), and it moves.
    const unpinned = world({ install: TERRA });
    await unpinned.saveOk({ pins: {}, setup: customize });
    expect(await unpinned.modelOf("build", { stepUpFacts: failed })).toMatchObject({ model: SOL, pick: { rule: "STEP_UP_FAILED_CHECKS" } });
  });

  it("Customize: a step pinned to Strong itself is left alone, and a security review pinned to another model keeps it on a High risk change", async () => {
    const w = world();
    await w.saveOk({ pins: { build: { model: ref(SOL) }, security_review: { model: ref(MINI) } }, setup: customize });
    expect(await w.modelOf("build", { stepUpFacts: failed })).toMatchObject({ model: SOL });
    expect((await w.modelOf("security_review", { stepUpFacts: risky }))?.model).toEqual(MINI);
  });

  it("a code review is not stepped up onto the model of the build it checks: the build stepped up to Strong, so the review stays on Fast", async () => {
    const w = world();
    await w.saveOk({ setup: { pattern: "lowest_cost", slots: { strong: ref(SOL), fast: ref(TERRA) } } });
    expect((await w.modelOf("build", { stepUpFacts: both }))?.model).toEqual(SOL);
    const review = await w.modelOf("code_review", { stepUpFacts: both });
    expect(review?.model).toEqual(TERRA);
    expect(review?.sameModelAsChecked).toBe(false);
  });

  it("a High risk change alone still moves the code review to Strong while the build stays on Fast (they differ)", async () => {
    const w = world();
    await w.saveOk({ setup: { pattern: "lowest_cost", slots: { strong: ref(SOL), fast: ref(TERRA) } } });
    expect(await w.modelOf("code_review", { stepUpFacts: risky })).toMatchObject({ model: SOL, sameModelAsChecked: false, pick: { rule: "STEP_UP_HIGH_RISK" } });
  });

  it("the facts are read once for one choice, though the checked step is chosen with them too", async () => {
    const w = world();
    await w.saveOk({ setup: { pattern: "lowest_cost", slots: { strong: ref(SOL), fast: ref(TERRA) } } });
    let reads = 0;
    await w.modelOf("code_review", { stepUpFacts: async () => { reads += 1; return { autoSendBacks: 0, formatFailed: false, highRisk: true }; } });
    expect(reads).toBe(1);
  });
});
