// ONE-PLAN 1210 M6a: Get ready stores the project's test baseline, so "already failing before this change" works on a project whose nightly is off. What a person relies on: after Get ready, a test that failed at the base
// and fails identically on the candidate is told apart from a new failure; only Rovara's own Get ready run on the project's default branch can write the baseline (a task, a CHECKS run, a stale or other run cannot);
// a baseline of another branch is refused; one older than 7 days is not used; the numbers are checked again by the broker.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EvidencePackSchema, SetupTestSummarySchema, TestEnvironmentBodySchema, testEnvDigest, WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, orgProjectCatalogKey, projectPk, projectRevisionKey, wholeTaskSpendUsd, type OrgId,
} from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { environmentRepoRowKey, setupAgentKey } from "../../packages/broker/src/core/environment/keys.js";
import { recordRepoResult } from "../../packages/broker/src/core/environment/session.js";
import { testEnvLatestKey, testEnvRevisionKey } from "../../packages/broker/src/core/test-env/environment.js";
import { documentOf } from "../../packages/broker/src/core/test-env/deps.js";
import { baselineFor } from "../../packages/broker/src/core/test-env/baseline-cache.js";
import { recordSetupBaseline, readSetupBaseline, setupBaselineKey, type SetupBaselineInput } from "../../packages/broker/src/core/test-env/setup-baseline.js";
import { usableBaselineForResults, usableNightlyBaseline } from "../../packages/broker/src/core/test-env/nightly-usable.js";
import { alreadyFailingForResults, classifyStoredTestingResult } from "../../packages/broker/src/core/proof/verification-result.js";
import { unitRunOfRow } from "../../packages/broker/src/core/environment/profile-run.js";
import { testCapability } from "../../packages/environment/src/profile/build-profile.js";

const ORG = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const OTHER = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const PROJECT = "shop";
const REPO = "svc";
const COMMIT = "a".repeat(40);
const RUN = "00000000-0000-4000-8000-000000000001";
const NOW = Date.parse("2026-12-10T12:00:00Z");
const DAY = 86_400_000;
const ENV = { ROVARA_VERIFICATION_RESULTS: "1", ROVARA_BASELINE_CACHE: "1" } as const;
/** The reason words of a result that excused only old failures. */
const KNOWN: unknown = expect.arrayContaining(["known_failing_only"]);
const BAD = "tests/test_cart.py::TestRules::test_discount";

const summary = (over: Record<string, unknown> = {}) => SetupTestSummarySchema.parse({ total: 10, passed: 8, failed: 1, skipped: 1, failedIds: [BAD], ...over });
const checks = (over: Array<Record<string, unknown>> = [{ id: "unit", kind: "test", result: { status: "failed" }, tests: summary() }]) => over as unknown as SetupBaselineInput["checks"];

/** A project of one repository on `main`, its current Get ready run (the pointer, the task and the broker's own pin), and a clock the test moves. */
async function world(options: { branch?: string; repositories?: Array<{ name: string; defaultBranch: string }>; pointerTask?: string; purpose?: string; company?: OrgId } = {}) {
  const store = new MemoryDocumentStore();
  let clock = NOW;
  const repositories = options.repositories ?? [{ name: REPO, defaultBranch: options.branch ?? "main" }];
  const definition = { repositories: repositories.map((repository) => ({ ...repository, url: `https://example.test/${repository.name}.git`, path: `repo/${repository.name}` })) };
  await store.put({ item: { ...projectRevisionKey(ORG, PROJECT, 3), definition } });
  await store.put({ item: { ...orgProjectCatalogKey(ORG, PROJECT), latestRevision: 3 } });
  await store.put({ item: { ...setupAgentKey(ORG, PROJECT), entityType: "SETUP_AGENT", orgId: ORG, project: PROJECT, taskId: options.pointerTask ?? RUN } });
  await store.put({ item: { ...taskKey(RUN), entityType: "DEVELOPER_TASK", companyId: options.company ?? ORG, taskId: RUN, project: PROJECT, purpose: options.purpose ?? "setup_agent", environmentRun: { repos: [{ repo: REPO, commit: COMMIT, startedFrom: "scan" }] } } });
  const projects = { latest: async () => ({ definition: definition as never }) };
  const deps = () => ({ store, now: () => clock, env: ENV as NodeJS.ProcessEnv, projects });
  const input = (over: Partial<SetupBaselineInput> = {}): SetupBaselineInput => ({ orgId: ORG, project: PROJECT, taskId: RUN, repo: REPO, commit: COMMIT, branch: "main", outcome: "ok", verified: true, checks: checks(), ...over });
  const record = (over: Partial<SetupBaselineInput> = {}) => recordSetupBaseline(deps(), input(over));
  return { store, deps, input, record, advance: (ms: number) => { clock += ms; }, now: () => clock };
}

