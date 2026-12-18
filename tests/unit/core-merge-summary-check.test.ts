// TE-B4: the tracking pass keeps one "Rovara" Check per head (O48). Driven through the real tracking pass over the in-memory store and the fake host, and once through the real GitHub client
// over the fake GitHub HTTP API (token, lookup, create, update, refusal).
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EMPTY_PROOF, ROVARA_CHECK_STALE_MS, SUPERSEDED_CHECK_TITLE, rovaraCheckOf, type ProofSummary, type RovaraCheckInput } from "../../packages/contracts/src/index.js";
import {
  SUMMARY_CHECK_PERMISSION_RETRY_MS, taskRecordKey, summaryCheckKey, syncSummaryCheck, trackPullRequest, type MergeTrackingDependencies, type SummaryCheckSource, type SummaryCheckVerdictInput,
} from "../../packages/broker/src/core/merge/index.js";
import { githubCodeHost } from "../../packages/broker/src/plugins/code-host/github/index.js";
import { GitHubAppCredentialProvider, rovaraCheckBody } from "../../packages/broker/src/plugins/code-host/github/client.js";
import { GitHubFixtureApi } from "../support/ports/github-fixture-api.js";
import { ORG, TASK_ID, mergeWorld } from "../support/merge-world.js";
import { PROVEN_6_OF_6, headStanding, standing } from "../support/rovara-check-proof.js";

const source = (over: Partial<SummaryCheckSource> = {}): SummaryCheckSource => ({ enabled: () => true, personName: async () => "Priya", detailsUrl: () => "https://rovara.example.test/tasks/1", ...over });
/** Batch A L1: the pass's facts of the standing (the card's own readers, in the host): a fully proven task whose pull requests read ready. */
const PROVEN_SUMMARY: ProofSummary = { ...EMPTY_PROOF, level: "proven", requirements: [{ id: "1", text: "It works", status: "proven", state: "proven", provenBy: "test", evidence: [{ kind: "check", label: "unit test", link: "" }] }], checks: [] };
const provenFacts: NonNullable<MergeTrackingDependencies["standingFacts"]> = async () => ({ proof: { kind: "summary", summary: PROVEN_SUMMARY }, pullRequestsReady: true, growthOwed: false, noCi: false });
type ProofSource = (input: SummaryCheckVerdictInput) => Promise<Extract<RovaraCheckInput["proof"], { kind: "standing" }>>;
/** A source that says the full suite after the draft failed: the one way the Check is a failure now. */
const FAILED_SUITE = (): SummaryCheckSource => source({ facts: async () => ({ fullSuite: "failed" }) });

async function world(options: { draft?: boolean; check?: SummaryCheckSource | undefined } = {}) {
  const w = await mergeWorld();
  const pr = w.prs[0]!;
  if (options.draft === true) pr.model.getChangeRequest(String(pr.number)).draft = true;
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const tracking: MergeTrackingDependencies = {
    ...w.tracking, standingFacts: provenFacts, ...(options.check === undefined ? {} : { summaryCheck: options.check }),
    log: (event, fields) => { logs.push({ event, fields }); },
  };
  const checks = () => pr.model.summaryChecks;
  const latest = () => checks()[checks().length - 1];
  return { w, pr, tracking, checks, latest, logs };
}

