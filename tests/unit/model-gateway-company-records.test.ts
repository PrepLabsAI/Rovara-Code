// COMPANY-MOVE part A, the gateway's own records of a company (limits, AI choice, lessons switch) and the signed route that writes them. Each test is something a company's admin or the gateway's money rules rely on:
// a saved limit is exactly what a later read returns, a batch applies together or not at all, a save made from an old version never overwrites, a removal moves the version on, a stored limit that does not read is
// never "no limit", one company's token never reads or writes another company's records, and another route's token never opens this one.
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { beforeAll, describe, expect, it } from "vitest";
import { CompanyRecords, limitSortKey, recordsPartition, readLimitItem, type LimitChange, type LimitTarget } from "../../packages/model-gateway/src/company-records.js";
import { COMPANY_RECORDS_AUDIENCE, COMPANY_RECORDS_TOKEN_KIND, answerCompanyRecords, type CompanyRecordsClaims } from "../../packages/model-gateway/src/company-records-route.js";
import { COMPANY_INSTRUCTIONS_TOKEN_KIND } from "../../packages/model-gateway/src/company-instructions.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";

const TABLE = "gw-company-records";
const ISS = "https://install.example/v1/auth";
const A = `org_${"a".repeat(20)}`, B = `org_${"b".repeat(20)}`;
const NOW = Date.parse("2026-11-29T12:00:00.000Z");

function world() {
  const wire = new WireDynamo([TABLE]);
  const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport });
  const records = new CompanyRecords(db, TABLE, () => NOW);
  return { wire, db, records };
}
const company: LimitTarget = { kind: "company", period: "month" };
const project = (id: string): LimitTarget => ({ kind: "project", id, period: "month" });
const set = (target: LimitTarget, amountMicros: number | null, expectedVersion = 0): LimitChange => ({ target, amountMicros, expectedVersion });
const save = (w: ReturnType<typeof world>, requestId: string, changes: LimitChange[], cid = A) => w.records.writeLimits({ iss: ISS, cid, by: "person-1", requestId, changes });

