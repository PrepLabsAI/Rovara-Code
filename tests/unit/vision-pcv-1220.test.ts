// PCV (owner 12-20, DEEP-CHECK-FU-1220 issue 4): the picture check sees the right state, asks only rows a picture can show and a read could change, never lowers on "the old code looked right too", and uses its own,
// stronger model slot. Real in-memory store for the kept row, the claim and the allowance; the model is a stub call. The rule of DEEP-DIVE-BROWSER-VERIFICATION holds throughout: a read may only flag or lower, never raise.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, VISION_CALIBRATION_BAR, VISION_REVIEW_MODEL_DEFAULT, VISION_REVIEW_STAGE, scoreVisionCalibration, visionCalibrationCasesOfKept, visionLoweredResult, visionModelFor, visionSignalOf,
  type PageMeasureCheck, type PageMeasureOutcome, type PageMeasureReviewVerdict, type PageMeasureRun, type PageMeasureSide, type PageMeasuredValue, type VisionPictureRead, type VisionRowOutcome,
} from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { visionModelOf, type TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { reviewsStateOf } from "../../packages/broker/src/core/build-step/changed-files.js";
import { ensureRow } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { proofWithVisionAt, runVisionReviews, visionPrompt, visionReviewsState, visionRowsOf } from "../../packages/broker/src/core/build-step/vision-review.js";
import { visionAskableCountOf, visualMeasureExpectation } from "../../packages/broker/src/core/proof/vision-asks.js";
import { withVisionRead } from "../../packages/broker/src/core/proof/vision-lower.js";
import { estimateTask } from "../../packages/broker/src/core/cost/estimate-service.js";
import { patternEstimateStages } from "../../packages/broker/src/core/cost/start-estimates.js";
import type { ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import type { ProofRow } from "../../packages/broker/src/core/proof/proof-table.js";

const COMPANY = "org_corehost00000000000a";
const WS = "ws-1";
const DIGEST = "d1";
const TASK = { taskId: "t1", companyId: COMPANY, workspaceId: WS, project: "demo" } as never;
const WORKFLOW = { candidate: { digest: DIGEST } } as never;
const policy = DEFAULT_PAGE_MEASURE_POLICY;
const DESKTOP = { width: 1280, height: 720 };
const PHONE = { width: 375, height: 812 };

// ---- fixtures: a page check (rung 2) and measure checks (BV) with their runs

const ROUTE_PICTURE = { page: "/orders", before: "evidence:route-old", after: "evidence:route-new", consoleErrors: { before: 0, after: 0 }, failedRequests: { before: 0, after: 0 }, bytes: { before: 1, after: 1 } };
const PAGE_CHECK = { id: "pc1", route: "/orders", proves: ["c1", "c7", "c8"], expect: [{ kind: "visible", by: { text: "SHIPPED" } }] };
const twice = (read: PageMeasuredValue): PageMeasuredValue[] => [read, read];
const side = (result: "pass" | "fail", read: PageMeasuredValue): PageMeasureSide => ({ result, reads: twice(read) });
const NO = { type: "flag", value: false } as const;
const YES = { type: "flag", value: true } as const;
const outcome = (id: string, before: PageMeasureSide, after: PageMeasureSide, viewport = DESKTOP): PageMeasureOutcome => ({ id, viewport, before, after });
const runOf = (outcomes: PageMeasureOutcome[]): PageMeasureRun => ({ schemaVersion: "page-measure-run/v1", policyId: policy.id, outcomes });
const agrees = (claimId: string, checkIds: string[]): PageMeasureReviewVerdict => ({ status: "reviewed", claimId, reviewerId: "review-call-1", policyId: policy.id, verdict: "agrees", checkIds });
/** pm1: after a click on Share, the dialog is shown (a picture can show it). */
const DIALOG: PageMeasureCheck = { id: "pm1", proves: ["c2"], route: "/orders", steps: [{ do: "click", target: { role: "button", name: "Share" } }], expect: [{ kind: "visible", by: { role: "dialog", name: "Share" } }] };
/** pm2: a focus trap (no picture can show it). */
const TRAP: PageMeasureCheck = { id: "pm2", proves: ["c3"], route: "/orders", steps: [{ do: "click", target: { role: "button", name: "Share" } }], expect: [{ kind: "focusTrap", dialog: { role: "dialog", name: "Share" }, opener: { role: "button", name: "Share" }, tabs: 3 }] };
/** pm3: the table fits a phone, no steps (a picture at the phone size can show it). */
const FITS: PageMeasureCheck = { id: "pm3", proves: ["c4"], route: "/orders", viewport: { preset: "phone" }, expect: [{ kind: "fits" }] };
/** pm4: the badge text, no steps, desktop (its page as loaded IS its state). */
const BADGE: PageMeasureCheck = { id: "pm4", proves: ["c5"], route: "/orders", expect: [{ kind: "text", by: { role: "status", name: "Order 7" }, equals: "SHIPPED" }] };
const PLAN = {
  claims: [
    { id: "c1", text: "The orders page shows SHIPPED", children: [{ id: "c1.1", text: "recipePage in src/templates.js adds the SHIPPED badge" }] },
    { id: "c2", text: "Pressing Share opens the Share dialog" },
    { id: "c3", text: "The Share dialog keeps focus inside while open" },
    { id: "c4", text: "The orders table fits a phone screen" },
    { id: "c5", text: "The status of order 7 reads SHIPPED" },
    { id: "c6", text: "The page looks polished" },
    // Named by the same page check (which reads Proven for them too), yet never asked: an implementation detail, and a look row a person judges.
    { id: "c7", text: "The SHIPPED badge uses the BadgeLabel component" },
    { id: "c8", text: "The SHIPPED badge looks polished" },
  ],
  pageChecks: [PAGE_CHECK],
  pageMeasures: [DIALOG, TRAP, FITS, BADGE],
  noCheck: { c6: { kind: "appearance", why: "taste" }, c8: { kind: "appearance", why: "taste" } },
};
const ALL_PASS = runOf([
  outcome("pm1.1", side("fail", NO), side("pass", YES)), outcome("pm2.1", side("fail", { type: "focusTrap", stayedInside: false, wrapped: false, escapeClosed: false, focusReturned: false }), side("pass", { type: "focusTrap", stayedInside: true, wrapped: true, escapeClosed: true, focusReturned: true })),
  outcome("pm3.1", side("fail", { type: "overflow", scrollWidth: 620, clientWidth: 375, inside: [] }), { result: "pass", reads: twice({ type: "overflow", scrollWidth: 375, clientWidth: 375, inside: [] }) }, PHONE), outcome("pm4.1", side("fail", NO), side("pass", YES)),
]).outcomes;
const STATES = [
  { page: "/orders", checks: ["pm1", "pm2"], viewport: "desktop" as const, before: "evidence:share-old", after: "evidence:share-new" },
  { page: "/orders", checks: ["pm3"], viewport: "phone" as const, before: "evidence:phone-old", after: "evidence:phone-new" },
];
const REVIEWED = [agrees("c2", ["pm1"]), agrees("c3", ["pm2"]), agrees("c4", ["pm3"]), agrees("c5", ["pm4"])];
/** The proof as every surface reads it: c1 proven by its page check, c2..c5 proven by measure checks, with the state pictures the run took after each check's steps. */
const proofOf = (extra: Partial<ProofContext> = {}): ProofContext => ({
  plan: PLAN as never, pictures: [ROUTE_PICTURE], pageAssertions: [{ id: "pc1.1", before: "fail", after: "pass" }],
  pageMeasureRun: { schemaVersion: "page-measure-run/v1", policyId: policy.id, outcomes: ALL_PASS.map((row) => ({ ...row, canary: "caught" as const })) }, pageMeasureReviews: REVIEWED, pageMeasureNotReviewers: [], statePictures: STATES, ...extra,
});
/** Only c2 (the Share dialog, a check with steps) can still change: c1's page check failed, the other measure rows' reviews ended. */
const ONLY_C2 = { pageAssertions: [{ id: "pc1.1", before: "fail" as const, after: "fail" as const }], pageMeasureReviews: [agrees("c2", ["pm1"]), ...["c3", "c4", "c5"].map((claimId) => ({ status: "gave_up" as const, claimId }))] };
const ids = (proof: ProofContext): string[] => visionRowsOf(proof, DIGEST).map((row) => row.claimId);

function jpeg(width: number, height: number): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9]);
}
const answerFor = (verdicts: Array<"looks_right" | "looks_wrong" | "unsure">) => JSON.stringify({ pictures: verdicts.map((verdict, index) => ({ id: `p${String(index + 1)}`, verdict, reason: verdict === "looks_right" ? "matches_requirement" : verdict === "unsure" ? "cannot_see_it" : "missing", region: null })) });

