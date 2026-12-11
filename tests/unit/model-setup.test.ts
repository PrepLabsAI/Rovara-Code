// The company's model setup (C-SETUP, section 7A of the 2026-12-07 fix design): two slots and a pattern; Customize keeps the per-step pins; a retired model in a slot yields a proposal and never a silent swap; a same-model check
// is a normal choice (no Save refusal); the record, the Save, the words and the roles.
import { describe, expect, it } from "vitest";
import {
  ModelSelectionStateSchema, PATTERN_STEPS, SETUP_PATTERNS, STAGE_IDS, patternSlot, patternStageModels, pickLine, proposeSlots, callPriceOf, setupHealth, setupViewOf,
  type ModelIdentifier, type SetupPattern, type SlotCandidate,
} from "@agentx/contracts";
import { modelPolicyRoute } from "../../packages/broker/src/core-host/agent-model-routes.js";
import { readModelSelectionPolicy } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { MINI, OLD, ORG, OTHER, SOL, TERRA, key, m, owner, ref, world } from "../support/model-setup-world.js";

const price = (input: number, output: number) => ({ input, output });
const cand = (model: ModelIdentifier, p: NonNullable<SlotCandidate["priceUsdPerMillion"]> | undefined, extra: Partial<SlotCandidate> = {}): SlotCandidate => ({ model, ...(p === undefined ? {} : { priceUsdPerMillion: p }), ...extra });
const setup = (pattern: SetupPattern | "customize", slots = { strong: ref(SOL), fast: ref(TERRA) }, extra: Record<string, unknown> = {}) => ({ setup: { pattern, slots, ...extra } });
const nameOf = (model: ModelIdentifier): string => model.modelId;

describe("the patterns: each maps every step to a slot, and a slot to the company's own model", () => {
  it("every pattern resolves every step from the two slots (the service answers what the table says), and a pull request follows the build", async () => {
    for (const pattern of SETUP_PATTERNS) {
      const w = world();
      await w.saveOk(setup(pattern));
      for (const stage of STAGE_IDS) {
        const slot = PATTERN_STEPS[pattern][stage];
        const found = await w.modelOf(stage);
        expect(found, `${pattern} ${stage}`).toMatchObject({ model: slot === "strong" ? SOL : TERRA, pick: { rule: "SETUP", by: "setup", setup: { pattern, slot } } });
      }
      expect(PATTERN_STEPS[pattern].pull_request).toBe(PATTERN_STEPS[pattern].build);
    }
  });

  it("Balanced is Strong for understand, plan, plan check, code review and security review, and Fast for the build and the pull request (owner decision 2026-12-07)", async () => {
    const w = world();
    await w.saveOk(setup("balanced"));
    const models: Record<string, string | undefined> = Object.fromEntries(await Promise.all(STAGE_IDS.map(async (stage) => [stage, (await w.modelOf(stage))?.model.modelId] as const)));
    expect(models).toEqual({ understand: "acme-sol", plan: "acme-sol", plan_check: "acme-sol", build: "acme-terra", code_review: "acme-sol", security_review: "acme-sol", pull_request: "acme-terra" });
  });

  it("Lowest cost is Fast everywhere, and the security review is Strong only when the change is High risk", async () => {
    const w = world();
    await w.saveOk(setup("lowest_cost"));
    expect((await w.modelOf("security_review"))?.model).toEqual(TERRA);
    const risky = await w.modelOf("security_review", { stepUpFacts: async () => ({ autoSendBacks: 0, formatFailed: false, highRisk: true }) });
    expect(risky).toMatchObject({ model: SOL, pick: { rule: "SETUP", setup: { pattern: "lowest_cost", slot: "strong", highRisk: true } } });
    expect(pickLine(risky!.pick!)).toMatch(/^Security review: .+ \(from your Lowest cost setup \(Strong model, because the change is High risk\)\)$/u);
    // A step other than the security review does not read the risk.
    expect((await w.modelOf("build", { stepUpFacts: async () => { throw new Error("must not be read"); } }))?.model).toEqual(TERRA);
  });

  it("Highest assurance is Strong everywhere", async () => {
    const w = world();
    await w.saveOk(setup("highest_assurance"));
    for (const stage of STAGE_IDS) expect((await w.modelOf(stage))?.model, stage).toEqual(SOL);
  });

  it("the rule holds no model id: invented models in the same slots resolve the same way", () => {
    const strong = m("zzz", "alpha-9"), fast = m("zzz", "beta-0");
    const slots = { strong, fast };
    for (const pattern of SETUP_PATTERNS) {
      const models = patternStageModels(pattern, slots);
      for (const stage of STAGE_IDS) expect(models[stage]).toEqual(PATTERN_STEPS[pattern][stage] === "strong" ? strong : fast);
    }
    expect(patternSlot("lowest_cost", "security_review", { highRisk: true })).toBe("strong");
    expect(patternSlot("balanced", "security_review", { highRisk: false })).toBe("strong");
  });

  it("a one-provider company with two models has a valid Balanced setup (the checks run on a different model than the build)", async () => {
    const w = world({ servable: [SOL, TERRA] });
    await w.saveOk(setup("balanced"));
    const build = await w.modelOf("build");
    const review = await w.modelOf("code_review", { reference: build!.model });
    expect(build!.model).toEqual(TERRA);
    expect(review).toMatchObject({ model: SOL, sameModelAsChecked: false });
  });

  it("while a pattern is chosen the per-step pins wait, and Customize reads them again", async () => {
    const w = world();
    await w.saveOk({ pins: { build: { model: ref(OLD) } }, ...setup("customize") });
    expect((await w.modelOf("build"))?.model).toEqual(OLD);
    await w.saveOk(setup("balanced"));
    expect((await w.modelOf("build"))?.model).toEqual(TERRA);
    await w.saveOk(setup("customize"));
    expect(await w.modelOf("build")).toMatchObject({ model: OLD, pick: { rule: "PINNED" } });
  });

  it("a task's own change by a person still stands above the setup, and says so", async () => {
    const w = world();
    await w.saveOk(setup("balanced"));
    const change = { mode: "one_job" as const, job: "build" as const, model: ref(MINI), by: "Priya", at: "2026-12-07T09:00:00.000Z" };
    expect(await w.modelOf("build", { change })).toMatchObject({ model: MINI, pick: { rule: "CHANGED_FOR_TASK" } });
  });
});

