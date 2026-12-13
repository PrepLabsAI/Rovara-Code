// ROLES (Code PR 1, rows added by PR 2a): the one table of who may do what (`@preplabsai/rovara-code-api`, `capabilities.ts`). The grid below is the SPEC of the TABLE, written by hand from what the six tables it replaced allowed (canDecide's
// plan decisions, projectAllows edit_settings, TASK_ACTION_ROLES, the task-action `who` rules, the setup risk approver and the test-environment approver), BEFORE the table was written. The table reads the words every source
// uses (administrator, developer, granted, channel ...); a SITE keeps the words its own readers have always given it (plan decisions: maintainer, contributor, viewer). Y = may, . = may not.
// Nothing about a person is read here from a store: `standingOf` takes the facts a site just read, and `can` answers yes or no for one row.
import { describe, expect, it } from "vitest";
import { CAPABILITIES, can, standingOf, type CapabilityId, type StandingFacts } from "@preplabsai/rovara-code-api";

const person = (over: Partial<StandingFacts> = {}): StandingFacts => ({ companyId: "co-1", companyRole: "member", scriptToken: null, ...over });
const COLUMNS: ReadonlyArray<readonly [string, StandingFacts]> = [
  ["owner", person({ companyRole: "owner" })],
  ["admin", person({ companyRole: "admin" })],
  ["member", person()],
  ["projectAdmin", person({ project: { name: "web", role: "administrator" } })],
  ["contributor", person({ project: { name: "web", role: "developer" } })],
  ["collaborator", person({ project: { name: "web", role: "collaborator" } })],
  ["viewer", person({ project: { name: "web", role: "viewer" } })],
  ["taskOwner", person({ project: { name: "web", role: "contributor" }, taskRelation: "owner" })],
  ["taskOwnerViewer", person({ project: { name: "web", role: "viewer" }, taskRelation: "owner" })],
  ["taskOwnerCollab", person({ project: { name: "web", role: "collaborator" }, taskRelation: "owner" })],
  ["taskOwnerNoRole", person({ taskRelation: "owner" })],
  ["commenter", person({ taskRelation: "commenter" })],
  ["taskViewer", person({ taskRelation: "viewer" })],
  ["reader", person({ taskRelation: "reader" })],
  ["requester", person({ taskRelation: "requester" })],
];
//                                       own adm mem pad con col vwr tow towV towC towN com tvw rdr req
const GRID: Readonly<Record<CapabilityId, string>> = {
  "task.read":                           "... .... YYYY YY. .",
  "task.people_read":                    "... .... YYYY YY. .",
  "task.comment":                        "... .... YYYY Y.. .",
  "task.suggest":                        "... .... .... Y.. .",
  "task.ask":                            "... .... YYYY Y.. .",
  "task.take_ownership":                 "... .... YYYY YY. .",
  "task.act":                            "... .... YYYY ... .",
  "task.stop":                           "YY. .... YYYY ... .",
  "task.plan.decide":                    "YY. Y... YYYY ... .",
  "task.people_view":                    "YY. .... YYYY YYY .",
  "company.records.read":                "YY. .... .... ... .",
  "company.records.set":                 "YY. .... .... ... .",
  "project.saved_env":                   "... Y... .... ... .",
  "project.setup.approve_low":           "YY. Y... .... ... .",
  "project.setup.approve_high":          "YY. .... .... ... .",
  "project.setup.reject":                "YY. Y... .... ... .",
  "project.setup.website":               "YY. .... .... ... .",
  "project.addresses.change":            "YY. Y... .... ... .",
  "project.test_env.approve_low":        "YY. Y... .... ... .",
  "project.test_env.approve_high":       "YY. .... .... ... .",
  // PR 2a, company, people and connections. Written from the inventory of the sites it replaces (ROLES-DESIGN Appendix A groups A to C and Appendix D), before the rows existed.
  // Company rows: a company owner or admin (what each site read as `role === "owner" || role === "admin"`); a project role or a task relation gives nothing.
  "company.rename":                      "YY. .... .... ... .",
  "company.details.read":                "YY. .... .... ... .",
  "company.audit.read":                  "YY. .... .... ... .",
  "company.people.list":                 "YY. .... .... ... .",
  "company.people.invite":               "YY. .... .... ... .",
  "company.people.set_role":             "YY. .... .... ... .",
  "company.people.remove":               "YY. .... .... ... .",
  "company.people.signin_links":         "YY. .... .... ... .",
  "company.people.account_links":        "YY. .... .... ... .",
  "company.people.erase":                "YY. .... .... ... .",
  "company.connect":                     "YY. .... .... ... .",
  "company.projects.create":             "YY. .... .... ... .",
  "company.egress":                      "YY. .... .... ... .",
  "company.model":                       "YY. .... .... ... .",
  "company.learning_model":              "YY. .... .... ... .",
  "company.agent_model":                 "YY. .... .... ... .",
  "company.guardrails.set":              "YY. .... .... ... .",
  "company.identity_linking":            "YY. .... .... ... .",
  "company.design_review":               "YY. .... .... ... .",
  "company.join.manage":                 "YY. .... .... ... .",
  "company.agent_directory":             "YY. .... .... ... .",
  "company.sources":                     "YY. .... .... ... .",
  "company.registry":                    "YY. .... .... ... .",
  "company.report":                      "YY. .... .... ... .",
  "company.knowledge":                   "YY. .... .... ... .",
  "company.system_runs":                 "YY. .... .... ... .",
  "company.wiki_auto":                   "YY. .... .... ... .",
  "company.second_review":               "YY. .... .... ... .",
  "company.lessons_numbers":             "YY. .... .... ... .",
  // Owner only: making, changing or removing an owner, sign-in links for an owner, and disconnecting a connection.
  "company.people.set_owner":            "Y.. .... .... ... .",
  "company.people.remove_owner":         "Y.. .... .... ... .",
  "company.people.signin_links_owner":   "Y.. .... .... ... .",
  "company.disconnect":                  "Y.. .... .... ... .",
  // Project rows reached from these sites: a company owner or admin, or the project's own administrator (a project role of any other kind gives nothing here).
  "project.linear_team":                 "YY. Y... .... ... .",
  "project.slack_channel":               "YY. Y... .... ... .",
  "project.knowledge":                   "YY. Y... .... ... .",
  "project.upkeep":                      "YY. Y... .... ... .",
  "project.start_estimates.full":        "YY. .... .... ... .",
  // PR 2b, projects, setup and approvals. Written from the inventory of the sites it replaces (ROLES-DESIGN Appendix A group D), before the rows existed.
  // A company owner or admin, or the project's own administrator, manages the project, its members, its machine size, its saved environment and its known-failing marks, may skip a setup row and change a task's feature or share mode.
  "project.manage":                      "YY. Y... .... ... .",
  "project.members":                     "YY. Y... .... ... .",
  "project.machine_size":                "YY. Y... .... ... .",
  "project.environment.save":            "YY. Y... .... ... .",
  "project.secrets.write":               "YY. Y... .... ... .",
  // PER-REPO RULES: a project's own rules, kept in the app: a company owner or admin, or the project's own administrator.
  "project.rules.set":                   "YY. Y... .... ... .",
  "project.known_failing":               "YY. Y... .... ... .",
  "project.setup.skip":                  "YY. Y... .... ... .",
  "task.feature.move":                   "YY. Y... .... ... .",
  "task.share":                          "YY. Y... .... ... .",
  "task.merge":                          "YY. Y... .... ... .",
  // Only the project's own administrator changes a project's settings; a company owner or admin who is not one changes only the per-task spending limit (the budget row).
  "project.settings.change":             "... Y... .... ... .",
  "project.settings.budget":             "YY. Y... .... ... .",
  // The task limit (owner decisions 2026-12-06): the company's default is the company owner's alone. Keep going has no company capability: the task's owner answers it up to the company's per-task maximum (D4, 2026-12-07).
  "company.task_limit_default":          "Y.. .... .... ... .",
  // Browser testing runs candidate code with the company's money: a company owner or admin only, NOT the project's administrator. Listing every project's compliance is a company owner or admin's too.
  "project.browser_testing":             "YY. .... .... ... .",
  "project.compliance":                  "YY. .... .... ... .",
  // PR 2c, tasks, sessions and keys. Written from the inventory of the sites it replaces (ROLES-DESIGN Appendix A groups E and K, Appendix D), before the rows existed.
  // A task's cost is read by a company owner or admin and by the task's REQUESTER (the stored starter, or the person its next step is charged to); a People co-owner (relation `owner`) does not read it (DEC 254zzz398).
  "task.money.view":                     "YY. .... .... ... Y",
  // Who may name the people that can read a task: its owner only (no company role, no project role).
  "task.readers":                        "... .... YYYY ... .",
  // API keys: made, all listed and any revoked by a company owner or admin (KEYS-1a adds the project's administrator to the first, together with the shrink).
  "keys.create":                         "YY. .... .... ... .",
  "keys.list_all":                       "YY. .... .... ... .",
  "keys.revoke_any":                     "YY. .... .... ... .",
  // The engine's maintainer and contributor work on the wiki (the company's owner or admin through the maintainer role the mapping gives them); a viewer or collaborator only reads.
  "project.wiki.correct":                "... YY.. Y... ... .",
  // Whoever holds any role in the project reads it, and a company owner or admin reads every project of the company.
  "project.read":                        "YY. YYYY YYY. ... .",
};
const cells = (row: string) => [...row.replaceAll(" ", "")];

