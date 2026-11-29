import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import * as contract from "../../packages/model-gateway/src/meter.js";
const bytes = readFileSync(new URL("../../contracts/shared/charge-receipt.v1.json", import.meta.url));
it("pins the canonical charge receipt schema", () => {
  expect(createHash("sha256").update(bytes).digest("hex")).toBe("78a9a0cb4eb435c187a78ff06083949e3bdd7eca9057f12237818d3cbc069257");
});
it("reads the canonical receipt and refuses unsafe money and false finality", () => {
  const read = Reflect.get(contract, "parseChargeReceiptV1") as (v: unknown) => unknown;
  expect(read).toBeTypeOf("function");
  const receipt = (JSON.parse(bytes.toString()) as { examples: Array<Record<string, unknown>> }).examples[0]!;
  expect(read(receipt)).toEqual(receipt);
  for (const patch of [{ amountMicros: { state: "available", value: -1 } }, { revision: 1.5 }, { status: "final" }, { currency: "EUR" }, { injected: true }]) expect(read({ ...receipt, ...patch })).toBeUndefined();
});

it("accepts only bounded, explicitly never-confirmed 24h estimates and never makes them final", () => {
  const read = Reflect.get(contract, "parseChargeReceiptV1") as (v: unknown) => unknown;
  const receipt = (JSON.parse(bytes.toString()) as { examples: Array<Record<string, unknown>> }).examples[0]!;
  const estimate = { ...receipt, revision: 2, replacesRevision: 1, status: "estimated", reason: "missing_usage", neverConfirmed: true, amountMicros: { state: "available", value: 40 } };
  expect(read(estimate)).toEqual(estimate);
  for (const patch of [{ neverConfirmed: false }, { neverConfirmed: undefined }, { status: "final" }, { amountMicros: { state: "available", value: 81 } }, { usageComplete: true }]) expect(read({ ...estimate, ...patch })).toBeUndefined();
});

it("reads a receipt that says the model's price was unknown, in only the shapes a customer-paid call can have", () => {
  const read = Reflect.get(contract, "parseChargeReceiptV1") as (v: unknown) => unknown;
  const receipt = (JSON.parse(bytes.toString()) as { examples: Array<Record<string, unknown>> }).examples[0]!;
  const customerPaid = { ...receipt, billing: "external_provider", billableMicros: { state: "available", value: 0 } };
  const reported = { ...customerPaid, status: "final", reason: "reported_cost", amountMicros: { state: "available", value: 1200 }, providerCostMicros: { state: "available", value: 1200 }, priceUnknown: true };
  // Reported cost: final, priceUnknown set.
  expect(read(reported)).toEqual(reported);
  // Nothing reported: recorded as zero, estimated, never confirmed later.
  const zero = { ...customerPaid, status: "estimated", reason: "missing_usage", amountMicros: { state: "available", value: 0 }, priceUnknown: true };
  expect(read(zero)).toEqual(zero);
  // A receipt without it reads exactly as before.
  expect(read(receipt)).toEqual(receipt);
  for (const patch of [
    { priceUnknown: false }, { priceUnknown: "yes" },
    // Rovara-billed calls always have a price.
    { billing: "customer" }, { billing: "exempt" },
  ]) expect(read({ ...reported, ...patch }), JSON.stringify(patch)).toBeUndefined();
  // An unknown-price estimate is a zero, never a guessed amount; and it is not the awaiting-usage hold.
  expect(read({ ...zero, amountMicros: { state: "available", value: 5 } })).toBeUndefined();
  expect(read({ ...zero, status: "awaiting_usage", amountMicros: { state: "available", value: 80 } })).toBeUndefined();
});

it("accepts priceUnknown only on the two receipt kinds an unknown-price call can have: final reported cost, or an estimated zero", () => {
  const read = Reflect.get(contract, "parseChargeReceiptV1") as (v: unknown) => unknown;
  const receipt = (JSON.parse(bytes.toString()) as { examples: Array<Record<string, unknown>> }).examples[0]!;
  const customerPaid = { ...receipt, billing: "external_provider", billableMicros: { state: "available", value: 0 } };
  const rated = { ...customerPaid, status: "final", reason: "rated_usage", usageComplete: true, amountMicros: { state: "available", value: 7 },
    usage: { state: "available", value: { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0 } },
    price: { state: "available", value: { authority: "gateway", version: "1", hash: "h", fetchedAt: "2026-11-01T00:00:00.000Z" } } };
  const notSent = { ...customerPaid, status: "final", reason: "confirmed_not_sent", amountMicros: { state: "available", value: 0 } };
  // Both are good receipts without the flag; with it they are refused (a rated call has a known price; a not-sent call has no unknown price).
  expect(read(rated)).toEqual(rated);
  expect(read(notSent)).toEqual(notSent);
  expect(read({ ...rated, priceUnknown: true })).toBeUndefined();
  expect(read({ ...notSent, priceUnknown: true })).toBeUndefined();
});
