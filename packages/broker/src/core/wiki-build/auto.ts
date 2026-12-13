// The AUTOMATIC wiki build (batch WIKI-CODE; owner decision 2026-12-13): Rovara builds the full wiki by itself when a project connects, and writes the new repository's pages (and the pages that describe the whole project) when a
// project gains a repository. One build size only. It goes through the SAME unattended door as the nightly refresh (`startUpkeepWikiRefresh` with `auto`), so every money rule stands in front of it: the operator's ceiling,
// the company's consent, an enforced dollar cap, the gateway's cap, Admission. When one of them is closed nothing is started and the reason is WRITTEN (never silence): the wiki's freshness line shows it, and the next pass
// tries again (at most hourly).
//
// The switch comes first (batch WIKI-AUTO-SWITCH; owner decision 2026-12-13: auto-build is per project, based on the admin asking): a project whose "Build and keep this project's wiki up to date automatically" switch is OFF
// (no row on an existing project is OFF) is never read for a build, never started and never given a reason: nothing is spent. Turning the switch ON asks for a pass of its own (`force`), so the first build does not wait for
// the hourly retry of an earlier refusal.
//
// What decides whether to build, from rows only:
//   - the project's repository names now (a hash of them is the "repository set" key);
//   - the automatic build's own state ("Delete wiki" writes `deleted` into it, so a wiki a person deleted is never rebuilt by itself, not even when a repository is added);
//   - whether the wiki has pages. A project that already has a wiki and was never seen here is only noted (the key is recorded) and not rebuilt: only a CHANGE of the repository set after that builds again.
import { createHash } from "node:crypto";
import type { UpkeepRefreshAnswer } from "../upkeep/refresh.js";
import { readWikiAutoState, recordWikiUpkeepStatus, writeWikiAutoState, type WikiAutoState, type WikiStatusDeps } from "../wiki/freshness.js";

/** A refused start is tried again after this long. */
export const WIKI_AUTO_RETRY_MS = 60 * 60_000;

export const WIKI_AUTO_WORDS = {
  no_cost_cap: "Waiting for a spending cap: Rovara builds the wiki by itself as soon as one is enforced for this project.",
  unavailable: "Waiting for the company to allow Rovara's automatic runs; then the wiki builds by itself.",
  needs_ai_key: "Connect an AI key and Rovara will build the wiki by itself.",
  busy: "A wiki build is already running.",
  no_map: "Rovara could not read the project's files yet; it will try again.",
  no_repositories: "This project has no repository Rovara can read yet.",
  paused: "Paused at the monthly limit; the wiki builds when it has room.",
  failed: "The automatic wiki build could not start; it will try again.",
} as const satisfies Record<string, string>;

/** The key of a project's repository set. */
export const reposKeyOf = (names: readonly string[]): string => createHash("sha256").update([...new Set(names)].sort().join("\0")).digest("hex").slice(0, 32);

export interface WikiAutoDeps extends WikiStatusDeps {
  /** The project's repository names now, or undefined when the project is not found. */
  repositories(project: string): Promise<readonly string[] | undefined>;
  /** Whether the project's automatic build and upkeep switch is ON now (`readWikiAutoSwitch`). OFF: nothing is read or started for the project. */
  enabled(project: string): Promise<boolean>;
  /** How many pages the project's wiki has. */
  pages(project: string): Promise<number>;
  /** Starts the build through the unattended door (`createHostedWikiRefresh` with `auto`). Throws as the door throws. */
  start(project: string, input: { requestKey: string; rewriteMaps: boolean }): Promise<UpkeepRefreshAnswer>;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

export type WikiAutoOutcome = "started" | "waiting" | "nothing" | "not_applicable";

export async function runWikiAuto(deps: WikiAutoDeps, project: string, options?: { force?: boolean }): Promise<{ outcome: WikiAutoOutcome; reason?: string }> {
  // The switch, read now. OFF (or unreadable) spends nothing and writes nothing.
  if (!(await deps.enabled(project).catch(() => false))) return { outcome: "nothing" };
  const names = await deps.repositories(project);
  if (names === undefined || names.length === 0) return { outcome: "not_applicable" };
  const key = reposKeyOf(names);
  const state = await readWikiAutoState(deps, project);
  // A person deleted the wiki: never rebuilt by itself (not for a new repository either). When a person builds it again, it is noted as theirs, and only a later change of the repository set builds again.
  if (state?.state === "deleted") return (await deps.pages(project)) === 0 ? { outcome: "nothing" } : await noteAsTheirs(deps, project, key);
  const resting = restingAnswer(deps, state, key, options?.force === true);
  if (resting !== undefined) return resting;
  const pages = await deps.pages(project);
  // A wiki that existed before the project was ever seen here (a person built it) is not rebuilt: it is noted, and only a later change of the repository set builds again.
  // The same holds for a wiki a person built while the automatic build was still waiting for the same repositories: it is theirs, and it is not written again.
  if (pages > 0 && (state === undefined || state.reposKey === key)) return await noteAsTheirs(deps, project, key);
  const answer = await deps.start(project, { requestKey: key, rewriteMaps: state !== undefined && pages > 0 }).catch((error: unknown): UpkeepRefreshAnswer => {
    deps.log?.({ event: "wiki.auto_failed", error: error instanceof Error ? error.name : "unknown" });
    return { outcome: "unavailable" };
  });
  if (answer.outcome === "started" || answer.outcome === "nothing_to_refresh" || answer.outcome === "no_wiki") {
    await writeWikiAutoState(deps, project, { reposKey: key, state: "started" });
    return { outcome: "started" };
  }
  const reason = (WIKI_AUTO_WORDS as Record<string, string>)[answer.outcome] ?? WIKI_AUTO_WORDS.failed;
  await writeWikiAutoState(deps, project, { reposKey: key, state: "waiting", reason, triedAt: new Date(deps.now()).toISOString() });
  await recordWikiUpkeepStatus(deps, project, { ran: false, reason });
  return { outcome: "waiting", reason };
}

/** The wiki is a person's: noted with the repositories it has now, never written by the automatic build. */
async function noteAsTheirs(deps: WikiAutoDeps, project: string, key: string): Promise<{ outcome: WikiAutoOutcome }> {
  await writeWikiAutoState(deps, project, { reposKey: key, state: "not_applicable" });
  return { outcome: "not_applicable" };
}

/** Nothing to do for the same repositories: already started or noted, or refused less than an hour ago. Undefined: decide. */
function restingAnswer(deps: Pick<WikiAutoDeps, "now">, state: WikiAutoState | undefined, key: string, force: boolean): { outcome: WikiAutoOutcome; reason?: string } | undefined {
  if (state?.reposKey !== key) return undefined;
  if (state.state === "started" || state.state === "not_applicable") return { outcome: "nothing" };
  const recent = !force && state.state === "waiting" && state.triedAt !== undefined && deps.now() - Date.parse(state.triedAt) < WIKI_AUTO_RETRY_MS;
  return recent ? { outcome: "nothing", ...(state.reason === undefined ? {} : { reason: state.reason }) } : undefined;
}