describe("who can do what: the table", () => {
  it("has a grid row for every capability and no other", () => {
    expect(Object.keys(GRID).sort()).toEqual(Object.keys(CAPABILITIES).sort());
    for (const row of Object.values(GRID)) expect(cells(row)).toHaveLength(COLUMNS.length);
  });

  for (const id of Object.keys(GRID) as CapabilityId[]) {
    it(`${id}: ${GRID[id].replaceAll(" ", "")} across ${COLUMNS.map(([name]) => name).join(", ")}`, () => {
      const answers = COLUMNS.map(([, facts]) => (can(standingOf(facts), id, { companyId: "co-1", project: "web" }).allowed ? "Y" : "."));
      expect(answers).toEqual(cells(GRID[id]));
    });
  }

  it("gives a person who is both admin and project admin the union (a project admin's rows and an admin's rows)", () => {
    const both = standingOf(person({ companyRole: "admin", project: { name: "web", role: "administrator" } }));
    for (const id of ["project.setup.approve_high", "project.saved_env", "project.setup.reject"] as const) expect(can(both, id, { project: "web" }).allowed).toBe(true);
  });

  it("refuses a project role held on another project, and lets a task owner decide their own plan whatever their role elsewhere", () => {
    const elsewhere = standingOf(person({ project: { name: "other", role: "administrator" } }));
    expect(can(elsewhere, "project.saved_env", { project: "web" })).toEqual({ allowed: false, reason: "not_allowed" });
    const ownerElsewhere = standingOf(person({ project: { name: "other", role: "contributor" }, taskRelation: "owner" }));
    expect(can(ownerElsewhere, "task.plan.decide", { project: "web" }).allowed).toBe(true); // the person who asked decides their own plan whatever their role on another project
  });

  it("refuses another company's person, whatever the role", () => {
    expect(can(standingOf(person({ companyRole: "owner", companyId: "co-2" })), "project.setup.website", { companyId: "co-1" })).toEqual({ allowed: false, reason: "other_company" });
  });

  it("refuses another company's task owner too (a task row)", () => {
    const owner = standingOf(person({ companyId: "co-2", taskRelation: "owner", project: { name: "web", role: "contributor" } }));
    expect(can(owner, "task.plan.decide", { companyId: "co-1", project: "web" })).toEqual({ allowed: false, reason: "other_company" });
    expect(can(owner, "task.act", { companyId: "co-1" })).toEqual({ allowed: false, reason: "other_company" });
  });

  // Two adapters (task-access `can`, the saved-environment panel) know only a task relation or a project role and pin the company role to "member". That is safe only while the rows they use name no company role
  // and, for the task rows, no project role. A change that gives one of these rows a holder in the missing list must move the adapter to real facts in the same change; this fails until it does.
  it("keeps the rows the member-pinned adapters use free of the lists the adapter cannot fill", () => {
    for (const id of ["task.read", "task.people_read", "task.comment", "task.suggest", "task.ask", "task.take_ownership", "task.act", "task.readers"] as const) {
      expect(Object.keys(CAPABILITIES[id]).filter((field) => ["company", "project", "taskWith"].includes(field)), id).toEqual([]);
    }
    expect(Object.keys(CAPABILITIES["project.saved_env"]).filter((field) => ["company", "task", "taskWith"].includes(field))).toEqual([]);
    // `isWorking` (wiki corrections) asks this row as a member: owner and admin reach it through the maintainer role the engine mapping gives them.
    expect(Object.keys(CAPABILITIES["project.wiki.correct"]).filter((field) => ["company", "task", "taskWith"].includes(field))).toEqual([]);
  });

  it("cannot be changed at run time: the rows and their lists are frozen", () => {
    expect(Object.isFrozen(CAPABILITIES)).toBe(true);
    for (const row of Object.values(CAPABILITIES)) {
      expect(Object.isFrozen(row)).toBe(true);
      for (const list of Object.values(row)) if (Array.isArray(list)) expect(Object.isFrozen(list)).toBe(true);
    }
  });
});

