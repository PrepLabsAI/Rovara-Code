// SAVE: "Get ready saves itself". What a person relies on: a repository whose every line came from its own files and was proved on a clean copy is saved at once (no click) and says so; anything AI-written, anything that needs a
// person, anything unproved, or anything that would take back a person's own line waits for a person; a person's Save of a draft keeps "added by Rovara" on the lines Rovara wrote and is saved once; a save that lost to
// someone else's is left alone; the web can never say "auto save"; and a failing auto-save never fails the run's report.
import { describe, expect, it } from "vitest";
import { mayAutoSave, type AutoSaveRow } from "../../packages/broker/src/core/environment/auto-save.js";
import { readEnvironmentSession, recordRepoResult, startEnvironmentSession } from "../../packages/broker/src/core/environment/session.js";
import { ENVIRONMENT_CHECK_TIMEOUT, checkTimeoutSeconds, environmentReadiness } from "@preplabsai/rovara-code-api";
import { environmentRepoRowKey } from "../../packages/broker/src/core/environment/keys.js";
import { environmentRevisionKey } from "../../packages/broker/src/core/environment/store.js";
import { saveEnvironment } from "../../packages/broker/src/core/environment/save.js";
import { readEnvironment } from "../../packages/broker/src/core/environment/store.js";
import { environmentAtStart } from "../../packages/broker/src/core/environment/derive.js";
import { COMMIT_API, COMMIT_WEB, ORG, PROJECT, REQUEST, report, scanOf, world } from "../support/environment-session-world.js";

const API = { name: "api", url: "https://github.com/acme/api", path: "repo/api" };
const scanLine = { kind: "scan", detector: "node", file: "package-lock.json" };
const row = (extra: Partial<AutoSaveRow> = {}): AutoSaveRow => ({
  repo: "api", outcome: "ok", verified: true, asks: [], change: "new", install: [{ text: "npm ci", source: scanLine }], checks: [{ id: "unit", label: "Unit tests", text: "npm test", source: { kind: "ci", file: "ci.yml" } }], ...extra,
});
const saved = (install: Array<{ text: string; source: unknown }>, checks: Array<{ id: string; text: string; source: unknown }> = []) => ({ install, checks } as never);

describe("when Rovara may save by itself", () => {
  it("a first save from a clean proved run: every line from the repository's own files", () => {
    expect(mayAutoSave(row(), undefined)).toBe(true);
  });
  it.each([
    ["a line Rovara wrote", row({ install: [{ text: "npm ci", source: scanLine }, { text: "make seed", source: { kind: "agent" } }] })],
    ["a check Rovara wrote", row({ checks: [{ id: "x", label: "X", text: "make x", source: { kind: "agent" } }] })],
    ["a line with no source", row({ install: [{ text: "npm ci" }] })],
    ["an open ask", row({ asks: [{ kind: "token" }] })],
    ["a repository that was not proved on a clean copy", row({ verified: false })],
    ["a repository that works with limits", row({ outcome: "limits" })],
    ["a refused line", row({ reason: "line_refused" })],
    ["a repository that did not change from what is saved", row({ change: "same_as_saved" })],
    ["a record that could not be read", row({ change: undefined })],
    ["a repository kept from an earlier run", row({ carriedFrom: "t1" })],
  ])("never for %s", (_name, candidate) => { expect(mayAutoSave(candidate, undefined)).toBe(false); });

  it("keeps a person's line: a line already saved by a person stays allowed, and taking one back waits for a person", () => {
    const before = saved([{ text: "npm ci --legacy-peer-deps", source: { kind: "person" } }]);
    expect(mayAutoSave(row({ change: "differs_from_saved", install: [{ text: "npm ci --legacy-peer-deps", source: { kind: "person" } }], checks: [] }), before)).toBe(true);
    expect(mayAutoSave(row({ change: "differs_from_saved", install: [{ text: "npm ci", source: scanLine }] }), before)).toBe(false);
  });
  it("a line Rovara wrote that an earlier save holds as Rovara's still waits: Rovara's own writing is never saved without a person", () => {
    const before = saved([{ text: "make seed", source: { kind: "agent" } }]);
    expect(mayAutoSave(row({ change: "differs_from_saved", install: [{ text: "make seed", source: { kind: "agent" } }] }), before)).toBe(false);
  });
});

