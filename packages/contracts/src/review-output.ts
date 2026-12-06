// A reviewer's answer, read the same way by the hosted worker's reviews and by rovara loop's local ones (#358):
// moved here from packages/worker/src/verification/review-output.ts so both use one copy.
import { NOT_FIXED_LEAD, dropRestatements } from "./finding-restatement.js";
import { Buffer } from "node:buffer";
import { redactText } from "./redaction.js";
import { WorkflowReviewFindingSchema, findingBlocks, type WorkflowReviewFinding } from "./task-workflow.js";
import { findingUnderTier, securityKindsAsked, securityTierFocus, withSecurityKinds, type SecurityReviewLevel, type SecurityReviewTier } from "./security-review-tier.js";

const REVIEW_RESPONSE_MAX_BYTES = 20_000;
const REVIEW_RESPONSE_MAX_ENTRIES = 50;
const REVIEW_RESPONSE_TEXT_MAX = 1000;
const REVIEW_REPORT_MAX_FINDINGS = 20;
const REVIEW_FINDING_TEXT_MAX = 600;
/**
 * Verdict rows and no-issue notes that models list as findings; they never block or show as findings.
 * A no-issue phrase is skipped only when it is the whole entry, and a PASS verdict only when it stands
 * alone or is followed by a `:` or a spaced `-`/`–`/`—` separator, so "None of the new routes check authorization"
 * or "Passed-in token is written to logs" stay findings.
 */
const NO_ISSUE_NOTE = /^(?:none|ok|n\/a|lgtm|looks good|no (?:issues?|findings?|problems?)(?: found)?)[.!]?$/i;
const PASS_VERDICT_ROW = /^pass(?:ed)?(?:$|\s*:|\s+[-–—])/i;
/**
 * The only words a skipped PASS row may carry after its verdict. Anything else ("PASS: token is written to logs")
 * may describe a defect, so it is kept as a finding.
 */
const PASS_ROW_NO_ISSUE = new Set([
  "unchanged", "no change", "no changes", "not applicable", "n/a", "no issues", "no issues found", "nothing to report",
  "covered by tests", "tests cover this", "ok", "looks good",
]);
const SEVERITY_RANK = { HIGH: 0, MEDIUM: 1, LOW: 2 } as const;

/**
 * A finding's `file` as AgentX keeps it: a relative path with no `..` segment, NUL or backslash, unchanged by
 * redaction. Anything else is treated as no file, so the finding cannot point at host files or carry a secret.
 */
export function safeFindingFile(file: string): string | undefined {
  const trimmed = file.trim().replace(/^(?:\.\/)+/, "");
  if (trimmed.length === 0 || trimmed.includes("\0") || trimmed.includes("\\") || trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)
    || trimmed.split("/").some((part) => part === "..") || redactText(trimmed) !== trimmed) return undefined;
  return trimmed;
}

/** The code reviewer's own level for a change (Rovara Code v2): one of three words, never free text. */
export type WorkflowReviewerRisk = "low" | "medium" | "high";
const REVIEWER_RISKS: readonly string[] = ["low", "medium", "high"];

/** A round-two reviewer's verdict on one finding of the round before (`n` counts from 1 in the order it was shown). */
export type WorkflowReviewerEarlierVerdict = { n: number; status: "fixed" | "not_fixed"; evidence: string };
/** A blocking finding of the round before, as the next review round is shown it. */
export type WorkflowEarlierFinding = { text: string; file?: string | undefined; line?: number | undefined };
const EARLIER_EVIDENCE_MAX = 300;
const EARLIER_NO_ANSWER = "the reviewer did not say whether it is fixed";

export type WorkflowReviewerResponse = {
  status: "PASS" | "FINDINGS" | "UNKNOWN";
  findings: WorkflowReviewFinding[];
  risk?: WorkflowReviewerRisk;
  earlier?: WorkflowReviewerEarlierVerdict[];
  failureReason?: "RESPONSE_TOO_LARGE" | "INVALID_JSON" | "INVALID_SHAPE";
};

/** Strips one fenced block wrapping the whole answer, e.g. ```json\n{...}\n```. */
export function unfence(value: string): string {
  return /^\s*```[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```\s*$/.exec(value)?.[1] ?? value;
}

/** Findings that block before notes, PRE_EXISTING and advisory ones, then HIGH > MEDIUM > LOW > no severity. */
function rank(finding: WorkflowReviewFinding, role: string | undefined): number {
  return (findingBlocks(finding, role) ? 0 : 10) + (finding.severity === undefined ? 3 : SEVERITY_RANK[finding.severity]);
}

