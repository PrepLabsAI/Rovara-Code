// "Test this model" (MODEL-SYSTEM-FINAL-DESIGN 4.3 and 6.8): a company owner or admin tries one model on the company's OWN key with one tiny call, only after seeing the most it can cost and confirming.
// The broker is the gateway route's only caller (core-host/test-model-http.ts), so who may ask is decided here; the gateway re-prices, spends its token's one use and audits the call.
//
//   POST /v1/dev/company/test-model  { provider, model }        owner or admin -> { state: "preview", provider, model, maxCostMicros, maxCostUsd, confirmId, validUntil, note }
//   POST /v1/dev/company/test-model  { confirm: "<confirmId>" }  owner or admin (the same person) -> { state: "done", provider, model, passed, result, costMicros, costUsd }
//   Either may answer { state: "refused", reason } (no key connected, no exact price, not offered, not testable, too dear, a confirm already used or expired) or, on a confirm, { state: "price_changed", ... }.
//
// Rules:
//   - The company and role are the caller's LIVE membership (sign-in table), read at every call; never a body, query, header or token claim. A member is refused before the body is read or the gateway asked.
//   - A preview opens no key and spends nothing. It keeps ONE confirm row per person (a new preview replaces the last) naming the provider, the model and the previewed cost, valid for 5 minutes.
//   - A confirm is single use: one transaction deletes that row (only this person's, this id, not expired) and writes the audit event, so a second confirm of the same preview is refused and no call is
//     made without its audit row. Only then is the gateway's confirm token signed (a fresh `jti`, which the gateway also spends once) and the one call made, with the cost the person was shown.
//   - Every refusal is fixed words; the gateway's reason words are passed on only from a closed list. No key, prompt or provider text is ever read or echoed.
import { randomUUID } from "node:crypto";
import { GetCommand, PutCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { routeNotServed, agentXError, companyLog, orgModelTestConfirmKey, OrgIdSchema } from "@agentx/contracts";
import { change, companyEventStep } from "../events/company-events.js";
import { Membership, membershipKey } from "./company-check.js";
import type { DeveloperCaller } from "./developer-routes.js";
import type { AdaptedHttpRequest } from "./lambda.js";
import { roleMay } from "../developer/role-may.js";
import { TEST_MODEL_PROVIDERS, type GatewayTestModel, type TestModelProvider } from "../core-host/test-model-http.js";

export const COMPANY_TEST_MODEL_PATH = "/v1/dev/company/test-model";
export const TEST_MODEL_ADMIN_ONLY = "Only a company owner or admin can test a model on the company's own key.";
export const TEST_MODEL_BODY_INVALID = "Send { \"provider\": \"openai\" | \"anthropic\" | \"openrouter\", \"model\": \"<model id>\" } to see the cost, then { \"confirm\": \"<confirmId>\" } to run the test.";
export const TEST_MODEL_UNAVAILABLE = "The model test could not be run just now; nothing was spent unless the result says so. Try again in a moment.";
/** How long a preview may be confirmed. */
export const TEST_MODEL_CONFIRM_MS = 5 * 60_000;
const SIGN_IN_AGAIN = "your Rovara sign-in has ended; run agentx login <url> again";
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/u;
/** The gateway's refusal reasons a person may be told (test-model-route.ts); any other answer is "unavailable". */
const REASONS = new Set(["no_key", "unpriced", "not_offered", "not_testable", "too_dear", "bad_request", "already_used", "source_not_allowed"]);

export interface CompanyTestModelWiring {
  /** The gateway's test route for one company (core-host/test-model-http.ts `gatewayTestModelFromEnvironment`). */
  gateway: GatewayTestModel;
  /** The broker's log sink; every line goes through companyLog. Event names and ids only. */
  log: (entry: Record<string, unknown>) => void;
}
export interface CompanyTestModelContext {
  documentClient: { send(command: unknown): Promise<unknown> };
  /** The State table (the confirm row and the audit event). */
  tableName: string;
  /** The sign-in table (memberships). */
  signInTableName: string;
  now: () => number;
  wiring: CompanyTestModelWiring;
}

export function isCompanyTestModelPath(path: string): boolean {
  return path === COMPANY_TEST_MODEL_PATH;
}

const PreviewBody = z.object({ provider: z.enum(TEST_MODEL_PROVIDERS), model: z.string().regex(MODEL) }).strict();
const ConfirmBody = z.object({ confirm: z.string().uuid() }).strict();
const Whole = z.number().int().nonnegative().max(1_000_000_000);
const GatewayPreview = z.object({ state: z.literal("preview"), maxCostMicros: Whole }).passthrough();
const GatewayDone = z.object({ state: z.literal("done"), passed: z.boolean(), result: z.string().regex(/^[a-z_]{1,40}$/u), costMicros: Whole }).passthrough();
const GatewayRefused = z.object({ state: z.literal("refused"), reason: z.string(), maxCostMicros: Whole.optional() }).passthrough();
const GatewayPriceChanged = z.object({ state: z.literal("price_changed"), maxCostMicros: Whole }).passthrough();
/** The confirm row as written: one per person, replaced by each preview, deleted by its confirm. */
const ConfirmRow = z.object({ orgId: z.string(), personId: z.string(), confirmId: z.string(), provider: z.enum(TEST_MODEL_PROVIDERS), model: z.string().regex(MODEL), costMicros: Whole, validUntil: z.number().int() }).passthrough();

const usd = (micros: number): number => micros / 1_000_000;
const unavailable = () => agentXError("RUNTIME_UNAVAILABLE", TEST_MODEL_UNAVAILABLE);

/** The caller's live membership in `companyId`, or the sign-in refusal. */
async function liveMembership(ctx: CompanyTestModelContext, caller: DeveloperCaller, companyId: string): Promise<z.infer<typeof Membership>> {
  try {
    const response = await ctx.documentClient.send(new GetCommand({ TableName: ctx.signInTableName, Key: membershipKey(caller.developerId), ConsistentRead: true })) as { Item?: unknown };
    const member = Membership.parse(response.Item);
    if (member.personId !== caller.developerId || member.companyId !== companyId || member.revokedAt !== undefined || !OrgIdSchema.safeParse(companyId).success) throw new Error("membership");
    return member;
  } catch { throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN); }
}

