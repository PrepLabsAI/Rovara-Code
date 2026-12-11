// The ONE table of who may do what (ROLES; design: ROLES-DESIGN.md). Each row names an action and lists, in the open, who may take it: which company roles, which roles in the project asked about, which
// relation to the task asked about. A person may when ANY standing they hold is in the row. The holders are written out per row, never ranked: an admin is NOT a project admin everywhere (a company
// admin who is not the project's admin may change only its per-task budget; browser testing is admin only).
//
// Rules of the table (the reviewer checks these, not the rows alone):
//   - Pure and browser-safe: nothing here reads a store. The caller reads the facts live at the moment of the question and passes them to `standingOf`.
//   - Fail closed. An unknown row, an unknown word, a missing fact or a hostile object is a refusal, and nothing here throws. A word every object has (`constructor`) is no role.
//   - A company role that is missing or is not owner, admin or member (the Auditor word, a corrupt row, no live membership) gives NO standing at any level: a project grant or a task relation cannot rescue it.
//     The one exception is the no-company Code install, which says so with `installOwner` (its single owner reaches every project).
//   - A task relation comes only from Code's own live People list and read rules, never from a request body, a stored principal or Cloud.
//   - A key (a script token) acts as its creator and never above: it passes only a row that names the key permission the token holds, on a project in the token's own list, and then only as far as its creator's
//     standing passes the row. `scriptToken` is a required input (`null` for a person) so a site cannot forget it and a key is never taken for a person.
//   - The table answers yes or no. Each site keeps its own refusal words and status, and keeps the guards that are not about roles: self rules, the last owner, "web page or CLI only", live unrevoked membership
//     reads, and existence-hiding "not found" answers.
export const STANDING_COMPANY_ROLES = Object.freeze(["owner", "admin", "member"] as const);
export type StandingCompanyRole = (typeof STANDING_COMPANY_ROLES)[number];
/** Roles in ONE project. The stored words are `administrator` and `developer`, the engine's `maintainer`, `contributor` and `viewer`, sessions add `collaborator`: `standingOf` reads them all (PROJECT_WORDS). */
export const STANDING_PROJECT_ROLES = Object.freeze(["project_admin", "contributor", "collaborator", "viewer"] as const);
export type StandingProjectRole = (typeof STANDING_PROJECT_ROLES)[number];
/**
 * The person's relation to ONE task, as Code's live People list and read rules say it: `owner` (the person it runs for now, or a co-owner), `commenter` and `viewer` (People entries), `reader` (the read rule
 * admits them some other way), `requester` (whose money it is: the stored starter, or the person the task's next step is charged to; a People co-owner is NOT one, DEC 254zzz398). A denied person has no relation.
 */
export const STANDING_TASK_RELATIONS = Object.freeze(["owner", "commenter", "viewer", "reader", "requester"] as const);
export type StandingTaskRelation = (typeof STANDING_TASK_RELATIONS)[number];
/** The permissions a key (script token) can hold; a row that a key may reach names the one it needs. */
export const KEY_PERMISSIONS = Object.freeze(["read", "start", "lessons", "wiki"] as const);
export type KeyPermission = (typeof KEY_PERMISSIONS)[number];

export interface Capability {
  /** Company roles that may. */
  company?: readonly StandingCompanyRole[];
  /** Roles in the project asked about that may. */
  project?: readonly StandingProjectRole[];
  /** Relations to the task asked about that may. */
  task?: readonly StandingTaskRelation[];
  /** With `task`: the relation counts only together with one of these roles in the project asked about (the task's owner AND still able to work in the project). */
  taskWith?: readonly StandingProjectRole[];
  /** The key permission a key needs to reach this row. A row without one is never reached by a key. */
  key?: KeyPermission;
  words: string;
}