function notFixedFinding(earlier: WorkflowEarlierFinding, evidence: string): WorkflowReviewFinding {
  const lead = NOT_FIXED_LEAD;
  const where = safeFindingFile(earlier.file ?? "");
  return {
    text: redactText(`${lead}${earlier.text}${evidence === EARLIER_NO_ANSWER ? "" : ` (${evidence})`}`).slice(0, REVIEW_FINDING_TEXT_MAX),
    origin: "INTRODUCED", blocking: true,
    ...(where === undefined ? {} : { file: where }), ...(earlier.line === undefined || where === undefined ? {} : { line: earlier.line }),
  };
}

function pushNotFixed(findings: WorkflowReviewFinding[], earlier: WorkflowEarlierFinding, evidence: string): void {
  dropRestatements(findings, earlier);
  findings.push(notFixedFinding(earlier, evidence));
}

/** Reads the round-two part of a reviewer's answer: one verdict per earlier finding (a missing number reads as not fixed); undefined when it is not that shape. */
function readEarlierVerdicts(value: unknown, count: number): WorkflowReviewerEarlierVerdict[] | undefined {
  if (!Array.isArray(value) || value.length > count) return undefined;
  const seen = new Map<number, WorkflowReviewerEarlierVerdict>();
  for (const entry of value as unknown[]) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const { n, status, evidence, ...rest } = entry as Record<string, unknown>;
    if (Object.keys(rest).length > 0 || typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > count || seen.has(n)
      || (status !== "fixed" && status !== "not_fixed") || typeof evidence !== "string" || evidence.trim().length === 0 || evidence.trim().length > REVIEW_RESPONSE_TEXT_MAX) return undefined;
    seen.set(n, { n, status, evidence: redactText(evidence.trim()).slice(0, EARLIER_EVIDENCE_MAX) });
  }
  return Array.from({ length: count }, (_unused, index) => seen.get(index + 1) ?? { n: index + 1, status: "not_fixed" as const, evidence: EARLIER_NO_ANSWER });
}

/**
 * Reads one reviewer entry: a plain string is an INTRODUCED finding (the pre-structured shape);
 * an object must match the finding contract with text of at most 1,000 characters.
 * The text is redacted before it is truncated to the stored limit, so a secret is never cut past its pattern.
 */
function readEntry(entry: unknown): WorkflowReviewFinding | "SKIP" | undefined {
  const raw: unknown = typeof entry === "string" ? { text: entry, origin: "INTRODUCED" } : entry;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { text } = raw as { text?: unknown };
  if (typeof text !== "string" || text.trim().length === 0 || text.trim().length > REVIEW_RESPONSE_TEXT_MAX) return undefined;
  const plain = text.trim();
  const verdict = PASS_VERDICT_ROW.exec(plain);
  const remainder = verdict === null ? undefined : plain.slice(verdict[0].length).trim();
  // A kept PASS row is stored as what follows its verdict, so redaction (which reads "PASS: <words>" as a
  // password) leaves the defect description readable.
  const redacted = redactText(remainder === undefined || remainder.length === 0 ? plain : remainder);
  const checked = WorkflowReviewFindingSchema.safeParse({ ...raw, text: redacted.slice(0, REVIEW_FINDING_TEXT_MAX) });
  if (!checked.success) return undefined;
  const { file: rawFile, ...rest } = checked.data;
  const file = rawFile === undefined ? undefined : safeFindingFile(rawFile);
  const finding: WorkflowReviewFinding = { ...rest, ...(file === undefined ? {} : { file }) };
  // A located or rated entry is a real finding whatever its wording.
  if (finding.severity !== undefined || rawFile !== undefined || finding.line !== undefined) return finding;
  // Verdict wording is judged on the reviewer's own text, only to classify it.
  if (NO_ISSUE_NOTE.test(plain)) return "SKIP";
  // A PASS row is skipped only when nothing follows the verdict or what follows is a known no-issue phrase.
  if (remainder !== undefined && (remainder.length === 0 || PASS_ROW_NO_ISSUE.has(remainder.replace(/[.!]+$/, "").trim().toLowerCase()))) return "SKIP";
  return finding;
}

/**
 * `notes: false`: the reader of this report predates the `blocking` flag (an older broker, whose strict report schema refuses it), so the flag is dropped from every finding and each one blocks by the old rule.
 * Absent or true: a finding may be a note.
 */
type ParseOptions = { classify?: (finding: WorkflowReviewFinding) => WorkflowReviewFinding; role?: "CRITIC" | "SECURITY"; risk?: boolean; earlier?: readonly WorkflowEarlierFinding[]; notes?: boolean; securityLevel?: SecurityReviewLevel };
const invalidShape = (): WorkflowReviewerResponse => ({ status: "UNKNOWN", findings: [], failureReason: "INVALID_SHAPE" });

/**
 * The parts of an answer besides its findings, checked against what was asked: the code review of a version 2 task may state a risk level, and a round-two review must give one verdict per earlier finding; no other
 * answer may carry a second key. Undefined when the answer's shape is not what was asked.
 */
