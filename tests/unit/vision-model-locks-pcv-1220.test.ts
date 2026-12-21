// PCV review F2 (owner 12-20, "respect locks"): the picture check's model slot moves the code review's model to Sonnet 5.5 ONLY when nobody set it (the rule's default, unlocked choice) and only when the company allows
// Sonnet 5.5 and its account offers it now. A model somebody set (a company lock, a company pin, the company's setup slot, a project's choice, a person's change for this task) is used for the picture check exactly as set.
// The choices below are the real model-selection rule's own answers (`createModelSelection`, the setup world), handed to `visionModelOf` as the engine's `stepModels` would hand them.
import { describe, expect, it } from "vitest";
import { orgSettingsKey, visionModelFor, type ModelIdentifier } from "@agentx/contracts";
import { visionModelOf } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import type { StepModel } from "../../packages/broker/src/core/model-selection/service.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { ORG, ref, world } from "../support/model-setup-world.js";

const HAIKU: ModelIdentifier = { provider: "anthropic", modelId: "claude-haiku-5-5" };
const SONNET: ModelIdentifier = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
const OPUS: ModelIdentifier = { provider: "anthropic", modelId: "claude-opus-5-5" };
const WS = "ws-1";

/** A company whose account offers all three (or, `sonnet: false`, not Sonnet 5.5), with the install's model Haiku. */
const company = (input: { sonnet?: boolean } = {}) => world({ servable: input.sonnet === false ? [HAIKU, OPUS] : [HAIKU, SONNET, OPUS], install: HAIKU });
type Company = ReturnType<typeof company>;

/** The rule's choice for the code review in this company (fails the test when it refuses). */
async function reviewStep(w: Company, extra: Parameters<Company["modelOf"]>[1] = {}): Promise<StepModel> {
  const step = await w.modelOf("code_review", extra);
  expect(step, "the rule chose a model for the code review").toBeDefined();
  return step!;
}

/** The picture check's model for that choice, with the company's own `offers` (or none: `offers: false`). */
async function visionModel(w: Company, step: StepModel, input: { offers?: boolean } = {}) {
  const stepModels = { choose: async () => ({ ok: true as const, step }), ...(input.offers === false ? {} : { offers: (model: ModelIdentifier) => w.selection.offers(model) }) };
  return (await visionModelOf({ store: new MemoryDocumentStore(), companyId: ORG, stepModels }, WS)).model;
}

/** A version 1 policy row as the hosted product writes it (a lock, or a plain pin), with a thinking level. */
async function policyRow(w: Company, review: { locked: boolean }): Promise<void> {
  await w.store.put({ item: {
    ...orgSettingsKey(ORG, "MODEL_SELECTION_POLICY"), entityType: "MODEL_SELECTION_POLICY", orgId: ORG, version: 1, revision: 4, rankingVersion: "g3-v1",
    stepOverrides: { code_review: { model: ref(HAIKU), thinkingLevel: "low", ...(review.locked ? { locked: true } : {}) } }, updatedAt: "2026-11-10T00:00:00.000Z", updatedBy: "someone",
  } });
}