// Owner 2026-12-14: the colour is the merge standing of the proof (the card's and the door's), computed once by the pass and stored (Batch A L1); the Check is its projection.
describe("the colour through the pass is the merge standing", () => {
  /** The Check written for the standing the pass computed: a proof source that is absent or throws is no standing (unread). */
  async function written(proofStanding: ProofSource | undefined, over: { ci?: "passing" | "none" | "failing"; ready?: boolean; check?: Partial<SummaryCheckSource> } = {}) {
    const w = await mergeWorld();
    const pr = w.prs[0]!;
    const task = await w.task();
    const host = (await w.host.repository("web", 1, "app", ORG))!.codeHost;
    const input = { task, repositoryId: pr.repositoryId, number: pr.number, headSha: pr.head };
    const proof = proofStanding === undefined ? undefined : await proofStanding(input).catch(() => undefined);
    const facts = over.check?.facts === undefined ? undefined : await over.check.facts(input).catch((): { problem?: "rovara_problem"; fullSuite?: undefined } => ({ problem: "rovara_problem" }));
    const result = await syncSummaryCheck({ store: w.store, now: () => 5, source: { enabled: () => true, ...over.check } }, {
      task: { ...task, orgId: ORG }, pullRequest: pr, codeHost: host, repositoryUrl: "https://github.com/acme/app", scope: { orgId: ORG },
      status: { headRevision: pr.head, draft: false, state: "open" },
      standing: proof === undefined ? undefined : headStanding(proof, { ci: over.ci ?? "passing", judged: over.ready ?? true, ...(facts?.fullSuite === undefined ? {} : { fullSuite: facts.fullSuite }), ...(facts?.problem === undefined ? {} : { problem: facts.problem }) }),
    });
    expect(result).toBe("written");
    expect((await w.store.get(summaryCheckKey(ORG, TASK_ID, pr.repositoryId, pr.number)))?.["writtenAtMs"]).toBe(5);
    return pr.model.summaryChecks[pr.model.summaryChecks.length - 1]!.payload;
  }
  it("proven on a repository with no CI: success, and says so", async () => {
    expect(await written(async () => PROVEN_6_OF_6, { ci: "none" })).toMatchObject({ status: "completed", conclusion: "success", title: "Proven 6 of 6 by Rovara's checks; no CI on this repository" });
  });
  it("proven with CI passing: success", async () => {
    expect(await written(async () => PROVEN_6_OF_6)).toMatchObject({ conclusion: "success", title: "Proven 6 of 6 by Rovara's checks" });
  });
  it("2 of 6 proven with CI passing: neutral", async () => {
    expect(await written(async () => standing("partly", { total: 6, proven: 2 }))).toMatchObject({ status: "completed", conclusion: "neutral", title: "Review needed: 2 of 6 proven" });
  });
  it("detail-only: success", async () => {
    expect(await written(async () => standing("proven", { total: 5, proven: 5, detailsNotProven: 1 }))).toMatchObject({ conclusion: "success" });
  });
  it("a test review still pending: in progress, never a finished result (W9)", async () => {
    expect(await written(async () => standing("checking", { total: 6, proven: 3 }))).toMatchObject({ status: "in_progress", title: "Rovara is still checking the tests" });
  });
  it("a failed full suite is failure, whatever the proof says", async () => {
    expect(await written(async () => PROVEN_6_OF_6, { check: { facts: async () => ({ fullSuite: "failed" }) } })).toMatchObject({ conclusion: "failure" });
  });
  it("a proven head whose CI is failing is never green", async () => {
    expect((await written(async () => PROVEN_6_OF_6, { ci: "failing" })).conclusion).toBe("neutral");
  });
  it("owner decision 3: no proof source and a source that throws are no standing: a head with no Check yet says Rovara is checking (in progress), never a finished 'has not finished reading the proof'", async () => {
    for (const proofStanding of [undefined, async () => { throw new Error("boom"); }] as const) {
      expect(await written(proofStanding)).toMatchObject({ status: "in_progress" });
    }
  });
  it("a head Rovara is still working on is in progress", async () => {
    const payload = await written(async () => PROVEN_6_OF_6, { ready: false });
    expect(payload.status).toBe("in_progress");
  });
});

