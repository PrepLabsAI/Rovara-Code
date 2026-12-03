// "What Rovara may do": the company's maximum autonomy, `GET/PUT /v1/app/org/agent-guardrails`. What an admin relies on: any member reads it, only a live owner or admin changes it (the server decides, not the page);
// a value outside the enum is refused; only `maxAutonomy` changes and every other field of the stored document stays; the change and its audit entry land together; a stale or replayed save changes nothing twice;
// and what merge tracking reads (`hostedAutonomy`) is exactly what was saved.
/* eslint-disable @typescript-eslint/no-explicit-any -- a JSON answer is read field by field */
import { describe, expect, it } from "vitest";
import { AutonomySchema, DEFAULT_AGENT_GUARDRAILS, agentGuardrailsKey, change, type AuditEvent, type OrgId, type OrgRole } from "@agentx/contracts";
import { ROUTES } from "@preplabsai/rovara-code-api";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { isAgentGuardrailsPath, routeHostedAgentGuardrails } from "../../packages/broker/src/core-host/agent-guardrails-routes.js";
import { hostedAutonomy } from "../../packages/broker/src/core-host/reviewer-authority.js";
import { readGuardrailsWithRevision, writeGuardrails } from "../../packages/broker/src/core/agents/guardrails.js";
import { COMPANY_A } from "../support/wiki-build-fixtures.js";

type StoredItem = Parameters<ReturnType<typeof world>["store"]["put"]>[0]["item"];

const COMPANY_B = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;

const T0 = Date.parse("2026-12-03T12:00:00.000Z");
const PERSON = "p1".repeat(32);
const PATH = "/v1/app/org/agent-guardrails";
const REQ = (n: number) => `request-${String(n).padStart(4, "0")}`;
type Body = Record<string, any>;

function world() {
  const store = new MemoryDocumentStore();
  const audited: AuditEvent[] = [];
  const audit = { stage: (event: AuditEvent) => [{ kind: "put" as const, item: { pk: `AUDIT#${event.eventId}`, sk: "EVENT", entityType: "OUTBOX", action: event.action } }], record: async (event: AuditEvent) => { audited.push(event); } };
  const staged = async (requestId = REQ(1)): Promise<unknown[]> => (await store.query({ pk: `AUDIT#company.guardrails_set:${COMPANY_A}:${requestId}` })).items.map((item) => item["action"]);
  let calls = 0;
  const call = async (method: string, body?: unknown, role: OrgRole = "admin", path = PATH) => {
    calls += 1;
    const answer = await routeHostedAgentGuardrails({
      request: { method, path, headers: {}, body: body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body) }, path, principal: { personId: PERSON }, companyId: COMPANY_A, role, store, audit, now: () => T0 + calls * 1000,
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Body };
  };
  const stored = async () => readGuardrailsWithRevision({ store, now: () => T0 }, COMPANY_A);
  return { store, audited, call, stored, staged };
}
const save = (maxAutonomy: unknown, expectedRevision = 0, requestId = REQ(1)) => ({ requestId, expectedRevision, maxAutonomy });
const code = (answer: { body: Body }) => (answer.body["error"] as { code: string }).code;

describe("the path", () => {
  it("is GET and PUT on one row of the Code API table, and nothing else", () => {
    for (const method of ["GET", "PUT"]) expect(ROUTES.find((route) => route.path === PATH && route.method === method)?.requires).toBe("full");
    for (const [path, method] of [[PATH, "POST"], [PATH, "DELETE"], [`${PATH}/x`, "GET"], ["/v1/app/org/rules", "GET"]] as const) expect(isAgentGuardrailsPath(path, method), `${method} ${path}`).toBe(false);
  });
});

describe("reading", () => {
  it("a company that never saved shows the default (prepare, revision 0); any member reads it and an owner or admin may change it", async () => {
    const w = world();
    expect((await w.call("GET", undefined, "member")).body).toEqual({ maxAutonomy: "prepare", revision: 0, canChange: false });
    expect((await w.call("GET", undefined, "admin")).body).toEqual({ maxAutonomy: "prepare", revision: 0, canChange: true });
    expect((await w.call("GET", undefined, "owner")).body).toEqual({ maxAutonomy: "prepare", revision: 0, canChange: true });
  });

  it("any other role is refused 403 in fixed words", async () => {
    const w = world();
    for (const role of ["maintainer", "viewer", "nobody"] as const) {
      const answer = await w.call("GET", undefined, role as OrgRole);
      expect([answer.status, code(answer)], role).toEqual([403, "FORBIDDEN"]);
    }
  });

  it("a stored document that cannot be read is a fixed 503, never the default", async () => {
    const w = world();
    await w.store.put({ item: { ...agentGuardrailsKey(COMPANY_A), entityType: "AGENT_GUARDRAILS", orgId: COMPANY_A, guardrails: { nonsense: true }, revision: 1 } });
    const answer = await w.call("GET");
    expect([answer.status, code(answer)]).toEqual([503, "RUNTIME_UNAVAILABLE"]);
    expect((await w.call("PUT", save("run", 1))).status).toBe(503);
  });
});