const OWNER_ADMIN = Object.freeze(["owner", "admin"] as const);
const OWNER = Object.freeze(["owner"] as const);
const ROWS = {
  // Tasks as people see and share them (the People list): what each relation may do.
  "task.read": { task: ["owner", "commenter", "viewer"], key: "read", words: "Read a task" },
  "task.people_read": { task: ["owner", "commenter", "viewer"], words: "See who is on a task" },
  "task.comment": { task: ["owner", "commenter"], words: "Comment on a task" },
  "task.suggest": { task: ["commenter"], words: "Suggest a change on a task" },
  "task.ask": { task: ["owner", "commenter"], words: "Ask about a task" },
  "task.take_ownership": { task: ["owner", "commenter", "viewer"], words: "Take a task over" },
  // Tasks as the action list offers them (decide, retry, publish, feedback, close, control, manage people, and the other owner-only actions).
  "task.act": { task: ["owner"], words: "Act on a task as its owner" },
  "task.stop": { company: OWNER_ADMIN, task: ["owner"], words: "Stop a task" },
  // The plan decisions (approve, ask for changes, reject; owner decision 2026-12-11): the person who asked (its owner), a maintainer of the task's project, or a company owner or admin. Everyone else is refused. A high risk plan still needs its confirm.
  "task.plan.decide": { company: OWNER_ADMIN, project: ["project_admin"], task: ["owner"], words: "Approve, ask for changes on or reject a task's plan" },
  "task.people_view": { company: OWNER_ADMIN, task: ["owner", "commenter", "viewer", "reader"], words: "See a task's people" },
  // The task's owner (and only while they can still work in the project), a project admin or a company admin may let a held draft through.
  "task.mark_ready_anyway": { company: OWNER_ADMIN, project: ["project_admin"], task: ["owner"], taskWith: ["contributor"], words: "Mark a held pull request ready anyway" },
  // The company's own limits, rules, AI choice and lessons switch (COMPANY-MOVE): read and changed by a live company owner or admin, as Cloud's pages are today.
  "company.records.read": { company: OWNER_ADMIN, words: "See the company's limits, rules, AI choice and lessons switch" },
  "company.records.set": { company: OWNER_ADMIN, words: "Change the company's limits, rules, AI choice and lessons switch" },
  "project.saved_env": { project: ["project_admin"], words: "Reset or switch the project's saved environment" },
  // Setup candidates: low and medium risk by anyone who maintains the project; high risk, and any website, by a company owner or admin; any maintainer may reject at any risk.
  "project.setup.approve_low": { company: OWNER_ADMIN, project: ["project_admin"], words: "Approve a low or medium risk setup change" },
  "project.setup.approve_high": { company: OWNER_ADMIN, words: "Approve a high risk setup change" },
  "project.setup.reject": { company: OWNER_ADMIN, project: ["project_admin"], words: "Reject a setup change" },
  "project.setup.website": { company: OWNER_ADMIN, words: "Allow or refuse a website for a setup run" },
  // NETWORK-B: a project's allowed addresses (add, remove, and Allow of an address a setup run asked for). The project's own administrator may too (owner decision 2026-11-30); this row is NOT `project.setup.website`, which also guards browser testing.
  "project.addresses.change": { company: OWNER_ADMIN, project: ["project_admin"], words: "Allow, add or remove an address a project's machines may reach" },
  "project.test_env.approve_low": { company: OWNER_ADMIN, project: ["project_admin"], words: "Approve a low or medium risk test environment" },
  "project.test_env.approve_high": { company: OWNER_ADMIN, words: "Approve a high risk test environment" },
  // Company, people and connections (PR 2a). Each row's holders are copied from the site it replaced; the grid in tests/contract/capabilities-matrix.test.ts was written from those sites first.
  "company.rename": { company: OWNER_ADMIN, words: "Rename the company" },
  "company.details.read": { company: OWNER_ADMIN, words: "Read the company's details and its project catalog" },
  "company.audit.read": { company: OWNER_ADMIN, words: "Read the company's audit trail and events" },
  "company.people.list": { company: OWNER_ADMIN, words: "See the company's people and open the people screen" },
  "company.people.invite": { company: OWNER_ADMIN, words: "Invite people to the company" },
  "company.people.set_role": { company: OWNER_ADMIN, words: "Change a person's company role" },
  "company.people.set_owner": { company: OWNER, words: "Make a person an owner, or change an owner's role" },
  "company.people.remove": { company: OWNER_ADMIN, words: "Remove a person from the company" },
  "company.people.remove_owner": { company: OWNER, words: "Remove an owner from the company" },
  "company.people.signin_links": { company: OWNER_ADMIN, words: "Manage a person's sign-in links" },
  "company.people.signin_links_owner": { company: OWNER, words: "Manage an owner's sign-in links" },
  "company.people.account_links": { company: OWNER_ADMIN, words: "See and remove people's linked accounts" },
  "company.people.erase": { company: OWNER_ADMIN, words: "Erase a person's data" },
  "company.connect": { company: OWNER_ADMIN, words: "Connect GitHub, Linear or Slack to the company" },
  "company.disconnect": { company: OWNER, words: "Disconnect a company connection" },
  "company.projects.create": { company: OWNER_ADMIN, words: "Create a project for the company" },
  "company.egress": { company: OWNER_ADMIN, words: "See the addresses the company's traffic comes from" },
  "company.model": { company: OWNER_ADMIN, words: "Choose the company's engine model" },
  "company.learning_model": { company: OWNER_ADMIN, words: "Choose the company's learning model" },
  "company.agent_model": { company: OWNER_ADMIN, words: "Choose the company's agent model" },
  // What Rovara may do on its own (the guardrails' maximum autonomy): a live company owner or admin changes it. Reading it is any live member's (the route checks the three company roles; no row holds a plain member).
  "company.guardrails.set": { company: OWNER_ADMIN, words: "Change what Rovara may do on its own" },
  // The company's "Recognise people by their work email" switch (identity linking design 1207, section 8): a live company owner or admin sees and changes it; a plain member does neither.
  "company.identity_linking": { company: OWNER_ADMIN, words: "See and change whether people are recognised by their work email" },
  // The company's design review setting (owner 2026-12-11): a live company owner or admin sees it, allows or forbids design review for the company and sets the stricter-only lock; a plain member does neither.
  "company.design_review": { company: OWNER_ADMIN, words: "See and change whether design review is allowed, and its company rules" },
  // Who can join the company (join policy design 1209, C6): a live company owner or admin sees the policy and the join requests, changes the policy, and approves or declines a request. A plain member does none. Approval only ever makes a plain member.
  "company.join.manage": { company: OWNER_ADMIN, words: "Choose who can join the company, and approve or decline requests to join" },
  "company.agent_directory": { company: OWNER_ADMIN, words: "Manage the company's agent directory" },
  "company.sources": { company: OWNER_ADMIN, words: "Add or approve context sources and MCP servers" },
  "company.registry": { company: OWNER_ADMIN, words: "Manage the company's private package registries" },
  "company.report": { company: OWNER_ADMIN, words: "Read the company report and manage its features" },
  "company.knowledge": { company: OWNER_ADMIN, words: "Open or close the company's knowledge to tools" },
  "company.system_runs": { company: OWNER_ADMIN, words: "Allow or withdraw automatic system runs" },
  "company.second_review": { company: OWNER_ADMIN, words: "Change the company's second review settings" },
  "company.lessons_numbers": { company: OWNER_ADMIN, words: "Read the company's lesson repeat numbers" },
  "project.linear_team": { company: OWNER_ADMIN, project: ["project_admin"], words: "Choose a project's Linear team" },
  "project.slack_channel": { company: OWNER_ADMIN, project: ["project_admin"], words: "Link a Slack channel to a project" },
  "project.knowledge": { company: OWNER_ADMIN, project: ["project_admin"], words: "Open or close a project's knowledge to tools" },
  "project.upkeep": { company: OWNER_ADMIN, project: ["project_admin"], words: "Manage a project's upkeep and be told when it pauses" },
  "project.start_estimates.full": { company: OWNER_ADMIN, words: "See a start estimate in full" },
  // Projects, setup and approvals (PR 2b). Each row's holders are copied from the site it replaced; the grid in tests/contract/capabilities-matrix.test.ts was written from those sites first.
  "project.manage": { company: OWNER_ADMIN, project: ["project_admin"], words: "Manage a project: its lifecycle, code settings and setup run" },
  "project.members": { company: OWNER_ADMIN, project: ["project_admin"], words: "See and change a project's members" },
  "project.machine_size": { company: OWNER_ADMIN, project: ["project_admin"], words: "Choose a project's machine size" },
  "project.environment.save": { company: OWNER_ADMIN, project: ["project_admin"], words: "Save a project's environment" },
  // SECRETS: a project's secrets. Names and status are read by anyone who may read the project (`project.read`); no row ever reads a value.
  "project.secrets.write": { company: OWNER_ADMIN, project: ["project_admin"], words: "Set, replace or delete a project's secrets" },
  // PER-REPO RULES: a project's own rules, kept in the app. Read by anyone who may read the project (`project.read`); changed by the project's administrator or a company owner or admin.
  "project.rules.set": { company: OWNER_ADMIN, project: ["project_admin"], words: "Change a project's rules" },
  "project.known_failing": { company: OWNER_ADMIN, project: ["project_admin"], words: "Mark a check as already failing, or undo the mark" },
  "project.setup.skip": { company: OWNER_ADMIN, project: ["project_admin"], words: "Set a setup row aside, or say the project runs no evals" },
  // A company owner or admin who is not the project's administrator may change only the per-task budget (aws/project-settings.ts keeps that field check).
  "project.settings.change": { project: ["project_admin"], words: "Change any of a project's settings" },
  "project.settings.budget": { company: OWNER_ADMIN, project: ["project_admin"], words: "Change a project's per-task spending limit" },
  // The task limit ("ceiling", owner decisions 2026-12-06): a project's own figure is the row above; the company's default for projects that set none is the company owner's. Keep going is the task owner's (and its People co-owners') up to the company's per-task maximum and nobody goes past it (owner decision D4, 2026-12-07), so it is no company capability.
  "company.task_limit_default": { company: OWNER, words: "Change the company's default task limit" },
  // Browser testing runs candidate code with the company's money: the project's own administrator is NOT enough.
  "project.browser_testing": { company: OWNER_ADMIN, words: "Set up and approve browser testing for a project" },
  "project.compliance": { company: OWNER_ADMIN, words: "List the company's projects with their compliance answers" },
  // Tasks, as far as the company and the project decide them: the task's own owner is the site's (the task action list and the read rule), not asked here.
  "task.feature.move": { company: OWNER_ADMIN, project: ["project_admin"], words: "Move a task to another feature" },
  "task.share": { company: OWNER_ADMIN, project: ["project_admin"], words: "Change a task's share mode" },
  "task.merge": { company: OWNER_ADMIN, project: ["project_admin"], words: "Merge a task's pull requests" },
  "project.read": { company: OWNER_ADMIN, project: ["project_admin", "contributor", "collaborator", "viewer"], words: "Read a project" },
  // Tasks, sessions and keys (PR 2c). Each row's holders are copied from the site it replaced; the grid in tests/contract/capabilities-matrix.test.ts was written from those sites first.
  // A task's cost is read by a company owner or admin and by the task's requester; a People co-owner acts on the task but does not read another person's money (DEC 254zzz398). A key never reads it (no key permission).
  "task.money.view": { company: OWNER_ADMIN, task: ["requester"], words: "See what a task cost" },
  "task.readers": { task: ["owner"], words: "Choose who else may read a task" },
  // Keys (script tokens): who may make one, see everyone's and revoke anyone's. The project's administrator joins `keys.create` with the KEYS lane, together with the rule that a key shrinks when its creator does.
  "keys.create": { company: OWNER_ADMIN, words: "Make an API key" },
  "keys.list_all": { company: OWNER_ADMIN, words: "See every API key of the company" },
  "keys.revoke_any": { company: OWNER_ADMIN, words: "Revoke anyone's API key" },
  // The wiki's working roles: the project's administrator and a contributor correct the wiki; a company owner or admin does so as the project's maintainer (the engine-role mapping gives them that word).
  "project.wiki.correct": { project: ["project_admin", "contributor"], words: "Correct the project's wiki" },
} as const satisfies Record<string, Capability>;
export type CapabilityId = keyof typeof ROWS;
/** The table, frozen row by row and list by list: nothing can change an answer at run time (a view of it must copy before it hands a list out). */
const freezeRow = (row: Capability): Capability => Object.freeze(Object.fromEntries((Object.entries(row) as Array<[string, unknown]>).map(([field, value]) => [field, Array.isArray(value) ? Object.freeze([...(value as readonly unknown[])]) : value]))) as unknown as Capability;
export const CAPABILITIES: typeof ROWS = Object.freeze(Object.fromEntries(Object.entries(ROWS).map(([id, row]) => [id, freezeRow(row)]))) as typeof ROWS;

