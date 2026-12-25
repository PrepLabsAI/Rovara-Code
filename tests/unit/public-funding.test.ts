import { describe, expect, it } from "vitest";
import { fundingAllows, publicFunding, publicCompany, PUBLIC_ALLOWANCE } from "../../packages/model-gateway/src/public-funding.js";
import type { Item } from "../../packages/model-gateway/src/dynamo.js";

const cid = "org_plg1aaaaaaaaaaaaaaaa";
const at = "2026-12-24T00:00:00.000Z";
const decision = { companyId: cid, version: 1, githubUserId: 24, installationId: 52, state: "granted", at };
const allowance = { companyId: cid, allowanceUsdMicros: PUBLIC_ALLOWANCE, version: 1, updatedAt: at, updatedBy: "system:public-trial" };
const meter = { item: "allowance", company: cid, committed: PUBLIC_ALLOWANCE, spentMicros: 0, reservedMicros: PUBLIC_ALLOWANCE, estimatedMicros: 0, overrun: false };
function fixture() {
  const rows = new Map<string, Item>([
    ["V1", { version: 1, runs: true }], ["PUBLIC_ACCESS", decision],
    ["TRIAL", { companyId: cid, githubUserId: 24, unlockedAt: at }], ["ROVARA_AI_ALLOWANCE", allowance],
  ]);
  const funding = publicFunding({ async get(table, key, options) {
    expect(options?.consistent).toBe(true);
    expect(key.pk).toBe(key.sk === "V1" ? "COMPANY#PUBLIC_POLICY" : table === "meter" ? 'CO#["issuer","' + cid + '"]' : "COMPANY#" + cid);
    return rows.get(String(key.sk));
  } }, "table", "meter");
  return { rows, funding, ready: () => funding.ready(cid, "issuer") };
}

describe("funding before dispatch and at model admission", () => {
  it("rejects unbilled, exempt and fallback calls before reservation", async () => {
    const { funding, rows } = fixture();
    const line = { source: "rovara_ai", charge: "customer", model: "test" } as const;
    const check = (source: string, bill?: typeof line | Omit<typeof line, "charge"> & { charge: "exempt" }) =>
      fundingAllows(funding, cid, source, bill, new AbortController().signal, p => p);
    expect(await check("rovara", line)).toBe(true);
    expect(await check("rovara")).toBe(false);
    expect(await check("rovara", { ...line, charge: "exempt" })).toBe(false);
    expect(await check("anthropic_key")).toBe(false);
    rows.set("AGENT_AI", { companyId: cid, source: "anthropic_key", version: 1, updatedBy: "a".repeat(64), updatedAt: at });
    expect(await check("anthropic_key")).toBe(true);
    expect(await check("anthropic_key", line)).toBe(false);
    expect(await check("rovara", line)).toBe(false);
  });
  it("classifies both new paths and leaves existing companies alone", () => {
    expect(publicCompany(cid)).toBe(true);
    expect(publicCompany(cid.replace("plg1", "inv1"))).toBe(true);
    expect(publicCompany("org_aaaaaaaaaaaaaaaaaaaa")).toBe(false);
  });
  it("requires the whole receipt, and honours a pause independently of issuance", async () => {
    const { funding, rows, ready } = fixture();
    expect(await funding.source(cid)).toBe("rovara");
    expect(await ready()).toBe(true);
    for (const [key, value] of [...rows]) {
      rows.delete(key);
      expect(await ready()).toBe(false);
      rows.set(key, value);
    }
    rows.set("ROVARA_AI_ALLOWANCE", { ...allowance, allowanceUsdMicros: PUBLIC_ALLOWANCE + 1 });
    expect(await ready()).toBe(false);
    rows.set("ROVARA_AI_ALLOWANCE", allowance);
    rows.set("V1", { version: 1, runs: false });
    expect(await ready()).toBe(false);
  });
  it("includes existing holds and refuses malformed or exhausted meters", async () => {
    const { rows, ready } = fixture();
    const key = 'ROW#["allowance","rovara_ai"]';
    for (const item of [meter, { ...meter, committed: 0 }, { ...meter, committed: 2, reservedMicros: 1 }, { ...meter, spentMicros: PUBLIC_ALLOWANCE, reservedMicros: 0 }, {}]) {
      rows.set(key, item);
      expect(await ready()).toBe(false);
    }
    rows.set(key, { ...meter, committed: 3, reservedMicros: 3 });
    expect(await ready()).toBe(true);
  });
  it("a prior claim needs an explicit customer source and cannot select sponsored fallback", async () => {
    const { funding, rows, ready } = fixture();
    rows.set("PUBLIC_ACCESS", { ...decision, state: "used" });
    rows.delete("TRIAL"); rows.delete("ROVARA_AI_ALLOWANCE");
    expect(await ready()).toBe(false);
    rows.set("AGENT_AI", { companyId: cid, source: "rovara" });
    expect(await ready()).toBe(false);
    rows.set("AGENT_AI", { companyId: cid, source: "anthropic_key" });
    expect(await ready()).toBe(false);
    const choice = { companyId: cid, source: "anthropic_key", fallback: ["rovara"], version: 1, updatedBy: "a".repeat(64), updatedAt: at };
    rows.set("AGENT_AI", choice);
    expect(await funding.source(cid)).toBe("anthropic_key");
    rows.set("PUBLIC_ACCESS", { ...decision, state: "used", at: "invalid" });
    expect(await ready()).toBe(false);
    rows.set("PUBLIC_ACCESS", decision);
    expect(await ready()).toBe(false);
    rows.set("AGENT_AI", { companyId: "foreign", source: "rovara" });
    await expect(ready()).rejects.toThrow();
  });
});
