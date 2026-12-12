import { z } from "zod";
import { WORKFLOW_PROPOSED_CHECKS_MAX, WorkflowCheckProposalSchema, type WorkflowCheck } from "./task-workflow.js";
import { type WorkflowCheckProposal } from "./task-workflow-node.js";
import {
  WORKFLOW_PROPOSED_CHECK_DEFAULT_TIMEOUT_SECONDS, WorkflowBuiltinCheckInputSchema, WorkflowCheckExpectOnBaseSchema, WorkflowProposedCheckInputSchema as ProposedCheckInputSchema, builtinFileCheckCommand,
  HIDDEN_CHARACTER_CLASS, hasControlCharacter, hasHiddenCharacter, type WorkflowBuiltinCheckKind, type WorkflowCheckExpectOnBase,
} from "./workflow-check-input.js";

export {
  WORKFLOW_BUILTIN_CHECK_KINDS, WORKFLOW_BUILTIN_CHECK_TEXT_MAX, WORKFLOW_BUILTIN_CHECK_VERBS, WORKFLOW_FEEDBACK_CHECK_COMMAND_MAX, WORKFLOW_PROPOSED_CHECK_DEFAULT_TIMEOUT_SECONDS, WorkflowBuiltinCheckInputSchema, WorkflowCheckExpectOnBaseSchema,
  WorkflowProposedCheckInputSchema, builtinFileCheckCommand, builtinFileCheckOf, builtinFileCheckShapeOf, feedbackReplacementCheckProblem, HIDDEN_CHARACTER_CLASS, hasControlCharacter, hasHiddenCharacter, proposedCheckExecutableAllowed, proposedCheckProblem,
  type WorkflowBuiltinCheckInput, type WorkflowBuiltinCheckKind, type WorkflowCheckExpectOnBase, type WorkflowProposedCheckInput,
} from "./workflow-check-input.js";

/** The note shown when a plan's `agentx-checks` block is malformed or over a limit. */
export const WORKFLOW_PROPOSED_CHECKS_UNREADABLE = "Rovara could not read the proposed checks";
const CHECKS_INFO_STRING = "agentx-checks";

/** The most claims one check may name in `proves`; matches the most claims a plan document holds. */
const PROVES_MAX = 50;
const ProvesSchema = z.array(z.string().min(1).max(60)).max(PROVES_MAX);

const ProposedChecksBlockSchema = z.object({
  checks: z.array(ProposedCheckInputSchema).max(WORKFLOW_PROPOSED_CHECKS_MAX),
  none_reason: z.string().trim().max(300).nullable().optional(),
}).strict();

/** A plan document's check: a command, or a built-in file check; either one says which claims it proves and may predict its result on the unchanged code. */
export const PlanCheckExtras = { proves: ProvesSchema, expectOnBase: WorkflowCheckExpectOnBaseSchema.optional() };
/** The most checks a plan document's list may hold before it is cut to the cap: a list over `WORKFLOW_PROPOSED_CHECKS_MAX` keeps its first checks (`checksCutFrom`) instead of being lost; a list this long is not read at all. */
const PLAN_CHECKS_LIST_MAX = 64;
const ProposedChecksWithProvesBlockSchema = z.object({
  checks: z.array(z.union([ProposedCheckInputSchema.extend(PlanCheckExtras).strict(), WorkflowBuiltinCheckInputSchema.extend(PlanCheckExtras).strict()])).max(PLAN_CHECKS_LIST_MAX),
  none_reason: z.string().trim().max(300).nullable().optional(),
}).strict();

/**
 * What a planner is told about the number of checks, in every prompt that asks for checks (the plan quality list and the revision): the cap, and that one run of a test suite proves many claims.
 * Pinned by a test so the number in the sentence is the real cap.
 */
export const PROPOSED_CHECKS_LIMIT_ADVICE = `A plan lists at most ${String(WORKFLOW_PROPOSED_CHECKS_MAX)} checks; more than that are cut. One check that runs a test suite can prove many claims: name every claim it proves in its \`proves\` list, and add claim IDs to an existing check instead of adding another check.`;

const NOT_CHANGING_REFERENCE = /^nc([1-9][0-9]{0,2})$/;

/** The 1-based position a `proves` entry `nc<N>` names in a plan's Not changing list; undefined for anything else. */
export function notChangingReference(id: string): number | undefined {
  const match = NOT_CHANGING_REFERENCE.exec(id);
  return match === null ? undefined : Number(match[1]);
}

/** True when `id` names one of the first `count` Not changing entries (`nc1` ... `nc<count>`). */
export function isNotChangingReference(id: string, count: number): boolean {
  const position = notChangingReference(id);
  return position !== undefined && position <= count;
}

