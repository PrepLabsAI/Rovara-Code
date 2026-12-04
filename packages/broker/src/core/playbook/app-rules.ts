// A project's own rules on the HOSTED broker, kept in the app (per-repository scoping of project rules). Where a project's How we work used to be the repository's `.rovara/playbook.yaml`, a hosted project's rules
// are ONE row in Rovara's own store, changed on the website; once the row exists the file is never read for that project again and nothing is ever written to a repository. A laptop (`rovara up`) never gets this
// store and reads the file exactly as before (`createPlaybookService` takes `appRules` only from the hosted wiring).
//
// The row (`PROJECTRULES#<project>` under the company's own partition, sort key `set`): `{ version, rules: [{ id, text, stage?, repo? }], migrated?, updatedAt, updatedBy, lastRequestId }`.
//   - The ONE writer of a person's change is `saveProjectRules`; the ONE other writer is `ensureProjectRules`, which makes the row once, on the first read, from what the repository's file said (read only: the file
//     is never written back) or from nothing. It is a conditional write on the row being absent, so the copy happens once and only once, whichever reader gets there first.
//   - A save names the version the person opened (0: none yet); another stored version is `CHANGE_STALE` and nothing is written. The same request id as the stored row's is a replay: the first answer, no second write.
//     The audit record commits in the same transaction as the row.
//   - A rule with no `repo` is the whole project's. A rule with one is for that repository of the project only: a save refuses a name the project does not have, and a task that works in other repositories only is
//     not told it (`rulesForRepos`).
//   - Every text is made inert (hidden characters out) and bounded; the rules of one stage together must fit one instruction layer.
//   - A row that is there but does not read is never "no rules": the reader throws, so a task start fails closed.
import { createHash } from "node:crypto";
import { PROJECT_RULE_LIMITS, PROJECT_RULES_WORDS, ProjectRulesSaveRequestSchema, PROJECT_RULE_STAGES, type ProjectRule } from "@preplabsai/rovara-code-api";
import {
  INSTRUCTIONS_MAX_BYTES, agentXError, companyScoped, when,
  type AuditSink, type DocumentKey, type DocumentStore, type JsonValue, type OrgId, type PlaybookFile, type PlaybookStageId, type TransactItem,
} from "@agentx/contracts";
import { z } from "zod";
import { inertRuleText } from "./inert-rule-text.js";

export const PROJECT_RULES_ENTITY = "PROJECT_RULES";
/** What the project's layer is called where a step's block prints it ("From the project's rules:"); it names no file. */
export const PROJECT_RULES_LAYER_NAME = "the project's rules";
export const PROJECT_RULES_UNREADABLE = "the project's rules could not be read";
export const projectRulesKey = (companyId: OrgId, project: string): DocumentKey => ({ pk: companyScoped(companyId, `PROJECTRULES#${project}`), sk: "set" });

/** A rule as the store keeps it: read strictly, so a row some other code wrote (or a damaged one) is "unreadable", never half-read. */
export const StoredRuleSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/u),
  text: z.string().min(1).max(PROJECT_RULE_LIMITS.maxRuleCharacters),
  stage: z.enum(PROJECT_RULE_STAGES).optional(),
  repo: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u).optional(),
}).strict();
export type StoredRule = z.infer<typeof StoredRuleSchema>;

export interface StoredProjectRules { version: number; rules: StoredRule[]; migrated?: boolean; updatedAt?: string; updatedBy?: string; requestId?: string }

const bad = () => agentXError("CONFIG_INVALID", PROJECT_RULES_UNREADABLE);
const cleanRule = (rule: StoredRule): StoredRule => ({ id: rule.id, text: inertRuleText(rule.text), ...(rule.stage === undefined ? {} : { stage: rule.stage }), ...(rule.repo === undefined ? {} : { repo: rule.repo }) });

