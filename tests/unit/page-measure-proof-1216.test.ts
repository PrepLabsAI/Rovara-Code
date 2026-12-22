// BV1 (DEEP-DIVE-BROWSER-VERIFICATION 6.3, 6.4, 7): the old-and-new proof rule of measure checks. Proven needs a recomputed failure of a positive assertion on the base, a recomputed pass of every linked assertion on the change at
// the named screen size, a caught canary where the policy asks one, and enough independent reviews that agree. Each path to every other result is walked, and a seeded sweep checks the rule against an independent oracle: no
// combination of outcomes, canaries and reviews gives Proven without all four.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, PAGE_MEASURE_PROOF_REASONS, PAGE_MEASURE_PROOF_WORDS, PageMeasureCheckSchema, PageMeasurePolicySchema, PageMeasureReviewVerdictSchema, judgePageMeasureSide, pageMeasureAssertionsOf,
  pageMeasureProofOf, pageMeasureReviewInputOf, pageViewportSizeOf, type PageMeasureCheck, type PageMeasureOutcome, type PageMeasurePolicy, type PageMeasureProofInput, type PageMeasureReviewVerdict, type PageMeasureRun,
  type PageMeasureSide, type PageMeasuredValue,
} from "@agentx/contracts";

const policy = DEFAULT_PAGE_MEASURE_POLICY;
const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1280, height: 720 };
const badge = { role: "status", name: "SHIPPED", exact: true, caseSensitive: true } as const;
const claim = { claimId: "R2", text: "The shipped badge is green" };

const check = (value: Record<string, unknown>): PageMeasureCheck => PageMeasureCheckSchema.parse({ id: "pm1", proves: ["R2"], route: "/orders", ...value });
const greenBadge = check({ viewport: { preset: "phone" }, expect: [{ kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: { family: "green" } } }] });
const twice = (read: PageMeasuredValue): PageMeasuredValue[] => [read, read];
const side = (result: "pass" | "fail", read: PageMeasuredValue): PageMeasureSide => ({ result, reads: twice(read) });
const GREEN: PageMeasuredValue = { type: "colour", colour: { r: 22, g: 163, b: 74, alpha: 1 } };
const NONE: PageMeasuredValue = { type: "colour", colour: { r: 0, g: 0, b: 0, alpha: 0 } };
const outcome = (id: string, before: PageMeasureSide, after: PageMeasureSide, extra: Partial<PageMeasureOutcome> = {}): PageMeasureOutcome => ({ id, viewport: PHONE, before, after, ...extra });
const run = (outcomes: PageMeasureOutcome[], policyId = policy.id): PageMeasureRun => ({ schemaVersion: "page-measure-run/v1", policyId, outcomes });
type Reviewed = Extract<PageMeasureReviewVerdict, { status: "reviewed" }>;
const agrees = (checkIds = ["pm1"], reviewerId = "review-call-1"): Reviewed => ({ status: "reviewed", claimId: "R2", reviewerId, policyId: policy.id, verdict: "agrees", checkIds });
const proof = (input: Partial<PageMeasureProofInput>) => pageMeasureProofOf({ checks: [greenBadge], claims: [claim], run: undefined, reviews: undefined, notReviewers: ["builder-call", "planner-call"], policy, ...input })[0];
const w6Run = (extra: Partial<PageMeasureOutcome> = { canary: "caught" }) => run([outcome("pm1.1", side("fail", NONE), side("pass", GREEN), extra)]);