/** An approved test environment at `revision` (a number that is NOT the project's own revision, 3, so a mix-up of the two shows). */
async function approveEnvironment(store: MemoryDocumentStore, revision: number): Promise<void> {
  const cmd = { cwd: "repo/svc", executable: "npm", args: ["test"], timeoutSeconds: 600 };
  const environment = TestEnvironmentBodySchema.parse({
    tier: "sandbox", repos: [{ repositoryId: REPO, setupCommands: [], checks: [{ id: "unit", label: "Unit tests", command: cmd, kind: "test" }] }], roundBudgetMin: 30, selection: { method: "full", alwaysRun: [], fullSuiteOn: [] },
    nightly: { enabled: true, cronUtc: "0 6 * * *", branch: "main" }, services: [], data: { seeds: [], generator: "faker_seeded", seed: 7 }, accounts: [], prodDeny: { accountIds: ["111122223333"], hosts: [], arnPrefixes: [] }, capture: { screenshots: "failed", video: false, traces: false },
  });
  const digest = testEnvDigest(environment);
  await store.put({ item: documentOf({ ...testEnvRevisionKey(ORG, PROJECT, revision), entityType: "TEST_ENV_REVISION", orgId: ORG, project: PROJECT, revision, approvedAt: "2026-11-09T09:00:00.000Z", approvedBy: "owner", digest, requestId: "r1", lessSafe: [], environment }) });
  await store.put({ item: documentOf({ ...testEnvLatestKey(ORG, PROJECT), entityType: "TEST_ENV_LATEST", orgId: ORG, project: PROJECT, revision, digest }) });
}

// The rule's fixture: a candidate whose unit check failed on the original code and fails the same way on the candidate.
const candidate = createCandidateManifest([{ repositoryId: "app", commitSha: "1".repeat(40), treeSha: "2".repeat(40), baseCommitSha: "3".repeat(40) }]);
const evidence = (names: string[], cls: "already_failing" | "regression" = "already_failing") => EvidencePackSchema.parse({
  schemaVersion: 1, candidateDigest: candidate.digest, environment: { tier: "sandbox", envRevision: 1, services: [], data: "synthetic", accounts: [] },
  checks: [{ checkId: "readiness:0", kind: "test", label: "Unit", before: cls === "already_failing" ? "failed" : "passed", after: "failed", class: cls, durationMs: 1, tests: { total: names.length, passed: 0, failed: names.length, errored: 0, skipped: 0, newTests: [], names: names.map((name) => ({ name, status: "failed" as const })) } }],
  selection: { method: "full", selected: 1, total: 1 }, api: [], browser: [], notTested: [],
});
const workflow = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: RUN, ownerId: "a".repeat(64), now: new Date(NOW).toISOString() }), stage: "REVIEW", state: "READY", candidate, verification: { candidateDigest: candidate.digest, producer: "worker", environmentId: "env", recordedAt: new Date(NOW).toISOString(), results: [{ checkId: "unit", status: "FAILED" }] } });
const classify = (w: Awaited<ReturnType<typeof world>>, names: string[], cls: "already_failing" | "regression" = "already_failing") =>
  classifyStoredTestingResult({ store: w.store, now: w.now, env: ENV }, { companyId: ORG, project: PROJECT, taskId: RUN, workflow, evidence: evidence(names, cls), facts: {}, budget: { enabled: false, dayBudgetHasRoom: true, baselineRequests: 0, spend: { spentUsd: wholeTaskSpendUsd(0), roundEstimateUsd: 0, capUsd: 1 } } });

