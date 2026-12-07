// The company's "Recognise people by their work email" setting on the hosted core (identity linking design 1207, section 8; PR C2), served AS the signed-in person:
//
//   GET /v1/app/org/identity-linking   { autoLinkByEmail, revision, changedBy?, changedAt? }: a live company owner or admin reads it (a company that never saved it reads ON at revision 0)
//   PUT /v1/app/org/identity-linking   { requestId, expectedRevision, autoLinkByEmail }: a live company owner or admin changes it; answers the view after the change
//
// Rules:
//   - The company and the live role are the caller's MEMBERSHIP (the dev routes' `companyOf`), never a header, query, body or token claim. A script token never reaches this route (the dev routes refuse it first).
//   - Reading and changing are for a live company owner or admin (`company.identity_linking`); every other role is refused 403 before anything is read or parsed.
//   - The body is strict. A save from another revision is `CHANGE_STALE` (409) and writes nothing. The change and its audit event (`company.identity_linking_set`) commit in one step.
//   - This setting only says whether NEW email links may be made. Nothing here links or unlinks anybody; turning it off leaves every existing link as it is.
//   - A stored row that does not read is never shown as a value and never replaced: fixed words, 503.
//   - Refusals are fixed words; nothing a caller sent is echoed.
import { AgentXError, agentXError, errorBody, routeNotServed, type AuditSink, type DocumentStore, type OrgId, type OrgRole } from "@agentx/contracts";
import { IDENTITY_LINKING_SETTING_WORDS, IdentityLinkingSettingSaveRequestSchema, can, standingOf, type IdentityLinkingSettingView } from "@preplabsai/rovara-code-api";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import { readIdentityLinkingSetting, saveIdentityLinkingSetting, type StoredIdentityLinkingSetting } from "../core/people/identity-linking-setting.js";

export const IDENTITY_LINKING_SETTING_PATH = "/v1/app/org/identity-linking";

export interface HostedIdentityLinkingSettingInput {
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
export function isIdentityLinkingSettingPath(path: string, method: string): boolean {
  return path === IDENTITY_LINKING_SETTING_PATH && (method === "GET" || method === "PUT");
}

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const errorAnswer = (error: AgentXError): BrokerResponse => json(error.statusCode, errorBody(error));

function bodyOf(request: BrokerRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", IDENTITY_LINKING_SETTING_WORDS.invalid); }
}

const viewOf = (setting: StoredIdentityLinkingSetting): IdentityLinkingSettingView => ({
  autoLinkByEmail: setting.autoLinkByEmail, revision: setting.revision,
  ...(setting.changedBy === undefined ? {} : { changedBy: setting.changedBy }), ...(setting.changedAt === undefined ? {} : { changedAt: setting.changedAt }),
});

/** One request on the setting's path (`isIdentityLinkingSettingPath`), after the dev routes checked the company from membership. Always answers. */
export async function routeHostedIdentityLinkingSetting(input: HostedIdentityLinkingSettingInput): Promise<BrokerResponse> {
  try {
    if (!isIdentityLinkingSettingPath(input.path, input.request.method)) throw routeNotServed();
    // The live role first: nothing is read, parsed or written for anyone else.
    const standing = standingOf({ companyId: input.companyId, companyRole: input.role, scriptToken: null });
    if (!can(standing, "company.identity_linking", { companyId: input.companyId }).allowed) throw agentXError("FORBIDDEN", IDENTITY_LINKING_SETTING_WORDS.notAllowed);
    if (input.request.method === "GET") return json(200, viewOf(await readOrRefuse(() => readIdentityLinkingSetting(input.store, input.companyId))));
    const parsed = IdentityLinkingSettingSaveRequestSchema.safeParse(bodyOf(input.request));
    if (!parsed.success) throw agentXError("CONFIG_INVALID", IDENTITY_LINKING_SETTING_WORDS.invalid);
    const saved = await readOrRefuse(() => saveIdentityLinkingSetting(
      { store: input.store, now: input.now, audit: input.audit },
      { orgId: input.companyId, by: input.principal.personId, basis: input.role === "owner" ? "company-owner" : "company-admin", request: parsed.data },
    ));
    return json(200, viewOf(saved));
  } catch (error) {
    if (error instanceof AgentXError) return errorAnswer(error);
    return errorAnswer(agentXError("RUNTIME_UNAVAILABLE", IDENTITY_LINKING_SETTING_WORDS.unavailable));
  }
}

/** A stale save keeps its own answer (409); every other failure is the one fixed 503. */
async function readOrRefuse<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    if (error instanceof AgentXError && error.code === "CHANGE_STALE") throw error;
    throw agentXError("RUNTIME_UNAVAILABLE", IDENTITY_LINKING_SETTING_WORDS.unavailable);
  }
}
