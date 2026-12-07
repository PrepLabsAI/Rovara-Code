import type { z } from "zod";
import { WORKFLOW_PROPOSED_CHECKS_MAX } from "./task-workflow.js";
import { WorkflowBuiltinCheckInputSchema, WorkflowProposedCheckInputSchema, hasControlCharacter } from "./workflow-check-input.js";
import { PlanCheckExtras, isNotChangingReference } from "./workflow-proposed-checks.js";
import { claimsProvedByReadingCode, codeFilesReadBy, isReaderProgramName, readsCodeTextSentence } from "./check-reads-code-text.js";

// The shape of a plan's raw `checks` object, said in plain words for a reader that does not read the checks itself (the worker). The broker drops EVERY proposed check when one of them is malformed
// (`extractProposedChecks` reads all or nothing), so a malformed one is named here and fixed in the planner's one format retry instead of being lost after the plan is stored.

const COMMAND_SCHEMA = WorkflowProposedCheckInputSchema.extend(PlanCheckExtras).strict();
const FILE_SCHEMA = WorkflowBuiltinCheckInputSchema.extend(PlanCheckExtras).strict();
/** The most characters of the planner's own text (a label, a property name) put into a problem. */
const SHOWN_MAX = 80;

const COMMAND_MEMBERS = "label, cwd, executable, args, timeoutSeconds, proves and expectOnBase";
const FILE_MEMBERS = "label, kind, cwd, path, text, timeoutSeconds, proves and expectOnBase";

const MEMBER_WORDS: Readonly<Record<string, string>> = {
  expectOnBase: "expectOnBase must be \"pass\" or \"fail\"",
  kind: "kind must be \"file-contains\" or \"file-not-contains\"",
  executable: "executable must be a plain program name or a ./ path inside the repository, with no spaces or shell operators",
  cwd: "cwd must be a folder path inside the repository",
  timeoutSeconds: "timeoutSeconds must be a whole number of seconds from 1 to 1800",
};

const oneLine = (value: string): string => Array.from(value, (char) => (hasControlCharacter(char) ? " " : char)).join("").replace(/\s+/gu, " ").trim().slice(0, SHOWN_MAX);

function checkName(entry: unknown, position: number): string {
  const label = typeof entry === "object" && entry !== null ? (entry as { label?: unknown }).label : undefined;
  const shown = typeof label === "string" ? oneLine(label) : "";
  return shown === "" ? `#${position + 1}` : shown;
}

/** The problem of a `custom` refinement (a control character, a refused path): undefined for one another reader already names. */
function customWords(name: string, field: string, entry: Record<string, unknown>): string | undefined {
  // A control character in a label, an argument, the text or the path is named by `proposedCheckTextIssues`.
  if (field !== "path") return ["label", "args", "text"].includes(field) ? undefined : `check ${name}: ${MEMBER_WORDS[field] ?? `${field} is not valid`}`;
  const path = typeof entry["path"] === "string" ? entry["path"] : "";
  return hasControlCharacter(path) ? undefined : `check ${name}: path names a file a check may not read (a .git folder, a dotenv, key or token file)`;
}

/** One problem of the schema, said for the check `name`; undefined for a problem another reader already names (control characters) or that repeats a wrong type. */
function issueWords(name: string, entry: Record<string, unknown>, issue: z.core.$ZodIssue, wrongType: ReadonlySet<string>): string | undefined {
  const field = String(issue.path[0] ?? "");
  if (issue.code === "unrecognized_keys") {
    const kind = "kind" in entry;
    return `check ${name}: has an unknown property "${oneLine(issue.keys[0] ?? "")}"; ${kind ? "a file check" : "a command check"} has only ${kind ? FILE_MEMBERS : COMMAND_MEMBERS}`;
  }
  if (issue.code === "invalid_type") return `check ${name}: ${field} ${entry[field] === undefined ? "is missing" : "has the wrong type"}`;
  if (wrongType.has(field)) return undefined;
  if (issue.code === "custom") return customWords(name, field, entry);
  return `check ${name}: ${MEMBER_WORDS[field] ?? `${field === "" ? "this entry" : field} is not valid`}`;
}

function schemaIssues(name: string, entry: Record<string, unknown>): { issues: string[]; data?: z.infer<typeof COMMAND_SCHEMA> | z.infer<typeof FILE_SCHEMA> } {
  const parsed = ("kind" in entry ? FILE_SCHEMA : COMMAND_SCHEMA).safeParse(entry);
  if (parsed.success) return { issues: [], data: parsed.data };
  const wrongType = new Set(parsed.error.issues.filter((issue) => issue.code === "invalid_type").map((issue) => String(issue.path[0])));
  return { issues: parsed.error.issues.map((issue) => issueWords(name, entry, issue, wrongType)).filter((words): words is string => words !== undefined) };
}