describe("Rovara proposes the two models from the list, from facts only (owner decision 2026-12-07)", () => {
  const NOW = Date.parse("2026-12-07T12:00:00.000Z");
  const propose = (list: SlotCandidate[]) => proposeSlots(list, { nowMs: NOW });
  // A price of the shape the rule reads: with no cached-input or output price, a model's call price is 0.048 x its input price (the rule's own call mix), so the numbers below are the ratios the rule bands on.
  const flat = (input: number) => ({ input, output: 0 });
  const m2 = (provider: string, id: string): ModelIdentifier => ({ provider, modelId: id });
  const A_TOP = m2("acme", "a-top"), A_STRONG = m2("acme", "a-strong"), A_FAST = m2("acme", "a-fast"), A_LOW = m2("acme", "a-low");
  const Z_TOP = m2("zeta", "z-top"), Z_STRONG = m2("zeta", "z-strong"), Z_FAST = m2("zeta", "z-fast");
  const acme = [cand(A_TOP, flat(10)), cand(A_STRONG, flat(5.3)), cand(A_FAST, flat(2.6)), cand(A_LOW, flat(0.2))];
  const zeta = [cand(Z_TOP, flat(8)), cand(Z_STRONG, flat(4.2)), cand(Z_FAST, flat(2))];

  it("one maker: Strong is the dearest model at or under 60% of the top price, Fast the dearest at or under 50% of Strong; the top is the Step up swap and the cheapest the Cheaper swap, never the default", () => {
    expect(propose(acme)).toMatchObject({ slots: { strong: A_STRONG, fast: A_FAST }, oneModel: false, differentMakers: false, stepUp: A_TOP, cheaper: A_LOW, onlyKind: false });
  });

  it("the price is worked out on Rovara's call mix: a model with no cached-input price pays its input price on the cached tokens, a model with a prompt cache and a cheap cached price does not, and one with no prompt cache never gets the discount", () => {
    const withCache = { input: 5, output: 0, cacheRead: 0.5, cacheWrite: 5 };
    expect(callPriceOf({ input: 5, output: 0 })).toBeGreaterThan(callPriceOf(withCache));
    expect(callPriceOf({ input: 1, output: 1 })).toBeCloseTo((48_000 + 1_200) / 1_000_000, 9);
    // The one per-model cache rule: named as a model with no prompt cache, the listed cache prices are ignored; named as Claude they count.
    expect(callPriceOf(withCache, A_TOP)).toBe(callPriceOf({ input: 5, output: 0 }));
    expect(callPriceOf(withCache, m2("anthropic", "claude-x"))).toBe(callPriceOf(withCache));
    // Only the call price is read: a Claude model with a high list input price and a cheap cached price can sit lower on the ladder.
    const claude = (id: string) => m2("anthropic", id);
    const cheapCache = { input: 9, output: 0, cacheRead: 0.1, cacheWrite: 0.1 };
    const list = [cand(claude("claude-top"), { input: 10, output: 0 }), cand(claude("claude-strong"), cheapCache), cand(claude("claude-fast"), { input: 0.5, output: 0 })];
    // claude-strong's list input price is 90% of the top's, but its call price is 8.4%: it is under the Fast line of the top (the dearest at or under half), so the pair is the top and it.
    expect(propose(list)?.slots).toEqual({ strong: claude("claude-top"), fast: claude("claude-strong") });
    // The same prices on a model with no prompt cache get no discount: the middle model is at 90% of the top, so it is Strong's neighbour and the cheap one is Fast.
    expect(propose([cand(A_TOP, { input: 10, output: 0 }), cand(A_STRONG, cheapCache), cand(A_FAST, { input: 0.5, output: 0 })])?.slots).toEqual({ strong: A_TOP, fast: A_FAST });
  });
  it("with no model at or under the lines the maker's top is Strong, and one model is both slots (said so)", () => {
    expect(propose([cand(A_TOP, flat(10)), cand(A_STRONG, flat(7))])).toMatchObject({ slots: { strong: A_TOP, fast: A_TOP }, oneModel: true });
    expect(propose([cand(SOL, flat(5))])).toMatchObject({ slots: { strong: SOL, fast: SOL }, oneModel: true });
  });

  it("several makers: Fast is the cheapest Fast, Strong is a different maker's Strong (a recommendation, with the same-maker pair one click away)", () => {
    const result = propose([...acme, ...zeta]);
    expect(result).toMatchObject({ slots: { strong: A_STRONG, fast: Z_FAST }, differentMakers: true, sameMaker: { strong: Z_STRONG, fast: Z_FAST } });
    // When two other makers could give Strong, the one connected first wins.
    const Y_TOP = m2("yotta", "y-top"), Y_STRONG = m2("yotta", "y-strong"), Y_FAST = m2("yotta", "y-fast");
    const yotta = [cand(Y_TOP, flat(9)), cand(Y_STRONG, flat(4.8)), cand(Y_FAST, flat(2.3))];
    const ranked = [...acme.map((entry) => ({ ...entry, connectedRank: 1 })), ...yotta.map((entry) => ({ ...entry, connectedRank: 0 })), ...zeta.map((entry) => ({ ...entry, connectedRank: 2 }))];
    expect(propose(ranked)?.slots).toEqual({ strong: Y_STRONG, fast: Z_FAST });
  });

  it("a model is dropped, by fact, when it cannot be proposed: no price, a failed probe or no structured output, under 200K of context, shut down or shutting down within 60 days", () => {
    const base = [cand(A_TOP, flat(10)), cand(A_STRONG, flat(5.3)), cand(A_FAST, flat(2.6))];
    const dropped: SlotCandidate[] = [
      cand(A_STRONG, undefined), { ...cand(A_STRONG, flat(5.3)), probe: "failed" }, { ...cand(A_STRONG, flat(5.3)), structured: "none" },
      { ...cand(A_STRONG, flat(5.3)), contextTokens: 199_999 }, { ...cand(A_STRONG, flat(5.3)), retired: true }, { ...cand(A_STRONG, flat(5.3)), retiring: { on: "2027-02-01" } },
    ];
    for (const entry of dropped) expect(propose([base[0]!, entry, base[2]!])?.slots.strong, JSON.stringify(entry)).not.toEqual(A_STRONG);
    // Shutting down later than 60 days, 200K of context and a clean probe keep it.
    const kept = { ...cand(A_STRONG, flat(5.3)), retiring: { on: "2027-03-01" }, contextTokens: 200_000, probe: "ok" as const, structured: "strict" as const };
    expect(propose([base[0]!, kept, base[2]!])?.slots.strong).toEqual(A_STRONG);
    // A fact nobody knows never drops a model; no price at all, no proposal.
    expect(propose([cand(SOL, undefined)])).toBeUndefined();
    expect(propose([])).toBeUndefined();
  });

  it("an open-weight or own-endpoint model is Fast only after a clean probe and not while it is New here; it is Strong only when no closed maker is reachable", () => {
    const OPEN = m2("lab", "open-1");
    const cleanOpen = { ...cand(OPEN, flat(0.9)), open: true as const, probe: "ok" as const, structured: "tool" as const, tasksRun: 40, launchedOn: "2026-06-01" };
    expect(propose([...acme, cleanOpen])?.slots).toEqual({ strong: A_STRONG, fast: OPEN });
    expect(propose([...acme, { ...cleanOpen, probe: undefined }])?.slots.fast).toEqual(A_FAST);
    const young = propose([...acme, { ...cleanOpen, tasksRun: 5 }]);
    expect(young?.slots.fast).toEqual(A_FAST);
    expect(young?.newHere).toEqual([OPEN]);
    expect(propose([...acme, { ...cleanOpen, launchedOn: "2026-12-01" }])?.newHere).toEqual([OPEN]);
    // No closed maker: the open models stand in, and the screen says so.
    const only = propose([cleanOpen, { ...cand(m2("lab", "open-2"), flat(0.3)), open: true as const, probe: "ok" as const, structured: "strict" as const, tasksRun: 40 }]);
    expect(only).toMatchObject({ slots: { strong: OPEN, fast: m2("lab", "open-2") }, onlyKind: true });
    expect(propose([{ ...cleanOpen, structured: "none" }])).toBeUndefined();
  });

  it("measured extra rounds raise a model's real cost, and a model that then costs more than the next one up is left out of the ladder", () => {
    const costly = { ...cand(A_STRONG, flat(5.3)), extraRounds: 3 };
    expect(propose([cand(A_TOP, flat(10)), costly, cand(A_FAST, flat(2.6))])?.slots).toEqual({ strong: A_TOP, fast: A_FAST });
    // With no measured rounds the same list is the plain rule.
    expect(propose([cand(A_TOP, flat(10)), cand(A_STRONG, flat(5.3)), cand(A_FAST, flat(2.6))])?.slots).toEqual({ strong: A_STRONG, fast: A_FAST });
  });

  it("the proposal reads the list and nothing else: the same list in another order gives the same answer, and no model id is in the rule", () => {
    const list = [...acme, ...zeta];
    expect(propose([...list].reverse())).toEqual(propose(list));
  });
});