describe("after Get ready, what already failed is told apart from what is new", () => {
  it("stores the failing ids, counts, revision, branch and commit, and answers where the baseline is kept", async () => {
    const w = await world();
    expect(await w.record()).toEqual({ stored: true, baselineRef: "TESTENV#BASELINE#SETUP#LATEST", tests: 10, failing: 1 });
    const baseline = (await readSetupBaseline(w.deps(), ORG, PROJECT))!;
    expect(baseline).toMatchObject({ envRevision: 3, branch: "main", headSha: COMMIT, tests: { total: 10, passed: 8, failed: 1, skipped: 1 }, failed: [BAD], flaky: [] });
    expect(baseline.finishedAt).toBe(new Date(NOW).toISOString());
  });

  it("a test that failed at the base and fails identically on the candidate is already failing: nothing new is blamed on the change", async () => {
    const w = await world();
    await w.record();
    expect(await alreadyFailingForResults({ store: w.store, now: w.now, env: ENV }, { companyId: ORG, project: PROJECT, taskId: RUN })).toEqual([BAD]);
    expect(await classify(w, [BAD])).toMatchObject({ decided: true, result: "partially_verified", reasons: KNOWN });
  });

  it("a new failure is still a failure, with or without the baseline", async () => {
    const w = await world();
    await w.record();
    const withBaseline = await classify(w, ["tests/test_cart.py::TestRules::test_brand_new"], "regression");
    expect(withBaseline).not.toMatchObject({ result: "verified" });
    expect(withBaseline).not.toMatchObject({ reasons: KNOWN });
    // A failure named like an old one but that the pack does not class as already failing before is not excused either.
    expect(await classify(w, [BAD, "tests/test_cart.py::TestRules::test_brand_new"])).not.toMatchObject({ reasons: KNOWN });
  });

  it("with no baseline stored nothing is excused: the same already-failing test is not 'known'", async () => {
    const w = await world();
    expect(await alreadyFailingForResults({ store: w.store, now: w.now, env: ENV }, { companyId: ORG, project: PROJECT, taskId: RUN })).toEqual([]);
    expect(await classify(w, [BAD])).not.toMatchObject({ reasons: KNOWN });
  });

  it("a baseline older than 7 days is not used, and the same one is used again at 6 days", async () => {
    const w = await world();
    await w.record();
    w.advance(6 * DAY);
    expect(await alreadyFailingForResults({ store: w.store, now: w.now, env: ENV }, { companyId: ORG, project: PROJECT, taskId: RUN })).toEqual([BAD]);
    w.advance(2 * DAY);
    expect(await alreadyFailingForResults({ store: w.store, now: w.now, env: ENV }, { companyId: ORG, project: PROJECT, taskId: RUN })).toEqual([]);
    expect(await classify(w, [BAD])).not.toMatchObject({ reasons: KNOWN });
  });

  it("a baseline of a branch that is not the project's default is refused, and one stored under a branch the project has since left is not used", async () => {
    const w = await world();
    expect(await w.record({ branch: "feature/x" })).toEqual({ stored: false, reason: "branch_not_default" });
    expect(await readSetupBaseline(w.deps(), ORG, PROJECT)).toBeUndefined();
    await w.record();
    // The project's default branch changes afterwards: the stored baseline (of main) no longer answers for the new base.
    await w.store.put({ item: { ...projectRevisionKey(ORG, PROJECT, 4), definition: { repositories: [{ name: REPO, defaultBranch: "trunk" }] } } });
    expect(await usableBaselineForResults(w.deps(), ORG, PROJECT, {})).toBeUndefined();
  });
});

