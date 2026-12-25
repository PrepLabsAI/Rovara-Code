// FX4 item 1 (REVIEW-FX3-2322 owner calls A and B). A requirement that CHANGES something has no proper pair of pictures in two cases: an "add a new X" row (the old code has no X, so the old side's steps did not all run and it has no
// picture of the state), and a row whose old and new pictures are the same image. Both are asked with the NEW picture alone. The rules, each held below:
//   - only a new picture that CLEARLY reads looks_wrong may lower the row; it never raises a row and never makes one Proven;
//   - an unsure read, a read that did not run (no model, an error, a malformed answer, an unreadable picture) never lowers;
//   - the model is the same slot as before (`visionModelOf`), the prompt is the same text (one AFTER picture, no BEFORE picture), and the reason a row was asked alone is logged as a fixed word.
// The verifier's book keeps a visit the old side could not take with the new picture alone; a visit only the old side took is never kept. Each case names the mutant it kills.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, VISION_ROW_RESULTS, visionLoweredResult, visionSignalOf,
  type PageMeasureCheck, type PageMeasureOutcome, type PageMeasureReviewVerdict, type PageMeasureRun, type PageMeasureSide, type PageMeasuredValue, type VisionRowResult,
} from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { proofWithVisionAt, runVisionReviews, visionReviewsKey } from "../../packages/broker/src/core/build-step/vision-review.js";
import { visionAsksOf } from "../../packages/broker/src/core/proof/vision-asks.js";
import { withVisionRead } from "../../packages/broker/src/core/proof/vision-lower.js";
import type { ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import type { ProofRow } from "../../packages/broker/src/core/proof/proof-table.js";
import { createStateBook } from "../../packages/verifier/src/executor/browser-evidence-states.js";

const COMPANY = "org_corehost00000000000a";
const WS = "ws-1";
const DIGEST = "d1";
const TASK = { taskId: "t1", companyId: COMPANY, workspaceId: WS, project: "demo" } as never;
const WORKFLOW = { candidate: { digest: DIGEST } } as never;
const policy = DEFAULT_PAGE_MEASURE_POLICY;
const DESKTOP = { width: 1280, height: 720 };
const twice = (read: PageMeasuredValue): PageMeasuredValue[] => [read, read];
const side = (result: "pass" | "fail", read: PageMeasuredValue): PageMeasureSide => ({ result, reads: twice(read) });
const NO = { type: "flag", value: false } as const;
const YES = { type: "flag", value: true } as const;
const outcome = (id: string): PageMeasureOutcome => ({ id, viewport: DESKTOP, before: side("fail", NO), after: side("pass", YES), canary: "caught" });
const agrees = (claimId: string, checkIds: string[]): PageMeasureReviewVerdict => ({ status: "reviewed", claimId, reviewerId: "review-call-1", policyId: policy.id, verdict: "agrees", checkIds });
const run = (outcomes: PageMeasureOutcome[]): PageMeasureRun => ({ schemaVersion: "page-measure-run/v1", policyId: policy.id, outcomes });

/** pm1: after clicking "Add habit", the form's title field is shown. The old code has no such button, so its steps cannot be taken. */
const ADD: PageMeasureCheck = { id: "pm1", proves: ["1"], route: "/", steps: [{ do: "click", target: { role: "button", name: "Add habit" } }], expect: [{ kind: "visible", by: { role: "textbox", name: "Title" } }] };
const plan = (kind: "change" | "keep") => ({ claims: [{ id: "1", text: "Pressing Add habit opens a form with a Title field", kind }], pageMeasures: [ADD] });
const proofOf = (kind: "change" | "keep", states: ProofContext["statePictures"]): ProofContext => ({
  plan: plan(kind) as never, pictures: [], pageAssertions: undefined, pageMeasureRun: run([outcome("pm1.1")]), pageMeasureReviews: [agrees("1", ["pm1"])], pageMeasureNotReviewers: [], statePictures: states,
});
/** The new side took the picture; the old side could not take the steps, so the pack holds no `before`. */
const NEW_ONLY = [{ page: "/", checks: ["pm1"], viewport: "desktop" as const, after: "evidence:new" }];
const SAME = [{ page: "/", checks: ["pm1"], viewport: "desktop" as const, before: "evidence:same", after: "evidence:same" }];
const DIFFERENT = [{ page: "/", checks: ["pm1"], viewport: "desktop" as const, before: "evidence:old", after: "evidence:new" }];

function jpeg(width: number, height: number): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9]);
}
const answerFor = (verdicts: Array<"looks_right" | "looks_wrong" | "unsure">) => JSON.stringify({ pictures: verdicts.map((verdict, index) => ({ id: `p${String(index + 1)}`, verdict, reason: verdict === "looks_right" ? "matches_requirement" : verdict === "unsure" ? "cannot_see_it" : "missing", region: null })) });

