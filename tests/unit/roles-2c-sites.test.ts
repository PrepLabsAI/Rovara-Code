// ROLES PR 2c: the sites that read the table for tasks, sessions, mappings and keys, run for real (the matrix proves the table; these prove each site asks the right row with the right facts).
import { describe, expect, it } from "vitest";
import type { OrgId, Principal } from "@agentx/contracts";
import { sessionMoneyMay, sessionPayerMay } from "../../packages/broker/src/core-host/app/session-routes.js";
import { checkedTaskMoneyVisible, developerTaskRouteDependencies } from "../../packages/broker/src/aws/developer-routes.js";
import { authorizeProjectAdministrator } from "../../packages/broker/src/projects.js";
import { developerIdOf } from "../../packages/broker/src/core/sessions/create.js";
import { maySeeTaskMoney } from "../../packages/broker/src/core/task-flow/read-rule.js";
import { projectRoleOf, setupRunStandingFrom, wikiProjectRoleFrom } from "../../packages/broker/src/aws/core-engine-root.js";
import { deployedSessionMembers, type DeployedPeople } from "../../packages/broker/src/core-host/deployed-decisions.js";

const COMPANY = "org_rolesctwo00000000001" as OrgId;
const STARTER = "person-starter";
const money = (over: { role?: "owner" | "admin" | "member" | undefined; personId?: string; scriptToken?: boolean; membershipCompanyId?: string }) => maySeeTaskMoney({
  companyId: COMPANY, membershipCompanyId: over.membershipCompanyId ?? COMPANY, principal: { companyId: COMPANY, personId: over.personId ?? "person-other" }, scriptToken: over.scriptToken ?? false,
  role: "role" in over ? over.role : "member", task: { companyId: COMPANY, developerId: STARTER },
});

describe("a task's cost (maySeeTaskMoney)", () => {
  it("is shown to a company owner or admin and to the requester, and to nobody else, a key included", () => {
    expect(money({ role: "owner" })).toBe(true);
    expect(money({ role: "admin" })).toBe(true);
    expect(money({ role: "member" })).toBe(false);
    expect(money({ role: "member", personId: STARTER })).toBe(true);
    expect(money({ role: undefined, personId: STARTER })).toBe(false);
    expect(money({ role: "admin", scriptToken: true })).toBe(false);
    expect(money({ role: "owner", membershipCompanyId: "org_other000000000000001" })).toBe(false);
  });
});

describe("the engine's project role (projectRoleOf, wikiProjectRoleFrom)", () => {
  it("maps a stored grant to the engine's word", () => {
    expect([undefined, "developer", "administrator"].map((grant) => projectRoleOf(grant as never))).toEqual([undefined, "contributor", "maintainer"]);
  });

  it("makes a company owner or admin a maintainer of every project without reading their grant, and a member by their grant", async () => {
    const reads: string[] = [];
    const roleOf = (role: "owner" | "admin" | "member", grant?: "developer" | "administrator") => wikiProjectRoleFrom({
      membershipOf: async () => ({ companyId: COMPANY, role }), projectGrantRole: async () => { reads.push("grant"); return grant; },
    })("p1", COMPANY, "web");
    expect(await roleOf("owner")).toBe("maintainer");
    expect(await roleOf("admin", "developer")).toBe("maintainer");
    expect(reads).toEqual([]);
    expect(await roleOf("member", "developer")).toBe("contributor");
    expect(await roleOf("member", "administrator")).toBe("maintainer");
    expect(await roleOf("member")).toBeUndefined();
    expect(await wikiProjectRoleFrom({ membershipOf: async () => ({ companyId: "org_other000000000000001", role: "owner" }), projectGrantRole: async () => "administrator" })("p1", COMPANY, "web")).toBeUndefined();
  });
});

