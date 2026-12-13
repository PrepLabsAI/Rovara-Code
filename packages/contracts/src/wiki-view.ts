// The wiki's VIEW contract for the Cloud reader (batch WIKI-CODE; written first, kept with brief WIKI-VIEW-CONTRACT-1213.md). Browser-safe, strict, no Node import.
//
// What these shapes add to the existing wiki reads (wiki-store.ts):
//   - a TREE built on the server from `parentId` and `order`, grouped the way the reader's left rail shows it;
//   - on a page: contents (its headings), NUMBERED SOURCE MARKS (the claims' citations in reading order, with the block each one sits at), diagrams with a mark on every arrow, and the page's freshness;
//   - FRESHNESS for the whole wiki ("Up to date as of a1b2c3d"), and why upkeep did not run when it did not;
//   - HISTORY (the build records) and the SETTINGS drawer's data (last build report, estimate, agents, upkeep, auto build).
// Every sentence a person reads here is built by code from fixed words and numbers; nothing is a model's, a worker's or a repository's text. No stored quote, no flag author and no flag reason appears.
import { z } from "zod";
import { WIKI_BUILD_END_WORDS } from "./wiki-build.js";
import { WIKI_AUTO_CONNECT_QUESTION, WikiAutoSwitchViewSchema } from "./wiki-auto.js";
import {
  WIKI_BUILD_KINDS, WIKI_BUILD_STATES, WIKI_BUILD_STOP_REASONS, WikiCommitSchema, WikiIdSchema, WikiIndexResponseSchema, WikiPageIdSchema, WikiPageKindSchema, WikiPageResponseSchema,
  WikiProjectSchema, WikiRepoCommitSchema, WikiRepoSchema, WikiSourceStateSchema, type WikiCitation, type WikiIndexEntry, type WikiPageRead,
} from "./wiki-store.js";

const isoTime = z.string().datetime({ offset: false });
const shortCommit = (commit: string): string => commit.slice(0, 7);

// ---- Freshness --------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** The commit each repository's pages were written (or re-pinned) at, and the default branch's head as the last free check saw it. */
export const WikiFreshnessSchema = z.object({
  /** `current`: every page rests on the head the last check saw. `behind`: the code moved since and pages were not all re-pinned yet, or some claims changed. `unknown`: no check has run. `empty`: no wiki. */
  state: z.enum(["current", "behind", "unknown", "empty"]),
  /** The one sentence for the top bar. */
  line: z.string().max(300),
  pinned: z.array(WikiRepoCommitSchema).max(100),
  head: z.array(WikiRepoCommitSchema).max(100).optional(),
  checkedAt: isoTime.optional(),
  pagesChanged: z.number().int().min(0),
  pagesRepinned: z.number().int().min(0),
  pagesTotal: z.number().int().min(0),
  /** Whether the AI part of upkeep (the nightly refresh and the automatic build) ran, and the plain reason when it did not. */
  upkeep: z.object({ ran: z.boolean(), reason: z.string().max(300).optional(), at: isoTime.optional() }).strict(),
}).strict();
export type WikiFreshness = z.infer<typeof WikiFreshnessSchema>;

export const WikiPageFreshnessSchema = z.object({
  state: z.enum(["current", "behind", "changed", "unknown"]),
  pinned: z.array(WikiRepoCommitSchema).max(100),
  head: z.array(WikiRepoCommitSchema).max(100).optional(),
  checkedAt: isoTime.optional(),
  changedClaims: z.number().int().min(0),
  totalClaims: z.number().int().min(0),
  line: z.string().max(300),
}).strict();
export type WikiPageFreshness = z.infer<typeof WikiPageFreshnessSchema>;

/** The sentence under a page's title. Fixed words and short commit ids only. */
export function pageFreshnessLine(input: { state: WikiPageFreshness["state"]; pinned: ReadonlyArray<{ repo: string; commit: string }>; changedClaims: number }): string {
  const at = input.pinned.map((entry) => shortCommit(entry.commit)).slice(0, 3).join(", ");
  if (input.state === "current") return `Current as of ${at}.`;
  if (input.state === "changed") return `Written at ${at}. The code has moved; ${String(input.changedClaims)} ${input.changedClaims === 1 ? "section" : "sections"} may be out of date.`;
  if (input.state === "behind") return `Written at ${at}. The code has moved; it has not been checked against the latest yet.`;
  return `Written at ${at}.`;
}

