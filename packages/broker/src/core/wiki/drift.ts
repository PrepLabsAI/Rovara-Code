// The wiki's FREE freshness check (batch WIKI-CODE; design WIKI-REVIEW-DESIGN-1213 5.1). Code, no model, no cost, no consent: it runs for every project that has a wiki.
//
// For each page written at a commit that is no longer the default branch's head:
//   1. no cited file changed (the code host's compare says so)            -> the page, its claims and its citations are RE-PINNED to the head (`repinPage`). Free.
//   2. a cited file changed (or the host cannot say which)                -> the existing citation rule re-reads that page's claims at the head (is the quote still within 3 lines of its line):
//        every claim still holds                                          -> re-pinned, as in 1.
//        some claims fail                                                 -> those claims are marked `changed` (`markClaims`); the page keeps its old pin, says "may be out of date", and the existing refresh
//                                                                            (nightly, "Refresh now", the automatic build) now picks it up and rewrites ONLY that page.
//   3. a read that cannot be made (host down, over a limit)               -> nothing is decided for that page (never a pass, never a mark); it is looked at again next time.
// A page already looked at for the head the check last saw is not looked at again (`checkedAt` against when that head was first seen). Never throws for a host fault: the answer says what happened.
import { createHash } from "node:crypto";
import { OrgIdSchema, type DocumentStore, type OrgId, type WikiIndexEntry, type WikiPageRead, type WikiRepoCommit, type WikiStore } from "@agentx/contracts";
import { CITATION_CHECK_LIMITS, checkCitations, type CitationFileReader, type CitationRef } from "../citations/citation-check.js";
import { chunksOf } from "../wiki-build/check.js";
import { upkeepExpiryOf, upkeepWikiDriftKey, type UpkeepScope } from "../upkeep/keys.js";

export interface WikiDriftDeps {
  store: Pick<DocumentStore, "get" | "put">;
  companyId: OrgId;
  now: () => number;
  wiki: Pick<WikiStore, "readIndex" | "readPage" | "markClaims" | "repinPage" | "touchPage">;
  /** The default branch's head of each repository, as the code host says now (a repository that cannot be read is left out). Throws when the host cannot answer at all. */
  heads(project: string): Promise<ReadonlyArray<{ repo: string; commit: string }>>;
  /** The paths that changed between two commits of one repository, or undefined when the host cannot say (then every cited file of the page is re-read). */
  changedPaths?: ((project: string, repo: string, base: string, head: string) => Promise<ReadonlySet<string> | undefined>) | undefined;
  /** The code host's file read at a commit, for this project only. */
  read(project: string): CitationFileReader;
}

export interface WikiDriftReport {
  outcome: "no_wiki" | "heads_unreadable" | "checked";
  pagesChecked: number;
  pagesRepinned: number;
  pagesChanged: number;
  pagesUnreadable: number;
  pagesSkipped: number;
}

/** `triedAt`: the last time the check RAN, whatever it found (a code host that could not answer leaves `checkedAt` and the heads as they were): the always-on pass waits an hour from it, so a host that is down is not asked every 5 minutes. */
export interface WikiDriftState { heads: WikiRepoCommit[]; headsHash: string; headsSeenAt: string; checkedAt: string; triedAt?: string | undefined; pagesRepinned: number; pagesChanged: number; outcome: WikiDriftReport["outcome"] }

const headsHashOf = (heads: ReadonlyArray<{ repo: string; commit: string }>): string =>
  createHash("sha256").update(JSON.stringify([...heads].map((head) => [head.repo, head.commit]).sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0)))).digest("hex");

/** The check's last state for a project, or undefined when none was written (or the row is not this company's and project's). Never throws. */
export async function readWikiDriftState(deps: Pick<WikiDriftDeps, "store" | "companyId">, project: string): Promise<WikiDriftState | undefined> {
  try {
    const row = await deps.store.get(upkeepWikiDriftKey({ orgId: deps.companyId, project }));
    if (row === undefined || row["entityType"] !== "WIKI_DRIFT" || row["orgId"] !== deps.companyId || row["project"] !== project || !Array.isArray(row["heads"]) || typeof row["headsSeenAt"] !== "string" || typeof row["checkedAt"] !== "string") return undefined;
    return {
      heads: (row["heads"] as WikiRepoCommit[]).filter((head) => typeof head?.repo === "string" && typeof head.commit === "string"), headsHash: typeof row["headsHash"] === "string" ? row["headsHash"] : "", headsSeenAt: row["headsSeenAt"], checkedAt: row["checkedAt"], ...(typeof row["triedAt"] === "string" ? { triedAt: row["triedAt"] } : {}),
      pagesRepinned: Number(row["pagesRepinned"] ?? 0), pagesChanged: Number(row["pagesChanged"] ?? 0), outcome: row["outcome"] === "heads_unreadable" || row["outcome"] === "no_wiki" ? row["outcome"] : "checked",
    };
  } catch {
    return undefined;
  }
}

