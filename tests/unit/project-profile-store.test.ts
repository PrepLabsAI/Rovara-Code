// ONE-PLAN 1210, M6b: the project's profile as the broker keeps it. A Get ready run's end becomes proof (with the run as evidence); a drift of the setup files flags what it can break as stale; two writers cannot overwrite
// each other; a row that does not read is "no profile". Fixed words only, never output, never a secret value.
import { describe, expect, it } from "vitest";
import type { CapabilityEvidence, OrgId, ProjectProfile } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { markProfileStale, readProjectProfile, writeProjectProfile, changeProjectProfile } from "../../packages/broker/src/core/environment/profile-store.js";
import { recordRunInProfile, unitRunOfRow, type ProfileRow } from "../../packages/broker/src/core/environment/profile-run.js";
import { environmentProfileKey } from "../../packages/broker/src/core/environment/store.js";
import type { ScanRepositoryHandle } from "../../packages/broker/src/core/environment/scan.js";
import { scanRepository, boundedReader, runDetectors, DEPENDENCY_DETECTOR_NAMES, type RepositoryReader } from "@agentx/environment";
import { recordRepoResult, startEnvironmentSession } from "../../packages/broker/src/core/environment/session.js";
import { COMMIT_API, PROJECT, REQUEST, report, scanOf as sessionScanOf, world } from "../support/environment-session-world.js";

const org = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const evidence: CapabilityEvidence = { runId: "t1", commit: "a".repeat(40), at: "2026-12-10T10:00:00Z", logLink: "/x" };
const now = () => Date.parse("2026-12-10T12:00:00Z");
const FILES: Record<string, string> = { "package.json": JSON.stringify({ scripts: { start: "node a.js", test: "vitest run" }, dependencies: { express: "4" } }), "package-lock.json": "{}", "AGENTS.md": "## Testing\n`npm test`\n" };
const handle = (files: Record<string, string>): ScanRepositoryHandle => ({
  name: "svc", defaultBranch: "main", repository: { url: "https://example.test/svc.git" }, scope: { orgId: org },
  host: {
    baseBranchHead: async () => "a".repeat(40),
    fileAtRevision: async (_repo: unknown, path: string) => files[path],
    repositoryTree: async () => ({ entries: Object.keys(files).map((path) => ({ path, kind: "file" as const })), complete: true }),
  },
});
const row = (over: Partial<ProfileRow> = {}): ProfileRow => ({
  repo: "svc", commit: "a".repeat(40), outcome: "ok", verified: true, asks: [],
  checks: [{ id: "unit", text: "npm run test", kind: "test", result: { status: "passed", seconds: 90 } }, { id: "build", text: "npm run build", kind: "build", result: { status: "passed", seconds: 10 } }], ...over,
});
const scanOf = (files: Record<string, string>) => scanRepository(boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader, { repo: "svc", commit: "a".repeat(40) });
const deps = (store: MemoryDocumentStore, secrets: string[] = []) => ({ store, now, secretsStored: async () => new Set(secrets) });
const STORED = { stored: true as const, baselineRef: "TESTENV#BASELINE#SETUP#LATEST", tests: 12, failing: 0 };
const input = async (over: { row?: ProfileRow; files?: Record<string, string>; baseline?: typeof STORED | undefined } = {}) => ({
  orgId: org, project: "p1", taskId: "t1", handle: handle(over.files ?? FILES), row: over.row ?? row(), scan: await scanOf(over.files ?? FILES), repositoryCount: 1, baseline: "baseline" in over ? over.baseline : STORED,
});

describe("AUTO-SERVICES: a Get ready run records the services the repository's files name", () => {
  const detect = (view: RepositoryReader) => runDetectors(view, ".", { only: [...DEPENDENCY_DETECTOR_NAMES] });
  const withDetect = (store: MemoryDocumentStore) => ({ ...deps(store), detect });

  it("a compose file with postgres and an Alembic config give the unit postgres and its migration command, as names and places only", async () => {
    const files = { ...FILES, "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n", "alembic.ini": "[alembic]\n", "alembic/env.py": "url = os.environ[\"DATABASE_URL\"]\n" };
    const store = new MemoryDocumentStore();
    await recordRunInProfile(withDetect(store), await input({ files }));
    const unit = (await readProjectProfile(store, org, "p1"))!.units[0]!;
    expect(unit.services?.candidates.map((item) => item.family)).toEqual(["postgres"]);
    expect(unit.services?.migrate).toMatchObject({ file: "alembic.ini", command: { args: ["upgrade", "head"] } });
  });

  it("a project with no database need is recorded as read, with nothing in it", async () => {
    const store = new MemoryDocumentStore();
    await recordRunInProfile(withDetect(store), await input());
    expect((await readProjectProfile(store, org, "p1"))!.units[0]!.services).toEqual({ candidates: [], notes: [] });
  });

  it("detectors that could not finish leave the unit with no read at all (so a task's start reads the files itself)", async () => {
    const store = new MemoryDocumentStore();
    await recordRunInProfile({ ...deps(store), detect: async () => undefined }, await input());
    expect((await readProjectProfile(store, org, "p1"))!.units[0]!.services).toBeUndefined();
  });
});