describe("a model in a slot that is going away: a dated banner and a proposal, never a silent swap", () => {
  const NOW = Date.parse("2026-12-07T12:00:00.000Z");
  const list = [cand(SOL, price(5, 25)), cand(TERRA, price(1, 5)), cand(OLD, price(3, 15), { retiring: { on: "2026-12-11", replacement: "acme-terra" } })];

  it("a slot on a model that retires within two weeks gets a banner with the day, and the replacement the provider named when it is current", () => {
    const health = setupHealth({ slots: { strong: SOL, fast: OLD }, offered: list, nowMs: NOW, nameOf });
    expect(health.proposals).toEqual([{ slot: "fast", instead: OLD, state: "retiring", retiresOn: "2026-12-11", replacement: TERRA }]);
    expect(health.banner).toBe("Your Fast model, acme-old, retires on 2026-12-11. Rovara suggests acme-terra.");
  });

  it("a model that retires later than two weeks says nothing yet; a model no longer offered, or already retired, is said at once", () => {
    const far = [cand(SOL, price(5, 25)), cand(TERRA, price(1, 5)), cand(OLD, price(3, 15), { retiring: { on: "2027-02-01" } })];
    expect(setupHealth({ slots: { strong: SOL, fast: OLD }, offered: far, nowMs: NOW, nameOf }).proposals).toEqual([]);
    expect(setupHealth({ slots: { strong: SOL, fast: MINI }, offered: list, nowMs: NOW, nameOf }).proposals[0]).toMatchObject({ slot: "fast", state: "not_offered", replacement: TERRA });
    expect(setupHealth({ slots: { strong: SOL, fast: OLD }, offered: [cand(SOL, price(5, 25)), cand(TERRA, price(1, 5)), { ...cand(OLD, price(3, 15)), retired: true }], nowMs: NOW, nameOf }).proposals[0]).toMatchObject({ state: "retired" });
  });

  it("a step whose slot model can no longer be called STOPS with the slot named; it is not moved to the other slot's model, and the setup is not touched", async () => {
    const w = world();
    await w.saveOk(setup("balanced"));
    const before = await readModelSelectionPolicy(w.store, ORG);
    w.state.down.add(key(TERRA));
    const stopped = await w.choose("build");
    expect(stopped).toMatchObject({ ok: false, code: "MODEL_NOT_VERIFIED" });
    expect(!stopped.ok && stopped.words).toMatch(/^The Fast model of your model setup, Acme Terra, cannot be used now\. Choose another model for it in your model setup\.$/u);
    // Nothing was swapped, and nothing was written.
    expect(await readModelSelectionPolicy(w.store, ORG)).toEqual(before);
    // The company changes the one slot and every step on it follows.
    w.state.down.clear();
    await w.saveOk(setup("balanced", { strong: ref(SOL), fast: ref(MINI) }, { replaced: { fast: ref(TERRA) } }));
    for (const stage of ["build", "pull_request"] as const) expect(await w.modelOf(stage), stage).toMatchObject({ model: MINI, pick: { rule: "REPLACED_RETIRED", setup: { slot: "fast" } } });
    expect(await w.modelOf("plan_check")).toMatchObject({ model: SOL, pick: { rule: "SETUP", setup: { slot: "strong" } } });
    expect(await w.modelOf("code_review")).toMatchObject({ model: SOL, pick: { rule: "SETUP" } });
    expect(pickLine((await w.modelOf("build"))!.pick!)).toMatch(/^Build: .+ \(your Fast model, chosen by local-owner on \d{4}-\d{2}-\d{2} to replace one that retired\)$/u);
  });
});

