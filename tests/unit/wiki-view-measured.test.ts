// Batch WIKI-CODE: the view contract's pure parts (tree, numbered source marks, freshness lines), the measured cost (estimate, caps with headroom) and the automatic build's decisions.
import { describe, expect, it } from "vitest";
import {
  WIKI_BUILD_LIMITS_DEFAULT, WikiPageViewResponseSchema, WikiTreeResponseSchema, buildWikiTree, effectiveWikiBuildLimits, pageFreshnessLine, wikiFreshnessLine, wikiPageViewParts,
  type WikiBuildRecord, type WikiIndexEntry, type WikiPage, type WikiPageRead,
} from "@agentx/contracts";
import { WIKI_COST_HEADROOM, WIKI_MEASURED_CAP_FLOOR_CENTS, limitsWithMeasured, measuredOf, namedWikiLimits, wikiEstimateOf } from "../../packages/broker/src/core/wiki-build/measured.js";
import { WIKI_AUTO_RETRY_MS, WIKI_AUTO_WORDS, reposKeyOf, runWikiAuto, type WikiAutoDeps } from "../../packages/broker/src/core/wiki-build/auto.js";
import { markWikiAutoDeleted, pageFreshnessOf, readWikiAutoState, wikiFreshnessOf } from "../../packages/broker/src/core/wiki/freshness.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { COMPANY_A } from "../support/wiki-build-fixtures.js";

const SHA = "a".repeat(40);
const HEAD = "b".repeat(40);
const entry = (pageId: string, kind: WikiIndexEntry["kind"], extra: Partial<WikiIndexEntry> = {}): WikiIndexEntry => ({
  pageId, kind, title: pageId, summary: "s", order: 0, repos: [{ repo: "api", commit: SHA }], writtenAt: "2026-12-10T10:00:00.000Z", claims: { found: 2, changed: 0 }, flagged: false, ...extra,
});

describe("the tree", () => {
  it("groups pages in a fixed order, puts module pages under their repository, topics flat, and marks attention", () => {
    const tree = buildWikiTree("beacon", [
      entry("m-api-src", "module", { parentId: "repo-api", order: 1 }), entry("topic-b", "topic", { order: 1 }), entry("repo-api", "repo", { order: 1 }), entry("overview", "overview"),
      entry("architecture", "architecture", { claims: { found: 1, changed: 1 } }), entry("topic-a", "topic", { order: 0, flagged: true }), entry("connections", "connections"), entry("repo-web", "repo", { order: 2 }),
      entry("orphan", "module", { parentId: "repo-gone" }),
    ]);
    expect(WikiTreeResponseSchema.safeParse(tree).success).toBe(true);
    expect(tree.groups.map((group) => group.group)).toEqual(["overview", "architecture", "topics", "repositories", "connections"]);
    expect(tree.groups[1]!.nodes[0]!.attention).toBe("changed");
    expect(tree.groups[2]!.nodes.map((node) => [node.pageId, node.attention])).toEqual([["topic-a", "disputed"], ["topic-b", "none"]]);
    const repos = tree.groups[3]!.nodes;
    expect(repos.map((node) => node.pageId)).toEqual(["orphan", "repo-api", "repo-web"]);
    expect(repos.find((node) => node.pageId === "repo-api")!.children.map((child) => child.pageId)).toEqual(["m-api-src"]);
    expect(tree.pageCount).toBe(9);
    expect(buildWikiTree("beacon", [])).toMatchObject({ state: "empty", groups: [], pageCount: 0 });
  });
});

