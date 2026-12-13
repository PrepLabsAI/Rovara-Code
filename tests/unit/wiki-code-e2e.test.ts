// Batch WIKI-CODE: one small fixture repository, end to end: plan (with the topic planning step) -> pages -> citations -> diagram -> free drift check -> re-pin / mark changed -> the refresh rewrites ONLY the marked pages.
// The store, the citation check, the page loop and the drift check are the real ones; only the code host (a map of files by commit) and the starter are fakes.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WIKI_TOPIC_PLAN_ID, type WikiBuildRecord } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createWikiStore } from "../../packages/broker/src/core/wiki/store.js";
import { runWikiDrift, readWikiDriftState, type WikiDriftDeps } from "../../packages/broker/src/core/wiki/drift.js";
import { nextWikiPage, readWikiBuildPointer, startWikiBuild, submitWikiPage, type WikiBuildDeps, type WikiBuildStanding, type WikiPageLoopDeps } from "../../packages/broker/src/core/wiki-build/run.js";
import { modulePageId, topicPageId } from "../../packages/broker/src/core/wiki-build/plan.js";
import { API_SHA, COMPANY_A, FakeStarter, area, fileMap, repoEntry } from "../support/wiki-build-fixtures.js";
import type { CitationFileReader } from "../../packages/broker/src/core/citations/citation-check.js";

const ADMIN = "person-admin";
const NEW_SHA = "c".repeat(40);
const SERVER = "export function startServer(port: number) {\n  return listen(port, routes);\n}\n";
const AUTH = "export function signIn(user: string) {\n  return openSession(user);\n}\n";
const AUTH_REWRITTEN = "export function login(): void {\n  throw new Error('moved');\n}\n";
const SERVER_QUOTE = "export function startServer(port: number) {";
const AUTH_QUOTE = "export function signIn(user: string) {";

const cite = (path: string, quote: string, commit = API_SHA) => ({ repo: "api", path, commit, line: 1, quote });
function draftFor(pageId: string, commit: string): unknown {
  const server = cite("src/server.ts", SERVER_QUOTE, commit);
  const auth = cite("src/auth.ts", AUTH_QUOTE, commit);
  const claim = (sentence: string, citation: ReturnType<typeof cite>) => ({ sentence, citations: [citation] });
  if (pageId === WIKI_TOPIC_PLAN_ID) return { pageId, topics: [{ title: "How sign-in works", purpose: "How a person signs in and gets a session.", folders: [{ repo: "api", path: "src" }, { repo: "ghost", path: "nope" }] }, { title: "Elsewhere", purpose: "A topic with no real folder.", folders: [{ repo: "api", path: "not/a/folder" }] }] };
  if (pageId === "architecture") {
    return {
      pageId, sections: [{ heading: "Parts", claims: [claim("The server starts in startServer with a port.", server)] }],
      diagram: { edges: [
        { from: "server", to: "auth", label: "opens a session", citation: auth },
        { from: "auth", to: "database", label: "stores sessions", citation: { ...auth, quote: "this line is not in the file at all" } },
      ] },
    };
  }
  if (pageId === "overview" || pageId === "repo-api") return { pageId, sections: [{ heading: "Start", claims: [claim("The server starts in startServer with a port.", server)] }] };
  return { pageId, sections: [{ heading: "Sign-in", claims: [claim("A person signs in with signIn and a user name.", auth)] }] };
}

function world() {
  const store = new MemoryDocumentStore();
  const wiki = createWikiStore({ store, companyId: COMPANY_A, now: () => clock.now });
  const clock = { now: Date.parse("2026-12-13T12:00:00.000Z") };
  const starter = new FakeStarter(store);
  const records: WikiBuildRecord[] = [];
  const head = { commit: API_SHA };
  const files = new Map<string, string>([[`api:src/server.ts@${API_SHA}`, SERVER], [`api:src/auth.ts@${API_SHA}`, AUTH]]);
  const calls: string[] = [];
  const read: CitationFileReader = async (repository, path, commit) => { calls.push(`${repository}:${path}@${commit}`); return files.get(`${repository}:${path}@${commit}`); };
  const standing = async (): Promise<WikiBuildStanding> => ({ access: "manage" });
  const map = fileMap([repoEntry("api", [area("src", { rank: 1 })])]);
  const deps: WikiBuildDeps = {
    store, companyId: COMPANY_A, now: () => clock.now, starter, standing, modelAccessConfigured: true, aiKey: async () => "connected",
    fileMap: async () => map, defaultBranchHeads: async () => [{ repo: "api", commit: head.commit }], recordBuild: async (record) => { records.push(record); await wiki.writeBuild("beacon", record); },
  };
  const loop: WikiPageLoopDeps = { store, companyId: COMPANY_A, now: () => clock.now, standing, read, sink: wiki.pageSink("beacon"), recordBuild: async (record) => { records.push(record); await wiki.writeBuild("beacon", record); } };
  const changed = { paths: undefined as ReadonlySet<string> | undefined };
  const drift: WikiDriftDeps = { store, companyId: COMPANY_A, now: () => clock.now, wiki, heads: async () => [{ repo: "api", commit: head.commit }], changedPaths: async () => changed.paths, read: () => read };
  return { store, wiki, deps, loop, clock, head, files, calls, changed, drift, records };
}