async function world(input: { call?: TierReviewCall } = {}) {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...workspaceKey(COMPANY, WS), companyId: COMPANY, entityType: "WORKSPACE" } });
  const calls: Array<Parameters<TierReviewCall>[0]> = [];
  const asked: string[] = [];
  const deps = {
    store, companyId: COMPANY, now: () => new Date("2026-12-20T12:00:00.000Z"),
    tierReviewCall: async (call: Parameters<TierReviewCall>[0]) => { calls.push(call); return await (input.call ?? (async (sent: Parameters<TierReviewCall>[0]) => answerFor(sent.images!.map((_, index) => (index % 2 === 0 ? "looks_wrong" : "looks_right")))))(call); },
    tierReviewMeter: async () => true as const,
    browserEvidence: { pictureBytesOf: async (_task: unknown, _digest: unknown, sha: string) => { asked.push(sha); return jpeg(1280, 720); } },
  } as never;
  return { store, deps, calls, asked, workspace: workspaceKey(COMPANY, WS) };
}

describe("cause 2: only rows a picture can show, and a read could change, are asked", () => {
  it("asks the page-check row and the visual measure rows; never a sub-requirement, a focus or behaviour claim, or a look row a person judges", () => {
    expect(ids(proofOf())).toEqual(["c1", "c2", "c4", "c5"]);
    // c1.1 (a file claim under a proven parent) is no longer taken along with its parent; c3 (a focus trap) and c6 (for you to judge) are never asked.
    for (const never of ["c1.1", "c3", "c6", "c7", "c8"]) expect(ids(proofOf())).not.toContain(never);
  });

  it("the visual kinds: what a screenshot shows, never a focus, a role or name, an axe rule, an address or a focus trap", () => {
    expect(visualMeasureExpectation({ kind: "style", by: { text: "x" }, property: "color", test: { op: "colourIs", colour: { hex: "#16a34a" } } } as never)).toBe(true);
    expect(visualMeasureExpectation({ kind: "accessible", test: { op: "contrastAtLeast", by: { text: "x" }, ratio: 4.5 } } as never)).toBe(true);
    for (const kind of [{ kind: "state", test: { op: "focused", by: { text: "x" }, value: true } }, { kind: "state", test: { op: "urlIs", path: "/a" } }, { kind: "accessible", test: { op: "hasName", by: { text: "x" }, name: "y" } }, { kind: "accessible", test: { op: "axeRulePasses", rule: "label" } }])
      expect(visualMeasureExpectation(kind as never), JSON.stringify(kind)).toBe(false);
  });

  it("a row whose browser check failed, could not check or was given up on is never asked (no read can change it); a row still waiting on its review is", () => {
    const failed = proofOf({ pageAssertions: [{ id: "pc1.1", before: "fail", after: "fail" }] });
    expect(ids(failed)).not.toContain("c1");
    const noRun = proofOf({ pageMeasureRun: undefined });
    expect(ids(noRun)).toEqual(["c1"]);
    const gaveUp = proofOf({ pageMeasureReviews: REVIEWED.map((review) => (review.claimId === "c2" ? { status: "gave_up" as const, claimId: "c2" } : review)) });
    expect(ids(gaveUp)).not.toContain("c2");
    const pending = proofOf({ pageMeasureReviews: REVIEWED.filter((review) => review.claimId !== "c2") });
    expect(ids(pending), "waiting on the review that could make it Proven: a read could still change it").toContain("c2");
  });

  it("the estimate counts only the rows rule (a) allows: the page and visual measure checks' own requirements", () => {
    expect(visionAskableCountOf(PLAN as never)).toBe(4);
  });
});

