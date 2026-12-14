// Owner decision 2026-12-11: going past a safety check with a typed reason. Two checks can block a task with no way past them (the plan check's blocking problems lock Approve; the login-bypass gate holds a build for a person); a person who may
// decide the task's plan (`planDeciderOf`) may go past either with a reason, recorded with their NAME. This file keeps those records and reads them back, the way `finding-accept.ts` keeps who accepted a finding: the workflow schema is shared
// with Cloud and strict, so the record is a row beside the task, written in the move's own transaction.
//   plan_check    written with the approval's decision (`workflow-subject.ts`); shown on the pull request of every build of the task ("Approved anyway by <name>: <reason>").
//   login_bypass  written when the hold is released (`releaseHold`, below); bound to the diff head (`candidateDigest`) and the findings the person saw; read by the build step's gate (the hold does not come back for these very findings on
//                 this very code) and by the publication (the worker is told which findings were released); shown on the pull request of THAT code ("Hold released by <name>: <reason>").
// Every text is made safe when it is written (redacted, one line); a person who is later erased is not traced from here: the name is the one the person had when they pressed, and `rewriteOverrideBody` writes "a former member" on request.
import {
  INDEX_EXPIRY_ATTRIBUTE, LOGIN_BYPASS_FINDINGS_MAX, LOGIN_BYPASS_KINDS, OVERRIDE_KINDS, approvedAnywayLine, openReviewFindings, holdReleasedLine, queryAll, redactText, when,
  type DocumentKey, type DocumentStore, type LoginBypassFinding, type OverrideKind, type TransactItem, type WorkflowResolveFindingsInput, type WorkflowSnapshot,
} from "@agentx/contracts";
import { createHash } from "node:crypto";
import type { TaskFlowDeps } from "./deps.js";

const KEEP_SECONDS = 400 * 86_400;
const PREFIX = "OVERRIDE#";
const NAME_MAX = 60;

export const overrideKey = (taskId: string, kind: OverrideKind, requestId: string): DocumentKey => ({ pk: `DEVTASK#${taskId}`, sk: `${PREFIX}${kind}#${requestId}` });

/** A person's name as the record keeps it: redacted, one line, cut. */
const shownName = (name: string | undefined): string => redactText(name ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, NAME_MAX);
/** The typed reason as the record keeps it (redacted: a pasted token never reaches a pull request). The caller has checked its length; it is not cut. */
const keptReason = (reason: string): string => redactText(reason).replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim();

/** The digest of a list of lines the person was shown (the plan check's problems, a hold's findings): order and text both count. */
export const listDigestOf = (lines: readonly string[]): string => createHash("sha256").update(JSON.stringify(lines), "utf8").digest("hex");
/** The findings of a hold as the lines the person was shown, and their digest. */
export const findingLinesOf = (files: readonly LoginBypassFinding[]): string[] => files.map((finding) => `${finding.path}\u0000${finding.kind}`);

export interface OverrideRow {
  kind: OverrideKind; taskId: string; requestId: string; personId: string; name: string; reason: string; at: string;
  /** plan_check: the plan version (revision and document digest) and the list of problems the person saw. */
  revision?: number | undefined; artifactDigest?: string | undefined; problemCount?: number | undefined; problemsDigest?: string | undefined;
  /** login_bypass: the diff head the hold was for, and the findings the person saw (empty: the change could not be read). */
  candidateDigest?: string | undefined; files?: readonly LoginBypassFinding[] | undefined;
}