// MF1 (review 2026-11-30): auto-save saves only what the repository's own files say. Any edit by the AI (a dropped, added or changed line or check, a "no automated tests" claim) waits for a person; AI spend alone does not.
describe("Rovara saves by itself only when the AI changed nothing", () => {
  const ciCheck = { id: "unit", label: "Unit tests", text: "npm test", kind: "test" as const, source: { kind: "ci", file: "ci.yml" } };
  const parentOf = (install: Array<{ text: string; source: unknown }>, checks: Array<Record<string, unknown>>) => ({ install, checks } as never);
  it("P1: a check the saved revision holds from ci.yml is never dropped by a later auto-save, whoever saved it", () => {
    const before = parentOf([{ text: "npm ci", source: scanLine }], [ciCheck]);
    expect(mayAutoSave(row({ change: "differs_from_saved", install: [{ text: "npm ci", source: scanLine }], checks: [] }), before)).toBe(false);
    expect(mayAutoSave(row({ change: "differs_from_saved", install: [{ text: "npm ci", source: scanLine }], checks: [ciCheck] }), before)).toBe(true);
  });
  it("P2: a line Rovara wrote that a person approved with the session Save is not dropped by a later auto-save either", () => {
    const before = parentOf([{ text: "npm ci", source: scanLine }, { text: "make seed", source: { kind: "agent" } }], []);
    expect(mayAutoSave(row({ change: "differs_from_saved", install: [{ text: "npm ci", source: scanLine }], checks: [] }), before)).toBe(false);
  });
  it("a run whose row lists an AI edit, or said there are no automated tests, waits for a person", () => {
    expect(mayAutoSave(row({ review: { items: [{ kind: "removed" }], more: 0 } }), undefined)).toBe(false);
    expect(mayAutoSave(row({ noAutomatedTests: { at: "2026-11-30T00:00:00.000Z", looked: [] } }), undefined)).toBe(false);
    expect(mayAutoSave(row({ install: [], checks: [] }), undefined)).toBe(false);
  });
  it("a check that keeps its text but changes its kind, report path or label from the saved one waits; the same fields are fine", () => {
    const before = parentOf([], [ciCheck]);
    const now = (change: Record<string, unknown>) => row({ change: "differs_from_saved", install: [], checks: [{ ...ciCheck, ...change }] });
    expect(mayAutoSave(now({}), before)).toBe(true);
    expect(mayAutoSave(now({ kind: "lint" }), before)).toBe(false);
    expect(mayAutoSave(now({ reportPath: "x.xml" }), before)).toBe(false);
    expect(mayAutoSave(now({ label: "Renamed" }), before)).toBe(false);
  });
  // MF-A (review round 2): with a saved revision, ANY line it lacks is an edit, even one the repository's own files bring back (a person may have taken it out on purpose).
  it("MF-A: a line or check the saved revision lacks never auto-saves, whatever its source", () => {
    const before = parentOf([{ text: "npm ci", source: { kind: "person" } }], [ciCheck]);
    const back = (extra: Partial<AutoSaveRow>) => row({ change: "differs_from_saved", install: [{ text: "npm ci", source: { kind: "person" } }], checks: [ciCheck], ...extra });
    expect(mayAutoSave(back({}), before)).toBe(true);
    expect(mayAutoSave(back({ install: [{ text: "npm ci", source: { kind: "person" } }, { text: "npm run build", source: scanLine }] }), before)).toBe(false);
    expect(mayAutoSave(back({ checks: [ciCheck, { id: "e2e", label: "E2E", text: "npm run e2e", source: { kind: "ci", file: "ci.yml" } }] }), before)).toBe(false);
    // A first save (nothing saved yet) still takes the repository's own lines.
    expect(mayAutoSave(row({ install: [{ text: "npm ci", source: scanLine }, { text: "npm run build", source: scanLine }] }), undefined)).toBe(true);
  });
  it("SF-A: the saved install lines in another order never auto-save (install order matters)", () => {
    const before = parentOf([{ text: "npm ci", source: scanLine }, { text: "npm run build", source: scanLine }], []);
    const order = (...texts: string[]) => row({ change: "differs_from_saved", install: texts.map((text) => ({ text, source: scanLine })), checks: [] });
    expect(mayAutoSave(order("npm ci", "npm run build"), before)).toBe(true);
    expect(mayAutoSave(order("npm run build", "npm ci"), before)).toBe(false);
  });
  // Round 3 re-check: repeats and check order.
  it("MF-B: a repeated line counts each time: a person's removal of the repeat, or an AI doubling a saved line, never auto-saves", () => {
    const before = parentOf([{ text: "a", source: scanLine }, { text: "b", source: scanLine }], []);
    const now = (...texts: string[]) => row({ change: "differs_from_saved", install: texts.map((text) => ({ text, source: scanLine })), checks: [] });
    expect(mayAutoSave(now("a", "b"), before)).toBe(true);
    expect(mayAutoSave(now("a", "b", "a"), before)).toBe(false);
    expect(mayAutoSave(now("npm ci", "npm ci"), parentOf([{ text: "npm ci", source: scanLine }], []))).toBe(false);
  });
  it("MF-C: the saved checks in another order never auto-save", () => {
    const lint = { id: "lint", label: "Lint", text: "npm run lint", kind: "lint" as const, source: { kind: "ci", file: "ci.yml" } };
    const before = parentOf([], [ciCheck, lint]);
    const now = (...checks: Array<Record<string, unknown>>) => row({ change: "differs_from_saved", install: [], checks: checks as never });
    expect(mayAutoSave(now(ciCheck, lint), before)).toBe(true);
    expect(mayAutoSave(now(lint, ciCheck), before)).toBe(false);
  });
  it("AI spend alone does not block: a clean row that cost something is saved", () => {
    expect(mayAutoSave(row({ aiCents: 40 } as never), undefined)).toBe(true);
  });
});

