// The company's agent model choice on the deployed API (DEC 243c, DEC 236j): `GET /v1/app/agent-models` and `POST /v1/app/agent-models`, mounted by the engine host's dev routes (dev-routes.ts).
//
//   GET   any member of the company: the per-step model setting (`ModelSelectionState`) and every model the gateway offers the company now (the picker's whole list).
//   POST  the company's change (`ModelSelectionBody`): only by
//         an owner or an administrator of the company (the live role from membership, never a claim). The model must be on the gateway's list now; a less-safe change needs the company's approval rule.
//
// The company record's own two routes (model system slice 3), on the dev/company family:
//   GET /v1/dev/company/model-policy                                              any member: the record as it reads now (`ModelPolicyCurrent`; before the first Save, what that Save's migration would write). Changes nothing
//   GET /v1/dev/company/model-policy/preview?draft=<url-encoded ModelPolicyDraft>   any member: the record before and after the draft and each change in fixed words (changes nothing)
//   PUT /v1/dev/company/model-policy  <ModelPolicyDraft>                          owner or admin (the same rule as the engine-model PUT): the Save, against the revision the draft names, audited with before and after.
//        The draft is a MERGE: a job it does not name keeps its pin (kept-from-before pins included), `null` is the explicit "Let Rovara pick", and no `rules` keeps the rules.
//        An accept of a model Rovara has not rated for a checking job needs an OWNER (the live role), whatever the admin's other rights.
// The preview's answer is `{ preview, lessSafe, setup? }`: `setup` (additive) is the setup of the record AFTER the draft, with the proposal made from what the draft's "Use AI from" leaves on.
//
// The company is the caller's membership (the dev routes read it); the rule, the list and the setting are that company's own. Every refusal is a fixed sentence: no company id or cause is echoed (a refused model is named only back to the caller who named it).
import { routeNotServed, agentXError, setupViewOf, type AuditSink, type ModelPolicyPreview, type ModelSetupView, type OrgRole, type Principal } from "@agentx/contracts";
import type { BrokerResponse } from "../handler.js";
import { OfferedModelsUnavailable, OFFERED_MODELS_UNAVAILABLE, type AgentModelChoice } from "./gateway-model-selection.js";
import { roleMay } from "../developer/role-may.js";
import type { PreviewResult, RecordResult, SaveResult } from "../core/model-selection/service.js";
import { setupViewWith } from "./setup-view.js";

export const AGENT_MODELS_PATH = "/v1/app/agent-models";
export const MODEL_POLICY_PATH = "/v1/dev/company/model-policy";
export const MODEL_POLICY_PREVIEW_PATH = "/v1/dev/company/model-policy/preview";
export const MODEL_POLICY_NOT_ALLOWED = "Only an owner or an administrator of the company can change the model rules and pins.";
/** The draft rides on the query of a GET (a few hundred bytes: seven pins and four rules); a longer one is not a draft. */
const DRAFT_QUERY_MAX = 16_384;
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
  /** The raw query string of the request (the preview reads its `draft`; the page's read reads an optional `project`). */
  query?: string | undefined;
  /** The clock, for the retirement banner. Absent: the real one. */
  now?: (() => number) | undefined;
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
      // The setup (additive, inside `state`): Rovara's proposal for the two models, the retirement banner and the pattern cards with their prices. A failure of the extras leaves the setup as the record holds it.
      const project = new URLSearchParams(request.query ?? "").get("project") ?? undefined;
      // The proposal is made from what the company's "Use AI from" choice leaves on (its rules, as saved).
      const rules = await service.record().then((record) => (record.ok ? record.current.rules : undefined)).catch(() => undefined);
      const setup = await setupViewWith({ state, offered, nowMs: (request.now ?? Date.now)(), priceSetup: request.choice.priceSetup, project, rules }).catch(() => state.setup);
      return json(200, { state: setup === undefined ? state : { ...state, setup }, offered: await offeredPage(request.choice, offered) });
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

/** The offered list as the page answers it: the whole flat list and, from a gateway that says which source offers which model (additive; the same read as the list, so every grouped name is a listed one), `sources`. A failure to read the groups leaves the flat list as it always was. */
async function offeredPage(choice: AgentModelChoice, models: Awaited<ReturnType<AgentModelChoice["offered"]>>) {
  const sources = await choice.offeredGroups?.().catch(() => undefined);
  return { version: 1, models, ...(sources === undefined ? {} : { sources }) };
}

/** The person as the service reads them: their roles are the LIVE membership role (never the principal's own claim), because an accept of an unrated blocker is decided by whether this person is an owner. */
function principalOf(request: AgentModelRequest): Principal {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to drop them
  const { authTime: _ignored, methods: _alsoIgnored, ...person } = request.principal;
  return { ...person, roles: [request.role] };
}