describe("no Save refusals: a same-model check is a normal choice, with a caution and no bounce", () => {
  it("every step on one model saves, runs, and says the checking steps are the same model as what they check", async () => {
    const w = world();
    const all = Object.fromEntries(STAGE_IDS.map((stage) => [stage, { model: ref(SOL) }]));
    await w.saveOk({ pins: all, ...setup("customize") });
    const build = await w.modelOf("build");
    expect(build?.model).toEqual(SOL);
    for (const stage of ["plan_check", "code_review", "security_review"] as const) {
      const found = await w.modelOf(stage, { reference: SOL });
      expect(found, stage).toMatchObject({ model: SOL, sameModelAsChecked: true, pick: { rule: "PINNED" } });
    }
  });

  it("a one-model setup (both slots the same model) saves and every step runs on it", async () => {
    const w = world({ servable: [SOL] });
    await w.saveOk(setup("balanced", { strong: ref(SOL), fast: ref(SOL) }));
    expect(await w.modelOf("code_review", { reference: SOL })).toMatchObject({ model: SOL, sameModelAsChecked: true });
  });

  it("the old one-step change that used to be refused as same_model is made", async () => {
    const w = world();
    expect((await w.selection.apply(owner, { action: "set", stage: "build", choice: { model: ref(SOL) }, expectedRevision: await w.revision() }, { fresh: true })).ok).toBe(true);
    const next = await w.selection.apply(owner, { action: "set", stage: "code_review", choice: { model: ref(SOL) }, expectedRevision: await w.revision() }, { fresh: true });
    expect(next).toMatchObject({ ok: true });
    expect(next.ok && next.lessSafe).toEqual([]);
  });

  it("a check pinned to a model the guess table would call weaker is saved without asking anyone: no guessed order decides a Save", async () => {
    const w = world({ approvers: { async requirement() { return { methods: ["local-session"], minApprovers: 2, selfApprovalAllowed: false }; }, async verify() { return { approved: false, reason: "unused" }; } } });
    await w.saveOk({ pins: { code_review: { model: ref(SOL) } } });
    await w.saveOk({ pins: { code_review: { model: ref(MINI) } } });
    expect((await w.modelOf("code_review", { reference: TERRA }))?.model).toEqual(MINI);
  });

  it("a slot that moves to another AI provider still asks (data goes somewhere new), and one that stays with the same provider does not", async () => {
    const w = world({ servable: [SOL, TERRA, OTHER], approvers: { async requirement() { return { methods: ["local-session"], minApprovers: 2, selfApprovalAllowed: false }; }, async verify() { return { approved: false, reason: "unused" }; } } });
    await w.saveOk(setup("balanced"));
    await w.saveOk(setup("balanced", { strong: ref(TERRA), fast: ref(SOL) }));
    const refused = await w.save(setup("balanced", { strong: ref(OTHER), fast: ref(SOL) }));
    expect(refused).toMatchObject({ ok: false, code: "second_person_required" });
  });
});

