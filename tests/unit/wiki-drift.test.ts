// Batch WIKI-CODE: the free freshness check's edge cases (the fixture end to end is in wiki-code-e2e.test.ts): no wiki, an unreadable head, an unreadable file, a compare that cannot say, a quote that moved, a page already
// marked, other pages and other companies untouched, and what the store keeps on a re-pin.
import { describe, expect, it } from "vitest";
import { orgProjectCatalogKey, type OrgId, type WikiPageWrite } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createWikiStore } from "../../packages/broker/src/core/wiki/store.js";
import { readWikiDriftState, runWikiDrift, type WikiDriftDeps } from "../../packages/broker/src/core/wiki/drift.js";
import { wikiFreshnessOf } from "../../packages/broker/src/core/wiki/freshness.js";
import { WIKI_DRIFT_EVERY_MS, createWikiAlways } from "../../packages/broker/src/core-host/wiki-always.js";
import { COMPANY_A, COMPANY_B } from "../support/wiki-build-fixtures.js";

const OLD = "1".repeat(40);
const HEAD = "2".repeat(40);
const QUOTE = "export const MAX_REFUND_DAYS = 30;";
const FILE = ["import x from 'y';", "", "export const MAX_REFUND_DAYS = 30;", "export const OTHER = 1;"].join("\n");

const page = (pageId: string, path: string, commit = OLD): WikiPageWrite => ({
  pageId, kind: "module", title: pageId, summary: "s", order: 0, repos: [{ repo: "web", commit }], buildId: "build-0001",
  blocks: [{ kind: "heading", blockId: "h0001", level: 2, text: "H" }, { kind: "paragraph", blockId: "p0001", text: "A sentence.", claimIds: ["c0001"] }],
  claims: [{ claimId: "c0001", text: "A sentence.", citations: [{ repo: "web", path, commit, line: 3, quote: QUOTE }], source: "found", checkedAt: "2026-12-10T09:00:00.000Z" }],
});

function setup(company: OrgId = COMPANY_A) {
  const store = new MemoryDocumentStore();
  const clock = { now: Date.parse("2026-12-13T12:00:00.000Z") };
  const wiki = createWikiStore({ store, companyId: company, now: () => clock.now });
  const reads: string[] = [];
  const files = new Map<string, string | Error>([[`web:src/a.ts@${HEAD}`, FILE], [`web:src/b.ts@${HEAD}`, FILE]]);
  const state = { heads: [{ repo: "web", commit: HEAD }] as Array<{ repo: string; commit: string }>, changed: undefined as ReadonlySet<string> | undefined };
  const deps: WikiDriftDeps = {
    store, companyId: company, now: () => clock.now, wiki, heads: async () => { if (state.heads.length === 0) throw new Error("host down"); return state.heads; }, changedPaths: async () => state.changed,
    read: () => async (repository, path, commit) => { reads.push(path); const found = files.get(`${repository}:${path}@${commit}`); if (found instanceof Error) throw found; return found; },
  };
  return { store, clock, wiki, deps, reads, files, state };
}