function bodyOf(request: AdaptedHttpRequest): unknown {
  if (request.body === undefined || request.body === "" || request.body.length > 2_048) return undefined;
  try { return JSON.parse(request.body) as unknown; } catch { return undefined; }
}

/** The gateway's answer, as a person may read it: the preview, the result, a refusal from the closed list, or a moved price. Anything else is "unavailable". */
function gatewayAnswer(answer: { status: number; body: unknown }): { kind: "preview"; maxCostMicros: number } | { kind: "done"; passed: boolean; result: string; costMicros: number } | { kind: "refused"; reason: string; maxCostMicros?: number } | { kind: "price_changed"; maxCostMicros: number } {
  const preview = GatewayPreview.safeParse(answer.body);
  if (answer.status === 200 && preview.success) return { kind: "preview", maxCostMicros: preview.data.maxCostMicros };
  const done = GatewayDone.safeParse(answer.body);
  if (answer.status === 200 && done.success) return { kind: "done", passed: done.data.passed, result: done.data.result, costMicros: done.data.costMicros };
  const moved = GatewayPriceChanged.safeParse(answer.body);
  if (answer.status === 409 && moved.success) return { kind: "price_changed", maxCostMicros: moved.data.maxCostMicros };
  const refused = GatewayRefused.safeParse(answer.body);
  if (answer.status >= 400 && answer.status < 500 && refused.success && REASONS.has(refused.data.reason)) return { kind: "refused", reason: refused.data.reason, ...(refused.data.maxCostMicros === undefined ? {} : { maxCostMicros: refused.data.maxCostMicros }) };
  throw unavailable();
}

async function askGateway(ctx: CompanyTestModelContext, company: string, ask: Parameters<GatewayTestModel>[1]): Promise<ReturnType<typeof gatewayAnswer>> {
  let answer: { status: number; body: unknown };
  try { answer = await ctx.wiring.gateway(company, ask); } catch { throw unavailable(); }
  return gatewayAnswer(answer);
}

const refusedView = (answer: { reason: string; maxCostMicros?: number }) => ({ state: "refused" as const, reason: answer.reason, ...(answer.maxCostMicros === undefined ? {} : { maxCostMicros: answer.maxCostMicros, maxCostUsd: usd(answer.maxCostMicros) }) });

