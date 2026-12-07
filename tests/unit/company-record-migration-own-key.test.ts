// The migration of the company record (design 2.4) must not change what ANY company's next task runs on. This holds a realistic own-key company on OpenAI through the hosted wiring (`createAgentModelChoice`: the
// gateway's offered list, the install default as the company can run it, the stored row read through the list): a saved build model, a saved plan-check model, a saved security-review model, and jobs on the install
// default. Each of the seven jobs is chosen BEFORE the first write of version 2 and AFTER it, and must resolve to the identical model, thinking level and backup (except a check nobody pinned, which the pick rule now picks). The rules start on `rovaraAi: "never"`; a second Save
// of the record as it is writes nothing (idempotent); two first writes made at once make one record, never two.
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, STAGE_IDS, STAGE_REFERENCE, agentModelIdentity, orgSettingsKey, type AuditEvent, type AuditSink, type ModelRules, type OrgId, type Principal, type StageId } from "@agentx/contracts";
import { createAgentModelChoice, gatewayModelSelectionSeams, onOwnKeyOf } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { migrateRecord } from "../../packages/broker/src/core/model-selection/migration.js";
import { readModelSelectionPolicy } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";

const ORG = TEST_COMPANY as OrgId;
const owner: Principal = testOwnerPrincipal({ companyId: ORG });
const SAVED_BY = "p".repeat(64);
const SAVED_AT = "2026-11-01T00:00:00.000Z";
const ROW = orgSettingsKey(ORG, "MODEL_SELECTION_POLICY");

/** The models the company's OpenAI key serves (what the gateway offers it), and the answer that says every one is served by a key of its own. */
const offeredOnOwnKey = (names: readonly string[]) => ({
  // The gateway sends each model's list price to the broker, which the pick rule orders by.
  version: 1, models: names.map((model, at) => ({ model, price: { inputUsdPerMillion: 1 + at, outputUsdPerMillion: 5 + at } })),
  reviewerAccess: { companyId: ORG, companyLimitUsd: 10, models: names.map((model) => ({ model, provider: "openai", ownKey: true })) },
});

/**
 * The next task runs every job on exactly what it ran on before, with ONE exception that the pick rule (model system slice 4) makes on purpose: a check nobody pinned (it followed the model it checks) is now picked by Rovara
 * (a model rated for the check, other than the builder's), so it may differ. Every other job, and every job with a pin, is identical.
 */
const expectSameJobs = (after: Record<string, unknown>, before: Record<string, unknown>, pins: Record<string, unknown>): void => {
  for (const stage of STAGE_IDS) {
    if (pins[stage] === undefined && stage in STAGE_REFERENCE) expect("refused" in (after[stage] as object), stage).toBe(false);
    else expect(after[stage], stage).toEqual(before[stage]);
  }
};

interface Company { build: string; planCheck: string; securityReview: string; installDefault: string; offered: string[] }

function world(company: Company) {
  const store = new MemoryDocumentStore();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { stage: (event) => { events.push(event); return []; }, async record() {} };
  const reader = createFakeOfferedModels();
  reader.answer(offeredOnOwnKey(company.offered));
  let clock = Date.parse("2026-12-06T12:00:00.000Z");
  const choice = createAgentModelChoice({
    store, companyId: ORG, audit, approvers: createLocalOwnerApprovers({ owner, now: () => new Date(clock) }), reader,
    defaultModel: async () => company.installDefault, now: () => clock,
  });
  /** A v1 row exactly as the hosted product (and the web's old step card) wrote it: only the steps a person saved. */
  const seed = () => store.put({ item: {
    ...ROW, entityType: "MODEL_SELECTION_POLICY", orgId: ORG, version: 1, revision: 4, rankingVersion: "g3-v1", updatedAt: SAVED_AT, updatedBy: SAVED_BY,
    stepOverrides: {
      build: { model: agentModelIdentity(company.build), locked: false },
      plan_check: { model: agentModelIdentity(company.planCheck), locked: false },
      security_review: { model: agentModelIdentity(company.securityReview), locked: false },
    },
  } });
  /** What each of the seven jobs runs on now (the model, the thinking level, the backup): the answer a task would get. */
  const jobs = async () => {
    const out: Record<string, unknown> = {};
    for (const stage of STAGE_IDS) {
      const found = await choice.stepModels.choose({ stage });
      out[stage] = found.ok ? { model: found.step.model, thinkingLevel: found.step.thinkingLevel, fallback: found.step.fallback ?? null, route: found.step.route.alias } : { refused: found.code };
    }
    return out;
  };
  /**
   * The Save of the page. The page draws its draft from Preview's `before` (the record as the migration reads it: an own-key company on "never", the install-default jobs kept) and changes one rule: the smallest change a
   * person can make, and one that is not less safe. `rules` overrides the previewed rules (a client that sends other rules than it was shown).
   */
  const save = async (revision: number, rules?: ModelRules) => {
    const read = await readModelSelectionPolicy(store, ORG);
    const asked = await choice.service(audit).preview({ expectedRevision: revision, rules: DEFAULT_MODEL_RULES, pins: Object.fromEntries(Object.entries(read.pins).map(([stage, pin]) => [stage, { model: pin.model }])) }, owner);
    if (!asked.ok) throw new Error(asked.code);
    const shown = asked.preview.before;
    const pins = Object.fromEntries(Object.entries(shown.pins).map(([stage, pin]) => [stage, { model: pin.model }]));
    return choice.service(audit).save(owner, { expectedRevision: revision, rules: rules ?? { ...shown.rules, minimumTier: "standard" }, pins }, { fresh: true });
  };
  return { store, events, choice, seed, jobs, save, tick: (ms: number) => { clock += ms; } };
}

