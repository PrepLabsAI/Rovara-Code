// PACKAGE-KEY-WIRING round 2 through the real route and the real task flow:
//   M1  Skip for now is KEPT (a reload serves it), the repository is served as `pending: package token` on the run's read AND on the Environment read, and a later run whose row no longer waits clears it.
//   M2  Try again for ONE repository (`only`) runs only that repository: every other repository of the earlier run is kept as its row stands, whatever its state; Continue (no `only`) still runs every unfinished one.
import { describe, expect, it } from "vitest";
import { routeHostedEnvironmentSession, type HostedSessionInput } from "../../packages/broker/src/core-host/environment-session-routes.js";
import { createSessionStartExtras } from "../../packages/broker/src/core-host/app/session-start.js";
import { environmentRoute } from "../../packages/broker/src/aws/environment-routes.js";
import { recordRepoResult } from "../../packages/broker/src/core/environment/session.js";
import { recordRunImage } from "../../packages/broker/src/core/environment/session-carry.js";
import { environmentRepoRowKey } from "../../packages/broker/src/core/setup-agent/keys.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { COMPANY, createHarness, definition, newRequestId, type Harness } from "../support/task-flow-harness.js";

interface RepoJson { repo: string; readiness: { key: string }; pending: Array<{ skipped: boolean; [key: string]: unknown }>; carriedFrom?: string }
interface Json { taskId: string; repos: RepoJson[]; carried: Array<{ repo: string }>; [key: string]: unknown }
const BASE = "/v1/dev/projects/payments/environment/session";
const HEADS: Record<string, string> = { demo: "a".repeat(40), other: "b".repeat(40), third: "c".repeat(40) };
const IMAGE = `registry.test/worker@sha256:${"3".repeat(64)}`;
const GH = "npm.pkg.github.com";

async function world() {
  const h = createHarness();
  const repositories = ["other", "third"].map((name) => ({ name, url: `https://examplehost/example/${name}.git`, path: `repo/${name}`, defaultBranch: "main", credentialRef: "host-app" }));
  await h.registerProject({ ...definition, repositories: [...definition.repositories, ...repositories] });
  h.deps.startExtras = createSessionStartExtras(COMPANY);
  return h;
}
function call(h: Harness, access: "manage" | "view", method: string, path: string, body?: unknown) {
  const input: HostedSessionInput = {
    request: { method, path, headers: {}, body: body === undefined ? undefined : JSON.stringify(body) } as never, path: path.split("?")[0]!, principal: h.owner.principal, companyId: COMPANY, flow: h.deps,
    wiring: { standing: async () => (access === "manage" ? { access, basis: "project-admin" as const } : { access }), displayName: async () => "Pat" } as never,
    session: {
      image: () => IMAGE,
      repositories: async () => ({ names: Object.keys(HEADS), handles: Object.entries(HEADS).map(([name, head]) => ({ name, defaultBranch: "main", repository: { url: `https://examplehost/example/${name}.git` }, scope: { orgId: COMPANY }, host: { baseBranchHead: async () => head } })) }),
    } as never,
    audit: h.deps.audit, now: () => h.clock.now,
  };
  return routeHostedEnvironmentSession(input).then((response) => ({ status: response.statusCode, body: JSON.parse(response.body) as Json }));
}
const rowOf = (repo: string, extra: Record<string, unknown> = {}) => ({ kind: "repo_result", repo, commit: HEADS[repo]!, startedFrom: "scan", outcome: "ok", install: [{ text: "npm ci" }], checks: [], verified: true, asks: [], aiCents: 0, notes: [], ...extra });
const waitingRow = (repo: string) => rowOf(repo, { outcome: "needs_you", reason: "needs_token", verified: false, install: [], asks: [{ kind: "token", host: GH, scopes: ["@acme"], detail: "missing", why: "x" }] });
const failedRow = (repo: string) => rowOf(repo, { outcome: "failed", reason: "install_failed", verified: false });
const endRun = async (h: Harness, taskId: string) => {
  const task = (await h.store.get(taskKey(taskId)))!;
  await h.store.put({ item: { ...task, closedAt: new Date(h.clock.now).toISOString(), environmentRunEnd: { status: "done", at: new Date(h.clock.now).toISOString() } } });
};
const scope = (taskId: string) => ({ orgId: COMPANY, project: "payments", taskId });
const environmentRead = async (h: Harness) => (await environmentRoute({ method: "GET", store: h.store, audit: h.deps.audit, now: () => h.clock.now, orgId: COMPANY, project: "payments", repositories: [{ name: "demo", url: "https://examplehost/example/demo.git", path: "repo/demo" }, { name: "other", url: "https://examplehost/example/other.git", path: "repo/other" }, { name: "third", url: "https://examplehost/example/third.git", path: "repo/third" }], personId: "p", maySave: async () => true })) as { repos: Array<{ repo: string; pending?: Array<{ skipped: boolean; words: string }> }> };

