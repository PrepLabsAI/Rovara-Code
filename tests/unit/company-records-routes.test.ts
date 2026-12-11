// COMPANY-MOVE part A on the broker: the company's own limits, rules, AI choice and lessons switch, `GET/PUT /v1/app/org/*`. What a company's admin relies on: only a live owner or admin reads or saves; a save the person
// opened from an older version changes nothing; the audit record exists before the gateway is asked and a refused audit write means nothing was asked; the rules are saved with their audit record in one step, kept
// in size limits, and read back as saved; a replayed request id changes nothing twice.
/* eslint-disable @typescript-eslint/no-explicit-any -- a JSON answer is read field by field */
import { describe, expect, it } from "vitest";
import { agentXError, type AuditEvent, type OrgRole } from "@agentx/contracts";
import { COMPANY_LIMITS_EXAMPLE, ROUTES, COMPANY_RULE_LIMITS } from "@preplabsai/rovara-code-api";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { isCompanyRecordsPath, routeCompanyRecords } from "../../packages/broker/src/core-host/company-records-routes.js";
import { readCompanyRules } from "../../packages/broker/src/core/company-records/rules.js";
import type { CompanyRecordsGateway } from "../../packages/broker/src/core-host/company-records-gateway.js";
import { COMPANY_A } from "../support/wiki-build-fixtures.js";

const T0 = Date.parse("2026-11-29T12:00:00.000Z");
const PERSON = "p1".repeat(32);
type Body = Record<string, any>;

