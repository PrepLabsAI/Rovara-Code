// Batch WIKI-AUTO-SWITCH (owner 2026-12-13): the automatic wiki build is PER PROJECT, on the admin's ask. An existing project with no row builds and refreshes nothing by itself; a project connected after this change takes the
// company's default (ON when never saved) as its own explicit row; turning the switch ON starts the first build through the unattended door, OFF spends nothing. Mutants are listed in the PR body with the test that kills each.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  WIKI_AUTO_CONNECT_QUESTION, WIKI_AUTO_DEFAULT_AUDIT, WIKI_AUTO_WORDS, WikiAutoDefaultViewSchema, type AuditEvent, type OrgId, type OrgRole,
} from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { readWikiAutoDefault, readWikiAutoSwitch, takeWikiAutoAtConnect, writeWikiAutoDefault, writeWikiAutoSwitch } from "../../packages/broker/src/core/wiki/auto-switch.js";
import { upkeepWikiAutoSwitchKey, wikiAutoDefaultKey } from "../../packages/broker/src/core/upkeep/keys.js";
import { WIKI_AUTO_RETRY_MS, runWikiAuto, type WikiAutoDeps } from "../../packages/broker/src/core/wiki-build/auto.js";
import { runUpkeepNight, WIKI_NIGHT_REASONS, type UpkeepNightDeps } from "../../packages/broker/src/core/upkeep/night.js";
import { markWikiAutoDeleted, readWikiAutoState, readWikiUpkeepStatus } from "../../packages/broker/src/core/wiki/freshness.js";
import { setUpkeepEnabled } from "../../packages/broker/src/core/upkeep/settings.js";
import { effectiveSystemRunsGateOf, hostedUpkeepOn } from "../../packages/broker/src/core-host/system-runs.js";
import { parseCoreSwitch } from "../../packages/broker/src/core-host/flags.js";
import { systemRunsConsentKey } from "../../packages/broker/src/core/system-runs/consent.js";
import { isWikiAutoDefaultPath, routeHostedWikiAutoDefault } from "../../packages/broker/src/core-host/wiki-auto-default-routes.js";
import { COMPANY_A, COMPANY_B } from "../support/wiki-build-fixtures.js";

const T0 = Date.parse("2026-12-13T12:00:00.000Z");
const PERSON = "p1".repeat(32);
const deps = (store: MemoryDocumentStore, company: OrgId = COMPANY_A) => ({ store, companyId: company, now: () => T0 });

describe("the project's switch: one row per company AND project, OFF unless it says ON", () => {
  // MUTANT S1: no row reads ON (an existing project would build on deploy).
  it("no row, a damaged row and an unreadable store are all OFF; only exactly this company's and project's `on: true` is ON", async () => {
    const store = new MemoryDocumentStore();
    expect(await readWikiAutoSwitch(deps(store), "beacon")).toBe(false);
    await writeWikiAutoSwitch(deps(store), "beacon", true);
    expect(await readWikiAutoSwitch(deps(store), "beacon")).toBe(true);
    expect(await store.get(upkeepWikiAutoSwitchKey({ orgId: COMPANY_A, project: "beacon" }))).toMatchObject({ entityType: "WIKI_AUTO_SWITCH", orgId: COMPANY_A, project: "beacon", on: true, by: "person" });
    // Another project, another company.
    expect(await readWikiAutoSwitch(deps(store), "other")).toBe(false);
    expect(await readWikiAutoSwitch(deps(store, COMPANY_B), "beacon")).toBe(false);
    // A row whose body names another project, a wrong entity type, a truthy non-true, and a store that throws.
    await store.put({ item: { ...upkeepWikiAutoSwitchKey({ orgId: COMPANY_A, project: "other" }), entityType: "WIKI_AUTO_SWITCH", orgId: COMPANY_A, project: "beacon", on: true } });
    expect(await readWikiAutoSwitch(deps(store), "other")).toBe(false);
    await store.put({ item: { ...upkeepWikiAutoSwitchKey({ orgId: COMPANY_A, project: "third" }), entityType: "SOMETHING", orgId: COMPANY_A, project: "third", on: true } });
    expect(await readWikiAutoSwitch(deps(store), "third")).toBe(false);
    await store.put({ item: { ...upkeepWikiAutoSwitchKey({ orgId: COMPANY_A, project: "fourth" }), entityType: "WIKI_AUTO_SWITCH", orgId: COMPANY_A, project: "fourth", on: "true" } });
    expect(await readWikiAutoSwitch(deps(store), "fourth")).toBe(false);
    expect(await readWikiAutoSwitch({ store: { get: async () => { throw new Error("down"); } } as never, companyId: COMPANY_A }, "beacon")).toBe(false);
  });
});

