// A project's fakes of outside APIs: the documentation address a project admin names for a service Rovara has no built-in source for (owner decision 12-13: any API can get a drafted fake, still approved by a person).
//
//   GET /v1/app/projects/{project}/fake-docs   { canEdit, services, docs }: any role on the project reads the outside services Rovara saw in its code and the addresses named so far
//   PUT /v1/app/projects/{project}/fake-docs   { host, url }: a live company owner or admin, or the project's administrator, names the page; the next start or Get ready drafts the fake from it (still pending until a person approves)
//
// The rule is the ticket-sharing settings' (their standing read, `HostedTicketUpdatesWiring.standing`): anyone with no role on the project, another company's project, a missing one and a malformed name all answer 404;
// a reader's change is 403 in fixed words. The address is checked by the same rule every documentation fetch is held to (https only, no user information, port, query or fragment, one page) and is kept as the project's
// own row; the page itself is read later, through the guarded outside fetch, and is never trusted: it is data for the drafter's prompt.
import { createHash } from "node:crypto";
import { routeNotServed, errorBody, AgentXError, WikiProjectSchema, agentXError, type AuditEvent, type AuditSink, type OrgId } from "@agentx/contracts";
import { z } from "zod";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import type { TaskFlowDeps, TaskStartCaller } from "../core/task-flow/deps.js";
import { adminDocsSourceOf, isFixtureHost, listFixtureDocsUrls, readSeenServices, saveFixtureDocsUrl } from "../core/test-env/fixture-autodraft.js";
import { standingMay } from "./setup-run-standing.js";
import type { SetupRunStanding } from "./standing.js";
import type { HostedTicketUpdatesWiring } from "./ticket-updates-routes.js";

export const FIXTURE_DOCS_WORDS = {
  projectNotFound: "project not found",
  notAllowed: "Only a company owner or admin, or the project's admin, can name a documentation page for a fake.",
  unreadable: "The fake documentation settings could not be read just now; try again.",
  badRequest: "Send { host, url }: the service's API host (such as api.example.com) and one https documentation page.",
  badAddress: "That address cannot be used: it must be one https page, with no user name, port, query or fragment.",
} as const;

const PATH = /^\/v1\/app\/projects\/([^/]+)\/fake-docs$/u;
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const PutBodySchema = z.object({ host: z.string().min(3).max(200), url: z.string().min(12).max(300) }).strict();

export const isFixtureDocsPath = (path: string, method: string): boolean => PATH.test(path) && (method === "GET" || method === "PUT");

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const errorAnswer = (error: AgentXError): BrokerResponse => json(error.statusCode, errorBody(error));
const notFound = (): AgentXError => agentXError("NOT_FOUND", FIXTURE_DOCS_WORDS.projectNotFound);
const unavailable = (): AgentXError => agentXError("RUNTIME_UNAVAILABLE", FIXTURE_DOCS_WORDS.unreadable);

export interface HostedFixtureDocsInput {
  request: BrokerRequest;
  path: string;
  principal: TaskStartCaller["principal"];
  companyId: OrgId;
  flow: Pick<TaskFlowDeps, "store" | "projects">;
  wiring: Pick<HostedTicketUpdatesWiring, "standing">;
  audit: Pick<AuditSink, "record">;
  now: () => number;
}

/** The project the path names, checked (a malformed name is "not found"). */
function projectOfPath(path: string): string {
  const match = PATH.exec(path);
  if (match === null) throw routeNotServed();
  let project: string;
  try { project = decodeURIComponent(match[1]!); } catch { throw notFound(); }
  if (!PROJECT_NAME.test(project) || !WikiProjectSchema.safeParse(project).success) throw notFound();
  return project;
}

/** A project admin's PUT: the body checked, the change audited, the row saved (and the service's "tried" row cleared). Throws the fixed refusals. */
async function saveNamedPage(input: HostedFixtureDocsInput, project: string): Promise<void> {
  const { flow, companyId } = input;
  let raw: unknown;
  try { raw = input.request.body === undefined || input.request.body === "" ? undefined : JSON.parse(input.request.body) as unknown; } catch { raw = undefined; }
  const body = PutBodySchema.safeParse(raw);
  if (!body.success || !isFixtureHost(body.data.host)) throw agentXError("CONFIG_INVALID", FIXTURE_DOCS_WORDS.badRequest);
  if (adminDocsSourceOf(body.data.host, body.data.url) === undefined) throw agentXError("CONFIG_INVALID", FIXTURE_DOCS_WORDS.badAddress);
  const personId = input.principal.personId;
  const event: AuditEvent = {
    eventId: `project.settings_changed:fake_docs:${companyId}:${project}:${personId}:${createHash("sha256").update(`${body.data.host}\n${body.data.url}`).digest("hex").slice(0, 32)}`, companyId, at: new Date(input.now()).toISOString(),
    actor: { type: "person", id: personId }, action: "project.settings_changed", subject: { type: "project", id: project }, details: { project, setting: "fake_docs", host: body.data.host },
  };
  await input.audit.record(event);
  if (!(await saveFixtureDocsUrl(flow.store, companyId, project, { host: body.data.host, url: body.data.url, setBy: personId, at: new Date(input.now()).toISOString() }))) throw agentXError("CONFIG_INVALID", FIXTURE_DOCS_WORDS.badAddress);
}

export async function routeHostedFixtureDocs(input: HostedFixtureDocsInput): Promise<BrokerResponse> {
  try {
    const project = projectOfPath(input.path);
    const { flow, companyId } = input;
    let standing: SetupRunStanding;
    try { standing = await input.wiring.standing(input.principal.personId, companyId, project); } catch { throw unavailable(); }
    const manage = standingMay(standing, "project.manage");
    if (!manage && standing?.access !== "view") throw notFound();
    let latest;
    try { latest = await flow.projects.latest(project); } catch { throw unavailable(); }
    if (latest === undefined) throw notFound();
    const view = async () => {
      try {
        const [seen, docs] = await Promise.all([readSeenServices(flow.store, companyId, project), listFixtureDocsUrls(flow.store, companyId, project)]);
        return { canEdit: manage, services: seen.map((service) => ({ host: service.host, name: service.name })), docs: docs.map((entry) => ({ host: entry.host, url: entry.url, at: entry.at })) };
      } catch { throw unavailable(); }
    };
    if (input.request.method === "GET") return json(200, await view());
    if (input.request.method !== "PUT") throw routeNotServed();
    if (!manage) throw agentXError("FORBIDDEN", FIXTURE_DOCS_WORDS.notAllowed);
    await saveNamedPage(input, project);
    return json(200, await view());
  } catch (error) {
    if (error instanceof AgentXError) return error.code === "PROJECT_NOT_FOUND" ? errorAnswer(notFound()) : errorAnswer(error);
    return errorAnswer(unavailable());
  }
}