function world(options: { role?: OrgRole; audit?: "refuse"; gateway?: "none" | "stale" | "down" } = {}) {
  const store = new MemoryDocumentStore();
  const audited: AuditEvent[] = [];
  const asked: Array<{ op: string; input: any }> = [];
  const order: string[] = [];
  const audit = {
    stage: (event: AuditEvent) => { audited.push(event); return []; },
    record: async (event: AuditEvent) => { order.push("audit"); if (options.audit === "refuse") throw new Error("audit refused"); audited.push(event); },
  };
  const fail = () => { if (options.gateway === "stale") throw agentXError("CHANGE_STALE", "stale"); if (options.gateway === "down") throw agentXError("RUNTIME_UNAVAILABLE", "down"); };
  const limits = { ...COMPANY_LIMITS_EXAMPLE };
  const gateway: CompanyRecordsGateway = {
    read: async () => { order.push("gateway"); fail(); return { company: COMPANY_A, limits: limits.rows, unreadable: [], ai: { source: "rovara", version: 1, state: "chosen" }, learning: { on: true, version: 1, state: "set" } } as never; },
    spend: async () => { throw new Error("not read here"); },
    writeLimits: async (_c, input) => { order.push("gateway"); asked.push({ op: "limits", input }); fail(); return { company: COMPANY_A, outcome: "applied", limits: limits.rows } as never; },
    writeAi: async (_c, input) => { order.push("gateway"); asked.push({ op: "ai", input }); fail(); return { company: COMPANY_A, outcome: "applied", ai: { source: input.source, version: 1, state: "chosen" } } as never; },
    writeLearning: async (_c, input) => { order.push("gateway"); asked.push({ op: "learning", input }); fail(); return { company: COMPANY_A, outcome: "applied", learning: { on: input.on, version: 1, state: "set" } } as never; },
  };
  let calls = 0;
  const call = async (method: string, path: string, body?: unknown, role: OrgRole = options.role ?? "owner") => {
    calls += 1;
    const answer = await routeCompanyRecords({
      request: { method, path, headers: {}, body: body === undefined ? "" : JSON.stringify(body) }, path, principal: { personId: PERSON }, companyId: COMPANY_A, role, store, audit,
      now: () => T0 + calls * 1000, gateway: options.gateway === "none" ? undefined : gateway,
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Body };
  };
  return { store, audited, asked, order, call };
}
const REQ = (n: number) => `request-${String(n).padStart(4, "0")}`;
const limitsBody = { requestId: REQ(1), rows: [{ scope: { kind: "company" }, period: "month", amountMicros: 500_000_000, expectedVersion: 0 }] };

describe("the paths", () => {
  it("are GET and PUT on the four rows of the Code API table, and nothing else", () => {
    const rows = ROUTES.filter((route) => route.path.startsWith("/v1/app/org/") && route.id?.startsWith("company."));
    expect(rows).toHaveLength(8);
    for (const route of rows) expect(isCompanyRecordsPath(route.path, route.method)).toBe(true);
    for (const [path, method] of [["/v1/app/org/limits", "POST"], ["/v1/app/org/limits", "DELETE"], ["/v1/app/org/limits/x", "GET"], ["/v1/app/org/report/tasks", "GET"], ["/v1/app/company/system-runs", "GET"]] as const) expect(isCompanyRecordsPath(path, method)).toBe(false);
    for (const route of rows.filter((candidate) => candidate.method === "PUT")) expect(route.webAppOnly, route.id).toBe(true);
    for (const route of rows.filter((candidate) => candidate.method === "GET")) expect(route.webAppOnly, route.id).toBeUndefined();
  });
});

describe("who may read and save (a live company owner or admin only)", () => {
  it.each(["owner", "admin"] as const)("%s reads and saves", async (role) => {
    const w = world({ role });
    expect((await w.call("GET", "/v1/app/org/limits")).status).toBe(200);
    expect((await w.call("PUT", "/v1/app/org/limits", limitsBody)).status).toBe(200);
  });

  it("any other role is refused 403 in fixed words, whatever they send, and nothing is asked of the gateway or written", async () => {
    for (const role of ["member", "maintainer", "viewer", "nobody"] as const) {
      const w = world();
      for (const [method, path, body] of [["GET", "/v1/app/org/limits"], ["PUT", "/v1/app/org/limits", limitsBody], ["PUT", "/v1/app/org/rules", { requestId: REQ(2), expectedVersion: 0, rules: [] }], ["GET", "/v1/app/org/ai-source"], ["PUT", "/v1/app/org/learning-switch", { requestId: REQ(3), expectedVersion: 0, on: true }]] as const) {
        const answer = await w.call(method, path, body, role as OrgRole);
        expect([answer.status, (answer.body["error"] as { code: string }).code], `${role} ${method} ${path}`).toEqual([403, "FORBIDDEN"]);
      }
      expect(w.order).toEqual([]);
      expect(await readCompanyRules(w.store, COMPANY_A)).toBeUndefined();
    }
  });
});

describe("the limits", () => {
  it("the audit record is written BEFORE the gateway is asked, names the rows and says requested; a refused audit write means the gateway is never asked", async () => {
    const w = world();
    expect((await w.call("PUT", "/v1/app/org/limits", limitsBody)).body).toMatchObject({ replayed: false });
    expect(w.order).toEqual(["audit", "gateway"]);
    expect(w.audited[0]).toMatchObject({ action: "company.limits_set", eventId: `company.limits_set:${COMPANY_A}:${REQ(1)}`, details: { outcome: "requested", rows: [{ scope: "company", period: "month", expectedVersion: 0, amountMicros: 500_000_000 }] } });
    const refused = world({ audit: "refuse" });
    const answer = await refused.call("PUT", "/v1/app/org/limits", limitsBody);
    expect(answer.status).toBe(503);
    expect(refused.asked).toEqual([]);
  });

  it("a body that is not the contract is refused before anything is written or asked; a stale save is a 409 and the gateway's words are not echoed", async () => {
    const w = world();
    for (const bad of [{}, { requestId: "x", rows: [] }, { ...limitsBody, extra: 1 }, { ...limitsBody, rows: [{ ...limitsBody.rows[0], amountMicros: -5 }] }, { ...limitsBody, rows: [{ ...limitsBody.rows[0], scope: { kind: "company", id: "a" } }] }]) {
      expect((await w.call("PUT", "/v1/app/org/limits", bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(w.order).toEqual([]);
    const stale = await world({ gateway: "stale" }).call("PUT", "/v1/app/org/limits", limitsBody);
    expect([stale.status, (stale.body["error"] as { code: string }).code]).toEqual([409, "CHANGE_STALE"]);
    const down = await world({ gateway: "down" }).call("GET", "/v1/app/org/limits");
    expect([down.status, (down.body["error"] as { code: string }).code]).toEqual([503, "RUNTIME_UNAVAILABLE"]);
    const none = await world({ gateway: "none" }).call("GET", "/v1/app/org/ai-source");
    expect(none.status).toBe(503);
  });

  it("the AI choice and the lessons switch are saved through the gateway with the audit record first", async () => {
    const w = world();
    expect((await w.call("PUT", "/v1/app/org/ai-source", { requestId: REQ(4), expectedVersion: 0, source: "bedrock_byo", fallback: ["rovara"] })).body).toMatchObject({ source: "bedrock_byo", state: "chosen" });
    expect((await w.call("PUT", "/v1/app/org/learning-switch", { requestId: REQ(5), expectedVersion: 0, on: true })).body).toMatchObject({ on: true });
    expect(w.order).toEqual(["audit", "gateway", "audit", "gateway"]);
    expect(w.audited.map((event) => event.action)).toEqual(["company.ai_source_set", "company.learning_switch_set"]);
    expect((await w.call("PUT", "/v1/app/org/ai-source", { requestId: REQ(6), expectedVersion: 0, source: "rovara", fallback: ["rovara"] })).status).toBe(400);
  });
});

describe("the rules", () => {
  const save = (version: number, rules: unknown, requestId = REQ(10 + version)) => ({ requestId, expectedVersion: version, rules });
  it("a save is read back as saved, folded, with its audit record in the same step; the version moves on; a save from an old version changes nothing", async () => {
    const w = world();
    const first = await w.call("PUT", "/v1/app/org/rules", save(0, [{ text: "  Write   tests​ first. ", priority: "required" }]));
    expect(first.body).toMatchObject({ version: 1, rules: [{ text: "Write tests first.", priority: "required" }] });
    expect((await w.call("GET", "/v1/app/org/rules")).body).toMatchObject({ version: 1, rules: [{ text: "Write tests first." }] });
    expect(w.audited.map((event) => event.action)).toEqual(["company.rules_set"]);
    const stale = await w.call("PUT", "/v1/app/org/rules", save(0, [{ text: "Other", priority: "preferred" }], REQ(40)));
    expect([stale.status, (stale.body["error"] as { code: string }).code]).toEqual([409, "CHANGE_STALE"]);
    expect((await w.call("GET", "/v1/app/org/rules")).body).toMatchObject({ version: 1, rules: [{ text: "Write tests first." }] });
    expect((await w.call("PUT", "/v1/app/org/rules", save(1, [{ text: "Second", priority: "preferred" }]))).body).toMatchObject({ version: 2 });
  });

  it("the same request id twice saves once and answers the first answer", async () => {
    const w = world();
    await w.call("PUT", "/v1/app/org/rules", save(0, [{ text: "One", priority: "required" }], REQ(50)));
    const again = await w.call("PUT", "/v1/app/org/rules", save(0, [{ text: "One", priority: "required" }], REQ(50)));
    expect(again.body).toMatchObject({ version: 1 });
    expect((await readCompanyRules(w.store, COMPANY_A))?.version).toBe(1);
  });

  it("rules over the size limits are refused and nothing is saved; no rules saved reads as an empty list", async () => {
    const w = world();
    expect((await w.call("GET", "/v1/app/org/rules")).body).toEqual({ version: 0, rules: [] });
    const many = Array.from({ length: COMPANY_RULE_LIMITS.maxRules + 1 }, (_, index) => ({ text: `rule ${String(index)}`, priority: "required" }));
    const long = [{ text: "x".repeat(COMPANY_RULE_LIMITS.maxRuleCharacters + 1), priority: "required" }];
    const total = Array.from({ length: 21 }, () => ({ text: "y".repeat(COMPANY_RULE_LIMITS.maxRuleCharacters), priority: "required" }));
    for (const rules of [many, long, total, [{ text: "​ ", priority: "required" }], [{ text: "ok", priority: "must" }]]) {
      expect((await w.call("PUT", "/v1/app/org/rules", save(0, rules, REQ(60)))).status).toBe(400);
    }
    expect(await readCompanyRules(w.store, COMPANY_A)).toBeUndefined();
  });

  it("a stored row that does not read is never 'no rules': the reader throws", async () => {
    const w = world();
    await w.call("PUT", "/v1/app/org/rules", save(0, [{ text: "One", priority: "required" }]));
    const key = { pk: `ORG#${COMPANY_A}#SETTINGS`, sk: "COMPANY_RULES" };
    const row = await w.store.get(key);
    for (const damaged of [{ rules: "none" }, { version: 0 }, { orgId: "org_other" }, { rules: [{ text: "x" }] }, { rules: [{ text: "x", priority: "must" }] }]) {
      await w.store.put({ item: { ...row, ...damaged } as never });
      await expect(readCompanyRules(w.store, COMPANY_A), JSON.stringify(damaged)).rejects.toThrow();
    }
  });
});