describe("a repository's row is saved as it is stored", () => {
  async function started(autoSave = true) {
    const w = await world({ autoSave, scan: scanOf(COMMIT_API) });
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    return { w, taskId: run.taskId };
  }

  it("a clean repository is saved with no click: revision 1, said to be Rovara's, with the sources the scan gave, an audit record, and the draft marked saved", async () => {
    const { w, taskId } = await started();
    await w.record(taskId, report("api", COMMIT_API));
    const read = await readEnvironment(w.store, ORG, PROJECT, API);
    expect(read.state).toBe("set_up");
    expect(read.revision).toMatchObject({ revision: 1, via: "auto_save", savedBy: { kind: "agent", id: taskId } });
    expect(read.revision?.install.map((line) => [line.text, line.source.kind])).toEqual([["npm ci", "scan"]]);
    expect(read.revision?.checks.map((check) => [check.text, check.source.kind])).toEqual([["npm test", "ci"]]);
    const event = w.staged.find((entry) => entry.action === "environment.saved")!;
    expect(event.actor.type).toBe("agent");
    expect(event.details).toMatchObject({ repo: "api", revision: 1, via: "auto_save", taskId });
    expect(JSON.stringify(event)).not.toContain("npm");
    const view = await readEnvironmentSession(w.deps, PROJECT, taskId);
    expect(view.repos.find((repo) => repo.repo === "api")?.saved).toMatchObject({ revision: 1, via: "auto_save" });
    expect(read.revision?.proved).toBe(true);
    // The next task starts from what Rovara saved: it pins revision 1 and installs `npm ci` and runs `npm test`.
    const use = await environmentAtStart(w.store, ORG, PROJECT, [API]);
    expect(use.pins).toMatchObject([{ repo: "api", state: "set_up", revision: 1 }]);
    expect(use.checks.map((check) => check.id)).toEqual(["unit"]);
    expect(use.setup).toHaveLength(1);
  });

  it("AI-written lines are NOT saved: the draft waits, and a person's Save of it keeps the line as Rovara's and is saved once", async () => {
    const { w, taskId } = await started();
    await w.record(taskId, report("web", COMMIT_WEB, { install: [{ text: "npm ci" }, { text: "make seed" }] }));
    expect((await readEnvironment(w.store, ORG, PROJECT, { name: "web", url: "https://github.com/acme/web", path: "repo/web" })).state).toBe("not_set_up");
    const web = { name: "web", url: "https://github.com/acme/web", path: "repo/web" };
    const done = await saveEnvironment({ store: w.store, now: () => 5, audit: w.audit }, { orgId: ORG, project: PROJECT, repository: web, by: "person-1", body: { install: [{ text: "npm ci" }, { text: "make seed" }], draft: { taskId } } });
    expect(done.revision).toBe(1);
    const read = await readEnvironment(w.store, ORG, PROJECT, web);
    expect(read.revision).toMatchObject({ via: "session", savedBy: { kind: "person", id: "person-1" } });
    expect(read.revision?.install.map((line) => [line.text, line.source.kind])).toEqual([["npm ci", "agent"], ["make seed", "agent"]]);
    expect(w.staged.at(-1)?.details).toMatchObject({ via: "session", taskId });
    // The row was proved and the lines are the row's own, so the saved revision says so; the row said `ok` and `verified`.
    expect(read.revision?.proved).toBe(true);
    const view = await readEnvironmentSession(w.deps, PROJECT, taskId);
    expect(view.repos.find((repo) => repo.repo === "web")?.saved).toMatchObject({ revision: 1, via: "session" });
    // Saved once: the same draft again is stale, and a line a person edited in is the person's own.
    await expect(saveEnvironment({ store: w.store, now: () => 6, audit: w.audit }, { orgId: ORG, project: PROJECT, repository: web, by: "person-1", body: { install: [{ text: "npm ci" }], draft: { taskId } } })).rejects.toMatchObject({ code: "CHANGE_STALE" });
  });

  it("a Save of a draft takes its revision from the draft, not from the caller: one sent that differs is stale; a line the person typed is theirs", async () => {
    const { w, taskId } = await started(false);
    await w.record(taskId, report("web", COMMIT_WEB, { install: [{ text: "npm ci" }, { text: "make seed" }] }));
    const web = { name: "web", url: "https://github.com/acme/web", path: "repo/web" };
    const write = (body: unknown) => saveEnvironment({ store: w.store, now: () => 5, audit: w.audit }, { orgId: ORG, project: PROJECT, repository: web, by: "person-1", body });
    await expect(write({ expectedRevision: 4, install: [{ text: "npm ci" }], draft: { taskId } })).rejects.toMatchObject({ code: "CHANGE_STALE" });
    await write({ expectedRevision: 0, install: [{ text: "npm ci" }, { text: "make typed" }], draft: { taskId } });
    const read = await readEnvironment(w.store, ORG, PROJECT, web);
    expect(read.revision?.install.map((line) => [line.text, line.source.kind])).toEqual([["npm ci", "agent"], ["make typed", "person"]]);
    // A line the person added was never proved on a clean copy.
    expect(read.revision?.proved).toBeUndefined();
  });

  it("refuses a draft that is not there: another run, another repository, a failed repository", async () => {
    const { w, taskId } = await started(false);
    await w.record(taskId, report("web", COMMIT_WEB, { outcome: "failed", install: [], checks: [], verified: false }));
    const web = { name: "web", url: "https://github.com/acme/web", path: "repo/web" };
    const write = (repository: typeof web, task: string) => saveEnvironment({ store: w.store, now: () => 5 }, { orgId: ORG, project: PROJECT, repository, by: "p", body: { install: [], draft: { taskId: task } } });
    await expect(write(web, taskId)).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(write(web, "no-such-run")).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(write({ ...web, name: "api" }, taskId)).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });

  it("a person who saved first wins: the run was made against revision 0, so its auto-save is stale and the person's revision stands", async () => {
    const { w, taskId } = await started();
    await w.save("api", 0, ["pip install -r requirements.txt"]);
    await w.record(taskId, report("api", COMMIT_API));
    const read = await readEnvironment(w.store, ORG, PROJECT, API);
    expect(read.revision).toMatchObject({ revision: 1, via: "person" });
    expect(read.revision?.install.map((line) => line.text)).toEqual(["pip install -r requirements.txt"]);
  });

  it("a repository that equals what is saved writes nothing new", async () => {
    const w = await world({ autoSave: true, scan: scanOf(COMMIT_API) });
    await w.save("api", 0, ["npm ci"], [["unit", "npm test"]]);
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    await w.record(run.taskId, report("api", COMMIT_API));
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.revision).toBe(1);
  });

  it("without the wiring nothing is saved by Rovara (an install that cannot save leaves every draft for a person)", async () => {
    const { w, taskId } = await started(false);
    await w.record(taskId, report("api", COMMIT_API));
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).state).toBe("not_set_up");
  });

  it("a failing auto-save never fails the report: the row stands and the answer is `stored`", async () => {
    const { w, taskId } = await started(false);
    const answer = await recordRepoResult({ store: w.store, now: () => 1, scan: w.deps.scan, autoSave: async () => { throw new Error("store down"); } }, w.scope(taskId), report("api", COMMIT_API));
    expect(answer).toEqual({ stored: true });
    expect((await readEnvironmentSession(w.deps, PROJECT, taskId)).repos.find((repo) => repo.repo === "api")?.outcome).toBe("ok");
  });
});

