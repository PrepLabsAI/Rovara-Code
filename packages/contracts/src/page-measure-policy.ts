// The strictness knobs of typed browser assertions (BV1), as DATA. The owner is still choosing how strict a screen proof is, so nothing here is wired into a comparator or the proof rule as a literal: the colour-family table, the
// screen sizes, the tolerances at each comparator's edge, the stable-read count, which kinds need the live canary and how many independent reviews a Proven needs all come from one `PageMeasurePolicy` value that every caller passes in.
//
// Two rules keep a knob from opening a false-Proven path:
//   1. Floors the schema enforces. A policy that asks for no review, a single read, no live canary for a kind that has one, or a negative band is refused at parse, not tolerated at run time. A knob can make a proof stricter or wider at its edges ("couldn't check"
//      more often); it can never switch a guard off.
//   2. A band is never a pass. Each comparator returns pass, fail, or "couldn't check"; a band widens only the "couldn't check" region between pass and fail. A larger band can turn a pass or a fail into "couldn't check", never a
//      fail into a pass.
// Every run records the policy id it was judged under (`PageMeasureRun.policyId`), and the proof rule reads "couldn't check" when that is not the policy it is asked to judge with.
// Browser-safe and pure: nothing here imports a Node module, reads a file or runs anything.
import { z } from "zod";

/** A name in the policy's own vocabulary (a family, an alias, a screen size): lowercase letters, 2 to 16 of them. */
export const PAGE_MEASURE_TERM = /^[a-z]{2,16}$/u;
const Term = z.string().regex(PAGE_MEASURE_TERM, "lowercase letters, 2 to 16");
const Finite = z.number().finite();
const NonNegative = Finite.min(0);

/** Screen sizes in CSS pixels. Width 240 to 3840, height 240 to 4000. */
export const PAGE_VIEWPORT_WIDTH_MIN = 240;
export const PAGE_VIEWPORT_WIDTH_MAX = 3840;
export const PAGE_VIEWPORT_HEIGHT_MIN = 240;
export const PAGE_VIEWPORT_HEIGHT_MAX = 4000;
export const PageViewportSizeSchema = z.object({
  width: z.number().int().min(PAGE_VIEWPORT_WIDTH_MIN).max(PAGE_VIEWPORT_WIDTH_MAX),
  height: z.number().int().min(PAGE_VIEWPORT_HEIGHT_MIN).max(PAGE_VIEWPORT_HEIGHT_MAX),
}).strict();
export type PageViewportSize = z.infer<typeof PageViewportSizeSchema>;

/** A hue family: OKLCH hue degrees from `from` (inclusive) to `to` (exclusive), wrapping through 0 when `from > to` (pink: 340 to 13). */
const HueFamilySchema = z.object({ name: Term, aliases: z.array(Term).max(6).default([]), hue: z.object({ from: Finite.min(0).lt(360), to: Finite.min(0).lt(360) }).strict() }).strict()
  .refine((family) => family.hue.from !== family.hue.to, "a hue range has some width");
/** A neutral family: OKLab lightness from `from` to `to`, both inclusive, for colours with almost no chroma. Neighbours may touch; a lightness that two families hold is "couldn't check". */
const NeutralFamilySchema = z.object({ name: Term, aliases: z.array(Term).max(6).default([]), lightness: z.object({ from: Finite.min(0).max(1), to: Finite.min(0).max(1) }).strict() }).strict()
  .refine((family) => family.lightness.from < family.lightness.to, "a lightness range runs low to high");

/** The width of a hue range in degrees, with wrap-around. */
export const hueSpanOf = (range: { from: number; to: number }): number => ((range.to - range.from) % 360 + 360) % 360;
/** Whether a hue (degrees) sits in a range, `from` inclusive, `to` exclusive, wrapping. */
export const hueInRange = (hue: number, range: { from: number; to: number }): boolean => ((hue - range.from) % 360 + 360) % 360 < hueSpanOf(range);

const rangesOverlap = (left: { from: number; to: number }, right: { from: number; to: number }): boolean => hueInRange(right.from, left) || hueInRange(left.from, right);

