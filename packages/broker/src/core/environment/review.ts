// What a person must look at before a draft is saved (SAVE, owner 2026-11-30): the edits the AI made against what the repository's files (the scan), or the saved revision the run started from, said. Built once, on the
// row, where the scan, the saved record and the worker's report are all in hand; read back on the session view and on the Environment read of a repository whose draft nobody has saved.
//   removed  a line or check the saved revision (else the scan) held, that the run left out
//   changed  a check whose command changed under the same id, or one that kept its command but changed what it reports or selects
//   added    a line or check only the AI vouches for (its source is `agent`)
//   claim    "no automated tests", said by the AI
// A person's own earlier choice is not an AI edit: a scan line the saved revision left out is not "removed" when the run leaves it out too. Fixed words only (code-api ENVIRONMENT_REVIEW_WORDS); the AI's reason is a
// one-line text the redactor leaves as it is. Bounded: ENVIRONMENT_REVIEW_MAX items, the rest counted.
import { redactText, type DocumentStore, type OrgId } from "@agentx/contracts";
import { ENVIRONMENT_REVIEW_MAX, ENVIRONMENT_REVIEW_WORDS, EnvironmentReviewSchema, SESSION_SOURCE_WORDS, type EnvironmentReview, type EnvironmentReviewItem, type ScanRepo } from "@preplabsai/rovara-code-api";
import { environmentRepoRowKey, setupAgentKey } from "../environment/keys.js";
import { copySource, sameCheckFields, type BaseRecord } from "./session-lines.js";

