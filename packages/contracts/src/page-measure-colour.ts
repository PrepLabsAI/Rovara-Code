// Colour for typed browser assertions (BV1): one parser for the resolved colour strings a browser returns, one colour space for distance and families (OKLab, OKLCH), and the WCAG contrast formula.
// The executor parses `getComputedStyle` itself with `parsePageColour` and sends three numbers and an alpha; the comparators (`page-measure-judge.ts`) read only those numbers. A string this parser does not know is undefined, which the
// executor reports as "couldn't check": never a guess, never a default colour.
// Browser-safe and pure.
import { z } from "zod";
import { hueInRange, type PageColourFamilies } from "./page-measure-policy.js";

/** A resolved colour: sRGB channels 0 to 255 (not rounded: `color(srgb ...)` has fractions) and an alpha 0 to 1. Out-of-gamut colours are not representable and read "couldn't check". */
export const PageColourSchema = z.object({ r: z.number().finite().min(0).max(255), g: z.number().finite().min(0).max(255), b: z.number().finite().min(0).max(255), alpha: z.number().finite().min(0).max(1) }).strict();
export type PageColour = z.infer<typeof PageColourSchema>;

/** A colour a check names exactly: `#rrggbb`, any case. Short and alpha forms are refused so that a value means one opaque colour. */
export const PAGE_HEX_COLOUR = /^#[0-9a-fA-F]{6}$/u;

const OPAQUE_EPSILON = 1e-9;
export const isOpaque = (colour: PageColour): boolean => colour.alpha >= 1 - OPAQUE_EPSILON;
export const isTransparent = (colour: PageColour): boolean => colour.alpha <= OPAQUE_EPSILON;

export function pageColourOfHex(hex: string): PageColour | undefined {
  if (!PAGE_HEX_COLOUR.test(hex)) return undefined;
  const value = Number.parseInt(hex.slice(1), 16);
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255, alpha: 1 };
}

// ---- parsing resolved values