/**
 * Plain-English problems with line breaks and other control characters in a raw `checks` object (as the planner wrote
 * it), so the worker's format retry can name them. Anything that is not the expected shape is left for the schema.
 */
export function proposedCheckTextIssues(rawChecks: unknown): string[] {
  const list: unknown = typeof rawChecks === "object" && rawChecks !== null ? (rawChecks as { checks?: unknown }).checks : undefined;
  if (!Array.isArray(list)) return [];
  const issues: string[] = [];
  for (const entry of list as unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const { label, args, text, path } = entry as { label?: unknown; args?: unknown; text?: unknown; path?: unknown };
    // Control characters are shown as spaces: the problem is that they are there, and they would garble the message.
    const shown = typeof label === "string" ? Array.from(label, (char) => (hasControlCharacter(char) ? " " : char)).join("").replace(/\s+/gu, " ").trim().slice(0, 80) : "";
    const name = shown === "" ? "(unnamed)" : shown;
    if (typeof label === "string" && hasControlCharacter(label.trim())) {
      issues.push(`check ${name}: the label may not contain line breaks or control characters`);
    }
    if ([text, path].some((value) => typeof value === "string" && hasControlCharacter(value))) {
      issues.push(`check ${name}: the text and the file path of a file check may not contain line breaks or control characters`);
    }
    if (Array.isArray(args) && (args as unknown[]).some((arg) => typeof arg === "string" && hasControlCharacter(arg))) {
      issues.push(`check ${name}: arguments may not contain line breaks or control characters; write \\n as a two-character escape inside your script if you need it`);
    }
    // Beta 1211: a character no one can see changes what a check looks for while the plan shows the same words.
    issues.push(...hiddenCharacterIssues(name, { label, text, path, args }));
  }
  return issues;
}

const withoutAsciiControls = (value: string): string => Array.from(value).filter((character) => { const code = character.codePointAt(0) ?? 0; return code > 0x1f && code !== 0x7f; }).join("");

/** The issue of one check whose label, arguments, text or file path holds a character no one can see (none when no value does). */
function hiddenCharacterIssues(name: string, entry: { label: unknown; text: unknown; path: unknown; args: unknown }): string[] {
  const values: unknown[] = [entry.label, entry.text, entry.path, ...(Array.isArray(entry.args) ? (entry.args as unknown[]) : [])];
  // A line break or another ASCII control character has its own issue above; this one is for what is left.
  if (!values.some((value) => typeof value === "string" && hasHiddenCharacter(withoutAsciiControls(value)))) return [];
  return [`check ${name.replace(new RegExp(`[${HIDDEN_CHARACTER_CLASS}]`, "gu"), "")}: the label, arguments, text and file path may not contain invisible characters (zero-width characters, direction marks); write them as plain text`];
}

interface FenceScan {
  lines: string[];
  /** Every closed fenced block, in order: its info string and the line range of its content (`first` to `end`, end excluded). */
  closed: Array<{ info: string; first: number; end: number }>;
  /** The info string of a fence still open at the end of the text. */
  unclosedInfo?: string;
}

function scanFences(text: string): FenceScan {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const closed: FenceScan["closed"] = [];
  let open: { info: string; first: number } | undefined;
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trimEnd();
    if (open === undefined) {
      if (trimmed.startsWith("```")) open = { info: trimmed.slice(3).trim(), first: index + 1 };
    } else if (trimmed === "```") {
      closed.push({ info: open.info, first: open.first, end: index });
      open = undefined;
    }
  }
  return { lines, closed, ...(open === undefined ? {} : { unclosedInfo: open.info }) };
}

const contentOf = (scan: FenceScan, block: { first: number; end: number }): string => scan.lines.slice(block.first, block.end).join("\n");

/** The content of the text's last fenced block whose info string is exactly `infoString`; null for an unclosed one. */
export function lastFencedBlock(text: string, infoString: string): string | null | undefined {
  const scan = scanFences(text);
  if (scan.unclosedInfo === infoString) return null;
  const found = scan.closed.findLast((block) => block.info === infoString);
  return found === undefined ? undefined : contentOf(scan, found);
}

/** The text with the content of its last fenced block whose info string is `infoString` replaced; unchanged when there is none or it is not closed. */
export function replaceLastFencedBlock(text: string, infoString: string, content: string): string {
  const scan = scanFences(text);
  const found = scan.closed.findLast((block) => block.info === infoString);
  if (found === undefined) return text;
  return [...scan.lines.slice(0, found.first), content, ...scan.lines.slice(found.end)].join("\n");
}

