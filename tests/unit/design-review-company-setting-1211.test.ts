// The company's design review setting (owner 2026-12-11), `GET/POST /v1/app/org/design-review`. What an owner or admin relies on: design review is ALLOWED until an admin forbids it; only a live owner or admin reads or changes it
// (the server decides, not the page); a save from an old revision is refused and writes nothing; a lock that names a group is refused where there are none (`checkDesignReviewLockWrite`); every change writes its audit event in
// the same step; a company never reads another's; forbidding it ends design review for every project of the company.
/* eslint-disable @typescript-eslint/no-explicit-any -- a JSON answer is read field by field */
import { describe, expect, it } from "vitest";
import { when, type AuditEvent, type OrgId, type OrgRole } from "@agentx/contracts";
import { ROUTES, can, standingOf } from "@preplabsai/rovara-code-api";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { isDesignReviewCompanyPath, routeHostedDesignReviewCompany } from "../../packages/broker/src/core-host/design-review-company-routes.js";
import { readDesignReviewCompany } from "../../packages/broker/src/core/design-review/lock.js";
import { designReviewAvailableFor, designReviewEnabledFor } from "../../packages/broker/src/core/design-review/switch.js";
import { COMPANY_A } from "../support/wiki-build-fixtures.js";

const COMPANY_B = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const T0 = Date.parse("2026-12-11T12:00:00.000Z");
const PERSON = "p1".repeat(32);
const PATH = "/v1/app/org/design-review";
const ON = { DESIGN_REVIEW_ENABLED: "1" } as NodeJS.ProcessEnv;
type Body = Record<string, any>;

function world(options: { audit?: "refuse" } = {}) {
  const store = new MemoryDocumentStore();
  const staged: AuditEvent[] = [];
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
    const answer = await routeHostedDesignReviewCompany({
      request: { method, path: PATH, headers: {}, body: body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body) }, path: PATH, principal: { personId: PERSON }, companyId: company, role, store, audit, now: () => T0 + calls * 1000,
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Body };
  };
  return { store, staged, call };
}
const allow = (allowed: unknown, expectedRevision = 0) => ({ action: "allow", expectedRevision, allowed });
const lockOf = (lock: unknown, expectedRevision = 0) => ({ action: "save", expectedRevision, lock });
const code = (answer: { body: Body }) => (answer.body["error"] as { code: string }).code;
const orgRow = (store: MemoryDocumentStore, company = COMPANY_A) => store.get({ pk: `ORG#${company}`, sk: "DESIGNREVIEW#LOCK" });

describe("the path", () => {
  it("is GET and POST on one row each of the Code API table, full access, and nothing else", () => {
    for (const method of ["GET", "POST"]) expect(ROUTES.find((route) => route.path === PATH && route.method === method)).toEqual({ method, path: PATH, requires: "full" });
    for (const [path, method] of [[PATH, "PUT"], [PATH, "DELETE"], [`${PATH}/x`, "GET"], ["/v1/app/org/rules", "GET"]] as const) expect(isDesignReviewCompanyPath(path, method), `${method} ${path}`).toBe(false);
  });

  it("is a capability of owners and admins only", () => {
    for (const role of ["owner", "admin"] as const) expect(can(standingOf({ companyId: COMPANY_A, companyRole: role, scriptToken: null }), "company.design_review", { companyId: COMPANY_A }).allowed, role).toBe(true);
    expect(can(standingOf({ companyId: COMPANY_A, companyRole: "member", scriptToken: null }), "company.design_review", { companyId: COMPANY_A }).allowed).toBe(false);
  });
});