describe("the record: a setup is saved with the record, merged, previewed in words and audited", () => {
  it("a Save that does not name the setup keeps it; naming Customize without slots is valid; a pattern without its two models is refused", async () => {
    const w = world();
    await w.saveOk(setup("balanced"));
    await w.saveOk({ pins: { build: { model: ref(OLD) } } });
    expect((await readModelSelectionPolicy(w.store, ORG)).setup).toMatchObject({ pattern: "balanced", slots: { strong: SOL, fast: TERRA }, stepUp: true, by: "local-owner" });
    await w.saveOk({ setup: { pattern: "customize" } });
    expect((await readModelSelectionPolicy(w.store, ORG)).setup).toMatchObject({ pattern: "customize" });
    expect(await w.save({ setup: { pattern: "balanced" } })).toMatchObject({ ok: false, code: "invalid" });
  });

  it("a slot's model must be one the company can call, and one its rules allow", async () => {
    const w = world();
    expect(await w.save(setup("balanced", { strong: ref(OTHER), fast: ref(TERRA) }))).toMatchObject({ ok: false, code: "model_unavailable" });
    // The "Use AI from" choice decides (a setup is saved): a model of a source it does not use cannot be a slot. (The old makers list decides only while no setup is saved: see model-use-rules.test.ts.)
    const rules = { sources: ["openai_key"], rovaraAi: "never", makersAllowed: "all", minimumTier: "small" };
    const w2 = world({ servable: [SOL, TERRA, OTHER] });
    expect(await w2.save({ rules, ...setup("balanced", { strong: ref(OTHER), fast: ref(TERRA) }) })).toMatchObject({ ok: false, code: "maker_not_allowed" });
  });

  it("Preview and Save agree, in fixed words that name the pattern and the two models, and the audit event holds the setup before and after", async () => {
    const w = world();
    const draft = { expectedRevision: 0, pins: {}, ...setup("balanced") };
    const preview = await w.selection.preview(draft, owner);
    expect(preview.ok && preview.preview.changes.find((change) => change.what === "Model setup")).toMatchObject({ what: "Model setup", before: "No setup: each step follows its own setting", after: "Balanced (Strong Acme Sol, Fast Acme Terra)" });
    expect(preview.ok && preview.preview.after.setup).toMatchObject({ pattern: "balanced" });
    const saved = await w.selection.save(owner, draft, { fresh: true });
    expect(saved.ok && saved.changes.find((change) => change.what === "Model setup")).toMatchObject({ before: "No setup: each step follows its own setting", after: "Balanced (Strong Acme Sol, Fast Acme Terra)" });
    const event = w.events.find((entry) => entry.action === "model.policy.changed")!;
    expect(JSON.stringify(event.details)).toContain('"setup":{"pattern":"balanced"');
    expect(JSON.stringify(event.details)).toContain('"strong":"acme/acme-sol"');
  });

  it("a stale Save of a setup is refused and nothing is written", async () => {
    const w = world();
    await w.saveOk(setup("balanced"));
    const stale = await w.selection.save(owner, { expectedRevision: 0, pins: {}, ...setup("lowest_cost") }, { fresh: true });
    expect(stale).toMatchObject({ ok: false, code: "stale" });
    expect((await readModelSelectionPolicy(w.store, ORG)).setup?.pattern).toBe("balanced");
  });

  it("a person who is not an owner or an administrator cannot change the setup (the route), and a signed-out page cannot either (the service)", async () => {
    const w = world();
    const request = (role: "owner" | "admin" | "member") => ({
      method: "PUT", body: JSON.stringify({ expectedRevision: 0, pins: {}, ...setup("balanced") }), principal: { ...owner, roles: [role] } as never, role: role as never,
      choice: { service: () => w.selection } as never, audit: undefined,
    });
    await expect(modelPolicyRoute(request("member"), "save")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await w.selection.save(owner, { expectedRevision: 0, pins: {}, ...setup("balanced") }, { fresh: false })).toMatchObject({ ok: false, code: "reauth_required" });
    const done = await modelPolicyRoute(request("admin"), "save");
    expect(done.statusCode).toBe(200);
  });
});