describe("who can do what: words the table does not know hold nothing", () => {
  it("refuses everything to a person whose company role is missing or does not parse, even with a project grant or a task relation", () => {
    for (const companyRole of [undefined, "auditor", "superuser", "constructor", "__proto__", 7, null, {}]) {
      const who = standingOf(person({ companyRole, project: { name: "web", role: "administrator" }, taskRelation: "owner" }));
      for (const id of Object.keys(GRID) as CapabilityId[]) expect(can(who, id, { project: "web" }).allowed, `${JSON.stringify(companyRole) ?? "undefined"} ${id}`).toBe(false);
    }
  });

  it("gives a project word or a task word it does not know no power, including names every object has", () => {
    for (const word of ["root", "constructor", "toString", "__proto__", "", 1, undefined]) {
      const who = standingOf(person({ project: { name: "web", role: word }, taskRelation: word }));
      for (const id of Object.keys(GRID) as CapabilityId[]) expect(can(who, id, { project: "web" }).allowed, `${JSON.stringify(word) ?? "undefined"} ${id}`).toBe(false);
    }
  });

  it("reads the words the sources use: administrator and maintainer are project admins, developer and contributor contribute, and Code's served `granted` and `channel` contribute", () => {
    for (const word of ["administrator", "maintainer", "project_admin"]) expect(can(standingOf(person({ project: { name: "web", role: word } })), "project.saved_env", { project: "web" }).allowed).toBe(true);
    for (const word of ["developer", "contributor", "granted", "channel", "collaborator", "viewer"]) expect(can(standingOf(person({ project: { name: "web", role: word } })), "project.saved_env", { project: "web" }).allowed).toBe(false);
    for (const word of ["developer", "contributor", "granted", "channel"]) expect(can(standingOf(person({ project: { name: "web", role: word }, taskRelation: "owner" })), "task.plan.decide", { project: "web" }).allowed).toBe(true);
  });

  it("reads maintainer and project_admin as the project admin on the company, people and connection project rows", () => {
    for (const id of ["project.linear_team", "project.slack_channel", "project.knowledge", "project.upkeep"] as const) {
      for (const word of ["administrator", "maintainer", "project_admin"]) expect(can(standingOf(person({ project: { name: "web", role: word } })), id, { project: "web" }).allowed, `${word} ${id}`).toBe(true);
      for (const word of ["developer", "contributor", "viewer"]) expect(can(standingOf(person({ project: { name: "web", role: word } })), id, { project: "web" }).allowed, `${word} ${id}`).toBe(false);
    }
  });

  it("reads maintainer and project_admin as the project admin on every PR 2b project row, and developer, contributor and viewer as nothing there", () => {
    const rows = ["project.manage", "project.members", "project.machine_size", "project.environment.save", "project.known_failing", "project.setup.skip", "project.settings.change", "project.settings.budget", "task.feature.move", "task.share", "task.merge"] as const;
    for (const id of rows) {
      for (const word of ["administrator", "maintainer", "project_admin"]) expect(can(standingOf(person({ project: { name: "web", role: word } })), id, { project: "web" }).allowed, `${word} ${id}`).toBe(true);
      for (const word of ["developer", "contributor", "viewer"]) expect(can(standingOf(person({ project: { name: "web", role: word } })), id, { project: "web" }).allowed, `${word} ${id}`).toBe(false);
    }
  });

  it("lets a company admin who is not the project's admin change only the per-task budget, and the project's admin change both; browser testing is the company's owner or admin, never the project's admin alone", () => {
    const admin = standingOf(person({ companyRole: "admin" }));
    const projectAdmin = standingOf(person({ project: { name: "web", role: "administrator" } }));
    expect(can(admin, "project.settings.budget", { project: "web" }).allowed).toBe(true);
    expect(can(admin, "project.settings.change", { project: "web" }).allowed).toBe(false);
    expect(can(projectAdmin, "project.settings.budget", { project: "web" }).allowed).toBe(true);
    expect(can(projectAdmin, "project.settings.change", { project: "web" }).allowed).toBe(true);
    expect(can(projectAdmin, "project.browser_testing", { project: "web" }).allowed).toBe(false);
    expect(can(standingOf(person({ companyRole: "owner", project: { name: "web", role: "administrator" } })), "project.browser_testing", { project: "web" }).allowed).toBe(true);
  });

  it("refuses an unknown row, a hostile standing and hostile facts without throwing", () => {
    const who = standingOf(person({ companyRole: "owner" }));
    expect(can(who, "no.such.row")).toEqual({ allowed: false, reason: "unknown_capability" });
    expect(can(who, "constructor")).toEqual({ allowed: false, reason: "unknown_capability" });
    const hostile = { get company(): never { throw new Error("boom"); } };
    expect(can(hostile as never, "task.act").allowed).toBe(false);
    for (const junk of [undefined, null, "owner", 7, []]) {
      expect(can(junk as never, "task.act").allowed).toBe(false);
      expect(can(standingOf(junk as never), "project.setup.website").allowed).toBe(false);
    }
  });
});