/** What a key (script token) is allowed: the permissions it holds and the projects it names. */
export interface KeyScope { permissions: readonly string[]; projects: readonly string[] }

/** What a person is, for one question: only ever built by `standingOf`. */
export interface Standing {
  readonly companyId?: string;
  readonly company?: StandingCompanyRole;
  readonly project?: { readonly name?: string; readonly role: StandingProjectRole };
  readonly task?: StandingTaskRelation;
  /** `null` for a person; the token's scope for a key. */
  readonly key: KeyScope | null;
}

/** The facts a site just read, as the sources spell them. Nothing here is trusted: every word is looked up in a fixed list. */
export interface StandingFacts {
  /** The company the person's membership is in. */
  companyId?: unknown;
  /** The person's company role, from live membership. */
  companyRole?: unknown;
  /** The person's role in the project the question is about (the `name` makes a role held on another project give nothing). */
  project?: { name?: unknown; role?: unknown } | undefined;
  /** The person's relation to the task, from Code's People list and read rules. */
  taskRelation?: unknown;
  /** `null` for a person; for a key, the token's scope. Required: anything else is a key with no power. */
  scriptToken: KeyScope | null;
  /** The no-company Code install's single owner. */
  installOwner?: true;
}

/** The words each source uses for a role in a project. `granted` and `channel` are what Code's access answer calls a person who works in a project without administering it (Cloud has always read them as a contributor). */
const PROJECT_WORDS: Readonly<Record<string, StandingProjectRole>> = Object.freeze({
  administrator: "project_admin", maintainer: "project_admin", project_admin: "project_admin",
  developer: "contributor", contributor: "contributor", granted: "contributor", channel: "contributor",
  collaborator: "collaborator", viewer: "viewer",
});