type Sourced = { text: string; id?: string; source?: unknown };
const TEXT_MAX = 160;
const WHY_MAX = 200;
/** Redact FIRST, then clip: a value cut in two by the clip would no longer match the redactor. */
const clip = (text: string): string => { const safe = redactText(text); return safe.length > TEXT_MAX ? `${safe.slice(0, TEXT_MAX)}...` : safe; };
/** A reason is kept only when the redactor leaves it as it is (a worker's text that looks like a value is dropped, never shown). */
export const oneReason = (why: unknown): string | undefined => (typeof why === "string" && why.trim() !== "" && why.length <= WHY_MAX && redactText(why) === why && !/[\r\n`]/u.test(why) ? why.trim() : undefined);

const fromOf = (line: { source?: unknown }): NonNullable<EnvironmentReviewItem["from"]> => {
  const source = copySource(line.source);
  return source === undefined ? { kind: "unknown" } : { kind: source.kind, ...("file" in source && typeof source.file === "string" ? { file: source.file } : {}) };
};
const fromWords = (from: NonNullable<EnvironmentReviewItem["from"]>): string => (from.file !== undefined ? `from ${from.file}` : (SESSION_SOURCE_WORDS as Record<string, string>)[from.kind] ?? SESSION_SOURCE_WORDS.unknown);
const CHECK_FIELD_WORDS: Array<[string, string]> = [["id", "id"], ["label", "name"], ["kind", "kind"], ["reportPath", "report path"], ["coveragePath", "coverage path"], ["sarifPath", "SARIF path"], ["selectArgs", "test selection"]];
const changedFields = (before: object, now: object): string => CHECK_FIELD_WORDS.filter(([field]) => JSON.stringify((before as Record<string, unknown>)[field] ?? null) !== JSON.stringify((now as Record<string, unknown>)[field] ?? null)).map(([, word]) => word).join(", ");

/** A line's identity: a check by id and command, an install line by its text. */
const keyOf = (line: Sourced): string => (line.id === undefined ? line.text : `${line.id}\u0000${line.text}`);
/** The lines of `list` beyond the number `other` holds of the same line (a repeated line counts each time). */
function surplus(list: ReadonlyArray<Sourced>, other: ReadonlyArray<Sourced>): Sourced[] {
  const left = new Map<string, number>();
  for (const line of other) left.set(keyOf(line), (left.get(keyOf(line)) ?? 0) + 1);
  return list.filter((line) => { const n = left.get(keyOf(line)) ?? 0; left.set(keyOf(line), n - 1); return n <= 0; });
}
/** The lines both lists hold, when they stand in another order now (install and check order both matter). */
function reordered(before: ReadonlyArray<Sourced>, now: ReadonlyArray<Sourced>): { before: string; now: string } | undefined {
  const kept = (list: ReadonlyArray<Sourced>, other: ReadonlyArray<Sourced>): Sourced[] => { const extra = new Set(surplus(list, other)); return list.filter((line) => !extra.has(line)); };
  const was = kept(before, now);
  const is = kept(now, before);
  return was.length === is.length && was.some((line, index) => keyOf(line) !== keyOf(is[index]!)) ? { before: clip(was.map((line) => line.text).join(" ; ")), now: clip(is.map((line) => line.text).join(" ; ")) } : undefined;
}

export interface ReviewBasis {
  scan: ScanRepo | undefined;
  base: BaseRecord;
  install: ReadonlyArray<Sourced>;
  checks: ReadonlyArray<Sourced & { label?: string }>;
  noAutomatedTests: boolean;
  /** The AI's one-line reason per line or check text, when it gave one. */
  why: ReadonlyMap<string, string>;
}

type Push = (kind: EnvironmentReviewItem["kind"], area: EnvironmentReviewItem["area"], text: string, words: string, extra?: Partial<EnvironmentReviewItem>) => void;
interface Context { basis: ReviewBasis; item: Push; reference: (where: "install" | "checks") => ReadonlyArray<Sourced>; why: (text: string) => string | undefined }
const reasonOf = (reason: string | undefined): { why?: string } => (reason === undefined ? {} : { why: reason });

/** Lines the saved version (else the scan) held that the run left out, and checks that changed; returns what it paired up. */
function takenOut(ctx: Context, addedChecks: ReadonlyArray<Sourced>): Set<Sourced> {
  const { basis, item, reference, why } = ctx;
  const gone = (where: "install" | "checks", kept: ReadonlyArray<Sourced>) => surplus(reference(where), kept);
  const removedChecks = gone("checks", basis.checks);
  // A removed and an added check with the same id are ONE change of command.
  const pairs = removedChecks.flatMap((old) => { const now = addedChecks.find((candidate) => candidate.id === old.id && old.id !== undefined); return now === undefined ? [] : [{ old, now }]; });
  const paired = new Set<Sourced>(pairs.flatMap((pair) => [pair.old, pair.now]));
  const reasonNoTests = basis.noAutomatedTests ? ENVIRONMENT_REVIEW_WORDS.noTests : undefined;
  const removed = (area: "install" | "check", old: Sourced, reason: string | undefined): void => { const from = fromOf(old); item("removed", area, old.text, ENVIRONMENT_REVIEW_WORDS.removed(area, clip(old.text), fromWords(from), reason), { from, ...reasonOf(reason) }); };
  for (const old of removedChecks) if (!paired.has(old)) removed("check", old, why(old.text) ?? reasonNoTests);
  for (const old of gone("install", basis.install)) removed("install", old, why(old.text));
  for (const { old, now } of pairs) { const from = fromOf(old); const reason = why(now.text); item("changed", "check", now.text, ENVIRONMENT_REVIEW_WORDS.changed(clip(now.text), clip(old.text), fromWords(from), reason), { before: clip(old.text), from, ...reasonOf(reason) }); }
  // The same command with other fields than the saved revision's (else the scan's) check.
  for (const now of basis.checks) {
    const old = reference("checks").find((line) => keyOf(line) === keyOf(now));
    if (old === undefined || sameCheckFields(old, now)) continue;
    const from = fromOf(old); const reason = why(now.text);
    item("changed", "check", now.text, ENVIRONMENT_REVIEW_WORDS.changedFields(clip(now.text), changedFields(old, now) || "settings", fromWords(from), reason), { from, ...reasonOf(reason) });
  }
  if (basis.noAutomatedTests && removedChecks.length === 0) item("added", "claim", "", ENVIRONMENT_REVIEW_WORDS.claim);
  return paired;
}

/** EVERY copy of a line beyond what the reference holds, whatever its source (a person may have taken it out on purpose; the AI may have doubled a line the repository's files hold once): each is an edit to review. */
const newLines = (where: ReadonlyArray<Sourced>, ref: ReadonlyArray<Sourced>): Sourced[] => surplus(where, ref);

function added(ctx: Context, area: "install" | "check", line: Sourced): void {
  const reason = ctx.why(line.text);
  // The AI wrote it, or it is one more copy of a line the reference already holds (the AI's doing, whatever the copied source says).
  const another = ctx.reference(area === "check" ? "checks" : "install").some((old) => keyOf(old) === keyOf(line));
  if (another || copySource(line.source)?.kind === "agent") { ctx.item("added", area, line.text, ENVIRONMENT_REVIEW_WORDS.added(area, clip(line.text), reason), reasonOf(reason)); return; }
  const from = fromOf(line);
  ctx.item("added", area, line.text, ENVIRONMENT_REVIEW_WORDS.addedFrom(area, clip(line.text), fromWords(from), reason), { from, ...reasonOf(reason) });
}

/** The edits of one repository's row, or undefined when the AI changed nothing. */
export function reviewOf(basis: ReviewBasis): EnvironmentReview | undefined {
  const { scan, base } = basis;
  const reference = (where: "install" | "checks"): ReadonlyArray<Sourced> => (base.state === "ok" ? base.lines[where] : (scan?.[where] as ReadonlyArray<Sourced> | undefined) ?? []);
  const items: EnvironmentReviewItem[] = [];
  // Everything shown goes through the redactor (a stored line cannot hold a value today; this is the second guard).
  const item: Push = (kind, area, text, words, extra = {}) => { items.push({ kind, area, text: clip(text), ...(extra.before === undefined ? extra : { ...extra, before: clip(extra.before) }), words: redactText(words) }); };
  const ctx: Context = { basis, item, reference, why: (text) => basis.why.get(text) };
  const addedChecks = newLines(basis.checks, reference("checks"));
  const paired = takenOut(ctx, addedChecks);
  for (const line of newLines(basis.install, reference("install"))) added(ctx, "install", line);
  for (const line of addedChecks) if (!paired.has(line)) added(ctx, "check", line);
  const order = reordered(reference("install"), basis.install);
  if (order !== undefined) item("changed", "install", order.now, ENVIRONMENT_REVIEW_WORDS.reordered, { before: order.before });
  const checkOrder = reordered(reference("checks"), basis.checks);
  if (checkOrder !== undefined) item("changed", "check", checkOrder.now, ENVIRONMENT_REVIEW_WORDS.reorderedChecks, { before: checkOrder.before });
  if (items.length === 0) return undefined;
  return { items: items.slice(0, ENVIRONMENT_REVIEW_MAX), more: Math.max(0, items.length - ENVIRONMENT_REVIEW_MAX) };
}

/** The review waiting on a repository: the latest Get ready run's row for it, when that row is not saved yet and was made against the revision that is current now. Nothing for any other case. Reads two items. */
export async function pendingReview(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string, repo: string, currentRevision: number): Promise<EnvironmentReview | undefined> {
  const pointer = await store.get(setupAgentKey(orgId, project));
  const taskId = pointer?.["entityType"] === "SETUP_AGENT" && pointer["orgId"] === orgId && typeof pointer["taskId"] === "string" ? pointer["taskId"] : undefined;
  if (taskId === undefined) return undefined;
  const item = await store.get(environmentRepoRowKey({ orgId, project, taskId }, repo));
  const row = item?.["row"] as { review?: unknown; baseRevision?: unknown; carriedFrom?: unknown } | undefined;
  if (item === undefined || item["entityType"] !== "ENV_SESSION_REPO" || item["orgId"] !== orgId || item["project"] !== project || item["savedAs"] !== undefined || row === undefined || row.carriedFrom !== undefined) return undefined;
  const made = typeof row.baseRevision === "number" ? row.baseRevision : 0;
  if (made !== currentRevision) return undefined;
  const parsed = EnvironmentReviewSchema.safeParse(row.review);
  return parsed.success && parsed.data.items.length > 0 ? parsed.data : undefined;
}