describe("only Rovara's own Get ready run may write the baseline", () => {
  it("a task, a CHECKS run or any other task is refused: the project's run pointer must name this task and it must be a setup run of this company", async () => {
    const other = await world({ pointerTask: "00000000-0000-4000-8000-000000000002" });
    expect(await other.record()).toEqual({ stored: false, reason: "run_not_current" });
    const task = await world({ purpose: "task" });
    expect(await task.record()).toEqual({ stored: false, reason: "run_not_current" });
    const checks = await world({ purpose: "checks" });
    expect(await checks.record()).toEqual({ stored: false, reason: "run_not_current" });
    const foreign = await world({ company: OTHER });
    expect(await foreign.record()).toEqual({ stored: false, reason: "run_not_current" });
    for (const w of [other, task, checks, foreign]) expect(await w.store.get(setupBaselineKey(ORG, PROJECT))).toBeUndefined();
  });

  it("a commit the broker did not pin for this repository is refused (the worker cannot name one)", async () => {
    const w = await world();
    expect(await w.record({ commit: "b".repeat(40) })).toEqual({ stored: false, reason: "commit_not_pinned" });
    expect(await w.record({ repo: "other" })).toEqual({ stored: false, reason: "commit_not_pinned" });
  });

  it("a row that is not a clean verified run stores nothing", async () => {
    const w = await world();
    expect(await w.record({ outcome: "limits" })).toEqual({ stored: false, reason: "run_not_clean" });
    expect(await w.record({ verified: false })).toEqual({ stored: false, reason: "run_not_clean" });
  });

  it("a project of more than one repository stores none (a baseline is one commit and ids carry no repository)", async () => {
    const w = await world({ repositories: [{ name: REPO, defaultBranch: "main" }, { name: "web", defaultBranch: "main" }] });
    expect(await w.record()).toEqual({ stored: false, reason: "not_one_repository" });
  });

  it("the numbers are checked again here: a report that is not whole, empty, disagreeing with its check, or overlapping across checks stores nothing", async () => {
    const w = await world();
    expect((await w.record({ checks: checks([{ id: "unit", kind: "test", result: { status: "failed" } }]) })).stored).toBe(false);
    expect(await w.record({ checks: checks([{ id: "unit", kind: "test", result: { status: "failed" }, tests: { ...summary(), total: 99 } }]) })).toEqual({ stored: false, reason: "report_inconsistent" });
    expect(await w.record({ checks: checks([{ id: "unit", kind: "test", result: { status: "passed" }, tests: summary() }]) })).toEqual({ stored: false, reason: "report_inconsistent" });
    expect(await w.record({ checks: checks([{ id: "unit", kind: "test", result: { status: "failed" }, tests: summary({ failed: 0, passed: 9, failedIds: [] }) }]) })).toEqual({ stored: false, reason: "report_inconsistent" });
    expect(await w.record({ checks: checks([{ id: "unit", kind: "test", result: { status: "slow" }, tests: summary() }]) })).toEqual({ stored: false, reason: "tests_not_reported" });
    expect(await w.record({ checks: checks([{ id: "unit", kind: "lint", result: { status: "passed" } }]) })).toEqual({ stored: false, reason: "tests_not_reported" });
    // Two test checks must both be reported, and must not name one failing test twice.
    expect(await w.record({ checks: checks([{ id: "unit", kind: "test", result: { status: "failed" }, tests: summary() }, { id: "int", kind: "test", result: { status: "passed" } }]) })).toEqual({ stored: false, reason: "tests_not_reported" });
    expect(await w.record({ checks: checks([{ id: "unit", kind: "test", result: { status: "failed" }, tests: summary() }, { id: "int", kind: "test", result: { status: "failed" }, tests: summary() }]) })).toEqual({ stored: false, reason: "ids_overlap" });
    expect(await w.store.get(setupBaselineKey(ORG, PROJECT))).toBeUndefined();
  });

  it("two test checks are one baseline: counts add up and the failing ids are both lists", async () => {
    const w = await world();
    const second = "tests/test_api.py::test_other";
    expect(await w.record({ checks: checks([{ id: "unit", kind: "test", result: { status: "failed" }, tests: summary() }, { id: "int", kind: "test", result: { status: "failed" }, tests: summary({ total: 4, passed: 3, failed: 1, skipped: 0, failedIds: [second] }) }]) })).toMatchObject({ stored: true, tests: 14, failing: 2 });
    expect((await readSetupBaseline(w.deps(), ORG, PROJECT))!.failed).toEqual([BAD, second].sort());
  });

  it("a test whose id is not valid is counted, not listed: the failing set is still whole, and that test alone loses its excuse", async () => {
    const w = await world();
    expect((await w.record({ checks: checks([{ id: "unit", kind: "test", result: { status: "failed" }, tests: summary({ passed: 7, failed: 2, failedIds: [BAD], unlisted: 1 }) }]) })).stored).toBe(true);
    expect(await readSetupBaseline(w.deps(), ORG, PROJECT)).toMatchObject({ failed: [BAD], failedUnlisted: 1, tests: { failed: 2 } });
  });

  it("a damaged stored baseline reads as an error, never as 'nothing fails'; the rule then excuses nothing", async () => {
    const w = await world();
    await w.record();
    await w.store.put({ item: { ...setupBaselineKey(ORG, PROJECT), entityType: "TEST_ENV_BASELINE_SETUP_LATEST", orgId: ORG, project: PROJECT, baseline: { nope: true } } });
    await expect(readSetupBaseline(w.deps(), ORG, PROJECT)).rejects.toThrow();
    expect(await alreadyFailingForResults({ store: w.store, now: w.now, env: ENV }, { companyId: ORG, project: PROJECT, taskId: RUN })).toEqual([]);
  });

  it("the per-commit row goes through the trusted path (writer: readiness), keyed by the APPROVED environment revision, and is not written when the cache is off", async () => {
    const on = await world();
    await approveEnvironment(on.store, 7);
    await on.record();
    const found = await baselineFor(on.deps(), { orgId: ORG, project: PROJECT, envRevision: 7, branch: "main", baseCommit: COMMIT, ancestry: [] });
    expect(found).toMatchObject({ partial: false, row: { writer: "readiness", headSha: COMMIT, failed: [BAD], envRevision: 7 } });
    const off = await world();
    await approveEnvironment(off.store, 7);
    expect(await recordSetupBaseline({ ...off.deps(), env: {} }, off.input())).toMatchObject({ stored: true });
    expect(await baselineFor(off.deps(), { orgId: ORG, project: PROJECT, envRevision: 7, branch: "main", baseCommit: COMMIT, ancestry: [] })).toBeUndefined();
  });

  it("a row never answers for another revision: the project's own revision (3) and an older approved revision get nothing", async () => {
    const w = await world();
    await approveEnvironment(w.store, 7);
    await w.record();
    for (const envRevision of [3, 6, 8]) expect(await baselineFor(w.deps(), { orgId: ORG, project: PROJECT, envRevision, branch: "main", baseCommit: COMMIT, ancestry: [] })).toBeUndefined();
  });

  it("a project with no approved environment gets the setup baseline but no per-commit row (not even under the project's revision)", async () => {
    const w = await world();
    expect(await w.record()).toMatchObject({ stored: true });
    expect(await readSetupBaseline(w.deps(), ORG, PROJECT)).toMatchObject({ failed: [BAD] });
    for (const envRevision of [1, 3, 7]) expect(await baselineFor(w.deps(), { orgId: ORG, project: PROJECT, envRevision, branch: "main", baseCommit: COMMIT, ancestry: [] })).toBeUndefined();
  });

  it("the baseline is one company's: another company's project of the same name reads none", async () => {
    const w = await world();
    await w.record();
    expect(await readSetupBaseline(w.deps(), OTHER, PROJECT)).toBeUndefined();
    expect(await alreadyFailingForResults({ store: w.store, now: w.now, env: ENV }, { companyId: OTHER, project: PROJECT, taskId: RUN })).toEqual([]);
  });
});

