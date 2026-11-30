// SESSION-2 (S2-1), the broker side of Continue and of starting from what is saved. What a person relies on:
//  - after a Stop or a budget stop, Continue keeps the repositories that were PROVED (same commit, same saved setup, same machine image) and runs only the rest, without spending anything on the kept ones;
//  - a kept repository is never run again by mistake, and the worker can never overwrite it;
//  - a repository with a saved setup starts from it (the saved lines run first), and a line a person saved never reads "added by Rovara";
//  - every row says which saved revision it was made against and whether it differs, so a Save over a setup that moved is refused, not guessed;
//  - what a person typed with the press is cleaned and framed, and never comes from a program.
import { describe, expect, it } from "vitest";
import { environmentRunFeatures } from "@agentx/contracts";
import { EnvironmentSessionStartRequestSchema, continueFor, todosOf } from "@preplabsai/rovara-code-api";
import { readEnvironmentSession, startEnvironmentSession, startLinesFor, cleanNote } from "../../packages/broker/src/core/environment/session.js";
import { CARRY_MAX_BYTES, planCarry, recordRunImage } from "../../packages/broker/src/core/environment/session-carry.js";
import { environmentRepoRowKey } from "../../packages/broker/src/core/environment/keys.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { COMMIT_API, COMMIT_WEB, PROJECT, REQUEST, REQUEST_2, REQUEST_3, SENDER, WORKER_IMAGE, report, world, type World } from "../support/environment-session-world.js";

const IMAGE_B = `registry.test/worker@sha256:${"2".repeat(64)}`;

/** A first run in which `api` was proved and the run was stopped before `web` finished. */
async function stoppedAfterApi(w: World, apiRow: Record<string, unknown> = {}) {
  const first = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
  await w.record(first.taskId, report("api", COMMIT_API, apiRow));
  await w.end(first.taskId, "stopped");
  return first.taskId;
}
const taskOf = async (w: World, taskId: string) => (await w.store.get(taskKey(taskId)))?.["environmentRun"] as { repos: Array<{ repo: string; startedFrom: string; base?: { revision: number }; draftFrom?: string }>; carried?: Array<{ repo: string; from: string }>; note?: { text: string; sender: string }; earlierAiCents?: number };

