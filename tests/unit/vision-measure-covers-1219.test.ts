// Owner decision 2026-12-19 (REVIEW-BV9W-2303 F2, the picture check fully on): a requirement a measure check proves is covered by the pictures of that check's page AT that check's screen size, with its sub-requirements, as a
// page check's is. The picture check reads those pictures (`visionRowsOf`), the record shows them beside the requirement (`pictureCoversOf`) and the estimate prices the call (`visionPictureRowsOf`). A picture at another screen
// size never covers it: it shows another screen than the one measured.
import { describe, expect, it } from "vitest";
import { DEFAULT_PAGE_MEASURE_POLICY, type PageMeasureCheck, type PlanDocument } from "../../packages/contracts/src/index.js";
import { coveringPicturesOf, pictureCoversOf } from "../../packages/broker/src/core/proof/proof-pictures.js";
import { visionRowsOf } from "../../packages/broker/src/core/build-step/vision-review.js";
import { visionPictureRowsOf } from "../../packages/broker/src/core/proof/vision-lower.js";
import { planDocument } from "../support/plan-documents.js";

const badge = { text: "SHIPPED", caseSensitive: true } as const;
const measure = (id: string, proves: string[], route: string, viewport?: PageMeasureCheck["viewport"]): PageMeasureCheck => ({ id, proves, route, ...(viewport === undefined ? {} : { viewport }), expect: [{ kind: "visible", by: badge }] });
/** Claim 1 (with child 1.1) and claim 2, from the shared plan; only the measure checks change. */
const planWith = (pageMeasures: PageMeasureCheck[], more: Partial<PlanDocument> = {}): PlanDocument => planDocument({ decisions: [], pageMeasures, ...more });
/** PCV: the picture check asks a measure row only while a read could change it: its check failed on the old code, passes on the new, and is reviewed or waiting on its review. */
const provenRun = (id: string, viewport: { width: number; height: number }) => ({ pageMeasureRun: { schemaVersion: "page-measure-run/v1", policyId: DEFAULT_PAGE_MEASURE_POLICY.id, outcomes: [{ id, viewport, before: { result: "fail", reads: [{ type: "absent", what: "element" }, { type: "absent", what: "element" }] }, after: { result: "pass", reads: [{ type: "flag", value: true }, { type: "flag", value: true }] } }] } });
const DESKTOP = { width: 1280, height: 720 };
const PHONE = { width: 375, height: 812 };
const picture = (page: string, viewport?: "phone" | "tablet" | "desktop") => ({ page, before: `evidence:${page}-${viewport ?? "d"}-old`, after: `evidence:${page}-${viewport ?? "d"}-new`, ...(viewport === undefined ? {} : { viewport }) });

describe("the picture check covers a requirement a measure check proves", () => {
  it("by its check's page at its check's screen size, with its sub-requirements", () => {
    const plan = planWith([measure("pm1", ["1"], "/orders")]);
    expect(pictureCoversOf(plan, [picture("/orders"), picture("/")])).toEqual(new Map([["1", ["/orders"]], ["1.1", ["/orders"]]]));
    // PCV: the picture check reads the requirement the check names directly (its sub-requirement 1.1 is shown beside it, never asked), and only while a read could change it.
    expect(visionRowsOf({ plan, pictures: [picture("/orders"), picture("/")], ...provenRun("pm1.1", DESKTOP) } as never, "d").map((row) => [row.claimId, row.pictures.map((shown) => shown.ref)])).toEqual([
      ["1", ["evidence:/orders-d-old", "evidence:/orders-d-new"]],
    ]);
    expect(visionRowsOf({ plan, pictures: [picture("/orders"), picture("/")] } as never, "d"), "no run: no read can change it").toEqual([]);
  });

  it("never by a page the run did not show, nor by a picture at another screen size", () => {
    expect(pictureCoversOf(planWith([measure("pm1", ["1"], "/orders")]), [picture("/")])).toBeUndefined();
    // A phone check: the run's desktop picture shows another screen.
    expect(pictureCoversOf(planWith([measure("pm1", ["1"], "/orders", { preset: "phone" })]), [picture("/orders")])).toBeUndefined();
    expect(pictureCoversOf(planWith([measure("pm1", ["1"], "/orders", { preset: "phone" })]), [picture("/orders", "phone")])?.get("1")).toEqual(["/orders"]);
    // A custom width the size of desktop is read at the policy's custom height (800 px), not the picture's 720 px: not the same screen.
    expect(pictureCoversOf(planWith([measure("pm1", ["1"], "/orders", { width: 1280 })]), [picture("/orders")])).toBeUndefined();
    // A preset the policy does not have is no size at all.
    expect(pictureCoversOf(planWith([measure("pm1", ["1"], "/orders", { preset: "watch" })]), [picture("/orders")])).toBeUndefined();
  });

  it("the picture check reads only the pictures at the check's screen size; a page check's or a look row's cover keeps every size", () => {
    const pictures = [picture("/orders"), picture("/orders", "phone")];
    const phoneOnly = coveringPicturesOf(planWith([measure("pm1", ["2"], "/orders", { preset: "phone" })]), pictures);
    expect(phoneOnly.get("2")?.map((shown) => shown.after)).toEqual(["evidence:/orders-phone-new"]);
    const pageCheck = coveringPicturesOf(planWith([measure("pm1", ["2"], "/orders", { preset: "phone" })], { pageChecks: [{ id: "c1", proves: ["2"], route: "/orders" }] as never }), pictures);
    expect(pageCheck.get("2")?.map((shown) => shown.after)).toEqual(["evidence:/orders-d-new", "evidence:/orders-phone-new"]);
    expect(visionRowsOf({ plan: planWith([measure("pm1", ["2"], "/orders", { preset: "phone" })]), pictures, ...provenRun("pm1.1", PHONE) } as never, "d").map((row) => row.pictures)).toEqual([[
      { side: "old", viewport: "phone", ref: "evidence:/orders-phone-old", state: "loaded" }, { side: "new", viewport: "phone", ref: "evidence:/orders-phone-new", state: "loaded" },
    ]]);
  });

  it("the estimate prices a measure check's rows when its screen size is one the run takes pictures at", () => {
    expect(visionPictureRowsOf(planWith([]))).toBe(0);
    expect(visionPictureRowsOf(planWith([measure("pm1", ["2"], "/orders")]))).toBe(1);
    // PCV: the requirement the check names, never its sub-requirement.
    expect(visionPictureRowsOf(planWith([measure("pm1", ["1"], "/orders", { preset: "phone" })]))).toBe(1);
    expect(visionPictureRowsOf(planWith([measure("pm1", ["1"], "/orders", { width: 1000 })]))).toBe(0);
  });
});
