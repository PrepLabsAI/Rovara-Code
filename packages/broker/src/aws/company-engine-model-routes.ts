// Guided onboarding PR 14 (DEC 254n item 1): the company's own engine model on the deployed developer API (contracts company-engine-model.ts; core-host/company-engine-model.ts reads it).
//
//   GET /v1/dev/company/engine-model   any member of the company     -> { model, source, offered, preselect, displayNames }
//   PUT /v1/dev/company/engine-model   owner or admin of the company  { model: <id> | null } -> the same view (null clears it: the install default applies again)
//
// Rules:
//   - The company and role are the caller's LIVE membership (sign-in table), read at every call; never a body, query, header or token claim. Full access only (the route table's row).
//   - A model is accepted only when the model gateway offers it to THIS company now (its live list, read with a service token naming the company). The gateway stays the authority:
//     Code holds no list. A list that cannot be read changes nothing and says so in fixed words (never a guess).
//   - The setting is written under the company's own key (ORG#<company>#SETTINGS / ENGINE_MODEL) in one transaction with an audit row naming the person, plus a company log line.
//   - Every refusal is fixed words: no model id, company id or cause is echoed.
import { change, companyEventStep } from "../events/company-events.js";

import { GetCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { z } from "zod";
import { routeNotServed, CompanyEngineModelBodySchema, agentXError, companyLog, OrgIdSchema, orgSettingsKey, type CompanyEngineModelView } from "@agentx/contracts";
import { retiredModelWords } from "@preplabsai/rovara-gateway-client/retired-models";
import { Membership, membershipKey } from "./company-check.js";
import type { DeveloperCaller } from "./developer-routes.js";
import type { AdaptedHttpRequest } from "./lambda.js";
import { COMPANY_ENGINE_MODEL_ENTITY, companyEngineModelKey, displayNamesOf, offeredEngineModelList, readCompanyEngineModel, type EngineModelOfferedReader, type OfferedEngineModelList } from "../core-host/company-engine-model.js";
import { roleMay } from "../developer/role-may.js";

export const COMPANY_ENGINE_MODEL_PATH = "/v1/dev/company/engine-model";
export const ENGINE_MODEL_ADMIN_ONLY = "Only a company owner or admin can change the company's AI model.";
export const ENGINE_MODEL_BODY_INVALID = "Send the model to use, as { \"model\": \"<model id>\" }, or { \"model\": null } to use this Rovara's default.";
export const ENGINE_MODEL_NOT_OFFERED_TO_COMPANY = "That model isn't offered to this company now. Pick one from the list.";
export const ENGINE_MODEL_LIST_UNAVAILABLE = "The AI models this company can use could not be read just now; nothing was changed. Try again in a moment.";
export const ENGINE_MODEL_SETTING_UNAVAILABLE = "The company's AI model setting could not be read or saved just now; try again.";
const SIGN_IN_AGAIN = "your Rovara sign-in has ended; run agentx login <url> again";

export interface CompanyEngineModelWiring {
  /** The models the gateway offers one company now (`adminOfferedModelsFromEnvironment`); checked against the contract here. */
  offered: EngineModelOfferedReader;
  /** The install's default model (ROVARA_CORE_AGENT_MODEL), undefined where the install has none. */
  installModel: () => string | undefined;
  /** The broker's log sink; every line goes through companyLog. Event names and ids only. */
  log: (entry: Record<string, unknown>) => void;
}

export interface CompanyEngineModelContext {
  documentClient: { send(command: unknown): Promise<unknown> };
  /** The State table (the setting and its audit). */
  tableName: string;
  /** The sign-in table (memberships). */
  signInTableName: string;
  now: () => number;
  wiring: CompanyEngineModelWiring;
}

/** Whether this module answers the path (the dispatcher sends it here before anything is read). */
export function isCompanyEngineModelPath(path: string): boolean {
  return path === COMPANY_ENGINE_MODEL_PATH;
}

/** The caller's live membership in `companyId`, or the sign-in refusal. */
async function liveMembership(ctx: CompanyEngineModelContext, caller: DeveloperCaller, companyId: string): Promise<z.infer<typeof Membership>> {
  try {
    const response = await ctx.documentClient.send(new GetCommand({ TableName: ctx.signInTableName, Key: membershipKey(caller.developerId), ConsistentRead: true })) as { Item?: unknown };
    const member = Membership.parse(response.Item);
    if (member.personId !== caller.developerId || member.companyId !== companyId || member.revokedAt !== undefined || !OrgIdSchema.safeParse(companyId).success) throw new Error("membership");
    return member;
  } catch { throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN); }
}

function bodyOf(request: AdaptedHttpRequest): unknown {
  if (request.body === undefined || request.body === "") return undefined;
  try { return JSON.parse(request.body) as unknown; } catch { return undefined; }
}

