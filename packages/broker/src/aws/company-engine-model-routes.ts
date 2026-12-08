// The company's engine model on the deployed developer API: an ADAPTER over the company record (model system slice 3, "one company record"), kept so the prod web (v0.13.109) and the CLI keep working unchanged.
//
//   GET /v1/dev/company/engine-model   any member of the company     -> { model, source, offered, preselect, displayNames }
//   PUT /v1/dev/company/engine-model   owner or admin of the company  { model: <id> | null } -> the same view (null clears it: the install default applies again)
//
// DEPRECATED, with the Cloud follow-up: the web model dialog moves to the record's preview and save (`core/model-selection/service.ts`); then this route, `contracts/src/company-engine-model.ts` and `core-host/company-engine-model.ts`
// are deleted. Until then there is ONE source of truth: this adapter reads and writes the company record (`MODEL_SELECTION_POLICY`, version 2) and nothing else. The old `ENGINE_MODEL` row is read once, by the record's migration,
// and deleted by the write that folds it into pins (`policy-store.ts`).
//   The engine model is the pin of the build job a person made; setting it pins the steps the engine model stood for (`ENGINE_STAGES`) that were not set on their own, clearing it lets Rovara pick for them again.
//
// Rules:
//   - The company and role are the caller's LIVE membership (sign-in table), read at every call; never a body, query, header or token claim. Full access only (the route table's row).
//   - A model is accepted only when the model gateway offers it to THIS company now (its live list, read with a service token naming the company). The gateway stays the authority:
//     Code holds no list. A list that cannot be read changes nothing and says so in fixed words (never a guess).
//   - The record is written in one transaction with an audit row (`model.policy.changed`, before and after) naming the person, plus a company log line.
//   - Every refusal is fixed words: no model id, company id or cause is echoed.
import { change, companyEventStep } from "../events/company-events.js";

import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { z } from "zod";
import { routeNotServed, CompanyEngineModelBodySchema, agentModelIdentity, agentModelName, agentXError, companyLog, legacyEngineModelKey, OrgIdSchema, type CompanyEngineModelView, type ModelPins, type OrgId } from "@agentx/contracts";
import { Membership, membershipKey } from "./company-check.js";
import type { DeveloperCaller } from "./developer-routes.js";
import type { AdaptedHttpRequest } from "./lambda.js";
import { displayNamesOf, engineModelOf, engineModelPins, offeredEngineModelList, retiredWordsFor, type EngineModelOfferedReader, type OfferedEngineModelList } from "../core-host/company-engine-model.js";
import { installDefaultJobs, migrateRecord } from "../core/model-selection/migration.js";
import { policyRow, readModelSelectionPolicy, type ModelSelectionPolicy } from "../core/model-selection/policy-store.js";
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
  const note = own !== undefined && !offered.includes(own) ? retiredWordsFor(list, own) : undefined;
  return { model, source: own === undefined ? "install" : "company", ...(replaced ? { defaultNotOffered: install } : {}), ...(note === undefined ? {} : { modelNote: note }), offered, preselect, displayNames: displayNamesOf([model, replaced ? install : undefined, ...offered, preselect], list.names) };
};

/** The jobs that run today on the default, as the hosted core runs an unpinned job: on the company's route (its engine model, else the install's when offered, else the best offered), the model the view shows. */
function todayDefaultJobs(pins: ModelPins, own: string | undefined, install: string | undefined, list: OfferedEngineModelList): ReturnType<typeof installDefaultJobs> {
  const today = viewOf(own, install, list).model;
  return installDefaultJobs({ pins, today: today === null ? undefined : agentModelIdentity(today), callable: (model) => { const name = agentModelName(model); return name !== undefined && list.ids.includes(name); } });
}

/** The old engine-model row's delete, only as it was read: its `updatedAt` unchanged, or (a row written without one) still without one; else the whole write is refused and nothing moves. */
function legacyDelete(tableName: string, company: OrgId, stamp: unknown): unknown {
  const condition = stamp === undefined ? { ConditionExpression: "attribute_not_exists(updatedAt)" } : { ConditionExpression: "updatedAt = :legacy", ExpressionAttributeValues: { ":legacy": stamp } };
  return { Delete: { TableName: tableName, Key: legacyEngineModelKey(company), ...condition } };
}