describe("the company's default: ON when never saved, a doubt is OFF", () => {
  it("reads ON with no row, follows a saved choice, and reads OFF for a damaged row, another company's row or an unreadable store", async () => {
    const store = new MemoryDocumentStore();
    expect(await readWikiAutoDefault(deps(store))).toEqual({ on: true });
    await writeWikiAutoDefault(deps(store), false);
    expect(await readWikiAutoDefault(deps(store))).toMatchObject({ on: false, changedAt: new Date(T0).toISOString() });
    expect(await readWikiAutoDefault(deps(store, COMPANY_B))).toEqual({ on: true });
    await writeWikiAutoDefault(deps(store), true);
    expect(await readWikiAutoDefault(deps(store))).toMatchObject({ on: true });
    await store.put({ item: { ...wikiAutoDefaultKey(COMPANY_B), entityType: "WIKI_AUTO_DEFAULT", orgId: COMPANY_A, on: true } });
    expect(await readWikiAutoDefault(deps(store, COMPANY_B))).toEqual({ on: false });
    await store.put({ item: { ...wikiAutoDefaultKey(COMPANY_A), entityType: "NOT_IT", orgId: COMPANY_A, on: true } });
    expect(await readWikiAutoDefault(deps(store))).toEqual({ on: false });
    expect(await readWikiAutoDefault({ store: { get: async () => { throw new Error("down"); } } as never, companyId: COMPANY_A })).toEqual({ on: false });
  });
});