describe("an AI edit of the scan's lines is never saved without a person (end to end)", () => {
  const started = async () => { const w = await world({ autoSave: true, scan: scanOf(COMMIT_API) }); const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST }); return { w, taskId: run.taskId }; };
  const nothingSaved = async (w: Awaited<ReturnType<typeof world>>) => expect((await readEnvironment(w.store, ORG, PROJECT, API)).state).toBe("not_set_up");
  it("P3: the AI deletes the failing test check and says there are no automated tests: the draft waits", async () => {
    const { w, taskId } = await started();
    await w.record(taskId, report("api", COMMIT_API, { checks: [], noAutomatedTests: { looked: [] } }));
    await nothingSaved(w);
  });
  it("the AI drops the check and says nothing: the draft waits", async () => {
    const { w, taskId } = await started();
    await w.record(taskId, report("api", COMMIT_API, { checks: [] }));
    await nothingSaved(w);
  });
  it("the AI drops an install line the scan found: the draft waits", async () => {
    const { w, taskId } = await started();
    await w.record(taskId, report("api", COMMIT_API, { install: [] }));
    await nothingSaved(w);
  });
  it("P4: the AI turns the test check into a lint check with a report path of its own (text unchanged): the draft waits", async () => {
    const { w, taskId } = await started();
    await w.record(taskId, report("api", COMMIT_API, { checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "lint", reportPath: "x.xml" }] }));
    await nothingSaved(w);
  });
  it("the same lines with the same fields are saved (the scan's check as it is)", async () => {
    const { w, taskId } = await started();
    await w.record(taskId, report("api", COMMIT_API));
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision).toMatchObject({ revision: 1, via: "auto_save" });
  });
  it("a scan line a person already took out of the saved revision is not 'removed by the AI': the row carries no review when the run keeps the person's version", async () => {
    const w = await world({ autoSave: true, scan: scanOf(COMMIT_API, { install: [{ text: "npm ci", source: { kind: "scan", file: "package-lock.json" } }, { text: "npm run build", source: { kind: "scan", file: "package.json" } }] }) });
    await w.save("api", 0, ["npm ci"], [["unit", "npm test"]]);
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    await w.record(run.taskId, report("api", COMMIT_API, { startedFrom: "record", install: [{ text: "npm ci" }], checks: [{ id: "unit", label: "unit", text: "npm test" }] }));
    // Equal to what is saved, so nothing new is written; the point is that the row is not marked as edited.
    const stored = await w.store.get(environmentRepoRowKey(w.scope(run.taskId), "api"));
    expect((stored?.["row"] as Record<string, unknown>)["review"]).toBeUndefined();
    expect((stored?.["row"] as Record<string, unknown>)["change"]).toBe("same_as_saved");
  });
});