/** The sentence for the whole wiki's top bar. */
export function wikiFreshnessLine(input: { state: WikiFreshness["state"]; pinned: ReadonlyArray<{ repo: string; commit: string }>; checkedAt?: string | undefined; pagesChanged: number }): string {
  if (input.state === "empty") return "No wiki yet.";
  const commits = [...new Set(input.pinned.map((entry) => shortCommit(entry.commit)))].slice(0, 3).join(", ");
  const checked = input.checkedAt === undefined ? "" : ` (checked ${input.checkedAt.slice(0, 16).replace("T", " ")} UTC)`;
  if (input.state === "current") return `Up to date as of ${commits}${checked}.`;
  if (input.state === "behind") return `Written at ${commits}. The code has moved${input.pagesChanged > 0 ? `; ${String(input.pagesChanged)} ${input.pagesChanged === 1 ? "page" : "pages"} may be out of date` : ""}${checked}.`;
  return `Written at ${commits}. Not checked against the latest code yet.`;
}

// ---- The index, extended ----------------------------------------------------------------------------------------------------------------------------------------------------------------

export const WikiIndexViewResponseSchema = WikiIndexResponseSchema.extend({ freshness: WikiFreshnessSchema }).strict();
export type WikiIndexViewResponse = z.infer<typeof WikiIndexViewResponseSchema>;

// ---- The tree ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const WIKI_TREE_GROUPS = ["overview", "architecture", "topics", "repositories", "connections"] as const;
export const WIKI_TREE_GROUP_TITLES: Readonly<Record<(typeof WIKI_TREE_GROUPS)[number], string>> = { overview: "Overview", architecture: "Architecture", topics: "Topics", repositories: "Repositories", connections: "How the repos connect" };

export interface WikiTreeNode { pageId: string; kind: z.infer<typeof WikiPageKindSchema>; title: string; summary: string; order: number; parentId?: string | undefined; attention: "none" | "changed" | "disputed"; children: WikiTreeNode[] }
export const WikiTreeNodeSchema: z.ZodType<WikiTreeNode> = z.lazy(() => z.object({
  pageId: WikiPageIdSchema, kind: WikiPageKindSchema, title: z.string(), summary: z.string(), order: z.number().int(), parentId: WikiPageIdSchema.optional(),
  attention: z.enum(["none", "changed", "disputed"]), children: z.array(WikiTreeNodeSchema),
}).strict() as unknown as z.ZodType<WikiTreeNode>);

export const WikiTreeResponseSchema = z.object({
  project: WikiProjectSchema,
  state: z.enum(["empty", "ready"]),
  groups: z.array(z.object({ group: z.enum(WIKI_TREE_GROUPS), title: z.string(), nodes: z.array(WikiTreeNodeSchema) }).strict()),
  pageCount: z.number().int().min(0),
}).strict();
export type WikiTreeResponse = z.infer<typeof WikiTreeResponseSchema>;

/** The tree group of each page kind (repository and module pages go under "repositories"). */
const TREE_GROUP_OF_KIND: Readonly<Record<WikiIndexEntry["kind"], (typeof WIKI_TREE_GROUPS)[number]>> = { overview: "overview", architecture: "architecture", topic: "topics", connections: "connections", repo: "repositories", module: "repositories" };

/** The tree of a project's pages: groups in a fixed order, repository pages with their module pages under them. A page whose parent is not in the index is a top-level node of its group. Pure. */
export function buildWikiTree(project: string, pages: ReadonlyArray<WikiIndexEntry>): WikiTreeResponse {
  const byId = new Map(pages.map((entry) => [entry.pageId, entry]));
  const attentionOf = (entry: WikiIndexEntry): WikiTreeNode["attention"] => (entry.flagged ? "disputed" : entry.claims.changed > 0 ? "changed" : "none");
  const nodeOf = (entry: WikiIndexEntry): WikiTreeNode => ({
    pageId: entry.pageId, kind: entry.kind, title: entry.title, summary: entry.summary, order: entry.order, ...(entry.parentId === undefined ? {} : { parentId: entry.parentId }), attention: attentionOf(entry), children: [],
  });
  const nodes = new Map(pages.map((entry) => [entry.pageId, nodeOf(entry)]));
  const sorted = [...pages].sort((a, b) => a.order - b.order || a.title.localeCompare(b.title) || a.pageId.localeCompare(b.pageId));
  const top: Record<(typeof WIKI_TREE_GROUPS)[number], WikiTreeNode[]> = { overview: [], architecture: [], topics: [], repositories: [], connections: [] };
  for (const entry of sorted) {
    const node = nodes.get(entry.pageId)!;
    const parent = entry.parentId === undefined ? undefined : nodes.get(entry.parentId);
    if (parent !== undefined && byId.has(entry.parentId!)) { parent.children.push(node); continue; }
    top[TREE_GROUP_OF_KIND[entry.kind]].push(node);
  }
  return { project, state: pages.length === 0 ? "empty" : "ready", groups: WIKI_TREE_GROUPS.filter((group) => top[group].length > 0).map((group) => ({ group, title: WIKI_TREE_GROUP_TITLES[group], nodes: top[group] })), pageCount: pages.length };
}