/** The claims of a page whose cited place must be looked at again: a claim already marked `changed`, and a claim that cites a file the compare lists (every claim when the compare is unknown for a repository). */
function claimsToRecheck(read: WikiPageRead, changed: ReadonlyMap<string, ReadonlySet<string> | undefined>): Set<string> {
  const need = new Set<string>();
  for (const claim of read.page.claims) {
    if (claim.source === "not_found") continue;
    if (claim.source === "changed" || claim.citations.some((citation) => {
      if (!changed.has(citation.repo)) return false;
      const paths = changed.get(citation.repo);
      return paths === undefined || paths.has(citation.path);
    })) need.add(claim.claimId);
  }
  return need;
}

/**
 * `deadline` (epoch ms): no page is started after it; the pages not reached are left for the next run (a page already re-pinned or marked is not looked at again for the same heads), so one run is bounded by the caller's
 * time (the always-on pass gives what is left of its own). The state is written either way.
 */
export async function runWikiDrift(deps: WikiDriftDeps, project: string, options?: { deadline?: number | undefined }): Promise<WikiDriftReport> {
  const report: WikiDriftReport = { outcome: "checked", pagesChecked: 0, pagesRepinned: 0, pagesChanged: 0, pagesUnreadable: 0, pagesSkipped: 0 };
  const scope: UpkeepScope = { orgId: OrgIdSchema.parse(deps.companyId), project };
  const index = await deps.wiki.readIndex(project);
  if (index.length === 0) return { ...report, outcome: "no_wiki" };
  let heads: ReadonlyArray<{ repo: string; commit: string }>;
  try { heads = await deps.heads(project); } catch { heads = []; }
  if (heads.length === 0) {
    await recordUnreadableHeads(deps, scope);
    return { ...report, outcome: "heads_unreadable" };
  }
  const headOf = new Map(heads.map((head) => [head.repo, head.commit]));
  const nowIso = new Date(deps.now()).toISOString();
  const earlier = await readWikiDriftState(deps, project);
  const hash = headsHashOf(heads);
  const headsSeenAt = earlier !== undefined && earlier.headsHash === hash ? earlier.headsSeenAt : nowIso;
  const run: DriftRun = { deps, project, headOf, read: deps.read(project), compared: new Map() };
  for (const entry of index) {
    const word = options?.deadline !== undefined && deps.now() >= options.deadline ? "skipped" : await decidePage(run, entry, headsSeenAt);
    countPage(report, word);
  }
  try {
    const after = await deps.wiki.readIndex(project);
    await deps.store.put({ item: { ...upkeepWikiDriftKey(scope), entityType: "WIKI_DRIFT", orgId: deps.companyId, project, heads: heads.map((head) => ({ repo: head.repo, commit: head.commit })), headsHash: hash, headsSeenAt, checkedAt: nowIso, triedAt: nowIso, pagesRepinned: report.pagesRepinned, pagesChanged: after.filter((page) => page.claims.changed > 0).length, outcome: "checked", ...upkeepExpiryOf(deps.now()) } });
  } catch { /* the state is a view; the pages are already right */ }
  return report;
}

/** What happened to one page. `unread`: the page was read, but a cited file could not be (nothing decided). */
type PageWord = "skipped" | "unreadable" | "gone" | "unread" | "changed" | "repinned" | "kept";
interface DriftRun { deps: WikiDriftDeps; project: string; headOf: ReadonlyMap<string, string>; read: CitationFileReader; compared: Map<string, Promise<ReadonlySet<string> | undefined>> }

const PAGE_COUNTS: Readonly<Record<PageWord, ReadonlyArray<Exclude<keyof WikiDriftReport, "outcome">>>> = {
  skipped: ["pagesSkipped"], unreadable: ["pagesUnreadable"], gone: [], unread: ["pagesChecked", "pagesUnreadable"], changed: ["pagesChecked", "pagesChanged"], repinned: ["pagesChecked", "pagesRepinned"], kept: ["pagesChecked"],
};
function countPage(report: WikiDriftReport, word: PageWord): void {
  for (const field of PAGE_COUNTS[word]) report[field] += 1;
}