describe("the setup baseline and the nightly's own baseline stay apart", () => {
  const nightly = (finishedAt: number, failed: string[]) => ({ ...{ pk: projectPk(ORG, PROJECT), sk: "TESTENV#BASELINE#LATEST" }, baseline: { recordedAt: new Date(finishedAt).toISOString(), finishedAt: new Date(finishedAt).toISOString(), envRevision: 1, branch: "main", headSha: "c".repeat(40), tests: { total: 5, passed: 5 - failed.length, failed: failed.length, skipped: 0 }, failed, flaky: [] } });

  it("a Get ready run never changes the nightly's baseline (the nightly's due check, coverage map and health read it)", async () => {
    const w = await world();
    await w.store.put({ item: nightly(NOW - DAY, ["night::old"]) });
    const before = JSON.stringify(await w.store.get({ pk: projectPk(ORG, PROJECT), sk: "TESTENV#BASELINE#LATEST" }));
    await w.record();
    expect(JSON.stringify(await w.store.get({ pk: projectPk(ORG, PROJECT), sk: "TESTENV#BASELINE#LATEST" }))).toBe(before);
    expect((await usableNightlyBaseline(w.deps() as never, ORG, PROJECT))!.failed).toEqual(["night::old"]);
  });

  it("the rule takes the newer usable one of the two; an unusable newer one does not hide the other", async () => {
    const w = await world();
    await w.store.put({ item: nightly(NOW - 2 * DAY, ["night::old"]) });
    await w.record();
    expect((await usableBaselineForResults(w.deps() as never, ORG, PROJECT))!.failed).toEqual([BAD]);
    w.advance(6 * DAY + 3_600_000);
    // The setup baseline is now 6 days old, the nightly's 8 days: only the setup baseline is usable.
    expect((await usableBaselineForResults(w.deps() as never, ORG, PROJECT))!.failed).toEqual([BAD]);
    w.advance(DAY);
    expect(await usableBaselineForResults(w.deps() as never, ORG, PROJECT)).toBeUndefined();
  });
});

