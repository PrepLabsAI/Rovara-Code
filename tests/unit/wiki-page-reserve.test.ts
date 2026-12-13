// Wiki build: the per-page reserve and the page that outgrows it. What is proved here (each has a one-line mutant, listed in the PR body):
//   - the default reserve is $3 (a $1 reserve ended every multi-repository build with no page written);
//   - a page that hits its OWN ceiling ends the run `page_too_large` (not `budget_used`), says so in fixed words naming its share, and is not marked done;
//   - Continue gives the page its reserve again, and the SAME page hitting its ceiling twice is skipped (recorded in `notWritten`) so the build goes on;
//   - a page that was out when its run ended (a crash, a refused model call) is charged on Continue what the cost ledger holds for it: a refused call with no usage is $0; an unreadable ledger charges the reserve.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WIKI_BUILD_END_WORDS, WIKI_BUILD_LIMITS_DEFAULT, WIKI_BUILD_LIMITS_MAX, WIKI_BUILD_WORDS, change } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import {
  continueWikiBuild, endWikiBuild, nextWikiPage, readWikiBuildPointer, startWikiBuild, submitWikiPage, wikiBuildRecordOf, wikiBuildState,
  type WikiBuildDeps, type WikiPageJob, type WikiPageLoopDeps,
} from "../../packages/broker/src/core/wiki-build/run.js";
import { wikiBuildRunKey } from "../../packages/broker/src/core/wiki-build/keys.js";
import { API_SHA, COMPANY_A, FakeSink, FakeStarter, WEB_SHA, area, fileMap, reader, repoEntry } from "../support/wiki-build-fixtures.js";

const ADMIN = "person-admin";
const FILES = { [`api:src/server.ts@${API_SHA}`]: "export function startServer(port: number) {\n  return listen(port, routes);\n}\n" };

function world(overrides: Partial<WikiBuildDeps> = {}) {
  const store = new MemoryDocumentStore();
  const starter = new FakeStarter(store);
  const sink = new FakeSink(COMPANY_A, "beacon");
  const clock = { now: Date.parse("2026-11-17T12:00:00.000Z") };
  const standing = async () => ({ access: "manage" as const });
  const map = fileMap([repoEntry("api", [area("src", { rank: 1 })]), repoEntry("web", [area("app", { rank: 1 })])]);
  // No `pageReserveCents` in the setting: the reserve is the default.
  const deps: WikiBuildDeps = {
    store, companyId: COMPANY_A, now: () => clock.now, starter, standing, modelAccessConfigured: true, aiKey: async () => "connected",
    fileMap: async () => map, defaultBranchHeads: async () => [{ repo: "api", commit: API_SHA }, { repo: "web", commit: WEB_SHA }],
    limitSetting: async () => ({ budgetCents: 2_500, pages: 9 }), ...overrides,
  };
  const loop: WikiPageLoopDeps = { store, companyId: COMPANY_A, now: () => clock.now, standing, read: reader(FILES).read, sink };
  return { store, deps, loop, clock };
}
type World = ReturnType<typeof world>;

const scopeOf = (w: World, taskId: string) => ({ orgId: COMPANY_A, project: "beacon", taskId });
const pageOf = (job: WikiPageJob) => { if (job.kind !== "page") throw new Error(`expected a page, got ${job.word}`); return job.page; };
async function started(w: World): Promise<string> {
  await startWikiBuild(w.deps, ADMIN, "beacon", { requestId: randomUUID() });
  return (await readWikiBuildPointer(w.store, COMPANY_A, "beacon"))!.taskId;
}

describe("the default page reserve", () => {
  it("is $3, under a maximum of $5, and the $25 build cap is unchanged", () => {
    expect(WIKI_BUILD_LIMITS_DEFAULT.pageReserveCents).toBe(300);
    expect(WIKI_BUILD_LIMITS_MAX.pageReserveCents).toBe(500);
    expect(WIKI_BUILD_LIMITS_DEFAULT.budgetCents).toBe(2_500);
  });

  it("a run with no setting hands the first page a ceiling of the default reserve", async () => {
    const w = world();
    const taskId = await started(w);
    expect((await readWikiBuildPointer(w.store, COMPANY_A, "beacon"))!.limits.pageReserveCents).toBe(300);
    expect(await nextWikiPage(w.loop, scopeOf(w, taskId), { spentCents: 0 })).toMatchObject({ kind: "page", spendCeilingCents: 300 });
  });
});