describe("who can do what: the no-company Code install", () => {
  it("its single owner reaches the company rows and is never refused for a company id; it holds no task relation", () => {
    const install = standingOf({ installOwner: true, scriptToken: null });
    expect(can(install, "project.setup.approve_high", { companyId: "anything", project: "web" }).allowed).toBe(true);
    expect(can(install, "task.act").allowed).toBe(false);
  });
});

describe("who can do what: tasks, money and keys (PR 2c)", () => {
  it("shows a task's cost to the requester and to a company owner or admin, never to a People co-owner, a reader or a key", () => {
    const money = (facts: StandingFacts) => can(standingOf(facts), "task.money.view", { companyId: "co-1", project: "web" }).allowed;
    expect(money(person({ taskRelation: "requester" }))).toBe(true);
    expect(money(person({ companyRole: "admin" }))).toBe(true);
    expect(money(person({ taskRelation: "owner" }))).toBe(false);
    expect(money(person({ taskRelation: "reader" }))).toBe(false);
    expect(money(person({ taskRelation: "requester", scriptToken: { permissions: ["read", "start"], projects: ["web"] } }))).toBe(false);
    expect(money(person({ companyRole: "admin", scriptToken: { permissions: ["read", "start"], projects: ["web"] } }))).toBe(false);
  });

  it("gives a company owner or admin the same standing on a task's stop and its People view, so one company-admin test serves both", () => {
    expect(CAPABILITIES["task.stop"].company).toEqual(CAPABILITIES["task.people_view"].company);
  });

  it("lets only an owner or admin make, list and revoke keys, and never a key itself", () => {
    const key = { permissions: ["read", "start", "lessons", "wiki"], projects: ["web"] };
    for (const id of ["keys.create", "keys.list_all", "keys.revoke_any"] as const) {
      expect(can(standingOf(person({ companyRole: "admin" })), id).allowed, id).toBe(true);
      expect(can(standingOf(person({ project: { name: "web", role: "administrator" } })), id, { project: "web" }).allowed, id).toBe(false);
      expect(can(standingOf(person({ companyRole: "owner", scriptToken: key })), id, { project: "web" }).reason, id).toBe("key_not_allowed");
    }
  });

  it("reads the wiki's working roles in the engine's words and the project administrator's", () => {
    for (const word of ["maintainer", "administrator", "contributor", "developer"]) expect(can(standingOf(person({ project: { name: "web", role: word } })), "project.wiki.correct", { project: "web" }).allowed, word).toBe(true);
    for (const word of ["viewer", "collaborator"]) expect(can(standingOf(person({ project: { name: "web", role: word } })), "project.wiki.correct", { project: "web" }).allowed, word).toBe(false);
  });
});

