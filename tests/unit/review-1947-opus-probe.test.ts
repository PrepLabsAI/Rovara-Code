// Opus review probes for PR 1947 (C-SETUP): the pre-call bound counts the Strong model a step may move to, "Use AI from" holds on Save and on a task's own change, and only an owner or admin saves.
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, agentModelIdentity, type ModelRules, type OrgId } from "@agentx/contracts";
import { createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { modelPolicyRoute } from "../../packages/broker/src/core-host/agent-model-routes.js";
import { policyWrite } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { nextCallReaderOver, nextCallMaxMicros } from "../../packages/broker/src/core-host/next-call-bound.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { MINI, OTHER, SOL, TERRA, ref, world } from "../support/model-setup-world.js";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");
const ORG2 = "org_probe19470pus00000001" as OrgId;
const INSTALL = "gpt-6.1-terra";
const defaultRoute = async () => ({ alias: INSTALL, api: "anthropic-messages" as const, catalog: INSTALL });
const rules: ModelRules = { ...DEFAULT_MODEL_RULES, sources: ["openai_key"] };
const DEAR = { input: 20_000_000, output: 100_000_000, cacheRead: 2_000_000, cacheWrite: 25_000_000 };
const CHEAP = { input: 1_000_000, output: 4_000_000, cacheRead: 100_000, cacheWrite: 1_250_000 };
const quote = (modelId: string, rates: typeof DEAR) => ({ model: { provider: "openai", modelId }, source: { kind: "company_key" as const, id: "k", name: "Company AI", provider: "openai", connectionRevision: "1" },
  ref: { authority: "gateway" as const, version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-07T11:59:00.000Z" }, expiresAt: "2026-12-07T13:05:00.000Z", rates: { ...rates, longContext: [] } as never });

async function lowestCost(stepUp: boolean) {
  const store = new MemoryDocumentStore();
  const reader = createFakeOfferedModels();
  reader.set(ORG2, ["gpt-6.2-sol", "gpt-6.1-terra"]);
  const clock = { ms: NOW };
  const choice = createAgentModelChoice({ store, companyId: ORG2, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: ORG2 }), now: () => new Date(clock.ms) }), reader, defaultModel: async () => INSTALL, now: () => clock.ms });
  const setup = { pattern: "lowest_cost" as const, slots: { strong: agentModelIdentity("gpt-6.2-sol"), fast: agentModelIdentity("gpt-6.1-terra") }, stepUp, by: "person-priya", at: "2026-12-07T00:00:00.000Z" };
  await store.transact(policyWrite({ orgId: ORG2, seenRevision: 0, rules, pins: {}, setup, by: "person-priya", at: "2026-12-07T00:00:00.000Z" }));
  await choice.stepModels.choose({ stage: "build" });
  return { store, clock };
}

describe("the pre-call bound counts the Strong model a step may move to (Lowest cost runs every step on Fast until the evidence is in)", () => {
  it("Lowest cost with step-up: the bound is at least the Strong model's own, never only the Fast model's", async () => {
    const { store, clock } = await lowestCost(true);
    const rateQuote = async (_company: string, alias: string) => quote(alias, alias === "gpt-6.2-sol" ? DEAR : CHEAP);
    const bound = nextCallReaderOver({ store, now: () => new Date(clock.ms), rateQuote, defaultRoute })!;
    const micros = await bound(ORG2, "web");
    expect(micros).toBe(nextCallMaxMicros(quote("gpt-6.2-sol", DEAR).rates));
    expect(micros!).toBeGreaterThan(nextCallMaxMicros(quote("gpt-6.1-terra", CHEAP).rates)!);
  });

  it("a Strong model whose quote cannot be read makes the bound unknown (the owner's rule: an unknown spend bound stops the run)", async () => {
    const { store, clock } = await lowestCost(true);
    const rateQuote = async (_company: string, alias: string) => (alias === "gpt-6.2-sol" ? { state: "read_failed" as const } : quote(alias, CHEAP));
    const bound = nextCallReaderOver({ store, now: () => new Date(clock.ms), rateQuote, defaultRoute })!;
    expect(await bound(ORG2, "web")).toBeUndefined();
  });

  it("a Strong model the gateway has no price for is stood in for (the dearest model the company can use), never dropped", async () => {
    const { store, clock } = await lowestCost(true);
    const rateQuote = async (_company: string, alias: string) => (alias === "gpt-6.2-sol" ? { state: "not_priced" as const } : quote(alias, CHEAP));
    const bound = nextCallReaderOver({ store, now: () => new Date(clock.ms), rateQuote, defaultRoute })!;
    expect(await bound(ORG2, "web")).toBe(nextCallMaxMicros(quote("gpt-6.1-terra", CHEAP).rates));
  });
});

describe("\"Use AI from\" holds on a Save and on a task's own change", () => {
  it("a Save of a setup whose slot model no chosen source serves is refused, and nothing is written", async () => {
    const w = world({ servable: [SOL, TERRA, MINI, OTHER] });
    const before = await w.revision();
    const result = await w.save({ rules: { ...DEFAULT_MODEL_RULES, sources: ["openai_key"] }, setup: { pattern: "balanced", slots: { strong: ref(SOL), fast: ref(TERRA) } } });
    expect(result).toMatchObject({ ok: false, code: "maker_not_allowed" });
    expect(await w.revision()).toBe(before);
  });

  it("a task's own change to a model the sources turn off is refused at the step, never run", async () => {
    const w = world({ servable: [SOL, TERRA, MINI, OTHER] });
    await w.saveOk({ setup: { pattern: "balanced", slots: { strong: ref(SOL), fast: ref(TERRA) } } });
    await w.saveOk({ rules: { ...DEFAULT_MODEL_RULES, sources: ["custom_endpoint"] } });
    const result = await w.choose("build", { change: { mode: "one_job", job: "build", model: ref(MINI), by: "p", at: "2026-12-07T12:00:00.000Z" } as never });
    // MINI is from the same custom endpoint, so it is allowed; an Anthropic model through a key the company did not choose is not.
    expect(result.ok).toBe(true);
    const off = await w.choose("build", { change: { mode: "one_job", job: "build", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, by: "p", at: "2026-12-07T12:00:00.000Z" } as never });
    expect(off).toMatchObject({ ok: false, code: "maker_not_allowed" });
  });
});

describe("only an owner or admin saves, by the live role", () => {
  it("a member's PUT is refused before the body is read, and the service's save is never called", async () => {
    let saved = 0;
    const service = { save: async () => { saved += 1; return { ok: true, revision: 1, lessSafe: [], changes: [] }; } };
    const choice = { service: () => service, offered: async () => [] } as never;
    await expect(modelPolicyRoute({ method: "PUT", body: "{}", principal: testOwnerPrincipal({ companyId: ORG2 }), role: "member", choice, audit: undefined }, "save")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(saved).toBe(0);
  });
});
