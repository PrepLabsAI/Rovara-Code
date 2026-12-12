// The company's design review setting on the hosted core, served AS the signed-in person (owner 2026-12-11: design review is on by default for large or high-risk tasks; a company admin may forbid it):
//
//   GET  /v1/app/org/design-review   a live company owner or admin reads it: { revision, allowed, lock, unreadable } (a company that never saved it reads allowed, at revision 0)
//   POST /v1/app/org/design-review   a live company owner or admin changes it: { action: "allow", expectedRevision, allowed } or { action: "save", expectedRevision, lock }; answers { status: "applied", ...the setting }
//
// Rules:
//   - The company and the live role are the caller's MEMBERSHIP (the dev routes' `companyOf`), never a header, query, body or token claim. A script token never reaches this route (the dev routes refuse it first).
//   - Reading and changing are for a live company owner or admin (`company.design_review`); every other role is refused 403 before anything is read or parsed.
//   - The body is strict (the contract's `DesignReviewCompanyBodySchema`). A save from another revision is `CHANGE_STALE` (409) and writes nothing. The change and its audit event (`company.design_review_set`) commit in one step.
//   - Changes apply at once: there is no second-admin wait here (`approve` and `cancel` are refused in fixed words).
//   - A stored row that does not read is never shown as a value and never replaced: GET says `unreadable`, a save is refused.
//   - Refusals are fixed words; nothing a caller sent is echoed.
import { AgentXError, DesignReviewCompanyBodySchema, agentXError, errorBody, routeNotServed, type AuditSink, type DocumentStore, type OrgId, type OrgRole } from "@agentx/contracts";
import { can, standingOf } from "@preplabsai/rovara-code-api";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import { DESIGN_REVIEW_COMPANY_WORDS, readDesignReviewCompanyView, saveDesignReviewCompany, type DesignReviewCompanyView } from "../core/design-review/company-setting.js";

export const DESIGN_REVIEW_COMPANY_ROUTE = "/v1/app/org/design-review";

export interface HostedDesignReviewCompanyInput {
  request: BrokerRequest;
  /** The request's path without its query. */
  path: string;
  principal: { personId: string };
  companyId: OrgId;
  /** The caller's live role in that company, as membership read it for this request. */
  role: OrgRole;
  store: DocumentStore;
  audit: AuditSink;
  now: () => number;
}

/** Whether this method and path is the setting. */
export function isDesignReviewCompanyPath(path: string, method: string): boolean {
  return path === DESIGN_REVIEW_COMPANY_ROUTE && (method === "GET" || method === "POST");
}

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const errorAnswer = (error: AgentXError): BrokerResponse => json(error.statusCode, errorBody(error));

function bodyOf(request: BrokerRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", DESIGN_REVIEW_COMPANY_WORDS.invalid); }
}

const viewOf = (setting: DesignReviewCompanyView): Record<string, unknown> => ({ revision: setting.revision, allowed: setting.allowed, lock: setting.lock, unreadable: setting.unreadable });

/** One request on the setting's path (`isDesignReviewCompanyPath`), after the dev routes checked the company from membership. Always answers. */
export async function routeHostedDesignReviewCompany(input: HostedDesignReviewCompanyInput): Promise<BrokerResponse> {
  try {
    if (!isDesignReviewCompanyPath(input.path, input.request.method)) throw routeNotServed();
    // The live role first: nothing is read, parsed or written for anyone else.
    const standing = standingOf({ companyId: input.companyId, companyRole: input.role, scriptToken: null });
    if (!can(standing, "company.design_review", { companyId: input.companyId }).allowed) throw agentXError("FORBIDDEN", DESIGN_REVIEW_COMPANY_WORDS.notAllowed);
    if (input.request.method === "GET") return json(200, viewOf(await readOrRefuse(() => readDesignReviewCompanyView(input.store, input.companyId))));
    const parsed = DesignReviewCompanyBodySchema.safeParse(bodyOf(input.request));
    if (!parsed.success) throw agentXError("CONFIG_INVALID", DESIGN_REVIEW_COMPANY_WORDS.invalid);
    const body = parsed.data;
    if (body.action === "approve" || body.action === "cancel") throw agentXError("CONFIG_INVALID", DESIGN_REVIEW_COMPANY_WORDS.noApprovals);
    const saved = await readOrRefuse(() => saveDesignReviewCompany(
      { store: input.store, now: input.now, audit: input.audit },
      { orgId: input.companyId, by: input.principal.personId, basis: input.role === "owner" ? "company-owner" : "company-admin",
        change: body.action === "allow" ? { action: "allow", expectedRevision: body.expectedRevision, allowed: body.allowed } : { action: "save", expectedRevision: body.expectedRevision, lock: body.lock } },
    ));
    return json(200, { status: "applied", ...viewOf(saved) });
  } catch (error) {
    if (error instanceof AgentXError) return errorAnswer(error);
    return errorAnswer(agentXError("RUNTIME_UNAVAILABLE", DESIGN_REVIEW_COMPANY_WORDS.unavailable));
  }
}

/** A stale save, a refused lock and a row that does not read keep their own answers; every other failure is the one fixed 503. */
async function readOrRefuse<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    if (error instanceof AgentXError && (error.code === "CHANGE_STALE" || error.code === "CONFIG_INVALID")) throw error;
    throw agentXError("RUNTIME_UNAVAILABLE", DESIGN_REVIEW_COMPANY_WORDS.unavailable);
  }
}