function readAnswerParts(record: Record<string, unknown>, options: ParseOptions): { entries: unknown[]; risk?: WorkflowReviewerRisk; verdicts?: WorkflowReviewerEarlierVerdict[] } | undefined {
  const keys = Object.keys(record);
  const riskGiven = options.risk === true && options.role === "CRITIC" && keys.includes("risk");
  const earlierCount = options.earlier?.length ?? 0;
  const verdicts = earlierCount > 0 ? readEarlierVerdicts(record.earlier, earlierCount) : undefined;
  const entries = record.findings;
  if (keys.length !== 1 + (riskGiven ? 1 : 0) + (earlierCount > 0 ? 1 : 0) || !Array.isArray(entries) || entries.length > REVIEW_RESPONSE_MAX_ENTRIES
    || (riskGiven && (typeof record.risk !== "string" || !REVIEWER_RISKS.includes(record.risk)))
    || (earlierCount > 0 && verdicts === undefined)) return undefined;
  return { entries: entries as unknown[], ...(riskGiven ? { risk: record.risk as WorkflowReviewerRisk } : {}), ...(verdicts === undefined ? {} : { verdicts }) };
}

function withoutBlockingFlag(finding: WorkflowReviewFinding): WorkflowReviewFinding {
  if (finding.blocking === undefined && finding.kind === undefined) return finding;
  // The older reader refuses the finding's `kind` as it refuses `blocking`.
  const { blocking: _dropped, kind: _kind, ...rest } = finding;
  void _dropped; void _kind;
  return rest;
}

/** Every entry read as a finding (verdict rows skipped, a security finding's advisory flag dropped); undefined when one cannot be read. */
function readFindings(entries: readonly unknown[], options: ParseOptions): WorkflowReviewFinding[] | undefined {
  const findings: WorkflowReviewFinding[] = [];
  for (const entry of entries) {
    const finding = readEntry(entry);
    if (finding === undefined) return undefined;
    if (finding === "SKIP") continue;
    const read = options.notes === false ? withoutBlockingFlag(finding) : finding;
    const classified = options.classify === undefined ? read : options.classify(read);
    // A security finding read under a tier: a robustness or quality finding, or one the light check does not cover, is a note.
    const scaled = findingUnderTier(classified, options);
    if (options.role === "SECURITY" && scaled.advisory !== undefined) {
      const { advisory: _advisory, ...blocking } = scaled;
      void _advisory;
      findings.push(blocking);
    } else findings.push(scaled);
  }
  return findings;
}

/**
 * Reads a reviewer's JSON answer. `classify` sees every kept finding before ranking and the 20-finding cut,
 * so a finding it moves to INTRODUCED is ranked, and decides the status, as one. The "advisory" flag is dropped from
 * a SECURITY reviewer's findings: a security finding is never advisory, so it blocks (the owner's accept is the waiver).
 * A finding marked `blocking: false` is a note: it is kept and listed, and a review with only notes passes.
 */