describe("changing", () => {
  it.each(AutonomySchema.options.filter((level) => level !== "prepare"))("an admin sets %s; the page reads it back and merge tracking reads the same value", async (level) => {
    const w = world();
    const saved = await w.call("PUT", save(level));
    expect([saved.status, saved.body]).toEqual([200, { maxAutonomy: level, revision: 1, canChange: true }]);
    expect((await w.call("GET", undefined, "member")).body).toMatchObject({ maxAutonomy: level, revision: 1 });
    expect(await hostedAutonomy({ store: w.store, companyId: COMPANY_A })({ companyId: COMPANY_A } as never)).toEqual({ autonomy: level });
  });

  it("a member is refused 403 in fixed words and nothing is written, whatever they send; so is every other role", async () => {
    const w = world();
    for (const role of ["member", "maintainer", "viewer", "nobody"] as const) {
      for (const body of [save("run"), save("bogus"), {}, "not json"]) {
        const answer = await w.call("PUT", body, role as OrgRole);
        expect([answer.status, code(answer)], `${role} ${JSON.stringify(body)}`).toEqual([403, "FORBIDDEN"]);
      }
    }
    expect((await w.stored()).revision).toBe(0);
    expect(w.audited).toEqual([]);
    expect(await w.staged()).toEqual([]);
  });

  it("a level outside the enum, an extra field, a short request id or a body that is not JSON is refused 400 and nothing is written", async () => {
    const w = world();
    for (const bad of [save("bogus"), save(""), save(undefined), save("RUN"), { ...save("run"), extra: 1 }, { ...save("run"), requestId: "x" }, { requestId: REQ(1), maxAutonomy: "run" }, { ...save("run"), expectedRevision: -1 }, {}, "not json"]) {
      const answer = await w.call("PUT", bad);
      expect([answer.status, code(answer)], JSON.stringify(bad)).toEqual([400, "CONFIG_INVALID"]);
    }
    expect((await w.stored()).revision).toBe(0);
    expect(await w.staged()).toEqual([]);
  });

  it("only maxAutonomy changes: the other fields the owner set stay", async () => {
    const w = world();
    await writeGuardrails({ store: w.store, now: () => T0 }, COMPANY_A, { ...DEFAULT_AGENT_GUARDRAILS, requireCrossCompanyReview: true, maxAgentMonthlyUsd: 12, disabledBuiltins: ["ticket-triage"], reportLinkDomains: ["reports.example.com"] }, "owner");
    expect((await w.call("PUT", save("suggest", 1))).body).toMatchObject({ maxAutonomy: "suggest", revision: 2 });
    expect((await w.stored()).guardrails).toEqual({ ...DEFAULT_AGENT_GUARDRAILS, requireCrossCompanyReview: true, maxAgentMonthlyUsd: 12, disabledBuiltins: ["ticket-triage"], reportLinkDomains: ["reports.example.com"], maxAutonomy: "suggest" });
  });

  it("keeps the stored document byte for byte: the other fields are copied as stored, never re-made by the writer", async () => {
    const w = world();
    // Stored as an earlier writer left it: the reader reads it (it lower-cases a label), but a writer that re-made the document would change these bytes.
    const raw = { ...DEFAULT_AGENT_GUARDRAILS, extraTriggerLabels: ["Deploy-*"], extraCommandWords: [" Ship "], maxAgentMonthlyUsd: 12 };
    await w.store.put({ item: JSON.parse(JSON.stringify({ ...agentGuardrailsKey(COMPANY_A), entityType: "AGENT_GUARDRAILS", orgId: COMPANY_A, guardrails: raw, revision: 3 })) as StoredItem });
    expect((await w.call("PUT", save("suggest", 3))).body).toMatchObject({ maxAutonomy: "suggest", revision: 4 });
    expect(JSON.stringify((await w.store.get(agentGuardrailsKey(COMPANY_A)))?.["guardrails"])).toBe(JSON.stringify({ ...raw, maxAutonomy: "suggest" }));
  });

  it("is one company's: another company's document is never read or written", async () => {
    const w = world();
    const other = JSON.parse(JSON.stringify({ ...agentGuardrailsKey(COMPANY_B), entityType: "AGENT_GUARDRAILS", orgId: COMPANY_B, guardrails: { ...DEFAULT_AGENT_GUARDRAILS, maxAutonomy: "suggest" }, revision: 7 })) as StoredItem;
    await w.store.put({ item: other });
    expect((await w.call("GET", undefined, "member")).body).toEqual({ maxAutonomy: "prepare", revision: 0, canChange: false });
    expect((await w.call("PUT", save("run", 0))).body).toMatchObject({ maxAutonomy: "run", revision: 1 });
    expect(await w.store.get(agentGuardrailsKey(COMPANY_B))).toEqual(other);
    expect((await w.stored()).guardrails.maxAutonomy).toBe("run");
  });

  it("writes an audit entry in the same step: who, their role, from, to, and whether it widened", async () => {
    const w = world();
    const events: AuditEvent[] = [];
    const stage = (event: AuditEvent) => { events.push(event); return []; };
    const answer = await routeHostedAgentGuardrails({ request: { method: "PUT", path: PATH, headers: {}, body: JSON.stringify(save("run")) }, path: PATH, principal: { personId: PERSON }, companyId: COMPANY_A, role: "owner", store: w.store, audit: { stage, record: async () => undefined }, now: () => T0 });
    expect(answer.statusCode).toBe(200);
    expect(events).toEqual([expect.objectContaining({
      action: "company.guardrails_set", eventId: `company.guardrails_set:${COMPANY_A}:${REQ(1)}`, companyId: COMPANY_A, actor: { type: "person", id: PERSON }, subject: { type: "company", id: COMPANY_A },
      details: { basis: "company-owner", outcome: "applied", requestId: REQ(1), setting: "maxAutonomy", from: "prepare", to: "run", widened: true, revision: 1, previousRevision: 0 },
    })]);
    expect(await w.staged()).toEqual([]);
  });

  it("the audit entry commits with the change: a staged entry is stored in the same transaction, and a failed change stores none", async () => {
    const w = world();
    expect((await w.call("PUT", save("suggest"))).status).toBe(200);
    expect(await w.staged()).toEqual(["company.guardrails_set"]);
    const stale = await w.call("PUT", save("run", 0, REQ(9)));
    expect([stale.status, code(stale)]).toEqual([409, "CHANGE_STALE"]);
    expect(await w.staged(REQ(9))).toEqual([]);
    expect((await w.stored()).guardrails.maxAutonomy).toBe("suggest");
  });

  it("a save from an older revision is a 409 and changes nothing; a stale write from a second admin loses to the first", async () => {
    const w = world();
    expect((await w.call("PUT", save("suggest", 0, REQ(1)))).status).toBe(200);
    const stale = await w.call("PUT", save("run", 0, REQ(2)));
    expect([stale.status, code(stale)]).toEqual([409, "CHANGE_STALE"]);
    expect((await w.stored()).guardrails.maxAutonomy).toBe("suggest");
    expect((await w.call("PUT", save("run", 1, REQ(3)))).body).toMatchObject({ maxAutonomy: "run", revision: 2 });
  });

  it("the same request id twice saves once and answers the current value; saving the value already stored writes nothing", async () => {
    const w = world();
    await w.call("PUT", save("suggest", 0, REQ(1)));
    expect((await w.call("PUT", save("suggest", 0, REQ(1)))).body).toMatchObject({ maxAutonomy: "suggest", revision: 1 });
    expect((await w.call("PUT", save("suggest", 1, REQ(2)))).body).toMatchObject({ maxAutonomy: "suggest", revision: 1 });
    expect((await w.stored()).revision).toBe(1);
  });

  it("a row an earlier writer saved (no request id on it) is updated in place", async () => {
    const w = world();
    await writeGuardrails({ store: w.store, now: () => T0 }, COMPANY_A, { ...DEFAULT_AGENT_GUARDRAILS, maxAutonomy: "run" }, "owner");
    await w.store.update({ key: agentGuardrailsKey(COMPANY_A), ops: [change.set(["updatedBy"], "someone")] });
    expect((await w.call("PUT", save("suggest", 1))).body).toMatchObject({ maxAutonomy: "suggest", revision: 2 });
  });
});