const isObject = (value: unknown): value is object => value !== null && typeof value === "object" && !Array.isArray(value);
/** An own property read, so a name every object has (`constructor`) is never an entry. */
const own = (object: unknown, key: string): unknown => (isObject(object) && Object.hasOwn(object, key) ? (object as Record<string, unknown>)[key] : undefined);
const wordIn = <T extends string>(list: readonly T[], value: unknown): T | undefined => (typeof value === "string" ? list.find((entry) => entry === value) : undefined);
const strings = (value: unknown): readonly string[] | undefined => (Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined);
const NO_POWER: KeyScope = Object.freeze({ permissions: [], projects: [] });

/** The standing the facts give. Never throws; a fact it cannot read holds nothing (see the rules at the top). */
export function standingOf(facts: StandingFacts): Standing {
  try {
    const token = own(facts, "scriptToken");
    const permissions = strings(own(token, "permissions"));
    const projects = strings(own(token, "projects"));
    const key: KeyScope | null = token === null ? null : permissions !== undefined && projects !== undefined ? { permissions, projects } : NO_POWER;
    const company = own(facts, "installOwner") === true ? "owner" : wordIn(STANDING_COMPANY_ROLES, own(facts, "companyRole"));
    if (company === undefined) return { key };
    const companyId = own(facts, "companyId");
    const held = own(facts, "project");
    const word = own(held, "role");
    const role = typeof word === "string" && Object.hasOwn(PROJECT_WORDS, word) ? PROJECT_WORDS[word] : undefined;
    const name = own(held, "name");
    const task = wordIn(STANDING_TASK_RELATIONS, own(facts, "taskRelation"));
    return {
      ...(typeof companyId === "string" && own(facts, "installOwner") !== true ? { companyId } : {}), company,
      ...(role === undefined ? {} : { project: { ...(typeof name === "string" ? { name } : {}), role } }),
      ...(task === undefined ? {} : { task }), key,
    };
  } catch {
    return { key: NO_POWER };
  }
}

