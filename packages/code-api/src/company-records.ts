// The company's own records that the AI gateway enforces and Code keeps (COMPANY-MOVE part A): its spending limits, its AI choice, its lessons switch and its rules. A client (Rovara Cloud's pages) reads and
// saves them ONLY through the routes below; nothing else writes them. Every save carries `requestId` (a replay returns the first answer, writes nothing twice) and the version the person opened
// (`expectedVersion`; 0 when nothing is saved yet): a different current version refuses the save as `CHANGE_STALE`.
//
// Readers are tolerant (unknown members pass through); the save requests are strict. A limit that does not read is LISTED as unreadable, never hidden and never read as "no limit". A removed limit stays in the
// list as a row with no amount, because its version keeps counting: the next save over it expects that version.
// This package imports nothing of Code's: the fixed words and limits below are the ones Code and a client both say.
import { z } from "zod";

/** The most a limit may be: $1,000,000 in micro-dollars (the gateway's own ceiling). */
export const COMPANY_LIMIT_MAX_MICROS = 1_000_000_000_000;
/** What a limit is about. `each_task` is every task of the company; a `project` or `person` limit with an id is that one's own and replaces the all-projects / all-people one. */
export const COMPANY_LIMIT_SCOPES = ["company", "project", "person", "each_task"] as const;
export const COMPANY_LIMIT_PERIODS = ["month", "task"] as const;
/** The most own limits (a project's or a person's) a company keeps of each kind. */
export const COMPANY_LIMIT_OVERRIDES_MAX = 200;
/** The most rows one save may change together. */
export const COMPANY_LIMITS_SAVE_MAX = 20;
/** The id formats a limit's target may have: a project's name, a person's 64-digit id. */
export const COMPANY_LIMIT_PROJECT_ID = /^[a-z][a-z0-9-]{0,62}$/u;
export const COMPANY_LIMIT_PERSON_ID = /^[a-f0-9]{64}$/u;

export type CompanyLimitScope = (typeof COMPANY_LIMIT_SCOPES)[number];
export type CompanyLimitPeriod = (typeof COMPANY_LIMIT_PERIODS)[number];

/** Whether a scope, its optional id and a period name a limit that exists: company and each-task limits have no id; a project's or person's id, when given, has that kind's format. */
export function companyLimitTargetValid(scope: CompanyLimitScope, period: CompanyLimitPeriod, id: string | undefined): boolean {
  switch (scope) {
    case "company": return period === "month" && id === undefined;
    case "each_task": return period === "task" && id === undefined;
    case "project": return period === "month" && (id === undefined || COMPANY_LIMIT_PROJECT_ID.test(id));
    case "person": return period === "month" && (id === undefined || COMPANY_LIMIT_PERSON_ID.test(id));
  }
}

const LimitScopeSchema = z.object({ kind: z.enum(COMPANY_LIMIT_SCOPES), id: z.string().optional() });
const target = <T extends { scope: { kind: CompanyLimitScope; id?: string | undefined }; period: CompanyLimitPeriod }>(value: T): boolean => companyLimitTargetValid(value.scope.kind, value.period, value.scope.id);

/** One limit as a client reads it. `amountMicros` is null for a removed limit (its `version` is the one a next save expects). */
export const CompanyLimitRowSchema = z.object({
  id: z.string(),
  scope: LimitScopeSchema.passthrough(),
  period: z.enum(COMPANY_LIMIT_PERIODS),
  amountMicros: z.number().int().nullable(),
  version: z.number().int().min(1),
  updatedAt: z.string(),
  updatedBy: z.string(),
}).passthrough();
export type CompanyLimitRow = z.infer<typeof CompanyLimitRowSchema>;

/** What `GET /v1/app/org/limits` answers. `unreadable` lists a stored limit that does not read (by its target): the company's calls are refused until it is fixed. */
export const CompanyLimitsViewSchema = z.object({
  rows: z.array(CompanyLimitRowSchema),
  unreadable: z.array(z.object({ key: z.string() }).passthrough()),
}).passthrough();
export type CompanyLimitsView = z.infer<typeof CompanyLimitsViewSchema>;

/** One change in a save: set the amount (a whole number of micro-dollars, 0 to the ceiling), or remove the limit with `null`. */
export const CompanyLimitChangeSchema = z.object({
  scope: z.object({ kind: z.enum(COMPANY_LIMIT_SCOPES), id: z.string().optional() }).strict(),
  period: z.enum(COMPANY_LIMIT_PERIODS),
  amountMicros: z.number().int().min(0).max(COMPANY_LIMIT_MAX_MICROS).nullable(),
  expectedVersion: z.number().int().min(0),
}).strict().refine(target, "this is not a limit that exists");
export type CompanyLimitChange = z.infer<typeof CompanyLimitChangeSchema>;

/** The whole save: every change applies together or none does. A request id the company already used returns the first answer. */
export const CompanyLimitsSaveRequestSchema = z.object({
  requestId: z.string().min(8).max(100).regex(/^[A-Za-z0-9_.:-]+$/u),
  rows: z.array(CompanyLimitChangeSchema).min(1).max(COMPANY_LIMITS_SAVE_MAX),
}).strict().refine((request) => new Set(request.rows.map((row) => JSON.stringify([row.scope.kind, row.scope.id ?? "", row.period]))).size === request.rows.length, "a limit is named twice");
export type CompanyLimitsSaveRequest = z.infer<typeof CompanyLimitsSaveRequestSchema>;

