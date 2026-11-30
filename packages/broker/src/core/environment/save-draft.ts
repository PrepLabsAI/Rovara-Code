// The draft a Save may start from (SAVE): one repository's row of a Get ready run (`REPO#<task>#<repo>`, written once by the broker from the worker's `repo_result`), read for its lines, the revision it was made against
// and whether it was saved already. The row is the broker's own record: its sources were assigned by the broker (from SCAN's memo at the row's commit) when it was written, so a line equal to the row's takes the row's source.
import { agentXError, type DocumentKey, type DocumentStore, type OrgId } from "@agentx/contracts";
import { ENVIRONMENT_WORDS, type EnvironmentCheck, type EnvironmentSource } from "@preplabsai/rovara-code-api";
import { environmentRepoRowKey } from "../setup-agent/keys.js";
import { copySource } from "./session-lines.js";

/** A line of a draft or of a saved revision, for finding the source of an equal line. */
type Sourced = { source?: unknown };

export interface DraftCheck { id: string; label: string; text: string; kind?: EnvironmentCheck["kind"]; reportPath?: string; coveragePath?: string; sarifPath?: string; selectArgs?: string[]; timeoutSeconds?: number; source?: unknown }

/** What a Save of a draft needs of the row. */
export interface Draft {
  taskId: string;
  key: DocumentKey;
  /** The saved revision the run made it against (0 when nothing was saved). */
  baseRevision: number;
  install: ReadonlyArray<{ text: string; source?: unknown }>;
  checks: readonly DraftCheck[];
  noAutomatedTests?: { at: string; looked: string[] } | undefined;
  /** The run proved these lines on a clean copy (the row is `ok` and `verified`). */
  proved: boolean;
  /** The package tokens and values the run asked for and nobody gave: names only. */
  pending: Array<{ kind: "token" | "secret"; name?: string }>;
}

const NO_DRAFT = "draft: this run has no draft of this repository";
const NOT_SAVABLE = "draft: a repository that could not get ready has nothing to save; edit it by hand instead";

/** The draft of `repo` in run `taskId` of this project. A row of another company, project or run, one that does not read, or a repository that failed is refused; one that was saved already is stale (saved once). */
export async function readDraft(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string, repo: string, taskId: string): Promise<Draft> {
  const key = environmentRepoRowKey({ orgId, project, taskId }, repo);
  const item = await store.get(key);
  const row = item?.["row"] as Record<string, unknown> | undefined;
  if (item === undefined || item["entityType"] !== "ENV_SESSION_REPO" || item["orgId"] !== orgId || item["project"] !== project || item["taskId"] !== taskId || row === undefined || row["repo"] !== repo || !Array.isArray(row["install"]) || !Array.isArray(row["checks"])) throw agentXError("CONFIG_INVALID", NO_DRAFT);
  if (row["outcome"] === "failed") throw agentXError("CONFIG_INVALID", NOT_SAVABLE);
  if (item["savedAs"] !== undefined) throw agentXError("CHANGE_STALE", ENVIRONMENT_WORDS.stale);
  const base = row["baseRevision"];
  const claim = row["noAutomatedTests"] as { at?: unknown; looked?: unknown } | undefined;
  return {
    taskId, key, pending: pendingOf(row["asks"]), proved: row["outcome"] === "ok" && row["verified"] === true, baseRevision: typeof base === "number" && Number.isSafeInteger(base) && base >= 0 ? base : 0,
    install: row["install"] as Draft["install"], checks: row["checks"] as Draft["checks"],
    ...(typeof claim?.at === "string" && Array.isArray(claim.looked) ? { noAutomatedTests: { at: claim.at, looked: claim.looked.filter((place): place is string => typeof place === "string") } } : {}),
  };
}

/** A pool of the earlier lines whose source an equal line may take, each once. */
export function sourcePool<T extends Sourced>(lines: ReadonlyArray<T> | undefined): T[] { return [...(lines ?? [])]; }

const PERSON: EnvironmentSource = { kind: "person" };
/** The source of the first untaken line the test accepts, taking it (so a repeated line keeps each source once); a line equal to none is the person's. Pools are tried in order (the draft's first). */
export function takeSource<T extends Sourced>(pools: T[][], same: (candidate: T) => boolean): EnvironmentSource {
  for (const pool of pools) {
    const at = pool.findIndex(same);
    if (at < 0) continue;
    // A source this release does not know stays "unknown": a line is never promoted to the person's by being saved again.
    return copySource(pool.splice(at, 1)[0]!.source) ?? { kind: "unknown" };
  }
  return PERSON;
}

/** The asks of a row that are a package token or a value (a name, never a value): the setup is saved with them pending. */
function pendingOf(asks: unknown): Draft["pending"] {
  if (!Array.isArray(asks)) return [];
  return asks.flatMap((ask: { kind?: unknown; name?: unknown }) => (ask?.kind === "token" || ask?.kind === "secret" ? [{ kind: ask.kind, ...(typeof ask.name === "string" ? { name: ask.name } : {}) }] : []));
}