describe("a project connected after this change takes the choice, or the company's default, as its OWN explicit row", () => {
  // MUTANT C1: the connect step writes no row (the project reads OFF), or reads the default again later.
  it("takes the company's default (ON when never saved) and writes an explicit row; the later default never moves it", async () => {
    const store = new MemoryDocumentStore();
    const taken = await takeWikiAutoAtConnect(deps(store), "beacon", undefined);
    expect(taken).toEqual({ written: true, on: true });
    expect(await store.get(upkeepWikiAutoSwitchKey({ orgId: COMPANY_A, project: "beacon" }))).toMatchObject({ on: true, by: "connect" });
    await writeWikiAutoDefault(deps(store), false);
    expect(await readWikiAutoSwitch(deps(store), "beacon")).toBe(true);
    // The next project follows the new default.
    expect(await takeWikiAutoAtConnect(deps(store), "fresh", undefined)).toEqual({ written: true, on: false });
    expect(await store.get(upkeepWikiAutoSwitchKey({ orgId: COMPANY_A, project: "fresh" }))).toMatchObject({ on: false, by: "connect" });
    // A project that existed before and was never connected here has no row and stays OFF whatever the default says.
    await writeWikiAutoDefault(deps(store), true);
    expect(await readWikiAutoSwitch(deps(store), "older")).toBe(false);
  });

  it("the person's choice at connect wins over the default, either way", async () => {
    const store = new MemoryDocumentStore();
    await writeWikiAutoDefault(deps(store), false);
    expect(await takeWikiAutoAtConnect(deps(store), "yes", true)).toEqual({ written: true, on: true });
    await writeWikiAutoDefault(deps(store), true);
    expect(await takeWikiAutoAtConnect(deps(store), "no", false)).toEqual({ written: true, on: false });
    expect(await readWikiAutoSwitch(deps(store), "yes")).toBe(true);
    expect(await readWikiAutoSwitch(deps(store), "no")).toBe(false);
  });

  it("the audit record is written BEFORE the row; a record that cannot be written leaves the project OFF with no row", async () => {
    const store = new MemoryDocumentStore();
    const order: string[] = [];
    const seen = { store: { get: store.get.bind(store), put: async (input: Parameters<MemoryDocumentStore["put"]>[0]) => { order.push("row"); return store.put(input); } }, companyId: COMPANY_A, now: () => T0 };
    expect(await takeWikiAutoAtConnect(seen, "beacon", true, async (details) => { order.push(`audit:${String(details.on)}:${String(details.fromDefault)}`); })).toEqual({ written: true, on: true });
    expect(order).toEqual(["audit:true:false", "row"]);
    const refused = await takeWikiAutoAtConnect(deps(store), "other", true, async () => { throw new Error("audit down"); });
    expect(refused).toEqual({ written: false, on: false });
    expect(await store.get(upkeepWikiAutoSwitchKey({ orgId: COMPANY_A, project: "other" }))).toBeUndefined();
  });

  it("a store that cannot write answers not written and OFF, never throws", async () => {
    const broken = { store: { get: async () => undefined, put: async () => { throw new Error("down"); } } as never, companyId: COMPANY_A, now: () => T0 };
    expect(await takeWikiAutoAtConnect(broken, "beacon", true)).toEqual({ written: false, on: false });
  });
});

describe("the automatic build reads the switch first", () => {
  function auto(over: Partial<WikiAutoDeps> = {}) {
    const store = new MemoryDocumentStore();
    const clock = { now: T0 };
    const started: Array<{ requestKey: string; rewriteMaps: boolean }> = [];
    const reads: string[] = [];
    const base: WikiAutoDeps = {
      store, companyId: COMPANY_A, now: () => clock.now, enabled: (project) => readWikiAutoSwitch({ store, companyId: COMPANY_A }, project),
      repositories: async () => { reads.push("repositories"); return ["api"]; }, pages: async () => 0,
      start: async (_project, input) => { started.push(input); return { outcome: "started", taskId: "t", duplicate: false }; }, ...over,
    };
    return { store, clock, started, reads, deps: base };
  }

  // MUTANT A1: an existing project with no row builds on the next pass (the one the owner stopped).
  it("an existing project with no row builds nothing: no start, no repository read, no state or reason written", async () => {
    const a = auto();
    for (let pass = 0; pass < 3; pass += 1) expect(await runWikiAuto(a.deps, "beacon")).toEqual({ outcome: "nothing" });
    expect(a.started).toEqual([]);
    expect(a.reads).toEqual([]);
    expect(await readWikiAutoState(a.deps, "beacon")).toBeUndefined();
    expect(await readWikiUpkeepStatus(a.deps, "beacon")).toBeUndefined();
  });

  it("switch ON: the first full build starts once; OFF again: a repository added later builds nothing", async () => {
    const a = auto();
    await writeWikiAutoSwitch(deps(a.store), "beacon", true);
    expect(await runWikiAuto(a.deps, "beacon")).toEqual({ outcome: "started" });
    expect(a.started).toHaveLength(1);
    expect(await runWikiAuto(a.deps, "beacon")).toEqual({ outcome: "nothing" });
    await writeWikiAutoSwitch(deps(a.store), "beacon", false);
    const grown = { ...a.deps, repositories: async () => ["api", "web"], pages: async () => 7 };
    expect(await runWikiAuto(grown, "beacon")).toEqual({ outcome: "nothing" });
    expect(a.started).toHaveLength(1);
  });

  it("the switch of one project says nothing for another project or another company", async () => {
    const a = auto();
    await writeWikiAutoSwitch(deps(a.store), "beacon", true);
    expect(await runWikiAuto(a.deps, "other")).toEqual({ outcome: "nothing" });
    const theirs = auto();
    await writeWikiAutoSwitch(deps(theirs.store, COMPANY_B), "beacon", true);
    expect(await runWikiAuto(theirs.deps, "beacon")).toEqual({ outcome: "nothing" });
    expect(a.started).toEqual([]);
    expect(theirs.started).toEqual([]);
  });

  it("a switch that cannot be read is OFF: nothing starts", async () => {
    const a = auto({ enabled: async () => { throw new Error("down"); } });
    expect(await runWikiAuto(a.deps, "beacon")).toEqual({ outcome: "nothing" });
    expect(a.started).toEqual([]);
  });

  it("turning it ON asks at once (`force`): an hour-old refusal is not waited out, and a deleted wiki stays deleted", async () => {
    const a = auto();
    await writeWikiAutoSwitch(deps(a.store), "beacon", true);
    let answer: Awaited<ReturnType<WikiAutoDeps["start"]>> = { outcome: "no_cost_cap" };
    const waiting = { ...a.deps, start: async () => answer };
    expect((await runWikiAuto(waiting, "beacon")).outcome).toBe("waiting");
    // The ordinary pass leaves a recent refusal alone; the switch's own ask does not.
    expect(await runWikiAuto(waiting, "beacon")).toMatchObject({ outcome: "nothing" });
    answer = { outcome: "started", taskId: "t", duplicate: false };
    expect(await runWikiAuto(waiting, "beacon", { force: true })).toEqual({ outcome: "started" });
    expect(WIKI_AUTO_RETRY_MS).toBeGreaterThan(0);
    // The sticky rule: a wiki a person deleted is not rebuilt, not even by an explicit ON.
    const b = auto();
    await writeWikiAutoSwitch(deps(b.store), "beacon", true);
    await markWikiAutoDeleted(b.deps, "beacon");
    expect(await runWikiAuto(b.deps, "beacon", { force: true })).toEqual({ outcome: "nothing" });
    expect(b.started).toEqual([]);
  });
});

