// The company's maximum autonomy on the hosted core ("What Rovara may do", Admin, then Settings), served AS the signed-in person:
//
//   GET /v1/app/org/agent-guardrails   { maxAutonomy, revision, canChange }: any live company member (owner, admin or member) reads the one setting (never the rest of the guardrails document)
//   PUT /v1/app/org/agent-guardrails   { requestId, expectedRevision, maxAutonomy }: a live company owner or admin changes it; answers the view after the change
//
// Rules:
//   - The company and the live role are the caller's MEMBERSHIP (the dev routes' `companyOf`), never a header, query, body or token claim. A script token never reaches this route (the dev routes refuse it first).
//   - A change is refused for every role but owner and admin (`company.guardrails.set`), whatever else is sent; the body is parsed after that, against the enum (`suggest`, `prepare`, `run`), strictly.
//   - Only `maxAutonomy` changes: every other field of the stored document stays as it was (`setMaxAutonomy`). The change and its audit entry (`company.guardrails_set`: who, their role, from, to, widened) commit in one step.
//   - A document that cannot be read is never replaced and never shown as a value: the read says so in fixed words (merge tracking treats it as `suggest`, so Rovara asks first).
//   - Refusals are fixed words; nothing a caller sent is echoed.
import { AgentXError, MaxAutonomySaveRequestSchema, agentXError, errorBody, routeNotServed, type AuditSink, type DocumentStore, type MaxAutonomyView, type OrgId, type OrgRole } from "@agentx/contracts";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import { readGuardrailsWithRevision, setMaxAutonomy } from "../core/agents/guardrails.js";
import { STANDING_COMPANY_ROLES } from "@preplabsai/rovara-code-api";
import { roleMay } from "../developer/role-may.js";

export const AGENT_GUARDRAILS_PATH = "/v1/app/org/agent-guardrails";
export const AGENT_GUARDRAILS_WORDS = {
  notAllowed: "Only a company owner or admin can change what Rovara may do.",
  notMember: "Only a member of the company can see what Rovara may do.",
  invalid: "That is not a level Rovara offers. Choose Suggest only, Prepare or Run.",
  unreadable: "Rovara couldn't read what it may do on its own just now, so it asks first. Nothing was changed. Try again in a moment.",
  stale: "This changed since you opened it. Reload it and try again.",
} as const;

export interface HostedAgentGuardrailsInput {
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

/** Whether this method and path is the maximum-autonomy setting. */
export function isAgentGuardrailsPath(path: string, method: string): boolean {
  return path === AGENT_GUARDRAILS_PATH && (method === "GET" || method === "PUT");
}

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const errorAnswer = (error: AgentXError): BrokerResponse => json(error.statusCode, errorBody(error));

function bodyOf(request: BrokerRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", AGENT_GUARDRAILS_WORDS.invalid); }
}

/** The current setting as the caller sees it. A document that cannot be read is a fixed 503, never the default. */
async function view(input: HostedAgentGuardrailsInput): Promise<MaxAutonomyView> {
  try {
    const { guardrails, revision } = await readGuardrailsWithRevision({ store: input.store, now: input.now }, input.companyId);
    return { maxAutonomy: guardrails.maxAutonomy, revision, canChange: roleMay(input.role, "company.guardrails.set") };
  } catch { throw agentXError("RUNTIME_UNAVAILABLE", AGENT_GUARDRAILS_WORDS.unreadable); }
}

/** One request on the setting's path (`isAgentGuardrailsPath`), after the dev routes checked the company from membership. Always answers. */
export async function routeHostedAgentGuardrails(input: HostedAgentGuardrailsInput): Promise<BrokerResponse> {
  try {
    if (!isAgentGuardrailsPath(input.path, input.request.method)) throw routeNotServed();
    if (input.request.method === "GET") {
      if (!(STANDING_COMPANY_ROLES as readonly unknown[]).includes(input.role)) throw agentXError("FORBIDDEN", AGENT_GUARDRAILS_WORDS.notMember);
      return json(200, await view(input));
    }
    // The live role first: nothing is parsed or read for anyone else.
    if (!roleMay(input.role, "company.guardrails.set")) throw agentXError("FORBIDDEN", AGENT_GUARDRAILS_WORDS.notAllowed);
    const parsed = MaxAutonomySaveRequestSchema.safeParse(bodyOf(input.request));
    if (!parsed.success) throw agentXError("CONFIG_INVALID", AGENT_GUARDRAILS_WORDS.invalid);
    try {
      await setMaxAutonomy({ store: input.store, now: input.now }, input.audit, { orgId: input.companyId, by: input.principal.personId, basis: input.role === "owner" ? "company-owner" : "company-admin", ...parsed.data });
    } catch (error) {
      if (error instanceof AgentXError && error.code === "CHANGE_STALE") throw agentXError("CHANGE_STALE", AGENT_GUARDRAILS_WORDS.stale);
      throw agentXError("RUNTIME_UNAVAILABLE", AGENT_GUARDRAILS_WORDS.unreadable);
    }
    return json(200, await view(input));
  } catch (error) {
    if (error instanceof AgentXError) return errorAnswer(error);
    return errorAnswer(agentXError("RUNTIME_UNAVAILABLE", AGENT_GUARDRAILS_WORDS.unreadable));
  }
}