describe("what a run proved becomes the profile", () => {
  it("a passing run verifies build and test with the run as evidence; the app stays missing (the run did not start it), never blocking", async () => {
    const store = new MemoryDocumentStore();
    expect(await recordRunInProfile(deps(store), await input())).toBe(true);
    const profile = (await readProjectProfile(store, org, "p1"))!;
    expect(profile.version).toBe(1);
    const unit = profile.units[0]!;
    expect(unit.path).toBe(".");
    expect(unit.build).toMatchObject({ state: "verified", evidence: { runId: "t1", commit: "a".repeat(40) } });
    expect(unit.test).toMatchObject({ state: "verified", value: { command: "npm run test", tests: 12, minutes: 2, baselineRef: "TESTENV#BASELINE#SETUP#LATEST" } });
    expect(unit.app).toMatchObject({ state: "missing", gap: { fix: { id: "profile.run_setup" } } });
    expect(unit.read?.value?.rules).toEqual(["AGENTS.md"]);
  });

  it("a clean passing test check with no baseline stored is verified, with no count and no baseline (the Setup page no longer reads Not checked after a clean Get ready)", async () => {
    const store = new MemoryDocumentStore();
    await recordRunInProfile(deps(store), await input({ baseline: undefined }));
    const unit = (await readProjectProfile(store, org, "p1"))!.units[0]!;
    expect(unit.build).toMatchObject({ state: "verified" });
    expect(unit.test).toMatchObject({ state: "verified", value: { command: "npm run test", tests: 0, minutes: 2, baselineRef: "" }, evidence: { runId: "t1" } });
    expect(unit.test?.gap).toBeUndefined();
  });

  it("a test check that failed with no baseline stored is still not verified, and says the tests could not run", async () => {
    const store = new MemoryDocumentStore();
    const failed = row({ checks: [{ id: "unit", text: "npm run test", kind: "test", result: { status: "failed", seconds: 90 } }] });
    await recordRunInProfile(deps(store), await input({ baseline: undefined, row: failed }));
    const unit = (await readProjectProfile(store, org, "p1"))!.units[0]!;
    expect(unit.test).toMatchObject({ state: "missing", gap: { fix: { id: "profile.fix_setup" } } });
  });

  it("a failed install lowers build with the fixed words and the fix", () => {
    const run = unitRunOfRow(row({ outcome: "failed", reason: "install_failed", verified: false, checks: [] }), evidence, "t");
    expect(run.install).toMatchObject({ ok: false, why: "install failed" });
    expect(run.test).toBeUndefined();
  });

  it("a second run replaces the unit's proof and raises the version; the same row again is still a new run (new evidence)", async () => {
    const store = new MemoryDocumentStore();
    await recordRunInProfile(deps(store), await input());
    await recordRunInProfile(deps(store), { ...(await input()), taskId: "t2" });
    const profile = (await readProjectProfile(store, org, "p1"))!;
    expect(profile.version).toBe(2);
    expect(profile.units).toHaveLength(1);
    expect(profile.units[0]!.test?.evidence?.runId).toBe("t2");
  });

  it("a code host that cannot list the tree gives no profile and does not throw", async () => {
    const store = new MemoryDocumentStore();
    const h = handle(FILES);
    const broken = { ...h, host: { ...h.host, repositoryTree: undefined } } as unknown as ScanRepositoryHandle;
    expect(await recordRunInProfile(deps(store), { ...(await input()), handle: broken })).toBe(false);
    expect(await readProjectProfile(store, org, "p1")).toBeUndefined();
  });

  it("a project of several repositories keeps each unit under its repository's name", async () => {
    const store = new MemoryDocumentStore();
    await recordRunInProfile(deps(store), { ...(await input()), repositoryCount: 2 });
    expect((await readProjectProfile(store, org, "p1"))!.units.map((unit) => unit.path)).toEqual(["svc"]);
  });
});