describe("the conclusion through the pass", () => {
  it("Rovara's own failure Check is not read as the customer's CI (no fix loop, CI stays passing)", async () => {
    const { tracking, latest, w, pr } = await world({ draft: true, check: FAILED_SUITE() });
    await trackPullRequest(tracking, TASK_ID);
    expect(latest()?.payload.conclusion).toBe("failure");
    expect(pr.model.checksOf(pr.head).some((check) => check.name === "Rovara" && check.conclusion === "failure")).toBe(true);
    await trackPullRequest(tracking, TASK_ID);
    expect(await w.trackingOf(pr)).toMatchObject({ ci: "passing", failingChecks: [] });
    expect((await w.task()).workflow.stage).toBe("WAIT_FOR_MERGE");
  });
  it("a head Rovara is still working on (not waiting for the merge) is in progress, never success, though the pull request was ready before", async () => {
    const { tracking, latest, w } = await world({ check: source() });
    await trackPullRequest(tracking, TASK_ID);
    expect(latest()?.payload.conclusion).toBe("success");
    await w.setWorkflow({ state: "RUNNING" });
    await w.store.delete({ key: summaryCheckKey(ORG, TASK_ID, "app", 1) });
    await trackPullRequest(tracking, TASK_ID);
    expect(latest()?.payload.status).toBe("in_progress");
  });
  it("a source whose facts read throws: neutral (a Rovara problem), never failure", async () => {
    const { tracking, latest } = await world({ draft: true, check: source({ facts: async () => { throw new Error("boom"); } }) });
    await trackPullRequest(tracking, TASK_ID);
    expect(latest()?.payload).toMatchObject({ status: "completed", conclusion: "neutral" });
  });
  it("the gate switched off while a run is in progress: that run is finished as neutral, once", async () => {
    let on = true;
    const { tracking, latest, pr } = await world({ check: source({ enabled: () => on, facts: async () => ({ fullSuite: "pending" }) }) });
    await trackPullRequest(tracking, TASK_ID);
    expect(latest()?.payload.status).toBe("in_progress");
    on = false;
    await trackPullRequest(tracking, TASK_ID);
    expect(latest()?.payload).toMatchObject({ status: "completed", conclusion: "neutral" });
    const writes = pr.model.summaryCheckWrites;
    await trackPullRequest(tracking, TASK_ID);
    expect(pr.model.summaryCheckWrites).toBe(writes);
  });
  it("a head a person pushed: neutral, Rovara's checks did not run on it", async () => {
    const { tracking, latest, pr } = await world({ check: source() });
    pr.model.commit(pr.model.getChangeRequest(String(pr.number)).sourceBranch, { "src/b.ts": "export const b = 2;\n" });
    await trackPullRequest(tracking, TASK_ID);
    expect(latest()?.payload).toMatchObject({ status: "completed", conclusion: "neutral" });
    expect(latest()?.payload.title).toContain("did not run");
  });
  it("in progress for longer than the stale limit: the next pass makes it neutral", async () => {
    const { tracking, latest, w } = await world({ check: source({ facts: async () => ({ fullSuite: "pending" }) }) });
    await trackPullRequest(tracking, TASK_ID);
    expect(latest()?.payload.status).toBe("in_progress");
    w.now.value += ROVARA_CHECK_STALE_MS + 1;
    await trackPullRequest(tracking, TASK_ID);
    expect(latest()?.payload).toMatchObject({ status: "completed", conclusion: "neutral" });
  });
});

describe("writes: idempotent, one run per head, bounded", () => {
  it("no Check permission: recorded, not asked again within the hour, asked again after", async () => {
    const { tracking, w, pr, logs } = await world({ check: source() });
    pr.model.summaryCheckPermission = false;
    await trackPullRequest(tracking, TASK_ID);
    await trackPullRequest(tracking, TASK_ID);
    expect(pr.model.summaryCheckWrites).toBe(0);
    expect(logs.filter((entry) => entry.event === "summary_check.no_permission")).toHaveLength(1);
    pr.model.summaryCheckPermission = true;
    w.now.value += SUMMARY_CHECK_PERMISSION_RETRY_MS + 1;
    await trackPullRequest(tracking, TASK_ID);
    expect(pr.model.summaryCheckWrites).toBe(1);
  });
  it("a host failure never fails the pass, and is logged with a fixed name only", async () => {
    const { tracking, w, pr, logs } = await world({ check: source() });
    const host = (await w.host.repository("web", 1, "app", ORG))!.codeHost;
    const failing = Object.create(host, { upsertSummaryCheck: { value: async () => { throw new Error("secret ghs_abcdefabcdefabcdefabcdefabcdefabcdef"); } } }) as typeof host;
    await trackPullRequest({ ...tracking, repository: async () => ({ url: "https://github.com/acme/app", codeHost: failing }) }, TASK_ID);
    expect(await w.trackingOf(pr)).toMatchObject({ ci: "passing" });
    const failed = logs.find((entry) => entry.event === "summary_check.failed");
    expect(failed).toBeDefined();
    expect(JSON.stringify(failed)).not.toContain("ghs_");
  });
  it("a Details address that is not https is left out", async () => {
    const { tracking, latest } = await world({ check: source({ detailsUrl: () => "javascript:alert(1)" }) });
    await trackPullRequest(tracking, TASK_ID);
    expect(latest()?.detailsUrl).toBeUndefined();
  });
  it("a host with no Check source writes nothing (its own Check could not be told apart from CI)", async () => {
    const { tracking, w, checks } = await world({ check: source() });
    const host = (await w.host.repository("web", 1, "app", ORG))!.codeHost;
    const blind = Object.create(host, { summaryCheckSource: { value: async () => undefined } }) as typeof host;
    await trackPullRequest({ ...tracking, repository: async () => ({ url: "https://github.com/acme/app", codeHost: blind }) }, TASK_ID);
    expect(checks()).toEqual([]);
  });
  it("a closed pull request is not written", async () => {
    const { tracking, w, pr } = await world();
    const host = (await w.host.repository("web", 1, "app", ORG))!.codeHost;
    const result = await syncSummaryCheck({ store: w.store, now: () => w.now.value, source: source() }, {
      task: { ...(await w.task()), orgId: ORG }, pullRequest: pr, codeHost: host, repositoryUrl: "https://github.com/acme/app", scope: { orgId: ORG },
      status: { headRevision: pr.head, draft: false, state: "closed" }, standing: headStanding(PROVEN_6_OF_6),
    });
    expect(result).toBe("off");
    expect(pr.model.summaryCheckWrites).toBe(0);
    void tracking;
  });
});

