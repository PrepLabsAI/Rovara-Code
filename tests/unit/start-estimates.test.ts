import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { startEstimates } from "../../packages/broker/src/core/cost/start-estimates.js";
import { sonnetStages } from "../support/estimate-stages.js";
import { parsePreviewV2, parsePreviewRequestV2 } from "../../packages/contracts/src/start-estimates.js";
const orgId = "org_corehost00000000000a";
const asOf = "2026-11-18T12:00:00.000Z";
const av = <T>(value: T) => ({ state: "available" as const, value });
const un = { state: "unavailable" as const, reason: "not_measured" as const };
const context = { policyRevision: "1", stages: sonnetStages(), limits: [{ scope: "engine_day" as const, maximumMicros: av(5_000_000), availableMicros: av(1_000_000), heldMicros: av(4_000_000), resetAt: un }], initialHoldCeilingMicros: 5_000_000 };
const input = { orgId, project: "web", request: { quoteVersion: 2 as const }, asOf, context };
const store: Parameters<typeof startEstimates>[0]["store"] = { query: async () => ({ items: [] }) };
describe("advisory start comparison", () => {
 it("returns distinct default estimates, planning exposure and the start blocker without any writable capability", async () => {
  const quote = await startEstimates({ store }, input);
  expect(parsePreviewV2(quote)).toEqual(quote);
  // Priced from the request (owner decision 2026-12-03), on a Sonnet-priced model, for a request that names one file: Quick is the whole run; Full is its planning alone. Typical is the median task, up to the 9-in-10 task.
  // The starting limit is the $10 task ceiling whatever the estimate; the hold is that, capped by the hold ceiling.
  expect(quote.options.map(q => [q.path, q.range, q.planningAllowanceMicros, q.initialHoldMicros])).toEqual([
   ["QUICK", av({ lowMicros: 510_000, highMicros: 1_260_000 }), av(10_000_000), av(5_000_000)],
   ["FULL", av({ lowMicros: 230_000, highMicros: 530_000 }), av(10_000_000), av(5_000_000)],
  ]);
  expect(quote.options[0].basis).toMatchObject({ kind: "default", defaultVersion: av("token-profile-v1"), samples: 0, modelPriced: true, confidence: "low", interval: av({ lowQuantile: 0.5, highQuantile: 0.9, targetCoverage: 0.9, observedCoverage: un, validationSamples: 0 }) });
  expect(quote.options[0].firstBindingLimit).toEqual(av({ scope: "engine_day", appliesAt: "start", requiredMicros: av(5_000_000), availableMicros: 1_000_000, blocked: true, reason: "held" }));
  expect(quote.options[0].limitCoverage).toBe("partial");
  expect(Object.keys(store)).toEqual(["query"]);
 });
 it("names the four stages Cloud already labels, and the stages add up to the whole task", async () => {
  const quote = await startEstimates({ store }, input);
  for (const q of quote.options) {
   expect(q.stages.filter(s => !s.optional).map(s => s.stage)).toEqual(["plan", "build", "test", "review"]);
   const sum = (key: "lowMicros" | "highMicros") => q.stages.filter(s => s.included).reduce((n, s) => n + (s.range.state === "available" ? s.range.value[key] : 0), 0);
   expect(q.range).toEqual(av({ lowMicros: sum("lowMicros"), highMicros: sum("highMicros") }));
   expect(q.notices).not.toContain("legacy_dollar_default");
  }
 });
 it("a stage with no price is counted at the cautious rate and says so, never 'unavailable' with no reason", async () => {
  const quote = await startEstimates({ store }, { ...input, context: { ...context, stages: {} } });
  const quick = quote.options[0];
  expect(quick.range.state).toBe("available");
  expect(quick.basis.modelPriced).toBe(false);
  expect(quick.stages.find(s => s.stage === "build")).toMatchObject({ price: { state: "unavailable", reason: "missing_price" } });
  expect((quick.range as { value: { highMicros: number } }).value.highMicros).toBeGreaterThan(5_000_000);
 });
 it("ticking optional work adds its own number instead of blanking the estimate", async () => {
  const plain = await startEstimates({ store }, input);
  const ticked = await startEstimates({ store }, { ...input, request: { quoteVersion: 2, options: { eval: true, secondReview: true } } });
  expect(parsePreviewV2(ticked)).toEqual(ticked);
  // A Full task's Start prices its planning alone: a second review and an eval wait for the plan, so they add nothing to its range and say they are priced later.
  expect(ticked.options[1].range).toEqual(plain.options[1].range);
  expect(ticked.options[1].stages.find(s => s.stage === "eval")).toMatchObject({ optional: true, included: false, range: { state: "unavailable", reason: "not_measured" } });
  const designed = await startEstimates({ store }, { ...input, request: { quoteVersion: 2, options: { designReview: true } } });
  expect((designed.options[1].range as { value: { highMicros: number } }).value.highMicros).toBeGreaterThan((plain.options[1].range as { value: { highMicros: number } }).value.highMicros);
  for (const i of [0] as const) {
   expect(ticked.options[i].range.state).toBe("available");
   const valueOf = (range: unknown, key: "lowMicros" | "highMicros") => (range as { value: Record<string, number> }).value[key]!;
   const added = (key: "lowMicros" | "highMicros") => valueOf(ticked.options[i].range, key) - valueOf(plain.options[i].range, key);
   expect(added("lowMicros")).toBeGreaterThan(0);
   expect(added("highMicros")).toBeGreaterThan(added("lowMicros"));
   expect(ticked.options[i].stages.find(s => s.stage === "eval")).toMatchObject({ optional: true, included: true, range: { state: "available" } });
   expect(ticked.options[i].stages.find(s => s.stage === "designReview")).toMatchObject({ optional: true, included: false });
  }
 });
 it("refreshes identity for text, options, source, model, policy and price changes even at the same timestamp", async () => {
  const original = await startEstimates({ store }, input);
  for (const change of [
   { request: { quoteVersion: 2 as const, inputText: "changed" } },
   { request: { quoteVersion: 2 as const, options: { secondReview: true } } },
   { context: { ...context, policyRevision: "2" } },
   ...["model", "source", "price"].map(key => ({ context: { ...context, stages: { code: { model: un, source: un, price: un, [key]: av(key === "model" ? { provider: "anthropic", modelId: "changed" } : key === "source" ? { kind: "rovara_ai", id: "r", name: "R", provider: "anthropic", connectionRevision: "2" } : { authority: "gateway", version: "2", hash: "abc", fetchedAt: asOf }) } } } })),
  ]) {
   const next = await startEstimates({ store }, { ...input, ...change });
   expect(next.inputsDigest).not.toBe(original.inputsDigest);
   expect(next.quoteId).not.toBe(original.quoteId);
  }
 });
 it("refuses malformed money, incomplete option pairs, unbounded options and unknown input fields", async () => {
  const quote = await startEstimates({ store }, input);
  expect(parsePreviewV2({ ...quote, options: [quote.options[0]] })).toBeUndefined();
  expect(parsePreviewV2({ ...quote, options: quote.options.map(q => ({ ...q, initialHoldMicros: av(-1) })) })).toBeUndefined();
  expect(parsePreviewRequestV2({ quoteVersion: 2, inputText: "x".repeat(4001) })).toBeUndefined();
  expect(parsePreviewRequestV2({ quoteVersion: 2, companyId: orgId })).toBeUndefined();
 });
});