async function world(call: (sent: Parameters<TierReviewCall>[0]) => Promise<string>, options: { meter?: boolean; pictures?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...workspaceKey(COMPANY, WS), companyId: COMPANY, entityType: "WORKSPACE" } });
  const calls: Array<Parameters<TierReviewCall>[0]> = [];
  const asked: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const haiku = { stepModels: { choose: async () => ({ ok: true, step: { model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, sameModelAsChecked: false, reason: "BUILTIN_DEFAULT" } }), offers: async () => true } };
  const deps = {
    store, companyId: COMPANY, now: () => new Date("2026-12-22T12:00:00.000Z"), log: (entry: Record<string, unknown>) => { logs.push(entry); }, ...haiku,
    tierReviewCall: async (sent: Parameters<TierReviewCall>[0]) => { calls.push(sent); return await call(sent); },
    ...(options.meter === false ? {} : { tierReviewMeter: async () => true as const }),
    browserEvidence: { pictureBytesOf: async (_task: unknown, _digest: unknown, sha: string) => { asked.push(sha); return options.pictures === false ? undefined : jpeg(1280, 720); } },
  } as never;
  return { store, deps, calls, asked, logs, workspace: workspaceKey(COMPANY, WS) };
}

const provenRow = (result: VisionRowResult = "proven"): ProofRow => ({ claimId: "1", requirement: "Pressing Add habit opens a form with a Title field", evidence: [], result, ruleVerdict: { result: "proven", reason: "failed_before_passes_now", kind: "page", provenBy: ["page"], words: "Proven", simulatedSignIn: false } });

describe("the asker: a row with no proper pair is asked with the new picture alone", () => {
  // Kills: an "add a new X" row (old steps did not run, no old picture) dropped from the picture check, or sent with an invented old picture.
  it("an add-a-new-X row (the old side took no picture of the state): one NEW picture, labelled after the steps, with the reason", () => {
    const asks = visionAsksOf(proofOf("change", NEW_ONLY), DIGEST);
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ claimId: "1", kind: "change", newOnly: "no_old_picture", pictures: [{ side: "new", viewport: "desktop", ref: "evidence:new", state: "after_steps" }] });
  });
  // Kills: the identical old picture sent too, or the reason lost (the log's word for byte-identical pairs).
  it("a change row with a byte-identical pair: the new picture alone, reason pictures_identical", () => {
    const asks = visionAsksOf(proofOf("change", SAME), DIGEST);
    expect(asks.map((ask) => [ask.newOnly, ask.pictures.map((picture) => `${picture.side}:${picture.ref}`)])).toEqual([["pictures_identical", ["new:evidence:same"]]]);
  });
  // Kills: the new-only rule applied to a row that does have a proper pair (old then new, no reason).
  it("a proper pair is still asked as a pair, with no reason", () => {
    const asks = visionAsksOf(proofOf("change", DIFFERENT), DIGEST);
    expect(asks[0]!.pictures.map((picture) => picture.side)).toEqual(["old", "new"]);
    expect(asks[0]!.newOnly).toBeUndefined();
  });
  // Kills: a state with no picture on either side read as if it had one (the page as loaded is another state).
  it("no state picture at all: not asked", () => {
    expect(visionAsksOf(proofOf("change", []), DIGEST)).toEqual([]);
    expect(visionAsksOf(proofOf("change", undefined), DIGEST)).toEqual([]);
  });
  // Kills: a keep row with identical pictures (its expected answer) turned into a new-only row.
  it("a keep row with identical pictures is asked as a pair", () => {
    expect(visionAsksOf(proofOf("keep", SAME), DIGEST)[0]).toMatchObject({ pictures: [{ side: "old" }, { side: "new" }] });
    expect(visionAsksOf(proofOf("keep", SAME), DIGEST)[0]!.newOnly).toBeUndefined();
  });
  // Kills: a row asked at all when its browser check no longer reads Proven or awaiting review (rule (b) still holds: a read could change nothing).
  it("a row whose browser check did not pass is still not asked", () => {
    const failed = { ...proofOf("change", NEW_ONLY), pageMeasureRun: run([{ ...outcome("pm1.1"), after: side("fail", NO) }]) };
    expect(visionAsksOf(failed, DIGEST)).toEqual([]);
  });
});

