// What the wiki's readers are told about freshness (batch WIKI-CODE): "Up to date as of a1b2c3d", what the free check found, and WHY the AI upkeep did not run when it did not (never silence).
// Built from rows only: the page index, the free check's last state (`drift.ts`) and the upkeep status row. Every sentence is built here from fixed words and short commit ids.
import { WIKI_READERS_LINE, pageFreshnessLine, wikiFreshnessLine, type DocumentStore, type OrgId, type WikiFreshness, type WikiIndexEntry, type WikiPageFreshness, type WikiPageRead, type WikiRepoCommit } from "@agentx/contracts";
import { readWikiDriftState, type WikiDriftState } from "./drift.js";
import { systemRunsConsentGiven } from "../system-runs/consent.js";
import { readUpkeepSetting } from "../upkeep/settings.js";
import { upkeepExpiryOf, upkeepWikiAutoKey, upkeepWikiStatusKey } from "../upkeep/keys.js";

export { WIKI_READERS_LINE };

export interface WikiStatusDeps { store: Pick<DocumentStore, "get" | "put">; companyId: OrgId; now: () => number }
export interface WikiUpkeepStatus { ran: boolean; reason?: string | undefined; at: string }

/** Writes why the wiki's AI upkeep (the nightly refresh, the automatic build) ran or did not. Fixed words only. Never throws. */
export async function recordWikiUpkeepStatus(deps: WikiStatusDeps, project: string, status: { ran: boolean; reason?: string | undefined }): Promise<void> {
  try {
    await deps.store.put({ item: { ...upkeepWikiStatusKey({ orgId: deps.companyId, project }), entityType: "WIKI_UPKEEP_STATUS", orgId: deps.companyId, project, ran: status.ran, ...(status.reason === undefined ? {} : { reason: status.reason.slice(0, 300) }), at: new Date(deps.now()).toISOString(), ...upkeepExpiryOf(deps.now()) } });
  } catch { /* a view for people */ }
}

export async function readWikiUpkeepStatus(deps: Pick<WikiStatusDeps, "store" | "companyId">, project: string): Promise<WikiUpkeepStatus | undefined> {
  try {
    const row = await deps.store.get(upkeepWikiStatusKey({ orgId: deps.companyId, project }));
    if (row === undefined || row["entityType"] !== "WIKI_UPKEEP_STATUS" || row["orgId"] !== deps.companyId || row["project"] !== project || typeof row["at"] !== "string") return undefined;
    return { ran: row["ran"] === true, ...(typeof row["reason"] === "string" ? { reason: row["reason"] } : {}), at: row["at"] };
  } catch { return undefined; }
}

/** `deleted`: a person deleted the wiki ("Delete wiki"); Rovara never builds it again by itself, not even for a new repository, until a person builds it again. */
export interface WikiAutoState { reposKey: string; state: "started" | "waiting" | "not_applicable" | "deleted"; reason?: string | undefined; at: string; /** The key of the last start that was refused, so a refused one is tried again at most hourly. */ triedAt?: string | undefined }

export async function readWikiAutoState(deps: Pick<WikiStatusDeps, "store" | "companyId">, project: string): Promise<WikiAutoState | undefined> {
  try {
    const row = await deps.store.get(upkeepWikiAutoKey({ orgId: deps.companyId, project }));
    if (row === undefined || row["entityType"] !== "WIKI_AUTO" || row["orgId"] !== deps.companyId || row["project"] !== project || typeof row["reposKey"] !== "string" || typeof row["at"] !== "string") return undefined;
    const state = row["state"] === "started" || row["state"] === "waiting" || row["state"] === "deleted" ? row["state"] : "not_applicable";
    return { reposKey: row["reposKey"], state, ...(typeof row["reason"] === "string" ? { reason: row["reason"] } : {}), at: row["at"], ...(typeof row["triedAt"] === "string" ? { triedAt: row["triedAt"] } : {}) };
  } catch { return undefined; }
}

export async function writeWikiAutoState(deps: WikiStatusDeps, project: string, state: Omit<WikiAutoState, "at">): Promise<void> {
  try {
    await deps.store.put({ item: { ...upkeepWikiAutoKey({ orgId: deps.companyId, project }), entityType: "WIKI_AUTO", orgId: deps.companyId, project, reposKey: state.reposKey, state: state.state, ...(state.reason === undefined ? {} : { reason: state.reason }), ...(state.triedAt === undefined ? {} : { triedAt: state.triedAt }), at: new Date(deps.now()).toISOString() } });
  } catch { /* retried at the next pass */ }
}

/** Marks that a person deleted the project's wiki, so the automatic build never starts it again by itself. THROWS when it cannot write ("Delete wiki" then deletes nothing). */
export async function markWikiAutoDeleted(deps: WikiStatusDeps, project: string): Promise<void> {
  await deps.store.put({ item: { ...upkeepWikiAutoKey({ orgId: deps.companyId, project }), entityType: "WIKI_AUTO", orgId: deps.companyId, project, reposKey: "", state: "deleted", at: new Date(deps.now()).toISOString() } });
}