// Two shapes of a real own-key company on OpenAI: one whose saved build model is the older family, one on the newest.
const COMPANIES: Array<[string, Company]> = [
  ["a saved build model gpt-5", { build: "gpt-5", planCheck: "gpt-6.1-terra", securityReview: "gpt-6.2-sol", installDefault: "gpt-6.2-sol", offered: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-5"] }],
  ["a saved build model gpt-6.2-sol", { build: "gpt-6.2-sol", planCheck: "gpt-5", securityReview: "gpt-6.1-terra", installDefault: "gpt-6.2-sol", offered: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-5"] }],
];

describe.each(COMPANIES)("an own-key company on OpenAI with %s", (_name, company) => {
  it("every job resolves to the identical model before and after the migration, and rovaraAi is never", async () => {
    const w = world(company);
    await w.seed();
    const before = await w.jobs();
    // The saved steps are what they were; the others run on the install default as the company can run it.
    expect(before["build"]).toMatchObject({ model: agentModelIdentity(company.build) });
    expect(before["plan_check"]).toMatchObject({ model: agentModelIdentity(company.planCheck) });
    expect(before["security_review"]).toMatchObject({ model: agentModelIdentity(company.securityReview) });
    expect(before["pull_request"]).toMatchObject({ model: agentModelIdentity(company.installDefault) });
    expect(Object.values(before).some((job) => "refused" in (job as object))).toBe(false);
    // Reading changes nothing: no write, no new revision, still version 1 on the row (a read of the choice may only add its own validation to it).
    expect(await readModelSelectionPolicy(w.store, ORG)).toMatchObject({ stored: "v1", revision: 4 });

    const saved = await w.save(4);
    expect(saved).toMatchObject({ ok: true, revision: 5 });
    const record = await readModelSelectionPolicy(w.store, ORG);
    expect(record).toMatchObject({ stored: "v2", revision: 5, rules: { rovaraAi: "never", minimumTier: "standard", sources: "all", makersAllowed: "all" } });
    // What a person saved stays theirs (by whom, when); what ran on the install default is kept, written by the migration.
    for (const [stage, model] of [["build", company.build], ["plan_check", company.planCheck], ["security_review", company.securityReview]] as const) {
      expect(record.pins[stage], stage).toMatchObject({ model: agentModelIdentity(model), by: SAVED_BY, at: SAVED_AT });
      expect(record.pins[stage]?.keptFromBefore).toBeUndefined();
    }
    expect(record.pins.pull_request).toMatchObject({ model: agentModelIdentity(company.installDefault), by: "migration", keptFromBefore: true });

    // The point: the next task runs every job on exactly what it ran on before.
    expectSameJobs(await w.jobs(), before, record.pins);
    // And the audit event holds the record before and after, and says it was the migration.
    const event = w.events.filter((entry) => entry.action === "model.policy.changed");
    expect(event).toHaveLength(1);
    expect(event[0]!.details).toMatchObject({ revision: 5, migrated: true, before: { rules: { rovaraAi: "never" } } });
  });

  it("running it twice changes nothing: a second Save of the record as it is writes no row and no audit event, and the jobs stay put", async () => {
    const w = world(company);
    await w.seed();
    const before = await w.jobs();
    expect(await w.save(4)).toMatchObject({ ok: true, revision: 5 });
    const row = await w.store.get(ROW);
    const events = w.events.length;
    expect(await w.save(5)).toMatchObject({ ok: true, revision: 5, changes: [] });
    expect(await w.store.get(ROW)).toEqual(row);
    expect(w.events).toHaveLength(events);
    expectSameJobs(await w.jobs(), before, (await readModelSelectionPolicy(w.store, ORG)).pins);
    // The pure step too: a record already at version 2 comes back as it is, whatever the facts say.
    const policy = await readModelSelectionPolicy(w.store, ORG);
    expect(migrateRecord(policy, { installDefault: { build: agentModelIdentity("gpt-5") }, onOwnKey: false }, "2026-12-07T00:00:00.000Z")).toEqual({ rules: policy.rules, pins: policy.pins, kept: [] });
    expect(migrateRecord(policy, { installDefault: { build: agentModelIdentity("gpt-5") }, onOwnKey: false }, "2026-12-08T00:00:00.000Z")).toEqual({ rules: policy.rules, pins: policy.pins, kept: [] });
  });

  it("reads never write (a GET of the page and a task's choice leave the saved record at its revision), and two first Saves made at once make ONE record: the other is told the setting moved", async () => {
    const w = world(company);
    await w.seed();
    const stored = await w.store.get(ROW);
    await w.jobs();
    await w.choice.service(undefined).state();
    const after = await w.store.get(ROW);
    // Only the choice's own short-lived validation and the facts the dispatcher reads beside it may be added; the record itself is untouched.
    const { agentModelValidation: _validation, agentPickFacts: _facts, ...rest } = after!;
    void _validation; void _facts;
    expect(rest).toEqual(stored);
    const [first, second] = await Promise.all([w.save(4), w.save(4, { ...DEFAULT_MODEL_RULES, rovaraAi: "never", minimumTier: "risky" })]);
    const outcomes = [first, second].map((result) => (result.ok ? "saved" : result.code));
    expect(outcomes.filter((outcome) => outcome === "saved")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "stale")).toHaveLength(1);
    expect(await readModelSelectionPolicy(w.store, ORG)).toMatchObject({ stored: "v2", revision: 5 });
  });
});

describe("the old engine-model row of an own-key company", () => {
  it("is folded into pins on the first write and every job still runs on what it ran on", async () => {
    const company: Company = { build: "gpt-5", planCheck: "gpt-6.1-terra", securityReview: "gpt-6.2-sol", installDefault: "gpt-6.2-sol", offered: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-5"] };
    const w = world(company);
    await w.seed();
    // The company also set its engine model (the old row), which is what the install default resolves to for it: `defaultModel` answers it, as the company's route does.
    await w.store.put({ item: { pk: `ORG#${ORG}#SETTINGS`, sk: "ENGINE_MODEL", entityType: "COMPANY_ENGINE_MODEL", orgId: ORG, version: 1, model: "gpt-6.2-sol", updatedAt: SAVED_AT, updatedBy: SAVED_BY } });
    const before = await w.jobs();
    expect(await w.save(4)).toMatchObject({ ok: true, revision: 5 });
    expect(await w.store.get({ pk: `ORG#${ORG}#SETTINGS`, sk: "ENGINE_MODEL" })).toBeUndefined();
    const record = await readModelSelectionPolicy(w.store, ORG);
    // Where the company set a step itself, that step kept its own pin (it always won over the engine model); the engine model is a pin only where none was set.
    expect(record.pins.build).toMatchObject({ model: agentModelIdentity("gpt-5") });
    expect(record.pins.understand).toMatchObject({ model: agentModelIdentity("gpt-6.2-sol"), via: "engine-model", by: SAVED_BY });
    expectSameJobs(await w.jobs(), before, record.pins);
    const stages: StageId[] = [...STAGE_IDS];
    expect(stages).toHaveLength(7);
  });
});

// ---- Final review (Opus): an own-key company is never moved onto Rovara's AI by a missing field ----
describe("whether the company is on its own key, as the hosted core reads it", () => {
  it("is 'unknown' when the gateway attests nothing (no reviewer row, or an empty one), true when every reviewer model is its own key, false when one is Rovara's", () => {
    expect(onOwnKeyOf({})).toBe("unknown");
    expect(onOwnKeyOf({ reviewerAccess: { models: [] } })).toBe("unknown");
    expect(onOwnKeyOf({ reviewerAccess: { models: [{ ownKey: true }, { ownKey: true }] } })).toBe(true);
    expect(onOwnKeyOf({ reviewerAccess: { models: [{ ownKey: true }, {}] } })).toBe(false);
  });

  it("the hosted seams always answer: a view that cannot say is 'unknown', and the first write then starts the company on never; only a known Rovara-AI company starts on fallback", async () => {
    const seams = gatewayModelSelectionSeams({ offered: { list: async () => [] }, defaultModel: async () => "gpt-5" });
    expect(await seams.onOwnKey!()).toBe("unknown");
    const start = async (answer: unknown): Promise<ModelRules> => {
      const store = new MemoryDocumentStore();
      const audit: AuditSink = { stage: () => [], async record() {} };
      const reader = createFakeOfferedModels();
      reader.answer(answer);
      const clock = Date.parse("2026-12-06T12:00:00.000Z");
      const choice = createAgentModelChoice({ store, companyId: ORG, audit, approvers: createLocalOwnerApprovers({ owner, now: () => new Date(clock) }), reader, defaultModel: async () => "gpt-5", now: () => clock });
      const saved = await choice.service().save(owner, { expectedRevision: 0, pins: { build: { model: agentModelIdentity("gpt-5.1") } } }, { fresh: true });
      expect(saved.ok).toBe(true);
      return (await readModelSelectionPolicy(store, ORG)).rules;
    };
    const names = ["gpt-5", "gpt-5.1"];
    expect((await start({ version: 1, models: names.map((model) => ({ model })) })).rovaraAi).toBe("never");
    expect((await start(offeredOnOwnKey(names))).rovaraAi).toBe("never");
    expect(await start({ version: 1, models: names.map((model) => ({ model })), reviewerAccess: { companyId: ORG, companyLimitUsd: 10, models: names.map((model) => ({ model, provider: "bedrock" })) } })).toEqual(DEFAULT_MODEL_RULES);
  });
});
