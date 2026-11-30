// Rovara's own save of a clean repository (SAVE): when a Get ready run ends a repository `ok`, proved on a clean copy, with nothing asked of a person and every line from the repository's own files, the run's lines are saved
// at once as the repository's next revision (`via: auto_save`). Anything AI-written, anything that needs a person, anything that would take back a person's own saved line waits for a person's Save instead.
//
// "Clean" is decided in ONE pure function (`mayAutoSave`), asked twice: before the write, and again inside the write against the revision that is current THEN (a Save that landed in between makes it stale, never
// overwritten). The HTTP door can never say `auto_save`: only this file gives that word. Called best-effort from the repository's row (`recordRepoResult`): a failure here leaves the draft for a person and never
// fails the run's report.
//
// Trust: `verified` and `outcome` are the worker harness's own clean-copy run (SESSION's trust boundary), never the agent's word; this file is only as honest as that run. What the AI EDITED is the broker's word (review.ts, on the row).
//
// A repository whose saved revision names a project secret is never auto-saved (it would drop the names), and `writeRevision` refuses `secrets` on an `auto_save` revision (secret-lines.ts).
import { agentXError, type DocumentKey } from "@agentx/contracts";
import type { EnvironmentCheck, EnvironmentLine, EnvironmentRevision, EnvironmentSaved, EnvironmentSource } from "@preplabsai/rovara-code-api";
import { environmentRepoRowKey } from "../setup-agent/keys.js";
import { refuseLine, refuseSelection, writeRevision, type EnvironmentWrite, type NoTests, type RevisionLines, type SaveEnvironmentDeps } from "./save.js";
import { copySource, sameCheckFields } from "./session-lines.js";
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
  /** What the AI edited against the repository's files and the saved revision (review.ts); any item here waits for a person. */
  review?: { items: readonly unknown[]; more?: number | undefined } | undefined;
}

export type AutoSaveResult = { saved: EnvironmentSaved } | { skipped: "not_clean" | "unchanged" | "stale" | "refused" };

/** Which line sources are the repository's own files, and which an earlier save may already hold (and so are not Rovara's new writing). */
const OWN_FILES = new Set(["scan", "ci"]);
const HELD_BEFORE = new Set(["scan", "ci", "person", "learned"]);
const kindOf = (source: unknown): string => copySource(source)?.kind ?? "unknown";
type Line = { text: string; id?: string | undefined; source?: unknown };
const same = (a: Line, b: Line): boolean => a.text === b.text && a.id === b.id;

/** The saved lines keep their order (install order matters); lines the saved revision lacks are judged elsewhere. */
const inOrder = (now: readonly Line[], before: readonly Line[]): boolean => {
  const kept = now.filter((line) => before.some((old) => same(line, old)));
  return before.every((old, index) => same(kept[index] ?? { text: "\0" }, old));
};

/** The row's own conditions, before any saved revision is looked at. */
function rowIsClean(row: AutoSaveRow): boolean {
  return row.outcome === "ok" && row.reason === undefined && row.verified === true && row.asks.length === 0 && row.carriedFrom === undefined && (row.change === "new" || row.change === "differs_from_saved");
}

/**
 * Whether the row's lines may be saved without a person, given the revision that is saved now (`parent`, undefined when none). Rovara saves only what the repository's own files say, proved: so the AI changed NOTHING.
 *   - no line of the saved revision is taken out, whoever saved it (a person's click on a session Save included);
 *   - no scan line is dropped, no scan check's fields changed, no "no automated tests" claim (the row's `review` lists every such edit, and is empty);
 *   - every line is from the repository's files or equal to one an earlier save holds (never Rovara's own writing), and a check kept from the saved revision has the saved revision's fields.
 * AI spend alone does not block (an AI that only diagnosed and changed nothing is fine to save).
 */
export function mayAutoSave(row: AutoSaveRow, parent: EnvironmentRevision | undefined): boolean {
  if (!rowIsClean(row) || row.noAutomatedTests !== undefined || (row.review?.items.length ?? 0) > 0 || (row.review?.more ?? 0) > 0) return false;
  if (row.install.length === 0 && row.checks.length === 0) return false;
  // SECRETS: Rovara's own save never writes a secret, and must not silently drop the names a person's line carries (the row's lines have none): such a repository waits for a person's Save.
  if ((parent?.install ?? []).some((line) => (line.secrets?.length ?? 0) > 0)) return false;
  const lists: Array<[readonly Line[], readonly Line[]]> = [[row.install, parent?.install ?? []], [row.checks, parent?.checks ?? []]];
  // With a saved revision, every line must already be in it: a line it lacks (a person may have taken it out) is an edit, even when the repository's own files bring it back. Only a first save takes lines straight from the files.
  const kept = lists.every(([now, before]) => before.every((old) => now.some((line) => same(line, old)))
    && now.every((line) => parent === undefined ? OWN_FILES.has(kindOf(line.source)) : before.some((old) => same(line, old) && HELD_BEFORE.has(kindOf(old.source)))))
    && inOrder(row.install, parent?.install ?? []);
  return kept && row.checks.every((check) => { const old = parent?.checks.find((saved) => saved.id === check.id && saved.text === check.text); return old === undefined || sameCheckFields(old, check); });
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
        return linesOfRow(row, input, parent);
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
function linesOfRow(row: AutoSaveRow, input: EnvironmentWrite, parent: EnvironmentRevision | undefined): RevisionLines {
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
    // What a person set on an unchanged check (its own time limit) and what Code measured (its baseline) stay with it: the run never reports them.
    const held = parent?.checks.find((saved) => saved.id === check.id && saved.text === check.text);
    const limit = rest.timeoutSeconds ?? held?.timeoutSeconds;
    return { id: rest.id, label: rest.label, text: rest.text, ...(rest.kind === undefined ? {} : { kind: rest.kind }), ...(rest.reportPath === undefined ? {} : { reportPath: rest.reportPath }), ...(rest.coveragePath === undefined ? {} : { coveragePath: rest.coveragePath }),
      ...(rest.sarifPath === undefined ? {} : { sarifPath: rest.sarifPath }), ...(rest.selectArgs === undefined ? {} : { selectArgs: rest.selectArgs }), ...(limit === undefined ? {} : { timeoutSeconds: limit }), ...(held?.baseline === undefined ? {} : { baseline: held.baseline }), source: own };
  });
  const claim: NoTests | undefined = row.noAutomatedTests === undefined ? undefined : { at: row.noAutomatedTests.at, looked: [...row.noAutomatedTests.looked] };
  return { install, checks, noAutomatedTests: claim, proved: true };
}