describe("the live standing of a setup run (setupRunStandingFrom)", () => {
  const standingOf = (role: "owner" | "admin" | "member", grant?: "developer" | "administrator") => setupRunStandingFrom({ membershipOf: async () => ({ companyId: COMPANY, role }), projectGrantRole: async () => grant })("p1", COMPANY, "web");

  it("carries the live company role and grant beside its audit word", async () => {
    expect(await standingOf("admin", "developer")).toEqual({ access: "manage", basis: "company-admin", companyRole: "admin", grant: "developer" });
    expect(await standingOf("member", "administrator")).toEqual({ access: "manage", basis: "project-admin", companyRole: "member", grant: "administrator" });
    expect(await standingOf("member", "developer")).toEqual({ access: "view" });
    expect(await standingOf("member")).toEqual({ access: "none" });
  });
});

describe("the session levels' company and project roles (deployedSessionMembers)", () => {
  const people = (role: "owner" | "admin" | "member", grant?: "developer" | "administrator"): DeployedPeople => ({ membershipOf: async () => ({ companyId: COMPANY, role }), projectGrantRole: async () => grant });
  const principal: Principal = { companyId: COMPANY, personId: "p1", displayName: "P", roles: ["member"], provider: "hosted" };
  const person = { companyId: COMPANY, developerId: developerIdOf(principal), principal };

  it("reads a grant as the engine's maintainer or contributor, and a person with no grant as none", async () => {
    const members = (grant?: "developer" | "administrator") => deployedSessionMembers(COMPANY, people("member", grant));
    expect([await members("administrator").projectGrant(person, "web"), await members("developer").projectGrant(person, "web"), await members().projectGrant(person, "web")]).toEqual(["maintainer", "contributor", undefined]);
  });
});

describe("a session's task money (sessionMoneyMay, sessionPayerMay)", () => {
  const starter = "person-starter";
  const caller = (personId: string, scriptToken = false) => ({ principal: { companyId: COMPANY, personId }, ...(scriptToken ? { scriptToken: { tokenId: "t" } } : {}) }) as never;
  const task = { companyId: COMPANY, developerId: STARTER } as never;
  const you = (over: Record<string, unknown>) => ({ orgAdmin: false, listedBelowOwner: false, owner: true, companyRole: "member", ...over }) as never;

  it("shows the cost to a company admin of the session, and to the member who started the task unless they are listed below owner; never to a key", () => {
    expect(sessionMoneyMay(COMPANY, task, you({ orgAdmin: true, companyRole: "admin" }), caller("someone"))).toBe(true);
    expect(sessionMoneyMay(COMPANY, task, you({}), caller(starter))).toBe(true);
    expect(sessionMoneyMay(COMPANY, task, you({}), caller("someone"))).toBe(false);
    expect(sessionMoneyMay(COMPANY, task, you({ listedBelowOwner: true }), caller(starter))).toBe(false);
    expect(sessionMoneyMay(COMPANY, task, you({ orgAdmin: true, companyRole: "admin" }), caller("someone", true))).toBe(false);
  });

  it("does not show it to a company owner or admin of a session that is not theirs to administer (a local session) unless they are the starter and a member", () => {
    expect(sessionMoneyMay(COMPANY, task, you({ orgAdmin: false, companyRole: "owner" }), caller(starter))).toBe(false);
    expect(sessionMoneyMay(COMPANY, task, you({ orgAdmin: false, companyRole: "admin" }), caller(starter))).toBe(false);
  });

  it("shows it to a member who owns the session and is the one the next step is charged to, and to no other role", () => {
    expect(sessionPayerMay(COMPANY, task, you({}), caller("payer"), { personId: "payer" })).toBe(true);
    expect(sessionPayerMay(COMPANY, task, you({}), caller("payer"), { personId: "other" })).toBe(false);
    expect(sessionPayerMay(COMPANY, task, you({ owner: false }), caller("payer"), { personId: "payer" })).toBe(false);
    expect(sessionPayerMay(COMPANY, task, you({ companyRole: "owner" }), caller("payer"), { personId: "payer" })).toBe(false);
  });
});

