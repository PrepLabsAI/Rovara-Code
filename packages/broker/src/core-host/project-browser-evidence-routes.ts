// A project's browser-evidence recipe (TE-H1) on the hosted core, served AS the signed-in person (contract: code-api project-browser-evidence.ts; storage and the version fence: core/proof/browser-evidence-recipe.ts):
//
//   GET    /v1/app/projects/{p}/browser-evidence   the saved recipe `{ version, recipe, updatedAt }`, or `{ version: 0 }` when none is saved
//   PUT    /v1/app/projects/{p}/browser-evidence   `{ requestId, expectedVersion, recipe }` (expectedVersion 0: none saved yet) -> the saved recipe
//   DELETE /v1/app/projects/{p}/browser-evidence   `{ requestId, expectedVersion }` -> `{ version: 0 }`; browser evidence is then off for the project
//
// Rules:
//   - Only a live company owner or admin (the row `project.browser_testing`: the recipe makes Rovara run the project's own start command in a sandbox). A member who may read the project is told 403 in fixed words; anyone with
//     no role on the project, another company's caller and a missing project all answer the same 404. A script token never reaches this route (the dev routes refuse it before any lookup).
//   - The company and the role are the caller's LIVE membership (the dev routes' `companyOf`), the project grant is read live for this request; never a header, query, body or token claim.
//   - The recipe is checked whole by its schema (strict) and its sign-in must name this project's own saved sign-in. `repository` must be one of the project's repositories, and is required when the project has more than one:
//     the run never guesses the app's repository among several.
//   - The audit record is written BEFORE the row changes (no record, no change) and names the person, the project, the versions and the recipe's size and digest, never the command or any value; refusals are fixed words.
import { createHash } from "node:crypto";
import { BrowserEvidenceRecipeSchema, agentXError, projectBrowserEvidenceRecipeKey, routeNotServed, when, type AuditEvent, type AuditSink, type JsonObject, type OrgId, type OrgRole, type Principal } from "@agentx/contracts";
import {
  PROJECT_BROWSER_EVIDENCE_BODY_MAX, PROJECT_BROWSER_EVIDENCE_WORDS as WORDS, ProjectBrowserEvidenceDeleteRequestSchema, ProjectBrowserEvidenceSaveRequestSchema, type CodeAuditAction, type ProjectBrowserEvidenceView,
} from "@preplabsai/rovara-code-api";
import { roleMay } from "../developer/role-may.js";
import { environmentRepositoriesOf } from "../core/environment/store.js";
import { RECIPE_WORDS, readStoredRecipe, recipeFitsProject, saveStoredRecipe, type StoredBrowserEvidenceRecipe } from "../core/proof/browser-evidence-recipe.js";
import type { SessionMembers } from "../core/sessions/access.js";
import { developerIdOf } from "../core/sessions/create.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import type { BrokerRequest, BrokerResponse } from "../handler.js";

const PATH = /^\/v1\/app\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/browser-evidence$/u;
export const isProjectBrowserEvidencePath = (path: string, method: string): boolean => PATH.test(path) && (method === "GET" || method === "PUT" || method === "DELETE");

export interface ProjectBrowserEvidenceRouteInput {
  flow: Pick<TaskFlowDeps, "store" | "projects">;
  principal: Principal;
  companyId: OrgId;
  /** The caller's role in this company as membership says NOW (read for this request by the dev routes). */
  role: OrgRole;
  members: SessionMembers | undefined;
  path: string;
  request: BrokerRequest;
  audit: Pick<AuditSink, "record">;
  now: () => number;
}