const NUMBER = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?`;
const TOKEN = new RegExp(String.raw`^(${NUMBER})(%|deg)?$`, "iu");
type Token = { value: number; unit: "" | "%" | "deg" };

function tokenOf(text: string): Token | undefined {
  const match = TOKEN.exec(text);
  if (match === null) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? { value, unit: (match[2]?.toLowerCase() ?? "") as Token["unit"] } : undefined;
}

/** The channels and the alpha inside `name(...)`, comma or space separated, the alpha after `/` or as a fourth comma value. */
function argumentsOf(body: string): { channels: Token[]; alpha: Token | undefined } | undefined {
  const [main = "", slashAlpha, extra] = body.split("/");
  if (extra !== undefined) return undefined;
  const parts = main.includes(",") ? main.split(",").map((part) => part.trim()) : main.trim().split(/\s+/u);
  const tokens = parts.map(tokenOf);
  if (tokens.some((token) => token === undefined)) return undefined;
  const all = tokens as Token[];
  if (slashAlpha !== undefined) {
    const alpha = tokenOf(slashAlpha.trim());
    return alpha === undefined || all.length !== 3 ? undefined : { channels: all, alpha };
  }
  if (all.length === 3) return { channels: all, alpha: undefined };
  return all.length === 4 && main.includes(",") ? { channels: all.slice(0, 3), alpha: all[3] } : undefined;
}

const alphaOf = (token: Token | undefined): number | undefined => {
  if (token === undefined) return 1;
  if (token.unit === "deg") return undefined;
  const value = token.unit === "%" ? token.value / 100 : token.value;
  return value >= 0 && value <= 1 ? value : undefined;
};
const inGamut = (channel: number): boolean => channel >= -1e-6 && channel <= 255 + 1e-6;
const clampChannel = (channel: number): number => Math.min(255, Math.max(0, channel));

function colourOf(rgb: readonly number[], alpha: number | undefined): PageColour | undefined {
  if (alpha === undefined || rgb.length !== 3 || !rgb.every((channel) => Number.isFinite(channel) && inGamut(channel))) return undefined;
  const [r = 0, g = 0, b = 0] = rgb.map(clampChannel);
  return { r, g, b, alpha };
}

function fromRgb(args: { channels: Token[]; alpha: Token | undefined }): PageColour | undefined {
  if (args.channels.some((token) => token.unit === "deg")) return undefined;
  return colourOf(args.channels.map((token) => (token.unit === "%" ? token.value * 2.55 : token.value)), alphaOf(args.alpha));
}

function fromSrgbFunction(args: { channels: Token[]; alpha: Token | undefined }): PageColour | undefined {
  if (args.channels.some((token) => token.unit === "deg")) return undefined;
  return colourOf(args.channels.map((token) => (token.unit === "%" ? token.value / 100 : token.value) * 255), alphaOf(args.alpha));
}

function fromOklab(args: { channels: Token[]; alpha: Token | undefined }, polar: boolean): PageColour | undefined {
  const [lightness, second, third] = args.channels as [Token, Token, Token];
  if (lightness.unit === "deg" || second.unit === "deg" || (!polar && third.unit === "deg") || (polar && third.unit === "%")) return undefined;
  const l = lightness.unit === "%" ? lightness.value / 100 : lightness.value;
  // CSS Color 4: 100% of an OKLab axis or of OKLCH chroma is 0.4.
  const first = second.unit === "%" ? (second.value / 100) * 0.4 : second.value;
  const last = third.unit === "%" ? (third.value / 100) * 0.4 : third.value;
  const [a, b] = polar ? [first * Math.cos((last * Math.PI) / 180), first * Math.sin((last * Math.PI) / 180)] : [first, last];
  return colourOf(srgbOfOklab({ l, a, b }), alphaOf(args.alpha));
}

/** `color(srgb r g b [/ a])`: space syntax only, the sRGB space only. */
function fromColorFunction(inside: string): PageColour | undefined {
  const srgb = /^srgb\s+([^,]*)$/u.exec(inside.trim());
  const args = srgb === null ? undefined : argumentsOf(srgb[1] ?? "");
  return args === undefined ? undefined : fromSrgbFunction(args);
}

const NAMED: Readonly<Record<string, PageColour>> = { transparent: { r: 0, g: 0, b: 0, alpha: 0 } };

/**
 * A colour from a resolved CSS value: `rgb()`/`rgba()` (comma or space syntax), `color(srgb ...)`, `oklab()`, `oklch()`, `#rgb[a]`/`#rrggbb[aa]` and `transparent`. Anything else (a named colour other than transparent,
 * `currentcolor`, `lab()`, `color(display-p3 ...)`, an out-of-gamut value, a malformed string) is undefined: the caller reads "couldn't check".
 */
export function parsePageColour(text: string): PageColour | undefined {
  const value = text.trim().toLowerCase();
  if (Object.hasOwn(NAMED, value)) return NAMED[value];
  if (value.startsWith("#")) return fromHexAny(value);
  const match = /^(rgba?|oklab|oklch|color)\((.*)\)$/u.exec(value);
  if (match === null) return undefined;
  const [, name = "", inside = ""] = match;
  if (name === "color") return fromColorFunction(inside);
  const args = argumentsOf(inside);
  if (args === undefined) return undefined;
  if (name === "oklab" || name === "oklch") return inside.includes(",") ? undefined : fromOklab(args, name === "oklch");
  return fromRgb(args);
}

function fromHexAny(value: string): PageColour | undefined {
  if (!/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/u.test(value)) return undefined;
  const digits = value.length <= 5 ? [...value.slice(1)].map((digit) => digit + digit) : value.slice(1).match(/../gu) ?? [];
  const [r = 0, g = 0, b = 0, a = 255] = digits.map((pair) => Number.parseInt(pair, 16));
  return { r, g, b, alpha: a / 255 };
}

// ---- colour spaces

const linear = (channel: number): number => { const c = channel / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const gamma = (c: number): number => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.sign(c) * Math.abs(c) ** (1 / 2.4) - 0.055);