const viewOf = (own: string | undefined, install: string | undefined, list: OfferedEngineModelList): CompanyEngineModelView => {
  const offered = list.ids;
  // A company that chose none runs on the install default when its sources offer it, else on the best offered model (the gateway's first: it lists the model it prefers first); the same rule the start and each step follow.
  const replaced = own === undefined && install !== undefined && !offered.includes(install);
  const model = own ?? (replaced ? offered[0]! : install) ?? null;
  const preselect = model !== null && offered.includes(model) ? model : offered[0]!;
  // A saved model its maker has retired and the gateway no longer offers: say what happened and what to switch to (never a bare "not offered").
  const note = own !== undefined && !offered.includes(own) ? retiredModelWords(own, Date.now()) : undefined;
  return { model, source: own === undefined ? "install" : "company", ...(replaced ? { defaultNotOffered: install } : {}), ...(note === undefined ? {} : { modelNote: note }), offered, preselect, displayNames: displayNamesOf([model, replaced ? install : undefined, ...offered, preselect], list.names) };
};

export async function routeCompanyEngineModel(ctx: CompanyEngineModelContext, caller: DeveloperCaller, companyId: string, request: AdaptedHttpRequest): Promise<unknown> {
  if (request.method !== "GET" && request.method !== "PUT") throw routeNotServed("not found");
  const member = await liveMembership(ctx, caller, companyId);
  const company = member.companyId;
  const reader = { get: async (key: { pk: string; sk: string }) => (await ctx.documentClient.send(new GetCommand({ TableName: ctx.tableName, Key: key, ConsistentRead: true })) as { Item?: Record<string, unknown> }).Item };
  const readOwn = async (): Promise<string | undefined> => {
    try { return await readCompanyEngineModel(reader, company); } catch { throw agentXError("RUNTIME_UNAVAILABLE", ENGINE_MODEL_SETTING_UNAVAILABLE); }
  };
  const readOffered = async (): Promise<OfferedEngineModelList> => {
    try { return await offeredEngineModelList(ctx.wiring.offered, company); } catch { throw agentXError("RUNTIME_UNAVAILABLE", ENGINE_MODEL_LIST_UNAVAILABLE); }
  };
  const installModel = (): string | undefined => {
    try { return ctx.wiring.installModel(); } catch { return undefined; }
  };

  if (request.method === "GET") {
    const own = await readOwn();
    return viewOf(own, installModel(), await readOffered());
  }

  // PUT: the live role first (nobody learns more than "owner or admin"), then the body, then the gateway's live list for this company.
  if (!roleMay(member.role, "company.model")) throw agentXError("FORBIDDEN", ENGINE_MODEL_ADMIN_ONLY);
  const parsed = CompanyEngineModelBodySchema.safeParse(bodyOf(request));
  if (!parsed.success) throw agentXError("CONFIG_INVALID", ENGINE_MODEL_BODY_INVALID);
  const chosen = parsed.data.model;
  const previous = await readOwn();
  const list = await readOffered();
  if (chosen !== null && !list.ids.includes(chosen)) throw agentXError("CONFIG_INVALID", ENGINE_MODEL_NOT_OFFERED_TO_COMPANY);

  const at = new Date(ctx.now()).toISOString();
  const key = companyEngineModelKey(company);
  // The audit event of the change (an outbox row in this table, in this same transaction): the model before and after, and who.
  const audit = companyEventStep(ctx.tableName, { action: chosen === null ? "company.engine_model_cleared" : "company.engine_model_set", company, at, actor: caller.developerId, changes: change("model", chosen, previous ?? null) });
  const setting = chosen === null
    ? { Delete: { TableName: ctx.tableName, Key: key } }
    : { Put: { TableName: ctx.tableName, Item: { ...key, entityType: COMPANY_ENGINE_MODEL_ENTITY, orgId: company, version: 1, model: chosen, updatedAt: at, updatedBy: caller.developerId } } };
  try {
    await ctx.documentClient.send(new TransactWriteCommand({ TransactItems: [setting, audit] }));
  } catch { throw agentXError("RUNTIME_UNAVAILABLE", ENGINE_MODEL_SETTING_UNAVAILABLE); }
  // The per-step model choice (DEC 243c) keeps a short-lived validation on the company's policy row whose default model was this setting; drop it so no step runs on the previous
  // model for its remaining lifetime (the broker writes a fresh one before its next dispatch). Only an existing row is touched; a failure leaves it to expire (at most 60 s), and is logged.
  try {
    await ctx.documentClient.send(new UpdateCommand({ TableName: ctx.tableName, Key: orgSettingsKey(company, "MODEL_SELECTION_POLICY"), UpdateExpression: "REMOVE agentModelValidation",
      ConditionExpression: "attribute_exists(pk) AND orgId = :company", ExpressionAttributeValues: { ":company": company } }));
  } catch (error) {
    if (!(error instanceof Error && error.name === "ConditionalCheckFailedException")) companyLog(company, ctx.wiring.log)({ event: "company.engine_model_validation_not_cleared" });
  }
  companyLog(company, ctx.wiring.log)({ event: chosen === null ? "company.engine_model_cleared" : "company.engine_model_set", actor: caller.developerId });
  return viewOf(chosen ?? undefined, installModel(), list);
}
