// BV9P review F6: `jpegSizeOf` (contracts) says it reads a JPEG's size exactly as the model gateway does (`inlineImageBound` -> `jpegDimensions`), so a picture the gateway would refuse as unbounded is never sent.
// No test held that: three mutants of its checks (the whole frame header, a segment past the 64 KiB header, the standalone markers) survived. This holds it as a property: over a corpus of hand-made headers and
// a seeded fuzz of them, the contract reads a size exactly when the gateway bounds the picture, and the same size.
import { describe, expect, it } from "vitest";
import { jpegSizeOf } from "../../packages/contracts/src/vision-review.js";
import { inlineImageBound } from "../../packages/model-gateway/src/inline-image.js";

const segment = (marker: number, body: readonly number[]): number[] => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];
const frame = (marker: number, width: number, height: number, components = 3): number[] =>
  segment(marker, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, components, ...Array.from({ length: components * 3 }, (_, index) => index + 1)]);
const SCAN = [...segment(0xda, [1, 1, 0, 0, 0x3f, 0]), 0x00, 0xff, 0xd9];
const jpeg = (...parts: number[][]): Uint8Array => Uint8Array.from([0xff, 0xd8, ...parts.flat()]);

/** The gateway's reading: a size it bounds the picture by (its tokens), or undefined when it refuses it as unbounded. */
const gatewayTokens = (bytes: Uint8Array): number | undefined => inlineImageBound({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: Buffer.from(bytes).toString("base64") } })?.tokens;
/** The gateway's tokens for a size (`inline-image.ts`: sides clamped to 8000, patches capped at 4784, plus 256). */
const tokensOf = (size: { width: number; height: number }): number => Math.min(Math.ceil(Math.min(size.width, 8000) / 28) * Math.ceil(Math.min(size.height, 8000) / 28), 4784) + 256;

function expectParity(bytes: Uint8Array, label: string): void {
  const ours = jpegSizeOf(bytes);
  const theirs = gatewayTokens(bytes);
  expect(ours === undefined, `${label}: read exactly when the gateway bounds it`).toBe(theirs === undefined);
  if (ours !== undefined) expect(tokensOf(ours), `${label}: the same size`).toBe(theirs);
}

const CORPUS: Record<string, Uint8Array> = {
  plain: jpeg(frame(0xc0, 1280, 720), SCAN),
  progressive: jpeg(segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0]), frame(0xc2, 375, 812), SCAN),
  "two frames, the larger kept": jpeg(frame(0xc0, 100, 900), frame(0xc1, 800, 50), SCAN),
  "fill bytes before a marker": jpeg([0xff, 0xff], frame(0xc0, 640, 480), SCAN),
  "frame header not whole (components say 3, body has 1)": jpeg(segment(0xc0, [8, 0, 10, 0, 10, 3, 1, 1, 1]), SCAN),
  "frame shorter than 8": jpeg(segment(0xc0, [8, 0, 10, 0]), SCAN),
  "scan before any frame": jpeg(SCAN),
  "standalone marker (RST0)": jpeg([0xff, 0xd0], frame(0xc0, 10, 10), SCAN),
  "standalone marker (TEM)": jpeg([0xff, 0x01], frame(0xc0, 10, 10), SCAN),
  // Two segments of 40 000 bytes: the frame starts past the gateway's 64 KiB header window (one segment's length field holds at most 65 535).
  "a frame past the 64 KiB header": jpeg(segment(0xe1, Array.from({ length: 40_000 }, () => 0)), segment(0xe2, Array.from({ length: 40_000 }, () => 0)), frame(0xc0, 10, 10), SCAN),
  "a header that ends inside the 64 KiB window": jpeg(segment(0xe1, Array.from({ length: 40_000 }, () => 0)), frame(0xc0, 10, 10), SCAN),
  // A standalone marker followed by bytes that read as a length: a scan that took it for a segment would skip it and read the frame.
  "standalone marker (RST0) then a length": jpeg([0xff, 0xd0, 0x00, 0x02], frame(0xc0, 10, 10), SCAN),
  "standalone marker (TEM) then a length": jpeg([0xff, 0x01, 0x00, 0x02], frame(0xc0, 10, 10), SCAN),
  "standalone marker (EOI) then a length": jpeg([0xff, 0xd9, 0x00, 0x02], frame(0xc0, 10, 10), SCAN),
  "a segment length past the end": jpeg([0xff, 0xe0, 0x40, 0x00, 1, 2, 3]),
  "length under 2": jpeg([0xff, 0xe0, 0x00, 0x01], frame(0xc0, 10, 10), SCAN),
  "zero width": jpeg(frame(0xc0, 0, 10), SCAN),
  "no SOI": Uint8Array.from([0x00, 0xd8, ...frame(0xc0, 10, 10), ...SCAN]),
  "truncated after the marker": jpeg([0xff, 0xc0, 0x00]),
  "no scan at all": jpeg(frame(0xc0, 10, 10)),
};

/** A seeded generator (mulberry32), so a failure replays. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe("jpegSizeOf reads a JPEG's size exactly as the model gateway does", () => {
  it("over a corpus of headers: a size exactly when the gateway bounds the picture, and the same size", () => {
    for (const [label, bytes] of Object.entries(CORPUS)) expectParity(bytes, label);
    // The corpus reaches both answers, so parity is not met by refusing everything.
    expect(jpegSizeOf(CORPUS["plain"]!)).toEqual({ width: 1280, height: 720 });
    expect(jpegSizeOf(CORPUS["two frames, the larger kept"]!)).toEqual({ width: 800, height: 900 });
    expect(jpegSizeOf(CORPUS["frame header not whole (components say 3, body has 1)"]!)).toBeUndefined();
    expect(jpegSizeOf(CORPUS["a header that ends inside the 64 KiB window"]!)).toEqual({ width: 10, height: 10 });
    expect(jpegSizeOf(CORPUS["a frame past the 64 KiB header"]!)).toBeUndefined();
  });

  it("over a seeded fuzz of those headers (bytes changed, cut short, or repeated): the same answer as the gateway every time", () => {
    const next = random(0xb59);
    const seeds = Object.values(CORPUS).filter((bytes) => bytes.length < 4_096);
    for (let round = 0; round < 3_000; round += 1) {
      const base = seeds[Math.floor(next() * seeds.length)]!;
      const bytes = Uint8Array.from(base);
      const kind = next();
      if (kind < 0.6) {
        for (let flips = 1 + Math.floor(next() * 3); flips > 0; flips -= 1) bytes[2 + Math.floor(next() * (bytes.length - 2))] = Math.floor(next() * 256);
        expectParity(bytes, `round ${String(round)} (bytes changed)`);
      } else if (kind < 0.85) {
        expectParity(bytes.subarray(0, 2 + Math.floor(next() * (bytes.length - 2))), `round ${String(round)} (cut short)`);
      } else {
        const at = 2 + Math.floor(next() * (bytes.length - 2));
        expectParity(Uint8Array.from([...bytes.subarray(0, at), ...bytes.subarray(2, at), ...bytes.subarray(at)]), `round ${String(round)} (repeated)`);
      }
    }
  });
});
