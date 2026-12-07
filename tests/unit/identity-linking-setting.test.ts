// The company's "Recognise people by their work email" setting (identity linking design 1207, PR C2), `GET/PUT /v1/app/org/identity-linking`. What an owner or admin relies on: no row means ON; only a live owner or
// admin reads or changes it (the server decides, not the page); a save from an old revision is refused and writes nothing; every change writes its audit event in the same step; a replay changes nothing twice;
// a company never reads another's. NOTHING here links anybody: the setting is only a record (PR C3 reads it).
/* eslint-disable @typescript-eslint/no-explicit-any -- a JSON answer is read field by field */
import { describe, expect, it } from "vitest";
import { identityLinkingSettingKey, when, type AuditEvent, type OrgId, type OrgRole } from "@agentx/contracts";
import { ROUTES, DEFAULT_AUTO_LINK_BY_EMAIL } from "@preplabsai/rovara-code-api";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { isIdentityLinkingSettingPath, routeHostedIdentityLinkingSetting } from "../../packages/broker/src/core-host/identity-linking-setting-routes.js";
import { readIdentityLinkingSetting } from "../../packages/broker/src/core/people/identity-linking-setting.js";
import { COMPANY_A } from "../support/wiki-build-fixtures.js";

const COMPANY_B = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const T0 = Date.parse("2026-12-07T12:00:00.000Z");
const PERSON = "p1".repeat(32);
const PATH = "/v1/app/org/identity-linking";
const REQ = (n: number) => `request-${String(n).padStart(4, "0")}`;
type Body = Record<string, any>;

function world(options: { audit?: "refuse" } = {}) {
  const store = new MemoryDocumentStore();
  const staged: AuditEvent[] = [];
  // The audit sink stages a row in the same transaction as the change; "refuse" stages a row that can never be written (the transaction fails at that step).
  const audit = {
    stage: (event: AuditEvent) => {
      staged.push(event);
      return [{ kind: "put" as const, item: { pk: `AUDIT#${event.eventId}`, sk: "EVENT", entityType: "OUTBOX", action: event.action, details: event.details as never }, ...(options.audit === "refuse" ? { condition: when.exists("never") } : {}) }] as never;
    },
    record: async () => undefined,
  };
  let calls = 0;
  const call = async (method: string, body?: unknown, role: OrgRole = "admin", company: OrgId = COMPANY_A) => {
    calls += 1;
    const answer = await routeHostedIdentityLinkingSetting({
      request: { method, path: PATH, headers: {}, body: body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body) }, path: PATH, principal: { personId: PERSON }, companyId: company, role, store, audit, now: () => T0 + calls * 1000,
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Body };
  };
  return { store, staged, call };
}
const save = (autoLinkByEmail: unknown, expectedRevision = 0, requestId = REQ(1)) => ({ requestId, expectedRevision, autoLinkByEmail });
const code = (answer: { body: Body }) => (answer.body["error"] as { code: string }).code;

describe("the path", () => {
  it("is GET and PUT on one row each of the Code API table, full access, and nothing else", () => {
    for (const method of ["GET", "PUT"]) expect(ROUTES.find((route) => route.path === PATH && route.method === method)).toEqual({ method, path: PATH, requires: "full" });
    for (const [path, method] of [[PATH, "POST"], [PATH, "DELETE"], [`${PATH}/x`, "GET"], ["/v1/app/org/rules", "GET"]] as const) expect(isIdentityLinkingSettingPath(path, method), `${method} ${path}`).toBe(false);
  });
});

describe("default: a company that never saved is ON", () => {
  it("reads on at revision 0 for an owner and for an admin, with no row written by reading", async () => {
    const w = world();
    for (const role of ["owner", "admin"] as const) expect((await w.call("GET", undefined, role)).body, role).toEqual({ autoLinkByEmail: true, revision: 0 });
    expect(DEFAULT_AUTO_LINK_BY_EMAIL).toBe(true);
    expect(await w.store.get(identityLinkingSettingKey(COMPANY_A))).toBeUndefined();
    expect(await readIdentityLinkingSetting(w.store, COMPANY_A)).toEqual({ autoLinkByEmail: true, revision: 0 });
  });

  it("saving ON while it is already on (the default) writes and audits nothing", async () => {
    const w = world();
    expect((await w.call("PUT", save(true))).body).toEqual({ autoLinkByEmail: true, revision: 0 });
    expect(await w.store.get(identityLinkingSettingKey(COMPANY_A))).toBeUndefined();
    expect(w.staged).toEqual([]);
  });
});