describe("Proven: measured failing before, passing now, canary caught, reviewed", () => {
  it("W6 row 2: no colour on the old page, green on the change at 375 px", () => {
    expect(proof({ run: w6Run(), reviews: [agrees()] })).toEqual({ claimId: "R2", result: "proven", reason: "failed_before_passes_now", checkIds: ["pm1"] });
  });
  it("W6 row 1: an exact, case-sensitive text that the old lowercase page fails", () => {
    const upper = check({ id: "pm1", expect: [{ kind: "text", by: { role: "status", name: "Order 7" }, equals: "SHIPPED" }] });
    const flagRun = run([{ id: "pm1.1", viewport: DESKTOP, before: side("fail", { type: "flag", value: false }), after: side("pass", { type: "flag", value: true }) }]);
    expect(proof({ checks: [upper], run: flagRun, reviews: [agrees()] })?.result).toBe("proven");
  });
  it("W6 row 3: no sideways scrolling at 375 px", () => {
    const fits = check({ viewport: { preset: "phone" }, expect: [{ kind: "fits" }] });
    const fitsRun = run([outcome("pm1.1", side("fail", { type: "overflow", scrollWidth: 620, clientWidth: 375, inside: [] }), side("pass", { type: "overflow", scrollWidth: 375, clientWidth: 375, inside: [] }), { canary: "caught" })]);
    expect(proof({ checks: [fits], run: fitsRun, reviews: [agrees()] })?.result).toBe("proven");
  });
  it("names only the witnesses: a linked check that passed on both sides does not carry the proof", () => {
    const visible = check({ id: "pm2", viewport: { preset: "phone" }, expect: [{ kind: "visible", by: badge }] });
    const both = run([outcome("pm1.1", side("fail", NONE), side("pass", GREEN), { canary: "caught" }), outcome("pm2.1", side("pass", { type: "flag", value: true }), side("pass", { type: "flag", value: true }))]);
    expect(proof({ checks: [greenBadge, visible], run: both, reviews: [agrees(["pm1", "pm2"])] })).toMatchObject({ result: "proven", checkIds: ["pm1"] });
  });
});