/** A finished first run: demo waits for a token, other failed, third is ready. */
async function firstRun(h: Harness) {
  const first = await call(h, "manage", "POST", BASE, { requestId: newRequestId() });
  expect(first.status).toBe(202);
  const store = h.store;
  await recordRunImage({ store }, scope(first.body.taskId), { kind: "image", image: IMAGE });
  for (const row of [waitingRow("demo"), failedRow("other"), rowOf("third")]) await recordRepoResult({ store, now: () => h.clock.now }, scope(first.body.taskId), row);
  await endRun(h, first.body.taskId);
  return first.body.taskId;
}

describe("Skip for now is kept, and the repository is served as pending", () => {
  it("serves `pending: package token` from the needs_token row on the run's read and the Environment read; a skip survives a reload; taking it back and a later row clear it", async () => {
    const h = await world();
    const taskId = await firstRun(h);
    const read = await call(h, "view", "GET", BASE);
    const demo = read.body.repos.find((repo) => repo.repo === "demo");
    expect(demo?.pending).toEqual([{ kind: "package_token", host: GH, scopes: ["@acme"], detail: "missing", skipped: false, words: "Pending: package token (GitHub Packages)" }]);
    expect(read.body.repos.find((repo) => repo.repo === "other")?.pending).toEqual([]);
    expect((await environmentRead(h)).repos.map((repo) => [repo.repo, repo.pending?.[0]?.words])).toEqual([["demo", "Pending: package token (GitHub Packages)"], ["other", undefined], ["third", undefined]]);

    expect((await call(h, "manage", "POST", `${BASE}/skip`, { repo: "demo", skipped: true })).body).toEqual({ repo: "demo", skipped: true });
    // A reload (a fresh read) shows the skip, on both reads.
    expect((await call(h, "view", "GET", BASE)).body.repos[0]!.pending[0]!.skipped).toBe(true);
    expect((await environmentRead(h)).repos[0]!.pending?.[0]).toMatchObject({ skipped: true, words: "Pending: package token (GitHub Packages)" });
    // Taking it back reopens the ask.
    await call(h, "manage", "POST", `${BASE}/skip`, { repo: "demo", skipped: false });
    expect((await environmentRead(h)).repos[0]!.pending?.[0]?.skipped).toBe(false);
    await call(h, "manage", "POST", `${BASE}/skip`, { repo: "demo", skipped: true });

    // A token is stored and Try again runs ONLY demo; its new row is ready, so nothing is pending and the skip is gone with the old row.
    const again = await call(h, "manage", "POST", BASE, { requestId: newRequestId(), continueOf: taskId, repos: ["demo"], only: true });
    expect(again.status).toBe(202);
    await recordRepoResult({ store: h.store, now: () => h.clock.now }, scope(again.body.taskId), rowOf("demo"));
    expect((await environmentRead(h)).repos.flatMap((repo) => repo.pending ?? [])).toEqual([]);
    expect((await call(h, "view", "GET", BASE)).body.repos.every((repo) => repo.pending.length === 0)).toBe(true);
  });

  it("a skipped repository stays skipped when ANOTHER repository's Try again carries its row to the new run", async () => {
    const h = await world();
    const taskId = await firstRun(h);
    await call(h, "manage", "POST", `${BASE}/skip`, { repo: "demo", skipped: true });
    const again = await call(h, "manage", "POST", BASE, { requestId: newRequestId(), continueOf: taskId, repos: ["other"], only: true });
    expect(again.status).toBe(202);
    const demo = (await call(h, "view", "GET", BASE)).body.repos.find((repo) => repo.repo === "demo");
    expect(demo).toMatchObject({ carriedFrom: taskId, pending: [{ skipped: true }] });
    expect((await environmentRead(h)).repos[0]!.pending?.[0]?.skipped).toBe(true);
  });

  it("a run whose row waits for a token AGAIN asks again: the earlier skip was about the earlier row", async () => {
    const h = await world();
    const taskId = await firstRun(h);
    await call(h, "manage", "POST", `${BASE}/skip`, { repo: "demo", skipped: true });
    const again = await call(h, "manage", "POST", BASE, { requestId: newRequestId(), continueOf: taskId, repos: ["demo"], only: true });
    await recordRepoResult({ store: h.store, now: () => h.clock.now }, scope(again.body.taskId), waitingRow("demo"));
    expect((await environmentRead(h)).repos[0]!.pending?.[0]?.skipped).toBe(false);
  });

  it("only the people who may press Continue can skip, only a repository the current run says waits, and only with the strict body", async () => {
    const h = await world();
    await firstRun(h);
    expect((await call(h, "view", "POST", `${BASE}/skip`, { repo: "demo", skipped: true })).status).toBe(403);
    expect((await call(h, "manage", "POST", `${BASE}/skip`, { repo: "other", skipped: true })).status).toBe(400);
    expect((await call(h, "manage", "POST", `${BASE}/skip`, { repo: "demo", skipped: true, extra: 1 })).status).toBe(400);
    expect((await call(h, "manage", "POST", `${BASE}/skip`, { repo: "demo" })).status).toBe(400);
    expect((await call(h, "view", "GET", BASE)).body.repos[0]!.pending[0]!.skipped).toBe(false);
  });
});

