// The company's own limits, rules, AI choice and lessons switch on the hosted core (COMPANY-MOVE part A), served AS the signed-in person:
//
//   GET|PUT /v1/app/org/limits            the company's limits (one batch save, every change applies together or none)
//   GET|PUT /v1/app/org/rules             the company's rules
//   GET|PUT /v1/app/org/ai-source         the company's AI choice
//   GET|PUT /v1/app/org/learning-switch   the company's lessons switch
//
// Rules (the contract is packages/code-api/src/company-records.ts; the one writer of each record is named there):
//   - The company and the live role are the caller's MEMBERSHIP (the dev routes' `companyOf`), never a header, query, body or token claim. Reads and writes are for a live company owner or admin: `can(..., "company.records.*")`.
//   - A write is the Rovara web app's own client only: the route table's `webAppOnly` row, enforced where the caller is authenticated (aws/developer-routes.ts `authenticateCaller`), so this file does not re-check it.
//   - The limits, AI choice and lessons switch live in the model gateway (it enforces them): the audit record is written BEFORE the gateway is asked (eventId from `requestId`, so a retry adds none; `outcome: "requested"`:
//     whether it applied is the answer, and the row's `lastRequestId`). A refused audit write means nothing was changed. The rules are in this broker's own State table, saved in ONE transaction with their audit record.
//   - Refusals are fixed words: nothing a caller sent, no company id and no cause is echoed.
import { AgentXError, agentXError, errorBody, routeNotServed, type AuditEvent, type AuditSink, type OrgId, type OrgRole, type DocumentStore } from "@agentx/contracts";
import { COMPANY_RECORDS_WORDS, CompanyAiSourceSaveRequestSchema, CompanyLearningSwitchSaveRequestSchema, CompanyLimitsSaveRequestSchema, can, standingOf, type CompanyLimitChange } from "@preplabsai/rovara-code-api";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import { readCompanyRules, saveCompanyRules } from "../core/company-records/rules.js";
import type { CompanyRecordsGateway } from "./company-records-gateway.js";

const PREFIX = "/v1/app/org/";
const PATHS = new Set(["limits", "rules", "ai-source", "learning-switch"].map((name) => `${PREFIX}${name}`));

/** Whether this method and path is one of the company-records routes. */
export function isCompanyRecordsPath(path: string, method: string): boolean {
  return PATHS.has(path) && (method === "GET" || method === "PUT");
}

export interface CompanyRecordsRouteInput {
  request: BrokerRequest;
  path: string;
  principal: { personId: string };
  companyId: OrgId;
  /** The caller's role in this company as membership says NOW (read for this request by the dev routes). */
  role: OrgRole;
  store: DocumentStore;
  audit: AuditSink;
  now: () => number;
  /** The model gateway's records. Absent: the limits, AI choice and lessons switch are not reachable here (fixed words); the rules still work. */
  gateway: CompanyRecordsGateway | undefined;
}

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const errorAnswer = (error: AgentXError): BrokerResponse => json(error.statusCode, errorBody(error));

function bodyOf(request: BrokerRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", COMPANY_RECORDS_WORDS.invalid); }
}
function parsed<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } } }, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw agentXError("CONFIG_INVALID", `${issue?.path.map(String).join(".") || "request"}: ${issue?.message ?? COMPANY_RECORDS_WORDS.invalid}`);
}