describe("OFF stops the AI spend of a running automatic build and of the night", () => {
  const consent = async (store: MemoryDocumentStore, enabled = true) => { await store.put({ item: { ...systemRunsConsentKey(COMPANY_A), entityType: "SYSTEM_RUNS_CONSENT", orgId: COMPANY_A, enabled, changedAt: "2026-12-01T00:00:00.000Z" } }); };
  const gate = (store: MemoryDocumentStore) => effectiveSystemRunsGateOf(parseCoreSwitch("on").value, COMPANY_A, store);

  // MUTANT U1: an automatic build goes on at its next page after the switch is turned off.
  it("an automatic build's page loop continues only while the project's switch is ON (and the company's automatic runs are on)", async () => {
    const store = new MemoryDocumentStore();
    await consent(store);
    const on = hostedUpkeepOn({ gate: gate(store), store, companyId: COMPANY_A });
    expect(await on("beacon", { auto: true })).toBe(false);
    await writeWikiAutoSwitch(deps(store), "beacon", true);
    expect(await on("beacon", { auto: true })).toBe(true);
    expect(await on("other", { auto: true })).toBe(false);
    await consent(store, false);
    expect(await on("beacon", { auto: true })).toBe(false);
    await consent(store, true);
    await writeWikiAutoSwitch(deps(store), "beacon", false);
    expect(await on("beacon", { auto: true })).toBe(false);
  });

  // MUTANT (review 2142): a running NIGHTLY rewrite goes on at its next page after the project's automatic wiki switch is turned off (only the upkeep switch is read).
  it("a nightly rewrite's page loop continues only while BOTH the upkeep switch and the automatic wiki switch are ON", async () => {
    const store = new MemoryDocumentStore();
    await consent(store);
    await setUpkeepEnabled({ store, companyId: COMPANY_A, now: () => T0, standing: async () => ({ access: "manage" }) }, { personId: PERSON, project: "beacon", requestId: randomUUID(), on: true, fromPage: true });
    const on = hostedUpkeepOn({ gate: gate(store), store, companyId: COMPANY_A });
    expect(await on("beacon")).toBe(false);
    await writeWikiAutoSwitch(deps(store), "beacon", true);
    expect(await on("beacon")).toBe(true);
    await writeWikiAutoSwitch(deps(store), "beacon", false);
    expect(await on("beacon")).toBe(false);
  });

  it("the nightly upkeep rewrites no page for a project whose switch is OFF (the free checks still run), and does for one that is ON", async () => {
    const store = new MemoryDocumentStore();
    await setUpkeepEnabled({ store, companyId: COMPANY_A, now: () => T0, standing: async () => ({ access: "manage" }) }, { personId: PERSON, project: "beacon", requestId: randomUUID(), on: true, fromPage: true });
    const calls: string[] = [];
    const night: UpkeepNightDeps = {
      store, companyId: COMPANY_A, now: () => T0, enforces: { dollars: true }, heads: async () => [{ repo: "api", commit: "a".repeat(40) }],
      setupCheck: async () => { calls.push("setup"); }, mockChecks: async () => { calls.push("mock"); }, wikiDrift: async () => { calls.push("drift"); },
      refresh: async () => { calls.push("refresh"); return { outcome: "started", taskId: "t", duplicate: false }; }, paused: async () => undefined,
      wikiAuto: (project) => readWikiAutoSwitch({ store, companyId: COMPANY_A }, project),
    };
    const off = await runUpkeepNight(night, { project: "beacon" });
    expect(off).toMatchObject({ wiki: "wiki_auto_off", outcome: "nothing_changed" });
    expect(calls).toEqual(["setup", "mock", "drift"]);
    expect(WIKI_NIGHT_REASONS["wiki_auto_off"]).toMatch(/off for this project/u);
    await writeWikiAutoSwitch(deps(store), "beacon", true);
    expect(await runUpkeepNight({ ...night, heads: async () => [{ repo: "api", commit: "b".repeat(40) }] }, { project: "beacon" })).toMatchObject({ wiki: "started", outcome: "ran" });
    expect(calls).toContain("refresh");
  });
});

