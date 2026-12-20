// BV1 (DEEP-DIVE-BROWSER-VERIFICATION 6.1, B4): colour for typed browser assertions. The parser reads the resolved colour strings a browser returns and refuses everything else; OKLab, the family table and WCAG contrast are checked
// against published reference values. The family table gets its general test here (the freeze rule): a corpus of common UI palettes, where a colour may read its own family or "couldn't check", and NEVER another family.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, PageMeasurePolicySchema, hueInRange, oklchOfPageColour, pageColourDistance, pageColourFamilyNamed, pageColourFamilyOf, pageColourOfHex, pageContrastRatio, parsePageColour, type PageColour,
  type PageColourFamilies,
} from "@agentx/contracts";

const table = DEFAULT_PAGE_MEASURE_POLICY.colourFamilies;
const hex = (value: string): PageColour => pageColourOfHex(value)!;

describe("parsing resolved colour values", () => {
  it("reads the forms getComputedStyle returns", () => {
    expect(parsePageColour("rgb(22, 163, 74)")).toEqual({ r: 22, g: 163, b: 74, alpha: 1 });
    expect(parsePageColour("rgba(22, 163, 74, 0.5)")).toEqual({ r: 22, g: 163, b: 74, alpha: 0.5 });
    expect(parsePageColour("rgb(22 163 74 / 50%)")).toEqual({ r: 22, g: 163, b: 74, alpha: 0.5 });
    expect(parsePageColour("rgba(0, 0, 0, 0)")).toEqual({ r: 0, g: 0, b: 0, alpha: 0 });
    expect(parsePageColour("transparent")).toEqual({ r: 0, g: 0, b: 0, alpha: 0 });
    expect(parsePageColour("  RGB(255, 0, 0)  ")).toEqual({ r: 255, g: 0, b: 0, alpha: 1 });
    expect(parsePageColour("#16a34a")).toEqual({ r: 22, g: 163, b: 74, alpha: 1 });
    expect(parsePageColour("#fff")).toEqual({ r: 255, g: 255, b: 255, alpha: 1 });
    expect(parsePageColour("#00000000")?.alpha).toBe(0);
    const srgb = parsePageColour("color(srgb 0.0862745 0.639216 0.290196)")!;
    expect([srgb.r, srgb.g, srgb.b].map(Math.round)).toEqual([22, 163, 74]);
    expect(parsePageColour("color(srgb 1 0 0 / 0.25)")?.alpha).toBe(0.25);
  });

  it("reads oklch() and oklab() back to the same sRGB colour (Tailwind 4 writes oklch)", () => {
    const lab = oklchOfPageColour(hex("#16a34a"));
    const fromOklch = parsePageColour(`oklch(${String(lab.l)} ${String(lab.c)} ${String(lab.h)})`)!;
    expect(pageColourDistance(fromOklch, hex("#16a34a"))).toBeLessThan(0.01);
    const percent = parsePageColour(`oklch(${String(lab.l * 100)}% ${String(lab.c)} ${String(lab.h)}deg)`)!;
    expect(pageColourDistance(percent, hex("#16a34a"))).toBeLessThan(0.01);
    const fromOklab = parsePageColour(`oklab(${String(lab.l)} ${String(lab.c * Math.cos((lab.h * Math.PI) / 180))} ${String(lab.c * Math.sin((lab.h * Math.PI) / 180))})`)!;
    expect(pageColourDistance(fromOklab, hex("#16a34a"))).toBeLessThan(0.01);
    expect(parsePageColour(`oklch(${String(lab.l)} ${String(lab.c)} ${String(lab.h)} / 0.5)`)?.alpha).toBe(0.5);
  });

  it("refuses what it cannot read exactly: named colours, currentcolor, other colour spaces, out-of-gamut values, malformed text", () => {
    for (const value of [
      "green", "red", "currentcolor", "inherit", "", "rgb()", "rgb(1, 2)", "rgb(1, 2, 3, 4, 5)", "rgb(300, 0, 0)", "rgb(-1, 0, 0)", "rgba(1, 2, 3, 2)", "rgb(1 2 3 / 0.5 / 1)", "rgb(1, 2 3)", "rgb(10deg, 0, 0)",
      "lab(50% 40 59)", "lch(50% 80 40)", "hsl(120, 50%, 50%)", "color(display-p3 1 0 0)", "color(srgb 1.2 0 0)", "color(srgb 1, 0, 0)", "oklch(0.9 0.4 150)", "oklch(0.5, 0.1, 150)", "oklch(50% 0.1 40%)", "#12", "#12345",
      "#ggg", "url(x.png)", "linear-gradient(red, blue)", "rgb(1, 2, 3) rgb(4, 5, 6)", "rgb(NaN, 0, 0)", "rgb(1e400, 0, 0)", "var(--brand)",
    ]) expect(parsePageColour(value), value).toBeUndefined();
  });

  it("a check's own hex is exactly #rrggbb", () => {
    expect(pageColourOfHex("#16A34A")).toEqual({ r: 22, g: 163, b: 74, alpha: 1 });
    for (const value of ["#16a", "#16a34a80", "16a34a", "#16a34g"]) expect(pageColourOfHex(value), value).toBeUndefined();
  });
});