/** Runs the page loop to the end: answers every granted page with the fixture's draft at the run's pinned commit. */
async function runBuild(w: ReturnType<typeof world>, taskId: string): Promise<string[]> {
  const scope = { orgId: COMPANY_A, project: "beacon", taskId };
  const written: string[] = [];
  for (let step = 0; step < 40; step += 1) {
    const job = await nextWikiPage(w.loop, scope, { spentCents: step });
    if (job.kind === "end") return [...written, `end:${job.word}`];
    written.push(job.page.id);
    await submitWikiPage(w.loop, scope, { pageId: job.page.id, spentCents: step + 1, draft: draftFor(job.page.id, job.pins[0]!.commit) });
  }
  throw new Error("the build did not end");
}

describe("the wiki, end to end on a small fixture repository", () => {
  it("plans topics and an architecture page, writes cited pages and a cited diagram, then keeps them fresh for free and rewrites only what moved", async () => {
    const w = world();
    // ---- build: plan (the planning step first), pages, citations, the diagram
    await startWikiBuild(w.deps, ADMIN, "beacon", { requestId: randomUUID() });
    const first = (await readWikiBuildPointer(w.store, COMPANY_A, "beacon"))!;
    expect(first.plan.map((page) => page.id)).toEqual([WIKI_TOPIC_PLAN_ID, "overview", "repo-api", modulePageId("api", "src"), "architecture"]);
    const order = await runBuild(w, first.taskId);
    // The planning step kept ONE topic: the other named no folder of the file map, the unknown repository was dropped.
    const topicId = topicPageId("How sign-in works");
    expect(order).toEqual([WIKI_TOPIC_PLAN_ID, "overview", "repo-api", modulePageId("api", "src"), "architecture", topicId, "end:built"]);
    const index = await w.wiki.readIndex("beacon");
    expect(index.map((entry) => entry.kind).sort()).toEqual(["architecture", "module", "overview", "repo", "topic"]);
    expect(index.find((entry) => entry.pageId === topicId)?.title).toBe("How sign-in works");
    expect(index.every((entry) => entry.repos[0]?.commit === API_SHA)).toBe(true);

    // The diagram: the edge whose source is not found is gone; the other has a claim with a citation; the Mermaid text is made by code.
    const architecture = (await w.wiki.readPage("beacon", "architecture", "person"))!;
    const diagram = architecture.page.blocks.find((block) => block.kind === "diagram");
    expect(diagram).toMatchObject({ kind: "diagram" });
    if (diagram?.kind !== "diagram") throw new Error("no diagram");
    expect(diagram.mermaid).toBe(['flowchart LR', '  n1["server"]', '  n2["auth"]', '  n1 -->|"opens a session"| n2'].join("\n"));
    expect(diagram.mermaid).not.toContain("database");
    expect(diagram.claimIds).toHaveLength(1);
    expect(architecture.page.claims.find((claim) => claim.claimId === diagram.claimIds[0])).toMatchObject({ text: "server -> auth: opens a session", source: "found" });

    // ---- a commit lands that does not touch a cited file: nothing is read, every page is re-pinned, free
    w.head.commit = NEW_SHA;
    w.changed.paths = new Set(["README.md"]);
    w.calls.length = 0;
    w.clock.now += 3_600_000;
    const quiet = await runWikiDrift(w.drift, "beacon");
    expect(quiet).toMatchObject({ outcome: "checked", pagesRepinned: 5, pagesChanged: 0 });
    expect(w.calls).toEqual([]);
    expect((await w.wiki.readIndex("beacon")).every((entry) => entry.repos[0]?.commit === NEW_SHA && entry.claims.changed === 0)).toBe(true);
    expect((await w.wiki.readPage("beacon", "overview", "person"))!.page.claims[0]!.citations[0]!.commit).toBe(NEW_SHA);
    expect((await readWikiDriftState(w.drift, "beacon"))?.heads).toEqual([{ repo: "api", commit: NEW_SHA }]);

    // ---- the next commit rewrites auth.ts: pages citing it are marked changed (and keep their old pin), the rest are re-pinned
    const NEXT = "d".repeat(40);
    w.head.commit = NEXT;
    w.changed.paths = new Set(["src/auth.ts"]);
    w.files.set(`api:src/server.ts@${NEXT}`, SERVER);
    w.files.set(`api:src/auth.ts@${NEXT}`, AUTH_REWRITTEN);
    w.clock.now += 3_600_000;
    const moved = await runWikiDrift(w.drift, "beacon");
    expect(moved).toMatchObject({ outcome: "checked", pagesChanged: 3, pagesRepinned: 2 });
    const after = await w.wiki.readIndex("beacon");
    const stale = after.filter((entry) => entry.claims.changed > 0).map((entry) => entry.pageId).sort();
    expect(stale).toEqual([topicId, modulePageId("api", "src"), "architecture"].sort());
    expect(after.find((entry) => entry.pageId === "overview")?.repos[0]?.commit).toBe(NEXT);
    expect(after.find((entry) => entry.pageId === topicId)?.repos[0]?.commit).toBe(NEW_SHA);
    // The architecture page: only the claims on the moved file changed; the server claim still holds.
    const arch = (await w.wiki.readPage("beacon", "architecture", "person"))!;
    expect(arch.page.claims.map((claim) => claim.source).sort()).toEqual(["changed", "found"]);
    expect(arch.staleBlockIds).toHaveLength(1);
    // Checked again at the same head: nothing is looked at twice.
    w.calls.length = 0;
    expect(await runWikiDrift(w.drift, "beacon")).toMatchObject({ pagesChecked: 0, pagesRepinned: 0, pagesChanged: 0 });
    expect(w.calls).toEqual([]);

    // ---- the refresh rewrites ONLY the marked pages, and keeps the planned topics without asking the planner again
    const staleSet = new Set(stale);
    await startWikiBuild(w.deps, ADMIN, "beacon", { requestId: randomUUID() }, { refresh: { include: (page) => staleSet.has(page.id) } });
    const refresh = (await readWikiBuildPointer(w.store, COMPANY_A, "beacon"))!;
    expect(refresh.plan.map((page) => page.id).sort()).toEqual([...stale].sort());
    expect(refresh.plan.some((page) => page.id === WIKI_TOPIC_PLAN_ID)).toBe(false);
    expect(refresh.topics?.map((topic) => topic.title)).toEqual(["How sign-in works"]);
  });

  it("drops a diagram edge whose arrow has no source, and never lets diagram syntax through a name", async () => {
    const w = world();
    await startWikiBuild(w.deps, ADMIN, "beacon", { requestId: randomUUID() });
    const pointer = (await readWikiBuildPointer(w.store, COMPANY_A, "beacon"))!;
    const scope = { orgId: COMPANY_A, project: "beacon", taskId: pointer.taskId };
    const planned = await nextWikiPage(w.loop, scope, { spentCents: 0 });
    expect(planned.kind === "page" && planned.page.id).toBe(WIKI_TOPIC_PLAN_ID);
    await submitWikiPage(w.loop, scope, { pageId: WIKI_TOPIC_PLAN_ID, spentCents: 1, draft: { pageId: WIKI_TOPIC_PLAN_ID, topics: [] } });
    for (const id of ["overview", "repo-api", modulePageId("api", "src")]) { await nextWikiPage(w.loop, scope, { spentCents: 1 }); await submitWikiPage(w.loop, scope, { pageId: id, spentCents: 1, draft: draftFor(id, API_SHA) }); }
    const job = await nextWikiPage(w.loop, scope, { spentCents: 2 });
    expect(job.kind === "page" && job.page.id).toBe("architecture");
    const evil = { from: 'a"]; click n1 call alert()', to: "<script>x</script>", label: "x|y", citation: cite("src/auth.ts", AUTH_QUOTE) };
    await submitWikiPage(w.loop, scope, { pageId: "architecture", spentCents: 3, draft: { pageId: "architecture", sections: [{ heading: "Parts", claims: [{ sentence: "The server starts in startServer with a port.", citations: [cite("src/server.ts", SERVER_QUOTE)] }] }], diagram: { edges: [evil, { ...evil, from: "web", to: "web" }] } } });
    const page = (await w.wiki.readPage("beacon", "architecture", "person"))!;
    const diagram = page.page.blocks.find((block) => block.kind === "diagram");
    if (diagram?.kind === "diagram") {
      for (const line of diagram.mermaid.split("\n").slice(1)) expect(line).toMatch(/^ {2}n\d+(\["[A-Za-z0-9 _./-]+"\]| -->\|"[A-Za-z0-9 _./-]+"\| n\d+)$/u);
    }
  });
});