/** The project's rules as stored: undefined when there is no row; a throw (CONFIG_INVALID) when the row does not read. */
export async function readProjectRules(store: Pick<DocumentStore, "get">, companyId: OrgId, project: string): Promise<StoredProjectRules | undefined> {
  const row = await store.get(projectRulesKey(companyId, project));
  if (row === undefined) return undefined;
  const version = row["version"], rules = row["rules"];
  if (row["entityType"] !== PROJECT_RULES_ENTITY || row["orgId"] !== companyId || row["project"] !== project || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 || !Array.isArray(rules) || rules.length > PROJECT_RULE_LIMITS.maxRules) throw bad();
  const read = (rules as unknown[]).map((entry) => { const parsed = StoredRuleSchema.safeParse(entry); if (!parsed.success) throw bad(); return cleanRule(parsed.data); });
  if (new Set(read.map((rule) => rule.id)).size !== read.length || !rulesFit(read)) throw bad();
  return {
    version, rules: read, ...(row["migrated"] === true ? { migrated: true } : {}),
    ...(typeof row["updatedAt"] === "string" ? { updatedAt: row["updatedAt"] } : {}), ...(typeof row["updatedBy"] === "string" ? { updatedBy: row["updatedBy"] } : {}),
    ...(typeof row["lastRequestId"] === "string" ? { requestId: row["lastRequestId"] } : {}),
  };
}

// ---- scoping

/**
 * The rules that apply to work in `repos`: every rule of the whole project, and each rule for a repository the work is in. `repos` undefined means the work's repositories are not known: no rule is left out then (a
 * rule is never silently dropped), and each rule for a repository still says which one (`playbookFileOfRules`).
 */
export function rulesForRepos<T extends { repo?: string | undefined }>(rules: readonly T[], repos: readonly string[] | undefined): T[] {
  if (repos === undefined) return [...rules];
  return rules.filter((rule) => rule.repo === undefined || repos.includes(rule.repo));
}

/** What a step reads of one rule: a rule for a repository says so in its own words, so work across several repositories knows where it applies. */
const sentenceOf = (rule: Pick<ProjectRule, "text" | "repo">): string => (rule.repo === undefined ? rule.text : `In repository ${rule.repo}: ${rule.text}`);

/**
 * The rules as the file shape every step already reads (`playbookLayersOf`): the rules with no stage are the project-wide `rules`, each stage's are that stage's `instructions`, one paragraph a rule, in the order kept.
 * `repos`: the repositories the work is in (see `rulesForRepos`). Undefined for none to say (a project with no rule that applies reads as no file).
 */
export function playbookFileOfRules(rules: readonly ProjectRule[], repos?: readonly string[]): PlaybookFile | undefined {
  const applying = rulesForRepos(rules, repos);
  const whole = applying.filter((rule) => rule.stage === undefined).map(sentenceOf);
  const stages: Partial<Record<PlaybookStageId, { instructions: string }>> = {};
  for (const id of PROJECT_RULE_STAGES) {
    const own = applying.filter((rule) => rule.stage === id).map(sentenceOf);
    if (own.length > 0) stages[id] = { instructions: own.join("\n\n") };
  }
  if (whole.length === 0 && Object.keys(stages).length === 0) return undefined;
  return { version: 1, ...(whole.length === 0 ? {} : { rules: whole.join("\n\n") }), ...(Object.keys(stages).length === 0 ? {} : { stages }) };
}

/** Whether the rules of every scope (the whole project's, each stage's) fit one instruction layer, as a step reads them. */
export function rulesFit(rules: readonly ProjectRule[]): boolean {
  const scopes: Array<ProjectRule["stage"]> = [undefined, ...PROJECT_RULE_STAGES];
  return scopes.every((stage) => Buffer.byteLength(rules.filter((rule) => rule.stage === stage).map(sentenceOf).join("\n\n"), "utf8") <= Math.min(PROJECT_RULE_LIMITS.maxScopeBytes, INSTRUCTIONS_MAX_BYTES));
}