describe("default: a company that never set it ALLOWS design review", () => {
  it("reads allowed at revision 0 for an owner and an admin, with nothing written by reading, and the switch finds it available", async () => {
    const w = world();
    for (const role of ["owner", "admin"] as const) expect((await w.call("GET", undefined, role)).body, role).toEqual({ revision: 0, allowed: true, lock: {}, unreadable: false });
    expect(await orgRow(w.store)).toBeUndefined();
    expect(await designReviewAvailableFor(w.store, COMPANY_A, ON)).toBe(true);
  });

  it("a lock saved alone (no policy on the row) does not forbid design review", async () => {
    const w = world();
    expect((await w.call("POST", lockOf({ allowSkip: false }))).status).toBe(200);
    expect((await readDesignReviewCompany(w.store, COMPANY_A)).policy.allowed).toBe(true);
    expect(await designReviewAvailableFor(w.store, COMPANY_A, ON)).toBe(true);
  });

  it("saving allowed while it is already allowed (the default) writes and audits nothing", async () => {
    const w = world();
    expect((await w.call("POST", allow(true))).body).toMatchObject({ status: "applied", revision: 0, allowed: true });
    expect(await orgRow(w.store)).toBeUndefined();
    expect(w.staged).toEqual([]);
  });
});

describe("forbidding it, and allowing it again", () => {
  it("an admin forbids it: it reads back forbidden at the next revision, design review is no longer available to any project, and the change is audited with who, their role and from and to", async () => {
    const w = world();
    const saved = await w.call("POST", allow(false));
    expect(saved).toMatchObject({ status: 200, body: { status: "applied", revision: 1, allowed: false, unreadable: false } });
    expect(await orgRow(w.store)).toMatchObject({ revision: 1, policy: { allowed: false }, lock: {}, updatedBy: PERSON });
    expect((await w.call("GET", undefined, "owner")).body).toEqual({ revision: 1, allowed: false, lock: {}, unreadable: false });
    expect(await designReviewAvailableFor(w.store, COMPANY_A, ON)).toBe(false);
    expect(await designReviewEnabledFor(w.store, COMPANY_A, "payments", ON)).toBe(false);
    expect(w.staged).toHaveLength(1);
    expect(w.staged[0]).toMatchObject({
      action: "company.design_review_set", companyId: COMPANY_A, actor: { type: "person", id: PERSON }, subject: { type: "company", id: COMPANY_A },
      details: { basis: "company-admin", outcome: "applied", setting: "allowed", from: true, to: false, revision: 1, previousRevision: 0 },
    });
  });

  it("an owner allows it again at the revision it read; the audit event says owner", async () => {
    const w = world();
    await w.call("POST", allow(false));
    expect((await w.call("POST", allow(true, 1), "owner")).body).toMatchObject({ status: "applied", revision: 2, allowed: true });
    expect(await designReviewAvailableFor(w.store, COMPANY_A, ON)).toBe(true);
    expect(w.staged.at(-1)).toMatchObject({ details: { basis: "company-owner", from: false, to: true, revision: 2, previousRevision: 1 } });
  });

  it("a company never reads or changes another's", async () => {
    const w = world();
    await w.call("POST", allow(false), "admin", COMPANY_A);
    expect((await w.call("GET", undefined, "admin", COMPANY_B)).body).toMatchObject({ allowed: true, revision: 0 });
    expect(await designReviewAvailableFor(w.store, COMPANY_B, ON)).toBe(true);
    expect(await orgRow(w.store, COMPANY_B)).toBeUndefined();
  });
});