describe("Rovara stops following the task", () => {
  it("a Check still in progress is finished as neutral, once", async () => {
    const { tracking, latest, w, pr } = await world({ check: source({ facts: async () => ({ fullSuite: "pending" }) }) });
    await trackPullRequest(tracking, TASK_ID);
    expect(latest()?.payload.status).toBe("in_progress");
    const { change } = await import("../../packages/contracts/src/index.js");
    await w.store.update({ key: taskRecordKey(TASK_ID), ops: [change.set(["closedAt"], new Date(w.now.value).toISOString())] });
    expect(await trackPullRequest(tracking, TASK_ID)).toBe("gone");
    expect(latest()?.payload).toMatchObject({ status: "completed", conclusion: "neutral" });
    expect(latest()?.payload.title).toContain("stopped following");
    const writes = pr.model.summaryCheckWrites;
    await trackPullRequest(tracking, TASK_ID);
    expect(pr.model.summaryCheckWrites).toBe(writes);
  });
});

// A new commit on a pull request: the old head's run is finished as neutral, once; the new head still gets its own run (E2E-C r16c7 issue 2: nine old heads stayed "in progress" for good).
describe("a newer commit replaces the old head's run", () => {
  const CHECKING = () => headStanding(standing("checking", { total: 6, proven: 3 }), { ci: "passing", judged: true });
  /** One pass of the Check for a head: the host's Check writes are recorded (the run, the head, the words); `failFor` makes the write to one run throw. */
  async function pass(options: { gate?: () => boolean; failFor?: string } = {}) {
    const w = await mergeWorld();
    const pr = w.prs[0]!;
    const task = await w.task();
    const real = (await w.host.repository("web", 1, "app", ORG))!.codeHost;
    const posts: Array<{ runId: string | undefined; headRevision: string; title: string; conclusion: string | undefined }> = [];
    const host = Object.create(real, {
      upsertSummaryCheck: {
        value: async (...args: Parameters<NonNullable<typeof real.upsertSummaryCheck>>) => {
          const post = args[1];
          if (options.failFor !== undefined && post.runId === options.failFor) throw new Error("GitHub said no ghs_abcdefabcdefabcdefabcdefabcdefabcdef");
          posts.push({ runId: post.runId, headRevision: post.headRevision, title: post.payload.title, conclusion: post.payload.conclusion });
          return real.upsertSummaryCheck!(...args);
        },
      },
    }) as typeof real;
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const sync = (head: string, over: Partial<Parameters<typeof syncSummaryCheck>[1]> = {}) => syncSummaryCheck(
      { store: w.store, now: () => w.now.value, source: source({ enabled: options.gate ?? (() => true) }), log: (event, fields) => { logs.push({ event, fields }); } },
      { task: { ...task, orgId: ORG }, pullRequest: pr, codeHost: host, repositoryUrl: "https://github.com/acme/app", scope: { orgId: ORG }, status: { headRevision: head, draft: false, state: "open" }, standing: CHECKING(), ...over },
    );
    // The pull request's head, then two commits pushed to its branch (heads the fake host knows; the pass is told which one it reads).
    const heads = [pr.head];
    for (const n of [1, 2]) heads.push(pr.model.commit(pr.model.getChangeRequest(String(pr.number)).sourceBranch, { "src/c.ts": `export const c = ${String(n)};\n` }));
    const record = async () => await w.store.get(summaryCheckKey(ORG, TASK_ID, pr.repositoryId, pr.number));
    return { w, pr, posts, logs, sync, heads, checks: () => pr.model.summaryChecks, record };
  }

  it("a new head finishes the old run as neutral, and the new head still gets its own run", async () => {
    const { sync, checks, logs, heads: HEADS } = await pass();
    expect(await sync(HEADS[0]!)).toBe("written");
    const first = checks()[0]!;
    expect(first.payload.status).toBe("in_progress");
    expect(await sync(HEADS[1]!)).toBe("written");
    expect(checks()).toHaveLength(2);
    expect(checks()[0]).toMatchObject({ runId: first.runId, revision: HEADS[0], payload: { status: "completed", conclusion: "neutral", title: SUPERSEDED_CHECK_TITLE } });
    expect(checks()[1]).toMatchObject({ revision: HEADS[1], payload: { status: "in_progress" } });
    expect(checks()[1]!.runId).not.toBe(first.runId);
    expect(logs.filter((entry) => entry.event === "summary_check.superseded")).toHaveLength(1);
  });

  it("the old run is finished once: later passes, and a third head, never write to it again", async () => {
    const { sync, checks, posts, heads: HEADS } = await pass();
    await sync(HEADS[0]!);
    const first = checks()[0]!;
    await sync(HEADS[1]!);
    await sync(HEADS[1]!);
    await sync(HEADS[1]!);
    expect(posts.filter((post) => post.runId === first.runId)).toHaveLength(1);
    const second = checks()[1]!;
    await sync(HEADS[2]!);
    expect(posts.filter((post) => post.runId === first.runId)).toHaveLength(1);
    expect(posts.filter((post) => post.runId === second.runId && post.title === SUPERSEDED_CHECK_TITLE)).toHaveLength(1);
    expect(checks()).toHaveLength(3);
    expect(checks().filter((entry) => entry.payload.status === "in_progress")).toHaveLength(1);
  });

  it("a pass that comes again with the old head's record still in progress does not finish it twice: the finish is recorded before the record is replaced", async () => {
    const { sync, record, posts, checks, heads: HEADS } = await pass();
    await sync(HEADS[0]!);
    const first = checks()[0]!;
    await sync(HEADS[1]!);
    // The state a crash between the two writes leaves: the old head's record, already finished.
    expect((await record())?.["headSha"]).toBe(HEADS[1]);
    await sync(HEADS[1]!, { standing: undefined });
    expect(posts.filter((post) => post.runId === first.runId)).toHaveLength(1);
  });

  it("a finish that fails is logged with a fixed name and never fails the pass: the new head still gets its run", async () => {
    const { sync, checks, logs, heads: HEADS } = await pass({ failFor: "rovara-1" });
    await sync(HEADS[0]!);
    expect(checks()[0]!.runId).toBe("rovara-1");
    expect(await sync(HEADS[1]!)).toBe("written");
    const failed = logs.find((entry) => entry.event === "summary_check.supersede_failed");
    expect(failed).toBeDefined();
    expect(JSON.stringify(failed)).not.toContain("ghs_");
    expect(checks()).toHaveLength(2);
    expect(checks()[1]).toMatchObject({ revision: HEADS[1], payload: { status: "in_progress" } });
  });

  it("a run that already ended is left as it is (only an open run is finished)", async () => {
    const { sync, checks, posts, heads: HEADS } = await pass();
    expect(await sync(HEADS[0]!, { standing: headStanding(PROVEN_6_OF_6) })).toBe("written");
    expect(checks()[0]!.payload).toMatchObject({ status: "completed", conclusion: "success" });
    await sync(HEADS[1]!);
    expect(posts.some((post) => post.title === SUPERSEDED_CHECK_TITLE)).toBe(false);
    expect(checks()[0]!.payload).toMatchObject({ status: "completed", conclusion: "success" });
    expect(checks()).toHaveLength(2);
  });

  it("with the gate switched off the old open run is still finished, once, and nothing is written for the new head", async () => {
    let on = true;
    const { sync, checks, posts, heads: HEADS } = await pass({ gate: () => on });
    await sync(HEADS[0]!);
    on = false;
    expect(await sync(HEADS[1]!)).toBe("off");
    await sync(HEADS[1]!);
    expect(checks()).toHaveLength(1);
    expect(checks()[0]!.payload).toMatchObject({ status: "completed", conclusion: "neutral", title: SUPERSEDED_CHECK_TITLE });
    expect(posts.filter((post) => post.conclusion === "neutral")).toHaveLength(1);
  });

  it("through the real tracking pass: a pushed commit finishes the old run, the pull request still waits for its merge (it is no merge decision)", async () => {
    const { tracking, checks, w, pr } = await world({ check: source({ facts: async () => ({ fullSuite: "pending" }) }) });
    await trackPullRequest(tracking, TASK_ID);
    const first = checks()[0]!;
    expect(first.payload.status).toBe("in_progress");
    const head = pr.model.commit(pr.model.getChangeRequest(String(pr.number)).sourceBranch, { "src/c.ts": "export const c = 3;\n" });
    await trackPullRequest(tracking, TASK_ID);
    expect(checks()).toHaveLength(2);
    expect(checks()[0]!.payload).toMatchObject({ status: "completed", conclusion: "neutral", title: SUPERSEDED_CHECK_TITLE });
    expect(checks()[1]).toMatchObject({ revision: head });
    // Neither the finished old run nor Rovara's own new one is read as the customer's CI (the new head has no CI result yet: pending, not failing).
    expect(await w.trackingOf(pr)).toMatchObject({ ci: "pending", failingChecks: [] });
    expect((await w.task()).workflow.stage).toBe("WAIT_FOR_MERGE");
  });

  it("the superseded words: neutral, whatever else the input says, with no section of the old head's proof", () => {
    const payload = rovaraCheckOf({ proof: { kind: "not_judged" }, ci: "failing", ciMode: "their_ci_fix", fullSuite: "failed", problem: "rovara_problem", firstSeenAtMs: 0, nowMs: 1, superseded: true });
    expect(payload).toMatchObject({ status: "completed", conclusion: "neutral", title: SUPERSEDED_CHECK_TITLE });
    expect(payload.text).not.toContain("Your CI");
  });
});

