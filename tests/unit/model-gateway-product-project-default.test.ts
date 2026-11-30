import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { FixedCapsSource } from "../../packages/model-gateway/src/caps.js";
import { InMemoryMeter, type MeterScope } from "../../packages/model-gateway/src/meter.js";
import { createProductCaps } from "../../packages/model-gateway/src/product-route.js";
import { PRODUCT_COMPANY_OWNER } from "../../packages/model-gateway/src/product-keys.js";
import { now } from "./model-gateway-fixture.js";
import { change, cid, iss, maintainer, storeKit } from "./model-gateway-product-fixture.js";
beforeAll(denyNetwork);

// AI-STORES V3-2 (owner 2026-11-30): the $50 default is each project's month; app AI has NO company default. The company month row is capped only by a
// ceiling an admin typed in (`setCeiling`); the coding company month still gates (a company with no monthly settings gets no product call).
const DOLLAR = 1_000_000;
const WEB = "web", API = "api";
const scopeOf = (pid: string, tid: string): MeterScope => ({ iss, cid, pid, tid });
const coding = (companyMonth = 1_000 * DOLLAR) => new FixedCapsSource({ task: 1_000 * DOLLAR, projectMonth: 1_000 * DOLLAR, companyMonth });
const world = () => {
  const kit = storeKit();
  const meter = new InMemoryMeter(() => now, undefined, undefined, { combinedCompanyRow: false });
  const capsFor = async (pid: string, source = coding()) => createProductCaps(kit.store, source).capsFor(scopeOf(pid, "task_0"));
  /** `amount` of spend in $2 calls (the default task cap), each its own task; the first refusal is returned, else the last hold. */
  const spend = async (pid: string, tag: string, amount: number, source = coding()) => {
    let last: Awaited<ReturnType<typeof meter.reserve>> | undefined;
    for (let done = 0, n = 0; done < amount; n++) {
      const part = Math.min(2 * DOLLAR, amount - done);
      last = await meter.reserve({ scope: scopeOf(pid, `task_${tag}_${n}`), caps: await capsFor(pid, source), estimateMicros: part });
      if (!last.ok) return last;
      await meter.settle(last.reservation, part); done += part;
    }
    return last!;
  };
  const ceiling = async (companyMonthMicros: number) => kit.store.setCeiling({ ...change(PRODUCT_COMPANY_OWNER, 0), ceiling: { companyMonthMicros } });
  return { kit, meter, capsFor, spend, ceiling };
};

describe("app AI: the $50 default is per project, no company default", () => {
  it("an unset ceiling leaves the company month out of the caps (the project's own $50 and $2 per task stay)", async () => {
    const w = world();
    expect(await w.capsFor(WEB)).toEqual({ task: 2 * DOLLAR, projectMonth: 50 * DOLLAR });
    expect(await w.capsFor(API)).toEqual({ task: 2 * DOLLAR, projectMonth: 50 * DOLLAR });
  });
  it("two projects each spend $30 in one month with no ceiling: both are served", async () => {
    const w = world();
    expect((await w.spend(WEB, "a", 30 * DOLLAR)).ok).toBe(true);
    expect((await w.spend(API, "b", 30 * DOLLAR)).ok).toBe(true);
    expect((await w.spend(API, "c", 15 * DOLLAR)).ok).toBe(true);
    // The company row still counts the month so far (a ceiling set later sees it), but carries no cap.
    expect((await w.meter.read(scopeOf(WEB, "task_a_0"))).find((r) => r.item === "company")).toMatchObject({ spentMicros: 75 * DOLLAR });
  });
  it("each project still stops at its own $50", async () => {
    const w = world();
    expect((await w.spend(WEB, "a", 40 * DOLLAR)).ok).toBe(true);
    const over = await w.spend(WEB, "b", 20 * DOLLAR);
    expect(over).toMatchObject({ ok: false, reason: "cap", item: "project" });
    expect((await w.spend(API, "c", 40 * DOLLAR)).ok).toBe(true);
  });
  it("an admin's own cap for one project applies to it alone", async () => {
    const w = world();
    await w.kit.store.connect({ ...change(WEB, 0, maintainer), sourceId: "src_gem", provider: "gemini", key: "AIza" + "a".repeat(35) });
    await w.kit.store.setCaps({ ...change(WEB, 1), caps: { taskMicros: 2 * DOLLAR, projectMonthMicros: 10 * DOLLAR } });
    expect((await w.capsFor(WEB)).projectMonth).toBe(10 * DOLLAR);
    expect((await w.capsFor(API)).projectMonth).toBe(50 * DOLLAR);
    expect(await w.spend(WEB, "a", 20 * DOLLAR)).toMatchObject({ ok: false, item: "project" });
    expect((await w.spend(API, "b", 20 * DOLLAR)).ok).toBe(true);
  });
});

describe("app AI: an explicit company ceiling is still enforced", () => {
  it("a ceiling of $50 stops the second project's $30 at the company row, and a raised ceiling serves it", async () => {
    const w = world(); await w.ceiling(50 * DOLLAR);
    expect((await w.capsFor(WEB)).companyMonth).toBe(50 * DOLLAR);
    expect((await w.spend(WEB, "a", 30 * DOLLAR)).ok).toBe(true);
    expect(await w.spend(API, "b", 30 * DOLLAR)).toMatchObject({ ok: false, reason: "cap", item: "company" });
    await w.kit.store.setCeiling({ ...change(PRODUCT_COMPANY_OWNER, 1), ceiling: { companyMonthMicros: 200 * DOLLAR } });
    expect((await w.spend(API, "c", 30 * DOLLAR)).ok).toBe(true);
  });
  it("a ceiling larger than the coding company month is bounded by it (unchanged); a smaller one wins", async () => {
    const w = world(); await w.ceiling(500 * DOLLAR);
    expect((await w.capsFor(WEB, coding(80 * DOLLAR))).companyMonth).toBe(80 * DOLLAR);
    await w.kit.store.setCeiling({ ...change(PRODUCT_COMPANY_OWNER, 1), ceiling: { companyMonthMicros: 20 * DOLLAR } });
    expect((await w.capsFor(WEB, coding(80 * DOLLAR))).companyMonth).toBe(20 * DOLLAR);
  });
  it("a company with no monthly settings at all still gets no product call (unchanged, not a default)", async () => {
    const w = world();
    expect(await w.capsFor(WEB, new FixedCapsSource({ task: 1, projectMonth: 1 }))).toEqual({});
  });
  it("money already counted under an older $50 company cap keeps working once the cap is gone", async () => {
    const w = world();
    // A hold taken with the old cap ($50 on the company row), settled after the cap was removed.
    const old = { task: 2 * DOLLAR, projectMonth: 50 * DOLLAR, companyMonth: 50 * DOLLAR };
    const held = await w.meter.reserve({ scope: scopeOf(WEB, "task_1"), caps: old, estimateMicros: 2 * DOLLAR });
    if (!held.ok) throw new Error("hold refused");
    await w.meter.settle(held.reservation, 3 * DOLLAR);
    expect((await w.spend(API, "t2", 49 * DOLLAR)).ok).toBe(true);
    expect((await w.meter.read(scopeOf(WEB, "task_1"))).find((r) => r.item === "company")).toMatchObject({ spentMicros: 52 * DOLLAR });
  });
});