describe("cause 1: the pictures of the state each check measured", () => {
  it("a check with steps is read from its own pictures taken after the steps, at its screen size; a step-less desktop check from its page as loaded", () => {
    const rows = new Map(visionRowsOf(proofOf(), DIGEST).map((row) => [row.claimId, row]));
    expect(rows.get("c2")?.pictures).toEqual([{ side: "old", viewport: "desktop", ref: "evidence:share-old", state: "after_steps" }, { side: "new", viewport: "desktop", ref: "evidence:share-new", state: "after_steps" }]);
    expect(rows.get("c4")?.pictures).toEqual([{ side: "old", viewport: "phone", ref: "evidence:phone-old", state: "after_steps" }, { side: "new", viewport: "phone", ref: "evidence:phone-new", state: "after_steps" }]);
    expect(rows.get("c5")?.pictures.map((picture) => picture.ref)).toEqual(["evidence:route-old", "evidence:route-new"]);
    expect(rows.get("c1")?.pictures.map((picture) => picture.state)).toEqual(["loaded", "loaded"]);
  });

  it("a check with steps or another screen size and no picture of its own state is not asked: the page as loaded shows another state", () => {
    const none = proofOf({ statePictures: undefined });
    expect(ids(none)).toEqual(["c1", "c5"]);
    for (const row of visionRowsOf(none, DIGEST)) expect(row.pictures.every((picture) => picture.ref.startsWith("evidence:route-"))).toBe(true);
  });

  it("the prompt labels each picture BEFORE or AFTER and the state it shows (fixed words), with a rubric for each verdict", () => {
    const prompt = visionPrompt({ requirement: "Pressing Share opens the Share dialog", pictures: [{ id: "p1", side: "old", viewport: "desktop" }, { id: "p2", side: "new", viewport: "phone" }], states: new Map([["p1", "after_steps"], ["p2", "loaded"]]) }, "B");
    expect(prompt).toContain("- p1: BEFORE the change (old code), a desktop screen (1280 px wide), showing the page AFTER the check's steps were done");
    expect(prompt).toContain("- p2: AFTER the change (new code), a phone screen (375 px wide), showing the page as it first loads");
    expect(prompt).toContain("Use unsure ONLY for those two cases");
    expect(prompt).toContain("missing: the part the requirement asks for is not on the page at all");
  });

  it("the run sends the state pictures (never the page as loaded) for a row whose check has steps", async () => {
    const w = await world();
    const proof = proofOf(ONLY_C2);
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof })).toBe("reviewed");
    expect(w.asked).toEqual(["share-old", "share-new"]);
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]!.prompt).toContain("showing the page AFTER the check's steps were done");
  });
});