describe("Continue after a stop", () => {
  it("keeps the repository that was proved, runs the rest, and shows both with where the kept one came from", async () => {
    const w = await world();
    const first = await stoppedAfterApi(w);
    const cont = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: first });
    expect(cont.status).toBe(202);
    expect(cont.started.repos).toEqual([{ repo: "web", startedFrom: "scan" }]);
    expect(cont.started.carried).toEqual([{ repo: "api" }]);
    const view = await readEnvironmentSession(w.deps, PROJECT);
    expect(view.repos.map((repo) => [repo.repo, repo.readiness.key, repo.carriedFrom])).toEqual([["api", "ready", first], ["web", "getting_ready", undefined]]);
    expect(view.todos.map((todo) => [todo.id, todo.state]).filter(([id]) => String(id).endsWith(":api") || String(id).startsWith("kept"))).toEqual([["kept:api", "done"]]);
    expect(view.todos.find((todo) => todo.id === "install:web")?.state).toBe("doing");
    // The worker is never given the kept repository.
    expect((await taskOf(w, cont.started.taskId)).repos.map((repo) => repo.repo)).toEqual(["web"]);
  });

  it("never lets the worker overwrite or confirm a kept repository", async () => {
    const w = await world();
    const cont = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: await stoppedAfterApi(w) })).started;
    await expect(w.record(cont.taskId, report("api", COMMIT_API, { outcome: "failed", verified: false }))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    const kept = (await readEnvironmentSession(w.deps, PROJECT)).repos[0]!;
    expect([kept.repo, kept.readiness.key, kept.outcome, typeof kept.carriedFrom]).toEqual(["api", "ready", "ok", "string"]);
  });

  it("keeps the first run as the source through a second Continue", async () => {
    const w = await world();
    const first = await stoppedAfterApi(w);
    const second = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: first })).started;
    await w.end(second.taskId, "stopped");
    const third = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_3, continueOf: second.taskId })).started;
    expect((await taskOf(w, third.taskId)).carried).toEqual([{ repo: "api", commit: COMMIT_API, from: first }]);
  });

  it.each([
    ["its head moved", async (w: World) => { w.heads.set("api", "c".repeat(40)); }],
    ["a person saved a setup after the earlier run", async (w: World) => { await w.save("api", 0, ["npm ci"]); }],
    ["the machine image changed", async (w: World) => { w.image.value = IMAGE_B; }],
  ])("runs the repository again when %s", async (_why, change) => {
    const w = await world();
    const first = await stoppedAfterApi(w);
    await change(w);
    const cont = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: first });
    expect(cont.started.repos.map((repo) => repo.repo)).toEqual(["api", "web"]);
    expect(cont.started.carried).toBeUndefined();
  });

  it.each([
    ["it ended with limits", { outcome: "limits", reason: "slow" }],
    ["it needed a person", { outcome: "needs_you", reason: "needs_token", asks: [{ kind: "token", name: "NPM_TOKEN" }] }],
    ["it failed", { outcome: "failed", reason: "install_failed", verified: false }],
    ["it was not proved on a clean copy", { verified: false }],
  ])("runs the repository again when %s", async (_why, row) => {
    const w = await world();
    const first = await stoppedAfterApi(w, row);
    const cont = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: first });
    expect(cont.started.repos.map((repo) => repo.repo)).toEqual(["api", "web"]);
  });

  it("runs it again when the machine that proved it ran on another image than workers use now (a warm machine from before a release)", async () => {
    const w = await world({ machine: IMAGE_B });
    const first = await stoppedAfterApi(w);
    expect((await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: first })).started.repos.map((repo) => repo.repo)).toEqual(["api", "web"]);
  });

  it("keeps nothing when nobody can say what image workers use now, or the proof never said what machine it ran on (an install that cannot name its image must not call an old proof Ready)", async () => {
    const unknownNow = await world({ image: undefined, machine: IMAGE_B });
    const firstA = await stoppedAfterApi(unknownNow);
    expect((await startEnvironmentSession(unknownNow.deps, PROJECT, { requestId: REQUEST_2, continueOf: firstA })).started.carried).toBeUndefined();
    const unknownMachine = await world({ machine: undefined });
    const firstB = await stoppedAfterApi(unknownMachine);
    expect((await startEnvironmentSession(unknownMachine.deps, PROJECT, { requestId: REQUEST_2, continueOf: firstB })).started.carried).toBeUndefined();
    const neither = await world({ image: undefined, machine: undefined });
    const firstC = await stoppedAfterApi(neither);
    expect((await startEnvironmentSession(neither.deps, PROJECT, { requestId: REQUEST_2, continueOf: firstC })).started.carried).toBeUndefined();
  });

  it("takes the row's image from what the worker said about its machine, once, and only a plain image name", async () => {
    const w = await world({ machine: undefined });
    const run = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    const say = (image: unknown) => recordRunImage({ store: w.store }, w.scope(run.taskId), { kind: "image", image });
    expect(await say("not a plain image name")).toEqual({ stored: false });
    expect(await say(WORKER_IMAGE)).toEqual({ stored: true });
    await say(IMAGE_B);
    await w.record(run.taskId, report("api", COMMIT_API));
    const row = (await w.store.get(environmentRepoRowKey(w.scope(run.taskId), "api")))?.["row"] as { image?: string };
    expect(row.image).toBe(WORKER_IMAGE);
  });

  it("keeps it when nothing changed, on the same machine image", async () => {
    const w = await world();
    const cont = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: await stoppedAfterApi(w) });
    expect(cont.started.carried).toEqual([{ repo: "api" }]);
  });

  it("runs the repositories the person names even when they could be kept; a name the project does not have is refused", async () => {
    const w = await world();
    const first = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    await w.record(first.taskId, report("api", COMMIT_API));
    await w.record(first.taskId, report("web", COMMIT_WEB));
    await w.end(first.taskId, "done");
    await expect(startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_3, continueOf: first.taskId, repos: ["nope"] })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    const cont = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: first.taskId, repos: ["api"] });
    expect(cont.started.repos.map((repo) => repo.repo)).toEqual(["api"]);
    expect(cont.started.carried).toEqual([{ repo: "web" }]);
  });
});