export function parseWorkflowReviewerResponse(value: string, options: ParseOptions = {}): WorkflowReviewerResponse {
  if (Buffer.byteLength(value, "utf8") > REVIEW_RESPONSE_MAX_BYTES) return { status: "UNKNOWN", findings: [], failureReason: "RESPONSE_TOO_LARGE" };
  let parsed: unknown;
  try { parsed = JSON.parse(unfence(value)) as unknown; } catch { return { status: "UNKNOWN", findings: [], failureReason: "INVALID_JSON" }; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return invalidShape();
  const parts = readAnswerParts(parsed as Record<string, unknown>, options);
  const findings = parts === undefined ? undefined : readFindings(parts.entries, options);
  if (parts === undefined || findings === undefined) return invalidShape();
  // An earlier finding the reviewer did not find fixed stands again as a blocking finding of this round (the reviewer's own restatement of it is the same finding, so it is not kept beside it).
  for (const verdict of parts.verdicts ?? []) if (verdict.status === "not_fixed") pushNotFixed(findings, options.earlier![verdict.n - 1]!, verdict.evidence);
  // Array.prototype.sort is stable, so equal-rank findings keep the reviewer's order.
  const kept = findings.sort((a, b) => rank(a, options.role) - rank(b, options.role)).slice(0, REVIEW_REPORT_MAX_FINDINGS);
  return { status: kept.some((finding) => findingBlocks(finding, options.role)) ? "FINDINGS" : "PASS", findings: kept, ...(parts.risk === undefined ? {} : { risk: parts.risk }), ...(parts.verdicts === undefined ? {} : { earlier: parts.verdicts }) };
}

const REVIEW_JSON_BASE = 'Return only JSON: {"findings":[{"text":"one short sentence","origin":"INTRODUCED"|"PRE_EXISTING","severity":"HIGH"|"MEDIUM"|"LOW","file":"path","line":12,"blocking":boolean%FIELD%}]}. Use {"findings":[]} when you found nothing.';

/**
 * What counts as blocking, for every stack: only a serious finding sends the work back to coding. Everything else is a note, listed on the pull request and the task, that costs no extra round. The words are the same for
 * every language and project; the gate trusts the flag, so this prompt is what keeps "blocking" narrow.
 */
export const BLOCKING_RULE = 'Set "blocking": true only for a finding that must be fixed before the change can merge: a correctness bug, a security issue, a failing or missing proof of the change (a check that fails, or behaviour that changed with no test or check that would catch a mistake in it), data loss, or breaking a public interface that others depend on. Set "blocking": false for everything else (style, naming, readability, small refactors, optional hardening, suggestions): those are notes and never send the work back. Style and naming nits never block.';

/**
 * What a code reviewer may mark advisory: only a remark about something the approved plan explicitly asks for, or about
 * check coverage. The gate trusts the flag, so the prompt is what keeps it narrow.
 */
const ADVISORY_RULE = 'Set "advisory": true only for (1) a remark about something the approved plan explicitly asks for, or (2) a remark about check coverage. A mistake in carrying out the plan, a bug, and every other finding must not be advisory: leave "advisory" out.';

/**
 * What a code reviewer of a version 2 task says about the change's risk: one word, judged on what the change can break if it is wrong. Rovara combines it with the paths, the size and the checks; it can raise the
 * level, never lower it.
 */
const RISK_RULE = 'Also state "risk", the risk of this change if it is wrong: "high" when it could lose or expose data, break sign-in, payments or deployment, or cause an outage; "medium" when it changes behaviour that people or other systems depend on, including a public API route or the shape of a response that existing callers read; otherwise "low". A change to a public API route or response shape is at least "medium" even when the plan did not mention it.';

/**
 * The JSON answer each reviewer is asked for. The security reviewer has no "advisory" field: a security finding is never
 * advisory (only the owner's accept waives one), and the gate ignores the flag on it.
 */
export function reviewJsonShape(role: "CRITIC" | "SECURITY", options: { risk?: boolean; earlier?: boolean; notes?: boolean; securityTier?: boolean } = {}): string {
  // `notes: false` (the report goes to a broker that predates the flag): the answer is asked for without "blocking", exactly as before it.
  const json = options.notes === false ? REVIEW_JSON_BASE.replace(',"blocking":boolean', "") : REVIEW_JSON_BASE;
  const rule = options.notes === false ? "" : ` ${BLOCKING_RULE}`;
  // A security review under a tier also asks for the finding's kind (never without the flag it rides on).
  const base = withSecurityKinds(`${role !== "CRITIC" ? json.replace("%FIELD%", "") : `${json.replace("%FIELD%", ',"advisory":boolean')} ${ADVISORY_RULE}`}${rule}`, securityKindsAsked(role, options.securityTier, options.notes));
  const withRisk = role === "CRITIC" && options.risk === true ? `${base.replace('{"findings":[', '{"risk":"low"|"medium"|"high","findings":[')} ${RISK_RULE}` : base;
  return options.earlier === true ? `${withRisk.replace('{"findings":[', '{"earlier":[{"n":1,"status":"fixed"|"not_fixed","evidence":"file:line or what you saw"}],"findings":[')} ${EARLIER_RULE}` : withRisk;
}

/**
 * Round two: the reviewer is given the blocking findings of the round before, and its first job is to say for each one whether it is fixed. It is not a fresh review: a new blocking finding is raised only for something new and serious.
 */
export const EARLIER_RULE = 'This is a follow-up round. Your first job: for EACH earlier blocking finding listed above, give one "earlier" entry with its number n, "status" "fixed" or "not_fixed", and "evidence" (the file and line, or the test, that shows it). Include every number exactly once. Do not review the change from scratch: put in "findings" only something new that is serious (it would be blocking under the rule above); anything minor is not worth another round, leave it out or mark it "blocking": false.';

/** What each reviewer looks at: the code reviewer the change's correctness, the security reviewer its security only. */
export function reviewerFocus(role: "CRITIC" | "SECURITY", securityTier?: SecurityReviewTier): string {
  if (role === "CRITIC") return "Review logic, correctness, edge cases, compatibility, and whether tests cover the change.";
  // The security review is scaled by what the change touches (light, normal, full); without a tier (a broker that sends none) it is the one review it always was.
  if (securityTier !== undefined) return securityTierFocus(securityTier);
  return "Review security boundaries, authorization, input validation, secret exposure, unsafe operations, and data handling. Report only security issues; omit anything else.";
}