describe("a page's numbered source marks, contents and diagram", () => {
  const page: WikiPage = {
    pageId: "architecture", kind: "architecture", title: "Architecture", summary: "s", order: 0, repos: [{ repo: "api", commit: SHA }], buildId: "build-1", writtenAt: "2026-12-10T10:00:00.000Z",
    blocks: [
      { kind: "heading", blockId: "b001", level: 2, text: "Parts" },
      { kind: "paragraph", blockId: "b002", text: "A. B.", claimIds: ["c001", "c002"] },
      { kind: "heading", blockId: "b003", level: 2, text: "Diagram" },
      { kind: "diagram", blockId: "b004", mermaid: 'flowchart LR\n  n1["a"]\n  n2["b"]\n  n1 -->|"x"| n2', claimIds: ["c003"] },
    ],
    claims: [
      { claimId: "c001", text: "A.", source: "found", checkedAt: "2026-12-10T10:00:00.000Z", citations: [{ repo: "api", path: "src/a.ts", commit: SHA, line: 3, lineEnd: 9, quote: "SECRET QUOTE TEXT HERE" }] },
      { claimId: "c002", text: "B.", source: "changed", checkedAt: "2026-12-10T10:00:00.000Z", citations: [{ repo: "api", path: "src/b.ts", commit: SHA, line: 7, quote: "SECRET QUOTE TEXT HERE" }] },
      { claimId: "c003", text: "a -> b: x", source: "found", checkedAt: "2026-12-10T10:00:00.000Z", citations: [{ repo: "api", path: "src/c.ts", commit: SHA, line: 1, quote: "SECRET QUOTE TEXT HERE" }] },
    ],
  };
  const read: WikiPageRead = { page, notes: [], flags: [{ flagId: "f0001", pageId: "architecture", state: "open", claimId: "c002" }], staleBlockIds: ["b002"] };

  it("numbers marks in reading order, one per claim, with the block they sit at; edges carry their mark; no quote leaves", () => {
    const parts = wikiPageViewParts(read);
    expect(parts.contents).toEqual([{ blockId: "b001", level: 2, text: "Parts" }, { blockId: "b003", level: 2, text: "Diagram" }]);
    expect(parts.marks.map((mark) => [mark.n, mark.claimId, mark.state, mark.flagged, mark.codeHostPath])).toEqual([[1, "c001", "found", false, "src/a.ts#L3-L9"], [2, "c002", "changed", true, "src/b.ts#L7"], [3, "c003", "found", false, "src/c.ts#L1"]]);
    expect(parts.blockMarks).toEqual({ b002: [1, 2], b004: [3] });
    expect(parts.diagrams).toEqual([{ blockId: "b004", mermaid: page.blocks[3] && "mermaid" in page.blocks[3] ? page.blocks[3].mermaid : "", edges: [{ from: "a", to: "b", label: "x", mark: 3 }] }]);
    expect(parts.staleBlockIds).toEqual(["b002"]);
    expect(JSON.stringify(parts)).not.toContain("SECRET QUOTE");
  });

  it("freshness of a page: changed beats behind beats current; the line is made from fixed words", () => {
    const drift = { heads: [{ repo: "api", commit: HEAD }], headsHash: "x", headsSeenAt: "2026-12-12T00:00:00.000Z", checkedAt: "2026-12-12T03:10:00.000Z", pagesRepinned: 0, pagesChanged: 1, outcome: "checked" as const };
    expect(pageFreshnessOf(read, drift, undefined)).toMatchObject({ state: "changed", changedClaims: 1, totalClaims: 3, line: `Written at ${SHA.slice(0, 7)}. The code has moved; 1 section may be out of date.` });
    const quiet = { ...read, page: { ...page, claims: page.claims.map((claim) => ({ ...claim, source: "found" as const })) } };
    expect(pageFreshnessOf(quiet, drift, undefined).state).toBe("behind");
    expect(pageFreshnessOf(quiet, { ...drift, heads: [{ repo: "api", commit: SHA }] }, undefined)).toMatchObject({ state: "current", line: `Current as of ${SHA.slice(0, 7)}.` });
    expect(pageFreshnessOf(quiet, undefined, undefined).state).toBe("unknown");
    const response = { project: "beacon", page: { pageId: page.pageId, kind: page.kind, title: page.title, summary: page.summary, repos: page.repos, writtenAt: page.writtenAt, blocks: page.blocks, claims: [] }, notes: [], openFlags: 0, trustLine: "Written by Rovara from the code. It can be wrong. The code is the truth.", ...wikiPageViewParts(read), freshness: pageFreshnessOf(read, drift, undefined) };
    expect(WikiPageViewResponseSchema.safeParse(response).success).toBe(true);
    expect(pageFreshnessLine({ state: "unknown", pinned: [{ repo: "api", commit: SHA }], changedClaims: 0 })).toBe(`Written at ${SHA.slice(0, 7)}.`);
  });

  it("the whole wiki's freshness: current once the check saw the head and every page rests on it; behind otherwise; upkeep says why when it did not run", () => {
    const drift = { heads: [{ repo: "api", commit: SHA }], headsHash: "x", headsSeenAt: "2026-12-12T00:00:00.000Z", checkedAt: "2026-12-12T03:10:00.000Z", pagesRepinned: 4, pagesChanged: 0, outcome: "checked" as const };
    const current = wikiFreshnessOf({ index: [entry("overview", "overview")], drift, status: undefined });
    expect(current).toMatchObject({ state: "current", pagesTotal: 1, pagesRepinned: 4, upkeep: { ran: false } });
    expect(current.line).toBe(`Up to date as of ${SHA.slice(0, 7)} (checked 2026-12-12 03:10 UTC).`);
    const behind = wikiFreshnessOf({ index: [entry("overview", "overview", { claims: { found: 1, changed: 1 } })], drift: { ...drift, heads: [{ repo: "api", commit: HEAD }] }, status: { ran: false, reason: "Nightly upkeep is paused at its monthly limit.", at: "2026-12-12T04:30:00.000Z" } });
    expect(behind.state).toBe("behind");
    expect(behind.upkeep).toMatchObject({ ran: false, reason: "Nightly upkeep is paused at its monthly limit." });
    expect(wikiFreshnessOf({ index: [entry("overview", "overview")], drift: undefined, status: undefined }).state).toBe("unknown");
    expect(wikiFreshnessOf({ index: [], drift: undefined, status: undefined })).toMatchObject({ state: "empty", line: "No wiki yet." });
    expect(wikiFreshnessOf({ index: [entry("overview", "overview")], drift, status: { ran: true, at: "2026-12-12T04:30:00.000Z" }, upkeepReason: "Nightly upkeep is off, so out-of-date pages are not rewritten at night. Refresh now rewrites them." }).upkeep.reason).toContain("Nightly upkeep is off");
    expect(wikiFreshnessLine({ state: "unknown", pinned: [{ repo: "api", commit: SHA }], pagesChanged: 0 })).toContain("Not checked");
  });
});