/** Nothing was decided; the earlier heads and their check stand. Only the time of this try is written, so the next try waits (the always-on pass reads `triedAt`). With no earlier state the heads are empty (freshness says "not checked"). */
async function recordUnreadableHeads(deps: WikiDriftDeps, scope: UpkeepScope): Promise<void> {
  const before = await readWikiDriftState(deps, scope.project);
  const nowIso = new Date(deps.now()).toISOString();
  try {
    await deps.store.put({ item: {
      ...upkeepWikiDriftKey(scope), entityType: "WIKI_DRIFT", orgId: deps.companyId, project: scope.project, heads: before?.heads ?? [], headsHash: before?.headsHash ?? "", headsSeenAt: before?.headsSeenAt ?? nowIso,
      checkedAt: before?.checkedAt ?? nowIso, triedAt: nowIso, pagesRepinned: before?.pagesRepinned ?? 0, pagesChanged: before?.pagesChanged ?? 0, outcome: "heads_unreadable", ...upkeepExpiryOf(deps.now()),
    } });
  } catch { /* a view; tried again next time */ }
}

/** The compare of one repository between two commits, asked once per run (a throw is "cannot say"). */
function changedOf(run: DriftRun, repo: string, base: string, head: string): Promise<ReadonlySet<string> | undefined> {
  const key = `${repo}\0${base}\0${head}`;
  let found = run.compared.get(key);
  if (found === undefined) {
    found = (async () => { try { return await run.deps.changedPaths?.(run.project, repo, base, head); } catch { return undefined; } })();
    run.compared.set(key, found);
  }
  return found;
}

/** One page: skipped (on the head, or already looked at for these heads), unreadable, marked `changed`, or re-pinned. */
async function decidePage(run: DriftRun, entry: WikiIndexEntry, headsSeenAt: string): Promise<PageWord> {
  const { deps, project, headOf } = run;
  if (entry.repos.some((pin) => !headOf.has(pin.repo))) return "unreadable";
  const behind = entry.repos.filter((pin) => headOf.get(pin.repo) !== pin.commit);
  // On the head already; or already looked at for exactly these heads (and left on its old pin because some claims changed): the refresh handles it.
  if (behind.length === 0 || (entry.checkedAt !== undefined && entry.checkedAt >= headsSeenAt)) return "skipped";
  const page = await deps.wiki.readPage(project, entry.pageId, "person");
  if (page === undefined) return "gone";
  const changed = new Map<string, ReadonlySet<string> | undefined>();
  for (const pin of behind) changed.set(pin.repo, await changedOf(run, pin.repo, pin.commit, headOf.get(pin.repo)!));
  const checked = await recheckClaims(run, page, claimsToRecheck(page, changed));
  if (checked === "unreadable") return "unread";
  if (checked.length > 0) {
    await deps.wiki.markClaims(project, entry.pageId, checked.map((claimId) => ({ claimId, source: "changed" as const })));
    await deps.wiki.touchPage(project, entry.pageId);
    return "changed";
  }
  // Every claim that needed a look still holds. A page that keeps a `changed` claim was re-read above (it was in `need`), so none is left: re-pin the whole page.
  return (await deps.wiki.repinPage(project, entry.pageId, entry.repos.map((pin) => ({ repo: pin.repo, commit: headOf.get(pin.repo)! })))) ? "repinned" : "kept";
}

/** The claims of `need` whose cited place no longer holds at the head, or `unreadable` when any read could not be made (then nothing is decided). */
async function recheckClaims(run: DriftRun, page: WikiPageRead, need: ReadonlySet<string>): Promise<string[] | "unreadable"> {
  if (need.size === 0) return [];
  const refs: Array<{ index: number; citation: CitationRef; claimId: string }> = [];
  for (const claim of page.page.claims.filter((entry) => need.has(entry.claimId))) {
    for (const citation of claim.citations) refs.push({ index: refs.length, claimId: claim.claimId, citation: { repo: citation.repo, path: citation.path, commit: run.headOf.get(citation.repo)!, line: citation.line, quote: citation.quote } });
  }
  const outcomes = new Map<number, string>();
  for (const chunk of chunksOf(refs)) {
    const checked = await checkCitations(run.read, chunk.map((item) => item.citation), { commits: run.headOf, mode: "prose", now: run.deps.now, limits: { deadlineMs: CITATION_CHECK_LIMITS.deadlineMs } });
    chunk.forEach((item, at) => outcomes.set(item.index, checked.results[at]?.outcome ?? "unreadable"));
  }
  if ([...outcomes.values()].includes("unreadable")) return "unreadable";
  return [...need].filter((claimId) => refs.some((ref) => ref.claimId === claimId && outcomes.get(ref.index) !== "source_found"));
}