describe("through the real GitHub client over the fake GitHub API", () => {
  async function githubWorld(options: { deny?: boolean } = {}) {
    let api: GitHubFixtureApi | undefined;
    const w = await mergeWorld({
      codeHost: (model) => {
        api = new GitHubFixtureApi(model);
        if (options.deny === true) api.deniedPermissions.add("checks:write");
        const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
        const client = new GitHubAppCredentialProvider({
          credentialRef: "github", appId: "5002502", getPrivateKey: async () => privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          fetchImplementation: api.fetch, now: () => Date.parse("2026-11-09T10:00:00.000Z"), requireInstallationBound: async () => undefined,
        });
        return githubCodeHost(client, { credentialRef: "github" });
      },
    });
    const pr = w.prs[0]!;
    pr.model.getChangeRequest(String(pr.number)).draft = true;
    return { w, pr, api: () => api!, tracking: (suite: "failed" | "not_needed") => ({ ...w.tracking, standingFacts: provenFacts, summaryCheck: source({ facts: async () => ({ fullSuite: suite }) }) }) };
  }
  it("creates the run with a checks-write-only token, updates the same run, and never reads it as CI", async () => {
    const { w, pr, api, tracking } = await githubWorld();
    await trackPullRequest(tracking("failed"), TASK_ID);
    expect(api().checkRuns).toHaveLength(1);
    expect(api().checkRuns[0]).toMatchObject({ name: "Rovara", head_sha: pr.head, status: "completed", conclusion: "failure", details_url: "https://rovara.example.test/tasks/1" });
    const writers = api().tokens.filter((token) => token.permissions["checks"] === "write");
    expect(writers.length).toBeGreaterThan(0);
    expect(writers.every((token) => Object.keys(token.permissions).join() === "checks")).toBe(true);
    await trackPullRequest(tracking("not_needed"), TASK_ID);
    expect(api().checkRuns).toHaveLength(1);
    expect(api().checkRuns[0]).toMatchObject({ conclusion: "success" });
    expect(pr.model.getChangeRequest(String(pr.number)).draft).toBe(false);
    expect(await w.trackingOf(pr)).toMatchObject({ ci: "passing" });
  });
  it("a lost record does not make a second run: the App's own run on the head is found and updated", async () => {
    const { w, pr, api, tracking } = await githubWorld();
    await trackPullRequest(tracking("failed"), TASK_ID);
    await w.store.delete({ key: summaryCheckKey(ORG, TASK_ID, pr.repositoryId, pr.number) });
    await trackPullRequest(tracking("not_needed"), TASK_ID);
    expect(api().checkRuns).toHaveLength(1);
    expect(api().checkRuns[0]!.conclusion).toBe("success");
  });
  it("an installation without the Check permission: nothing written, the pass goes on", async () => {
    const { w, pr, api, tracking } = await githubWorld({ deny: true });
    await trackPullRequest(tracking("not_needed"), TASK_ID);
    expect(api().checkRuns).toEqual([]);
    expect(pr.model.getChangeRequest(String(pr.number)).draft).toBe(false);
    expect(typeof (await w.store.get(summaryCheckKey(ORG, TASK_ID, pr.repositoryId, pr.number)))?.["noPermissionAtMs"]).toBe("number");
  });
  it("another app's 'Rovara' check is still the customer's CI", async () => {
    const { w, pr, tracking } = await githubWorld();
    pr.model.setChecks(pr.head, [{ name: "Rovara", state: "completed", conclusion: "failure", required: false, url: "", source: "123" }]);
    await trackPullRequest(tracking("not_needed"), TASK_ID);
    expect(await w.trackingOf(pr)).toMatchObject({ ci: "failing" });
  });
});