describe("the task routes' money rule (developerTaskRouteDependencies.taskMoneyVisible)", () => {
  const callerOf = (developerId: string) => ({ developerId, sessionId: "s", amr: "oidc", name: "N" }) as never;
  const depsFor = (role: "owner" | "admin" | "member", companyId: string = COMPANY) => ({
    documentClient: {}, tableName: "t", now: () => 0, developer: { issuer: "i" }, tasks: {},
    companies: { companyOf: async () => companyId, membershipOf: async () => ({ companyId, role }) },
  }) as never;
  const visible = async (role: "owner" | "admin" | "member", personId: string, taskCompany: string = COMPANY) =>
    await developerTaskRouteDependencies(depsFor(role), callerOf(personId)).taskMoneyVisible!({ taskId: "t1", companyId: taskCompany, developerId: STARTER } as never);

  it("shows a task's cost to the person who started it and to a company owner or admin, not to another member, and not across companies", async () => {
    expect(await visible("member", STARTER)).toBe(true);
    expect(await visible("member", "person-other")).toBe(false);
    expect(await visible("admin", "person-other")).toBe(true);
    expect(await visible("owner", "person-other")).toBe(true);
    expect(await visible("owner", "person-other", "org_other000000000000001")).toBe(false);
    expect(await visible("owner", STARTER, "org_other000000000000001")).toBe(false);
  });
});

describe("the legacy Rovara-admin project check (authorizeProjectAdministrator)", () => {
  const identity = { issuer: "i", subject: "s", ownerKey: "o", isAdministrator: true, claims: {} };
  it("needs the administrator claim and the project's administrator grant, and nothing less", () => {
    const memberships = (role?: "developer" | "administrator") => [{ ownerKey: "o", project: "web", ...(role === undefined ? {} : { role }) }];
    expect(() => authorizeProjectAdministrator(identity, "web", memberships("administrator"))).not.toThrow();
    expect(() => authorizeProjectAdministrator(identity, "web", memberships("developer"))).toThrow(/administrator membership/u);
    expect(() => authorizeProjectAdministrator(identity, "web", memberships())).toThrow(/administrator membership/u);
    // A stored word the grant readers never write (a corrupt row) is no administrator either.
    expect(() => authorizeProjectAdministrator(identity, "web", [{ ownerKey: "o", project: "web", role: "maintainer" } as never])).toThrow(/administrator membership/u);
    expect(() => authorizeProjectAdministrator({ ...identity, isAdministrator: false }, "web", memberships("administrator"))).toThrow(/administrator claim/u);
  });
});

describe("the hosted /v1/dev/tasks read's money rule (checkedTaskMoneyVisible)", () => {
  const task = { taskId: "t1", companyId: COMPANY, developerId: STARTER } as never;
  it("shows a task's cost to the requester and to an owner or admin, not to another member or a co-owner", async () => {
    expect(await checkedTaskMoneyVisible("admin", COMPANY, "person-other")(task)).toBe(true);
    expect(await checkedTaskMoneyVisible("owner", COMPANY, "person-other")(task)).toBe(true);
    expect(await checkedTaskMoneyVisible("member", COMPANY, STARTER)(task)).toBe(true);
    expect(await checkedTaskMoneyVisible("member", COMPANY, "person-other")(task)).toBe(false);
  });

  it("lets a person whose membership was not read see only a task they started: never an admin's view", async () => {
    expect(await checkedTaskMoneyVisible(undefined, COMPANY, STARTER)(task)).toBe(true);
    expect(await checkedTaskMoneyVisible(undefined, COMPANY, "person-other")(task)).toBe(false);
  });

  it("shows nothing of another company's task, or when no company was resolved", async () => {
    expect(await checkedTaskMoneyVisible("owner", "org_other000000000000001", STARTER)(task)).toBe(false);
    expect(await checkedTaskMoneyVisible("owner", undefined, STARTER)(task)).toBe(false);
  });
});