/** What a readable check says about the task: a folder outside every repository, a claim the plan does not have. */
function referenceIssues(name: string, data: { cwd: string; proves: string[] } & Partial<{ kind: string; path: string; executable: string; args: string[] }>, input: ChecksShapeInput): string[] {
  const outside = input.repositoryPaths !== undefined && !input.repositoryPaths.some((path) => data.cwd === path || data.cwd.startsWith(`${path}/`));
  return [
    ...(outside ? [`check ${name}: cwd must be one of the task's repositories or a folder inside one`] : []),
    ...data.proves.filter((id) => !input.claimIds.has(id) && !isNotChangingReference(id, input.notChangingCount)).map((id) => `check ${name}: it proves claim ${oneLine(id)}, which the plan does not have`),
    ...readsCodeTextIssues(name, data, input),
  ];
}

/**
 * D1: a check that only reads a code file cannot prove a claim about what the code does. A built-in file check, or a command of a program that only reads (grep, sed, awk, cat...), is such a check; the claims it may prove are
 * the ones about a comment or a constant in that file, and Not changing lines. The planner is told inside its own run, in the one format retry. Only when the plan's claim texts are known (`claimTexts`).
 */
function readsCodeTextIssues(name: string, data: { proves: string[] } & Partial<{ kind: string; path: string; executable: string; args: string[] }>, input: ChecksShapeInput): string[] {
  if (input.claimTexts === undefined) return [];
  const builtin = data.kind !== undefined && data.path !== undefined;
  const reads = builtin || (data.executable !== undefined && isReaderProgramName(data.executable));
  const codeFiles = codeFilesReadBy({ executable: data.executable ?? "", args: data.args ?? [] }, builtin ? data.path : undefined);
  const claims = data.proves.flatMap((id) => { const text = input.claimTexts?.get(id); return text === undefined ? (isNotChangingReference(id, input.notChangingCount) ? [{ id, text: "" }] : []) : [{ id, text }]; });
  const offending = claimsProvedByReadingCode({ reads, codeFiles, claims });
  return offending.length === 0 ? [] : [readsCodeTextSentence(name, offending.map((claim) => claim.id), codeFiles[0]!)];
}

export interface ChecksShapeInput {
  /** The plan's own claim IDs: `proves` may name only these and the Not changing entries (`nc1`...). */
  claimIds: ReadonlySet<string>;
  notChangingCount: number;
  /** The plan's claims by id, with their texts: when given, a check that only reads a code file may not prove a claim about what the code does (`check-reads-code-text.ts`). */
  claimTexts?: ReadonlyMap<string, string> | undefined;
  /** The task's repositories; when given, each check's folder must be one of them or inside one. */
  repositoryPaths?: readonly string[] | undefined;
}

/** The problems with the object around the list: a property it should not have, a list that is not one, too many checks. */
function listIssues(raw: Record<string, unknown>): { issues: string[]; list?: unknown[] } {
  const extra = Object.keys(raw).filter((key) => key !== "checks" && key !== "none_reason");
  const issues = extra.length === 0 ? [] : [`the plan: checks has an unknown property "${oneLine(extra[0]!)}"; the member holds only \`checks\` and \`none_reason\``];
  const list = raw["checks"];
  if (!Array.isArray(list)) return { issues: [...issues, "the plan: checks needs a `checks` list (empty when no check applies)"] };
  if (list.length > WORKFLOW_PROPOSED_CHECKS_MAX) issues.push(`the plan: checks has too many items (at most ${WORKFLOW_PROPOSED_CHECKS_MAX})`);
  return { issues, list };
}

/**
 * Plain-English problems with a plan's raw `checks` object. Never echoes the planner's text beyond a check's label (one line, cut). Empty for a value that is not an object (another reader says so).
 * Control characters are named by `proposedCheckTextIssues`, not here.
 */
export function proposedChecksShapeIssues(rawChecks: unknown, input: ChecksShapeInput): string[] {
  if (typeof rawChecks !== "object" || rawChecks === null || Array.isArray(rawChecks)) return [];
  const { issues, list } = listIssues(rawChecks as Record<string, unknown>);
  if (list === undefined) return issues;
  for (const [position, entry] of list.entries()) {
    const name = checkName(entry, position);
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      issues.push(`check ${name}: it should be an object`);
      continue;
    }
    const read = schemaIssues(name, entry as Record<string, unknown>);
    issues.push(...read.issues, ...(read.data === undefined ? [] : referenceIssues(name, read.data, input)));
  }
  return issues;
}

/**
 * The shape problems a coding plan's `checks` has for a reader that does not read them itself: none when the member is absent, when the document is not a coding plan, or when the reader reads
 * the checks (the broker, which treats the same problems as unreadable checks).
 */
export function readerChecksShapeIssues(input: { document: Record<string, unknown>; kind: string; readsChecks: boolean } & ChecksShapeInput): string[] {
  const applies = input.kind === "plan" && !input.readsChecks && Object.hasOwn(input.document, "checks");
  return applies ? proposedChecksShapeIssues(input.document["checks"], input) : [];
}