describe("the read: only a new picture clearly reading looks_wrong lowers, never raises", () => {
  // Kills: a new-only read that raised a row, made one Proven, or lowered on anything but looks_wrong. Every verdict, every result.
  it("over every verdict of the one new picture and every result: lowered only from proven by looks_wrong; the result never gets stronger", () => {
    const rank = (result: string): number => VISION_ROW_RESULTS.indexOf(result as VisionRowResult);
    for (const verdict of ["looks_right", "looks_wrong", "unsure"] as const) for (const result of VISION_ROW_RESULTS) {
      const reads = [{ side: "new" as const, viewport: "desktop" as const, verdict, reason: verdict === "looks_right" ? "matches_requirement" as const : verdict === "unsure" ? "cannot_see_it" as const : "missing" as const }];
      const out = withVisionRead(provenRow(result), { "1": { ran: true, reads } }, plan("change") as never);
      expect(out.result, `${verdict} on ${result}`).toBe(result === "proven" && verdict === "looks_wrong" ? "passed" : result);
      expect(rank(out.result)).toBeGreaterThanOrEqual(rank(result));
      expect(visionLoweredResult(result, visionSignalOf({ ran: true, reads }))).toBe(out.result);
    }
  });

  // Kills: the run sending a BEFORE picture, a model other than the slot's, or a prompt that tells a picture is the old code's.
  it("the run sends one picture (the new one) to the picture check's own model; a looks_wrong lowers the proven row", async () => {
    const w = await world(async () => answerFor(["looks_wrong"]));
    const proof = proofOf("change", NEW_ONLY);
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof })).toBe("reviewed");
    expect(w.asked).toEqual(["new"]);
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]!.images).toHaveLength(1);
    expect(w.calls[0]!.model).toEqual({ provider: "anthropic", modelId: "claude-sonnet-5-5" });
    expect(w.calls[0]!.prompt).toContain("- p1: AFTER the change (new code), a desktop screen (1280 px wide), showing the page AFTER the check's steps were done");
    expect(w.calls[0]!.prompt).not.toContain("BEFORE the change (old code), a");
    const held = await proofWithVisionAt(w.store, w.workspace, DIGEST, proof);
    const lowered = withVisionRead(provenRow(), held!.visionReads!, plan("change") as never);
    expect(lowered).toMatchObject({ result: "passed", notProvenWhy: "picture_check_disagrees" });
  });

  it("looks_right and unsure leave the row as it was (never raised, never lowered)", async () => {
    for (const verdict of ["looks_right", "unsure"] as const) {
      const w = await world(async () => answerFor([verdict]));
      const proof = proofOf("change", NEW_ONLY);
      await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof });
      const held = await proofWithVisionAt(w.store, w.workspace, DIGEST, proof);
      for (const result of ["proven", "passed", "failed"] as const) expect(withVisionRead(provenRow(result), held!.visionReads!, plan("change") as never).result, `${verdict} on ${result}`).toBe(result);
    }
  });

  // Kills: an error path that lowers (a call that throws, an answer that does not read, a missing meter, a picture that cannot be read) or a failed read that is asked again at once.
  it("a read that does not run lowers nothing: a call that throws, a malformed answer, no meter, an unreadable picture", async () => {
    const cases: Array<{ name: string; make: () => Promise<Awaited<ReturnType<typeof world>>> }> = [
      { name: "the call throws", make: () => world(async () => { throw new Error("gateway down"); }) },
      { name: "a malformed answer", make: () => world(async () => "looks wrong, I think") },
      { name: "an answer for a picture that was not shown, that shows no no", make: () => world(async () => answerFor(["looks_right", "looks_right"])) },
      { name: "no meter", make: () => world(async () => answerFor(["looks_wrong"]), { meter: false }) },
      { name: "the picture cannot be read", make: () => world(async () => answerFor(["looks_wrong"]), { pictures: false }) },
    ];
    for (const entry of cases) {
      const w = await entry.make();
      const proof = proofOf("change", NEW_ONLY);
      await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof });
      const held = await proofWithVisionAt(w.store, w.workspace, DIGEST, proof);
      const kept = (await w.store.get(visionReviewsKey(w.workspace, DIGEST)))?.["reads"] as Record<string, { ran: boolean }> | undefined;
      expect(kept?.["1"]?.ran, entry.name).toBe(false);
      expect(withVisionRead(provenRow(), held?.visionReads ?? {}, plan("change") as never).result, entry.name).toBe("proven");
    }
  });

  // OP-CUT 1225 round 5 (F1): the picture check can only lower, so a no that is visible in an answer that does not read (here an entry for a picture that was not shown) is kept for the picture that WAS shown, and lowers the row.
  it("an answer that does not read but shows a no for the new picture lowers the row, kept at once", async () => {
    const w = await world(async () => answerFor(["looks_wrong", "looks_wrong"]));
    const proof = proofOf("change", NEW_ONLY);
    await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof });
    const held = await proofWithVisionAt(w.store, w.workspace, DIGEST, proof);
    const kept = (await w.store.get(visionReviewsKey(w.workspace, DIGEST)))?.["reads"] as Record<string, { ran: boolean }> | undefined;
    expect(kept?.["1"]?.ran).toBe(true);
    expect(withVisionRead(provenRow(), held?.visionReads ?? {}, plan("change") as never).result).toBe("passed");
  });

  // Kills: the reason lost from the log (the beta check reads it to count how often each kind of row is asked alone).
  it("the log names the reason a row was asked with the new picture alone (and the read carries it)", async () => {
    const alone = await world(async () => answerFor(["looks_right"]));
    await runVisionReviews(alone.deps, TASK, { workflow: WORKFLOW, proof: proofOf("change", NEW_ONLY) });
    expect(alone.logs.filter((entry) => entry["event"] === "vision_review.new_only")).toEqual([expect.objectContaining({ taskId: "t1", rows: 1, reason: "no_old_picture" })]);
    expect(alone.logs.find((entry) => entry["event"] === "vision_review.read")).toMatchObject({ newOnly: "no_old_picture", ran: true, verdicts: ["new:desktop:looks_right"] });
    const same = await world(async () => answerFor(["looks_right"]));
    await runVisionReviews(same.deps, TASK, { workflow: WORKFLOW, proof: proofOf("change", SAME) });
    expect(same.logs.filter((entry) => entry["event"] === "vision_review.new_only")).toEqual([expect.objectContaining({ rows: 1, reason: "pictures_identical" })]);
    const pair = await world(async () => answerFor(["looks_right", "looks_right"]));
    await runVisionReviews(pair.deps, TASK, { workflow: WORKFLOW, proof: proofOf("change", DIFFERENT) });
    expect(pair.logs.some((entry) => entry["event"] === "vision_review.new_only")).toBe(false);
    expect(pair.logs.find((entry) => entry["event"] === "vision_review.read")).not.toHaveProperty("newOnly");
  });
});