describe("who can do what: a key acts as its creator", () => {
  const key = (over: { permissions?: string[]; projects?: string[] } = {}) => ({ permissions: ["read"], projects: ["web"], ...over });
  const creator = { project: { name: "web", role: "developer" }, taskRelation: "owner" } as const;

  it("reaches a row that names the token's permission, on a project in the token's list, with the creator's own answer", () => {
    expect(can(standingOf(person({ ...creator, scriptToken: key() })), "task.read", { project: "web" })).toEqual({ allowed: true, reason: "ok" });
    expect(can(standingOf(person({ taskRelation: "reader", scriptToken: key() })), "task.read", { project: "web" })).toEqual({ allowed: false, reason: "not_allowed" });
  });

  it("is refused a row that names no key permission, even when its creator holds the row", () => {
    expect(can(standingOf(person({ ...creator, scriptToken: key() })), "task.act", { project: "web" })).toEqual({ allowed: false, reason: "key_not_allowed" });
    expect(can(standingOf(person({ companyRole: "owner", scriptToken: key() })), "project.setup.website", { project: "web" })).toEqual({ allowed: false, reason: "key_not_allowed" });
  });

  it("is refused when the token lacks the permission, names no project, or the project is not in its list", () => {
    expect(can(standingOf(person({ ...creator, scriptToken: key({ permissions: ["start", "wiki"] }) })), "task.read", { project: "web" }).reason).toBe("key_not_allowed");
    expect(can(standingOf(person({ ...creator, scriptToken: key() })), "task.read", { project: "other" }).reason).toBe("key_not_allowed");
    expect(can(standingOf(person({ ...creator, scriptToken: key() })), "task.read").reason).toBe("key_not_allowed");
  });

  it("is never taken for a person: a missing or malformed token input is a key with no power", () => {
    for (const scriptToken of [undefined, "yes", 7, {}, { permissions: "read", projects: ["web"] }]) {
      const who = standingOf({ ...person({ ...creator }), scriptToken: scriptToken as never });
      expect(can(who, "task.read", { project: "web" }).allowed).toBe(false);
      expect(can(who, "task.act", { project: "web" }).allowed).toBe(false);
    }
  });
});