describe("a line a person took out of the saved revision is not brought back by Rovara (end to end)", () => {
  const SCAN = scanOf(COMMIT_API, {
    install: [{ text: "npm ci", source: { kind: "scan", file: "package-lock.json" } }, { text: "npm run build", source: { kind: "scan", file: "package.json" } }],
    checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "test", source: { kind: "ci", file: ".github/workflows/ci.yml" } }, { id: "e2e", label: "E2E", text: "npm run e2e", kind: "test", source: { kind: "ci", file: ".github/workflows/ci.yml" } }],
  });
  type Review = { items: Array<{ kind: string; area: string; text: string; words: string }>; more: number };
  const rowOf = async (w: Awaited<ReturnType<typeof world>>, taskId: string) => ((await w.store.get(environmentRepoRowKey(w.scope(taskId), "api")))?.["row"] as { review?: Review; change?: string });
  it("A1: the person saved `npm ci` only; the run reports both install lines: not auto-saved, the added line is listed", async () => {
    const w = await world({ autoSave: true, scan: SCAN });
    await w.save("api", 0, ["npm ci"], [["unit", "npm test"]]);
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    await w.record(run.taskId, report("api", COMMIT_API, { startedFrom: "record", install: [{ text: "npm ci" }, { text: "npm run build" }], checks: [{ id: "unit", label: "unit", text: "npm test" }] }));
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.revision).toBe(1);
    const stored = await rowOf(w, run.taskId);
    expect(stored.change).toBe("differs_from_saved");
    expect(stored.review?.items).toMatchObject([{ kind: "added", area: "install", text: "npm run build", words: "Not in your saved version, added (from package.json): `npm run build`" }]);
  });
  it("A1b: the person removed a flaky e2e check; the AI re-adds it: not auto-saved, the check is listed", async () => {
    const w = await world({ autoSave: true, scan: SCAN });
    await w.save("api", 0, ["npm ci"], [["unit", "npm test"]]);
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    await w.record(run.taskId, report("api", COMMIT_API, { startedFrom: "record", checks: [{ id: "unit", label: "unit", text: "npm test" }, { id: "e2e", label: "E2E", text: "npm run e2e", kind: "test" }] }));
    const read = await readEnvironment(w.store, ORG, PROJECT, API);
    expect(read.revision).toMatchObject({ revision: 1, via: "person" });
    expect(read.revision?.checks.map((check) => check.text)).toEqual(["npm test"]);
    expect((await rowOf(w, run.taskId)).review?.items).toMatchObject([{ kind: "added", area: "check", text: "npm run e2e", words: "Not in your saved version, added (from .github/workflows/ci.yml): check `npm run e2e`" }]);
  });
  it("the same check re-added by an AI line the scan does not hold is still listed, as the AI's", async () => {
    const w = await world({ autoSave: true, scan: scanOf(COMMIT_API) });
    await w.save("api", 0, ["npm ci"], [["unit", "npm test"]]);
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    await w.record(run.taskId, report("api", COMMIT_API, { startedFrom: "record", checks: [{ id: "unit", label: "unit", text: "npm test" }, { id: "e2e", label: "E2E", text: "npm run e2e", kind: "test" }] }));
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.revision).toBe(1);
    expect((await rowOf(w, run.taskId)).review?.items).toMatchObject([{ kind: "added", text: "npm run e2e", words: "Added by Rovara's AI: check `npm run e2e`" }]);
  });
  it("SF-A: the AI reorders the saved install lines: not auto-saved, listed as a change of order", async () => {
    const w = await world({ autoSave: true, scan: SCAN });
    await w.save("api", 0, ["npm ci", "npm run build"], [["unit", "npm test"]]);
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    await w.record(run.taskId, report("api", COMMIT_API, { startedFrom: "record", install: [{ text: "npm run build" }, { text: "npm ci" }], checks: [{ id: "unit", label: "unit", text: "npm test" }] }));
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.revision).toBe(1);
    expect((await rowOf(w, run.taskId)).review?.items).toMatchObject([{ kind: "changed", area: "install", text: "npm run build ; npm ci", before: "npm ci ; npm run build", words: "Changed: the order of the install lines" }]);
  });
});

