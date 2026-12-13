// The company's default for the automatic wiki build, on the hosted core (batch WIKI-AUTO-SWITCH; owner decision 2026-12-13), served AS the signed-in person:
//
//   GET /v1/app/company/wiki-auto   { on, canManage, question, estimate, changedAt? }: a live company owner or admin reads it (`WikiAutoDefaultViewSchema`); a company that never saved it reads ON
//   PUT /v1/app/company/wiki-auto   { requestId, on }: a live company owner or admin changes it; answers the view after the change
//
// Rules:
//   - The company and the live role are the caller's MEMBERSHIP (the dev routes' `companyOf`), never a header, query, body or token claim. A script token never reaches this route (the dev routes refuse it first).
//   - Only a live company owner or admin reads or changes it (`company.wiki_auto`); every other role is refused 403 before anything is read or parsed.
//   - It is only the DEFAULT a project takes when it is connected (written as that project's own explicit row, in the same step as the project's creation). It never moves a project that already has a row, and an existing project
//     with no row stays OFF.
//   - The audit record (`company.wiki_auto_default_set`: the person, the role, the choice) is written BEFORE the row: an act whose record cannot be written is not done. The same choice again is no change and records nothing.
//   - The estimate is the "not measured yet" line with the cap a build would run under (a new project has no finished build to measure from). Refusals are fixed words; nothing a caller sent is echoed.
import {
  WIKI_AUTO_CONNECT_QUESTION, WIKI_AUTO_DEFAULT_PATH, WIKI_AUTO_WORDS, WikiAutoDefaultBodySchema, WikiAutoDefaultViewSchema, effectiveWikiBuildLimits, routeNotServed, errorBody, AgentXError, agentXError,
  type AuditEvent, type AuditSink, type DocumentStore, type OrgId, type OrgRole, type WikiAutoDefaultView,
} from "@agentx/contracts";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import { readWikiAutoDefault, writeWikiAutoDefault } from "../core/wiki/auto-switch.js";
import { wikiEstimateOf } from "../core/wiki-build/measured.js";
import { roleMay } from "../developer/role-may.js";

export interface HostedWikiAutoDefaultInput {
  request: BrokerRequest;
  /** The request's path without its query. */
  path: string;
  principal: { personId: string };
  companyId: OrgId;
  /** The caller's live role in this company, as membership says NOW (read for this request by the dev routes). */
  role: OrgRole;
  store: DocumentStore;
  audit: AuditSink;
  now: () => number;
}

/** Whether this method and path is the company's default. */
export function isWikiAutoDefaultPath(path: string, method: string): boolean {
  return path === WIKI_AUTO_DEFAULT_PATH && (method === "GET" || method === "PUT");
}

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const errorAnswer = (error: AgentXError): BrokerResponse => json(error.statusCode, errorBody(error));

function bodyOf(request: BrokerRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", "the request is not valid"); }
}

/** The company's default as the new-project step reads it: the choice, who may change it, and the estimate line. Pure over what it is given. */
export function wikiAutoDefaultViewOf(input: { on: boolean; changedAt?: string | undefined; canManage: boolean }): WikiAutoDefaultView {
  return WikiAutoDefaultViewSchema.parse({
    on: input.on, canManage: input.canManage, question: WIKI_AUTO_CONNECT_QUESTION,
    estimate: wikiEstimateOf({ measured: undefined, pages: 0, limits: effectiveWikiBuildLimits(undefined) }),
    ...(input.changedAt === undefined ? {} : { changedAt: input.changedAt }),
  });
}

type WikiAutoDefaultDeps = Parameters<typeof writeWikiAutoDefault>[0];

/** The PUT: the audit record BEFORE the row, and the same choice again records nothing. */
async function changeWikiAutoDefault(input: HostedWikiAutoDefaultInput, deps: WikiAutoDefaultDeps): Promise<void> {
  const body = WikiAutoDefaultBodySchema.safeParse(bodyOf(input.request));
  if (!body.success) throw agentXError("CONFIG_INVALID", "the request is not valid");
  const before = await readWikiAutoDefault(deps);
  if (before.on === body.data.on && before.changedAt !== undefined) return;
  const event: AuditEvent = {
    eventId: `company.wiki_auto_default_set:${input.companyId}:${input.principal.personId}:${body.data.requestId}:${body.data.on ? "on" : "off"}:${before.changedAt ?? "none"}`, companyId: input.companyId, at: new Date(input.now()).toISOString(),
    actor: { type: "person", id: input.principal.personId }, action: "company.wiki_auto_default_set", subject: { type: "company", id: input.companyId },
    details: { basis: input.role === "owner" ? "company-owner" : "company-admin", requestId: body.data.requestId, on: body.data.on, previous: before.changedAt ?? "none" },
  };
  try { await input.audit.record(event); } catch { throw agentXError("AUDIT_UNAVAILABLE", WIKI_AUTO_WORDS.auditUnavailable); }
  try { await writeWikiAutoDefault(deps, body.data.on); } catch { throw agentXError("RUNTIME_UNAVAILABLE", WIKI_AUTO_WORDS.unreadable); }
}

/** One request on the company's default path (`isWikiAutoDefaultPath`), after the dev routes checked the company from membership. Always answers. */
export async function routeHostedWikiAutoDefault(input: HostedWikiAutoDefaultInput): Promise<BrokerResponse> {
  try {
    if (!isWikiAutoDefaultPath(input.path, input.request.method)) throw routeNotServed();
    // The live role first: nothing is read, parsed or written for anyone else.
    if (!roleMay(input.role, "company.wiki_auto")) throw agentXError("FORBIDDEN", WIKI_AUTO_WORDS.companyNotAllowed);
    const deps = { store: input.store, companyId: input.companyId, now: input.now };
    if (input.request.method === "GET") {
      const row = await readWikiAutoDefault(deps);
      return json(200, wikiAutoDefaultViewOf({ ...row, canManage: true }));
    }
    await changeWikiAutoDefault(input, deps);
    return json(200, wikiAutoDefaultViewOf({ ...(await readWikiAutoDefault(deps)), canManage: true }));
  } catch (error) {
    if (error instanceof AgentXError) return errorAnswer(error);
    return errorAnswer(agentXError("RUNTIME_UNAVAILABLE", WIKI_AUTO_WORDS.unreadable));
  }
}