describe("PCV review F2: the picture check respects a model somebody set", () => {
  it("the default, unlocked choice (nobody set the code review's model) is moved to Sonnet 5.5 on the same provider", async () => {
    const w = company();
    const step = await reviewStep(w);
    expect(step).toMatchObject({ model: HAIKU, reason: "INSTALL_MODEL" });
    expect(step.pick).toBeUndefined();
    expect(await visionModel(w, step)).toEqual(SONNET);
  });

  it("a company LOCK of the code review's model: the picture check runs on exactly that model, with its thinking level", async () => {
    const w = company();
    await policyRow(w, { locked: true });
    const step = await reviewStep(w);
    expect(step).toMatchObject({ model: HAIKU, reason: "COMPANY_LOCK", thinkingLevel: "low" });
    expect(await visionModel(w, step)).toEqual({ ...HAIKU, thinkingLevel: "low" });
  });

  it("a company PIN of the code review's model (saved on the page, or written by the hosted product): used as pinned", async () => {
    const saved = company();
    await saved.saveOk({ pins: { code_review: { model: ref(HAIKU) } } });
    const pinned = await reviewStep(saved);
    expect(pinned).toMatchObject({ model: HAIKU, reason: "COMPANY_DEFAULT", pick: { rule: "PINNED" } });
    expect(await visionModel(saved, pinned)).toEqual(HAIKU);
    const written = company();
    await policyRow(written, { locked: false });
    const row = await reviewStep(written);
    expect(row).toMatchObject({ model: HAIKU, pick: { rule: "PINNED" } });
    expect(await visionModel(written, row)).toEqual({ ...HAIKU, thinkingLevel: "low" });
  });

  it("the company's setup slot (Lowest cost puts the code review on the Fast model): used as the setup says", async () => {
    const w = company();
    await w.saveOk({ setup: { pattern: "lowest_cost", slots: { strong: ref(OPUS), fast: ref(HAIKU) } } });
    const step = await reviewStep(w);
    expect(step).toMatchObject({ model: HAIKU, pick: { rule: "SETUP" } });
    expect(await visionModel(w, step)).toEqual(HAIKU);
  });

  it("a person's change of the code review's model for this task: used as changed", async () => {
    const w = company();
    const step = await reviewStep(w, { change: { mode: "one_job", job: "code_review", model: HAIKU, by: "person-sam", at: "2026-12-07T12:00:00.000Z" } as never });
    expect(step).toMatchObject({ model: HAIKU, pick: { rule: "CHANGED_FOR_TASK" } });
    expect(await visionModel(w, step)).toEqual(HAIKU);
  });

  it("a project's choice or approved model (the rule's project reasons): used as chosen", async () => {
    const w = company();
    for (const reason of ["PROJECT_CHOICE", "PROJECT_SELECTION", "PROJECT_DEFAULT", "COMPANY_DEFAULT", "APPROVED_SAME_MODEL"] as const) {
      const step: StepModel = { model: HAIKU, thinkingLevel: null, reason, sameModelAsChecked: false, route: { alias: "anthropic/claude-haiku-5-5", api: "anthropic-messages", catalog: "claude-haiku-5-5" } };
      expect(await visionModel(w, step), reason).toEqual(HAIKU);
    }
  });

  it("the default choice is NOT moved when the account does not offer Sonnet 5.5, a company rule turns it off, or offering cannot be checked", async () => {
    const without = company({ sonnet: false });
    const step = await reviewStep(without);
    expect(step).toMatchObject({ model: HAIKU, reason: "INSTALL_MODEL" });
    expect(await without.selection.offers(SONNET)).toBe(false);
    expect(await visionModel(without, step)).toEqual(HAIKU);
    const unknown = company();
    expect(await visionModel(unknown, await reviewStep(unknown), { offers: false }), "no way to check the account: never moved").toEqual(HAIKU);
    // The offered list read fails: not offered (never a model the company did not allow).
    const down = company();
    down.state.down.add("anthropic/claude-sonnet-5-5");
    expect(await visionModel(down, await reviewStep(down))).toEqual(HAIKU);
  });

  it("a default choice with a thinking level keeps it on Sonnet 5.5; a migrated pin (kept from before) counts as the default", async () => {
    const w = company();
    const route = { alias: "anthropic/claude-haiku-5-5", api: "anthropic-messages" as const, catalog: "claude-haiku-5-5" };
    expect(await visionModel(w, { model: HAIKU, thinkingLevel: "medium", reason: "BUILTIN_DEFAULT", sameModelAsChecked: false, route })).toEqual({ ...SONNET, thinkingLevel: "medium" });
    const kept: StepModel = { model: HAIKU, thinkingLevel: null, reason: "COMPANY_DEFAULT", sameModelAsChecked: false, route, pick: { job: "code_review", model: HAIKU, source: "rovara", rule: "KEPT_FROM_BEFORE", by: "pin", ruleVersion: 1 } };
    expect(await visionModel(w, kept)).toEqual(SONNET);
    // A lock is never the default, whatever record it carries.
    expect(await visionModel(w, { ...kept, reason: "COMPANY_LOCK" })).toEqual(HAIKU);
  });

  it("dated Haiku ids are read too: moved to Sonnet 5.5 in the same naming", () => {
    expect(visionModelFor({ provider: "anthropic", modelId: "claude-haiku-4-5-20251001" })).toEqual({ model: SONNET, swapped: true });
    expect(visionModelFor({ provider: "amazon-bedrock", modelId: "us.anthropic.claude-haiku-4-5-20251001-v1:0" })).toEqual({ model: { provider: "amazon-bedrock", modelId: "us.anthropic.claude-sonnet-5-5" }, swapped: true });
    expect(visionModelFor({ provider: "amazon-bedrock", modelId: "anthropic.claude-haiku-4-5-20251001-v1:0" }).model).toEqual({ provider: "amazon-bedrock", modelId: "anthropic.claude-sonnet-5-5" });
    // A dated id at least as strong is kept.
    for (const kept of [{ provider: "anthropic", modelId: "claude-sonnet-4-5-20250929" }, { provider: "amazon-bedrock", modelId: "us.anthropic.claude-opus-4-5-20251101-v1:0" }]) expect(visionModelFor(kept)).toEqual({ model: kept, swapped: false });
  });
});