const json = (value: unknown): BrokerResponse => ({ statusCode: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const notFound = () => agentXError("NOT_FOUND", WORDS.notFound);
const unavailable = () => agentXError("RUNTIME_UNAVAILABLE", WORDS.unavailable);

const viewOf = (stored: StoredBrowserEvidenceRecipe | undefined): ProjectBrowserEvidenceView => (stored === undefined ? { version: 0 } : { version: stored.version, recipe: stored.recipe, updatedAt: stored.updatedAt });

function bodyOf(request: BrokerRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  if (Buffer.byteLength(request.body, "utf8") > PROJECT_BROWSER_EVIDENCE_BODY_MAX) throw agentXError("CONFIG_INVALID", WORDS.tooLarge);
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", WORDS.bodyInvalid); }
}

/** One schema problem as one fixed-shape line: where, and what the schema says. A key nobody knows is named only as "not a setting" (what the caller typed is never echoed back as text). */
function problemOf(prefix: string, issue: { code: string; path: ReadonlyArray<PropertyKey>; message: string }): string {
  const where = [prefix, ...issue.path.map(String)].filter((part) => part !== "").join(".");
  return `${where === "" ? "request" : where}: ${issue.code === "unrecognized_key" || issue.code === "unrecognized_keys" ? "has a setting Rovara does not know" : issue.message}`;
}

/** Why the person may change it (recorded in the audit record). */
const basisOf = (role: OrgRole): "company-owner" | "company-admin" => (role === "owner" ? "company-owner" : "company-admin");

const digestOf = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** One request on a project's browser-evidence path, after the dev routes checked the company from membership. A refusal is thrown (the dev routes answer it). */
export async function routeProjectBrowserEvidence(input: ProjectBrowserEvidenceRouteInput): Promise<BrokerResponse> {
  const match = PATH.exec(input.path);
  if (match === null) throw routeNotServed();
  const project = decodeURIComponent(match[1]!);
  if (input.principal.companyId !== input.companyId || input.members === undefined) throw notFound();
  const who = { companyId: input.companyId, developerId: developerIdOf(input.principal), principal: input.principal };
  let registered;
  try {
    const grant = await input.members.projectGrant(who, project);
    registered = await input.flow.projects.latest(project);
    // No role on the project, another company's project and a missing one read the same.
    if (registered === undefined || !roleMay(input.role, "project.read", { name: project, role: grant })) throw notFound();
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as { code?: unknown }).code === "NOT_FOUND") throw error;
    throw unavailable();
  }
  // A person who may read the project but is no company owner or admin is told so, in fixed words, for the read as well as the changes.
  if (!roleMay(input.role, "project.browser_testing")) throw agentXError("FORBIDDEN", WORDS.notAllowed);
  const store = input.flow.store;
  const key = projectBrowserEvidenceRecipeKey(input.companyId, project);
  const record = async (action: CodeAuditAction, requestId: string, details: JsonObject): Promise<void> => {
    const event: AuditEvent = {
      eventId: `${action}:${input.companyId}:${project}:${requestId}`, companyId: input.companyId, at: new Date(input.now()).toISOString(), actor: { type: "person", id: input.principal.personId },
      action, subject: { type: "project", id: project }, details,
    };
    try { await input.audit.record(event); } catch { throw unavailable(); }
  };
  try {
    if (input.request.method === "GET") return json(viewOf(await readStoredRecipe(store, input.companyId, project)));
    if (input.request.method === "PUT") {
      const body = ProjectBrowserEvidenceSaveRequestSchema.safeParse(bodyOf(input.request));
      if (!body.success) throw agentXError("CONFIG_INVALID", problemOf("", body.error.issues[0]!));
      const recipe = BrowserEvidenceRecipeSchema.safeParse(body.data.recipe);
      if (!recipe.success) throw agentXError("CONFIG_INVALID", problemOf("recipe", recipe.error.issues[0]!));
      // The app lives in ONE repository. Counted over every repository of the project (a meta repository is in the workspace too), chosen only among the ones that hold code.
      const everyName = (registered.definition.repositories as ReadonlyArray<{ name: string }>).map((repository) => repository.name);
      const codeNames = environmentRepositoriesOf(registered.definition.repositories).map((repository) => repository.name);
      if (recipe.data.repository === undefined && everyName.length > 1) throw agentXError("CONFIG_INVALID", WORDS.repositoryRequired);
      if (recipe.data.repository !== undefined && !codeNames.includes(recipe.data.repository)) throw agentXError("CONFIG_INVALID", WORDS.unknownRepository);
      // A sign-in must name this project's own saved sign-in: refused here, before any record is written (the save checks it again).
      if (!recipeFitsProject(project, recipe.data)) throw agentXError("CONFIG_INVALID", RECIPE_WORDS.badSignIn);
      const current = await readStoredRecipe(store, input.companyId, project);
      // A retry of a save that was applied (the same recipe now at the next version) answers what it answered, and writes nothing twice.
      if (current !== undefined && current.version === body.data.expectedVersion + 1 && digestOf(current.recipe) === digestOf(recipe.data)) return json(viewOf(current));
      if ((current?.version ?? 0) !== body.data.expectedVersion) throw agentXError("CHANGE_STALE", WORDS.stale);
      await record("project.browser_evidence_set", body.data.requestId, {
        basis: basisOf(input.role), previousVersion: body.data.expectedVersion, pages: recipe.data.routes.length, port: recipe.data.port, ...(recipe.data.repository === undefined ? {} : { repository: recipe.data.repository }),
        signIn: recipe.data.signIn !== undefined, video: recipe.data.video !== undefined, recipeSha256: digestOf(recipe.data),
      });
      await saveStoredRecipe(store, input.companyId, project, recipe.data, { expectedVersion: body.data.expectedVersion === 0 ? undefined : body.data.expectedVersion, now: input.now });
      return json(viewOf(await readStoredRecipe(store, input.companyId, project)));
    }
    if (input.request.method === "DELETE") {
      const body = ProjectBrowserEvidenceDeleteRequestSchema.safeParse(bodyOf(input.request));
      if (!body.success) throw agentXError("CONFIG_INVALID", problemOf("", body.error.issues[0]!));
      const current = await readStoredRecipe(store, input.companyId, project);
      // Nothing saved: already gone (a retry of an applied removal reads the same).
      if (current === undefined) return json({ version: 0 });
      if (current.version !== body.data.expectedVersion) throw agentXError("CHANGE_STALE", WORDS.stale);
      await record("project.browser_evidence_cleared", body.data.requestId, { basis: basisOf(input.role), previousVersion: current.version, recipeSha256: digestOf(current.recipe) });
      const removed = await store.delete({ key, condition: when.and(when.eq("version", current.version), when.eq("orgId", input.companyId), when.eq("project", project)) });
      if (!removed.applied) throw agentXError("CHANGE_STALE", WORDS.stale);
      return json({ version: 0 });
    }
    throw routeNotServed();
  } catch (error) {
    // The refusals above are fixed words; anything else (a store that cannot answer) is one retryable sentence, never the store's own text.
    if (error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string") throw error;
    throw unavailable();
  }
}
