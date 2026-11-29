// The company's rules (COMPANY-MOVE part A): one row in the State table, `ORG#<company>#SETTINGS` / `COMPANY_RULES`, `{ entityType, orgId, version, rules: [{ text, priority }], updatedAt, updatedBy, lastRequestId }`. The ONE writer
// is `saveCompanyRules` (a person's save through the company-records route; the operator copy of the pilot's rules uses it too); the ONE reader is `readCompanyRules`, which a task start asks (through the
// `company-instructions` port) and the route shows. No row is "no rules". A row that is there but does not read (another company's, a bad version, a rule that is not `{ text, priority }`, over the size limits)
// is never "no rules": the reader throws, so a task start fails closed ("The company rules could not be read, so this step did not start").
//
// A save names the version the person opened (0: none saved); a different stored version is `CHANGE_STALE` and nothing is written. The same request id as the stored row's is a replay: the first answer, no second write.
// The audit record commits in the same transaction as the row.
import {
  agentXError, assertCompanyRulesWithinBudget, orgSettingsKey, when,
  type AuditSink, type DocumentStore, type OrgId, type TransactItem,
} from "@agentx/contracts";
import { COMPANY_RECORDS_WORDS, CompanyRulesSaveRequestSchema, COMPANY_RULE_LIMITS, foldInstruction, type CompanyRulesSaveRequest, type CompanyRulesView } from "@preplabsai/rovara-code-api";

export const COMPANY_RULES_ENTITY = "COMPANY_RULES";
export const COMPANY_RULES_UNREADABLE = "the company's rules could not be read";
export const companyRulesKey = (orgId: OrgId) => orgSettingsKey(orgId, "COMPANY_RULES");

export interface StoredCompanyRules extends CompanyRulesView { requestId?: string }

/** The company's rules as stored: undefined when there is no row; a throw when the row does not read. */
export async function readCompanyRules(store: Pick<DocumentStore, "get">, orgId: OrgId): Promise<StoredCompanyRules | undefined> {
  const row = await store.get(companyRulesKey(orgId));
  if (row === undefined) return undefined;
  const bad = () => agentXError("CONFIG_INVALID", COMPANY_RULES_UNREADABLE);
  const version = row["version"], rules = row["rules"];
  if (row["entityType"] !== COMPANY_RULES_ENTITY || row["orgId"] !== orgId || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 || !Array.isArray(rules) || rules.length > COMPANY_RULE_LIMITS.maxRules) throw bad();
  const read = (rules as unknown[]).map((entry): { text: string; priority: "required" | "preferred" } => {
    const rule = entry as { text?: unknown; priority?: unknown } | null;
    if (rule === null || typeof rule !== "object" || Object.keys(rule).length !== 2 || typeof rule.text !== "string" || (rule.priority !== "required" && rule.priority !== "preferred")) throw bad();
    return { text: foldInstruction(rule.text), priority: rule.priority };
  });
  try { assertCompanyRulesWithinBudget(read); } catch { throw bad(); }
  return {
    version, rules: read,
    ...(typeof row["updatedAt"] === "string" ? { updatedAt: row["updatedAt"] } : {}), ...(typeof row["updatedBy"] === "string" ? { updatedBy: row["updatedBy"] } : {}),
    ...(typeof row["lastRequestId"] === "string" ? { requestId: row["lastRequestId"] } : {}),
  };
}

export interface SaveCompanyRulesDeps { store: DocumentStore; now(): number; audit?: AuditSink | undefined }

function parseRulesRequest(body: unknown): CompanyRulesSaveRequest {
  const parsed = CompanyRulesSaveRequestSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  throw agentXError("CONFIG_INVALID", `${parsed.error.issues[0]?.path.join(".") || "rules"}: ${parsed.error.issues[0]?.message ?? COMPANY_RECORDS_WORDS.invalid}`);
}

/** A person's save. Refuses (CONFIG_INVALID) a body that is not the contract or is over the size limits; (CHANGE_STALE) a save made from another version. */
export async function saveCompanyRules(deps: SaveCompanyRulesDeps, input: { orgId: OrgId; by: string; basis: string; body: unknown; /** The operator copy only: the first row starts at the version the rules had before the move, so a task pinned before and after never shows one version number for two texts. */ firstVersion?: number; /** The operator's copy is a system, not a person. */ actorType?: "person" | "system" }): Promise<CompanyRulesView> {
  const request = parseRulesRequest(input.body);
  const rules = request.rules.map((rule) => ({ text: foldInstruction(rule.text), priority: rule.priority }));
  assertCompanyRulesWithinBudget(rules);
  const current = await readCompanyRules(deps.store, input.orgId);
  if (current?.requestId === request.requestId) return { version: current.version, rules: current.rules, ...(current.updatedAt === undefined ? {} : { updatedAt: current.updatedAt }), ...(current.updatedBy === undefined ? {} : { updatedBy: current.updatedBy }) };
  const stored = current?.version ?? 0;
  if (stored !== request.expectedVersion) throw agentXError("CHANGE_STALE", COMPANY_RECORDS_WORDS.stale);
  const at = new Date(deps.now()).toISOString();
  const version = stored === 0 ? Math.max(1, input.firstVersion ?? 1) : stored + 1;
  const row = { ...companyRulesKey(input.orgId), entityType: COMPANY_RULES_ENTITY, orgId: input.orgId, version, rules, updatedAt: at, updatedBy: input.by, lastRequestId: request.requestId };
  const items: TransactItem[] = [
    { kind: "put", item: row, condition: stored === 0 ? when.absent() : when.eq("version", stored) },
    ...(deps.audit?.stage({
      eventId: `company.rules_set:${input.orgId}:${request.requestId}`, companyId: input.orgId, at, actor: { type: input.actorType ?? "person", id: input.by }, action: "company.rules_set",
      subject: { type: "company", id: input.orgId }, details: { basis: input.basis, outcome: "applied", version, rules: rules.length, previousVersion: stored },
    }) ?? []),
  ];
  const written = await deps.store.transact(items);
  if (!written.applied) throw agentXError("CHANGE_STALE", COMPANY_RECORDS_WORDS.stale);
  return { version, rules, updatedAt: at, updatedBy: input.by };
}