/** The commit each repository's pages rest on: the oldest page's pin per repository (so one page left behind shows). */
function pinnedOf(index: readonly WikiIndexEntry[]): WikiRepoCommit[] {
  const oldest = new Map<string, { commit: string; writtenAt: string }>();
  for (const entry of index) for (const pin of entry.repos) {
    const known = oldest.get(pin.repo);
    if (known === undefined || entry.writtenAt < known.writtenAt) oldest.set(pin.repo, { commit: pin.commit, writtenAt: entry.writtenAt });
  }
  return [...oldest.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([repo, found]) => ({ repo, commit: found.commit }));
}

/** Whether the AI upkeep ran, and why not: a live reason wins over the last status row's. */
function upkeepOf(status: WikiUpkeepStatus | undefined, liveReason: string | undefined): WikiFreshness["upkeep"] {
  if (status !== undefined && status.ran && liveReason === undefined) return { ran: true, at: status.at };
  const reason = liveReason ?? status?.reason;
  return { ran: false, ...(reason === undefined ? {} : { reason }), ...(status === undefined ? {} : { at: status.at }) };
}

/** The wiki's freshness for the top bar. `upkeepReason`: a live reason from the settings (upkeep off, automatic runs not allowed), used when the last status row has none. Pure. */
export function wikiFreshnessOf(input: { index: readonly WikiIndexEntry[]; drift: WikiDriftState | undefined; status: WikiUpkeepStatus | undefined; upkeepReason?: string | undefined }): WikiFreshness {
  const { index, drift } = input;
  const upkeep = upkeepOf(input.status, input.upkeepReason);
  if (index.length === 0) return { state: "empty", line: wikiFreshnessLine({ state: "empty", pinned: [], pagesChanged: 0 }), pinned: [], pagesChanged: 0, pagesRepinned: 0, pagesTotal: 0, upkeep };
  const pinned = pinnedOf(index);
  const pagesChanged = index.filter((entry) => entry.claims.changed > 0).length;
  // No heads (the code host never answered): nothing was checked, so it is "unknown", never "current".
  const head = drift === undefined || drift.heads.length === 0 ? undefined : drift.heads;
  const behind = head !== undefined && index.some((entry) => entry.repos.some((pin) => head.some((h) => h.repo === pin.repo && h.commit !== pin.commit)));
  const state: WikiFreshness["state"] = head === undefined ? "unknown" : behind || pagesChanged > 0 ? "behind" : "current";
  return {
    state, line: wikiFreshnessLine({ state, pinned: state === "current" && head !== undefined ? head : pinned, checkedAt: drift?.checkedAt, pagesChanged }), pinned, ...(head === undefined ? {} : { head }),
    ...(drift === undefined ? {} : { checkedAt: drift.checkedAt }), pagesChanged, pagesRepinned: drift?.pagesRepinned ?? 0, pagesTotal: index.length, upkeep,
  };
}

/** One page's freshness. Pure. */
export function pageFreshnessOf(read: Pick<WikiPageRead, "page">, drift: WikiDriftState | undefined, checkedAt: string | undefined): WikiPageFreshness {
  const { page } = read;
  const changedClaims = page.claims.filter((claim) => claim.source === "changed").length;
  const head = drift === undefined || drift.heads.length === 0 ? undefined : drift.heads;
  const behind = head !== undefined && page.repos.some((pin) => head.some((h) => h.repo === pin.repo && h.commit !== pin.commit));
  const state: WikiPageFreshness["state"] = changedClaims > 0 ? "changed" : head === undefined ? "unknown" : behind ? "behind" : "current";
  return {
    state, pinned: page.repos, ...(head === undefined ? {} : { head }), ...(checkedAt === undefined ? {} : { checkedAt }), changedClaims, totalClaims: page.claims.length,
    line: pageFreshnessLine({ state, pinned: page.repos, changedClaims }),
  };
}

/** Why the nightly AI upkeep cannot run for a project RIGHT NOW (read live, never remembered), or undefined when nothing stops it. Fixed words. The free check never waits for any of this. */
export async function wikiUpkeepReasonOf(deps: { store: DocumentStore; companyId: OrgId; ceilingOn: boolean }, project: string): Promise<string | undefined> {
  if (!deps.ceilingOn) return "Rovara's automatic runs are not turned on for this install yet, so out-of-date pages are not rewritten by themselves. The free check still runs.";
  if (!(await systemRunsConsentGiven(deps))) return "A company owner or admin has not allowed Rovara's automatic runs yet, so out-of-date pages are not rewritten by themselves. The free check still runs.";
  if (!(await readUpkeepSetting(deps, project)).enabled) return "Nightly upkeep is off, so out-of-date pages are not rewritten at night. Refresh now rewrites them.";
  return undefined;
}

export { readWikiDriftState };