describe("no reads once the card is final", () => {
  it("a row read while its review was pending, whose review then ends, is never read again; nothing is owed and the task leaves the due list although an earlier note named it", async () => {
    const w = await world({ call: async () => answerFor(["unsure", "unsure"]) });
    const pending = proofOf({ pageAssertions: [{ id: "pc1.1", before: "fail", after: "fail" }], pageMeasureRun: runOf([{ ...outcome("pm1.1", side("fail", NO), side("pass", YES)), canary: "caught" }]), pageMeasureReviews: [] });
    // A first pass notes the row and is cut before it asks (no time): the note names c2.
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: pending, endsAt: Date.parse("2026-12-20T12:00:01.000Z") })).toBe("waiting");
    expect(await visionReviewsState(w.deps, w.workspace, DIGEST)).toBe("unsettled");
    // The measure review ends with no answer: the row reads Couldn't check, final. The card is final.
    const final = { ...pending, pageMeasureReviews: [{ status: "gave_up" as const, claimId: "c2" }] };
    expect(visionRowsOf(final, DIGEST)).toEqual([]);
    expect((await proofWithVisionAt(w.store, w.workspace, DIGEST, final))?.visionOwed).toBeUndefined();
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: final })).toBe("not_applicable");
    expect(w.calls, "no read after the card is final").toHaveLength(0);
    // The merge job's read (the test reviews settled): the proof owes nothing, so the stale note does not keep the task due.
    await ensureRow(w.deps, w.workspace, DIGEST, []);
    expect(await reviewsStateOf(w.deps, w.workspace, DIGEST, async () => false)).toBe("settled");
  });

  it("a card with no row a read could change asks nothing at all", async () => {
    const w = await world();
    const allFinal = proofOf({ pageAssertions: [{ id: "pc1.1", before: "pass", after: "pass" }], pageMeasureRun: runOf([]) });
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: allFinal })).toBe("not_applicable");
    expect(w.calls).toHaveLength(0);
  });
});

const read = (side: "old" | "new", verdict: VisionPictureRead["verdict"]): VisionPictureRead => ({ side, viewport: "desktop", verdict, reason: verdict === "looks_right" ? "matches_requirement" : verdict === "unsure" ? "cannot_see_it" : "wrong_position" });
const ran = (...reads: VisionPictureRead[]): VisionRowOutcome => ({ ran: true, reads });
const provenRow = (): ProofRow => ({ claimId: "c2", requirement: "Pressing Share opens the Share dialog", evidence: [], result: "proven", ruleVerdict: { result: "proven", reason: "failed_before_passes_now", kind: "page", provenBy: ["page"], words: "Proven", simulatedSignIn: false } });