/** A preview: the gateway's cost (nothing sent, nothing spent), and this person's one confirm row for it. */
async function preview(ctx: CompanyTestModelContext, caller: DeveloperCaller, company: string, provider: TestModelProvider, model: string): Promise<unknown> {
  const answer = await askGateway(ctx, company, { provider, model });
  if (answer.kind === "refused") return refusedView(answer);
  if (answer.kind !== "preview") throw unavailable();
  const confirmId = randomUUID();
  const validUntil = ctx.now() + TEST_MODEL_CONFIRM_MS;
  const key = orgModelTestConfirmKey(OrgIdSchema.parse(company), caller.developerId);
  try {
    await ctx.documentClient.send(new PutCommand({ TableName: ctx.tableName, Item: { ...key, entityType: "MODEL_TEST_CONFIRM", orgId: company, personId: caller.developerId, confirmId, provider, model, costMicros: answer.maxCostMicros, validUntil } }));
  } catch { throw unavailable(); }
  return { state: "preview", provider, model, maxCostMicros: answer.maxCostMicros, maxCostUsd: usd(answer.maxCostMicros), confirmId, validUntil: new Date(validUntil).toISOString(),
    note: "One small request on your company's own key. Your provider charges at most this much; nothing is sent until you confirm." };
}

/** A confirm: the preview's row is spent and the audit event written in one transaction (single use, audited first); then the one call. */
async function confirm(ctx: CompanyTestModelContext, caller: DeveloperCaller, company: string, confirmId: string): Promise<unknown> {
  const key = orgModelTestConfirmKey(OrgIdSchema.parse(company), caller.developerId);
  let row: z.infer<typeof ConfirmRow> | undefined;
  try {
    const read = await ctx.documentClient.send(new GetCommand({ TableName: ctx.tableName, Key: key, ConsistentRead: true })) as { Item?: unknown };
    const parsed = read.Item === undefined ? undefined : ConfirmRow.safeParse(read.Item);
    row = parsed?.success === true ? parsed.data : undefined;
  } catch { throw unavailable(); }
  const nowMs = ctx.now();
  if (row === undefined || row.confirmId !== confirmId || row.orgId !== company || row.personId !== caller.developerId || row.validUntil <= nowMs) return { state: "refused", reason: "confirm_used_or_expired" };
  const at = new Date(nowMs).toISOString();
  const audit = companyEventStep(ctx.tableName, { action: "company.model_test_confirmed", company, at, actor: caller.developerId, changes: [...change("provider", row.provider), ...change("model", row.model), ...change("max_cost_micros", row.costMicros)] });
  try {
    await ctx.documentClient.send(new TransactWriteCommand({ TransactItems: [
      { Delete: { TableName: ctx.tableName, Key: key, ConditionExpression: "confirmId = :id AND personId = :person AND validUntil > :now", ExpressionAttributeValues: { ":id": confirmId, ":person": caller.developerId, ":now": nowMs } } },
      audit,
    ] }));
  } catch (error) {
    // Another confirm of the same preview won the row: this one is refused, and nothing is called.
    if (error instanceof Error && (error.name === "TransactionCanceledException" || error.name === "ConditionalCheckFailedException")) return { state: "refused", reason: "confirm_used_or_expired" };
    throw unavailable();
  }
  companyLog(company, ctx.wiring.log)({ event: "company.model_test_confirmed", actor: caller.developerId });
  const answer = await askGateway(ctx, company, { provider: row.provider, model: row.model, confirm: true, costMicros: row.costMicros });
  if (answer.kind === "refused") return refusedView(answer);
  if (answer.kind === "price_changed") return { state: "price_changed", maxCostMicros: answer.maxCostMicros, maxCostUsd: usd(answer.maxCostMicros) };
  if (answer.kind !== "done") throw unavailable();
  return { state: "done", provider: row.provider, model: row.model, passed: answer.passed, result: answer.result, costMicros: answer.costMicros, costUsd: usd(answer.costMicros) };
}

export async function routeCompanyTestModel(ctx: CompanyTestModelContext, caller: DeveloperCaller, companyId: string, request: AdaptedHttpRequest): Promise<unknown> {
  if (request.method !== "POST") throw routeNotServed("not found");
  const member = await liveMembership(ctx, caller, companyId);
  // The live role first: nobody learns more than "owner or admin" (no body read, no gateway asked, no row written).
  if (!roleMay(member.role, "company.model")) throw agentXError("FORBIDDEN", TEST_MODEL_ADMIN_ONLY);
  const body = bodyOf(request);
  const asked = PreviewBody.safeParse(body);
  if (asked.success) return await preview(ctx, caller, member.companyId, asked.data.provider, asked.data.model);
  const confirmed = ConfirmBody.safeParse(body);
  if (confirmed.success) return await confirm(ctx, caller, member.companyId, confirmed.data.confirm);
  throw agentXError("CONFIG_INVALID", TEST_MODEL_BODY_INVALID);
}
