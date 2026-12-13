// The wiki's VIEW reads for the Cloud reader (batch WIKI-CODE; contract: contracts/src/wiki-view.ts and brief WIKI-VIEW-CONTRACT-1213.md): the tree, the extended page and index, the history, the settings drawer's data and the asker's own
// question history. Called by `routeHostedWiki` after it proved the person's role on the project and the company's wall; everything here only READS, builds every sentence from fixed words and numbers, and is parsed with the contract's
// strict schemas before it leaves (no stored quote, no flag author or reason, no person id).
import {
  AnswerListResponseSchema, WIKI_AUTO_SWITCH_LABEL, WIKI_AUTO_WHO_LINE, WIKI_HISTORY_MAX, WIKI_READERS_LINE, WIKI_TRUST_LINE, WikiHistoryResponseSchema, WikiIndexViewResponseSchema, WikiPageViewResponseSchema, WikiSettingsResponseSchema, WikiTreeResponseSchema,
  buildWikiTree, effectiveWikiBuildLimits, wikiPageViewParts, type AnswerListResponse, type DocumentStore, type OrgId, type WikiBuildRecord, type WikiHistoryEntry, type WikiIndexEntry, type WikiIndexViewResponse, type WikiPageRead,
  type WikiPageViewResponse, type WikiSettingsResponse, type WikiStore, type WikiTreeResponse,
} from "@agentx/contracts";
import { readWikiDriftState } from "../core/wiki/drift.js";
import { pageFreshnessOf, readWikiAutoState, readWikiUpkeepStatus, wikiFreshnessOf, wikiUpkeepReasonOf } from "../core/wiki/freshness.js";
import { measuredOf, wikiEstimateOf } from "../core/wiki-build/measured.js";
import { readUpkeepSetting } from "../core/upkeep/settings.js";
import { wikiAgentSwitchIsOn } from "../core/wiki/agent-context.js";
import { readWikiAutoSwitch } from "../core/wiki/auto-switch.js";

export interface WikiViewInput { store: DocumentStore; companyId: OrgId; now: () => number; automaticRunsAllowed?: ((companyId: OrgId) => boolean) | undefined }

const base = (input: WikiViewInput) => ({ store: input.store, companyId: input.companyId, now: input.now });

async function freshnessOf(input: WikiViewInput, project: string, index: readonly WikiIndexEntry[]) {
  const [drift, status, reason] = await Promise.all([
    readWikiDriftState(base(input), project), readWikiUpkeepStatus(base(input), project),
    index.length === 0 ? Promise.resolve(undefined) : wikiUpkeepReasonOf({ store: input.store, companyId: input.companyId, ceilingOn: input.automaticRunsAllowed?.(input.companyId) ?? true }, project).catch(() => undefined),
  ]);
  return wikiFreshnessOf({ index, drift, status, upkeepReason: reason });
}

/** The index with its freshness (the old index's fields are unchanged). */
export async function indexView(input: WikiViewInput, answer: Pick<WikiIndexViewResponse, "project" | "state" | "agentsEnabled" | "pages" | "lastBuild">): Promise<WikiIndexViewResponse> {
  return WikiIndexViewResponseSchema.parse({ ...answer, freshness: await freshnessOf(input, answer.project, answer.pages) });
}

export function treeView(project: string, pages: readonly WikiIndexEntry[]): WikiTreeResponse {
  return WikiTreeResponseSchema.parse(buildWikiTree(project, pages));
}

/** The page answer with contents, numbered marks, diagrams and freshness added. `answer` is the page the old route built. */
export async function pageView(input: WikiViewInput, answer: Pick<WikiPageViewResponse, "project" | "page" | "notes" | "openFlags" | "trustLine">, read: WikiPageRead, index: readonly WikiIndexEntry[]): Promise<WikiPageViewResponse> {
  const drift = await readWikiDriftState(base(input), answer.project);
  const checkedAt = index.find((entry) => entry.pageId === read.page.pageId)?.checkedAt;
  return WikiPageViewResponseSchema.parse({ ...answer, ...wikiPageViewParts(read), freshness: pageFreshnessOf(read, drift, checkedAt), trustLine: WIKI_TRUST_LINE });
}

