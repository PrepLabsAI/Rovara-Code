// A project's own rules on the hosted core (per-repository scoping of project rules), served AS the signed-in person:
//
//   GET /v1/app/projects/{p}/rules   the rules kept in the app (`ProjectRulesView`): each rule `{ id, text, stage?, repo? }`; version 0 and none before any is saved. These are IN ADDITION to the repository's own
//                                    file, which is never read or changed here. Anyone who may read the project.
//   PUT /v1/app/projects/{p}/rules   save the whole list (`ProjectRulesSaveRequest`: requestId, expectedVersion, rules). Only the web app's own client, and only a live company owner or admin or this project's administrator
//                                    (the capability row `project.rules.set`). Nothing is written to any repository, ever.
//
// Rules (the contract is packages/code-api/src/project-rules.ts):
//   - The company and the live company role are the caller's MEMBERSHIP (the dev routes' `companyOf`), never a header, query, body or token claim; the project grant is read live for this request. A project the person may not
//     read, and one that does not exist, answer the same words.
//   - Served only where the app keeps rules (the hosted wiring gives the playbook service `appRules`); anywhere else the route is "not on the core yet" and a laptop's file stays the only source.
//   - A rule's `repo` must be one of the project's own repositories (by name, the ones a task works in); an unknown name is refused and nothing is written.
//   - The audit record commits in the same transaction as the save. Refusals are fixed words: nothing a caller sent is echoed.
import { agentXError, routeNotServed, type AuditSink, type OrgId, type OrgRole, type Principal } from "@agentx/contracts";
import { PROJECT_RULES_WORDS, type ProjectRulesView } from "@preplabsai/rovara-code-api";
import { roleMay } from "../developer/role-may.js";
import { environmentRepositoriesOf } from "../core/environment/store.js";
import { saveProjectRules, type StoredProjectRules } from "../core/playbook/app-rules.js";
import type { PlaybookService } from "../core/playbook/service.js";
import type { SessionMembers } from "../core/sessions/access.js";
import { developerIdOf } from "../core/sessions/create.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import type { BrokerRequest, BrokerResponse } from "../handler.js";

const PATH = /^\/v1\/app\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/rules$/u;
export const isProjectRulesPath = (path: string, method: string): boolean => PATH.test(path) && (method === "GET" || method === "PUT");

export interface ProjectRulesRouteInput {
  flow: TaskFlowDeps;
  principal: Principal;
  companyId: OrgId;
  /** The caller's role in this company as membership says NOW (read for this request by the dev routes). */
  role: OrgRole;
  members: SessionMembers | undefined;
  /** Whether the caller is the Rovara web app's own sign-in client (checked again here: a write is never a tool's). */
  webApp: boolean;
  path: string;
  request: BrokerRequest;
  /** The hosted playbook service. Its `projectRules` is what makes the rules the app's; without it the route is not served. */
  playbook: PlaybookService | undefined;
  audit: AuditSink;
  now: () => number;
}

const json = (value: unknown): BrokerResponse => ({ statusCode: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });

const viewOf = (stored: StoredProjectRules): ProjectRulesView => ({
  version: stored.version, rules: stored.rules,
  ...(stored.updatedAt === undefined ? {} : { updatedAt: stored.updatedAt }), ...(stored.updatedBy === undefined ? {} : { updatedBy: stored.updatedBy }),
});

function bodyOf(request: BrokerRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", "rules: that is not valid"); }
}

/** Why the person may save (recorded in the audit record): a live company owner or admin, or else this project's administrator. */
const basisOf = (role: OrgRole): "company-owner" | "company-admin" | "project-administrator" => (role === "owner" ? "company-owner" : role === "admin" ? "company-admin" : "project-administrator");

/** One request on a project's rules path, after the dev routes checked the company from membership. A refusal is thrown (the dev routes answer it). */
export async function routeProjectRules(input: ProjectRulesRouteInput): Promise<BrokerResponse> {
  const playbook = input.playbook;
  if (playbook?.projectRules === undefined) throw routeNotServed();
  const project = decodeURIComponent(PATH.exec(input.path)![1]!);
  const notFound = () => agentXError("NOT_FOUND", PROJECT_RULES_WORDS.notFound);
  if (input.principal.companyId !== input.companyId || input.members === undefined) throw notFound();
  const who = { companyId: input.companyId, developerId: developerIdOf(input.principal), principal: input.principal };
  const grant = await input.members.projectGrant(who, project);
  const registered = await input.flow.projects.latest(project);
  if (registered === undefined || !roleMay(input.role, "project.read", { name: project, role: grant })) throw notFound();
  if (input.request.method === "GET") return json(viewOf(await playbook.projectRules(project)));
  // A write: the web app's own client, then a live company owner or admin or this project's administrator (the live role and grant of this request).
  if (!input.webApp) throw agentXError("FORBIDDEN", PROJECT_RULES_WORDS.webOnly);
  if (!roleMay(input.role, "project.rules.set", { name: project, role: grant })) throw agentXError("FORBIDDEN", PROJECT_RULES_WORDS.notAllowed);
  const saved = await saveProjectRules({ store: input.flow.store, now: input.now, audit: input.audit }, {
    companyId: input.companyId, project, repositories: environmentRepositoriesOf(registered.definition.repositories).map((repository) => repository.name),
    by: input.principal.personId, basis: basisOf(input.role), body: bodyOf(input.request),
  });
  return json(viewOf(saved));
}