// ---- the first read: a copy of the file's rules, once

/** The rules a repository's file said, as app rules: its project-wide `rules` and each stage's `instructions`, one rule each, ids by position. The file is checked and inert already (`parsePlaybookText`). */
export function rulesOfFile(file: PlaybookFile | undefined): StoredRule[] {
  if (file === undefined) return [];
  const text = (value: string | readonly string[] | undefined): string | undefined => {
    const joined = value === undefined ? "" : typeof value === "string" ? value : value.join("\n");
    const inert = inertRuleText(joined);
    return inert === "" ? undefined : inert;
  };
  const out: StoredRule[] = [];
  const whole = text(file.rules);
  if (whole !== undefined) out.push({ id: "file-rules", text: whole });
  for (const stage of PROJECT_RULE_STAGES) {
    const own = text(file.stages?.[stage]?.instructions);
    if (own !== undefined) out.push({ id: `file-${stage.replace("_", "-")}`, text: own, stage });
  }
  return out;
}

export interface EnsureProjectRulesDeps { store: Pick<DocumentStore, "get" | "transact">; audit?: AuditSink | undefined; now(): number }

/**
 * The project's rules, made on the first read when there is no row yet: the rules `fileRules` gives (read only; the caller reads the repository's file and says what state it was in: `none`, `ok`, or `invalid`, which carries no rules because a file that cannot be used never gave a task any) become the row at version 1, marked
 * migrated, with an audit record that names ids and counts only. Once a row exists this never reads the file and never writes. A conditional write on the row being absent, so two first readers make one row; the one
 * that lost reads the winner's.
 */
export async function ensureProjectRules(deps: EnsureProjectRulesDeps, input: { companyId: OrgId; project: string; fileRules: () => Promise<{ file: PlaybookFile | undefined; state: "ok" | "none" | "invalid" }> }): Promise<StoredProjectRules> {
  const existing = await readProjectRules(deps.store, input.companyId, input.project);
  if (existing !== undefined) return existing;
  const read = await input.fileRules();
  // A file whose rules together are too big for one step could never be told to a task (a task was refused under it): it carries no rules, like a file that cannot be used, so a person can start fresh in the app.
  const fromFile = rulesOfFile(read.file);
  const fits = rulesFit(fromFile);
  const rules = fits ? fromFile : [];
  const at = new Date(deps.now()).toISOString();
  const row = { ...projectRulesKey(input.companyId, input.project), entityType: PROJECT_RULES_ENTITY, orgId: input.companyId, project: input.project, version: 1, rules: rules as unknown as JsonValue[], migrated: true, updatedAt: at, updatedBy: "migration" };
  const items: TransactItem[] = [
    { kind: "put", item: row, condition: when.absent() },
    ...(deps.audit?.stage({
      eventId: `project.rules_migrated:${input.companyId}:${input.project}`, companyId: input.companyId, at, actor: { type: "system", id: "migration" }, action: "project.rules_migrated",
      subject: { type: "project", id: input.project }, details: { outcome: "applied", from: fits ? read.state : "invalid", rules: rules.length, ids: rules.map((rule) => rule.id), version: 1 },
    }) ?? []),
  ];
  const written = await deps.store.transact(items);
  const now = await readProjectRules(deps.store, input.companyId, input.project);
  if (now === undefined) throw agentXError("RUNTIME_UNAVAILABLE", PROJECT_RULES_WORDS.unavailable);
  // Whoever wrote first made the row: this one's write may have lost, and the row read back is the truth either way.
  void written;
  return now;
}

// ---- a person's save

export interface SaveProjectRulesDeps { store: Pick<DocumentStore, "get" | "transact">; now(): number; audit?: AuditSink | undefined }