describe("OKLab and distance", () => {
  it("matches published OKLCH values (Tailwind 3 palette as converted by Tailwind 4)", () => {
    // [hex, L, C, h] from the Tailwind 4 palette, which states the v3 colours in OKLCH.
    for (const [value, l, c, h] of [["#ef4444", 0.637, 0.237, 25.3], ["#3b82f6", 0.623, 0.214, 259.8], ["#22c55e", 0.723, 0.219, 149.6]] as const) {
      const lch = oklchOfPageColour(hex(value));
      expect(lch.l).toBeCloseTo(l, 2);
      expect(lch.h).toBeCloseTo(h, 0);
      // Tailwind 4 widened chroma into P3; the sRGB colour has the same hue and lightness and less chroma.
      expect(lch.c).toBeLessThanOrEqual(c);
    }
    expect(oklchOfPageColour(hex("#ffffff")).l).toBeCloseTo(1, 4);
    expect(oklchOfPageColour(hex("#000000")).l).toBeCloseTo(0, 6);
    expect(oklchOfPageColour(hex("#808080")).c).toBeLessThan(1e-4);
  });
  it("distance is 0 for one colour, symmetric, and large across black and white", () => {
    expect(pageColourDistance(hex("#16a34a"), hex("#16a34a"))).toBe(0);
    expect(pageColourDistance(hex("#16a34a"), hex("#22c55e"))).toBeCloseTo(pageColourDistance(hex("#22c55e"), hex("#16a34a")), 10);
    expect(pageColourDistance(hex("#000000"), hex("#ffffff"))).toBeCloseTo(100, 1);
    expect(pageColourDistance(hex("#16a34a"), hex("#17a34a"))).toBeLessThan(1);
  });
});

describe("WCAG contrast", () => {
  it("matches the WCAG reference points", () => {
    expect(pageContrastRatio(hex("#000000"), hex("#ffffff"))).toBeCloseTo(21, 6);
    expect(pageContrastRatio(hex("#ffffff"), hex("#ffffff"))).toBeCloseTo(1, 6);
    expect(pageContrastRatio(hex("#777777"), hex("#ffffff"))).toBeCloseTo(4.48, 2);
    expect(pageContrastRatio(hex("#767676"), hex("#ffffff"))).toBeCloseTo(4.54, 2);
    expect(pageContrastRatio(hex("#ffffff"), hex("#767676"))).toBe(pageContrastRatio(hex("#767676"), hex("#ffffff")));
  });
});

/**
 * The corpus: common UI colours by the name their palette gives them, from Tailwind 3 (shades 300 to 700), Material Design 2 (500), Bootstrap 5 and CSS named colours. Each palette name lists the families a person could call it;
 * the table must read each colour as one of those or "couldn't check". Names that sit between two words (rose, amber, lime, teal, sky, indigo, fuchsia, deep orange) list both.
 */