export interface PageOklab { l: number; a: number; b: number }
export interface PageOklch { l: number; c: number; h: number }

/** OKLab (Ottosson 2020) of an sRGB colour; the alpha is ignored. */
export function oklabOfPageColour(colour: PageColour): PageOklab {
  const [r, g, b] = [linear(colour.r), linear(colour.g), linear(colour.b)];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return { l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s };
}

function srgbOfOklab(lab: PageOklab): number[] {
  const l = (lab.l + 0.3963377774 * lab.a + 0.2158037573 * lab.b) ** 3;
  const m = (lab.l - 0.1055613458 * lab.a - 0.0638541728 * lab.b) ** 3;
  const s = (lab.l - 0.0894841775 * lab.a - 1.291485548 * lab.b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map(gamma);
}

export function oklchOfPageColour(colour: PageColour): PageOklch {
  const lab = oklabOfPageColour(colour);
  const hue = (Math.atan2(lab.b, lab.a) * 180) / Math.PI;
  return { l: lab.l, c: Math.hypot(lab.a, lab.b), h: hue < 0 ? hue + 360 : hue };
}

/** The distance of two colours in OKLab, x 100 (about 2 is a just-noticeable difference). Alphas are not compared: the comparators refuse a colour that is not opaque before they measure. */
export function pageColourDistance(left: PageColour, right: PageColour): number {
  const [x, y] = [oklabOfPageColour(left), oklabOfPageColour(right)];
  return 100 * Math.hypot(x.l - y.l, x.a - y.a, x.b - y.b);
}

// ---- families

export type PageColourFamilyReading = { family: string } | { couldNotCheck: "between_neutral_and_colour" | "family_border" | "no_family" };

/** The canonical family name a word names in a table (a name or an alias), or undefined. */
export function pageColourFamilyNamed(word: string, table: PageColourFamilies): string | undefined {
  return [...table.hues, ...table.neutrals].find((family) => family.name === word || family.aliases.includes(word))?.name;
}

const hueDistanceToEdge = (hue: number, range: { from: number; to: number }): number => {
  const fromStart = ((hue - range.from) % 360 + 360) % 360;
  const toEnd = ((range.to - hue) % 360 + 360) % 360;
  return Math.min(fromStart, toEnd);
};

/** The one family an opaque colour belongs to under a table, or why it has none. Two families, a border, or the zone between neutral and coloured are "couldn't check". */
export function pageColourFamilyOf(colour: PageColour, table: PageColourFamilies): PageColourFamilyReading {
  const { l, c, h } = oklchOfPageColour(colour);
  if (c >= table.neutralMaxChroma && c < table.chromaticMinChroma) return { couldNotCheck: "between_neutral_and_colour" };
  const neutral = c < table.neutralMaxChroma;
  const holding = neutral ? table.neutrals.filter((family) => l >= family.lightness.from && l <= family.lightness.to) : table.hues.filter((family) => hueInRange(h, family.hue));
  if (holding.length !== 1) return { couldNotCheck: holding.length === 0 ? "no_family" : "family_border" };
  const family = holding[0]!;
  const nearEdge = "lightness" in family
    ? (family.lightness.from > 0 && l - family.lightness.from < table.lightnessBorder) || (family.lightness.to < 1 && family.lightness.to - l < table.lightnessBorder)
    : hueDistanceToEdge(h, family.hue) < table.hueBorderDeg;
  return nearEdge ? { couldNotCheck: "family_border" } : { family: family.name };
}

// ---- contrast

/** WCAG 2 relative luminance of an sRGB colour. */
export function pageRelativeLuminance(colour: PageColour): number {
  return 0.2126 * linear(colour.r) + 0.7152 * linear(colour.g) + 0.0722 * linear(colour.b);
}

/** WCAG 2 contrast ratio of two opaque colours, 1 to 21, not rounded (WCAG compares the exact value). */
export function pageContrastRatio(foreground: PageColour, background: PageColour): number {
  const [x, y] = [pageRelativeLuminance(foreground), pageRelativeLuminance(background)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