export interface Decision { allowed: boolean; reason: "ok" | "not_a_member" | "other_company" | "not_allowed" | "key_not_allowed" | "unknown_capability" }
const refuse = (reason: Decision["reason"]): Decision => ({ allowed: false, reason });
const ALLOWED: Decision = Object.freeze({ allowed: true, reason: "ok" });

/** What the question is about: the company and the project, when the row needs them. */
export interface CapabilityScope { companyId?: string | undefined; project?: string | undefined }

/** Whether a key may reach this row: the row names a permission the token holds, and the project asked about is in the token's list. */
function keyAllows(key: unknown, row: Capability, project: string | undefined): boolean {
  const permissions = strings(own(key, "permissions"));
  const projects = strings(own(key, "projects"));
  return row.key !== undefined && permissions !== undefined && projects !== undefined && permissions.includes(row.key) && project !== undefined && projects.includes(project);
}

/** The person's role in the project asked about; a role held on another project gives nothing here. */
function roleHere(who: Standing, project: string | undefined): StandingProjectRole | undefined {
  const held = own(who, "project");
  const heldName = own(held, "name");
  const role = wordIn(STANDING_PROJECT_ROLES, own(held, "role"));
  return role !== undefined && (heldName === undefined || project === undefined || heldName === project) ? role : undefined;
}