describe("a page that outgrows its own share", () => {
  it("ends the run page_too_large (never budget_used), names the share in fixed words, and keeps the page undone", async () => {
    const w = world();
    const scope = scopeOf(w, await started(w));
    await nextWikiPage(w.loop, scope, { spentCents: 0 });
    await submitWikiPage(w.loop, scope, { pageId: "overview", spentCents: 280, failure: "page_too_large" });
    const pointer = (await readWikiBuildPointer(w.store, COMPANY_A, "beacon"))!;
    expect(pointer).toMatchObject({ end: { word: "page_too_large" }, spentCents: 280, doneIds: [], tooLarge: ["overview"] });
    expect(pointer.granted).toBeUndefined();
    const view = await wikiBuildState(w.deps, "beacon");
    expect(view).toMatchObject({ status: "stopped", stop: "page_too_large", canContinue: true, summary: { spentCents: 280, pagesWritten: 0 } });
    // A fixed sentence (Cloud matches it exactly): the same for every reserve, never built from a figure.
    expect(view.message).toBe(WIKI_BUILD_WORDS.page_too_large);
    expect(view.message).not.toContain("spending limit");
    expect(wikiBuildRecordOf(pointer)).toMatchObject({ state: "stopped", stopReason: "cap" });
    expect(WIKI_BUILD_END_WORDS).toContain("page_too_large");
  });

  it("when the BUILD cap, not the page's reserve, bound the ceiling the stop is budget_used", async () => {
    const w = world();
    const scope = scopeOf(w, await started(w));
    await nextWikiPage(w.loop, scope, { spentCents: 0 });
    await w.store.update({ key: wikiBuildRunKey(scope), ops: [change.set("spentEarlierCents", 2_300)] });
    await submitWikiPage(w.loop, scope, { pageId: "overview", spentCents: 50, failure: "page_too_large" });
    const pointer = (await readWikiBuildPointer(w.store, COMPANY_A, "beacon"))!;
    expect(pointer.end?.word).toBe("budget_used");
    expect(pointer.tooLarge).toBeUndefined();
  });

  it("Continue gives the page its reserve again; the same page hitting its ceiling twice is skipped with a recorded reason and the build goes on", async () => {
    const w = world();
    const first = scopeOf(w, await started(w));
    await nextWikiPage(w.loop, first, { spentCents: 0 });
    await submitWikiPage(w.loop, first, { pageId: "overview", spentCents: 280, failure: "page_too_large" });
    await continueWikiBuild(w.deps, ADMIN, "beacon", { requestId: randomUUID() });
    const second = (await readWikiBuildPointer(w.store, COMPANY_A, "beacon"))!;
    expect(second).toMatchObject({ spentEarlierCents: 280, tooLarge: ["overview"] });
    const scope = scopeOf(w, second.taskId);
    const job = await nextWikiPage(w.loop, scope, { spentCents: 0 });
    expect(pageOf(job).id).toBe("overview");
    expect(job).toMatchObject({ spendCeilingCents: 300 });
    // Hits its ceiling again: skipped, not ended.
    const receipt = await submitWikiPage(w.loop, scope, { pageId: "overview", spentCents: 290, failure: "page_too_large" });
    expect(receipt).toMatchObject({ pageId: "overview", kept: false, complete: true });
    const after = (await readWikiBuildPointer(w.store, COMPANY_A, "beacon"))!;
    expect(after.end).toBeUndefined();
    expect(after).toMatchObject({ doneIds: ["overview"], spentCents: 290, notWritten: [{ pageId: "overview", reason: "page_too_large" }] });
    const next = await nextWikiPage(w.loop, scope, { spentCents: 290 });
    expect(pageOf(next).id).not.toBe("overview");
    expect(next).toMatchObject({ spendCeilingCents: 290 + 300 });
    expect(await wikiBuildState(w.deps, "beacon")).toMatchObject({ status: "running", summary: { spentCents: 570 } });
  });
});