/** The step that keeps one override. Written once, with the move. */
export function overrideItem(row: OverrideRow, now: Date): TransactItem {
  return {
    kind: "put",
    item: {
      ...overrideKey(row.taskId, row.kind, row.requestId), entityType: "TASK_OVERRIDE", overrideKind: row.kind, taskId: row.taskId, requestId: row.requestId, personId: row.personId, name: shownName(row.name), reason: keptReason(row.reason), at: row.at,
      ...(row.revision === undefined ? {} : { revision: row.revision }), ...(row.artifactDigest === undefined ? {} : { artifactDigest: row.artifactDigest }),
      ...(row.problemCount === undefined ? {} : { problemCount: row.problemCount }), ...(row.problemsDigest === undefined ? {} : { problemsDigest: row.problemsDigest }),
      ...(row.candidateDigest === undefined ? {} : { candidateDigest: row.candidateDigest }), ...(row.files === undefined ? {} : { files: row.files.map((file) => ({ path: file.path, kind: file.kind })) }),
      [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(now.getTime() / 1000) + KEEP_SECONDS,
    },
    condition: when.absent(),
  };
}

const KINDS = new Set<string>(LOGIN_BYPASS_KINDS);
function filesOf(value: unknown): LoginBypassFinding[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): LoginBypassFinding[] => {
    const file = entry as { path?: unknown; kind?: unknown };
    return typeof file.path === "string" && typeof file.kind === "string" && KINDS.has(file.kind) ? [{ path: file.path, kind: file.kind as LoginBypassFinding["kind"] }] : [];
  }).slice(0, LOGIN_BYPASS_FINDINGS_MAX);
}

const isText = (value: unknown): value is string => typeof value === "string";

/** One stored override row as the typed row, or undefined for a row that does not read. */
function overrideRowOf(row: Record<string, unknown>, taskId: string): OverrideRow | undefined {
  const kind = row["overrideKind"];
  if (typeof kind !== "string" || !(OVERRIDE_KINDS as readonly string[]).includes(kind)) return undefined;
  const { name, reason, requestId, at, personId } = row;
  if (!isText(name) || !isText(reason) || !isText(requestId) || !isText(at) || !isText(personId)) return undefined;
  const number = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);
  const text = (value: unknown): string | undefined => (isText(value) ? value : undefined);
  const [revision, artifactDigest, problemCount, problemsDigest, candidateDigest] = [number(row["revision"]), text(row["artifactDigest"]), number(row["problemCount"]), text(row["problemsDigest"]), text(row["candidateDigest"])];
  return {
    kind: kind as OverrideKind, taskId, requestId, personId, name, reason, at,
    ...(revision === undefined ? {} : { revision }), ...(artifactDigest === undefined ? {} : { artifactDigest }),
    ...(problemCount === undefined ? {} : { problemCount }), ...(problemsDigest === undefined ? {} : { problemsDigest }),
    ...(candidateDigest === undefined ? {} : { candidateDigest }), ...(row["files"] === undefined ? {} : { files: filesOf(row["files"]) }),
  };
}

