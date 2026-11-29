// The company's agent model choice on the deployed API (DEC 243c, DEC 236j): `GET /v1/app/agent-models` and `POST /v1/app/agent-models`, mounted by the engine host's dev routes (dev-routes.ts).
//
//   GET   any member of the company: the per-step model setting (`ModelSelectionState`) and every model the gateway offers the company now (the picker's whole list).
//   POST  the company's change (`ModelSelectionBody`): only by
//         an owner or an administrator of the company (the live role from membership, never a claim). The model must be on the gateway's list now; a less-safe change needs the company's approval rule.
//
// The company is the caller's membership (the dev routes read it); the rule, the list and the setting are that company's own. Every refusal is a fixed sentence: no company id or cause is echoed (a refused model is named only back to the caller who named it).
import { routeNotServed, agentXError, type AuditSink, type OrgRole, type Principal } from "@agentx/contracts";
import type { BrokerResponse } from "../handler.js";
import { OfferedModelsUnavailable, OFFERED_MODELS_UNAVAILABLE, type AgentModelChoice } from "./gateway-model-selection.js";
import { roleMay } from "../developer/role-may.js";

export const AGENT_MODELS_PATH = "/v1/app/agent-models";
export const AGENT_MODEL_CHANGE_NOT_ALLOWED = "Only an owner or an administrator of the company can change the model its agents use.";
const BODY_INVALID = "That is not a change the model setting offers.";

export interface AgentModelRequest {
  method: string;
  body: string | undefined;
  principal: Principal;
  role: OrgRole;
  choice: AgentModelChoice;
  /** The audit sink for this caller (the wiring's `auditFor`), or the company's own. */
  audit: AuditSink | undefined;
}

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });

function bodyOf(raw: string | undefined): unknown {
  if (raw === undefined || raw === "") throw agentXError("CONFIG_INVALID", BODY_INVALID);
  try { return JSON.parse(raw) as unknown; } catch { throw agentXError("CONFIG_INVALID", BODY_INVALID); }
}

export async function agentModelRoute(request: AgentModelRequest): Promise<BrokerResponse> {
  if (request.method === "GET") {
    try {
      const service = request.choice.service();
      const [state, offered] = await Promise.all([service.state(), request.choice.offered()]);
      return json(200, { state, offered: { version: 1, models: offered } });
    } catch (error) {
      if (error instanceof OfferedModelsUnavailable) throw agentXError("RUNTIME_UNAVAILABLE", OFFERED_MODELS_UNAVAILABLE, { reason: "models_unavailable" });
      throw agentXError("RUNTIME_UNAVAILABLE", "The model setting could not be read just now.");
    }
  }
  if (request.method !== "POST") throw routeNotServed();
  // The live role first, then the body (DEC 254zzz73: no step-up).
  if (!roleMay(request.role, "company.agent_model")) throw agentXError("FORBIDDEN", AGENT_MODEL_CHANGE_NOT_ALLOWED, { reason: "not_admin" });
  // The rule checks the body itself (a body that is not a change is refused in these same words).
  const body = bodyOf(request.body);
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to drop them
  const { authTime: _ignored, methods: _alsoIgnored, ...person } = request.principal;
  const principal: Principal = person;
  // `fresh` is the laptop page's own rule (a page opened in the last few minutes); a deployed install has no such page, so the signed-in caller counts.
  const result = await request.choice.service(request.audit).apply(principal, body, { fresh: true });
  if (result.ok) return json(200, { ok: true, revision: result.revision, lessSafe: result.lessSafe });
  throw refusalOf(result);
}

type Refused = Extract<Awaited<ReturnType<ReturnType<AgentModelRequest["choice"]["service"]>["apply"]>>, { ok: false }>;
/** The change's refusal as the API's own error: the code and words as ever, plus the reason that tells the causes apart. */
function refusalOf(result: Refused) {
  switch (result.code) {
    case "reauth_required": return agentXError("REAUTH_REQUIRED", result.words);
    case "stale": return agentXError("CHANGE_STALE", result.words);
    case "second_person_required": return agentXError("FORBIDDEN", result.words, { reason: "second_person_required" });
    case "approval_unavailable": case "settings_unreadable": return agentXError("RUNTIME_UNAVAILABLE", result.words);
    case "same_model": return agentXError("CONFIG_INVALID", result.words, { reason: "same_model" });
    // No reason when the model is on the list but cannot be priced.
    case "model_unavailable": return agentXError("CONFIG_INVALID", result.words, modelReason(result.cause));
    default: return agentXError("CONFIG_INVALID", result.words);
  }
}
const modelReason = (cause: Refused["cause"]): { reason?: "models_unavailable" | "model_not_offered" } => (cause === undefined ? {} : { reason: cause === "list_unreadable" ? "models_unavailable" : "model_not_offered" });
