// The pick rule (model system design 3.6): the 18 rows that define it. Every model here has a plainly fake id; the rule names none.
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, latestPicks, modelPickLines, pickLine, type ModelRules, type RatingBand } from "@agentx/contracts";
import { pickModel, pinPick, weakerThanBuilder, type PickFact, type PickInput } from "../../packages/broker/src/core/model-selection/pick.js";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const DAY = 86_400_000;
type Bands = Partial<Record<"plan_check" | "code_review" | "security_review" | "build", RatingBand>>;
interface Spec { id: string; bands?: Bands; cost?: number; own?: boolean; source?: string; maker?: string; order?: number; score?: { caught: number; wrongBlocks: number }; retiresInDays?: number; refused?: boolean; works?: boolean }

function fact(spec: Spec): PickFact {
  const ratings: PickFact["ratings"] = {};
  for (const [job, band] of Object.entries(spec.bands ?? {})) {
    ratings[job as keyof Bands] = { band: band, source: "gating-test", ...(job === "code_review" && spec.score !== undefined ? { score: { caught: spec.score.caught, of: 10, wrongBlocks: spec.score.wrongBlocks, ofCorrect: 10 } } : {}) };
  }
  const cost = spec.cost ?? 1;
  return {
    model: { provider: "fakeco", modelId: spec.id }, source: spec.own === true ? (spec.source ?? "fakekey") : "rovara", ownKey: spec.own === true, works: spec.works ?? true,
    cost: { doing: cost, checking: cost }, ratings, ...(spec.maker === undefined ? {} : { maker: spec.maker }), ...(spec.order === undefined ? {} : { strengthOrder: spec.order }),
    ...(spec.retiresInDays === undefined ? {} : { endOfLifeAt: new Date(NOW + spec.retiresInDays * DAY).toISOString() }), ...(spec.refused === true ? { refused: true } : {}),
  };
}
const FULL: Bands = { build: "full", code_review: "full", security_review: "full", plan_check: "full" };
const LIGHT: Bands = { build: "light", code_review: "light", security_review: "light", plan_check: "light" };
const pick = (input: Partial<PickInput> & Pick<PickInput, "job" | "candidates">) => pickModel({ tier: "standard", reasons: [], docsOnly: false, rules: DEFAULT_MODEL_RULES, now: NOW, ...input });
const idOf = (outcome: ReturnType<typeof pickModel>): string | undefined => (outcome.ok ? outcome.fact.model.modelId : undefined);
const ruleOf = (outcome: ReturnType<typeof pickModel>): string | undefined => (outcome.ok ? outcome.pick.rule : undefined);