/** The write routes: the body checked, the audit record written first, then the gateway asked. */
async function routeWrite(input: CompanyRecordsRouteInput, name: string, gateway: CompanyRecordsGateway): Promise<unknown> {
  const body = bodyOf(input.request);
  const by = input.principal.personId;
  const company = input.companyId;
  if (name === "limits") {
    const save = parsed(CompanyLimitsSaveRequestSchema, body);
    await requested(input, { action: "company.limits_set", requestId: save.requestId, details: { rows: save.rows.map(describe) } });
    const answer = await gateway.writeLimits(company, { by, requestId: save.requestId, rows: save.rows });
    return { rows: answer.limits, replayed: answer.outcome === "replayed" };
  }
  if (name === "ai-source") {
    const save = parsed(CompanyAiSourceSaveRequestSchema, body);
    await requested(input, { action: "company.ai_source_set", requestId: save.requestId, details: { expectedVersion: save.expectedVersion, source: save.source, fallback: save.fallback?.length ?? 0 } });
    return (await gateway.writeAi(company, { by, requestId: save.requestId, expectedVersion: save.expectedVersion, source: save.source, fallback: save.fallback })).ai;
  }
  const save = parsed(CompanyLearningSwitchSaveRequestSchema, body);
  await requested(input, { action: "company.learning_switch_set", requestId: save.requestId, details: { expectedVersion: save.expectedVersion, on: save.on } });
  return (await gateway.writeLearning(company, { by, requestId: save.requestId, expectedVersion: save.expectedVersion, on: save.on })).learning;
}

async function routeRead(name: string, gateway: CompanyRecordsGateway, company: OrgId): Promise<unknown> {
  const read = await gateway.read(company);
  if (name === "limits") return { rows: read.limits, unreadable: read.unreadable };
  return name === "ai-source" ? read.ai : read.learning;
}

/** One request on a company-records path, after the dev routes checked the company from membership. Always answers. */
export async function routeCompanyRecords(input: CompanyRecordsRouteInput): Promise<BrokerResponse> {
  try {
    const { companyId, request } = input;
    if (!isCompanyRecordsPath(input.path, request.method)) throw routeNotServed();
    const write = request.method === "PUT";
    const standing = standingOf({ companyId, companyRole: input.role, scriptToken: null });
    if (!can(standing, write ? "company.records.set" : "company.records.read", { companyId }).allowed) throw agentXError("FORBIDDEN", COMPANY_RECORDS_WORDS.notAllowed);
    const name = input.path.slice(PREFIX.length);
    if (name === "rules") return json(200, write ? await saveRules(input) : (await readCompanyRules(input.store, companyId)) ?? { version: 0, rules: [] });
    if (input.gateway === undefined) throw agentXError("RUNTIME_UNAVAILABLE", COMPANY_RECORDS_WORDS.unavailable);
    return json(200, write ? await routeWrite(input, name, input.gateway) : await routeRead(name, input.gateway, companyId));
  } catch (error) {
    if (error instanceof AgentXError) return errorAnswer(error);
    return errorAnswer(agentXError("RUNTIME_UNAVAILABLE", COMPANY_RECORDS_WORDS.unavailable));
  }
}

const describe = (row: CompanyLimitChange) => ({ scope: row.scope.kind, ...(row.scope.id === undefined ? {} : { id: row.scope.id }), period: row.period, expectedVersion: row.expectedVersion, ...(row.amountMicros === null ? { remove: true } : { amountMicros: row.amountMicros }) });

async function saveRules(input: CompanyRecordsRouteInput) {
  return saveCompanyRules({ store: input.store, now: input.now, audit: input.audit }, { orgId: input.companyId, by: input.principal.personId, basis: input.role === "owner" ? "company-owner" : "company-admin", body: bodyOf(input.request) });
}

/** The audit record, written before the gateway is asked. Its id comes from the request id, so a retry of the same save adds none. */
async function requested(input: CompanyRecordsRouteInput, what: { action: AuditEvent["action"]; requestId: string; details: Record<string, unknown> }): Promise<void> {
  await input.audit.record({
    eventId: `${what.action}:${input.companyId}:${what.requestId}`, companyId: input.companyId, at: new Date(input.now()).toISOString(), actor: { type: "person", id: input.principal.personId }, action: what.action,
    subject: { type: "company", id: input.companyId }, details: { basis: input.role === "owner" ? "company-owner" : "company-admin", requestId: what.requestId, outcome: "requested", ...what.details },
  });
}