describe("rule 1: the change", () => {
  it("a failure on the change is the requirement's failure", () => {
    expect(proof({ run: run([outcome("pm1.1", side("fail", NONE), side("fail", NONE))]), reviews: [agrees()] })).toMatchObject({ result: "failed", reason: "candidate_failed" });
  });
  it("a sign-in wall on the change is couldn't check, not a failure", () => {
    expect(proof({ run: run([outcome("pm1.1", side("fail", NONE), { result: "could_not_check", reason: "needs_sign_in" })]) })).toMatchObject({ result: "could_not_check", reason: "needs_sign_in" });
  });
  it("a missing outcome, an unstable or too-short read, or a result that disagrees with its reads is couldn't check, with the reason", () => {
    expect(proof({ run: run([]) })).toMatchObject({ result: "could_not_check", reason: "candidate_not_run", detail: "not_run" });
    expect(proof({ run: run([outcome("pm1.1", side("fail", NONE), { result: "pass", reads: [GREEN, NONE] }, { canary: "caught" })]), reviews: [agrees()] })).toMatchObject({ reason: "candidate_unreadable", detail: "unstable_read" });
    expect(proof({ run: run([outcome("pm1.1", side("fail", NONE), { result: "pass", reads: [GREEN] }, { canary: "caught" })]), reviews: [agrees()] })).toMatchObject({ reason: "candidate_unreadable", detail: "too_few_reads" });
    expect(proof({ run: run([outcome("pm1.1", side("fail", NONE), side("pass", NONE), { canary: "caught" })]), reviews: [agrees()] })).toMatchObject({ reason: "candidate_unreadable", detail: "result_disagrees" });
  });
  // FX3 item 2 (beta 12-22): the LA task's phone check ran, and one part read "more than one match"; the row said "the check did not run on the change". Kills: any read that was taken but gave no clear result worded as not run.
  it("a side that ran but could not read one clear result is never worded 'did not run'", () => {
    const many = outcome("pm1.1", side("fail", NONE), { result: "could_not_check", reason: "matches_differ" }, { canary: "caught" });
    expect(proof({ run: run([many]), reviews: [agrees()] })).toMatchObject({ result: "could_not_check", reason: "candidate_unreadable", detail: "matches_differ" });
    expect(PAGE_MEASURE_PROOF_WORDS.candidate_unreadable).not.toMatch(/did not run|not run/u);
    expect(PAGE_MEASURE_PROOF_WORDS.candidate_unreadable).toBe("Couldn't check: the browser check ran on the change but could not read one clear result");
    for (const reason of ["unstable_read", "animation_running", "fonts_not_loaded", "page_not_painted", "unparsed_value", "step_not_actionable", "canvas_content"] as const) {
      expect(proof({ run: run([outcome("pm1.1", side("fail", NONE), { result: "could_not_check", reason })]), reviews: [agrees()] }), reason).toMatchObject({ result: "could_not_check", reason: "candidate_unreadable" });
    }
  });
  // Kills: the split swallowing a side that was never taken (no read, out of time, app down): it keeps "did not run", and wins over an unreadable part.
  it("a side never taken keeps 'did not run on the change', even beside an unreadable part", () => {
    for (const reason of ["not_run", "out_of_time", "app_not_started"] as const) {
      expect(proof({ run: run([outcome("pm1.1", side("fail", NONE), { result: "could_not_check", reason })]), reviews: [agrees()] }), reason).toMatchObject({ result: "could_not_check", reason: "candidate_not_run" });
    }
    const both = run([outcome("pm1.1", side("fail", NONE), { result: "could_not_check", reason: "matches_differ" }), outcome("pm1.2", side("fail", NONE), { result: "could_not_check", reason: "out_of_time" })]);
    expect(proof({ checks: [check({ viewport: { preset: "phone" }, expect: [{ kind: "visible", by: badge }, { kind: "visible", by: badge }] })], run: both })).toMatchObject({ reason: "candidate_not_run" });
  });
  // Kills: the new reason lifting a result: it is couldn't check on both sides, and nothing about it can be Proven.
  it("an unreadable side is never a pass or a failure", () => {
    const base = outcome("pm1.1", { result: "could_not_check", reason: "matches_differ" }, side("pass", GREEN), { canary: "caught" });
    expect(proof({ run: run([base]), reviews: [agrees()] })).toMatchObject({ result: "could_not_check", reason: "base_unreadable", detail: "matches_differ" });
    expect(PAGE_MEASURE_PROOF_WORDS.base_unreadable).toBe("Couldn't check: the browser check ran on the unchanged code but could not read one clear result");
  });
  it("a phone requirement read at a desktop size (or any size the check did not name) is couldn't check", () => {
    const desktopRun = run([{ ...outcome("pm1.1", side("fail", NONE), side("pass", GREEN), { canary: "caught" }), viewport: DESKTOP }]);
    expect(proof({ run: desktopRun, reviews: [agrees()] })).toMatchObject({ result: "could_not_check", reason: "candidate_not_run", detail: "viewport_mismatch" });
  });
  it("no run is couldn't check, with the pack's reason when it gives one", () => {
    expect(proof({})).toMatchObject({ result: "could_not_check", reason: "candidate_not_run" });
    expect(proof({ notRun: "app_not_started" })).toMatchObject({ result: "could_not_check", reason: "app_not_started" });
  });
});