// ---- A page, extended -------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const WikiSourceMarkSchema = z.object({
  /** The number the reader prints after the paragraph: [n]. */
  n: z.number().int().min(1),
  claimId: WikiIdSchema,
  repo: WikiRepoSchema,
  path: z.string(),
  line: z.number().int(),
  lineEnd: z.number().int().optional(),
  commit: WikiCommitSchema,
  state: WikiSourceStateSchema,
  flagged: z.boolean(),
  /** `path#L12` or `path#L12-L20`: the part of a code host address after the file's own address; Cloud builds the rest from the project's repository record. */
  codeHostPath: z.string(),
}).strict();
export type WikiSourceMark = z.infer<typeof WikiSourceMarkSchema>;

export const WikiPageViewResponseSchema = WikiPageResponseSchema.extend({
  contents: z.array(z.object({ blockId: WikiIdSchema, level: z.union([z.literal(2), z.literal(3)]), text: z.string() }).strict()),
  marks: z.array(WikiSourceMarkSchema),
  blockMarks: z.record(z.string(), z.array(z.number().int().min(1))),
  diagrams: z.array(z.object({ blockId: WikiIdSchema, mermaid: z.string(), edges: z.array(z.object({ from: z.string(), to: z.string(), label: z.string(), mark: z.number().int().min(1) }).strict()) }).strict()),
  staleBlockIds: z.array(WikiIdSchema),
  freshness: WikiPageFreshnessSchema,
}).strict();
export type WikiPageViewResponse = z.infer<typeof WikiPageViewResponseSchema>;

/** The pieces of a page view that are computed from the page itself (no head, no check): contents, numbered marks, the marks per block and the diagrams' edges. Pure. */
export function wikiPageViewParts(read: Pick<WikiPageRead, "page" | "staleBlockIds" | "flags">): Pick<WikiPageViewResponse, "contents" | "marks" | "blockMarks" | "diagrams" | "staleBlockIds"> {
  const { page } = read;
  const flagged = new Set(read.flags.filter((flag) => flag.claimId !== undefined).map((flag) => flag.claimId!));
  const claims = new Map(page.claims.map((claim) => [claim.claimId, claim]));
  const marks: WikiSourceMark[] = [];
  const blockMarks: Record<string, number[]> = {};
  const markOf = new Map<string, number>();
  const contents: WikiPageViewResponse["contents"] = [];
  const diagrams: WikiPageViewResponse["diagrams"] = [];
  const cite = (claimId: string): number | undefined => {
    const claim = claims.get(claimId);
    const first: WikiCitation | undefined = claim?.citations[0];
    if (claim === undefined || first === undefined) return undefined;
    const known = markOf.get(claimId);
    if (known !== undefined) return known;
    const n = marks.length + 1;
    markOf.set(claimId, n);
    marks.push({
      n, claimId, repo: first.repo, path: first.path, line: first.line, ...(first.lineEnd === undefined ? {} : { lineEnd: first.lineEnd }), commit: first.commit, state: claim.source, flagged: flagged.has(claimId),
      codeHostPath: `${first.path}#L${String(first.line)}${first.lineEnd === undefined ? "" : `-L${String(first.lineEnd)}`}`,
    });
    return n;
  };
  for (const block of page.blocks) {
    if (block.kind === "heading") { contents.push({ blockId: block.blockId, level: block.level, text: block.text }); continue; }
    const numbers = block.claimIds.map(cite).filter((n): n is number => n !== undefined);
    blockMarks[block.blockId] = numbers;
    if (block.kind === "diagram") {
      const edges = block.claimIds.flatMap((claimId) => {
        const claim = claims.get(claimId);
        const mark = markOf.get(claimId);
        const parts = claim === undefined ? undefined : /^(.*) -> (.*): (.*)$/u.exec(claim.text);
        return parts === null || parts === undefined || mark === undefined ? [] : [{ from: parts[1]!, to: parts[2]!, label: parts[3]!, mark }];
      });
      diagrams.push({ blockId: block.blockId, mermaid: block.mermaid, edges });
    }
  }
  return { contents, marks, blockMarks, diagrams, staleBlockIds: read.staleBlockIds };
}