/**
 * How a colour word ("green") is read. A colour whose chroma is below `neutralMaxChroma` is neutral and read by lightness; at or above `chromaticMinChroma` it is chromatic and read by hue; between the two it is "couldn't check".
 * A colour within `hueBorderDeg` of a hue family's edge, or within `lightnessBorder` of a neutral family's edge, is "couldn't check": a border colour never passes.
 */
export const PageColourFamiliesSchema = z.object({
  hues: z.array(HueFamilySchema).min(1).max(16),
  neutrals: z.array(NeutralFamilySchema).max(6),
  neutralMaxChroma: Finite.min(0).max(0.4),
  chromaticMinChroma: Finite.min(0).max(0.4),
  hueBorderDeg: NonNegative.max(30),
  lightnessBorder: NonNegative.max(0.2),
}).strict().superRefine((table, context) => {
  if (table.neutralMaxChroma > table.chromaticMinChroma) context.addIssue({ code: "custom", path: ["chromaticMinChroma"], message: "the chromatic floor is at or above the neutral ceiling" });
  const words = [...table.hues, ...table.neutrals].flatMap((family) => [family.name, ...family.aliases]);
  if (new Set(words).size !== words.length) context.addIssue({ code: "custom", message: "each family name and alias is used once" });
  table.hues.forEach((family, index) => {
    if (table.hues.slice(index + 1).some((other) => rangesOverlap(family.hue, other.hue))) context.addIssue({ code: "custom", path: ["hues", index], message: "hue families do not overlap" });
  });
  table.neutrals.forEach((family, index) => {
    if (table.neutrals.slice(index + 1).some((other) => family.lightness.from < other.lightness.to && other.lightness.from < family.lightness.to)) context.addIssue({ code: "custom", path: ["neutrals", index], message: "neutral families do not overlap" });
  });
});
export type PageColourFamilies = z.infer<typeof PageColourFamiliesSchema>;

/** The kinds a policy can ask the live canary for (section 6.4: there is a general in-browser mutation for these two only). */
export const PAGE_MEASURE_CANARY_KINDS = ["style", "fits"] as const;

/**
 * The bands at each comparator's edge. Each widens only the "couldn't check" region (rule 2 above). Units: OKLab distance x 100 for colour (about 2 is a just-noticeable difference), CSS pixels for boxes, the raw unit of the
 * property for numbers, the WCAG ratio for contrast.
 */
const BandsSchema = z.object({
  /** `colourIs` an exact value: a pass within `colourExactTolerance`, "couldn't check" up to `colourExactTolerance + colourBand`. */
  colourExactTolerance: NonNegative.max(20),
  colourBand: NonNegative.max(20),
  /** `colourDiffersFrom`: a pass at `colourMinDifference` or more, a fail below `colourMinDifference - colourBand`. */
  colourMinDifference: Finite.min(1).max(100),
  layoutBandPx: NonNegative.max(16),
  /** `alignedWith`: a pass within `alignTolerancePx`. */
  alignTolerancePx: NonNegative.max(16),
  numberBand: NonNegative.max(16),
  contrastBand: NonNegative.max(1),
  fitsBandPx: NonNegative.max(16),
}).strict().refine((bands) => bands.colourMinDifference > bands.colourBand, { path: ["colourBand"], message: "the difference floor stays above its band" });

/** The review rule (B2): how many independent reviews must agree. The floor is one: a policy cannot switch the review off. */
const ReviewSchema = z.object({ reviewsRequired: z.number().int().min(1).max(3) }).strict();