describe("limits", () => {
  it("a saved limit reads back as saved, strongly consistent, under the company's own partition", async () => {
    const w = world();
    expect((await save(w, "req-00000001", [set(company, 500_000_000), set(project("web"), 7_000_000)])).outcome).toBe("applied");
    const defaults = await w.records.readDefaults(ISS, A);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]).toMatchObject({ state: "live", row: { amountMicros: 500_000_000, version: 1, updatedBy: "person-1", target: company } });
    expect(await w.records.readLimit(ISS, A, project("web"))).toMatchObject({ state: "live", row: { amountMicros: 7_000_000, version: 1 } });
    expect(await w.records.readDefaults(ISS, B)).toEqual([]);
    expect(w.wire.calls.filter((c) => c.operation === "Query").every((c) => c.input["ConsistentRead"] === true)).toBe(true);
    expect(recordsPartition(ISS, A)).toBe(`CO#${JSON.stringify([ISS, A])}`);
  });

  it("a batch applies together or not at all: one stale row leaves every other row as it was", async () => {
    const w = world();
    await save(w, "req-00000001", [set(company, 100)]);
    const refused = await save(w, "req-00000002", [set(company, 999, 1), set(project("web"), 5, 3)]);
    expect(refused.outcome).toBe("stale");
    expect(await w.records.readLimit(ISS, A, company)).toMatchObject({ state: "live", row: { amountMicros: 100, version: 1 } });
    expect(await w.records.readLimit(ISS, A, project("web"))).toBeUndefined();
  });

  it("a save from an old version is stale and writes nothing; a replayed request id writes nothing and answers the same", async () => {
    const w = world();
    await save(w, "req-00000001", [set(company, 100)]);
    expect((await save(w, "req-00000002", [set(company, 200, 0)])).outcome).toBe("stale");
    const again = await save(w, "req-00000001", [set(company, 100)]);
    expect(again.outcome).toBe("replayed");
    expect(await w.records.readLimit(ISS, A, company)).toMatchObject({ row: { amountMicros: 100, version: 1 } });
    const puts = w.wire.calls.filter((c) => c.operation === "TransactWriteItems").length;
    await save(w, "req-00000001", [set(company, 100)]);
    expect(w.wire.calls.filter((c) => c.operation === "TransactWriteItems").length).toBe(puts);
  });

  it("removing a limit moves its version on and reads as no limit, and a save made from before the removal is stale", async () => {
    const w = world();
    await save(w, "req-00000001", [set(project("web"), 100)]);
    expect((await save(w, "req-00000002", [set(project("web"), null, 1)])).outcome).toBe("applied");
    expect(await w.records.readLimit(ISS, A, project("web"))).toMatchObject({ state: "removed", version: 2 });
    expect((await save(w, "req-00000003", [set(project("web"), 50, 1)])).outcome).toBe("stale");
    expect((await save(w, "req-00000004", [set(project("web"), 50, 2)])).outcome).toBe("applied");
    expect(await w.records.readLimit(ISS, A, project("web"))).toMatchObject({ state: "live", row: { amountMicros: 50, version: 3 } });
    // a removal of a limit that is not there is refused, not invented
    expect(await save(w, "req-00000005", [set(project("none"), null, 0)])).toEqual({ outcome: "invalid", reason: "nothing_to_remove" });
  });

  it("a stored limit that does not read is reported unreadable and is never taken for no limit", () => {
    const pk = recordsPartition(ISS, A);
    const sk = limitSortKey(company);
    const good = { pk, sk, v: 1, id: `lim_${"a".repeat(20)}`, scope: { kind: "company" }, period: "month", amountMicros: 5, version: 1, createdAt: "t", updatedAt: "t", updatedBy: "p" };
    expect(readLimitItem(good, pk, sk).state).toBe("live");
    expect(readLimitItem({ ...good, newerAttribute: "ignored" }, pk, sk).state).toBe("live");
    for (const bad of [{ ...good, amountMicros: -1 }, { ...good, amountMicros: 1.5 }, { ...good, amountMicros: 1_000_000_000_001 }, { ...good, amountMicros: "5" }, { ...good, amountMicros: undefined }, { ...good, version: 0 }, { ...good, id: "x" }, { ...good, period: "task" }, { ...good, scope: { kind: "person" } }, { ...good, v: 2 }, { ...good, pk: "CO#other" }]) {
      expect(readLimitItem(bad as never, pk, sk).state, JSON.stringify(bad)).toBe("unreadable");
    }
    // a key that names no limit (an unknown scope or period) is unreadable too
    expect(readLimitItem(good, pk, "LIMIT#d#team#month").state).toBe("unreadable");
    expect(readLimitItem(good, pk, "LIMIT#d#company#day").state).toBe("unreadable");
  });

  it("targets that do not exist are refused before anything is written", async () => {
    const w = world();
    for (const target of [{ kind: "company", id: "x", period: "month" }, { kind: "each_task", period: "month" }, { kind: "person", id: "not-a-hash", period: "month" }, { kind: "project", id: "Bad Name", period: "month" }] as LimitTarget[]) {
      expect(await save(w, "req-00000001", [set(target, 1)])).toEqual({ outcome: "invalid", reason: "not_a_limit" });
    }
    expect(w.wire.calls.filter((c) => c.operation === "TransactWriteItems")).toHaveLength(0);
  });
});

describe("the AI choice and lessons switch", () => {
  it("a save is applied from the version the person opened; an old version is stale; the same request id replays", async () => {
    const w = world();
    const first = await w.records.writeRecord({ iss: ISS, cid: A, sk: "AI_SOURCE", by: "p", requestId: "req-00000001", expectedVersion: 0, fields: { source: "rovara" } });
    expect(first).toMatchObject({ outcome: "applied", item: { source: "rovara", version: 1, companyId: A } });
    expect((await w.records.writeRecord({ iss: ISS, cid: A, sk: "AI_SOURCE", by: "p", requestId: "req-00000002", expectedVersion: 0, fields: { source: "anthropic_key" } })).outcome).toBe("stale");
    expect((await w.records.writeRecord({ iss: ISS, cid: A, sk: "AI_SOURCE", by: "p", requestId: "req-00000001", expectedVersion: 0, fields: { source: "rovara" } })).outcome).toBe("replayed");
    expect((await w.records.getRecord(ISS, A, "AI_SOURCE"))?.["source"]).toBe("rovara");
    expect(await w.records.getRecord(ISS, B, "AI_SOURCE")).toBeUndefined();
  });
});

// ---- the signed route