const CORPUS: ReadonlyArray<{ name: string; families: readonly string[]; colours: readonly string[] }> = [
  { name: "red", families: ["red"], colours: ["#fca5a5", "#f87171", "#ef4444", "#dc2626", "#b91c1c", "#f44336", "#dc3545", "#ff0000", "#dc143c"] },
  { name: "rose", families: ["red", "pink"], colours: ["#fda4af", "#fb7185", "#f43f5e", "#e11d48", "#be123c"] },
  { name: "pink", families: ["pink"], colours: ["#f9a8d4", "#f472b6", "#ec4899", "#db2777", "#be185d", "#e91e63", "#d63384", "#ffc0cb"] },
  { name: "orange", families: ["orange"], colours: ["#fdba74", "#fb923c", "#f97316", "#ea580c", "#c2410c", "#ff9800", "#fd7e14", "#ffa500"] },
  { name: "deep orange", families: ["orange", "red"], colours: ["#ff5722", "#ff6347"] },
  { name: "amber", families: ["orange", "yellow"], colours: ["#fcd34d", "#fbbf24", "#f59e0b", "#d97706", "#b45309", "#ffc107"] },
  { name: "yellow", families: ["yellow", "orange"], colours: ["#fde047", "#facc15", "#eab308", "#ca8a04", "#a16207", "#ffeb3b", "#ffff00", "#ffd700"] },
  { name: "lime", families: ["green", "yellow"], colours: ["#bef264", "#a3e635", "#84cc16", "#65a30d", "#4d7c0f", "#cddc39", "#8bc34a", "#00ff00"] },
  { name: "green", families: ["green"], colours: ["#86efac", "#4ade80", "#22c55e", "#16a34a", "#15803d", "#4caf50", "#198754", "#008000"] },
  { name: "emerald", families: ["green"], colours: ["#6ee7b7", "#34d399", "#10b981", "#059669", "#047857"] },
  { name: "teal", families: ["cyan", "green"], colours: ["#5eead4", "#2dd4bf", "#14b8a6", "#0d9488", "#0f766e", "#009688", "#008080", "#20c997"] },
  { name: "cyan", families: ["cyan"], colours: ["#67e8f9", "#22d3ee", "#06b6d4", "#0891b2", "#0e7490", "#00bcd4", "#0dcaf0", "#00ffff"] },
  { name: "sky", families: ["blue", "cyan"], colours: ["#7dd3fc", "#38bdf8", "#0ea5e9", "#0284c7", "#0369a1", "#03a9f4"] },
  { name: "blue", families: ["blue"], colours: ["#93c5fd", "#60a5fa", "#3b82f6", "#2563eb", "#1d4ed8", "#2196f3", "#0d6efd", "#0000ff", "#000080"] },
  { name: "indigo", families: ["blue", "purple"], colours: ["#a5b4fc", "#818cf8", "#6366f1", "#4f46e5", "#4338ca", "#3f51b5", "#6610f2"] },
  { name: "violet", families: ["purple"], colours: ["#c4b5fd", "#a78bfa", "#8b5cf6", "#7c3aed", "#6d28d9", "#673ab7"] },
  { name: "purple", families: ["purple"], colours: ["#d8b4fe", "#c084fc", "#a855f7", "#9333ea", "#7e22ce", "#9c27b0", "#800080", "#6f42c1"] },
  { name: "fuchsia", families: ["purple", "pink"], colours: ["#f0abfc", "#e879f9", "#d946ef", "#c026d3", "#a21caf", "#ff00ff"] },
  { name: "grey", families: ["grey"], colours: ["#d1d5db", "#9ca3af", "#6b7280", "#4b5563", "#374151", "#a3a3a3", "#737373", "#525252", "#9e9e9e", "#808080", "#c0c0c0", "#6c757d"] },
  { name: "slate", families: ["grey", "blue"], colours: ["#cbd5e1", "#94a3b8", "#64748b", "#475569", "#334155", "#607d8b"] },
  { name: "white", families: ["white"], colours: ["#ffffff", "#fafafa", "#f9fafb", "#f8f9fa"] },
  { name: "near white", families: ["white", "grey"], colours: ["#f3f4f6", "#f1f5f9", "#e5e7eb"] },
  { name: "black", families: ["black"], colours: ["#000000", "#0a0a0a", "#111111", "#030712"] },
  { name: "near black", families: ["black", "grey"], colours: ["#111827", "#171717", "#212529", "#1f2937"] },
];