function parseSave(body: unknown) {
  const parsed = ProjectRulesSaveRequestSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  throw agentXError("CONFIG_INVALID", `${parsed.error.issues[0]?.path.join(".") || "rules"}: ${parsed.error.issues[0]?.message ?? "that is not valid"}`);
}

/** A rule's id when the person gave none: from the request id and the rule's place, so a replay of the same request gives the same ids. */
const newId = (requestId: string, index: number): string => `r-${createHash("sha256").update(`${requestId}:${String(index)}`).digest("hex").slice(0, 10)}`;

/**
 * A person's save. Refuses (CONFIG_INVALID) a body that is not the contract, a rule with no text once its hidden characters are gone, a text or a stage's rules over the size limits, two rules with one id, and a rule that names a
 * repository the project does not have (`repositories`: the project's own names, read by the caller); (CHANGE_STALE) a save made from another version. The caller has already checked who the person is.
 */
export async function saveProjectRules(deps: SaveProjectRulesDeps, input: { companyId: OrgId; project: string; repositories: readonly string[]; by: string; basis: string; body: unknown }): Promise<StoredProjectRules> {
  const request = parseSave(input.body);
  const rules: StoredRule[] = request.rules.map((rule, index) => {
    const text = inertRuleText(rule.text);
    if (text === "") throw agentXError("CONFIG_INVALID", PROJECT_RULES_WORDS.empty);
    if (Array.from(text).length > PROJECT_RULE_LIMITS.maxRuleCharacters) throw agentXError("CONFIG_INVALID", PROJECT_RULES_WORDS.tooLong);
    if (rule.repo !== undefined && !input.repositories.includes(rule.repo)) throw agentXError("CONFIG_INVALID", PROJECT_RULES_WORDS.unknownRepo);
    return { id: rule.id ?? newId(request.requestId, index), text, ...(rule.stage === undefined ? {} : { stage: rule.stage }), ...(rule.repo === undefined ? {} : { repo: rule.repo }) };
  });
  if (new Set(rules.map((rule) => rule.id)).size !== rules.length) throw agentXError("CONFIG_INVALID", PROJECT_RULES_WORDS.duplicateId);
  if (!rulesFit(rules)) throw agentXError("CONFIG_INVALID", PROJECT_RULES_WORDS.scopeTooLong);
  const current = await readProjectRules(deps.store, input.companyId, input.project);
  if (current?.requestId === request.requestId) return current;
  const stored = current?.version ?? 0;
  if (stored !== request.expectedVersion) throw agentXError("CHANGE_STALE", PROJECT_RULES_WORDS.stale);
  const at = new Date(deps.now()).toISOString();
  const version = stored + 1;
  const row = { ...projectRulesKey(input.companyId, input.project), entityType: PROJECT_RULES_ENTITY, orgId: input.companyId, project: input.project, version, rules: rules as unknown as JsonValue[], updatedAt: at, updatedBy: input.by, lastRequestId: request.requestId, ...(current?.migrated === true ? { migrated: true } : {}) };
  const items: TransactItem[] = [
    { kind: "put", item: row, condition: stored === 0 ? when.absent() : when.eq("version", stored) },
    ...(deps.audit?.stage({
      eventId: `project.rules_set:${input.companyId}:${input.project}:${request.requestId}`, companyId: input.companyId, at, actor: { type: "person", id: input.by }, action: "project.rules_set",
      subject: { type: "project", id: input.project }, details: { basis: input.basis, outcome: "applied", version, previousVersion: stored, rules: rules.length, ids: rules.map((rule) => rule.id), repos: [...new Set(rules.flatMap((rule) => (rule.repo === undefined ? [] : [rule.repo])))] },
    }) ?? []),
  ];
  const written = await deps.store.transact(items);
  if (!written.applied) throw agentXError("CHANGE_STALE", PROJECT_RULES_WORDS.stale);
  return { version, rules, ...(current?.migrated === true ? { migrated: true } : {}), updatedAt: at, updatedBy: input.by };
}