describe("Continue is only for the project's last, ended run", () => {
  it("is refused while a run goes, for a run that is not the last one, and for a task that is no run; a repeat of the request id answers the same run", async () => {
    const w = await world();
    const first = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    await expect(startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: first.taskId })).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
    await w.record(first.taskId, report("api", COMMIT_API));
    await w.end(first.taskId, "stopped");
    const second = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: first.taskId })).started;
    const again = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: first.taskId });
    expect([again.status, again.started.taskId]).toEqual([200, second.taskId]);
    await w.end(second.taskId, "stopped");
    await expect(startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_3, continueOf: first.taskId })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_3, continueOf: "nothing-like-it" })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });

  it("has nothing to continue when every repository is already ready", async () => {
    const w = await world();
    const first = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    await w.record(first.taskId, report("api", COMMIT_API));
    await w.record(first.taskId, report("web", COMMIT_WEB));
    await w.end(first.taskId, "done");
    expect((await readEnvironmentSession(w.deps, PROJECT)).continue).toEqual({ available: false, repos: [] });
    await expect(startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: first.taskId })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });

  it("offers Continue for the repositories that are not ready, and only once the run has ended", async () => {
    const w = await world();
    const first = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    await w.record(first.taskId, report("api", COMMIT_API));
    expect((await readEnvironmentSession(w.deps, PROJECT)).continue.available).toBe(false);
    await w.end(first.taskId, "stopped");
    expect((await readEnvironmentSession(w.deps, PROJECT)).continue).toEqual({ available: true, repos: ["web"] });
  });

  it("is a start the older Code refuses: the request is strict about what it knows", () => {
    expect(EnvironmentSessionStartRequestSchema.safeParse({ requestId: REQUEST, continueOf: "abc" }).success).toBe(true);
    expect(EnvironmentSessionStartRequestSchema.safeParse({ requestId: REQUEST, someNewThing: 1 }).success).toBe(false);
    expect(EnvironmentSessionStartRequestSchema.safeParse({ requestId: REQUEST, continueOf: "../x" }).success).toBe(false);
  });
});

describe("what Continue costs", () => {
  it("shows what this press spent and what the earlier presses spent, and never counts a kept row twice", async () => {
    const w = await world();
    const first = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    await w.record(first.taskId, report("api", COMMIT_API, { aiCents: 40 }));
    await w.record(first.taskId, report("web", COMMIT_WEB, { outcome: "failed", verified: false, reason: "install_failed", aiCents: 70 }));
    await w.end(first.taskId, "done");
    const second = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: first.taskId })).started;
    expect((await readEnvironmentSession(w.deps, PROJECT)).cost).toEqual({ aiCents: 0, earlierAiCents: 110 });
    await w.record(second.taskId, report("web", COMMIT_WEB, { aiCents: 25 }));
    await w.end(second.taskId, "done");
    expect((await readEnvironmentSession(w.deps, PROJECT)).cost).toEqual({ aiCents: 25, earlierAiCents: 110 });
    // A repository that was kept still shows what it cost when it was made.
    expect((await readEnvironmentSession(w.deps, PROJECT)).repos[0]).toMatchObject({ repo: "api", aiCents: 40, carriedFrom: first.taskId });
  });
});

describe("how many rows a start keeps", () => {
  it("keeps at most what fits beside the start's own items; the rest run again, so nothing is lost for being large", () => {
    const rows = new Map<string, Record<string, unknown>>();
    const repositories = Array.from({ length: 32 }, (_, index) => ({ repo: `repo-${index}`, head: "a".repeat(40), revision: 0 }));
    for (const entry of repositories) rows.set(entry.repo, { outcome: "ok", verified: true, commit: entry.head, image: "img", install: ["x".repeat(300_000)] });
    const carried = planCarry({ repositories, earlier: { taskId: "t1", rows }, forced: new Set(), image: "img" });
    expect(carried.length).toBeGreaterThan(0);
    expect(JSON.stringify(carried.map((entry) => entry.row)).length).toBeLessThanOrEqual(CARRY_MAX_BYTES + carried.length * 4);
    expect(carried.length).toBeLessThan(32);
    const small = new Map([...rows].map(([repo, row]) => [repo, { ...row, install: ["npm ci"] }]));
    expect(planCarry({ repositories, earlier: { taskId: "t1", rows: small }, forced: new Set(), image: "img" }).length).toBeLessThanOrEqual(24);
  });

  it("counts the bytes a row takes, not its characters: rows of three-byte characters are cut by what they weigh", () => {
    const repositories = Array.from({ length: 4 }, (_, index) => ({ repo: `repo-${index}`, head: "a".repeat(40), revision: 0 }));
    const rows = new Map(repositories.map((entry) => [entry.repo, { outcome: "ok", verified: true, commit: entry.head, image: "img", install: ["€".repeat(200_000)] }]));
    // Four rows are 800,000 characters but 2.4 MB of UTF-8: only what fits in a megabyte of bytes is kept.
    expect(planCarry({ repositories, earlier: { taskId: "t1", rows }, forced: new Set(), image: "img" })).toHaveLength(1);
  });
});