describe("what a company that has pins and no setup reads as", () => {
  it("its saved pins read as a Customize setup with the same models; its steps run on the same models before and after the first Save of that setup", async () => {
    const w = world();
    expect((await w.selection.apply(owner, { action: "set", stage: "build", choice: { model: ref(OLD) }, expectedRevision: 0 }, { fresh: true })).ok).toBe(true);
    expect((await w.selection.apply(owner, { action: "set", stage: "code_review", choice: { model: ref(SOL) }, expectedRevision: await w.revision() }, { fresh: true })).ok).toBe(true);
    const models = async (): Promise<Record<string, string | undefined>> => Object.fromEntries(await Promise.all(STAGE_IDS.map(async (stage) => [stage, (await w.modelOf(stage, { reference: OLD }))?.model.modelId] as const)));
    const before = await models();
    const state = ModelSelectionStateSchema.parse(await w.selection.state());
    expect(state.setup).toEqual({ pattern: "customize", stepUp: true, implied: true });
    expect(before.build).toBe("acme-old");
    expect(before.code_review).toBe("acme-sol");
    await w.saveOk(setup("customize"));
    expect(await models()).toEqual(before);
    expect(ModelSelectionStateSchema.parse(await w.selection.state()).setup).toMatchObject({ pattern: "customize", slots: { strong: ref(SOL), fast: ref(TERRA) }, stepUp: true });
    expect(ModelSelectionStateSchema.parse(await w.selection.state()).setup).not.toHaveProperty("implied");
  });

  it("a company with no pins and no setup reads as no setup (nothing changes for it)", async () => {
    const w = world();
    expect(ModelSelectionStateSchema.parse(await w.selection.state()).setup).toEqual({ pattern: null, stepUp: true });
    expect(setupViewOf(undefined, false)).toEqual({ pattern: null, stepUp: true });
    expect((await w.modelOf("build"))?.model).toEqual(SOL);
  });

  it("the state shows the setup's picks with the words of every surface", async () => {
    const w = world();
    await w.saveOk(setup("balanced"));
    const state = ModelSelectionStateSchema.parse(await w.selection.state());
    const build = state.steps.find((step) => step.stage === "build")!;
    expect(build.effective?.pick).toMatchObject({ rule: "SETUP", setup: { pattern: "balanced", slot: "fast" } });
    expect(pickLine(build.effective!.pick!)).toMatch(/^Build: .+ \(from your Balanced setup \(Fast model\)\)$/u);
  });
});
