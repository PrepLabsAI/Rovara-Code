// Rovara's own save of a clean repository (SAVE): when a Get ready run ends a repository `ok`, proved on a clean copy, with nothing asked of a person and every line from the repository's own files, the run's lines are saved
// at once as the repository's next revision (`via: auto_save`). Anything AI-written, anything that needs a person, anything that would take back a person's own saved line waits for a person's Save instead.
//
// "Clean" is decided in ONE pure function (`mayAutoSave`), asked twice: before the write, and again inside the write against the revision that is current THEN (a Save that landed in between makes it stale, never
// overwritten). The HTTP door can never say `auto_save`: only this file gives that word. Called best-effort from the repository's row (`recordRepoResult`): a failure here leaves the draft for a person and never
// fails the run's report.
//
// A repository whose saved revision names a project secret is never auto-saved (it would drop the names), and `writeRevision` refuses `secrets` on an `auto_save` revision (secret-lines.ts).
import { agentXError, type DocumentKey } from "@agentx/contracts";
import type { EnvironmentCheck, EnvironmentLine, EnvironmentRevision, EnvironmentSaved, EnvironmentSource } from "@preplabsai/rovara-code-api";
import { environmentRepoRowKey } from "../setup-agent/keys.js";
import { refuseLine, refuseSelection, writeRevision, type EnvironmentWrite, type NoTests, type RevisionLines, type SaveEnvironmentDeps } from "./save.js";
import { copySource } from "./session-lines.js";
import type { DraftCheck } from "./save-draft.js";

/** The part of a repository's row an auto-save reads. */
export interface AutoSaveRow {
  repo: string;
  outcome: string;
  reason?: string | undefined;
  verified: boolean;
  asks: readonly unknown[];
  change?: string | undefined;
  baseRevision?: number | undefined;
  carriedFrom?: string | undefined;
  install: ReadonlyArray<{ text: string; source?: unknown }>;
  checks: readonly DraftCheck[];
  noAutomatedTests?: { at: string; looked: readonly string[] } | undefined;
}

export type AutoSaveResult = { saved: EnvironmentSaved } | { skipped: "not_clean" | "unchanged" | "stale" | "refused" };

/** Which line sources are the repository's own files, and which an earlier save may already hold (and so are not Rovara's new writing). */
const OWN_FILES = new Set(["scan", "ci"]);
const HELD_BEFORE = new Set(["scan", "ci", "person", "learned"]);
const kindOf = (source: unknown): string => copySource(source)?.kind ?? "unknown";
type Line = { text: string; id?: string | undefined; source?: unknown };
const same = (a: Line, b: Line): boolean => a.text === b.text && a.id === b.id;

/** The row's own conditions, before any saved revision is looked at. */
function rowIsClean(row: AutoSaveRow): boolean {
  return row.outcome === "ok" && row.reason === undefined && row.verified === true && row.asks.length === 0 && row.carriedFrom === undefined && (row.change === "new" || row.change === "differs_from_saved");
}

/**
 * Whether the row's lines may be saved without a person, given the revision that is saved now (`parent`, undefined when none). Every line must come from the repository's files, or be a line an earlier save already holds
 * (not one Rovara wrote), and no line a person saved may be dropped.
 */
export function mayAutoSave(row: AutoSaveRow, parent: EnvironmentRevision | undefined): boolean {
  if (!rowIsClean(row)) return false;
  // SECRETS: Rovara's own save never writes a secret, and must not silently drop the names a person's line carries (the row's lines have none): such a repository waits for a person's Save.
  if ((parent?.install ?? []).some((line) => (line.secrets?.length ?? 0) > 0)) return false;
  const lists: Array<[readonly Line[], readonly Line[]]> = [[row.install, parent?.install ?? []], [row.checks, parent?.checks ?? []]];
  return lists.every(([now, before]) => now.every((line) => OWN_FILES.has(kindOf(line.source)) || before.some((old) => same(line, old) && HELD_BEFORE.has(kindOf(old.source))))
    && before.every((old) => kindOf(old.source) !== "person" || now.some((line) => same(line, old))));
}

class NotClean extends Error {}

/** Saves the row's lines as the repository's next revision when they are clean; otherwise says why not, and writes nothing. Store faults are thrown. */
export async function autoSaveEnvironment(deps: SaveEnvironmentDeps, input: EnvironmentWrite & { taskId: string; row: AutoSaveRow }): Promise<AutoSaveResult> {
  const { row, taskId } = input;
  if (row.change === "same_as_saved") return { skipped: "unchanged" };
  if (!rowIsClean(row)) return { skipped: "not_clean" };
  const key: DocumentKey = environmentRepoRowKey({ orgId: input.orgId, project: input.project, taskId }, row.repo);
  try {
    const saved = await writeRevision(deps, input, {
      expected: row.baseRevision ?? 0, via: "auto_save", savedBy: { kind: "agent", id: taskId }, actor: { type: "agent", id: "get-ready" }, details: { via: "auto_save", taskId }, draft: { key },
      lines: (parent) => {
        if (!mayAutoSave(row, parent)) throw new NotClean();
        return linesOfRow(row, input);
      },
    });
    return { saved };
  } catch (error) {
    if (error instanceof NotClean) return { skipped: "not_clean" };
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "CHANGE_STALE") return { skipped: "stale" };
    if (code === "CONFIG_INVALID") return { skipped: "refused" };
    throw error;
  }
}

/** The row's lines as the revision's, each re-checked as a line of a source that is not the person's. The sources are the row's (the broker's own record of where each line came from). */
function linesOfRow(row: AutoSaveRow, input: EnvironmentWrite): RevisionLines {
  const source = (value: unknown): EnvironmentSource => copySource(value) ?? { kind: "unknown" };
  const install = row.install.map((line, index): EnvironmentLine => { const own = source(line.source); refuseLine(line.text, input.repository, own, `install.${index}.text`); return { text: line.text, source: own }; });
  const ids = new Set<string>();
  const checks = row.checks.map((check, index): EnvironmentCheck => {
    if (ids.has(check.id)) throw agentXError("CONFIG_INVALID", `checks.${index}.id: this id is used twice`);
    ids.add(check.id);
    const own = source(check.source);
    refuseSelection(check, refuseLine(check.text, input.repository, own, `checks.${index}.text`), index);
    const { source: _source, ...rest } = check;
    void _source;
    return { id: rest.id, label: rest.label, text: rest.text, ...(rest.kind === undefined ? {} : { kind: rest.kind }), ...(rest.reportPath === undefined ? {} : { reportPath: rest.reportPath }), ...(rest.coveragePath === undefined ? {} : { coveragePath: rest.coveragePath }),
      ...(rest.sarifPath === undefined ? {} : { sarifPath: rest.sarifPath }), ...(rest.selectArgs === undefined ? {} : { selectArgs: rest.selectArgs }), ...(rest.timeoutSeconds === undefined ? {} : { timeoutSeconds: rest.timeoutSeconds }), source: own };
  });
  const claim: NoTests | undefined = row.noAutomatedTests === undefined ? undefined : { at: row.noAutomatedTests.at, looked: [...row.noAutomatedTests.looked] };
  return { install, checks, noAutomatedTests: claim, proved: true };
}