describe("repeated lines and check order (end to end, review round 3)", () => {
  type Review = { items: Array<{ kind: string; area: string; text: string; before?: string; words: string }>; more: number };
  const rowOf = async (w: Awaited<ReturnType<typeof world>>, taskId: string) => ((await w.store.get(environmentRepoRowKey(w.scope(taskId), "api")))?.["row"] as { review?: Review });
  const line = (file: string) => ({ kind: "scan", file });
  it("E1: the person removed a repeated `npm ci`; the scan still has it twice: not auto-saved, the repeat is listed", async () => {
    const w = await world({ autoSave: true, scan: scanOf(COMMIT_API, { install: [{ text: "npm ci", source: line("package-lock.json") }, { text: "npm run build", source: line("package.json") }, { text: "npm ci", source: line("package-lock.json") }] }) });
    await w.save("api", 0, ["npm ci", "npm run build"], [["unit", "npm test"]]);
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    await w.record(run.taskId, report("api", COMMIT_API, { startedFrom: "record", install: [{ text: "npm ci" }, { text: "npm run build" }, { text: "npm ci" }], checks: [{ id: "unit", label: "unit", text: "npm test" }] }));
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.revision).toBe(1);
    expect((await rowOf(w, run.taskId)).review?.items).toMatchObject([{ kind: "added", area: "install", text: "npm ci" }]);
  });
  it("E1b: the AI doubles a saved line: not auto-saved, listed", async () => {
    const w = await world({ autoSave: true, scan: scanOf(COMMIT_API) });
    await w.save("api", 0, ["npm ci"], [["unit", "npm test"]]);
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    await w.record(run.taskId, report("api", COMMIT_API, { startedFrom: "record", install: [{ text: "npm ci" }, { text: "npm ci" }], checks: [{ id: "unit", label: "unit", text: "npm test" }] }));
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.revision).toBe(1);
    expect((await rowOf(w, run.taskId)).review?.items).toHaveLength(1);
  });
  it("E8: no saved version; the scan holds `npm ci` once and the AI reports it twice: not auto-saved, the extra copy is listed as the AI's", async () => {
    const w = await world({ autoSave: true, scan: scanOf(COMMIT_API) });
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    await w.record(run.taskId, report("api", COMMIT_API, { install: [{ text: "npm ci" }, { text: "npm ci" }] }));
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).state).toBe("not_set_up");
    expect((await rowOf(w, run.taskId)).review?.items).toMatchObject([{ kind: "added", area: "install", text: "npm ci", words: "Added by Rovara's AI: `npm ci`" }]);
  });
  it("E8b: a check reported twice is listed too, so the person is told why nothing saved", async () => {
    const w = await world({ autoSave: true, scan: scanOf(COMMIT_API) });
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    const unit = { id: "unit", label: "Unit tests", text: "npm test", kind: "test" };
    await w.record(run.taskId, report("api", COMMIT_API, { checks: [unit, unit] }));
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).state).toBe("not_set_up");
    expect((await rowOf(w, run.taskId)).review?.items).toMatchObject([{ kind: "added", area: "check", text: "npm test" }]);
  });
  it("SF-F: an extra copy of a saved line is worded as the AI's addition, not as 'saved earlier'", async () => {
    const w = await world({ autoSave: true, scan: scanOf(COMMIT_API) });
    await w.save("api", 0, ["npm ci"], [["unit", "npm test"]]);
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    await w.record(run.taskId, report("api", COMMIT_API, { startedFrom: "record", install: [{ text: "npm ci" }, { text: "npm ci" }], checks: [{ id: "unit", label: "unit", text: "npm test" }] }));
    expect((await rowOf(w, run.taskId)).review?.items).toMatchObject([{ kind: "added", words: "Added by Rovara's AI: `npm ci`" }]);
  });
  it("E7: the AI reorders the saved checks: not auto-saved, listed as a change of order", async () => {
    const scan = scanOf(COMMIT_API, { checks: [{ id: "unit", label: "unit", text: "npm test", source: { kind: "ci", file: "ci.yml" } }, { id: "lint", label: "lint", text: "npm run lint", source: { kind: "ci", file: "ci.yml" } }] });
    const w = await world({ autoSave: true, scan });
    await w.save("api", 0, ["npm ci"], [["unit", "npm test"], ["lint", "npm run lint"]]);
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    await w.record(run.taskId, report("api", COMMIT_API, { startedFrom: "record", checks: [{ id: "lint", label: "lint", text: "npm run lint" }, { id: "unit", label: "unit", text: "npm test" }] }));
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.revision).toBe(1);
    expect((await rowOf(w, run.taskId)).review?.items).toMatchObject([{ kind: "changed", area: "check", words: "Changed: the order of the checks" }]);
  });
});

