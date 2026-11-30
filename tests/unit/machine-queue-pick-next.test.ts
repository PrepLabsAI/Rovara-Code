// Task queue Q1: the order a waiting run gets a machine in (core/machine-queue/pick-next.ts). Plain values, no store.
import { describe, expect, it } from "vitest";
import { BACKGROUND_AGING_MS, pickNext, type CompanyRoom, type Waiter } from "../../packages/broker/src/core/machine-queue/pick-next.js";

const NOW = Date.parse("2026-11-29T12:00:00.000Z");
const waiter = (id: string, over: Partial<Waiter> = {}): Waiter => ({ operationId: id, companyId: "A", personId: "p1", class: "interactive", enqueuedAt: NOW - 60_000, weight: 2, ...over });
const room = (running: number, cap: number, byPerson: Record<string, number> = {}): CompanyRoom => ({ running, cap, byPerson });
const ids = (waiters: readonly Waiter[]): string[] => waiters.map((entry) => entry.operationId);

/** A small deterministic generator, so a failing case can be replayed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
}

describe("who gets the next machine", () => {
  it("serves one company's requests oldest first", () => {
    const result = pickNext({ waiters: [waiter("late", { enqueuedAt: NOW - 1_000 }), waiter("early", { enqueuedAt: NOW - 9_000 })], companies: { A: room(0, 5) }, now: NOW });
    expect(ids(result.grants)).toEqual(["early", "late"]);
  });

  it("stops at the company's cap and says the company is what holds the rest", () => {
    const result = pickNext({ waiters: [waiter("1"), waiter("2"), waiter("3")], companies: { A: room(1, 2) }, now: NOW });
    expect(result.grants).toHaveLength(1);
    expect(result.blocked.map((entry) => entry.by)).toEqual(["COMPANY", "COMPANY"]);
  });

  it("a person who started many tasks does not keep a colleague's first start waiting", () => {
    const waiters = [...Array.from({ length: 4 }, (_, index) => waiter(`busy-${index}`, { personId: "busy", enqueuedAt: NOW - 50_000 + index })), waiter("first", { personId: "new", enqueuedAt: NOW - 1_000 })];
    const result = pickNext({ waiters, companies: { A: room(2, 3, { busy: 2 }) }, now: NOW });
    expect(ids(result.grants)).toEqual(["first"]);
  });

  it("when the install is short, the company using the least of its own cap goes first", () => {
    const waiters = [waiter("a", { companyId: "A", enqueuedAt: NOW - 90_000 }), waiter("b", { companyId: "B", enqueuedAt: NOW - 1_000 })];
    const result = pickNext({ waiters, companies: { A: room(6, 10), B: room(1, 10) }, install: { used: 10, cap: 12, held: false }, now: NOW });
    expect(ids(result.grants)).toEqual(["b"]);
    expect(result.blocked).toEqual([{ waiter: waiters[0], by: "INSTALL" }]);
  });

  it("names the held install cap as AWS having no capacity", () => {
    const result = pickNext({ waiters: [waiter("a")], companies: { A: room(0, 5) }, install: { used: 4, cap: 4, held: true }, now: NOW });
    expect(result.blocked.map((entry) => [entry.waiter.operationId, entry.by])).toEqual([["a", "AWS_CAPACITY"]]);
  });

  it("a person's start goes ahead of background work, until the background work has waited half an hour", () => {
    const background = waiter("nightly", { class: "background", enqueuedAt: NOW - 10 * 60_000 });
    const person = waiter("person", { enqueuedAt: NOW - 1_000, personId: "p2" });
    expect(ids(pickNext({ waiters: [background, person], companies: { A: room(0, 1) }, now: NOW }).grants)).toEqual(["person"]);
    const aged = { ...background, enqueuedAt: NOW - BACKGROUND_AGING_MS };
    expect(ids(pickNext({ waiters: [aged, person], companies: { A: room(0, 1) }, now: NOW }).grants)).toEqual(["nightly"]);
  });

  it("a company with no known cap is granted nothing", () => {
    const result = pickNext({ waiters: [waiter("x", { companyId: "unknown" })], companies: { A: room(0, 5) }, now: NOW });
    expect(result.grants).toEqual([]);
    expect(result.blocked).toHaveLength(1);
  });

  it("is the same for the same input, whatever order the waiters come in", () => {
    const waiters = Array.from({ length: 12 }, (_, index) => waiter(`w${index}`, { personId: `p${index % 3}`, enqueuedAt: NOW - index * 1_000 }));
    const forward = pickNext({ waiters, companies: { A: room(0, 7) }, now: NOW });
    const backward = pickNext({ waiters: [...waiters].reverse(), companies: { A: room(0, 7) }, now: NOW });
    expect(ids(forward.grants)).toEqual(ids(backward.grants));
  });
});

describe("properties of the order", () => {
  it("never grants past a company's cap or the install's room, and grants whenever something fits", () => {
    const next = random(7);
    for (let round = 0; round < 300; round += 1) {
      const companyIds = ["A", "B", "C"].slice(0, 1 + Math.floor(next() * 3));
      const companies = Object.fromEntries(companyIds.map((id) => { const cap = 1 + Math.floor(next() * 6); return [id, room(Math.floor(next() * (cap + 1)), cap)]; }));
      const install = next() < 0.6 ? { used: Math.floor(next() * 12), cap: 4 + Math.floor(next() * 12), held: false } : undefined;
      const waiters = Array.from({ length: Math.floor(next() * 14) }, (_, index) => waiter(`w${round}-${index}`, {
        companyId: companyIds[Math.floor(next() * companyIds.length)]!, personId: `p${Math.floor(next() * 4)}`, class: next() < 0.3 ? "background" : "interactive", enqueuedAt: NOW - Math.floor(next() * 3_600_000), weight: 1 + Math.floor(next() * 3),
      }));
      const { grants, blocked } = pickNext({ waiters, companies, install, now: NOW });
      expect(grants.length + blocked.length).toBe(waiters.length);
      for (const id of companyIds) expect(companies[id]!.running + grants.filter((entry) => entry.companyId === id).length <= Math.max(companies[id]!.cap, companies[id]!.running)).toBe(true);
      if (install !== undefined) expect(install.used + grants.reduce((sum, entry) => sum + entry.weight, 0) <= Math.max(install.cap, install.used)).toBe(true);
      // Nothing left over could have been granted: a blocked waiter is blocked by a cap that is full for it.
      const used = (install?.used ?? 0) + grants.reduce((sum, entry) => sum + entry.weight, 0);
      for (const { waiter: left } of blocked) {
        const company = companies[left.companyId]!;
        const companyFull = company.running + grants.filter((entry) => entry.companyId === left.companyId).length >= company.cap;
        expect(companyFull || (install !== undefined && used + left.weight > install.cap)).toBe(true);
      }
    }
  });

  it("with fewer free slots than waiters, aged background work still gets a turn", () => {
    const old = waiter("old-background", { class: "background", enqueuedAt: NOW - 2 * BACKGROUND_AGING_MS, personId: "system" });
    const fresh = Array.from({ length: 5 }, (_, index) => waiter(`new-${index}`, { enqueuedAt: NOW - 100 * index, personId: "p9" }));
    const result = pickNext({ waiters: [old, ...fresh], companies: { A: room(0, 2) }, now: NOW });
    expect(ids(result.grants)).toContain("old-background");
  });
});