describe("rule 2: the old code", () => {
  it("a pass on the old code is not proven", () => {
    expect(proof({ run: run([outcome("pm1.1", side("pass", GREEN), side("pass", GREEN), { canary: "caught" })]), reviews: [agrees()] })).toMatchObject({ result: "checked_not_proven", reason: "passes_without_change" });
  });
  it("a crash, an unstable read or a disagreeing result on the old code is couldn't check, never the witness", () => {
    for (const before of [{ result: "could_not_check", reason: "page_not_painted" }, { result: "fail", reads: [NONE, GREEN] }, { result: "fail", reads: twice(GREEN) }] as PageMeasureSide[]) {
      expect(proof({ run: run([outcome("pm1.1", before, side("pass", GREEN), { canary: "caught" })]), reviews: [agrees()] }), JSON.stringify(before)).toMatchObject({ result: "could_not_check", reason: "base_unreadable" });
    }
  });
  it("a translucent or border colour on the old code is couldn't check", () => {
    const translucent: PageMeasuredValue = { type: "colour", colour: { r: 220, g: 38, b: 38, alpha: 0.5 } };
    expect(proof({ run: run([outcome("pm1.1", side("fail", translucent), side("pass", GREEN), { canary: "caught" })]), reviews: [agrees()] })).toMatchObject({ result: "could_not_check", reason: "base_unreadable", detail: "not_opaque" });
  });
  it("a negative assertion alone never proves", () => {
    const hidden = check({ viewport: { preset: "phone" }, expect: [{ kind: "hidden", by: badge }] });
    expect(proof({ checks: [hidden], run: run([outcome("pm1.1", side("fail", { type: "flag", value: true }), side("pass", { type: "absent", what: "element" }))]), reviews: [agrees()] })).toMatchObject({ result: "checked_not_proven", reason: "negative_only" });
  });
});

describe("rule 3: the live canary", () => {
  it("style and fits need a caught canary under the default policy", () => {
    expect(proof({ run: w6Run({ canary: "not_caught" }), reviews: [agrees()] })).toMatchObject({ result: "checked_not_proven", reason: "canary_not_caught" });
    expect(proof({ run: w6Run({ canary: "not_run" }), reviews: [agrees()] })).toMatchObject({ result: "could_not_check", reason: "canary_not_run" });
    expect(proof({ run: w6Run({}), reviews: [agrees()] })).toMatchObject({ result: "could_not_check", reason: "canary_not_run" });
  });
  it("a kind with no general mutation needs none", () => {
    const right = check({ viewport: { preset: "phone" }, expect: [{ kind: "layout", by: badge, test: { op: "inViewportHalf", half: "right" } }] });
    const boxes = (x: number): PageMeasuredValue => ({ type: "boxes", subject: { x, y: 0, width: 50, height: 20 }, viewport: PHONE });
    expect(proof({ checks: [right], run: run([outcome("pm1.1", side("fail", boxes(10)), side("pass", boxes(300)))]), reviews: [agrees()] })?.result).toBe("proven");
  });
  it("the canary is a floor: no policy can leave it out for style or fits", () => {
    expect(PageMeasurePolicySchema.safeParse({ ...policy, id: "page-measure-policy/no-canary", canaryRequiredFor: [] }).success).toBe(false);
    expect(PageMeasurePolicySchema.safeParse({ ...policy, id: "page-measure-policy/style-only", canaryRequiredFor: ["style"] }).success).toBe(false);
  });
  it("a missed canary on ANY linked style or fits assertion blocks Proven, even when another assertion is the witness", () => {
    const shown = check({ id: "pm2", viewport: { preset: "phone" }, expect: [{ kind: "visible", by: badge }] });
    const both = (canary: "not_caught" | "not_run" | undefined) => run([
      outcome("pm1.1", side("pass", GREEN), side("pass", GREEN), canary === undefined ? {} : { canary }),
      outcome("pm2.1", side("fail", { type: "flag", value: false }), side("pass", { type: "flag", value: true })),
    ]);
    const reviewed = [agrees(["pm1", "pm2"])];
    expect(proof({ checks: [greenBadge, shown], run: both("not_caught"), reviews: reviewed })).toMatchObject({ result: "checked_not_proven", reason: "canary_not_caught" });
    expect(proof({ checks: [greenBadge, shown], run: both("not_run"), reviews: reviewed })).toMatchObject({ result: "could_not_check", reason: "canary_not_run" });
    expect(proof({ checks: [greenBadge, shown], run: both(undefined), reviews: reviewed })).toMatchObject({ result: "could_not_check", reason: "canary_not_run" });
  });
});

