// "Skip for now" for a repository that waits for a package token (PACKAGE-KEY-WIRING, owner 2026-11-30): the choice is kept, so a reload shows the repository as skipped and the Environment tab says
// "Pending: package token (GitHub Packages)".
//
// What is pending is DERIVED, never stored: the project's last Get ready run has a row for the repository with `reason: needs_token`. The one thing stored is the person's skip, one small row per project and
// repository (`ENVSKIP#<repo>`, in the project's setup partition), naming the run the skipped row was first made in (`carriedFrom` of a kept row, else the run itself). A later run's row is another row: a repository that
// is no longer waiting for a token has nothing pending, and one that waits again is asked again (the skip was about the earlier row). Nothing here holds a token.
import { agentXError, queryAll, type DocumentStore, type OrgId } from "@agentx/contracts";
import { pendingTokenWords, type Pending } from "@preplabsai/rovara-code-api";
import { setupAgentKey, setupPartition, expiryOf, type RunScope } from "../environment/keys.js";
import { earlierRowsOf } from "./session-carry.js";

const SKIP_PREFIX = "ENVSKIP#";
export const environmentSkipKey = (orgId: OrgId, project: string, repo: string) => ({ pk: setupPartition(orgId, project), sk: `${SKIP_PREFIX}${repo}` });
export const NOT_WAITING = "That repository is not waiting for a package token in the project's last run.";

const objectOf = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const stringOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** The run a row was first made in: a kept row names it, any other row was made in the run that holds it. */
const originOf = (row: Record<string, unknown>, taskId: string): string => stringOf(row["carriedFrom"]) ?? taskId;

/** What a row waits for: a package token (its reason is `needs_token`), with the registry and scopes its ask named. Undefined for any other row. */
function waitingOf(row: Record<string, unknown> | undefined): { host?: string; scopes: string[]; detail?: Pending["detail"] } | undefined {
  if (row === undefined || row["reason"] !== "needs_token") return undefined;
  const ask = (Array.isArray(row["asks"]) ? row["asks"] : []).map(objectOf).find((entry) => entry?.["kind"] === "token");
  const host = stringOf(ask?.["host"]);
  const detail = ask?.["detail"];
  return {
    ...(host === undefined ? {} : { host }), scopes: (Array.isArray(ask?.["scopes"]) ? ask["scopes"] : []).filter((scope): scope is string => typeof scope === "string").slice(0, 8),
    ...(detail === "missing" || detail === "refused" || detail === "unused" ? { detail } : {}),
  };
}

/** The skips the project holds, by repository: the run each one was made for. */
export async function readSkips(store: Pick<DocumentStore, "query">, orgId: OrgId, project: string): Promise<Map<string, string>> {
  const skips = new Map<string, string>();
  for (const item of await queryAll(store, { pk: setupPartition(orgId, project), sk: { op: "beginsWith", prefix: SKIP_PREFIX } })) {
    const repo = stringOf(item["repo"]);
    const origin = stringOf(item["origin"]);
    if (repo !== undefined && origin !== undefined && item["skipped"] === true && item["orgId"] === orgId && item["project"] === project) skips.set(repo, origin);
  }
  return skips;
}

/** The pending line of one repository's row (or none), with whether the person skipped THIS row. */
export function pendingOf(row: Record<string, unknown> | undefined, taskId: string, skips: ReadonlyMap<string, string>): Pending[] {
  const waiting = waitingOf(row);
  if (row === undefined || waiting === undefined) return [];
  const repo = stringOf(row["repo"]);
  const skipped = repo !== undefined && skips.get(repo) === originOf(row, taskId);
  return [{ kind: "package_token", ...(waiting.host === undefined ? {} : { host: waiting.host }), scopes: waiting.scopes, ...(waiting.detail === undefined ? {} : { detail: waiting.detail }), skipped, words: pendingTokenWords(waiting.host) }];
}

/** The project's current run and its rows: what each repository waits for now. Never throws (a store that cannot answer shows nothing pending). */
export async function pendingByRepo(store: Pick<DocumentStore, "get" | "query">, orgId: OrgId, project: string): Promise<Map<string, Pending[]>> {
  const out = new Map<string, Pending[]>();
  try {
    const pointer = await store.get(setupAgentKey(orgId, project));
    const taskId = pointer?.["entityType"] === "SETUP_AGENT" && pointer["orgId"] === orgId ? stringOf(pointer["taskId"]) : undefined;
    if (taskId === undefined) return out;
    const rows = await earlierRowsOf(store, { orgId, project, taskId });
    if (![...rows.values()].some((row) => row["reason"] === "needs_token")) return out;
    const skips = await readSkips(store, orgId, project);
    for (const [repo, row] of rows) { const pending = pendingOf(row, taskId, skips); if (pending.length > 0) out.set(repo, pending); }
  } catch { /* nothing pending is shown */ }
  return out;
}

/**
 * `POST .../environment/session/skip`: keep (or take back) the person's choice to go on without a package token for one repository. Only a repository the project's current run says waits for a token can be skipped.
 * The same people who may press Continue may do this (the route checks). A repeat writes the same row.
 */
export async function setTokenSkip(deps: { store: Pick<DocumentStore, "get" | "query" | "put">; now: () => number }, scope: { orgId: OrgId; project: string }, input: { repo: string; skipped: boolean; by: string }): Promise<{ repo: string; skipped: boolean }> {
  const pointer = await deps.store.get(setupAgentKey(scope.orgId, scope.project));
  const taskId = pointer?.["entityType"] === "SETUP_AGENT" && pointer["orgId"] === scope.orgId ? stringOf(pointer["taskId"]) : undefined;
  if (taskId === undefined) throw agentXError("CONFIG_INVALID", NOT_WAITING);
  const run: RunScope = { orgId: scope.orgId, project: scope.project, taskId };
  const row = (await earlierRowsOf(deps.store, run)).get(input.repo);
  if (waitingOf(row) === undefined) throw agentXError("CONFIG_INVALID", NOT_WAITING);
  await deps.store.put({
    item: { ...environmentSkipKey(scope.orgId, scope.project, input.repo), entityType: "ENV_PACKAGE_TOKEN_SKIP", orgId: scope.orgId, project: scope.project, repo: input.repo, origin: originOf(row!, taskId), skipped: input.skipped, by: input.by, at: new Date(deps.now()).toISOString(), ...expiryOf(deps.now()) },
  });
  return { repo: input.repo, skipped: input.skipped };
}