describe("starting from the saved setup", () => {
  const SAVED_INSTALL = ["pnpm install --frozen-lockfile"];
  const SAVED_CHECKS: Array<[string, string]> = [["unit", "pnpm test"]];

  it("pins the saved revision, hands the worker the saved lines (never stored on the task), and runs nothing else first", async () => {
    const w = await world();
    const saved = await w.save("api", 0, SAVED_INSTALL, SAVED_CHECKS);
    const run = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    expect(run.repos).toEqual([{ repo: "api", startedFrom: "record" }, { repo: "web", startedFrom: "scan" }]);
    const task = await taskOf(w, run.taskId);
    expect(task.repos[0]).toMatchObject({ repo: "api", startedFrom: "record", base: { revision: saved.revision, digest: saved.digest } });
    expect(JSON.stringify(task)).not.toContain("pnpm");
    expect(await startLinesFor(w.deps, w.scope(run.taskId), "api")).toEqual({ state: "ok", install: [{ text: SAVED_INSTALL[0] }], checks: [{ id: "unit", label: "unit", text: "pnpm test" }] });
    expect((await startLinesFor(w.deps, w.scope(run.taskId), "web")).state).toBe("none");
    await expect(startLinesFor(w.deps, w.scope(run.taskId), "elsewhere")).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });

  it("uses the lines the run started with even when a person saves again while it runs", async () => {
    const w = await world();
    const saved = await w.save("api", 0, SAVED_INSTALL, SAVED_CHECKS);
    const run = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    await w.save("api", saved.revision, ["npm ci"]);
    expect((await startLinesFor(w.deps, w.scope(run.taskId), "api")).install).toEqual([{ text: SAVED_INSTALL[0] }]);
  });

  it("keeps a saved line's own source, says the repository still works when nothing differs, and names the revision the row was made against", async () => {
    const w = await world();
    const saved = await w.save("api", 0, SAVED_INSTALL, SAVED_CHECKS);
    const run = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    await w.record(run.taskId, report("api", COMMIT_API, { startedFrom: "record", install: [{ text: SAVED_INSTALL[0] }], checks: [{ id: "unit", label: "unit", text: "pnpm test" }] }));
    const row = (await readEnvironmentSession(w.deps, PROJECT)).repos[0]!;
    expect([row.startedFrom, row.change, row.baseRevision]).toEqual(["record", "same_as_saved", saved.revision]);
    expect((row.draft!.install as Array<{ source: { kind: string } }>)[0]!.source.kind).toBe("person");
    expect((row.draft!.checks as Array<{ source: { kind: string } }>)[0]!.source.kind).toBe("person");
  });

  it("marks a repository whose lines the AI changed as different from what is saved, and only the new line as the agent's", async () => {
    const w = await world();
    await w.save("api", 0, SAVED_INSTALL, SAVED_CHECKS);
    const run = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    await w.record(run.taskId, report("api", COMMIT_API, { startedFrom: "record", aiCents: 12, install: [{ text: SAVED_INSTALL[0] }, { text: "pnpm run codegen" }], checks: [{ id: "unit", label: "unit", text: "pnpm test" }] }));
    const row = (await readEnvironmentSession(w.deps, PROJECT)).repos[0]!;
    expect(row.change).toBe("differs_from_saved");
    expect((row.draft!.install as Array<{ text: string; source: { kind: string } }>).map((line) => [line.text, line.source.kind])).toEqual([[SAVED_INSTALL[0], "person"], ["pnpm run codegen", "agent"]]);
  });

  it("calls a repository with nothing saved new, and refuses a row that claims a start the run did not pin", async () => {
    const w = await world();
    const run = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    await w.record(run.taskId, report("api", COMMIT_API));
    const row = (await readEnvironmentSession(w.deps, PROJECT)).repos[0]!;
    expect([row.change, row.baseRevision]).toEqual(["new", undefined]);
    await expect(w.record(run.taskId, report("web", COMMIT_WEB, { startedFrom: "record" }))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(w.record(run.taskId, report("web", COMMIT_WEB, { startedFrom: "draft" }))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });

  it("starts from the earlier run's draft when it is newer than the saved setup, and from the saved setup when it is not", async () => {
    const w = await world();
    const first = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    await w.record(first.taskId, report("api", COMMIT_API, { outcome: "needs_you", reason: "needs_choice", verified: false, startedFrom: "none", install: [{ text: "npm ci" }, { text: "npm run special" }] }));
    await w.end(first.taskId, "stopped");
    const draft = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: first.taskId })).started;
    expect(draft.repos[0]).toEqual({ repo: "api", startedFrom: "draft" });
    expect(await startLinesFor(w.deps, w.scope(draft.taskId), "api")).toMatchObject({ state: "ok", install: [{ text: "npm ci" }, { text: "npm run special" }] });
    await w.end(draft.taskId, "stopped");
    // A person saves after that draft was made: the saved setup is newer, so it is where the next run starts.
    await w.save("api", 0, ["pnpm i"]);
    const record = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_3, continueOf: draft.taskId })).started;
    expect(record.repos[0]).toEqual({ repo: "api", startedFrom: "record" });
  });

  it("gives a line the scan found the scan's source even when the earlier draft held it as the agent's", async () => {
    const w = await world();
    const first = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    await w.record(first.taskId, report("api", COMMIT_API, { startedFrom: "none", outcome: "limits", verified: false, reason: "not_checked" }));
    expect(((await readEnvironmentSession(w.deps, PROJECT)).repos[0]!.draft!.install as Array<{ source: { kind: string } }>)[0]!.source.kind).toBe("agent");
    await w.end(first.taskId, "stopped");
    const second = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST_2, continueOf: first.taskId })).started;
    await w.record(second.taskId, report("api", COMMIT_API, { startedFrom: "draft" }));
    expect(((await readEnvironmentSession(w.deps, PROJECT)).repos[0]!.draft!.install as Array<{ source: { kind: string } }>)[0]!.source.kind).toBe("scan");
  });

  it("reads a row a newer release wrote with a start this one does not know, instead of losing the repository", async () => {
    const w = await world();
    const run = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
    await w.record(run.taskId, report("api", COMMIT_API));
    const key = environmentRepoRowKey(w.scope(run.taskId), "api");
    const item = (await w.store.get(key))!;
    await w.store.put({ item: { ...item, row: { ...(item["row"] as object), startedFrom: "a-start-from-the-future" } } });
    expect((await readEnvironmentSession(w.deps, PROJECT)).repos[0]).toMatchObject({ repo: "api", startedFrom: "none", readiness: { key: "ready" } });
  });
});