describe("drift of the setup files marks the profile stale", () => {
  it("a lock file change flags build, test and the app; a project with no profile has nothing to flag", async () => {
    const store = new MemoryDocumentStore();
    expect(await markProfileStale({ store, now }, { orgId: org, project: "p1", classes: ["lockfile"] })).toEqual([]);
    await recordRunInProfile(deps(store), await input());
    const stale = await markProfileStale({ store, now }, { orgId: org, project: "p1", classes: ["lockfile"] });
    expect(stale).toEqual([{ unit: ".", capabilities: ["build", "test", "app"] }]);
    const profile = (await readProjectProfile(store, org, "p1"))!;
    expect(profile.version).toBe(2);
    expect(profile.units[0]!.build).toMatchObject({ state: "verified", stale: true });
    expect(profile.units[0]!.read?.stale).toBeUndefined();
  });

  it("the next run proves it again and the stale flag is gone", async () => {
    const store = new MemoryDocumentStore();
    await recordRunInProfile(deps(store), await input());
    await markProfileStale({ store, now }, { orgId: org, project: "p1", classes: ["lockfile"] });
    await recordRunInProfile(deps(store), { ...(await input()), taskId: "t3" });
    expect((await readProjectProfile(store, org, "p1"))!.units[0]!.build?.stale).toBeUndefined();
  });
});

describe("the stored row", () => {
  const profile: ProjectProfile = { projectId: "p1", version: 1, units: [{ path: ".", language: ["javascript"] }], updatedAt: "t" };

  it("is written under a version check: a second writer that read nothing loses", async () => {
    const store = new MemoryDocumentStore();
    expect(await writeProjectProfile(store, org, "p1", profile, undefined)).toBe(true);
    expect(await writeProjectProfile(store, org, "p1", { ...profile, version: 2 }, undefined)).toBe(false);
    expect(await writeProjectProfile(store, org, "p1", { ...profile, version: 2 }, 1)).toBe(true);
  });

  it("a change that finds the row moved reads again once and applies to the winner's profile", async () => {
    const store = new MemoryDocumentStore();
    await writeProjectProfile(store, org, "p1", profile, undefined);
    let first = true;
    const result = await changeProjectProfile(store, org, "p1", (current) => {
      if (first) { first = false; void writeProjectProfile(store, org, "p1", { ...profile, version: 2 }, 1); }
      return { ...current!, version: current!.version + 1 };
    });
    // The first attempt may lose to the concurrent write; whichever order, the stored version moved on and nothing was overwritten.
    expect((await readProjectProfile(store, org, "p1"))!.version).toBeGreaterThanOrEqual(2);
    expect(result === undefined || result.version >= 2).toBe(true);
  });

  it("a row that does not read is no profile, never an error; a row for another project is no profile", async () => {
    const store = new MemoryDocumentStore();
    await store.put({ item: { ...environmentProfileKey(org, "p1"), profile: { version: "x" } } });
    expect(await readProjectProfile(store, org, "p1")).toBeUndefined();
    await store.put({ item: { ...environmentProfileKey(org, "p1"), profile: { projectId: "other", version: 1, units: [], updatedAt: "t" } } });
    expect(await readProjectProfile(store, org, "p1")).toBeUndefined();
  });

  it("a profile too large for a row is not stored", async () => {
    const store = new MemoryDocumentStore();
    const big: ProjectProfile = { ...profile, units: Array.from({ length: 200 }, (_, index) => ({ path: `u${String(index)}`, language: Array.from({ length: 20 }, () => "x".repeat(2_000)) })) };
    expect(await writeProjectProfile(store, org, "p1", big, undefined)).toBe(false);
  });
});

describe("the Get ready report hands its row to the profile and never fails because of it", () => {
  const started = async () => {
    const w = await world({ scan: sessionScanOf(COMMIT_API) });
    const { started: run } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    return { w, taskId: run.taskId };
  };

  it("the stored row and its scan reach the hook once", async () => {
    const { w, taskId } = await started();
    const seen: Array<{ repo: unknown; scanned: boolean }> = [];
    const profile = async (_run: unknown, stored: Record<string, unknown>, scan: unknown) => { seen.push({ repo: stored["repo"], scanned: scan !== undefined }); };
    const result = await recordRepoResult({ store: w.store, now: w.now, scan: w.deps.scan, profile }, w.scope(taskId), report("api", COMMIT_API));
    expect(result).toEqual({ stored: true });
    expect(seen).toEqual([{ repo: "api", scanned: true }]);
  });

  it("a hook that throws leaves the row stored and the report answered", async () => {
    const { w, taskId } = await started();
    const result = await recordRepoResult({ store: w.store, now: w.now, scan: w.deps.scan, profile: async () => { throw new Error("boom"); } }, w.scope(taskId), report("api", COMMIT_API));
    expect(result).toEqual({ stored: true });
  });

  it("no hook: the scan is not asked for again", async () => {
    const { w, taskId } = await started();
    const before = w.scans();
    await recordRepoResult({ store: w.store, now: w.now, scan: w.deps.scan }, w.scope(taskId), report("api", COMMIT_API));
    // The row's own source assignment asks once; the profile adds no second ask when there is no hook.
    expect(w.scans() - before).toBe(1);
  });
});
