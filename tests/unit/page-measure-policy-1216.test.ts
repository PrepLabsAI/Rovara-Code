// BV1: the strictness knobs of typed browser assertions are DATA (the owner is still choosing them). One `PageMeasurePolicy` value holds the screen sizes, the colour-family table, the bands, the stable-read count, the canary kinds
// and the review count. These tests hold the floors the schema enforces (a policy can never switch a guard off) and show each knob moving a verdict with no code change.
import { describe, expect, it } from "vitest";
import { DEFAULT_PAGE_MEASURE_POLICY, PageMeasurePolicySchema, hueInRange, hueSpanOf, pageViewportSizeOf, type PageMeasurePolicy } from "@agentx/contracts";

const base = DEFAULT_PAGE_MEASURE_POLICY;
const parse = (change: (policy: PageMeasurePolicy) => unknown) => PageMeasurePolicySchema.safeParse(change(structuredClone(base)));

describe("the default policy", () => {
  it("is the section 9 proposal: three screen sizes, one review, two reads, canary for style and fits", () => {
    expect(base.viewports).toEqual({ phone: { width: 375, height: 812 }, tablet: { width: 768, height: 1024 }, desktop: { width: 1280, height: 720 } });
    expect(base.defaultViewport).toBe("desktop");
    expect(base.review.reviewsRequired).toBe(1);
    expect(base.stableReads).toBe(2);
    expect([...base.canaryRequiredFor].sort()).toEqual(["fits", "style"]);
    expect(PageMeasurePolicySchema.parse(base)).toEqual(base);
  });
  it("its hue families cover the whole circle with no overlap", () => {
    const total = base.colourFamilies.hues.reduce((sum, family) => sum + hueSpanOf(family.hue), 0);
    expect(total).toBeCloseTo(360, 9);
    for (let hue = 0; hue < 360; hue += 0.25) expect(base.colourFamilies.hues.filter((family) => hueInRange(hue, family.hue)).length, String(hue)).toBe(1);
  });
});

describe("floors: a policy cannot switch a guard off", () => {
  it("refuses no review, one read, a negative or oversized band, and a difference floor inside its own band", () => {
    expect(parse((policy) => ({ ...policy, review: { reviewsRequired: 0 } })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, review: {} })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, stableReads: 1 })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, stableReads: 2.5 })).success).toBe(false);
    for (const key of Object.keys(base.bands)) expect(parse((policy) => ({ ...policy, bands: { ...policy.bands, [key]: -0.1 } })).success, key).toBe(false);
    expect(parse((policy) => ({ ...policy, bands: { ...policy.bands, layoutBandPx: Number.NaN } })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, bands: { ...policy.bands, colourMinDifference: 2, colourBand: 2 } })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, bands: { ...policy.bands, colourMinDifference: 0 } })).success).toBe(false);
  });
  it("refuses a default screen size it does not define, no sizes, a size out of range and an unknown or repeated canary kind", () => {
    expect(parse((policy) => ({ ...policy, defaultViewport: "watch" })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, viewports: {} })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, viewports: { ...policy.viewports, tiny: { width: 100, height: 800 } } })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, viewports: { ...policy.viewports, Phone: { width: 375, height: 812 } } })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, canaryRequiredFor: ["layout"] })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, canaryRequiredFor: ["style", "style"] })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, canaryRequiredFor: [] })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, canaryRequiredFor: ["fits"] })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, canaryRequiredFor: ["fits", "style"] })).success).toBe(true);
  });
  it("refuses a family table with overlapping families, a repeated word, an empty range or a chroma floor under the neutral ceiling", () => {
    const families = base.colourFamilies;
    expect(parse((policy) => ({ ...policy, colourFamilies: { ...families, hues: [...families.hues, { name: "brown", aliases: [], hue: { from: 40, to: 60 } }] } })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, colourFamilies: { ...families, hues: [{ name: "aa", aliases: [], hue: { from: 350, to: 20 } }, { name: "bb", aliases: [], hue: { from: 10, to: 30 } }] } })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, colourFamilies: { ...families, hues: [{ name: "red", aliases: ["green"], hue: { from: 13, to: 34 } }, ...families.hues.filter((family) => family.name !== "red")] } })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, colourFamilies: { ...families, hues: [{ name: "red", aliases: [], hue: { from: 13, to: 13 } }] } })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, colourFamilies: { ...families, neutrals: [{ name: "black", aliases: [], lightness: { from: 0, to: 0.5 } }, { name: "grey", aliases: [], lightness: { from: 0.4, to: 1 } }] } })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, colourFamilies: { ...families, neutralMaxChroma: 0.1, chromaticMinChroma: 0.05 } })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, colourFamilies: { ...families, hues: [] } })).success).toBe(false);
  });
  it("refuses an unknown key and a malformed id", () => {
    expect(parse((policy) => ({ ...policy, allowVisionProof: true })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, id: "strict" })).success).toBe(false);
    expect(parse((policy) => ({ ...policy, id: "page-measure-policy/Has Spaces" })).success).toBe(false);
  });
});

describe("screen sizes are data", () => {
  it("a named size, the default, and a width a requirement names (with the policy's height)", () => {
    expect(pageViewportSizeOf({ preset: "phone" }, base)).toEqual({ width: 375, height: 812 });
    expect(pageViewportSizeOf(undefined, base)).toEqual({ width: 1280, height: 720 });
    expect(pageViewportSizeOf({ width: 414 }, base)).toEqual({ width: 414, height: 800 });
  });
  it("a name the policy does not have is undefined, never a guess, even one an object inherits", () => {
    for (const name of ["watch", "constructor", "tostring", "hasownproperty"]) expect(pageViewportSizeOf({ preset: name }, base), name).toBeUndefined();
  });
  it("a policy may add a size or move the default", () => {
    const wide = PageMeasurePolicySchema.parse({ ...base, id: "page-measure-policy/wide", viewports: { ...base.viewports, wide: { width: 1920, height: 1080 } }, defaultViewport: "wide" });
    expect(pageViewportSizeOf({ preset: "wide" }, wide)).toEqual({ width: 1920, height: 1080 });
    expect(pageViewportSizeOf(undefined, wide)).toEqual({ width: 1920, height: 1080 });
    expect(pageViewportSizeOf({ preset: "wide" }, base)).toBeUndefined();
  });
});