describe("what the person typed with the press", () => {
  const TOKEN = `gh${"p"}_${"0123456789abcdef".repeat(2)}0123`;

  it("is cleaned like a message to the agent, framed with the person's fixed label, and refused when nothing is left", async () => {
    const w = await world();
    const run = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST, note: `use pnpm \u0007here ${TOKEN}` })).started;
    const note = (await taskOf(w, run.taskId)).note!;
    expect(note.sender).toBe(SENDER);
    expect(note.text).not.toContain(TOKEN);
    expect(note.text).not.toContain("\u0007");
    expect(note.text).toContain("use pnpm");
    expect(cleanNote("\u0007\u0008  ")).toBe("");
    const other = await world();
    await expect(startEnvironmentSession(other.deps, PROJECT, { requestId: REQUEST, note: "\u0007" })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(startEnvironmentSession(other.deps, PROJECT, { requestId: REQUEST, note: "x".repeat(501) })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });

  it("needs a worker that reads it, as a Continue and a start from a saved setup do; a plain first run does not", () => {
    const base = { repos: [{ repo: "api", commit: "a", startedFrom: "scan" }] };
    expect(environmentRunFeatures(base)).toEqual(["task.environmentRun.v1"]);
    for (const needs of [{ ...base, note: { text: "x", sender: SENDER } }, { ...base, continueOf: "t" }, { repos: [{ repo: "api", commit: "a", startedFrom: "record" }] }, { repos: [{ repo: "api", commit: "a", startedFrom: "draft" }] }]) {
      expect(environmentRunFeatures(needs)).toEqual(["task.environmentRun.v1", "task.environmentRun.v2"]);
    }
  });
});

describe("the run's words", () => {
  it("lists a kept repository as kept, not as work the run did", () => {
    const todos = todosOf({ status: "running", repos: [{ repo: "api", hasRow: true, carried: true }, { repo: "web", hasRow: false }] });
    expect(todos.map((todo) => [todo.id, todo.state])).toEqual([["scan", "doing"], ["kept:api", "done"], ["install:web", "doing"], ["verify:web", "todo"], ["report", "todo"]]);
  });
  it("offers Continue only for a run that ended with something not ready", () => {
    const ready = { outcome: "ok", verified: true };
    expect(continueFor({ status: "running", repos: [{ repo: "api" }] })).toEqual({ available: false, repos: [] });
    expect(continueFor({ status: "done", repos: [{ repo: "api", row: ready }] })).toEqual({ available: false, repos: [] });
    expect(continueFor({ status: "stopped", repos: [{ repo: "api", row: ready }, { repo: "web" }, { repo: "docs", row: { outcome: "limits" } }] })).toEqual({ available: true, repos: ["web", "docs"] });
  });
});
