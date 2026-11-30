// What a Get ready run starts from, and where each line's source comes from (SESSION-2).
//
// A repository's first lines are the saved Environment (`record`), the earlier run's draft when that is newer than the record (`draft`, a Continue only), or the free scan. The lines are NEVER put on the task: the descriptor
// holds `{revision, digest}` (or the earlier run's task id), and the worker PULLS the lines through the `lines` callback, answered from that pinned revision or row. A save that lands after the start does not change them.
//
// A line's source is the broker's word. For each line the worker reports, in its own list only (install against install, checks against checks): the base record's line with the same text keeps its source; else a scan match
// (scan or CI, with its redacted quote); else the earlier row's line keeps its source; else `agent`. So a line a person saved never reads "added by Rovara" after Update with Rovara.
import { queryAll, redactText, type DocumentStore } from "@agentx/contracts";
import type { SESSION_CHANGES, ScanRepo } from "@preplabsai/rovara-code-api";
import { environmentRepoRowKey, environmentRepoRowPrefix, setupPartition, type RunScope } from "../setup-agent/keys.js";
import type { EnvironmentRunDescriptor } from "../task-flow/records.js";
import { readPinnedRevision } from "./store.js";

export type LineSource = { kind: "scan" | "ci"; detector?: string; file?: string; quote?: string } | { kind: "agent" } | { kind: "person" } | { kind: "learned"; taskId?: string };
export type Change = (typeof SESSION_CHANGES)[number];

/** Lines with their sources, as a saved revision or an earlier row holds them (read tolerantly). */
export interface KnownLines { install: ReadonlyArray<{ text: string; source?: unknown }>; checks: ReadonlyArray<{ text: string; source?: unknown }> }
/** What a repository's saved record was when the run started: its lines, or why there are none. */
export type BaseRecord = { state: "none" } | { state: "unreadable" } | { state: "ok"; lines: KnownLines };

/** The lines the worker is given to start from: text and the check's own fields, never a source. */
export interface StartLines { state: "ok" | "none"; install: Array<{ text: string }>; checks: Array<Record<string, unknown>> }
const NO_LINES: StartLines = { state: "none", install: [], checks: [] };

type RepoPin = EnvironmentRunDescriptor["repos"][number];

/** A source copied from a record or an earlier row: only the members a source has, the quote through the redactor again (a quote that changes is dropped). Anything else reads as no source. */
export function copySource(source: unknown): LineSource | undefined {
  if (typeof source !== "object" || source === null) return undefined;
  const value = source as { kind?: unknown; taskId?: unknown };
  if (value.kind === "scan" || value.kind === "ci") return foundSource(source, value.kind);
  if (value.kind === "person" || value.kind === "agent") return { kind: value.kind };
  if (value.kind === "learned") return { kind: "learned", ...(typeof value.taskId === "string" ? { taskId: value.taskId.slice(0, 80) } : {}) };
  return undefined;
}

type FoundSource = { detector?: unknown; file?: unknown; quote?: unknown };
/** What a scan or CI source keeps: where it was found, and its quote only when the redactor leaves it as it is. */
function foundSource(value: FoundSource, kind: "scan" | "ci"): LineSource {
  const quote = typeof value.quote === "string" && redactText(value.quote) === value.quote ? value.quote : undefined;
  return { kind, ...(typeof value.detector === "string" ? { detector: value.detector } : {}), ...(typeof value.file === "string" ? { file: value.file } : {}), ...(quote === undefined ? {} : { quote }) };
}

// A check is the same check when its id AND command match (a second check that only shares the command is another check); an install line has no id.
const sourceIn = (lines: ReadonlyArray<{ text: string; id?: string; source?: unknown }> | undefined, text: string, id?: string): LineSource | undefined => copySource(lines?.find((line) => line.text === text && line.id === id)?.source);
const scanSourceIn = (scan: ScanRepo | undefined, where: "install" | "checks", text: string, id?: string): LineSource | undefined => {
  const found = sourceIn(scan?.[where], text, id);
  return found?.kind === "scan" || found?.kind === "ci" ? found : undefined;
};

/** The sources a run's lines may take, in the order they are looked at. */
export interface SourceBasis { scan: ScanRepo | undefined; base: BaseRecord | undefined; earlier: KnownLines | undefined }

/** One line's source: the saved record's, else the scan's, else the earlier row's, else the agent's. */
export function sourceOf(basis: SourceBasis, where: "install" | "checks", text: string, id?: string): LineSource {
  const saved = basis.base?.state === "ok" ? sourceIn(basis.base.lines[where], text, id) : undefined;
  return saved ?? scanSourceIn(basis.scan, where, text, id) ?? sourceIn(basis.earlier?.[where], text, id) ?? { kind: "agent" };
}