describe("the pick rule, the 18 rows of the design", () => {
  it("1. small, documents only: the builder scales down; both reviews stay on the full model", () => {
    const candidates = [fact({ id: "light-a", bands: LIGHT, cost: 1 }), fact({ id: "full-b", bands: FULL, cost: 5 })];
    const small = { tier: "small" as const, docsOnly: true, candidates };
    expect(idOf(pick({ ...small, job: "build" }))).toBe("light-a");
    expect(ruleOf(pick({ ...small, job: "build" }))).toBe("LOWER_COST_SMALL");
    for (const job of ["code_review", "security_review"] as const) expect(idOf(pick({ ...small, job, builder: { provider: "fakeco", modelId: "light-a" } }))).toBe("full-b");
    // The same change that is not documents only builds on a full model.
    expect(idOf(pick({ tier: "small", docsOnly: false, candidates, job: "build" }))).toBe("full-b");
  });
  it("2. standard: two full models, B scores higher and costs more: build on A, review on B", () => {
    const a = fact({ id: "full-a", bands: { ...FULL }, cost: 1, score: { caught: 6, wrongBlocks: 1 } });
    const b = fact({ id: "full-b", bands: { ...FULL }, cost: 5, score: { caught: 9, wrongBlocks: 1 } });
    expect(idOf(pick({ job: "build", candidates: [a, b] }))).toBe("full-a");
    const review = pick({ job: "code_review", candidates: [a, b], builder: a.model });
    expect(idOf(review)).toBe("full-b");
    expect(ruleOf(review)).toBe("STRONGER_THAN_BUILDER");
  });
  it("2b. standard: a cheaper model that scores BELOW the builder is never the checker while a model at least as strong is left", () => {
    const builder = fact({ id: "full-a", bands: { ...FULL }, cost: 3, score: { caught: 7, wrongBlocks: 1 } });
    const stronger = fact({ id: "full-b", bands: { ...FULL }, cost: 6, score: { caught: 9, wrongBlocks: 1 } });
    const weaker = fact({ id: "full-c", bands: { ...FULL }, cost: 1, score: { caught: 4, wrongBlocks: 1 } });
    const out = pick({ job: "code_review", candidates: [builder, weaker, stronger], builder: builder.model });
    expect(idOf(out)).toBe("full-b");
    expect(ruleOf(out)).toBe("STRONGER_THAN_BUILDER");
    // A model that scores the same as the builder is allowed (at least as strong), and is cheaper than the stronger one.
    const equal = fact({ id: "full-d", bands: { ...FULL }, cost: 2, score: { caught: 7, wrongBlocks: 1 } });
    expect(idOf(pick({ job: "code_review", candidates: [builder, weaker, equal, stronger], builder: builder.model }))).toBe("full-d");
  });
  it("3. risky: three full models, two within one case of the best: the cheaper of those two, with the tier's reason", () => {
    const best = fact({ id: "best", bands: FULL, cost: 9, score: { caught: 9, wrongBlocks: 0 } });
    const close = fact({ id: "close", bands: FULL, cost: 3, score: { caught: 8, wrongBlocks: 1 } });
    const far = fact({ id: "far", bands: FULL, cost: 1, score: { caught: 5, wrongBlocks: 2 } });
    const out = pick({ job: "code_review", tier: "risky", reasons: [{ code: "sensitive_path", path: "billing/charge.ts" }], candidates: [best, close, far], builder: { provider: "fakeco", modelId: "builder" } });
    expect(idOf(out)).toBe("close");
    expect(ruleOf(out)).toBe("STRONGEST_RISKY");
    expect(out.ok && out.pick.reasons).toEqual([{ code: "sensitive_path", path: "billing/charge.ts" }]);
  });
  it("4. only one full model: it reviews its own build and says so", () => {
    const only = fact({ id: "only", bands: FULL });
    const out = pick({ job: "code_review", candidates: [only, fact({ id: "light", bands: LIGHT })], builder: only.model });
    expect(idOf(out)).toBe("only");
    expect(ruleOf(out)).toBe("SAME_AS_BUILDER");
  });
  it("5. no full model for security review, one light: security review is notes only", () => {
    const out = pick({ job: "security_review", candidates: [fact({ id: "light", bands: { ...FULL, security_review: "light" } }), fact({ id: "none", bands: { ...FULL, security_review: "none" } })] });
    expect(idOf(out)).toBe("light");
    expect(ruleOf(out)).toBe("NOTES_ONLY_NO_RATED");
  });
  it("6. the own key has no full model; Rovara's AI is allowed and has one: Rovara's AI, and the pick says so", () => {
    const own = fact({ id: "own", own: true, bands: LIGHT, cost: 1 });
    const rovara = fact({ id: "hosted", bands: FULL, cost: 4 });
    const out = pick({ job: "code_review", candidates: [own, rovara] });
    expect(idOf(out)).toBe("hosted");
    expect(ruleOf(out)).toBe("ROVARA_AI_FALLBACK");
    expect(out.ok && out.pick.ownSource).toBe("fakekey");
  });
  const never: ModelRules = { ...DEFAULT_MODEL_RULES, rovaraAi: "never" };
  it("7. as 6, with Rovara's AI set to never: as 5", () => {
    const out = pick({ job: "code_review", rules: never, candidates: [fact({ id: "own", own: true, bands: LIGHT }), fact({ id: "hosted", bands: FULL })] });
    expect(idOf(out)).toBe("own");
    expect(ruleOf(out)).toBe("NOTES_ONLY_NO_RATED");
  });
  it("10. a pin whose model was refused for this company: the rule's own pick, saying what it stands in for (the service adds `insteadOf`)", () => {
    const refused = fact({ id: "pinned", bands: FULL, refused: true });
    const out = pick({ job: "code_review", candidates: [refused, fact({ id: "other", bands: FULL })] });
    expect(idOf(out)).toBe("other");
  });
  it("11. a maker not allowed is never picked, even when it is the only full model", () => {
    const rules: ModelRules = { ...DEFAULT_MODEL_RULES, makersAllowed: ["allowed-maker"] };
    const barred = fact({ id: "barred", bands: FULL, maker: "other-maker" });
    const light = fact({ id: "ok-light", bands: LIGHT, maker: "allowed-maker" });
    const out = pick({ job: "code_review", rules, candidates: [barred, light] });
    expect(idOf(out)).toBe("ok-light");
    expect(ruleOf(out)).toBe("NOTES_ONLY_NO_RATED");
    expect(pick({ job: "code_review", rules, candidates: [barred] }).ok).toBe(false);
  });
  it("12. a minimum tier of risky on a documents-only change: picked as risky", () => {
    const rules: ModelRules = { ...DEFAULT_MODEL_RULES, minimumTier: "risky" };
    const candidates = [fact({ id: "light", bands: LIGHT, cost: 1 }), fact({ id: "full", bands: FULL, cost: 5 })];
    const build = pick({ job: "build", tier: "small", docsOnly: true, rules, candidates });
    expect(idOf(build)).toBe("full");
    expect(build.ok && build.pick.tier).toBe("risky");
    const review = pick({ job: "code_review", tier: "small", docsOnly: true, rules, candidates, builder: { provider: "fakeco", modelId: "builder" } });
    expect(ruleOf(review)).toBe("STRONGEST_RISKY");
  });
  it("13. a task already built on A, and A's price rises above B's: still A", () => {
    const a = fact({ id: "a", bands: FULL, cost: 1 });
    const first = pick({ job: "build", candidates: [a, fact({ id: "b", bands: FULL, cost: 2 })] });
    expect(idOf(first)).toBe("a");
    const dearer = fact({ id: "a", bands: FULL, cost: 9 });
    const again = pick({ job: "build", candidates: [dearer, fact({ id: "b", bands: FULL, cost: 2 })], earlier: first.ok ? first.pick : undefined });
    expect(idOf(again)).toBe("a");
    // Without the earlier pick the dearer model would lose.
    expect(idOf(pick({ job: "build", candidates: [dearer, fact({ id: "b", bands: FULL, cost: 2 })] }))).toBe("b");
  });
  it("14. the tier rises from standard to risky after the build: the reviews are picked as risky; the build's pick is unchanged", () => {
    const cheap = fact({ id: "cheap", bands: FULL, cost: 1, score: { caught: 5, wrongBlocks: 1 } });
    const strong = fact({ id: "strong", bands: FULL, cost: 8, score: { caught: 9, wrongBlocks: 0 } });
    const candidates = [cheap, strong];
    const built = pick({ job: "build", candidates });
    const reviewStandard = pick({ job: "code_review", candidates, builder: cheap.model });
    expect(ruleOf(reviewStandard)).toBe("STRONGER_THAN_BUILDER");
    const risen = pick({ job: "code_review", tier: "risky", candidates, builder: cheap.model, earlier: reviewStandard.ok ? reviewStandard.pick : undefined });
    expect(ruleOf(risen)).toBe("STRONGEST_RISKY");
    const buildAgain = pick({ job: "build", tier: "risky", candidates, earlier: built.ok ? built.pick : undefined });
    expect(buildAgain.ok && built.ok && buildAgain.pick).toEqual(built.ok ? built.pick : undefined);
  });
  it("15. a model that retires in 5 days is not picked by Rovara", () => {
    const retiring = fact({ id: "retiring", bands: FULL, cost: 1, retiresInDays: 5 });
    const steady = fact({ id: "steady", bands: FULL, cost: 3, retiresInDays: 60 });
    expect(idOf(pick({ job: "build", candidates: [retiring, steady] }))).toBe("steady");
    expect(pick({ job: "build", candidates: [retiring] }).ok).toBe(false);
  });
  it("16. the same inputs twice, candidates in another order: the same pick", () => {
    const candidates = [
      fact({ id: "m1", bands: FULL, cost: 2, score: { caught: 8, wrongBlocks: 1 } }), fact({ id: "m2", bands: FULL, cost: 2, score: { caught: 8, wrongBlocks: 1 } }),
      fact({ id: "m3", bands: LIGHT, cost: 1 }), fact({ id: "m4", bands: FULL, cost: 2, own: true }), fact({ id: "m5", bands: FULL, cost: 3, score: { caught: 9, wrongBlocks: 0 } }),
    ];
    for (const job of ["build", "code_review", "security_review", "plan_check"] as const) {
      for (const tier of ["small", "standard", "risky"] as const) {
        const one = pick({ job, tier, candidates, builder: { provider: "fakeco", modelId: "builder" } });
        const two = pick({ job, tier, candidates: [...candidates].reverse(), builder: { provider: "fakeco", modelId: "builder" } });
        expect(one).toEqual(two);
      }
    }
  });
  it("17. no model can build: no pick", () => {
    expect(pick({ job: "build", candidates: [] }).ok).toBe(false);
    expect(pick({ job: "build", candidates: [fact({ id: "down", bands: FULL, works: false }), fact({ id: "unpriced", bands: FULL, cost: undefined as never })].map((entry, at) => (at === 1 ? { ...entry, cost: undefined } : entry)) }).ok).toBe(false);
  });
  it("18. a low budget: the same picks as with a full one (the rule has no budget input)", () => {
    const candidates = [fact({ id: "cheap", bands: LIGHT, cost: 1 }), fact({ id: "full", bands: FULL, cost: 9 })];
    const input = { job: "code_review" as const, candidates, builder: { provider: "fakeco", modelId: "builder" } };
    expect(idOf(pick(input))).toBe("full");
    expect(Object.keys(input)).not.toContain("budget");
  });
  it("a doing job with nothing rated takes the next band down", () => {
    const out = pick({ job: "build", candidates: [fact({ id: "light", bands: { build: "light" } }), fact({ id: "none", bands: {} })] });
    expect(idOf(out)).toBe("light");
    expect(ruleOf(out)).toBe("NEXT_BEST_DOING");
  });
  it("a person's change for the task: stronger checks, lower cost, one model for one job", () => {
    const candidates = [fact({ id: "light", bands: LIGHT, cost: 1 }), fact({ id: "full", bands: FULL, cost: 5, score: { caught: 9, wrongBlocks: 0 } }), fact({ id: "full2", bands: FULL, cost: 2, score: { caught: 5, wrongBlocks: 2 } })];
    const by = { by: "Priya", at: "2026-12-06T10:00:00.000Z" };
    const lower = pick({ job: "build", candidates, change: { mode: "lower_cost", ...by } });
    expect(idOf(lower)).toBe("light");
    expect(lower.ok && lower.pick).toMatchObject({ rule: "CHANGED_FOR_TASK", by: "task_override", who: by });
    const stronger = pick({ job: "code_review", candidates, change: { mode: "stronger_checks", ...by }, builder: { provider: "fakeco", modelId: "builder" } });
    expect(stronger.ok && stronger.pick.tier).toBe("risky");
    const one = pick({ job: "code_review", candidates, change: { mode: "one_job", job: "code_review", model: { provider: "fakeco", modelId: "full2" }, ...by } });
    expect(idOf(one)).toBe("full2");
    // A job the change does not name is picked as usual; a named model the rules bar is not taken.
    expect(ruleOf(pick({ job: "build", candidates, change: { mode: "one_job", job: "code_review", model: { provider: "fakeco", modelId: "full2" }, ...by } }))).not.toBe("CHANGED_FOR_TASK");
    const barred = pick({ job: "code_review", rules: { ...DEFAULT_MODEL_RULES, makersAllowed: ["nobody"] }, candidates, change: { mode: "one_job", job: "code_review", model: { provider: "fakeco", modelId: "full2" }, ...by } });
    expect(barred.ok).toBe(false);
    // A person who names another model for a job overrides the pick the job already made.
    const earlier = pick({ job: "code_review", candidates });
    const changed = pick({ job: "code_review", candidates, earlier: earlier.ok ? earlier.pick : undefined, change: { mode: "one_job", job: "code_review", model: { provider: "fakeco", modelId: "light" }, ...by } });
    expect(idOf(changed)).toBe("light");
  });
  it("a pin is recorded in its own words", () => {
    const model = { provider: "fakeco", modelId: "pinned" };
    const base = { job: "security_review" as const, tier: "standard" as const, reasons: [], fact: undefined, model, source: "rovara" };
    expect(pinPick({ ...base, pin: { by: "Ana", at: "2026-12-01T00:00:00.000Z" } }).rule).toBe("PINNED");
    expect(pinPick({ ...base, pin: { by: "Ana", at: "2026-12-01T00:00:00.000Z", keptFromBefore: true } }).rule).toBe("KEPT_FROM_BEFORE");
    expect(pinPick({ ...base, pin: { by: "Ana", at: "2026-12-01T00:00:00.000Z", accept: { by: "Priya", at: "2026-12-02T00:00:00.000Z", wordsVersion: 1 } } })).toMatchObject({ rule: "BELOW_BAR_ACCEPTED", who: { by: "Priya" } });
  });
});

