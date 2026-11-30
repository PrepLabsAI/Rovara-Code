// SAVE: "Get ready saves itself". What a person relies on: a repository whose every line came from its own files and was proved on a clean copy is saved at once (no click) and says so; anything AI-written, anything that needs a
// person, anything unproved, or anything that would take back a person's own line waits for a person; a person's Save of a draft keeps "added by Rovara" on the lines Rovara wrote and is saved once; a save that lost to
// someone else's is left alone; the web can never say "auto save"; and a failing auto-save never fails the run's report.
import { describe, expect, it } from "vitest";
import { mayAutoSave, type AutoSaveRow } from "../../packages/broker/src/core/environment/auto-save.js";
import { readEnvironmentSession, recordRepoResult, startEnvironmentSession } from "../../packages/broker/src/core/environment/session.js";
import { environmentReadiness } from "@preplabsai/rovara-code-api";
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
    expect(mayAutoSave(row({ change: "differs_from_saved", install: [{ text: "npm ci --legacy-peer-deps", source: { kind: "person" } }, { text: "npm run build", source: scanLine }] }), before)).toBe(true);
    expect(mayAutoSave(row({ change: "differs_from_saved", install: [{ text: "npm ci", source: scanLine }] }), before)).toBe(false);
  });
  it("a line Rovara wrote that an earlier save holds as Rovara's still waits: Rovara's own writing is never saved without a person", () => {
    const before = saved([{ text: "make seed", source: { kind: "agent" } }]);
    expect(mayAutoSave(row({ change: "differs_from_saved", install: [{ text: "make seed", source: { kind: "agent" } }] }), before)).toBe(false);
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
});