/** What a save answers: the rows it wrote (as they are now) and whether this request id had been applied before. */
export const CompanyLimitsSavedSchema = z.object({ rows: z.array(CompanyLimitRowSchema), replayed: z.boolean() }).passthrough();
export type CompanyLimitsSaved = z.infer<typeof CompanyLimitsSavedSchema>;

// ---- AI choice and lessons switch

/** The sources a company may choose for its agents (the gateway's list). */
export const COMPANY_AI_SOURCES = ["rovara", "anthropic_key", "bedrock_byo", "openai_key", "openrouter_key", "custom_endpoint"] as const;
/** The most sources a saved order may hold after its first choice. */
export const COMPANY_AI_FALLBACK_MAX = 5;
const RequestId = z.string().min(8).max(100).regex(/^[A-Za-z0-9_.:-]+$/u);

export const CompanyAiSourceViewSchema = z.object({
  source: z.string(), fallback: z.array(z.string()).optional(), version: z.number().int().min(0), updatedAt: z.string().optional(), updatedBy: z.string().optional(),
  /** `none` when the company has chosen nothing (its agents use the default), `unreadable` when what is stored does not read. */
  state: z.enum(["chosen", "none", "unreadable"]).catch("unreadable"),
}).passthrough();
export type CompanyAiSourceView = z.infer<typeof CompanyAiSourceViewSchema>;
export const CompanyAiSourceSaveRequestSchema = z.object({
  requestId: RequestId, expectedVersion: z.number().int().min(0), source: z.enum(COMPANY_AI_SOURCES),
  fallback: z.array(z.enum(COMPANY_AI_SOURCES)).max(COMPANY_AI_FALLBACK_MAX).optional(),
}).strict().refine((request) => request.fallback === undefined || (!request.fallback.includes(request.source) && new Set(request.fallback).size === request.fallback.length), "the order names a source twice");
export type CompanyAiSourceSaveRequest = z.infer<typeof CompanyAiSourceSaveRequestSchema>;

export const CompanyLearningSwitchViewSchema = z.object({ on: z.boolean(), version: z.number().int().min(0), updatedAt: z.string().optional(), updatedBy: z.string().optional(), state: z.enum(["set", "none", "unreadable"]).catch("unreadable") }).passthrough();
export type CompanyLearningSwitchView = z.infer<typeof CompanyLearningSwitchViewSchema>;
export const CompanyLearningSwitchSaveRequestSchema = z.object({ requestId: RequestId, expectedVersion: z.number().int().min(0), on: z.boolean() }).strict();
export type CompanyLearningSwitchSaveRequest = z.infer<typeof CompanyLearningSwitchSaveRequestSchema>;

// ---- the company's rules

/** Owner decision 57.6: at most 30 rules, 600 characters each, 12,000 characters in all. Over the limit a save is refused; nothing is ever cut. */
export const COMPANY_RULE_LIMITS = { maxRules: 30, maxRuleCharacters: 600, maxTotalCharacters: 12_000 } as const;
export const COMPANY_RULE_PRIORITIES = ["required", "preferred"] as const;

const HIDDEN = /[\p{Cc}\p{Cf}]/gu;
/** Folds white space and removes hidden characters, as every rule is before it is measured and stored. */
export function foldInstruction(text: string): string {
  return text.replace(/\s+/gu, " ").replace(HIDDEN, "").replace(/\s+/gu, " ").trim();
}

export const CompanyRulesViewSchema = z.object({
  version: z.number().int().min(0),
  rules: z.array(z.object({ text: z.string(), priority: z.enum(COMPANY_RULE_PRIORITIES) }).passthrough()),
  updatedAt: z.string().optional(), updatedBy: z.string().optional(),
}).passthrough();
export type CompanyRulesView = z.infer<typeof CompanyRulesViewSchema>;
export const CompanyRulesSaveRequestSchema = z.object({
  requestId: RequestId, expectedVersion: z.number().int().min(0),
  rules: z.array(z.object({ text: z.string().min(1).max(COMPANY_RULE_LIMITS.maxRuleCharacters * 4), priority: z.enum(COMPANY_RULE_PRIORITIES) }).strict()).max(COMPANY_RULE_LIMITS.maxRules),
}).strict();
export type CompanyRulesSaveRequest = z.infer<typeof CompanyRulesSaveRequestSchema>;

export const COMPANY_RECORDS_WORDS = {
  stale: "This changed since you opened it. Reload it and try again.",
  notAllowed: "Only a company owner or admin can change or read these.",
  invalid: "That is not valid.",
  unavailable: "The company's records could not be reached just now; nothing was changed. Try again in a moment.",
  rulesTooLong: "The rules are over the size limit.",
} as const;

export const COMPANY_LIMITS_EXAMPLE: CompanyLimitsView = {
  rows: [{ id: "lim_" + "a".repeat(20), scope: { kind: "company" }, period: "month", amountMicros: 500_000_000, version: 1, updatedAt: "2026-11-29T12:00:00.000Z", updatedBy: "person-1" }],
  unreadable: [],
};