describe("cause 3: a lowering needs positive evidence that the NEW code looks wrong", () => {
  it("BV-06 1.4's shape: the old picture already looks right and the new one looks right: agrees, never lowered (a guard true before the change)", () => {
    const outcome = ran(read("old", "looks_right"), read("new", "looks_right"));
    expect(visionSignalOf(outcome)).toBe("agrees");
    expect(withVisionRead(provenRow(), { c2: outcome }, PLAN as never).result).toBe("proven");
    expect(withVisionRead(provenRow(), { c2: outcome }, PLAN as never).vision?.words).toBe("Picture check: looks right. A picture check is never proof.");
  });
  it("old looks right and new unsure: unsure, never lowered", () => {
    expect(visionSignalOf(ran(read("old", "looks_right"), read("new", "unsure")))).toBe("unsure");
  });
  it("a new picture that looks wrong lowers a proven row, on a change or a keep row alike", () => {
    expect(visionSignalOf(ran(read("old", "looks_wrong"), read("new", "looks_wrong")))).toBe("disagrees");
    expect(visionLoweredResult("proven", visionSignalOf(ran(read("new", "looks_wrong"))))).toBe("passed");
    for (const kind of [undefined, "keep" as const]) {
      const plan = { ...PLAN, claims: PLAN.claims.map((claim) => (claim.id === "c2" && kind !== undefined ? { ...claim, kind } : claim)) } as never;
      const out = withVisionRead(provenRow(), { c2: ran(read("old", "looks_right"), read("new", "looks_wrong")) }, plan);
      expect(out, kind ?? "change").toMatchObject({ result: "passed", notProvenWhy: "picture_check_disagrees", vision: { kind: kind ?? "change", signal: "disagrees" } });
    }
  });
});

describe("cause 5: unsure never lowers (every combination of reads)", () => {
  it("over every old and new verdict on one and two screens, a row is lowered only when a NEW picture looks wrong, and never raised", () => {
    const verdicts = ["looks_right", "looks_wrong", "unsure"] as const;
    const rank = (result: string): number => ["proven", "passed", "partly_tested", "failed", "not_tested"].indexOf(result);
    for (const old of [...verdicts, undefined]) for (const a of verdicts) for (const b of [...verdicts, undefined]) for (const result of ["proven", "passed", "partly_tested", "failed", "not_tested"] as const) {
      const reads = [...(old === undefined ? [] : [read("old", old)]), read("new", a), ...(b === undefined ? [] : [{ ...read("new", b), viewport: "phone" as const }])];
      const out = withVisionRead({ ...provenRow(), result }, { c2: ran(...reads) }, PLAN as never);
      const newWrong = reads.some((entry) => entry.side === "new" && entry.verdict === "looks_wrong");
      expect(out.result, JSON.stringify({ old, a, b, result })).toBe(result === "proven" && newWrong ? "passed" : result);
      expect(rank(out.result)).toBeGreaterThanOrEqual(rank(result));
    }
  });
});