const entryOf = (record: WikiBuildRecord): WikiHistoryEntry => ({
  buildId: record.buildId, kind: record.kind, state: record.state, startedAt: record.startedAt, ...(record.endedAt === undefined ? {} : { endedAt: record.endedAt }), startedBy: record.startedBy === undefined ? "Rovara" : "a person",
  pagesWritten: record.counts.pagesWritten, claimsKept: record.counts.claimsKept, claimsDropped: record.counts.claimsDropped, ...(record.spentCents === undefined ? {} : { spentCents: record.spentCents }),
  ...(record.stopReason === undefined ? {} : { stopReason: record.stopReason }), repos: record.repos,
});

export async function historyView(store: WikiStore, project: string) {
  const builds = await store.listBuilds(project, WIKI_HISTORY_MAX);
  return WikiHistoryResponseSchema.parse({ project, builds: builds.map(entryOf) });
}

export async function settingsView(input: WikiViewInput, store: WikiStore, project: string, canManage: boolean): Promise<WikiSettingsResponse> {
  const [index, builds, upkeepSetting, auto, agentsOn, autoSwitchOn] = await Promise.all([
    store.readIndex(project), store.listBuilds(project, WIKI_HISTORY_MAX), readUpkeepSetting(base(input), project), readWikiAutoState(base(input), project), wikiAgentSwitchIsOn(base(input), project), readWikiAutoSwitch(base(input), project),
  ]);
  const freshness = await freshnessOf(input, project, index);
  const last = builds[0];
  const pages = index.length > 0 ? index.length : last?.pagesPlanned ?? 0;
  return WikiSettingsResponseSchema.parse({
    project, canManage,
    ...(last === undefined ? {} : { lastBuild: { ...entryOf(last), report: { ...(last.pagesPlanned === undefined ? {} : { pagesPlanned: last.pagesPlanned }), pagesWritten: last.counts.pagesWritten, claimsKept: last.counts.claimsKept, claimsDropped: last.counts.claimsDropped, skipped: last.counts.skipped } } }),
    freshness, agents: { on: agentsOn }, autoSwitch: { on: autoSwitchOn, label: WIKI_AUTO_SWITCH_LABEL, who: WIKI_AUTO_WHO_LINE },
    upkeep: { on: upkeepSetting.enabled, ran: freshness.upkeep.ran, ...(freshness.upkeep.reason === undefined ? {} : { reason: freshness.upkeep.reason }) },
    auto: auto === undefined ? { state: "not_started" } : { state: auto.state, ...(auto.reason === undefined ? {} : { reason: auto.reason }), at: auto.at },
    estimate: wikiEstimateOf({ measured: measuredOf(builds), pages, limits: effectiveWikiBuildLimits(undefined) }),
    readers: WIKI_READERS_LINE,
  });
}

/** The person's own retained answers on the project (not tied to a task), newest first. `askedBy` is the signed-in person. */
export async function answersView(store: WikiStore, project: string, personId: string): Promise<AnswerListResponse> {
  const found = await store.listAnswers(project, 1_000);
  const mine = found.records.filter((record) => record.askedBy === personId).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.answerId.localeCompare(a.answerId));
  return AnswerListResponseSchema.parse({
    entries: mine.slice(0, 200).map((record) => ({
      answerId: record.answerId, ...(record.threadId === undefined ? {} : { threadId: record.threadId }), question: record.question, answer: record.answer, outcome: record.outcome === "dont_know" ? "not_found" : record.outcome, createdAt: record.createdAt,
      sources: [...record.sources.map((source, index) => ({ n: record.codeSourceNumbers?.[index] ?? index + 1, repo: source.repo, path: source.path, line: source.line, ...(source.lineEnd === undefined ? {} : { lineEnd: source.lineEnd }), commit: source.commit })), ...(record.taskSources ?? [])].sort((a, b) => a.n - b.n),
      wikiPages: record.pagesRead,
    })),
    more: found.more || mine.length > 200,
  });
}