describe("rule 4: the independent review", () => {
  const proven = (reviews: PageMeasureReviewVerdict[], using: PageMeasurePolicy = policy) => proof({ policy: using, run: run(w6Run().outcomes, using.id), reviews: reviews.map((review) => (review.status === "reviewed" ? { ...review, policyId: using.id } : review)) });
  it("no review, a review not asked, or a review not set up is couldn't check", () => {
    expect(proof({ run: w6Run() })).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
    expect(proven([{ status: "not_asked", claimId: "R2" }])).toMatchObject({ reason: "review_not_asked" });
    expect(proven([{ status: "not_set_up", claimId: "R2" }])).toMatchObject({ reason: "review_not_set_up" });
  });
  it("one qualifying disagreement is not proven, even beside agreements", () => {
    expect(proven([agrees(), { ...agrees(["pm1"], "review-call-2"), verdict: "disagrees" }])).toMatchObject({ result: "checked_not_proven", reason: "review_disagrees" });
  });
  it("the builder's or the planner's word never counts, for or against", () => {
    expect(proven([agrees(["pm1"], "builder-call")])).toMatchObject({ reason: "review_not_asked" });
    expect(proven([agrees(), { ...agrees(["pm1"], "planner-call"), verdict: "disagrees" }])).toMatchObject({ result: "proven" });
  });
  it("a review of other checks, of another requirement, or under another policy does not count", () => {
    expect(proven([agrees(["pm2"])])).toMatchObject({ reason: "review_not_asked" });
    expect(proven([agrees(["pm1", "pm2"])])).toMatchObject({ reason: "review_not_asked" });
    expect(proven([{ ...agrees(), claimId: "R9" }])).toMatchObject({ reason: "review_not_asked" });
    expect(proof({ run: w6Run(), reviews: [{ ...agrees(), policyId: "page-measure-policy/old" }] })).toMatchObject({ reason: "review_not_asked" });
  });
  it("the review count is data: two required needs two distinct reviewers", () => {
    const two = PageMeasurePolicySchema.parse({ ...policy, id: "page-measure-policy/two-reviews", review: { reviewsRequired: 2 } });
    expect(proven([agrees(), agrees()], two)).toMatchObject({ reason: "review_not_asked" });
    expect(proven([agrees(), agrees(["pm1"], "review-call-2")], two)).toMatchObject({ result: "proven" });
  });
  it("the verdict schema refuses a free-text verdict and an unknown status", () => {
    expect(PageMeasureReviewVerdictSchema.safeParse(agrees()).success).toBe(true);
    expect(PageMeasureReviewVerdictSchema.safeParse({ ...agrees(), verdict: "looks right" }).success).toBe(false);
    expect(PageMeasureReviewVerdictSchema.safeParse({ ...agrees(), note: "the badge is green" }).success).toBe(false);
    expect(PageMeasureReviewVerdictSchema.safeParse({ status: "skipped", claimId: "R2" }).success).toBe(false);
  });
  it("the review input holds the requirement, the typed checks with pixel sizes, and both sides' reads, for the linked checks only", () => {
    const unrelated = check({ id: "pm2", proves: ["R5"], expect: [{ kind: "visible", by: badge }] });
    const input = pageMeasureReviewInputOf({ claim, checks: [greenBadge, unrelated], run: run([...w6Run().outcomes, { ...outcome("pm2.1", side("pass", { type: "flag", value: true }), side("pass", { type: "flag", value: true })), viewport: DESKTOP }]), policy });
    expect(input?.checks.map((entry) => [entry.id, entry.viewport])).toEqual([["pm1", PHONE]]);
    expect(input?.measured.map((entry) => [entry.id, entry.before.result, entry.after.result, entry.canary])).toEqual([["pm1.1", "fail", "pass", "caught"]]);
    expect(Object.keys(input ?? {}).sort()).toEqual(["checks", "claimId", "measured", "policyId", "requirement", "schemaVersion"]);
    expect(pageMeasureReviewInputOf({ claim: { claimId: "R7", text: "x" }, checks: [greenBadge], run: undefined, policy })).toBeUndefined();
  });
});