describe("the callback hands the baseline hook the stored row's own words and keeps the claims out of the row", () => {
  it("the hook gets the broker's outcome and the checks' claims once; the stored row holds no test ids; a hook that throws never fails the report", async () => {
    const store = new MemoryDocumentStore();
    await store.put({ item: { ...taskKey(RUN), entityType: "DEVELOPER_TASK", companyId: ORG, taskId: RUN, project: PROJECT, purpose: "setup_agent", environmentRun: { repos: [{ repo: REPO, commit: COMMIT, startedFrom: "scan" }] } } });
    const seen: Array<Record<string, unknown>> = [];
    const body = { kind: "repo_result", repo: REPO, commit: COMMIT, startedFrom: "none", outcome: "ok", install: [{ text: "npm ci" }], checks: [{ id: "unit", label: "Unit", text: "npm test", kind: "test", result: { status: "failed", seconds: 3 }, tests: summary() }], verified: true, asks: [], aiCents: 0, notes: [] };
    const baseline = async (_run: unknown, input: Record<string, unknown>) => { seen.push(input); throw new Error("the store is down"); };
    expect(await recordRepoResult({ store, now: () => NOW, baseline }, { orgId: ORG, project: PROJECT, taskId: RUN }, body)).toEqual({ stored: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ repo: REPO, commit: COMMIT, outcome: "ok", verified: true });
    expect((seen[0]!["checks"] as Array<{ tests?: unknown }>)[0]!.tests).toEqual(summary());
    const stored = await store.get(environmentRepoRowKey({ orgId: ORG, project: PROJECT, taskId: RUN }, REPO));
    expect(stored).toBeDefined();
    expect(JSON.stringify(stored)).not.toContain(BAD);
    expect(JSON.stringify(stored)).not.toContain("failedIds");
    // A repeat of the row is the first row again: the hook is not called twice.
    await recordRepoResult({ store, now: () => NOW, baseline }, { orgId: ORG, project: PROJECT, taskId: RUN }, body);
    expect(seen).toHaveLength(1);
  });

  it("a malformed claim is dropped, not a reason to refuse the whole row", async () => {
    const store = new MemoryDocumentStore();
    await store.put({ item: { ...taskKey(RUN), entityType: "DEVELOPER_TASK", companyId: ORG, taskId: RUN, project: PROJECT, purpose: "setup_agent", environmentRun: { repos: [{ repo: REPO, commit: COMMIT, startedFrom: "scan" }] } } });
    const seen: Array<Record<string, unknown>> = [];
    const body = { kind: "repo_result", repo: REPO, commit: COMMIT, startedFrom: "none", outcome: "ok", install: [], checks: [{ id: "unit", label: "Unit", text: "npm test", kind: "test", result: { status: "failed", seconds: 3 }, tests: { total: 1, passed: 5 } }], verified: true, asks: [], aiCents: 0, notes: [] };
    await recordRepoResult({ store, now: () => NOW, baseline: (async (_run: unknown, input: Record<string, unknown>) => { seen.push(input); return { stored: false, reason: "tests_not_reported" }; }) as never }, { orgId: ORG, project: PROJECT, taskId: RUN }, body);
    expect(seen).toHaveLength(1);
    expect((seen[0]!["checks"] as Array<{ tests?: unknown }>)[0]!.tests).toBeUndefined();
  });
});