export async function routeCompanyEngineModel(ctx: CompanyEngineModelContext, caller: DeveloperCaller, companyId: string, request: AdaptedHttpRequest): Promise<unknown> {
  if (request.method !== "GET" && request.method !== "PUT") throw routeNotServed("not found");
  const member = await liveMembership(ctx, caller, companyId);
  const company = member.companyId;
  const reader = { get: async (key: { pk: string; sk: string }) => (await ctx.documentClient.send(new GetCommand({ TableName: ctx.tableName, Key: key, ConsistentRead: true })) as { Item?: Record<string, unknown> }).Item };
  const readRecord = async (): Promise<ModelSelectionPolicy> => {
    try { return await readModelSelectionPolicy(reader as never, company); } catch { throw agentXError("RUNTIME_UNAVAILABLE", ENGINE_MODEL_SETTING_UNAVAILABLE); }
  };
  const readOffered = async (): Promise<OfferedEngineModelList> => {
    try { return await offeredEngineModelList(ctx.wiring.offered, company); } catch { throw agentXError("RUNTIME_UNAVAILABLE", ENGINE_MODEL_LIST_UNAVAILABLE); }
  };
  const installModel = (): string | undefined => {
    try { return ctx.wiring.installModel(); } catch { return undefined; }
  };

  if (request.method === "GET") {
    const record = await readRecord();
    return viewOf(engineModelOf(record.pins), installModel(), await readOffered());
  }

  // PUT: the live role first (nobody learns more than "owner or admin"), then the body, then the gateway's live list for this company.
  if (!roleMay(member.role, "company.model")) throw agentXError("FORBIDDEN", ENGINE_MODEL_ADMIN_ONLY);
  const parsed = CompanyEngineModelBodySchema.safeParse(bodyOf(request));
  if (!parsed.success) throw agentXError("CONFIG_INVALID", ENGINE_MODEL_BODY_INVALID);
  const chosen = parsed.data.model;
  const record = await readRecord();
  const previous = engineModelOf(record.pins);
  const list = await readOffered();
  if (chosen !== null && !list.ids.includes(chosen)) throw agentXError("CONFIG_INVALID", ENGINE_MODEL_NOT_OFFERED_TO_COMPANY);

  const at = new Date(ctx.now()).toISOString();
  // Nothing to change (the pins already say it): the answer is the view, and nothing is written or audited (the migration waits for the first change).
  if (engineModelPins(record.pins, chosen, caller.developerId, at) === undefined) return viewOf(previous, installModel(), list);
  // The first write of version 2 is the SAME migration of design 2.4 the Save runs (`migration.ts`): every job this change does not set, that runs today on the default, becomes a pin kept from before on the model it runs
  // on now; the rules start with an own-key (or not known) company on "never". Then the engine-model change is made on top. A record already at version 2 keeps its own rules and pins.
  const migrated = record.stored === "v2" ? { rules: record.rules, pins: record.pins } : migrateRecord(record, { installDefault: todayDefaultJobs(record.pins, previous, installModel(), list), onOwnKey: list.onOwnKey }, at);
  const rules = migrated.rules;
  const pins = engineModelPins(migrated.pins, chosen, caller.developerId, at) ?? migrated.pins;
  // The row is rebuilt whole, so the company's saved model setup (two models and a pattern) is carried across: this old route changes the engine model pins and never the setup.
  const row = policyRow({ orgId: company, revision: record.revision + 1, rules, pins, setup: record.setup, by: caller.developerId, at });
  // The audit event of the change (an outbox row in this table, in this same transaction): the model before and after, and who.
  const audit = companyEventStep(ctx.tableName, { action: "model.policy.changed", company, at, actor: caller.developerId, changes: change("model", chosen, previous ?? null) });
  const guard = record.revision === 0
    ? { ConditionExpression: "attribute_not_exists(pk) OR #revision = :seen", ExpressionAttributeNames: { "#revision": "revision" }, ExpressionAttributeValues: { ":seen": 0 } }
    : { ConditionExpression: "#revision = :seen", ExpressionAttributeNames: { "#revision": "revision" }, ExpressionAttributeValues: { ":seen": record.revision } };
  const items: unknown[] = [{ Put: { TableName: ctx.tableName, Item: row, ...guard } }, audit];
  // The old engine-model row is folded into the pins just written: it goes in the same transaction (one source of truth).
  if (record.legacyEngine !== undefined) items.push(legacyDelete(ctx.tableName, company, record.legacyEngine.stamp));
  try {
    await ctx.documentClient.send(new TransactWriteCommand({ TransactItems: items as never }));
  } catch { throw agentXError("RUNTIME_UNAVAILABLE", ENGINE_MODEL_SETTING_UNAVAILABLE); }
  companyLog(company, ctx.wiring.log)({ event: "company.model_policy_changed", via: "engine-model", actor: caller.developerId });
  return viewOf(chosen ?? undefined, installModel(), list);
}