describe("the web can never say auto save", () => {
  it("`via` in a request body is ignored: a plain Save is the person's", async () => {
    const w = await world();
    await saveEnvironment({ store: w.store, now: () => 1 }, { orgId: ORG, project: PROJECT, repository: API, by: "p1", body: { expectedRevision: 0, install: [{ text: "npm ci" }], via: "auto_save", savedBy: { kind: "agent", id: "x" } } });
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision).toMatchObject({ via: "person", savedBy: { kind: "person", id: "p1" } });
  });
});

// OWNER DECISION (2026-11-30): each saved check has its own time limit and may carry a baseline; a skipped token or value leaves the setup savable, the repository pending.
describe("a check's time limit, its baseline, and a setup that waits for a token", () => {
  const web = { name: "web", url: "https://github.com/acme/web", path: "repo/web" };
  const save = (w: Awaited<ReturnType<typeof world>>, body: unknown) => saveEnvironment({ store: w.store, now: () => 5, audit: w.audit }, { orgId: ORG, project: PROJECT, repository: web, by: "p", body });
  it("keeps a check's own limit in the record and in its digest, refuses one above the ceiling, and keeps a baseline only for a check that did not change", async () => {
    const w = await world();
    await expect(save(w, { expectedRevision: 0, install: [], checks: [{ id: "unit", label: "Unit", text: "npm test", timeoutSeconds: 1801 }] })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    const first = await save(w, { expectedRevision: 0, install: [], checks: [{ id: "unit", label: "Unit", text: "npm test", timeoutSeconds: 1200 }] });
    const other = await save(w, { expectedRevision: 1, install: [], checks: [{ id: "unit", label: "Unit", text: "npm test", timeoutSeconds: 600 }] });
    expect(other.digest).not.toBe(first.digest);
    const stored = await w.store.get(environmentRevisionKey(ORG, PROJECT, "web", 2));
    await w.store.put({ item: { ...stored!, checks: [{ ...(stored!["checks"] as object[])[0], baseline: { status: "failing", at: "2026-11-30T00:00:00.000Z" } }] } });
    await save(w, { expectedRevision: 2, install: [{ text: "npm ci" }] });
    const kept = (await readEnvironment(w.store, ORG, PROJECT, web)).revision!;
    expect(kept.checks[0]).toMatchObject({ timeoutSeconds: 600, baseline: { status: "failing" } });
    await save(w, { expectedRevision: 3, install: [], checks: [{ id: "unit", label: "Unit", text: "npm run test:all" }] });
    expect((await readEnvironment(w.store, ORG, PROJECT, web)).revision!.checks[0]?.baseline).toBeUndefined();
  });
  it("a draft that still waits for a package token is saved with the repository pending (names only), and never reads as proved or ready", async () => {
    const w = await world();
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    await w.record(run.taskId, report("web", COMMIT_WEB, { outcome: "needs_you", verified: false, asks: [{ kind: "token", name: "NPM_TOKEN" }, { kind: "address", host: "registry.example.com" }] }));
    await save(w, { install: [{ text: "npm ci" }], draft: { taskId: run.taskId } });
    const revision = (await readEnvironment(w.store, ORG, PROJECT, web)).revision!;
    expect(revision.pending).toEqual([{ kind: "token", name: "NPM_TOKEN" }]);
    expect(revision.proved).toBeUndefined();
    expect(environmentReadiness({ state: "set_up", proved: revision.proved, pending: true })).toMatchObject({ key: "works_with_limits" });
  });
  it("a check's time limit is read capped: a stored value above the ceiling (or none, or a bad one) never gives a check more than 1800 seconds", () => {
    expect(checkTimeoutSeconds({ timeoutSeconds: 1200 })).toBe(1200);
    expect(checkTimeoutSeconds({ timeoutSeconds: 99_999 })).toBe(ENVIRONMENT_CHECK_TIMEOUT.maxSeconds);
    expect(checkTimeoutSeconds({})).toBe(ENVIRONMENT_CHECK_TIMEOUT.defaultSeconds);
    expect(checkTimeoutSeconds({ timeoutSeconds: 0 })).toBe(ENVIRONMENT_CHECK_TIMEOUT.defaultSeconds);
    expect(checkTimeoutSeconds({ timeoutSeconds: Number.NaN })).toBe(ENVIRONMENT_CHECK_TIMEOUT.defaultSeconds);
    expect(checkTimeoutSeconds({ timeoutSeconds: 12.7 })).toBe(12);
  });
  it.each([
    ["its kind", { kind: "lint" }],
    ["its report path", { reportPath: "out.xml" }],
    ["its time limit", { timeoutSeconds: 900 }],
  ])("a session Save that changes a check's %s (text unchanged) is not `proved`; the unchanged draft is", async (_name, change) => {
    const run = async (extra: Record<string, unknown>) => {
      const w = await world();
      const { started: s } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
      await w.record(s.taskId, report("web", COMMIT_WEB));
      await save(w, { install: [{ text: "npm ci" }], checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "test", ...extra }], draft: { taskId: s.taskId } });
      return (await readEnvironment(w.store, ORG, PROJECT, web)).revision!;
    };
    expect((await run({})).proved).toBe(true);
    expect((await run(change)).proved).toBeUndefined();
  });
});