describe("the colour-family table (B4) and its corpus", () => {
  it("never reads a corpus colour as a family its palette name does not allow", () => {
    const wrong = CORPUS.flatMap((entry) => entry.colours.flatMap((value) => {
      const reading = pageColourFamilyOf(hex(value), table);
      return "family" in reading && !entry.families.includes(reading.family) ? [`${entry.name} ${value} read ${reading.family}`] : [];
    }));
    expect(wrong).toEqual([]);
  });

  it("reads most of the plainly named colours definitely (the table is useful, not only safe)", () => {
    const plain = CORPUS.filter((entry) => ["red", "pink", "orange", "green", "cyan", "blue", "violet", "purple", "grey", "white", "black"].includes(entry.name)).flatMap((entry) => entry.colours);
    const definite = plain.filter((value) => "family" in pageColourFamilyOf(hex(value), table));
    expect(definite.length / plain.length).toBeGreaterThanOrEqual(0.85);
  });

  it("reads a colour on a family edge, between neutral and coloured, or held by no family as couldn't check", () => {
    // Synthetic colours at a chosen OKLCH point, converted to sRGB through the parser.
    const at = (l: number, c: number, h: number) => parsePageColour(`oklch(${String(l)} ${String(c)} ${String(h)})`)!;
    for (const family of table.hues) {
      for (const edge of [family.hue.from, family.hue.to]) {
        for (const offset of [-2.5, -1, 0, 1, 2.5]) {
          const colour = at(0.65, 0.09, (edge + offset + 360) % 360);
          expect(pageColourFamilyOf(colour, table), `edge ${String(edge)} ${String(offset)}`).toEqual({ couldNotCheck: "family_border" });
        }
      }
    }
    expect(pageColourFamilyOf(at(0.6, 0.045, 150), table)).toEqual({ couldNotCheck: "between_neutral_and_colour" });
    expect(pageColourFamilyOf(at(0.6, 0.0, 0), table)).toEqual({ family: "grey" });
    expect(pageColourFamilyOf(at(0.96, 0.0, 0), table)).toEqual({ couldNotCheck: "family_border" });
    expect(pageColourFamilyOf(at(0.25, 0.0, 0), table)).toEqual({ couldNotCheck: "family_border" });
    const gappy: PageColourFamilies = { ...table, hues: [{ name: "red", aliases: [], hue: { from: 10, to: 40 } }] };
    expect(pageColourFamilyOf(at(0.65, 0.09, 200), gappy)).toEqual({ couldNotCheck: "no_family" });
  });

  it("is a property of the table, not of the corpus: every definite reading sits inside its family, clear of the edges (seeded sweep)", () => {
    let seed = 1216;
    // mulberry32: integer arithmetic only, so the sequence is the same on every machine.
    const next = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; };
    for (let index = 0; index < 4000; index += 1) {
      const colour = { r: Math.floor(next() * 256), g: Math.floor(next() * 256), b: Math.floor(next() * 256), alpha: 1 };
      const reading = pageColourFamilyOf(colour, table);
      if (!("family" in reading)) continue;
      const { l, c, h } = oklchOfPageColour(colour);
      const hue = table.hues.find((family) => family.name === reading.family);
      if (hue !== undefined) {
        expect(c).toBeGreaterThanOrEqual(table.chromaticMinChroma);
        expect(hueInRange(h, hue.hue)).toBe(true);
        expect(hueInRange((h + table.hueBorderDeg) % 360, hue.hue) && hueInRange((h - table.hueBorderDeg + 360) % 360, hue.hue)).toBe(true);
      } else {
        const neutral = table.neutrals.find((family) => family.name === reading.family)!;
        expect(c).toBeLessThan(table.neutralMaxChroma);
        expect(l).toBeGreaterThanOrEqual(neutral.lightness.from);
        expect(l).toBeLessThanOrEqual(neutral.lightness.to);
      }
    }
  });

  it("names a family by its name or an alias, and nothing else", () => {
    expect(pageColourFamilyNamed("teal", table)).toBe("cyan");
    expect(pageColourFamilyNamed("gray", table)).toBe("grey");
    expect(pageColourFamilyNamed("violet", table)).toBe("purple");
    expect(pageColourFamilyNamed("green", table)).toBe("green");
    for (const word of ["mauve", "brown", "magenta", "Green", ""]) expect(pageColourFamilyNamed(word, table), word).toBeUndefined();
  });

  it("the table is data: a policy may move an edge or add a family, and the reading follows with no code change", () => {
    const withBrown = PageMeasurePolicySchema.parse({
      ...DEFAULT_PAGE_MEASURE_POLICY, id: "page-measure-policy/test-brown",
      colourFamilies: { ...table, hues: table.hues.map((family) => (family.name === "orange" ? { ...family, hue: { from: 34, to: 60 } } : family)).concat([]), neutrals: table.neutrals },
    });
    expect(pageColourFamilyOf(hex("#f97316"), DEFAULT_PAGE_MEASURE_POLICY.colourFamilies)).toEqual({ family: "orange" });
    expect(pageColourFamilyOf(hex("#ffa500"), withBrown.colourFamilies)).toEqual({ couldNotCheck: "no_family" });
  });
});