/** How the lines a run ended with compare with the record it was made against: nothing saved, the same text in the same order, or different. Undefined when the record could not be read. */
export function changeOf(base: BaseRecord, install: ReadonlyArray<{ text: string }>, checks: ReadonlyArray<{ text: string }>): Change | undefined {
  if (base.state === "unreadable") return undefined;
  if (base.state === "none") return "new";
  const same = (a: ReadonlyArray<{ text: string }>, b: ReadonlyArray<{ text: string }>): boolean => a.length === b.length && a.every((line, index) => line.text === b[index]!.text);
  return same(base.lines.install, install) && same(base.lines.checks, checks) ? "same_as_saved" : "differs_from_saved";
}

/** The fields of a check that say WHAT it runs and reports (not its source, result, limit or baseline): two checks with the same text and these equal are the same check. */
const CHECK_FIELDS = ["id", "label", "kind", "reportPath", "coveragePath", "sarifPath", "selectArgs"] as const;
export const sameCheckFields = (a: object, b: object): boolean => CHECK_FIELDS.every((field) => JSON.stringify((a as Record<string, unknown>)[field] ?? null) === JSON.stringify((b as Record<string, unknown>)[field] ?? null));

/** The saved record a run was pinned to, read again. A store fault or a row that does not read is `unreadable`, never "nothing saved". */
export async function baseRecordOf(store: Pick<DocumentStore, "get">, scope: Omit<RunScope, "taskId">, repo: string, pin: RepoPin["base"]): Promise<BaseRecord> {
  if (pin === undefined) return { state: "none" };
  try {
    const revision = await readPinnedRevision(store, scope.orgId, scope.project, repo, pin.revision, pin.digest);
    return revision === undefined ? { state: "unreadable" } : { state: "ok", lines: { install: revision.install, checks: revision.checks } };
  } catch { return { state: "unreadable" }; }
}

/** One row of a run as stored, read for its lines only (any shape that does not read gives no lines). */
export async function earlierLinesOf(store: Pick<DocumentStore, "get">, scope: RunScope, repo: string): Promise<KnownLines | undefined> {
  const item = await store.get(environmentRepoRowKey(scope, repo));
  const row = item?.["row"] as { install?: unknown; checks?: unknown } | undefined;
  if (item === undefined || item["taskId"] !== scope.taskId || item["orgId"] !== scope.orgId || item["project"] !== scope.project || !Array.isArray(row?.install) || !Array.isArray(row.checks)) return undefined;
  return { install: row.install as KnownLines["install"], checks: row.checks as KnownLines["checks"] };
}

const checkOf = (check: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const key of ["id", "label", "text", "kind", "reportPath", "coveragePath", "sarifPath", "selectArgs"]) if (check[key] !== undefined) out[key] = check[key];
  return out;
};

/** The lines a repository of the run starts from (`GET lines` for the worker): the pinned record's, or the earlier row's. Nothing for a scan start. A pinned record that cannot be read throws, so the worker answers honestly from its own scan. */
export async function startLinesOf(store: Pick<DocumentStore, "get">, scope: RunScope, pin: RepoPin | undefined): Promise<StartLines> {
  if (pin === undefined) return NO_LINES;
  let known: KnownLines | undefined;
  if (pin.startedFrom === "record" && pin.base !== undefined) {
    const revision = await readPinnedRevision(store, scope.orgId, scope.project, pin.repo, pin.base.revision, pin.base.digest);
    known = revision === undefined ? undefined : { install: revision.install, checks: revision.checks };
  } else if (pin.startedFrom === "draft" && pin.draftFrom !== undefined) {
    known = await earlierLinesOf(store, { ...scope, taskId: pin.draftFrom }, pin.repo);
  }
  if (known === undefined) return NO_LINES;
  return { state: "ok", install: known.install.map((line) => ({ text: line.text })), checks: known.checks.map((check) => checkOf(check as Record<string, unknown>)) };
}

/** Every row of a run, in the order the store holds them (for reading an earlier run's rows at a Continue). */
export async function rowItemsOf(store: Pick<DocumentStore, "query">, scope: RunScope) {
  return queryAll(store, { pk: setupPartition(scope.orgId, scope.project), sk: { op: "beginsWith", prefix: environmentRepoRowPrefix(scope.taskId) } });
}