const record = (spentCents: number | undefined, pagesWritten: number, extra: Partial<WikiBuildRecord> = {}): WikiBuildRecord => ({
  buildId: `build-${String(spentCents)}-${String(pagesWritten)}`, kind: "first", state: "done", startedAt: "2026-12-10T10:00:00.000Z", repos: [], counts: { pagesWritten, claimsKept: 10, claimsDropped: 1, skipped: 0 }, dropped: [], skipped: [],
  ...(spentCents === undefined ? {} : { spentCents }), ...extra,
});

describe("cost per build, measured", () => {
  it("measures the median cost per page of finished builds that wrote enough pages, and the dearest page", () => {
    expect(measuredOf([])).toBeUndefined();
    expect(measuredOf([record(100, 2), record(undefined, 10), record(500, 10, { state: "failed" })])).toBeUndefined();
    expect(measuredOf([record(500, 10, { maxPageCents: 40 }), record(900, 10, { maxPageCents: 70 }), record(300, 10)])).toEqual({ builds: 3, perPageCents: 50, maxPageCents: 70 });
  });

  it("with nothing measured the placeholder limits stand and the estimate gives no dollar guess; with a measurement the cap is the figure x pages x headroom, within the floor and the maximum, and never loosens a limit someone set", () => {
    const base = effectiveWikiBuildLimits();
    expect(limitsWithMeasured(base, undefined, 40)).toEqual(base);
    const estimate = wikiEstimateOf({ measured: undefined, pages: 40, limits: base });
    expect(estimate).toMatchObject({ basis: "not_measured", capCents: WIKI_BUILD_LIMITS_DEFAULT.budgetCents });
    expect(estimate.estimateCents).toBeUndefined();
    expect(estimate.line).toContain("not measured yet");
    const measured = { builds: 2, perPageCents: 30, maxPageCents: 80 };
    const limits = limitsWithMeasured(base, measured, 40);
    expect(limits.budgetCents).toBe(Math.ceil(30 * 40 * WIKI_COST_HEADROOM));
    expect(limits.pageReserveCents).toBe(Math.ceil(80 * WIKI_COST_HEADROOM));
    expect(limitsWithMeasured(base, { builds: 1, perPageCents: 1 }, 3).budgetCents).toBe(WIKI_MEASURED_CAP_FLOOR_CENTS);
    expect(limitsWithMeasured(base, { builds: 1, perPageCents: 9_000 }, 300).budgetCents).toBe(10_000);
    // A lower cap a person or the company set stays.
    expect(limitsWithMeasured({ ...base, budgetCents: 700, pageReserveCents: 50 }, { builds: 1, perPageCents: 90, maxPageCents: 500 }, 40)).toMatchObject({ budgetCents: 700, pageReserveCents: 50 });
    expect(wikiEstimateOf({ measured, pages: 40, limits: base })).toMatchObject({ basis: "measured", perPageCents: 30, estimateCents: 1_200, capCents: 1_800, line: "About 40 pages, about $12 (measured on 2 earlier builds). Capped at $18." });
  });

  it("a cap or reserve the project's setting or the company's lock names stays, even when it equals the placeholder", () => {
    const lock = { budgetCents: WIKI_BUILD_LIMITS_DEFAULT.budgetCents };
    const base = effectiveWikiBuildLimits(undefined, lock);
    const measured = { builds: 3, perPageCents: 200, maxPageCents: 400 };
    expect(namedWikiLimits(undefined, lock)).toEqual({ budgetCents: true, pageReserveCents: false });
    expect(limitsWithMeasured(base, measured, 100, namedWikiLimits(undefined, lock)).budgetCents).toBe(WIKI_BUILD_LIMITS_DEFAULT.budgetCents);
    expect(limitsWithMeasured(base, measured, 100, namedWikiLimits({ pageReserveCents: WIKI_BUILD_LIMITS_DEFAULT.pageReserveCents }, undefined)).pageReserveCents).toBe(WIKI_BUILD_LIMITS_DEFAULT.pageReserveCents);
  });
});

