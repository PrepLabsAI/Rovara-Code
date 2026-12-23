// FX3 item 4 (DEEP-CHECK-FX2-1222 Issue 4), changed by FX4 item 1. BV-14's row "pressing the dialog's Delete button removes the habit and closes the dialog" was asked about two pictures of the SAME image (the old code deleted at once,
// the new code after confirming: the end state is identical), and the picture check's "looks wrong" on the new side was a guess on an uninformative pair. FX3 did not ask such a row at all; FX4 asks it with the NEW picture alone
// (the pair cannot be compared, the new picture can still be read, and it can only lower). A requirement that keeps something is asked as a pair (identical pictures are its expected answer). Each case names the mutant it kills.
import { describe, expect, it } from "vitest";
import { DEFAULT_PAGE_MEASURE_POLICY, type PageMeasureCheck, type PageMeasureOutcome, type PageMeasureReviewVerdict, type PageMeasureRun, type PageMeasureSide, type PageMeasuredValue } from "@agentx/contracts";
import { visionAsksOf } from "../../packages/broker/src/core/proof/vision-asks.js";
import type { ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";

const policy = DEFAULT_PAGE_MEASURE_POLICY;
const DESKTOP = { width: 1280, height: 720 };
const twice = (read: PageMeasuredValue): PageMeasuredValue[] => [read, read];
const side = (result: "pass" | "fail", read: PageMeasuredValue): PageMeasureSide => ({ result, reads: twice(read) });
const NO = { type: "flag", value: false } as const;
const YES = { type: "flag", value: true } as const;
const outcome = (id: string, before: PageMeasureSide, after: PageMeasureSide): PageMeasureOutcome => ({ id, viewport: DESKTOP, before, after, canary: "caught" });
const agrees = (claimId: string, checkIds: string[]): PageMeasureReviewVerdict => ({ status: "reviewed", claimId, reviewerId: "review-call-1", policyId: policy.id, verdict: "agrees", checkIds });
const run = (outcomes: PageMeasureOutcome[]): PageMeasureRun => ({ schemaVersion: "page-measure-run/v1", policyId: policy.id, outcomes });

/** pm1: after clicking Delete, the dialog's text is shown. A check with steps: only its own state picture can stand for it. */
const CONFIRM: PageMeasureCheck = { id: "pm1", proves: ["1"], route: "/", steps: [{ do: "click", target: { role: "button", name: "Delete Read" } }], expect: [{ kind: "visible", by: { text: "Delete habit?" } }] };
const plan = (kind: "change" | "keep") => ({ claims: [{ id: "1", text: "Confirming deletes the habit and closes the dialog", kind }], pageMeasures: [CONFIRM] });
const proofOf = (kind: "change" | "keep", states: ProofContext["statePictures"]): Parameters<typeof visionAsksOf>[0] => ({
  plan: plan(kind) as never, pictures: [], pageAssertions: undefined, pageMeasureRun: run([outcome("pm1.1", side("fail", NO), side("pass", YES))]), pageMeasureReviews: [agrees("1", ["pm1"])], pageMeasureNotReviewers: [], statePictures: states,
});
const SAME = [{ page: "/", checks: ["pm1"], viewport: "desktop" as const, before: "evidence:same", after: "evidence:same" }];
const DIFFERENT = [{ page: "/", checks: ["pm1"], viewport: "desktop" as const, before: "evidence:old", after: "evidence:new" }];

describe("a requirement that changes something is asked about two identical pictures with the new picture alone", () => {
  // Kills: the asker sending the identical old picture too (two equal pictures read as two reads), or no longer saying why the row is asked alone (the log's reason).
  it("identical old and new pictures: asked with the new picture alone, and the reason is a fixed word", () => {
    const asks = visionAsksOf(proofOf("change", SAME), "d1");
    expect(asks).toHaveLength(1);
    expect(asks[0]!.pictures).toEqual([{ side: "new", viewport: "desktop", ref: "evidence:same", state: "after_steps" }]);
    expect(asks[0]!.newOnly).toBe("pictures_identical");
  });
  // Kills: the rule dropping every row (pictures that differ are still asked, with old then new).
  it("different pictures: asked, old then new", () => {
    const asks = visionAsksOf(proofOf("change", DIFFERENT), "d1");
    expect(asks).toHaveLength(1);
    expect(asks[0]!.pictures.map((picture) => `${picture.side}:${picture.ref}`)).toEqual(["old:evidence:old", "new:evidence:new"]);
    expect(asks[0]!.newOnly).toBeUndefined();
  });
  // Kills: the rule applied to a keep row, where identical pictures are the expected answer.
  it("a keep row with identical pictures is still asked", () => {
    const asks = visionAsksOf(proofOf("keep", SAME), "d1");
    expect(asks).toHaveLength(1);
    expect(asks[0]!.newOnly).toBeUndefined();
    expect(asks[0]!.pictures.map((picture) => picture.side)).toEqual(["old", "new"]);
  });
  // Kills: a state with no picture at all (the new side's steps could not be taken either) asked as if it had one.
  it("no picture for a state with steps (neither side could take them): not asked", () => {
    expect(visionAsksOf(proofOf("change", []), "d1")).toEqual([]);
  });
  // Kills: one identical state hiding a state that differs (every pair must be identical to skip).
  it("a row with one identical state and one that differs is asked", () => {
    const two: PageMeasureCheck = { id: "pm2", proves: ["1"], route: "/", viewport: { preset: "phone" }, steps: [{ do: "click", target: { role: "button", name: "Delete Read" } }], expect: [{ kind: "visible", by: { text: "Delete habit?" } }] };
    const both = { ...proofOf("change", [...SAME, { page: "/", checks: ["pm2"], viewport: "phone" as const, before: "evidence:phone-old", after: "evidence:phone-new" }]), plan: { claims: [{ id: "1", text: "Confirming deletes the habit", kind: "change" }], pageMeasures: [CONFIRM, two] } as never,
      pageMeasureRun: run([outcome("pm1.1", side("fail", NO), side("pass", YES)), { ...outcome("pm2.1", side("fail", NO), side("pass", YES)), viewport: { width: 375, height: 812 } }]), pageMeasureReviews: [agrees("1", ["pm1", "pm2"])] };
    expect(visionAsksOf(both, "d1")).toHaveLength(1);
  });
});