describe("rule 5 and the policy in use", () => {
  it("a run judged under another policy is couldn't check", () => {
    expect(proof({ run: run(w6Run().outcomes, "page-measure-policy/v0"), reviews: [agrees()] })).toMatchObject({ result: "could_not_check", reason: "policy_mismatch" });
  });
  it("a colour word or screen size the policy does not define is couldn't check, never a pass", () => {
    const mauve = check({ viewport: { preset: "phone" }, expect: [{ kind: "style", by: badge, property: "color", test: { op: "colourIs", colour: { family: "mauve" } } }] });
    expect(proof({ checks: [mauve], run: w6Run(), reviews: [agrees()] })).toMatchObject({ result: "could_not_check", reason: "unknown_policy_term" });
    const watch = check({ viewport: { preset: "watch" }, expect: [{ kind: "visible", by: badge }] });
    expect(proof({ checks: [watch], run: w6Run(), reviews: [agrees()] })).toMatchObject({ result: "could_not_check", reason: "unknown_policy_term" });
  });
  it("one verdict per claim with a linked check, in claim order", () => {
    const verdicts = pageMeasureProofOf({ checks: [greenBadge, check({ id: "pm2", proves: ["R1"], expect: [{ kind: "visible", by: badge }] })], claims: [{ claimId: "R1", text: "a" }, { claimId: "R3", text: "b" }, claim], run: undefined, reviews: undefined, notReviewers: [], policy });
    expect(verdicts.map((entry) => entry.claimId)).toEqual(["R1", "R2"]);
  });
  it("every reason has a fixed sentence; a couldn't-check reason reads Couldn't check (candidate_not_run keeps rung 2's sentence)", () => {
    expect(PAGE_MEASURE_PROOF_WORDS.candidate_not_run).toBe("Browser check: the check did not run on the change");
    for (const reason of PAGE_MEASURE_PROOF_REASONS) expect(PAGE_MEASURE_PROOF_WORDS[reason].length).toBeGreaterThan(10);
    for (const reason of ["base_not_run", "candidate_unreadable", "base_unreadable", "policy_mismatch", "unknown_policy_term", "canary_not_run", "review_not_asked", "review_not_set_up", "needs_sign_in", "app_not_started", "no_page_to_open"] as const) {
      expect(PAGE_MEASURE_PROOF_WORDS[reason].startsWith("Couldn't check")).toBe(true);
    }
  });
});