describe("the automatic build", () => {
  function auto(overrides: Partial<WikiAutoDeps> = {}) {
    const store = new MemoryDocumentStore();
    const clock = { now: Date.parse("2026-12-13T12:00:00.000Z") };
    const started: Array<{ requestKey: string; rewriteMaps: boolean }> = [];
    const deps: WikiAutoDeps = {
      store, companyId: COMPANY_A, now: () => clock.now, enabled: async () => true, repositories: async () => ["api"], pages: async () => 0,
      start: async (_project, input) => { started.push(input); return { outcome: "started", taskId: "t", duplicate: false }; }, ...overrides,
    };
    return { store, clock, started, deps };
  }

  it("builds a project that has no wiki once, then leaves it alone; a new repository builds again and rewrites the whole-project pages", async () => {
    const a = auto();
    expect(await runWikiAuto(a.deps, "beacon")).toEqual({ outcome: "started" });
    expect(a.started).toEqual([{ requestKey: reposKeyOf(["api"]), rewriteMaps: false }]);
    expect(await runWikiAuto(a.deps, "beacon")).toEqual({ outcome: "nothing" });
    expect(a.started).toHaveLength(1);
    const more = { ...a.deps, repositories: async () => ["api", "web"], pages: async () => 7 };
    expect(await runWikiAuto(more, "beacon")).toEqual({ outcome: "started" });
    expect(a.started[1]).toEqual({ requestKey: reposKeyOf(["api", "web"]), rewriteMaps: true });
  });

  it("a wiki that already existed is noted, not rebuilt; a project with no repository is not applicable", async () => {
    const a = auto({ pages: async () => 12 });
    expect(await runWikiAuto(a.deps, "beacon")).toEqual({ outcome: "not_applicable" });
    expect(a.started).toHaveLength(0);
    expect(await runWikiAuto(a.deps, "beacon")).toEqual({ outcome: "nothing" });
    expect(await runWikiAuto(auto({ repositories: async () => [] }).deps, "beacon")).toEqual({ outcome: "not_applicable" });
    expect(await runWikiAuto(auto({ repositories: async () => undefined }).deps, "beacon")).toEqual({ outcome: "not_applicable" });
  });

  it("when a lock is closed nothing starts and the reason is written; it is tried again after an hour, never before", async () => {
    let answer: Awaited<ReturnType<WikiAutoDeps["start"]>> = { outcome: "no_cost_cap" };
    const a = auto({ start: async () => answer });
    expect(await runWikiAuto(a.deps, "beacon")).toEqual({ outcome: "waiting", reason: WIKI_AUTO_WORDS.no_cost_cap });
    a.clock.now += WIKI_AUTO_RETRY_MS - 1;
    expect(await runWikiAuto(a.deps, "beacon")).toMatchObject({ outcome: "nothing", reason: WIKI_AUTO_WORDS.no_cost_cap });
    answer = { outcome: "started", taskId: "t", duplicate: false };
    a.clock.now += 2;
    expect(await runWikiAuto(a.deps, "beacon")).toEqual({ outcome: "started" });
    expect(await runWikiAuto(a.deps, "beacon")).toEqual({ outcome: "nothing" });
  });

  it("a wiki a person deleted is never rebuilt by itself, not even for a new repository; once a person builds it again it is theirs", async () => {
    let pages = 0;
    const a = auto({ pages: async () => pages });
    expect(await runWikiAuto(a.deps, "beacon")).toEqual({ outcome: "started" });
    await markWikiAutoDeleted(a.deps, "beacon");
    expect(await runWikiAuto(a.deps, "beacon")).toEqual({ outcome: "nothing" });
    const more = { ...a.deps, repositories: async () => ["api", "web"] };
    a.clock.now += 10 * WIKI_AUTO_RETRY_MS;
    expect(await runWikiAuto(more, "beacon")).toEqual({ outcome: "nothing" });
    expect(a.started).toHaveLength(1);
    expect(await readWikiAutoState(a.deps, "beacon")).toMatchObject({ state: "deleted" });
    pages = 9;
    expect(await runWikiAuto(more, "beacon")).toEqual({ outcome: "not_applicable" });
    expect(await runWikiAuto(more, "beacon")).toEqual({ outcome: "nothing" });
    expect(a.started).toHaveLength(1);
  });

  it("a wiki a person built while the automatic build waited is not written again by it", async () => {
    let pages = 0;
    const a = auto({ pages: async () => pages, start: async () => ({ outcome: "no_cost_cap" }) });
    expect(await runWikiAuto(a.deps, "beacon")).toMatchObject({ outcome: "waiting" });
    pages = 5;
    a.clock.now += WIKI_AUTO_RETRY_MS + 1;
    expect(await runWikiAuto({ ...a.deps, start: async () => { throw new Error("must not start"); } }, "beacon")).toEqual({ outcome: "not_applicable" });
  });

  it("a start that throws is a waiting build with a plain reason, never an exception", async () => {
    const a = auto({ start: async () => { throw new Error("boom"); } });
    expect(await runWikiAuto(a.deps, "beacon")).toMatchObject({ outcome: "waiting" });
  });
});