function decide(who: Standing, id: string, scope: CapabilityScope): Decision {
  const row: Capability | undefined = Object.hasOwn(CAPABILITIES, id) ? CAPABILITIES[id as CapabilityId] : undefined;
  if (row === undefined) return refuse("unknown_capability");
  const company = wordIn(STANDING_COMPANY_ROLES, own(who, "company"));
  if (company === undefined) return refuse("not_a_member");
  const have = own(who, "companyId");
  const asked = own(scope, "companyId");
  if (typeof have === "string" && typeof asked === "string" && have !== asked) return refuse("other_company");
  const project = typeof own(scope, "project") === "string" ? (own(scope, "project") as string) : undefined;
  const key = own(who, "key");
  if (key !== null && !keyAllows(key, row, project)) return refuse("key_not_allowed");
  if (row.company?.includes(company) === true) return ALLOWED;
  const here = roleHere(who, project);
  if (here !== undefined && row.project?.includes(here) === true) return ALLOWED;
  const relation = wordIn(STANDING_TASK_RELATIONS, own(who, "task"));
  if (relation !== undefined && row.task?.includes(relation) === true && (row.taskWith === undefined || (here !== undefined && row.taskWith.includes(here)))) return ALLOWED;
  return refuse("not_allowed");
}

/** Whether `who` may take the action `id`, with the company and project the question is about. Pure; an unknown row or a hostile input is a refusal and nothing throws. */
export function can(who: Standing, id: string, scope: CapabilityScope = {}): Decision {
  try {
    return decide(who, id, scope);
  } catch {
    return refuse("not_allowed");
  }
}