describe("no false Proven (seeded sweep against an independent oracle)", () => {
  let seed = 20_261_216;
  // mulberry32: integer arithmetic only, so the sequence is the same on every machine.
  const next = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; };
  const pickOne = <T,>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
  const flagChecks = [
    check({ id: "pm1", viewport: { preset: "phone" }, expect: [{ kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: { family: "green" } } }, { kind: "hidden", by: { text: "Loading" } }] }),
    check({ id: "pm2", expect: [{ kind: "visible", by: badge }] }),
  ];
  const reads: PageMeasuredValue[] = [GREEN, NONE, { type: "colour", colour: { r: 220, g: 38, b: 38, alpha: 1 } }, { type: "colour", colour: { r: 22, g: 163, b: 74, alpha: 0.5 } }, { type: "flag", value: true }, { type: "flag", value: false }, { type: "absent", what: "element" }];
  // Half the sides are coherent for their assertion (the read that passes or fails it, read twice), so that the sweep reaches Proven often; the rest are anything.
  const coherent: Record<string, { pass: PageMeasuredValue; fail: PageMeasuredValue }> = {
    "pm1.1": { pass: GREEN, fail: NONE }, "pm1.2": { pass: { type: "absent", what: "element" }, fail: { type: "flag", value: true } }, "pm2.1": { pass: { type: "flag", value: true }, fail: { type: "flag", value: false } },
  };
  const randomSide = (id: string): PageMeasureSide => {
    const roll = next();
    if (roll < 0.5) { const result = pickOne(["pass", "fail"] as const); return side(result, coherent[id]![result]); }
    if (roll < 0.6) return { result: "could_not_check", reason: pickOne(["not_run", "needs_sign_in", "unstable_read", "page_not_painted"] as const) };
    const first = pickOne(reads);
    const reads2 = roll < 0.65 ? [first] : roll < 0.7 ? [first, pickOne(reads)] : [first, first];
    return { result: pickOne(["pass", "fail"] as const), reads: reads2 };
  };
  const randomReviews = (): PageMeasureReviewVerdict[] => Array.from({ length: Math.floor(next() * 3) }, () => pickOne<PageMeasureReviewVerdict>([
    agrees(["pm1", "pm2"]), agrees(["pm1", "pm2"], "review-call-2"), { ...agrees(["pm1", "pm2"]), verdict: "disagrees" }, agrees(["pm1"]), agrees(["pm1", "pm2"], "builder-call"), { status: "not_set_up", claimId: "R2" },
    { ...agrees(["pm1", "pm2"]), policyId: "page-measure-policy/old" },
  ]));

  /** The oracle: Proven exactly when all four rules hold, written from the design text without the rule's helpers. */
  const oracleProven = (outcomes: readonly PageMeasureOutcome[], reviews: readonly PageMeasureReviewVerdict[]): boolean => {
    const assertions = pageMeasureAssertionsOf(flagChecks);
    const judged = assertions.map((assertion) => {
      const found = outcomes.find((entry) => entry.id === assertion.id);
      const size = pageViewportSizeOf(assertion.viewport, policy)!;
      const ok = found !== undefined && found.viewport.width === size.width && found.viewport.height === size.height;
      const verdictOf = (value: PageMeasureSide | undefined) => (ok && value !== undefined ? judgePageMeasureSide(assertion.expectation, value, policy).verdict : "could_not_check");
      return { assertion, before: verdictOf(found?.before), after: verdictOf(found?.after), canary: found?.canary };
    });
    if (!judged.every((entry) => entry.after === "pass")) return false;
    const witness = judged.some((entry) => entry.assertion.expectation.kind !== "hidden" && entry.before === "fail");
    const canariesCaught = judged.every((entry) => !["style", "fits"].includes(entry.assertion.expectation.kind) || entry.canary === "caught");
    const counted = reviews.filter((review) => review.status === "reviewed" && review.policyId === policy.id && !["builder-call", "planner-call"].includes(review.reviewerId) && [...review.checkIds].sort().join() === "pm1,pm2");
    return witness && canariesCaught && counted.length > 0 && counted.every((review) => review.status === "reviewed" && review.verdict === "agrees");
  };

  it("over 20,000 random runs, Proven appears exactly when the oracle says so, and appears at all", () => {
    let provenCount = 0;
    for (let index = 0; index < 20_000; index += 1) {
      const outcomes: PageMeasureOutcome[] = ["pm1.1", "pm1.2", "pm2.1"].flatMap((id) => (next() < 0.05 ? [] : [{
        id, viewport: next() < 0.05 ? DESKTOP : id.startsWith("pm1") ? PHONE : DESKTOP, before: randomSide(id), after: randomSide(id), ...(next() < 0.8 ? { canary: pickOne(["caught", "caught", "not_caught", "not_run"] as const) } : {}),
      }]));
      const reviews = randomReviews();
      const verdict = pageMeasureProofOf({ checks: flagChecks, claims: [claim], run: run(outcomes), reviews, notReviewers: ["builder-call", "planner-call"], policy })[0]!;
      const expected = oracleProven(outcomes, reviews);
      expect(verdict.result === "proven", JSON.stringify({ outcomes, reviews, verdict })).toBe(expected);
      if (expected) provenCount += 1;
    }
    expect(provenCount).toBeGreaterThan(20);
  });
});