describe("checkers stronger than the builder, everywhere; a person's lower cost; a documents-only builder (final review)", () => {
  const by = { by: "Priya", at: "2026-12-06T10:00:00.000Z" };
  const builder = fact({ id: "strong-builder", bands: FULL, cost: 6, score: { caught: 9, wrongBlocks: 0 } });
  const weaker = fact({ id: "weaker-full", bands: FULL, cost: 1, score: { caught: 5, wrongBlocks: 1 } });
  const stronger = fact({ id: "stronger-full", bands: FULL, cost: 8, score: { caught: 10, wrongBlocks: 0 } });
  const unrated = fact({ id: "unrated-one", bands: {}, cost: 1 });

  it("a person's one-job change that names a checker WEAKER than the builder is not taken: the rule picks, and the task says which model was not used and why", () => {
    const candidates = [builder, weaker, stronger, unrated];
    const named = pick({ job: "code_review", candidates, builder: builder.model, change: { mode: "one_job", job: "code_review", model: weaker.model, ...by } });
    expect(idOf(named)).toBe("stronger-full");
    expect(named.ok && named.pick).toMatchObject({ by: "rovara", insteadOf: { model: "fakeco/weaker-full", why: "weaker_than_builder" } });
    expect(named.ok && pickLine(named.pick)).toMatch(/was not used: it is a weaker checker than the model it checks\)$/u);
    // One at least as strong as the builder is taken as named.
    const fine = pick({ job: "code_review", candidates, builder: builder.model, change: { mode: "one_job", job: "code_review", model: stronger.model, ...by } });
    expect(fine.ok && fine.pick).toMatchObject({ rule: "CHANGED_FOR_TASK", by: "task_override" });
    // A named checker below the bar is not "weaker": it runs, and the gate makes it notes only (an owner's accept is the one way it blocks).
    const notes = pick({ job: "security_review", candidates, builder: builder.model, change: { mode: "one_job", job: "security_review", model: unrated.model, ...by } });
    expect(idOf(notes)).toBe("unrated-one");
    expect(weakerThanBuilder(unrated, builder, "security_review")).toBe(false);
    expect(weakerThanBuilder(weaker, builder, "code_review")).toBe(true);
    expect(weakerThanBuilder(weaker, builder, "build")).toBe(false);
    expect(weakerThanBuilder(builder, builder, "code_review")).toBe(false);
  });

  it("lower cost for one task: the build may take a light model at ANY tier and says it was the person's choice; every check stays at full strength", () => {
    const light = fact({ id: "light-cheap", bands: LIGHT, cost: 0 });
    const full = fact({ id: "full-mid", bands: FULL, cost: 3, score: { caught: 8, wrongBlocks: 0 } });
    const best = fact({ id: "full-best", bands: FULL, cost: 7, score: { caught: 10, wrongBlocks: 0 } });
    const candidates = [light, full, best];
    const change = { mode: "lower_cost" as const, ...by };
    const reasons = [{ code: "sensitive_path", path: "billing/charge.ts" }];
    const built = pick({ job: "build", tier: "risky", reasons, candidates, change });
    expect(idOf(built)).toBe("light-cheap");
    expect(built.ok && built.pick).toMatchObject({ rule: "CHANGED_FOR_TASK", by: "task_override", who: by, tier: "risky", band: "light" });
    expect(built.ok && pickLine(built.pick)).toContain("changed for this task by Priya");
    for (const job of ["plan_check", "code_review", "security_review"] as const) {
      const check = pick({ job, tier: "risky", reasons, candidates, change, builder: light.model });
      expect(check.ok && check.pick).toMatchObject({ band: "full", by: "rovara", rule: "STRONGEST_RISKY" });
      // The strongest group by score where the job has scores (code review here), else every full model: never the light one.
      expect(idOf(check)).toBe(job === "code_review" ? "full-best" : "full-mid");
    }
    // At a standard tier too: the checks are full, never the light model.
    expect(idOf(pick({ job: "code_review", candidates, change, builder: light.model }))).not.toBe("light-cheap");
  });

  it("documents only, read from the plan: the builder scales down; when the final diff is not documents only the checks are full and the task still says the build was scaled down", () => {
    const light = fact({ id: "light-cheap", bands: LIGHT, cost: 0 });
    const full = fact({ id: "full-mid", bands: FULL, cost: 3, score: { caught: 8, wrongBlocks: 0 } });
    const best = fact({ id: "full-best", bands: FULL, cost: 7, score: { caught: 10, wrongBlocks: 0 } });
    const candidates = [light, full, best];
    const build = pick({ job: "build", tier: "small", docsOnly: true, candidates });
    expect(build.ok && build.pick).toMatchObject({ rule: "LOWER_COST_SMALL", band: "light" });
    // The diff touches code: the change is standard now. The build is not redone (step 1 keeps it); the reviews are full.
    const kept = pick({ job: "build", tier: "standard", docsOnly: false, candidates, earlier: build.ok ? build.pick : undefined });
    expect(idOf(kept)).toBe("light-cheap");
    const review = pick({ job: "code_review", tier: "standard", docsOnly: false, candidates, builder: light.model });
    const security = pick({ job: "security_review", tier: "standard", docsOnly: false, candidates, builder: light.model });
    for (const check of [review, security]) expect(check.ok && check.pick.band).toBe("full");
    const lines = modelPickLines(latestPicks([build.ok && build.pick, review.ok && review.pick, security.ok && security.pick]));
    expect(lines[0]).toMatch(/^Build: .+ \(lower-cost model; this change is documents only\)$/u);
    expect(lines).toHaveLength(3);
  });
});