describe("the free freshness check", () => {
  it("a project with no wiki, and a code host that cannot name the head, change nothing", async () => {
    const s = setup();
    expect(await runWikiDrift(s.deps, "beacon")).toMatchObject({ outcome: "no_wiki" });
    await s.wiki.writePage("beacon", page("a", "src/a.ts"));
    s.state.heads = [];
    expect(await runWikiDrift(s.deps, "beacon")).toMatchObject({ outcome: "heads_unreadable", pagesRepinned: 0 });
    expect((await s.wiki.readIndex("beacon"))[0]!.repos[0]!.commit).toBe(OLD);
  });

  it("a compare that cannot say re-reads the cited places: a quote that is still within 3 lines keeps the page, and the re-pin moves its claims and citations to the head and clears `changed`", async () => {
    const s = setup();
    await s.wiki.writePage("beacon", page("a", "src/a.ts"));
    await s.wiki.markClaims("beacon", "a", [{ claimId: "c0001", source: "changed" }]);
    s.files.set(`web:src/a.ts@${HEAD}`, ["// one new line", "import x from 'y';", "", "export const MAX_REFUND_DAYS = 30;"].join("\n"));
    s.state.changed = undefined;
    expect(await runWikiDrift(s.deps, "beacon")).toMatchObject({ pagesChecked: 1, pagesRepinned: 1, pagesChanged: 0 });
    expect(s.reads).toEqual(["src/a.ts"]);
    const read = (await s.wiki.readPage("beacon", "a", "person"))!;
    expect(read.page.repos).toEqual([{ repo: "web", commit: HEAD }]);
    expect(read.page.claims[0]).toMatchObject({ source: "found", citations: [{ commit: HEAD, line: 3 }] });
    expect((await s.wiki.readIndex("beacon"))[0]).toMatchObject({ claims: { found: 1, changed: 0 } });
    expect(read.page.writtenAt).toBe("2026-12-13T12:00:00.000Z");
  });

  it("a quote that is gone marks the claim `changed`, keeps the old pin, and the page is looked at once per head; notes and flags stay", async () => {
    const s = setup();
    await s.wiki.writePage("beacon", page("a", "src/a.ts"));
    await s.wiki.addNote("beacon", { pageId: "a", text: "A note.", authorId: "ada" });
    s.files.set(`web:src/a.ts@${HEAD}`, "nothing relevant\nhere\nat\nall\n");
    s.state.changed = new Set(["src/a.ts"]);
    s.clock.now += 1_000;
    expect(await runWikiDrift(s.deps, "beacon")).toMatchObject({ pagesChanged: 1, pagesRepinned: 0 });
    const index = (await s.wiki.readIndex("beacon"))[0]!;
    expect(index).toMatchObject({ claims: { found: 0, changed: 1 }, repos: [{ repo: "web", commit: OLD }] });
    expect(index.checkedAt).toBeDefined();
    expect((await s.wiki.readPage("beacon", "a", "person"))!.notes).toHaveLength(1);
    s.reads.length = 0;
    expect(await runWikiDrift(s.deps, "beacon")).toMatchObject({ pagesChecked: 0 });
    expect(s.reads).toEqual([]);
  });

  it("an unreadable file decides nothing for that page (never a pass, never a mark); the other pages are still decided", async () => {
    const s = setup();
    await s.wiki.writePage("beacon", page("a", "src/a.ts"));
    await s.wiki.writePage("beacon", page("b", "src/b.ts"));
    s.files.set(`web:src/a.ts@${HEAD}`, new Error("host timeout"));
    s.state.changed = undefined;
    expect(await runWikiDrift(s.deps, "beacon")).toMatchObject({ pagesUnreadable: 1, pagesRepinned: 1, pagesChanged: 0 });
    const index = await s.wiki.readIndex("beacon");
    expect(index.find((entry) => entry.pageId === "a")).toMatchObject({ repos: [{ commit: OLD }], claims: { found: 1, changed: 0 } });
    expect(index.find((entry) => entry.pageId === "a")!.checkedAt).toBeUndefined();
    expect(index.find((entry) => entry.pageId === "b")!.repos[0]!.commit).toBe(HEAD);
  });

  it("a page already on the head, and a page of a repository the host did not name, are left alone", async () => {
    const s = setup();
    await s.wiki.writePage("beacon", page("current", "src/a.ts", HEAD));
    await s.wiki.writePage("beacon", { ...page("other", "src/a.ts"), repos: [{ repo: "gone", commit: OLD }], claims: [{ ...page("other", "src/a.ts").claims[0]!, citations: [{ repo: "gone", path: "src/a.ts", commit: OLD, line: 3, quote: QUOTE }] }] });
    expect(await runWikiDrift(s.deps, "beacon")).toMatchObject({ pagesSkipped: 1, pagesUnreadable: 1, pagesRepinned: 0, pagesChanged: 0 });
    expect(s.reads).toEqual([]);
  });

  it("a run stops starting pages at its deadline and writes its state; the next run picks up only the pages not reached", async () => {
    const s = setup();
    await s.wiki.writePage("beacon", page("a", "src/a.ts"));
    await s.wiki.writePage("beacon", page("b", "src/b.ts"));
    s.state.changed = new Set(["src/a.ts", "src/b.ts"]);
    expect(await runWikiDrift(s.deps, "beacon", { deadline: s.clock.now })).toMatchObject({ pagesChecked: 0, pagesSkipped: 2 });
    expect(s.reads).toEqual([]);
    expect(await readWikiDriftState(s.deps, "beacon")).toMatchObject({ outcome: "checked", heads: [{ repo: "web", commit: HEAD }] });
    expect(await runWikiDrift(s.deps, "beacon", { deadline: s.clock.now + 1 })).toMatchObject({ pagesChecked: 2, pagesRepinned: 2 });
  });

  it("a code host that cannot name the head is asked again only after an hour by the always-on pass, and the wiki is never called current", async () => {
    const s = setup();
    await s.wiki.writePage("beacon", page("a", "src/a.ts"));
    await s.store.put({ item: { ...orgProjectCatalogKey(COMPANY_A, "beacon"), entityType: "PROJECT_CATALOG" } });
    let asked = 0;
    s.state.heads = [];
    const deps: WikiDriftDeps = { ...s.deps, heads: async () => { asked += 1; throw new Error("host down"); } };
    const always = createWikiAlways({ companyId: COMPANY_A, store: s.store, now: () => s.clock.now, drift: deps, log: () => undefined });
    await always.pass({ budgetMs: 10_000 });
    expect(asked).toBe(1);
    const state = await readWikiDriftState(s.deps, "beacon");
    expect(state).toMatchObject({ outcome: "heads_unreadable", heads: [] });
    expect(wikiFreshnessOf({ index: await s.wiki.readIndex("beacon"), drift: state, status: undefined }).state).toBe("unknown");
    s.clock.now += 5 * 60_000;
    await always.pass({ budgetMs: 10_000 });
    expect(asked).toBe(1);
    s.clock.now += WIKI_DRIFT_EVERY_MS;
    await always.pass({ budgetMs: 10_000 });
    expect(asked).toBe(2);
  });

  it("another company's wiki of the same project name is never touched", async () => {
    const a = setup(COMPANY_A);
    await a.wiki.writePage("beacon", page("a", "src/a.ts"));
    const otherWiki = createWikiStore({ store: a.store, companyId: COMPANY_B, now: () => a.clock.now });
    await otherWiki.writePage("beacon", page("a", "src/a.ts"));
    a.state.changed = new Set();
    await runWikiDrift(a.deps, "beacon");
    expect((await otherWiki.readIndex("beacon"))[0]!.repos[0]!.commit).toBe(OLD);
    expect((await a.wiki.readIndex("beacon"))[0]!.repos[0]!.commit).toBe(HEAD);
  });
});