describe("the profile says Test is verified when a baseline is stored, or a clean Get ready run's test command passed", () => {
  const evidenceOf = { runId: RUN, commit: COMMIT, at: "2026-12-10T10:00:00Z", logLink: "/x" };
  const row = (status: "passed" | "failed" | "slow", verified = true) => ({ repo: REPO, commit: COMMIT, outcome: "ok", verified, asks: [], checks: [{ id: "unit", text: "npm test", kind: "test", result: { status, seconds: 90 } }] });
  const reading = { kind: "service", scan: { checks: [{ id: "unit", label: "unit", text: "npm test", kind: "test", source: { kind: "scan" } }] } } as never;

  it("a stored baseline gives the real test count and where it is kept, even when some of those tests fail (old failures are told apart)", () => {
    const run = unitRunOfRow(row("failed"), evidenceOf, "t", { stored: true, baselineRef: "TESTENV#BASELINE#SETUP#LATEST", tests: 10, failing: 1 });
    expect(run.test).toMatchObject({ ok: true, tests: 10, baselineRef: "TESTENV#BASELINE#SETUP#LATEST", minutes: 2 });
    expect(testCapability(reading, run)).toMatchObject({ state: "verified", value: { command: "npm test", tests: 10, baselineRef: "TESTENV#BASELINE#SETUP#LATEST" } });
  });

  // Beta 2026-12-14 (C1214-10): a project whose test command writes no test report (a plain `npm run test`) ran clean, and the Setup page still read "Test: Not checked ... the failing tests were not saved as a baseline".
  it("a clean Get ready run whose test command passed records the capability with no count and no baseline, whether the baseline was refused or never asked", () => {
    for (const baseline of [undefined, { stored: false as const, reason: "tests_not_reported" as const }]) {
      const run = unitRunOfRow(row("passed"), evidenceOf, "t", baseline);
      expect(run.test).toMatchObject({ ok: true, tests: 0, baselineRef: "" });
      expect(testCapability(reading, run)).toMatchObject({ state: "verified", source: "scan", value: { command: "npm test", tests: 0, minutes: 2, baselineRef: "" } });
      expect(testCapability(reading, run).gap).toBeUndefined();
    }
  });

  // P5 review (combine): the Test step names the command its proof is for, the row's own test check, never a different scan command.
  it("the verified Test step names the test command that ran (the row's own check), whatever the scan or the rules named", () => {
    const ranRow = { ...row("passed"), checks: [{ id: "unit", text: ".venv/bin/pytest -q tests", kind: "test", result: { status: "passed" as const, seconds: 90 } }] };
    const run = unitRunOfRow(ranRow, evidenceOf, "t");
    expect(run.test?.command).toBe(".venv/bin/pytest -q tests");
    expect(testCapability(reading, run)).toMatchObject({ state: "verified", source: "scan", value: { command: ".venv/bin/pytest -q tests" } });
    // A reading whose scan found no test command, with no rule naming one: the command that ran is still a test command.
    const noScan = { kind: "service", scan: { checks: [] }, rules: { commands: [], files: [] } } as never;
    expect(testCapability(noScan, run)).toMatchObject({ state: "verified", source: "scan", value: { command: ".venv/bin/pytest -q tests" } });
    // A run that does not say (an older run proof) keeps the scan's command.
    const { command: _dropped, ...unsaid } = run.test!;
    void _dropped;
    expect(testCapability(reading, { ...run, test: unsaid })).toMatchObject({ value: { command: "npm test" } });
  });

  it("a run that is not a clean copy, or whose command failed, or ran out of time, proves nothing without a baseline, and says what is missing", () => {
    expect(testCapability(reading, unitRunOfRow(row("passed", false), evidenceOf, "t"))).toMatchObject({ state: "missing", gap: { fix: { id: "profile.run_setup" } } });
    expect(testCapability(reading, unitRunOfRow(row("failed"), evidenceOf, "t"))).toMatchObject({ state: "missing", gap: { fix: { id: "profile.fix_setup" } } });
    expect(testCapability(reading, unitRunOfRow(row("slow"), evidenceOf, "t"))).toMatchObject({ state: "missing" });
  });

  it("a slow check is never verified, with or without a baseline; a failing one without a baseline reads as the tests that could not run", () => {
    expect(testCapability(reading, unitRunOfRow(row("slow"), evidenceOf, "t", { stored: true, baselineRef: "k", tests: 3, failing: 0 }))).toMatchObject({ state: "missing" });
    expect(testCapability(reading, unitRunOfRow(row("failed"), evidenceOf, "t"))).toMatchObject({ state: "missing" });
  });

  it("the profile builder itself refuses a Test with a count and no baseline reference, a reference and no count, or a run that is not a clean copy", () => {
    const base = { ok: true, evidence: evidenceOf } as const;
    expect(testCapability(reading, { cleanCopy: true, test: { ...base, tests: 0, minutes: 1, baselineRef: "k" } })).toMatchObject({ state: "missing" });
    expect(testCapability(reading, { cleanCopy: true, test: { ...base, tests: 4, minutes: 1, baselineRef: "" } })).toMatchObject({ state: "missing" });
    expect(testCapability(reading, { test: { ...base, tests: 0, minutes: 1, baselineRef: "" } })).toMatchObject({ state: "missing" });
    expect(testCapability(reading, { cleanCopy: false, test: { ...base, tests: 0, minutes: 1, baselineRef: "" } })).toMatchObject({ state: "missing" });
    expect(testCapability(reading, { cleanCopy: true, test: { ...base, tests: 0, minutes: 1, baselineRef: "" } })).toMatchObject({ state: "verified" });
  });
});