/**
 * Which fenced block holds the answer's block named `infoString`. A fence with exactly that info string always wins (the last one, as `lastFencedBlock` says), even an unclosed or broken one.
 * Only when the answer has no such fence at all, the last block labelled `json` or with no label whose content `accepts` stands in for it: a model that wrote the right JSON under the wrong label is
 * read, but content that `accepts` refuses (not JSON, or not the document) is never taken.
 */
function chosenFence(scan: FenceScan, infoString: string, accepts: (content: string) => boolean): { first: number; end: number } | null | undefined {
  if (scan.unclosedInfo === infoString) return null;
  const named = scan.closed.findLast((block) => block.info === infoString);
  if (named !== undefined) return named;
  return scan.closed.findLast((block) => (block.info === "" || block.info.toLowerCase() === "json") && accepts(contentOf(scan, block)));
}

/** `lastFencedBlock`, with the fallback of `chosenFence` when the answer has no block with that info string. */
export function lastFencedBlockOrJson(text: string, infoString: string, accepts: (content: string) => boolean): string | null | undefined {
  const scan = scanFences(text);
  const chosen = chosenFence(scan, infoString, accepts);
  return chosen === null || chosen === undefined ? chosen : contentOf(scan, chosen);
}

/** `replaceLastFencedBlock` for the block `lastFencedBlockOrJson` reads; the fence keeps its own label. */
export function replaceLastFencedBlockOrJson(text: string, infoString: string, accepts: (content: string) => boolean, content: string): string {
  const scan = scanFences(text);
  const chosen = chosenFence(scan, infoString, accepts);
  if (chosen === null || chosen === undefined) return text;
  return [...scan.lines.slice(0, chosen.first), content, ...scan.lines.slice(chosen.end)].join("\n");
}

function sameCommand(a: WorkflowCheck["command"], b: WorkflowCheck["command"]): boolean {
  return a.cwd === b.cwd && a.executable === b.executable && a.args.length === b.args.length && a.args.every((arg, index) => arg === b.args[index]);
}

/** The most checks one task may run: the worker's readiness list holds at most this many. */
const TASK_CHECKS_MAX = 64;

/** What `extractProposedChecks` reads besides the checks: the registered repositories and the project's own checks. */
export interface ProposedChecksInput {
  repositoryPaths: string[];
  required: WorkflowCheck[];
  optionalCount?: number;
}

/** A plan document's checks also say which claims each one proves; every ID must be one of `claimIds`. */
export interface ProposedChecksWithProvesInput extends ProposedChecksInput {
  allowProves: true;
  claimIds: ReadonlySet<string>;
  /** How many Not changing entries the plan has: `proves` may also hold `nc1` ... `nc<notChangingCount>`. */
  notChangingCount?: number;
}

/**
 * The checks of an already-parsed `agentx-checks` JSON value (or a plan document's `checks` member), read all or nothing:
 * a malformed or over-limit value proposes nothing and carries a note. Each check must run in a registered repository
 * (or a folder inside one). Proposals identical to a required project check or to an earlier proposal are dropped; the
 * rest are `proposed-1`... At most 8, and no more than the 64 checks a task may run leave room for beside the project's
 * required and optional (`optionalCount`) checks. With `allowProves`, each check also names the claims it proves
 * (`proves`: claim IDs, or `nc<N>` for the N-th Not changing entry); the result then maps every proposed ID to those claim IDs, merged when a duplicate proposal was dropped.
 */
/** What a planned check that is the project's own required check proved is kept under the required check's id. */
function creditRequired(credited: Map<string, string[]>, requiredId: string, proves: readonly string[]): void {
  if (proves.length > 0) credited.set(requiredId, [...new Set([...(credited.get(requiredId) ?? []), ...proves])]);
}

/** The object `{ [key]: value }`, or an empty one when there is no value. */
const whenSet = <K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } => (value === undefined ? {} : ({ [key]: value } as { [P in K]?: V }));

/**
 * A plan's list over the cap keeps its first checks (all of them already read as valid) and says how many there were; the claims of the checks left out are simply proved by no check. Any other list is all or nothing,
 * as before, and so is a list with no room at all. Returns the length the list had when it was cut.
 */
function cutToRoom(kept: unknown[], room: number, withProves: boolean): number | undefined {
  if (!withProves || kept.length <= room || room < 1) return undefined;
  const from = kept.length;
  kept.length = room;
  return from;
}