describe("the company's default route", () => {
  interface Body { on?: boolean; error?: { code: string; message: string } }
  interface Options { role?: OrgRole; store?: MemoryDocumentStore; company?: OrgId; audit?: (event: AuditEvent) => Promise<void> }
  function control(options: Options = {}) {
    const store = options.store ?? new MemoryDocumentStore();
    const company = options.company ?? COMPANY_A;
    const audited: AuditEvent[] = [];
    const audit = { stage: () => [], record: async (event: AuditEvent) => { if (options.audit !== undefined) await options.audit(event); audited.push(event); } };
    let calls = 0;
    const call = async (method: string, body?: unknown, role: OrgRole = options.role ?? "owner", raw?: string) => {
      calls += 1;
      const path = "/v1/app/company/wiki-auto";
      const answer = await routeHostedWikiAutoDefault({
        request: { method, path, headers: {}, body: raw ?? (body === undefined ? "" : JSON.stringify(body)) }, path, principal: { personId: PERSON }, companyId: company, role, store, audit, now: () => T0 + calls * 1000,
      });
      return { status: answer.statusCode, body: JSON.parse(answer.body) as Body };
    };
    return { store, company, audited, call };
  }

  it("is GET and PUT on /v1/app/company/wiki-auto only", () => {
    expect(isWikiAutoDefaultPath("/v1/app/company/wiki-auto", "GET")).toBe(true);
    expect(isWikiAutoDefaultPath("/v1/app/company/wiki-auto", "PUT")).toBe(true);
    for (const [path, method] of [["/v1/app/company/wiki-auto", "POST"], ["/v1/app/company/wiki-auto", "DELETE"], ["/v1/app/company/wiki-auto/x", "GET"], ["/v1/app/company", "GET"]] as const) expect(isWikiAutoDefaultPath(path, method)).toBe(false);
  });

  // MUTANT R1: any member reads or changes the company's default.
  it("an owner and an admin read it (ON, with the question and the estimate); every other role is refused 403 in fixed words, whatever it sends", async () => {
    for (const role of ["owner", "admin"] as const) {
      const w = control({ role });
      const read = await w.call("GET");
      expect(read.status).toBe(200);
      const view = WikiAutoDefaultViewSchema.parse(read.body);
      expect(view).toMatchObject({ on: true, canManage: true, question: WIKI_AUTO_CONNECT_QUESTION });
      expect(view.estimate.line).toMatch(/Capped at \$/u);
    }
    for (const role of ["maintainer", "member", "viewer", "billing"] as const) {
      const w = control({ role: role as OrgRole });
      for (const answer of [await w.call("GET"), await w.call("PUT", { requestId: randomUUID(), on: false }), await w.call("PUT", undefined, role as OrgRole, "{not json")]) {
        expect(answer.status, role).toBe(403);
        expect(answer.body.error, role).toEqual({ code: "FORBIDDEN", message: WIKI_AUTO_WORDS.companyNotAllowed });
      }
      expect(await readWikiAutoDefault({ store: w.store, companyId: w.company })).toEqual({ on: true });
      expect(w.audited).toEqual([]);
    }
  });

  it("a change is audited before the row (the person, the role, the choice), answers the view, and the same choice again records nothing", async () => {
    const order: string[] = [];
    const w = control({ role: "admin", audit: async () => { order.push("audit"); } });
    const original = w.store.put.bind(w.store);
    w.store.put = async (input) => { order.push("row"); return original(input); };
    const off = await w.call("PUT", { requestId: randomUUID(), on: false });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ on: false, canManage: true });
    expect(order).toEqual(["audit", "row"]);
    expect(w.audited[0]).toMatchObject({ action: WIKI_AUTO_DEFAULT_AUDIT, companyId: w.company, actor: { type: "person", id: PERSON }, details: { basis: "company-admin", on: false } });
    expect((await w.call("GET")).body.on).toBe(false);
    await w.call("PUT", { requestId: randomUUID(), on: false });
    expect(w.audited).toHaveLength(1);
    await w.call("PUT", { requestId: randomUUID(), on: true });
    expect(w.audited).toHaveLength(2);
    expect((await w.call("GET")).body.on).toBe(true);
  });

  it("a malformed body changes nothing; an audit that cannot be written changes nothing; another company's default is its own", async () => {
    const w = control();
    for (const body of [{ requestId: "no", on: false }, { requestId: randomUUID(), on: "no" }, { requestId: randomUUID(), on: false, extra: 1 }, {}]) {
      const answer = await w.call("PUT", body);
      expect(answer.status).toBe(400);
    }
    expect(await w.store.get(wikiAutoDefaultKey(COMPANY_A))).toBeUndefined();
    const down = control({ audit: async () => { throw new Error("down"); } });
    const refused = await down.call("PUT", { requestId: randomUUID(), on: false });
    expect(refused.status).toBe(503);
    expect(refused.body.error).toEqual({ code: "AUDIT_UNAVAILABLE", message: WIKI_AUTO_WORDS.auditUnavailable });
    expect(await down.store.get(wikiAutoDefaultKey(COMPANY_A))).toBeUndefined();
    const store = new MemoryDocumentStore();
    await control({ store, company: COMPANY_A }).call("PUT", { requestId: randomUUID(), on: false });
    expect((await control({ store, company: COMPANY_B }).call("GET")).body.on).toBe(true);
  });
});