const claims = (cid: string): CompanyRecordsClaims => ({ iss: ISS, aud: COMPANY_RECORDS_AUDIENCE, jti: "11111111-1111-4111-8111-111111111111", iat: 1, nbf: 1, exp: 61, cid });
function ask(w: ReturnType<typeof world>, body: unknown, tokenCompany = A) {
  return answerCompanyRecords({ verify: async () => claims(tokenCompany), records: w.records }, {
    method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: (async function* () { yield Buffer.from(JSON.stringify(body)); })(),
  });
}
const row = (amountMicros: number | null, expectedVersion = 0, scope: Record<string, unknown> = { kind: "company" }, period = "month") => ({ scope, period, amountMicros, expectedVersion });

describe("the service route", () => {
  it("the token's company is THE company: a body naming another company is not found and reads or writes nothing", async () => {
    const w = world();
    const answer = await ask(w, { company: B, op: "limits.write", by: "p", requestId: "req-00000001", rows: [row(5)] }, A);
    expect(answer.status).toBe(404);
    expect((await ask(w, { company: B, op: "records.read" }, A)).status).toBe(404);
    expect(w.wire.calls.filter((c) => c.operation === "TransactWriteItems" || c.operation === "PutItem")).toHaveLength(0);
    expect(await w.records.readDefaults(ISS, A)).toEqual([]);
    expect(await w.records.readDefaults(ISS, B)).toEqual([]);
  });

  it("a token made for another route's audience never opens it, and this route's token never opens the instructions route", () => {
    const records = claims(A);
    expect(COMPANY_RECORDS_TOKEN_KIND.parse(records)).toBeDefined();
    expect(COMPANY_RECORDS_TOKEN_KIND.parse({ ...records, aud: "rovara-model-gateway-company-instructions" })).toBeUndefined();
    expect(COMPANY_RECORDS_TOKEN_KIND.parse({ ...records, aud: "rovara-model-gateway-offered-models" })).toBeUndefined();
    expect(COMPANY_INSTRUCTIONS_TOKEN_KIND.parse(records)).toBeUndefined();
  });

  it("saves and reads limits, the AI choice and the lessons switch; stale and invalid bodies are refused in fixed words; a record that does not read is named, not hidden", async () => {
    const w = world();
    const saved = await ask(w, { company: A, op: "limits.write", by: "person-1", requestId: "req-00000001", rows: [row(500), row(7, 0, { kind: "project", id: "web" })] });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ outcome: "applied", limits: [{ amountMicros: 500, version: 1 }, { amountMicros: 7, scope: { kind: "project", id: "web" } }] });
    expect((await ask(w, { company: A, op: "limits.write", by: "p", requestId: "req-00000002", rows: [row(9, 0)] })).status).toBe(409);
    for (const bad of [{ rows: [] }, { rows: [{ ...row(1), extra: true }] }, { rows: [row(-1)] }, { rows: [row(1.5)] }, { rows: [row(1), row(2)] }, { rows: [row(1, 0, { kind: "company" }, "task")] }]) {
      expect((await ask(w, { company: A, op: "limits.write", by: "p", requestId: "req-00000003", ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await ask(w, { company: A, op: "settings.write", by: "p", requestId: "req-00000004", ai: { expectedVersion: 0, source: "rovara", fallback: ["rovara"] } })).status).toBe(400);
    expect((await ask(w, { company: A, op: "settings.write", by: "p", requestId: "req-00000005", ai: { expectedVersion: 0, source: "bedrock_byo", fallback: ["rovara"] } })).status).toBe(200);
    expect((await ask(w, { company: A, op: "settings.write", by: "p", requestId: "req-00000006", learning: { expectedVersion: 0, on: true } })).status).toBe(200);
    expect((await ask(w, { company: A, op: "settings.write", by: "p", requestId: "req-00000007", ai: { expectedVersion: 1, source: "rovara" }, learning: { expectedVersion: 0, on: true } })).status).toBe(400);
    const read = await ask(w, { company: A, op: "records.read" });
    expect(read.body).toMatchObject({ company: A, ai: { state: "chosen", source: "bedrock_byo", fallback: ["rovara"], version: 1 }, learning: { state: "set", on: true }, unreadable: [] });
    // a stored limit that does not read is listed, and a write over it is refused
    await w.db.put(TABLE, { pk: recordsPartition(ISS, A), sk: limitSortKey(project("bad")), v: 1, id: "nope" });
    const listed = await ask(w, { company: A, op: "records.read" });
    expect(listed.body).toMatchObject({ unreadable: [{ key: limitSortKey(project("bad")) }] });
    expect((await ask(w, { company: A, op: "limits.write", by: "p", requestId: "req-00000008", rows: [row(5, 0, { kind: "project", id: "bad" })] })).status).toBe(409);
  });
});