export const PageMeasurePolicySchema = z.object({
  /** Recorded on every run and verdict, so a change of policy never mixes with an older run. */
  id: z.string().regex(/^page-measure-policy\/[a-z0-9][a-z0-9.-]{0,40}$/u),
  /** The fixed screen sizes (B5), by name. The default is the size a check without a viewport is read at. */
  viewports: z.record(Term, PageViewportSizeSchema),
  defaultViewport: Term,
  /** The height of a screen a requirement names only by its width ("at 414 px"). */
  customViewportHeight: z.number().int().min(PAGE_VIEWPORT_HEIGHT_MIN).max(PAGE_VIEWPORT_HEIGHT_MAX),
  colourFamilies: PageColourFamiliesSchema,
  bands: BandsSchema,
  /** The stable-read rule (6.2): each measure is read this many times and every read must be equal. The floor is two. */
  stableReads: z.number().int().min(2).max(5),
  canaryRequiredFor: z.array(z.enum(PAGE_MEASURE_CANARY_KINDS)).max(PAGE_MEASURE_CANARY_KINDS.length),
  review: ReviewSchema,
}).strict().superRefine((policy, context) => {
  const names = Object.keys(policy.viewports);
  if (names.length === 0 || names.length > 6) context.addIssue({ code: "custom", path: ["viewports"], message: "one to six screen sizes" });
  if (!(policy.defaultViewport in policy.viewports)) context.addIssue({ code: "custom", path: ["defaultViewport"], message: "the default is one of the screen sizes" });
  if (new Set(policy.canaryRequiredFor).size !== policy.canaryRequiredFor.length) context.addIssue({ code: "custom", path: ["canaryRequiredFor"], message: "each kind once" });
  // A floor, like the review and the stable read: the live canary is a guard (section 7), so a policy cannot leave out a kind that has one.
  if (PAGE_MEASURE_CANARY_KINDS.some((kind) => !policy.canaryRequiredFor.includes(kind))) context.addIssue({ code: "custom", path: ["canaryRequiredFor"], message: "every kind with a live canary needs it" });
});
export type PageMeasurePolicy = z.infer<typeof PageMeasurePolicySchema>;

/**
 * The proposed default (section 9: B4 colour words with a family table, B5 three screen sizes, B2 one independent review). The hue edges sit midway between the hue clusters of common UI palettes (the corpus test,
 * `tests/unit/page-measure-colour-1216.test.ts`, reads them), and a colour on an edge reads "couldn't check". These are proposals: the owner can replace any value without a code change.
 */
export const DEFAULT_PAGE_MEASURE_POLICY: PageMeasurePolicy = PageMeasurePolicySchema.parse({
  id: "page-measure-policy/v1",
  viewports: { phone: { width: 375, height: 812 }, tablet: { width: 768, height: 1024 }, desktop: { width: 1280, height: 720 } },
  defaultViewport: "desktop",
  customViewportHeight: 800,
  colourFamilies: {
    hues: [
      { name: "pink", hue: { from: 340, to: 13 } },
      { name: "red", hue: { from: 13, to: 34 } },
      { name: "orange", hue: { from: 34, to: 78 } },
      { name: "yellow", hue: { from: 78, to: 120 } },
      { name: "green", hue: { from: 120, to: 175 } },
      { name: "cyan", aliases: ["teal", "aqua", "turquoise"], hue: { from: 175, to: 230 } },
      { name: "blue", hue: { from: 230, to: 282 } },
      { name: "purple", aliases: ["violet"], hue: { from: 282, to: 340 } },
    ],
    neutrals: [
      { name: "black", lightness: { from: 0, to: 0.25 } },
      { name: "grey", aliases: ["gray"], lightness: { from: 0.25, to: 0.96 } },
      { name: "white", lightness: { from: 0.96, to: 1 } },
    ],
    neutralMaxChroma: 0.035,
    chromaticMinChroma: 0.06,
    hueBorderDeg: 3,
    lightnessBorder: 0.02,
  },
  bands: { colourExactTolerance: 2, colourBand: 2, colourMinDifference: 10, layoutBandPx: 1, alignTolerancePx: 1, numberBand: 0, contrastBand: 0, fitsBandPx: 0 },
  stableReads: 2,
  canaryRequiredFor: ["style", "fits"],
  review: { reviewsRequired: 1 },
});

/** The size a viewport reference means under a policy, or undefined when it names a size the policy does not have (never a guess). */
export function pageViewportSizeOf(reference: { preset: string } | { width: number } | undefined, policy: PageMeasurePolicy): PageViewportSize | undefined {
  if (reference === undefined) return policy.viewports[policy.defaultViewport];
  if ("preset" in reference) return Object.hasOwn(policy.viewports, reference.preset) ? policy.viewports[reference.preset] : undefined;
  return { width: reference.width, height: policy.customViewportHeight };
}