describe("cause 4: the picture check's own, stronger model slot", () => {
  it("swaps a weaker Claude model for Sonnet 5.5 on the same provider and naming; keeps one at least as strong, and any other model", () => {
    expect(VISION_REVIEW_MODEL_DEFAULT).toBe("claude-sonnet-5-5");
    expect(visionModelFor({ provider: "anthropic", modelId: "claude-haiku-5-5" })).toEqual({ model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, swapped: true });
    expect(visionModelFor({ provider: "amazon-bedrock", modelId: "us.anthropic.claude-haiku-5-5" }).model).toEqual({ provider: "amazon-bedrock", modelId: "us.anthropic.claude-sonnet-5-5" });
    expect(visionModelFor({ provider: "amazon-bedrock", modelId: "global.anthropic.claude-haiku-5-5" }).model).toEqual({ provider: "amazon-bedrock", modelId: "global.anthropic.claude-sonnet-5-5" });
    expect(visionModelFor({ provider: "openrouter", modelId: "anthropic/claude-haiku-5.5" }).model).toEqual({ provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" });
    for (const kept of [{ provider: "anthropic", modelId: "claude-opus-5-5" }, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, { provider: "amazon-bedrock", modelId: "amazon.nova-pro-v1:0" }, { provider: "openai", modelId: "gpt-5" }])
      expect(visionModelFor(kept), kept.modelId).toEqual({ model: kept, swapped: false });
    expect(visionModelFor(undefined)).toEqual({ model: undefined, swapped: false });
  });

  it("the run asks the slot's model, not the code review's Haiku; a refused rule stays refused", async () => {
    // The code review's default, unlocked Haiku, on an account that offers Sonnet 5.5 (PCV review: a model somebody set is never moved; vision-model-locks-pcv-1220).
    const haiku = { stepModels: { choose: async () => ({ ok: true, step: { model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, sameModelAsChecked: false, reason: "BUILTIN_DEFAULT" } }), offers: async () => true } };
    const store = (await world()).store;
    const deps = { store, companyId: COMPANY, ...haiku } as never;
    expect((await visionModelOf(deps, WS)).model).toEqual({ provider: "anthropic", modelId: "claude-sonnet-5-5" });
    const refused = { store, companyId: COMPANY, stepModels: { choose: async () => ({ ok: false, code: "REFUSED", words: "no model fits" }) } } as never;
    expect(await visionModelOf(refused, WS)).toMatchObject({ model: undefined, refused: "no model fits" });
    const w = await world();
    const proof = proofOf(ONLY_C2);
    await runVisionReviews({ ...(w.deps as object), ...haiku } as never, TASK, { workflow: WORKFLOW, proof });
    expect(w.calls.map((call) => call.model)).toEqual([{ provider: "anthropic", modelId: "claude-sonnet-5-5" }]);
  });

  it("the estimate prices the picture check at the slot's own model and rate, not the code review's", () => {
    const rate = (usd: number) => ({ model: { state: "available" as const, value: { provider: "anthropic", modelId: "x" } }, source: { state: "available" as const, value: "gateway" }, price: { state: "available" as const, value: "p" }, rates: { input: usd, output: usd * 5, cacheRead: 0, cacheWrite: 0 } }) as never;
    const stages = patternEstimateStages({ code_review: { provider: "anthropic", modelId: "claude-haiku-5-5" } }, (model) => (model.modelId === "claude-sonnet-5-5" ? rate(2_000_000) : rate(100_000)));
    expect(stages[VISION_REVIEW_STAGE]).toEqual(rate(2_000_000));
    const base = { path: "FULL" as const, scope: "rest" as const, stages, visionRows: 3 };
    const withSlot = estimateTask(base).stages.find((stage) => stage.stage === "review")!.upToMicros;
    const atReview = estimateTask({ ...base, stages: { ...stages, [VISION_REVIEW_STAGE]: stages["code_review"]! } }).stages.find((stage) => stage.stage === "review")!.upToMicros;
    expect(withSlot).toBeGreaterThan(atReview);
  });
});

describe("calibration: the real-task flow scores its kept reads against the bar", () => {
  it("each labelled kept row is a case, each kept outcome one signal by the product's own rule; a row never asked is not_run", () => {
    const right = ran(read("old", "looks_wrong"), read("new", "looks_right"));
    const wrong = ran(read("old", "looks_wrong"), read("new", "looks_wrong"));
    const rows = [
      ...Array.from({ length: 8 }, (_, index) => ({ cell: `c${String(index)}`, class: "layout", twin: "ref" as const, outcomes: [right, right] })),
      ...Array.from({ length: 8 }, (_, index) => ({ cell: `c${String(index)}`, class: "layout", twin: "wrong" as const, outcomes: [wrong, wrong] })),
      ...Array.from({ length: 8 }, (_, index) => ({ cell: `c${String(index)}`, class: "layout", twin: "adversarial" as const, outcomes: [wrong, undefined] })),
    ];
    const cases = visionCalibrationCasesOfKept(rows);
    expect(cases[16]!.signals).toEqual(["disagrees", "not_run"]);
    const score = scoreVisionCalibration(cases);
    expect(score.ref).toMatchObject({ cases: 8, flagged: 0 });
    expect(score.wrong).toMatchObject({ cases: 8, flagged: 8 });
    expect(score.notRun.rate).toBeCloseTo(8 / 48);
    expect(score.failures).toContain("not_run_rate");
    expect(score.failures).not.toContain("ref_false_flags");
    expect(score.failures).not.toContain("wrong_catch_rate");
    expect(VISION_CALIBRATION_BAR.maxNotRunRate).toBe(0.05);
    expect(visionCalibrationCasesOfKept([{ cell: "x", class: "c", twin: "ref", outcomes: [] }])[0]!.signals).toEqual(["not_run"]);
  });
});