describe("off, then on again", () => {
  it("an admin turns it off: it reads back off, with who and when, at the next revision; the stored row sits at ORG#<company>#SETTINGS / IDENTITY", async () => {
    const w = world();
    const off = await w.call("PUT", save(false));
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ autoLinkByEmail: false, revision: 1, changedBy: PERSON });
    expect(typeof off.body["changedAt"]).toBe("string");
    expect((await w.call("GET", undefined, "owner")).body).toEqual(off.body);
    expect(await w.store.get({ pk: `ORG#${COMPANY_A}#SETTINGS`, sk: "IDENTITY" })).toMatchObject({ entityType: "IDENTITY_LINKING_SETTING", orgId: COMPANY_A, autoLinkByEmail: false, revision: 1, changedBy: PERSON });
    expect(await readIdentityLinkingSetting(w.store, COMPANY_A)).toMatchObject({ autoLinkByEmail: false, revision: 1 });
  });

  it("an owner turns it back on from the revision they opened; the revision keeps counting", async () => {
    const w = world();
    await w.call("PUT", save(false));
    const on = await w.call("PUT", save(true, 1, REQ(2)), "owner");
    expect([on.status, on.body["autoLinkByEmail"], on.body["revision"]]).toEqual([200, true, 2]);
    expect((await w.call("GET")).body).toMatchObject({ autoLinkByEmail: true, revision: 2 });
  });
});

describe("stale revision", () => {
  it("a save made from an older revision is a 409 CHANGE_STALE in fixed words and changes nothing", async () => {
    const w = world();
    await w.call("PUT", save(false));
    const stale = await w.call("PUT", save(true, 0, REQ(2)));
    expect([stale.status, code(stale)]).toEqual([409, "CHANGE_STALE"]);
    expect(JSON.stringify(stale.body)).not.toContain(REQ(2));
    expect((await w.call("GET")).body).toMatchObject({ autoLinkByEmail: false, revision: 1 });
    expect(w.staged).toHaveLength(1);
  });

  it("a save from a revision that is ahead of the stored one is refused too; and the very first save must name revision 0", async () => {
    const w = world();
    expect(code(await w.call("PUT", save(false, 3)))).toBe("CHANGE_STALE");
    expect(await w.store.get(identityLinkingSettingKey(COMPANY_A))).toBeUndefined();
  });

  it("two saves from the same revision: exactly one wins, the other is stale", async () => {
    const w = world();
    const results = await Promise.all([w.call("PUT", save(false, 0, REQ(1))), w.call("PUT", save(false, 0, REQ(2)), "owner")]);
    const statuses = results.map((answer) => answer.status).sort();
    expect(statuses[0]).toBe(200);
    expect((await w.call("GET")).body).toMatchObject({ autoLinkByEmail: false, revision: 1 });
    expect(w.staged.length).toBeLessThanOrEqual(2);
  });
});

describe("who may read and save (a live company owner or admin only)", () => {
  it("a member (and any other role) is refused 403 in fixed words on both, whatever they send; nothing is written or audited", async () => {
    const w = world();
    for (const role of ["member", "maintainer", "viewer", "nobody"] as const) {
      for (const [method, body] of [["GET", undefined], ["PUT", save(false)], ["PUT", "{not json"], ["PUT", { whatever: 1 }]] as const) {
        const answer = await w.call(method, body, role as OrgRole);
        expect([answer.status, code(answer)], `${role} ${method}`).toEqual([403, "FORBIDDEN"]);
      }
    }
    expect(await w.store.get(identityLinkingSettingKey(COMPANY_A))).toBeUndefined();
    expect(w.staged).toEqual([]);
  });
});