function draftOf(query: string | undefined): unknown {
  const raw = new URLSearchParams(query ?? "").get("draft");
  if (raw === null || raw.length === 0 || raw.length > DRAFT_QUERY_MAX) throw agentXError("CONFIG_INVALID", BODY_INVALID);
  try { return JSON.parse(raw) as unknown; } catch { throw agentXError("CONFIG_INVALID", BODY_INVALID); }
}

/** The setup of the record AFTER a draft: its pattern and two models, the proposal and the marks of the draft's "Use AI from" choice, and the pattern cards priced as the page's read prices them. */
async function draftSetupView(request: AgentModelRequest, preview: ModelPolicyPreview, project: string | undefined): Promise<ModelSetupView | undefined> {
  const after = preview.after;
  const offered = await request.choice.offered();
  const hasPersonPins = Object.values(after.pins).some((pin) => pin !== undefined && pin.keptFromBefore !== true);
  return setupViewWith({ state: { setup: setupViewOf(after.setup, hasPersonPins) }, offered, nowMs: (request.now ?? Date.now)(), priceSetup: request.choice.priceSetup, project, rules: after.rules });
}

/**
 * The preview answer: `{ preview, lessSafe, setup? }`. `setup` is additive: the setup the DRAFT would leave, drawn the way the page's read draws it (a fresh proposal from what the draft's "Use AI from" leaves on, "Was X" for a replaced
 * slot model, the slot models the draft turns off), with the pattern prices for the draft's own two models (else for that fresh proposal). A failure of the extras leaves the answer as it always was.
 */
async function previewRoute(request: AgentModelRequest, service: ReturnType<AgentModelRequest["choice"]["service"]>): Promise<BrokerResponse> {
  const result: PreviewResult = await service.preview(draftOf(request.query), principalOf(request));
  if (!result.ok) throw refusalOf(result);
  const setup = await draftSetupView(request, result.preview, new URLSearchParams(request.query ?? "").get("project") ?? undefined).catch(() => undefined);
  return json(200, { preview: result.preview, lessSafe: result.lessSafe, ...(setup === undefined ? {} : { setup }) });
}

/** `GET .../model-policy` and `GET .../model-policy/preview` (any member; neither writes) and `PUT .../model-policy` (owner or admin). The service plans Preview and Save the same way, so what Preview shows is what Save writes. */
export async function modelPolicyRoute(request: AgentModelRequest, which: "record" | "preview" | "save"): Promise<BrokerResponse> {
  let service;
  try { service = request.choice.service(request.audit); } catch { throw agentXError("RUNTIME_UNAVAILABLE", "The model setting could not be read just now."); }
  if (which === "record") {
    if (request.method !== "GET") throw routeNotServed();
    const result: RecordResult = await service.record();
    if (!result.ok) throw refusalOf(result);
    return json(200, { record: result.current });
  }
  if (which === "preview") {
    if (request.method !== "GET") throw routeNotServed();
    return previewRoute(request, service);
  }
  if (request.method !== "PUT") throw routeNotServed();
  // The live role first, then the body: nobody learns more than "owner or admin".
  if (!roleMay(request.role, "company.model")) throw agentXError("FORBIDDEN", MODEL_POLICY_NOT_ALLOWED, { reason: "not_admin" });
  const result: SaveResult = await service.save(principalOf(request), bodyOf(request.body), { fresh: true });
  if (!result.ok) throw refusalOf(result);
  return json(200, { ok: true, revision: result.revision, lessSafe: result.lessSafe, changes: result.changes });
}

type Refused = Extract<Awaited<ReturnType<ReturnType<AgentModelRequest["choice"]["service"]>["apply"]>>, { ok: false }>;
/** The change's refusal as the API's own error: the code and words as ever, plus the reason that tells the causes apart. */
function refusalOf(result: Refused) {
  switch (result.code) {
    case "reauth_required": return agentXError("REAUTH_REQUIRED", result.words);
    case "stale": return agentXError("CHANGE_STALE", result.words);
    case "second_person_required": return agentXError("FORBIDDEN", result.words, { reason: "second_person_required" });
    case "approval_unavailable": case "settings_unreadable": return agentXError("RUNTIME_UNAVAILABLE", result.words);
    case "accept_needs_owner": return agentXError("FORBIDDEN", result.words, { reason: "owner_only" });
    // No reason when the model is on the list but cannot be priced.
    case "model_unavailable": return agentXError("CONFIG_INVALID", result.words, modelReason(result.cause));
    default: return agentXError("CONFIG_INVALID", result.words);
  }
}
const modelReason = (cause: Refused["cause"]): { reason?: "models_unavailable" | "model_not_offered" } => (cause === undefined ? {} : { reason: cause === "list_unreadable" ? "models_unavailable" : "model_not_offered" });