export function extractProposedChecks(json: unknown, input: ProposedChecksWithProvesInput): WorkflowCheckProposal & { proves: Record<string, string[]>; expectOnBase?: Record<string, WorkflowCheckExpectOnBase>; checksCutFrom?: number };
export function extractProposedChecks(json: unknown, input: ProposedChecksInput): WorkflowCheckProposal;
export function extractProposedChecks(json: unknown, input: ProposedChecksInput | ProposedChecksWithProvesInput): WorkflowCheckProposal & { proves?: Record<string, string[]>; expectOnBase?: Record<string, WorkflowCheckExpectOnBase>; checksCutFrom?: number } {
  const withProves = "allowProves" in input;
  const unreadable = { proposed: [], proposalNote: WORKFLOW_PROPOSED_CHECKS_UNREADABLE, ...(withProves ? { proves: {} } : {}) };
  const parsed = (withProves ? ProposedChecksWithProvesBlockSchema : ProposedChecksBlockSchema).safeParse(json);
  if (!parsed.success) return unreadable;
  const checks: Array<{ label: string; cwd: string; timeoutSeconds?: number | undefined; proves?: string[]; expectOnBase?: WorkflowCheckExpectOnBase | undefined } & (
    { executable: string; args: string[] } | { kind: WorkflowBuiltinCheckKind; path: string; text: string }
  )> = parsed.data.checks;
  const insideRepository = (cwd: string) => input.repositoryPaths.some((path) => cwd === path || cwd.startsWith(`${path}/`));
  if (checks.some((check) => !insideRepository(check.cwd))) return unreadable;
  if (withProves && checks.some((check) => (check.proves ?? []).some((id) => !input.claimIds.has(id) && !isNotChangingReference(id, input.notChangingCount ?? 0)))) return unreadable;
  const entries = checks.map((check) => {
    const run = "kind" in check ? builtinFileCheckCommand(check) : { cwd: check.cwd, executable: check.executable, args: check.args };
    return { label: check.label, proves: check.proves ?? [], expectOnBase: check.expectOnBase,
      command: { ...run, timeoutSeconds: check.timeoutSeconds ?? WORKFLOW_PROPOSED_CHECK_DEFAULT_TIMEOUT_SECONDS } };
  });
  const kept: typeof entries = [];
  // A proposed check that is the project's own required check is not proposed twice, but what the planner said it proves is kept under the required check's id: that check runs on every task, and a passing run counts toward those claims.
  const requiredProves = new Map<string, string[]>();
  for (const entry of entries) {
    const duplicate = input.required.find((required) => sameCommand(required.command, entry.command));
    if (duplicate !== undefined) {
      creditRequired(requiredProves, duplicate.id, entry.proves);
      continue;
    }
    const earlier = kept.find((other) => sameCommand(other.command, entry.command));
    if (earlier === undefined) kept.push(entry);
    else {
      earlier.proves = [...new Set([...earlier.proves, ...entry.proves])];
      earlier.expectOnBase ??= entry.expectOnBase;
    }
  }
  const room = Math.min(WORKFLOW_PROPOSED_CHECKS_MAX, TASK_CHECKS_MAX - input.required.length - (input.optionalCount ?? 0));
  const cutFrom = cutToRoom(kept, room, withProves);
  const proposed = kept.map((check, index) => ({ id: `proposed-${index + 1}`, label: check.label, command: check.command }));
  if (proposed.length > room) return unreadable;
  const noneReason = parsed.data.none_reason || undefined;
  const result = WorkflowCheckProposalSchema.safeParse({ proposed, ...whenSet("noneReason", noneReason) });
  if (!result.success) return unreadable;
  if (!withProves) return result.data;
  // The key is left out when the planner predicted nothing, so a plan without predictions stays byte-for-byte what it was.
  const expectOnBase = Object.fromEntries(kept.flatMap((check, index) => (check.expectOnBase === undefined ? [] : [[`proposed-${index + 1}`, check.expectOnBase] as const])));
  const proves = { ...Object.fromEntries(kept.map((check, index) => [`proposed-${index + 1}`, check.proves])), ...Object.fromEntries(requiredProves) };
  return { ...result.data, proves, ...(Object.keys(expectOnBase).length === 0 ? {} : { expectOnBase }), ...whenSet("checksCutFrom", cutFrom) };
}

/** The checks a coding plan proposes in its last `agentx-checks` block; no block proposes nothing, an unclosed or malformed one is unreadable. */
export function parseProposedChecks(plan: string, input: ProposedChecksInput): WorkflowCheckProposal {
  const block = lastFencedBlock(plan, CHECKS_INFO_STRING);
  if (block === undefined) return { proposed: [] };
  if (block === null) return { proposed: [], proposalNote: WORKFLOW_PROPOSED_CHECKS_UNREADABLE };
  let json: unknown;
  try {
    json = JSON.parse(block);
  } catch {
    return { proposed: [], proposalNote: WORKFLOW_PROPOSED_CHECKS_UNREADABLE };
  }
  return extractProposedChecks(json, input);
}