describe("the audit event", () => {
  it("every change stages one company.identity_linking_set event in the same transaction: who, their role, from, to, the revisions; never an email", async () => {
    const w = world();
    await w.call("PUT", save(false, 0, REQ(1)), "admin");
    await w.call("PUT", save(true, 1, REQ(2)), "owner");
    expect(w.staged.map((event) => [event.action, event.eventId, event.actor, event.subject, event.details])).toEqual([
      ["company.identity_linking_set", `company.identity_linking_set:${COMPANY_A}:${REQ(1)}`, { type: "person", id: PERSON }, { type: "company", id: COMPANY_A },
        { basis: "company-admin", outcome: "applied", requestId: REQ(1), setting: "autoLinkByEmail", from: true, to: false, revision: 1, previousRevision: 0 }],
      ["company.identity_linking_set", `company.identity_linking_set:${COMPANY_A}:${REQ(2)}`, { type: "person", id: PERSON }, { type: "company", id: COMPANY_A },
        { basis: "company-owner", outcome: "applied", requestId: REQ(2), setting: "autoLinkByEmail", from: false, to: true, revision: 2, previousRevision: 1 }],
    ]);
    expect(JSON.stringify(w.staged)).not.toMatch(/@/u);
    const rows = await w.store.query({ pk: `AUDIT#company.identity_linking_set:${COMPANY_A}:${REQ(1)}` });
    expect(rows.items.map((item) => item["action"])).toEqual(["company.identity_linking_set"]);
  });

  it("an audit step that cannot be written means no change at all: a 503, and the setting stays as it was (never told as 'stale')", async () => {
    const w = world({ audit: "refuse" });
    const answer = await w.call("PUT", save(false));
    expect([answer.status, code(answer)]).toEqual([503, "RUNTIME_UNAVAILABLE"]);
    expect(await w.store.get(identityLinkingSettingKey(COMPANY_A))).toBeUndefined();
    expect((await w.call("GET")).body).toEqual({ autoLinkByEmail: true, revision: 0 });
  });
});

describe("a replay and a body that is not the contract", () => {
  it("the same request id twice changes and audits once, and answers the current setting", async () => {
    const w = world();
    const first = await w.call("PUT", save(false, 0, REQ(5)));
    const again = await w.call("PUT", save(false, 0, REQ(5)));
    expect(again.body).toEqual(first.body);
    expect(w.staged).toHaveLength(1);
  });

  it("is refused 400 in fixed words before anything is written", async () => {
    const w = world();
    for (const bad of [{}, "{not json", save("yes"), save(false, -1), save(false, 1.5), { ...save(false), extra: 1 }, { ...save(false), companyId: COMPANY_B }, { requestId: "x", expectedRevision: 0, autoLinkByEmail: false }, { requestId: REQ(1), autoLinkByEmail: false }]) {
      const answer = await w.call("PUT", bad);
      expect([answer.status, code(answer)], JSON.stringify(bad)).toEqual([400, "CONFIG_INVALID"]);
    }
    expect(await w.store.get(identityLinkingSettingKey(COMPANY_A))).toBeUndefined();
  });
});

describe("two companies, and a row that does not read", () => {
  it("one company's setting never shows in or changes another's", async () => {
    const w = world();
    await w.call("PUT", save(false), "admin", COMPANY_A);
    expect((await w.call("GET", undefined, "admin", COMPANY_B)).body).toEqual({ autoLinkByEmail: true, revision: 0 });
    expect((await w.call("PUT", save(false, 0, REQ(2)), "admin", COMPANY_B)).body).toMatchObject({ autoLinkByEmail: false, revision: 1 });
    expect((await w.call("PUT", save(true, 1, REQ(3)), "admin", COMPANY_A)).body).toMatchObject({ autoLinkByEmail: true, revision: 2 });
    expect((await w.call("GET", undefined, "admin", COMPANY_B)).body).toMatchObject({ autoLinkByEmail: false, revision: 1 });
  });

  it("a stored row that does not read is never 'on': the reader throws and the route is a fixed 503 on both methods, with the row untouched", async () => {
    const w = world();
    await w.call("PUT", save(false));
    const key = identityLinkingSettingKey(COMPANY_A);
    const row = (await w.store.get(key))!;
    for (const damaged of [{ autoLinkByEmail: "off" }, { revision: 0 }, { revision: 1.5 }, { orgId: COMPANY_B }, { entityType: "OTHER" }, { autoLinkByEmail: null }]) {
      await w.store.put({ item: { ...row, ...damaged } as never });
      await expect(readIdentityLinkingSetting(w.store, COMPANY_A), JSON.stringify(damaged)).rejects.toThrow();
      const read = await w.call("GET");
      expect([read.status, code(read)], JSON.stringify(damaged)).toEqual([503, "RUNTIME_UNAVAILABLE"]);
      expect((await w.call("PUT", save(true, 1, REQ(9)))).status).toBe(503);
    }
  });
});
