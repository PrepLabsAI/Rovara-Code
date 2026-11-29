import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createDeveloperTaskBroker } from "../support/developer-task-broker.js";
import { SLACK_CHANNEL, SLACK_TEAM, call, issuer, seedCompanyProject } from "../support/slack-broker.js";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";

// DEC 254zzz6 D2: the old /v1/admin project routes find a project by NAME only. #1650: every project belongs to a company, so a name-only admin route is refused
// (NO_COMPANY_REFUSED), whatever company the caller is in. Production sets the company membership reader on the developer configuration only, so the admin reads are
// given it from there and their company checks apply.

const ADMIN = { subject: "admin-subject", admin: true };
const ADMIN_KEY = createHash("sha256").update(issuer).update("\0").update(ADMIN.subject).digest("hex");
const COMPANY_A = "org_aaaaaaaaaaaaaaaaaaaa";
const REFUSED = { status: 403, body: { error: { code: "FORBIDDEN", message: NO_COMPANY_REFUSED } } };

type Held = string | undefined | Error;
async function world(held?: { [ownerKey: string]: Held }) {
  const companyOf = vi.fn(async (personId: string) => {
    const value = held?.[personId];
    if (value instanceof Error) throw value;
    return value;
  });
  const broker = await createDeveloperTaskBroker({ register: false, ...(held === undefined ? {} : { developerExtra: { companies: { companyOf } } }) });
  // #1650: with the company's Slack binding of the test channel (its own partition), the only binding layout there is now.
  seedCompanyProject(broker.db, { companyId: COMPANY_A });
  const prepare = (projectName = "payments") => call(broker.handler, {
    method: "POST", path: "/v1/admin/workspaces/prepare", user: ADMIN, body: { requestId: randomUUID(), projectName, projectRevision: 1, ownerSubject: ADMIN.subject },
  });
  const workspaces = () => broker.db.find((row) => row.entityType === "WORKSPACE");
  return { ...broker, held, companyOf, prepare, workspaces };
}

describe("#1650: a name-only admin route reaches no project", () => {
  it("refused with NO_COMPANY_REFUSED, nothing written, whether the administrator is in the project's company, another, or none", async () => {
    for (const held of [COMPANY_A, "org_bbbbbbbbbbbbbbbbbbbb", undefined] as const) {
      const broker = await world({ [ADMIN_KEY]: held });
      const answer = await broker.prepare();
      expect(answer, String(held)).toMatchObject(REFUSED);
      expect(broker.workspaces()).toEqual([]);
    }
  });

  it("the other name-only routes refuse too: a Slack channel binding by project name", async () => {
    const broker = await world({ [ADMIN_KEY]: COMPANY_A });
    const answer = await call(broker.handler, { method: "PUT", path: `/v1/admin/slack/bindings/${SLACK_TEAM}/C0OTHER01`, user: ADMIN, body: { projectName: "payments" } });
    expect(answer).toMatchObject(REFUSED);
    expect(broker.db.find((row) => row.channelId === "C0OTHER01")).toEqual([]);
  });
});

// #1673: the CLI registers, lists, grants and switches a task's share mode as the signed-in person in their company now, so the admin routes it used are gone: each
// answers as a path no admin route serves does. (The share mode route needed the admin token's own project grant, which a company project never gives it.)
describe("#1673: the name-only admin project and workspace routes, and the admin share mode route, are gone", () => {
  it.each([["POST", "/v1/admin/projects"], ["GET", "/v1/admin/projects"], ["GET", "/v1/admin/workspaces"], ["POST", "/v1/admin/tasks/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/share-mode"]] as const)("%s %s is served by no admin route and writes nothing", async (method, path) => {
    const broker = await world({ [ADMIN_KEY]: COMPANY_A });
    const before = broker.db.items.size;
    const answer = await call(broker.handler, { method, path, user: ADMIN, ...(method === "POST" ? { body: { definition: { name: "payments", revision: 2 } } } : {}) });
    const unserved = await call(broker.handler, { method, path: "/v1/admin/no-such-route", user: ADMIN });
    expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 403, body: { error: unserved.body.error } });
    expect(unserved.body.error).toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("this endpoint serves administration only") as unknown });
    expect(broker.db.items.size).toBe(before);
  });
});

describe("D2 (2): the admin reads are given the company reader production sets", () => {
  it("the developer configuration's reader (production's only one) reaches the admin reads: the bindings list asks it for the caller's company and is company-scoped", async () => {
    // #1650: with no company reader there is no company, so there are no bindings to list (the install team's unscoped list is gone).
    const baseline = await world();
    const before = await call(baseline.handler, { method: "GET", path: "/v1/admin/slack/bindings", user: ADMIN });
    expect(before, JSON.stringify(before.body)).toMatchObject({ status: 503, body: { error: { code: "SLACK_UNAVAILABLE", message: "This Slack workspace is not available." } } });
    expect(JSON.stringify(before.body)).not.toContain(SLACK_CHANNEL);

    const broker = await world({ [ADMIN_KEY]: COMPANY_A });
    const scoped = await call(broker.handler, { method: "GET", path: "/v1/admin/slack/bindings", user: ADMIN });
    expect(broker.companyOf).toHaveBeenCalledWith(ADMIN_KEY);
    // With no workspace of the caller's company, the company-scoped read refuses instead of listing the company's bindings.
    expect(scoped.status).not.toBe(200);
    expect(JSON.stringify(scoped.body)).not.toContain(SLACK_CHANNEL);
  });
});
