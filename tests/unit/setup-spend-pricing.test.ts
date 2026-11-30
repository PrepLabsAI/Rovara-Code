// Setup spend pricing (money). A setup run's own spend and its stop used one flattened input rate for every input-side token (a cache read was charged at the cache WRITE rate, plus another quarter on writes), so a cache-heavy
// run was counted 4x to 9x above what the gateway settles and stopped at "reached its spending limit" with most of the budget unspent. These tests pin: every token class priced at its own rate and never below the gateway;
// a rate the source does not carry falls back upward; the reserve stays a worst case; a failed turn with no usage is counted; the same pricing runs the stand-in writer and the wiki build; and the run's spend is booked
// through the existing usage path once, so the Work card reads the cost.
// (What is left of this file: the pure per-class pricing. The run's own spend, the stand-in writer and the booking went with the old setup run.)
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dearestInputPerMTok, priceRatesOf, turnCostUsd, type ModelPrice } from "../../packages/worker/src/model-price.js";

/** The gateway's run price for an Anthropic-class model: input 3, output 15, cache read 0.3, and the 1 hour write bound 6 (the 5 minute write is 3.75). */
const GATEWAY: ModelPrice = { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 6 };
/** The prod shape: per turn, in tokens. */
const PROD_TURN = { input: 2_000, cacheRead: 90_000, cacheWrite: 4_000, output: 1_000 };
/** What the gateway really settles for that turn when the write was a 5 minute write. */
const PROD_SETTLE_USD = (2_000 * 3 + 1_000 * 15 + 90_000 * 0.3 + 4_000 * 3.75) / 1_000_000;

// ---- a tiny deterministic random source, so the property cases are the same on every run
function lcg(seed: number): () => number { let state = seed; return () => { state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296; return state / 4_294_967_296; }; }

describe("pricing a turn: every token class at its own rate", () => {
  it("prices the prod shape per class (about 12% over the gateway's 5 minute figure, which is the 1 hour write bound), not at the cache write rate for the whole context", () => {
    const own = turnCostUsd(GATEWAY, PROD_TURN);
    expect(own).toBeCloseTo(0.072, 6);
    expect(own).toBeGreaterThanOrEqual(PROD_SETTLE_USD);
    expect(own / PROD_SETTLE_USD).toBeLessThan(1.2);
    // The old arithmetic: one input rate = max(input, read, write) for read + write + input tokens, plus a quarter more on writes.
    const old = ((2_000 + 90_000 + 4_000 + 4_000 * 0.25) * 6 + 1_000 * 15) / 1_000_000;
    expect(old / PROD_SETTLE_USD).toBeGreaterThan(9);
  });

  it("a cache rate the source gave is used as given, a cache read of 0 included", () => {
    expect(priceRatesOf({ inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0, cacheWritePerMTok: 4 })).toEqual({ input: 3, output: 15, cacheRead: 0, cacheWrite: 4 });
  });

  it("a model with no cache rates is priced so it never under-counts: a read at the input rate, a write at twice the input rate", () => {
    const bare: ModelPrice = { inputPerMTok: 10, outputPerMTok: 50 };
    expect(priceRatesOf(bare)).toEqual({ input: 10, output: 50, cacheRead: 10, cacheWrite: 20 });
    expect(dearestInputPerMTok(bare)).toBe(20);
    expect(turnCostUsd(bare, { input: 0, output: 0, cacheRead: 100_000, cacheWrite: 0 })).toBeCloseTo(1, 9);
    expect(turnCostUsd(bare, { input: 0, output: 0, cacheRead: 0, cacheWrite: 100_000 })).toBeCloseTo(2, 9);
  });

  it("property: with no cache rates the figure is never below what any provider rate up to read = input and 1 hour write = 2 x input could charge", () => {
    const random = lcg(7);
    for (let i = 0; i < 500; i += 1) {
      const price: ModelPrice = { inputPerMTok: 0.1 + random() * 20, outputPerMTok: 0.1 + random() * 100 };
      const tokens = { input: Math.floor(random() * 300_000), output: Math.floor(random() * 20_000), cacheRead: Math.floor(random() * 300_000), cacheWrite: Math.floor(random() * 300_000) };
      const provider = { read: price.inputPerMTok * random(), write: price.inputPerMTok * (1 + random()) };
      const settled = (tokens.input * price.inputPerMTok + tokens.output * price.outputPerMTok + tokens.cacheRead * provider.read + tokens.cacheWrite * provider.write) / 1_000_000;
      expect(turnCostUsd(price, tokens)).toBeGreaterThanOrEqual(settled - 1e-12);
    }
  });

  it("property: at the run price (per-component maxima over the gateway's context tiers) the figure is never below the gateway's settle of any tier, a turn over 200K context included", () => {
    const base = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
    const long = { input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 };
    const maxima: ModelPrice = { inputPerMTok: 6, outputPerMTok: 22.5, cacheReadPerMTok: 0.6, cacheWritePerMTok: 7.5 };
    const random = lcg(11);
    let sawLong = false;
    for (let i = 0; i < 500; i += 1) {
      const tokens = { input: Math.floor(random() * 120_000), output: Math.floor(random() * 20_000), cacheRead: Math.floor(random() * 400_000), cacheWrite: Math.floor(random() * 120_000) };
      const tier = tokens.input + tokens.cacheRead + tokens.cacheWrite > 200_000 ? long : base;
      sawLong ||= tier === long;
      const settled = (tokens.input * tier.input + tokens.output * tier.output + tokens.cacheRead * tier.cacheRead + tokens.cacheWrite * tier.cacheWrite) / 1_000_000;
      expect(turnCostUsd(maxima, tokens)).toBeGreaterThanOrEqual(settled - 1e-12);
    }
    expect(sawLong).toBe(true);
  });

  it("no worker code imports the old flattened-rate constant (every price goes through turnCostUsd)", async () => {
    const dir = join(process.cwd(), "packages/worker/src");
    const files: string[] = [];
    const walk = async (path: string): Promise<void> => {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory()) await walk(join(path, entry.name)); else if (entry.name.endsWith(".ts")) files.push(join(path, entry.name));
      }
    };
    await walk(dir);
    for (const file of files) expect(await readFile(file, "utf8"), file).not.toMatch(/SETUP_CACHE_WRITE_EXTRA|[^_A-Z]CACHE_WRITE_EXTRA/u);
  });
});

// ---- a setup run on a scripted session
/** `empty`: the call failed before any reply streamed (a 429, an overload, `fetch failed`, a gateway refusal): no content and no stream. */