// ---- History ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const WikiHistoryEntrySchema = z.object({
  buildId: WikiIdSchema,
  kind: z.enum(WIKI_BUILD_KINDS),
  state: z.enum(WIKI_BUILD_STATES),
  startedAt: isoTime,
  endedAt: isoTime.optional(),
  /** `a person` or `Rovara`: never a person's id. */
  startedBy: z.enum(["a person", "Rovara"]),
  pagesWritten: z.number().int().min(0),
  claimsKept: z.number().int().min(0),
  claimsDropped: z.number().int().min(0),
  spentCents: z.number().int().min(0).optional(),
  stopReason: z.enum(WIKI_BUILD_STOP_REASONS).optional(),
  repos: z.array(WikiRepoCommitSchema).max(200),
}).strict();
export type WikiHistoryEntry = z.infer<typeof WikiHistoryEntrySchema>;
export const WIKI_HISTORY_MAX = 30;
export const WikiHistoryResponseSchema = z.object({ project: WikiProjectSchema, builds: z.array(WikiHistoryEntrySchema).max(WIKI_HISTORY_MAX) }).strict();
export type WikiHistoryResponse = z.infer<typeof WikiHistoryResponseSchema>;

// ---- Settings drawer --------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** `deleted`: a person deleted the wiki; Rovara does not build it again by itself. */
export const WIKI_AUTO_STATES = ["not_started", "started", "waiting", "not_applicable", "deleted"] as const;
export const WikiEstimateSchema = z.object({
  /** `measured`: the per-page figure is the median of this project's finished builds. `not_measured`: nothing measured yet, so no dollar estimate is given (only the cap). */
  basis: z.enum(["measured", "not_measured"]),
  builds: z.number().int().min(0),
  perPageCents: z.number().int().min(0).optional(),
  pages: z.number().int().min(0),
  estimateCents: z.number().int().min(0).optional(),
  /** The cap the build runs under now, in cents. */
  capCents: z.number().int().min(0),
  line: z.string().max(300),
}).strict();
export type WikiEstimate = z.infer<typeof WikiEstimateSchema>;

/**
 * What the company's default answers: the choice, who may change it, and the estimate line the new-project step shows beside "Build the wiki automatically?". A new project has no finished build to measure from, so the
 * estimate is the "not measured yet" line with the cap a build would run under.
 */
export const WikiAutoDefaultViewSchema = z.object({
  on: z.boolean(),
  canManage: z.boolean(),
  question: z.literal(WIKI_AUTO_CONNECT_QUESTION),
  estimate: WikiEstimateSchema,
  changedAt: z.string().datetime({ offset: false }).optional(),
}).strict();
export type WikiAutoDefaultView = z.infer<typeof WikiAutoDefaultViewSchema>;


export const WikiSettingsResponseSchema = z.object({
  project: WikiProjectSchema,
  canManage: z.boolean(),
  lastBuild: WikiHistoryEntrySchema.extend({ report: z.object({ pagesPlanned: z.number().int().min(0).optional(), pagesWritten: z.number().int().min(0), claimsKept: z.number().int().min(0), claimsDropped: z.number().int().min(0), skipped: z.number().int().min(0), endWord: z.enum(WIKI_BUILD_END_WORDS).optional() }).strict() }).strict().optional(),
  freshness: WikiFreshnessSchema,
  agents: z.object({ on: z.boolean() }).strict(),
  /** Batch WIKI-AUTO-SWITCH: the project's automatic build and upkeep switch, who may change it (`canManage` above) and, beside it, `estimate`. */
  autoSwitch: WikiAutoSwitchViewSchema,
  upkeep: z.object({ on: z.boolean(), ran: z.boolean(), reason: z.string().max(300).optional() }).strict(),
  auto: z.object({ state: z.enum(WIKI_AUTO_STATES), reason: z.string().max(300).optional(), at: isoTime.optional() }).strict(),
  estimate: WikiEstimateSchema,
  readers: z.literal("Everyone with a role on this project can read the wiki."),
}).strict();
export type WikiSettingsResponse = z.infer<typeof WikiSettingsResponseSchema>;
export const WIKI_READERS_LINE = "Everyone with a role on this project can read the wiki." as const;