describe("the verifier's book: a visit only the change's side could take is kept with the new picture alone", () => {
  const bytes = (seed: number) => Uint8Array.from([0xff, 0xd8, 0xff, seed, seed, seed]);
  const states = (rows: Array<{ checks: string[]; seed: number }>) => ({ states: rows.map((row) => ({ checks: row.checks, viewport: { width: 1280, height: 720 }, bytes: bytes(row.seed) })) });

  // Kills: the book dropping a new-side picture whose old side took none (FX3 dropped it, which is what made "add a new X" rows unreadable), or inventing a before.
  it("keeps the new picture of a visit the old side did not take, with no before; pairs a visit both took", () => {
    const book = createStateBook({ asked: true, newOnly: true, asks: () => true });
    book.keep("before", "/", states([{ checks: ["pm2"], seed: 1 }]));
    book.keep("after", "/", states([{ checks: ["pm1"], seed: 2 }, { checks: ["pm2"], seed: 3 }]));
    const kept = book.pairs().states ?? [];
    expect(kept.map((pair) => [pair.checks, pair.before === undefined ? "no old" : "old", pair.after.bytes[3]])).toEqual([[["pm1"], "no old", 2], [["pm2"], "old", 3]]);
  });

  // Kills: a new-only picture kept when the broker did not say it accepts them (an older broker refuses the whole upload for one, and the run loses all its browser evidence).
  it("drops a new-only visit unless told the broker accepts it, and still pairs the visits both sides took", () => {
    const book = createStateBook({ asked: true, asks: () => true });
    book.keep("before", "/", states([{ checks: ["pm2"], seed: 1 }]));
    book.keep("after", "/", states([{ checks: ["pm1"], seed: 2 }, { checks: ["pm2"], seed: 3 }]));
    const kept = book.pairs().states ?? [];
    expect(kept.map((pair) => [pair.checks, pair.before === undefined ? "no old" : "old", pair.after.bytes[3]])).toEqual([[["pm2"], "old", 3]]);
    const only = createStateBook({ asked: true, newOnly: false, asks: () => true });
    only.keep("after", "/", states([{ checks: ["pm1"], seed: 2 }]));
    expect(only.pairs()).toEqual({});
  });

  // Kills: a dropped new-only visit still counting against the state budget (or a slot), so a later true pair is lost with it (review WR-2326 item 3).
  it("a new-only visit dropped for an older broker takes no part of the budget: the pair after it is kept within exactly one pair's bytes", () => {
    const book = createStateBook({ asked: true, asks: () => true });
    book.keep("before", "/", states([{ checks: ["pm2"], seed: 1 }]));
    book.keep("after", "/", states([{ checks: ["pm1"], seed: 2 }, { checks: ["pm2"], seed: 3 }]));
    const kept = book.pairs(2 * bytes(1).byteLength).states ?? [];
    expect(kept.map((pair) => [pair.checks, pair.before === undefined ? "no old" : "old"])).toEqual([[["pm2"], "old"]]);
  });

  // Kills: a picture only the OLD side took being kept (it would be read as the new code's).
  it("never keeps a visit only the old side took", () => {
    const book = createStateBook({ asked: true, asks: () => true });
    book.keep("before", "/", states([{ checks: ["pm1"], seed: 1 }]));
    expect(book.pairs()).toEqual({});
  });

  // Kills: the byte budget counting only the pairs (a new-only picture must be held to the same budget).
  it("holds a new-only picture to the same byte budget", () => {
    const book = createStateBook({ asked: true, newOnly: true, asks: () => true });
    book.keep("after", "/", states([{ checks: ["pm1"], seed: 2 }]));
    expect(book.pairs(5)).toEqual({});
    expect(book.pairs(6).states).toHaveLength(1);
  });
});