describe("a page that was out when its run ended: Continue charges what it metered", () => {
  /** A run that ended with its page still out (the worker never answered): the pointer keeps `granted`. Returns the earlier spend a continue carried. */
  async function carried(taskSpendUsd: WikiBuildDeps["taskSpendUsd"], reported = 0): Promise<number> {
    const w = world({ taskSpendUsd });
    const scope = scopeOf(w, await started(w));
    await nextWikiPage(w.loop, scope, { spentCents: reported });
    await endWikiBuild(w.store, scope, "infrastructure", () => w.clock.now);
    expect((await readWikiBuildPointer(w.store, COMPANY_A, "beacon"))!.granted).toBeDefined();
    await continueWikiBuild(w.deps, ADMIN, "beacon", { requestId: randomUUID() });
    return (await readWikiBuildPointer(w.store, COMPANY_A, "beacon"))!.spentEarlierCents;
  }

  it("a refused call with no usage ($0 in the ledger) is carried as $0", async () => {
    expect(await carried(async () => 0)).toBe(0);
  });

  it("a page that metered something is carried at what it metered, beyond what the worker already reported, rounded up to a cent", async () => {
    expect(await carried(async () => 0.504)).toBe(51);
    expect(await carried(async () => 0.5, 20)).toBe(30 + 20);
    expect(await carried(async () => 0.1, 50)).toBe(50);
  });

  it("a ledger that cannot be read (no reader, a refusal, not a number, negative) charges the page's reserve: unknown is never nothing", async () => {
    expect(await carried(undefined)).toBe(300);
    expect(await carried(async () => { throw new Error("unknown"); })).toBe(300);
    expect(await carried(async () => undefined)).toBe(300);
    expect(await carried(async () => Number.NaN)).toBe(300);
    expect(await carried(async () => -1)).toBe(300);
  });

  it("the view's Continue offer reads the same figure: room for the next page with a metered $0, none when the ledger cannot be read", async () => {
    for (const [taskSpendUsd, offer] of [[async () => 0, { canContinue: true }], [undefined, { needsLimit: true }]] as const) {
      const w = world({ taskSpendUsd });
      const scope = scopeOf(w, await started(w));
      await nextWikiPage(w.loop, scope, { spentCents: 0 });
      await endWikiBuild(w.store, scope, "infrastructure", () => w.clock.now);
      // The limits are read as they are now: a cap of $3.20 holds one more page (reserve $3) after nothing was spent, but not after a page charged at its reserve.
      w.deps.limitSetting = async () => ({ budgetCents: 320, pages: 9 });
      expect(await wikiBuildState(w.deps, "beacon")).toMatchObject(offer);
    }
  });
});

describe("the $3 reserve at the cap's end (review)", () => {
  it("a page starts only when spent + $3 fits under the cap: at $22.00 it starts, at $22.01 the run ends budget_used", async () => {
    for (const [spent, fits] of [[2_200, true], [2_201, false]] as const) {
      const w = world();
      const scope = scopeOf(w, await started(w));
      const job = await nextWikiPage(w.loop, scope, { spentCents: spent });
      if (fits) expect(job).toMatchObject({ kind: "page", spendCeilingCents: 2_500 });
      else expect(job).toMatchObject({ kind: "end", word: "budget_used" });
    }
  });

  it("a SECOND hit whose ceiling the build cap bound is budget_used: the page is not skipped, and nothing runs past the cap", async () => {
    const w = world();
    const first = scopeOf(w, await started(w));
    await nextWikiPage(w.loop, first, { spentCents: 0 });
    await submitWikiPage(w.loop, first, { pageId: "overview", spentCents: 280, failure: "page_too_large" });
    await continueWikiBuild(w.deps, ADMIN, "beacon", { requestId: randomUUID() });
    const second = (await readWikiBuildPointer(w.store, COMPANY_A, "beacon"))!;
    const scope = scopeOf(w, second.taskId);
    await nextWikiPage(w.loop, scope, { spentCents: 0 });
    // The earlier runs now hold all but $2 of the cap: the build cap, not the page's reserve, is what bound this page.
    await w.store.update({ key: wikiBuildRunKey(scope), ops: [change.set("spentEarlierCents", 2_300)] });
    await submitWikiPage(w.loop, scope, { pageId: "overview", spentCents: 190, failure: "page_too_large" });
    const after = (await readWikiBuildPointer(w.store, COMPANY_A, "beacon"))!;
    expect(after.end?.word).toBe("budget_used");
    expect(after.doneIds).toEqual([]);
    expect(after.notWritten).toBeUndefined();
  });
});