it("pins the mirrored PreviewV2 contract and member boundary", () => {
 const bytes = readFileSync("packages/contracts/src/start-estimates.ts");
 expect(createHash("sha256").update(bytes).digest("hex")).toBe("d0d2c86977336096d1f808e00a6a220ba9a61360a367d8c2a4030f0a4fc2e2e3");
});

 it("keeps only each binding scope and status when restricting a quote, idempotently", async () => {
  const { restrictPreviewV2 } = await import("../../packages/contracts/src/start-estimates.js");
  const numbers = (v: unknown): number[] => typeof v === "number" ? [v] : v !== null && typeof v === "object" ? Object.values(v).flatMap(numbers) : [];
  for (const scope of ["engine_task", "project_task", "engine_day", "gateway_task", "project_month", "person_month", "company_month", "purpose_month"] as const) {
   const raw = await startEstimates({ store }, { ...input, context: { ...context, limits: [{ ...context.limits[0]!, scope }] } });
   const member = restrictPreviewV2(raw);
   expect(parsePreviewV2(member)).toEqual(member);
   expect(restrictPreviewV2(member)).toEqual(member);
   for (const q of member.options) {
    const rawBinding = raw.options[member.options.indexOf(q)]!.firstBindingLimit;
    expect(q.firstBindingLimit).toEqual(av({ scope: "RESTRICTED", bindingScope: scope, blocked: rawBinding.state === "available" ? rawBinding.value?.blocked ?? null : null }));
    expect(numbers(q.firstBindingLimit)).toEqual([]);
   }
  }
 });