describe("the Check Run request body", () => {
  const payload = { status: "completed" as const, conclusion: "success" as const, title: "Ready", summary: "Ready", text: "Ready" };
  const head = "a".repeat(40);
  it("a completed run carries its conclusion and time; an in-progress one neither", () => {
    expect(rovaraCheckBody({ headSha: head, payload }, 0)).toMatchObject({ name: "Rovara", head_sha: head, status: "completed", conclusion: "success", completed_at: "1970-01-01T00:00:00.000Z" });
    const running = rovaraCheckBody({ headSha: head, payload: { status: "in_progress", title: "x", summary: "x", text: "x" } }, 0);
    expect(running).not.toHaveProperty("conclusion");
    expect(running).not.toHaveProperty("completed_at");
  });
  it.each([
    ["a short head", { headSha: "abc", payload }],
    ["a run id that is not a number", { headSha: head, runId: "1/../2", payload }],
    ["an unknown status", { headSha: head, payload: { ...payload, status: "queued" } }],
    ["an unknown conclusion", { headSha: head, payload: { ...payload, conclusion: "action_required" } }],
    ["completed with no conclusion", { headSha: head, payload: { status: "completed", title: "x", summary: "x", text: "x" } }],
    ["in progress with a conclusion", { headSha: head, payload: { ...payload, status: "in_progress" } }],
    ["text past 65,535", { headSha: head, payload: { ...payload, text: "x".repeat(65_536) } }],
    ["an empty title", { headSha: head, payload: { ...payload, title: "" } }],
    ["a details address that is not https", { headSha: head, payload, detailsUrl: "http://rovara.example.test" }],
  ])("refuses %s with fixed words", (_label, input) => {
    expect(() => rovaraCheckBody(input as never, 0)).toThrow(/^CONFIG_INVALID: the check run/u);
  });
});