/** Every override kept for a task, oldest first. A row that does not read is left out. */
export async function overridesOf(store: Pick<DocumentStore, "get" | "query">, taskId: string): Promise<OverrideRow[]> {
  const rows = await queryAll(store, { pk: `DEVTASK#${taskId}`, sk: { op: "beginsWith", prefix: PREFIX } });
  return rows.flatMap((row) => overrideRowOf(row, taskId) ?? []).sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * The lines for the pull request of this code (and the proof): "Approved anyway by <name>: <reason>" for the plan, and "Hold released by <name>: <reason>" for a hold released for THIS code (`candidateDigest`; a release for other code is
 * not this code's). Never hidden: every one is listed.
 */
export function overrideLinesOf(rows: readonly OverrideRow[], candidateDigest: string | undefined): string[] {
  return rows.flatMap((row) => row.kind === "plan_check" ? [approvedAnywayLine(row.name, row.reason)] : row.kind === "login_bypass" && row.candidateDigest === candidateDigest ? [holdReleasedLine(row.name, row.reason)] : []);
}

/** The kinds of override that are an accepted review finding (K4). They are shown on the task page and the merge card; the pull request already lists each accepted finding with its reason, so they add no override line there. */
export const isFindingAccept = (row: Pick<OverrideRow, "kind">): boolean => row.kind === "finding_accept" || row.kind === "security_finding_accept";

/**
 * K4: one row for each finding the request accepts, with who, when and the reason they gave and whether it is a security finding; bound to the code they accepted it for (a finding accepted for other code is not this code's).
 * Written with the decision, in its transaction. A request that accepts nothing has none.
 */
export function findingAcceptOverrideItems(input: { taskId: string; requestId: string; person: { personId: string; displayName: string }; candidateDigest: string; revision: number; at: string; deps: Pick<TaskFlowDeps, "now">; workflow: WorkflowSnapshot; request: WorkflowResolveFindingsInput }): TransactItem[] {
  const open = new Map(openReviewFindings(input.workflow).map((finding) => [finding.findingId, finding]));
  return input.request.resolutions.filter((resolution) => resolution.action === "ACCEPT").map((resolution, index) => overrideItem({
    kind: open.get(resolution.findingId)?.role === "SECURITY" ? "security_finding_accept" : "finding_accept", taskId: input.taskId, requestId: `${input.requestId}.${String(index + 1)}`, personId: input.person.personId, name: input.person.displayName, reason: resolution.note, at: input.at,
    revision: input.revision, candidateDigest: input.candidateDigest,
  }, input.deps.now?.() ?? new Date()));
}

/** The lines of a task's overrides for the pull request, read from the store; empty when none (or when the read fails: the description is never held back by it, logged by the caller). */
export async function readOverrideLines(store: Pick<DocumentStore, "get" | "query">, taskId: string, candidateDigest: string | undefined): Promise<string[]> {
  return overrideLinesOf(await overridesOf(store, taskId), candidateDigest);
}

/** The override lines as a pull request context part (nothing for none). */
export const overrideContext = (lines: readonly string[]): { overrideLines?: readonly string[] } => (lines.length === 0 ? {} : { overrideLines: lines });

/** What the publication tells the worker of a released hold: the findings (the same file and kind) to pass, and the feature a worker needs to honour them (nothing for no release). */
export function releasedPublication(files: readonly LoginBypassFinding[] | undefined): { payload: { loginBypassReleased?: Array<{ path: string; kind: LoginBypassFinding["kind"] }> }; requires: string[] } {
  if (files === undefined || files.length === 0) return { payload: {}, requires: [] };
  return { payload: { loginBypassReleased: files.map((finding) => ({ path: finding.path, kind: finding.kind })) }, requires: ["publish.loginBypassRelease"] };
}

/** The hold released for this very code, if one was (the newest): what the build step's gate and the publication read. */
export async function releasedHoldOf(store: Pick<DocumentStore, "get" | "query">, taskId: string, candidateDigest: string): Promise<OverrideRow | undefined> {
  const rows = (await overridesOf(store, taskId)).filter((row) => row.kind === "login_bypass" && row.candidateDigest === candidateDigest);
  return rows[rows.length - 1];
}

/**
 * The diff head a login-bypass hold for a change that COULD NOT BE READ is for. The workflow keeps no record of such a hold (its record needs a finding), so the gate notes the head here, beside the task, the moment it holds the build; "Release the
 * hold" binds to it. Best effort: when it cannot be written the hold simply cannot be released from the page (the build stays held, as before).
 */
const heldHeadKey = (taskId: string): DocumentKey => ({ pk: `DEVTASK#${taskId}`, sk: "HOLDHEAD#login_bypass" });
export async function noteHeldHead(store: Pick<DocumentStore, "put">, taskId: string, candidateDigest: string, now: Date): Promise<void> {
  await store.put({ item: { ...heldHeadKey(taskId), entityType: "TASK_HOLD_HEAD", taskId, candidateDigest, at: now.toISOString(), [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(now.getTime() / 1000) + KEEP_SECONDS } });
}
export async function heldHeadOf(store: Pick<DocumentStore, "get">, taskId: string): Promise<string | undefined> {
  const digest = (await store.get(heldHeadKey(taskId)))?.["candidateDigest"];
  return typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest) ? digest : undefined;
}

const OVERRIDE_LINE = /^(Approved anyway by |Hold released by )(.*?): (.*)$/u;
/** A description with the name in every override line made "a former member" (an erased person is never named). Idempotent. */
export function rewriteOverrideBody(body: string): string {
  return body.split("\n").map((line) => { const match = OVERRIDE_LINE.exec(line); return match === null || match[2] === "a former member" ? line : `${match[1]}a former member: ${match[3]}`; }).join("\n");
}