describe("Try again re-runs ONLY the named repository", () => {
  it("`only` runs just that repository and keeps the others as their rows stand (a failed one and a ready one included); Continue without `only` still runs every unfinished one", async () => {
    const h = await world();
    const taskId = await firstRun(h);
    const only = await call(h, "manage", "POST", BASE, { requestId: newRequestId(), continueOf: taskId, repos: ["demo"], only: true });
    expect(only.status).toBe(202);
    expect([only.body.repos.map((repo) => repo.repo), only.body.carried.map((repo) => repo.repo).sort()]).toEqual([["demo"], ["other", "third"]]);
    const task = (await h.store.get(taskKey(only.body.taskId)))!;
    expect((task["environmentRun"] as { repos: Array<{ repo: string }> }).repos.map((entry) => entry.repo)).toEqual(["demo"]);
    // The failed repository is carried AS IT IS (its failed row, copied), not run again.
    expect((await h.store.get(environmentRepoRowKey(scope(only.body.taskId), "other")))?.["row"]).toMatchObject({ outcome: "failed", reason: "install_failed", carriedFrom: taskId });
    expect((await h.store.get(environmentRepoRowKey(scope(only.body.taskId), "third")))?.["row"]).toMatchObject({ outcome: "ok", verified: true, carriedFrom: taskId });
    await recordRepoResult({ store: h.store, now: () => h.clock.now }, scope(only.body.taskId), rowOf("demo"));
    await endRun(h, only.body.taskId);
    const view = await call(h, "view", "GET", BASE);
    expect(view.body.repos.map((repo) => [repo.repo, repo.readiness.key]).sort()).toEqual([["demo", "ready"], ["other", "failed"], ["third", "ready"]]);

    // The same earlier run, Continue as before: the failed AND the waiting repository both run.
    const h2 = await world();
    const task2 = await firstRun(h2);
    const plain = await call(h2, "manage", "POST", BASE, { requestId: newRequestId(), continueOf: task2 });
    expect(plain.body.repos.map((repo) => repo.repo).sort()).toEqual(["demo", "other"]);
    expect(plain.body.carried.map((repo) => repo.repo)).toEqual(["third"]);
    // "these first" (repos without `only`) is unchanged: the named one runs, and so does every other unfinished one.
    const h3 = await world();
    const task3 = await firstRun(h3);
    const first = await call(h3, "manage", "POST", BASE, { requestId: newRequestId(), continueOf: task3, repos: ["third"] });
    expect(first.body.repos.map((repo) => repo.repo).sort()).toEqual(["demo", "other", "third"]);
  });

  it("`only` needs `continueOf` and `repos` and names repositories of the project", async () => {
    const h = await world();
    const taskId = await firstRun(h);
    expect((await call(h, "manage", "POST", BASE, { requestId: newRequestId(), only: true })).status).toBe(400);
    expect((await call(h, "manage", "POST", BASE, { requestId: newRequestId(), continueOf: taskId, only: true })).status).toBe(400);
    expect((await call(h, "manage", "POST", BASE, { requestId: newRequestId(), continueOf: taskId, repos: ["nope"], only: true })).status).toBe(400);
    expect((await call(h, "manage", "POST", BASE, { requestId: newRequestId(), continueOf: taskId, repos: ["demo"], only: false })).status).toBe(400);
  });
});