describe("who may change it, and what is refused", () => {
  it("a plain member (and any other role) is refused before anything is read, parsed or written", async () => {
    const w = world();
    for (const role of ["member", "viewer"] as unknown as OrgRole[]) {
      for (const [method, body] of [["GET", undefined], ["POST", allow(false)], ["POST", "{ not json"]] as const) {
        const answer = await w.call(method, body, role);
        expect({ status: answer.status, code: code(answer) }, `${role} ${method}`).toEqual({ status: 403, code: "FORBIDDEN" });
      }
    }
    expect(await orgRow(w.store)).toBeUndefined();
    expect(w.staged).toEqual([]);
  });

  it("a save from another revision is CHANGE_STALE and writes nothing", async () => {
    const w = world();
    await w.call("POST", allow(false));
    const stale = await w.call("POST", allow(true, 0));
    expect({ status: stale.status, code: code(stale) }).toEqual({ status: 409, code: "CHANGE_STALE" });
    expect((await w.call("GET")).body).toMatchObject({ allowed: false, revision: 1 });
    expect(w.staged).toHaveLength(1);
  });

  it("a body that is not one of the two actions, a mistyped value or an unknown field is refused in fixed words, echoing nothing", async () => {
    const w = world();
    for (const body of ["{ not json", {}, { action: "allow", expectedRevision: 0, allowed: "yes" }, { action: "allow", expectedRevision: 0, allowed: false, extra: 1 }, { action: "save", expectedRevision: 0, lock: { nonsense: 1 } }, { action: "save", expectedRevision: 0, lock: { capCeilingUsd: 100000 } }]) {
      const answer = await w.call("POST", body);
      expect({ status: answer.status, code: code(answer) }, JSON.stringify(body)).toEqual({ status: 400, code: "CONFIG_INVALID" });
      expect(JSON.stringify(answer.body)).not.toContain("nonsense");
    }
    for (const body of [{ action: "approve", changeId: "abc" }, { action: "cancel", changeId: "abc" }]) expect((await w.call("POST", body)).status, JSON.stringify(body)).toBe(400);
    expect(await orgRow(w.store)).toBeUndefined();
  });

  it("a lock that names an approver group is refused where there are no groups (checkDesignReviewLockWrite), and nothing is written", async () => {
    const w = world();
    const refused = await w.call("POST", lockOf({ approverGroupId: "g1" }));
    expect({ status: refused.status, code: code(refused) }).toEqual({ status: 400, code: "CONFIG_INVALID" });
    expect((refused.body["error"] as { message: string }).message).toMatch(/groups/u);
    expect(await orgRow(w.store)).toBeUndefined();
    expect(w.staged).toEqual([]);
  });

  it("a stored row that does not read is never replaced: GET says so and a save is refused, nothing written", async () => {
    const w = world();
    await w.store.put({ item: { pk: `ORG#${COMPANY_A}`, sk: "DESIGNREVIEW#LOCK", revision: 3, lock: { tierAtLeast: "nonsense" }, policy: { allowed: true } } });
    expect((await w.call("GET")).body).toMatchObject({ unreadable: true });
    const refused = await w.call("POST", allow(false, 3));
    expect({ status: refused.status, code: code(refused) }).toEqual({ status: 400, code: "CONFIG_INVALID" });
    expect(await orgRow(w.store)).toMatchObject({ revision: 3, policy: { allowed: true } });
    expect(w.staged).toEqual([]);
  });

  it("a refused audit step means no change: the row is not written and the answer is a fault, not a stale save", async () => {
    const w = world({ audit: "refuse" });
    const answer = await w.call("POST", allow(false));
    expect({ status: answer.status, code: code(answer) }).toEqual({ status: 503, code: "RUNTIME_UNAVAILABLE" });
    expect(await orgRow(w.store)).toBeUndefined();
  });
});

describe("the lock", () => {
  it("a lock that tightens is saved whole, audited by the names of the fields it changed (never the values), and read back", async () => {
    const w = world();
    const saved = await w.call("POST", lockOf({ tierAtLeast: "thorough", allowSkip: false, capCeilingUsd: 20 }));
    expect(saved.body).toMatchObject({ status: "applied", revision: 1, allowed: true, lock: { tierAtLeast: "thorough", allowSkip: false, capCeilingUsd: 20 } });
    expect(w.staged[0]).toMatchObject({ details: { setting: "lock", changedFields: ["tierAtLeast", "allowSkip", "capCeilingUsd"], revision: 1 } });
    expect(JSON.stringify(w.staged[0]!.details)).not.toContain("20");
    // Saving the same lock again changes and audits nothing; allowing and forbidding keep the lock.
    expect((await w.call("POST", lockOf({ tierAtLeast: "thorough", allowSkip: false, capCeilingUsd: 20 }, 1))).body).toMatchObject({ revision: 1 });
    expect(w.staged).toHaveLength(1);
    expect((await w.call("POST", allow(false, 1))).body).toMatchObject({ revision: 2, allowed: false, lock: { tierAtLeast: "thorough" } });
  });
});