describe("the contract's own arithmetic", () => {
  it("rejects a summary whose total is not passed, failed and skipped, whose failing tests are not all listed or counted, or that lists a test twice", () => {
    expect(SetupTestSummarySchema.safeParse({ total: 3, passed: 1, failed: 1, skipped: 0, failedIds: ["a"] }).success).toBe(false);
    expect(SetupTestSummarySchema.safeParse({ total: 2, passed: 1, failed: 1, skipped: 0, failedIds: [] }).success).toBe(false);
    expect(SetupTestSummarySchema.safeParse({ total: 2, passed: 0, failed: 2, skipped: 0, failedIds: ["a", "a"] }).success).toBe(false);
    expect(SetupTestSummarySchema.safeParse({ total: 2, passed: 0, failed: 2, skipped: 0, failedIds: ["a\nb", "c"] }).success).toBe(false);
    expect(SetupTestSummarySchema.safeParse({ total: 2, passed: 0, failed: 2, skipped: 0, failedIds: ["c"], unlisted: 1 }).success).toBe(true);
    expect(SetupTestSummarySchema.safeParse({ total: 1, passed: 1, failed: 0, skipped: 0, failedIds: [], extra: 1 }).success).toBe(false);
  });
});

describe("the trust boundary is a list of callers", () => {
  const ROOT = join(import.meta.dirname, "..", "..", "packages");
  const sources = (directory: string): string[] => readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (name === "node_modules" || name === "dist") return [];
    return statSync(path).isDirectory() ? sources(path) : name.endsWith(".ts") && !name.endsWith(".d.ts") ? [path] : [];
  });
  const callersOf = (token: RegExp): string[] => sources(ROOT).filter((path) => token.test(readFileSync(path, "utf8"))).map((path) => relative(ROOT, path)).sort();

  it("only the nightly's record and the Get ready baseline mint a trusted baseline run", () => {
    expect(callersOf(/\bmintTrustedBaselineRun\(/u).filter((path) => !path.endsWith("baseline-cache.ts"))).toEqual(["broker/src/core/test-env/nightly.ts", "broker/src/core/test-env/setup-baseline.ts"]);
    expect(callersOf(/\brecordBaselineRow\(/u).filter((path) => !path.endsWith("baseline-cache.ts"))).toEqual(["broker/src/core/test-env/nightly.ts", "broker/src/core/test-env/setup-baseline.ts"]);
  });

  it("the only caller of recordSetupBaseline is the Get ready wiring, which only the setup-agent callback is given", () => {
    expect(callersOf(/\brecordSetupBaseline\(/u).filter((path) => !path.endsWith("setup-baseline.ts"))).toEqual(["broker/src/aws/environment-session-wiring.ts"]);
    expect(callersOf(/\bsessionBaseline\(/u).filter((path) => !path.endsWith("environment-session-wiring.ts"))).toEqual(["broker/src/aws/core-engine-root.ts"]);
    expect(callersOf(/deps\.baseline\??\.?\(|\.baseline\(run/u).filter((path) => path.includes("core/environment"))).toEqual(["broker/src/core/environment/session.ts"]);
  });

  it("the setup baseline item is written in one place", () => {
    expect(callersOf(/TEST_ENV_BASELINE_SETUP_LATEST/u)).toEqual(["broker/src/core/test-env/setup-baseline.ts"]);
  });
});
