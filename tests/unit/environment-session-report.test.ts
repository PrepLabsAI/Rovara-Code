// SESSION-2 (S2-3), the broker side of the end of a run. What a person relies on:
//  - the run's read says how many repositories are ready in one sentence, and, once the run has ended, what each proved and what to do next, in fixed words;
//  - the session itself gets ONE line at the end (so the session screen, Slack and Home say the same thing without reading the run), made only from the fixed headline table;
//  - what the run FOUND for every task's prompt (rules, knowledge, tool servers) is shown as found and is never saved by the run;
//  - a stranger's lines cannot ride in: the worker's places are checked, and only the run's own repositories count.
import { describe, expect, it } from "vitest";
import { RUN_MESSAGE_WORDS } from "@agentx/contracts";
import { SESSION_HEADLINES, SESSION_ASK_WORDS, SESSION_FIX_WORDS } from "@preplabsai/rovara-code-api";
// The repository that needs a token adds the clause that says tasks can start (PACKAGE-KEY-WIRING).
const WAITING_1_OF_2 = `${SESSION_HEADLINES.some(1, 2)} ${SESSION_HEADLINES.needsToken(1)}`;
const WAITING_0_OF_2 = `${SESSION_HEADLINES.some(0, 2)} ${SESSION_HEADLINES.needsToken(1)}`;
import { readEnvironmentSession, startEnvironmentSession } from "../../packages/broker/src/core/environment/session.js";
import { recordEnvironmentRunEnd } from "../../packages/broker/src/core/environment/session-end.js";
import { recordLocations } from "../../packages/broker/src/core/environment/session-locations.js";
import { createTaskSessionItems, developerIdOf, readSessionEvents, taskSessionId } from "../../packages/broker/src/core/sessions/index.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { COMMIT_API, COMMIT_WEB, NOW, ORG, PROJECT, REQUEST, report, world, type World } from "../support/environment-session-world.js";

/** A run with a session, where `api` was proved and `web` needs a token. */
async function endedRun(w: World) {
  const run = (await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST })).started;
  const sessionId = taskSessionId(run.taskId);
  await w.store.put({ item: { ...(await w.store.get(taskKey(run.taskId)))!, sessionId } });
  await w.store.transact(createTaskSessionItems({
    orgId: ORG, sessionId, taskId: run.taskId, project: PROJECT, agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: "Get shop ready", owner: testOwnerPrincipal({ companyId: ORG }), origin: "app",
    payer: { kind: "member", developerId: developerIdOf(testOwnerPrincipal({ companyId: ORG })) } as never, now: new Date(NOW).toISOString(),
  } as never));
  await w.record(run.taskId, report("api", COMMIT_API));
  await w.record(run.taskId, report("web", COMMIT_WEB, { outcome: "needs_you", reason: "needs_token", verified: false, asks: [{ kind: "token", name: "NPM_TOKEN" }] }));
  return { run, sessionId };
}
const end = async (w: World, taskId: string, status: "SUCCEEDED" | "CANCELLED" = "SUCCEEDED") => {
  const task = (await w.store.get(taskKey(taskId))) as unknown as TaskRecord;
  return recordEnvironmentRunEnd({ store: w.store, now: () => new Date(NOW) }, task, { kind: "task", workflowMode: "SETUP_AGENT" }, { status, result: { environmentRunSummary: { stop: "done" } }, error: undefined }, new Date(NOW).toISOString());
};
const lines = async (w: World, sessionId: string) => (await readSessionEvents(w.store, ORG, sessionId as never)).events.filter((event) => event.type === "status").map((event) => event.text);

describe("what the run's read says", () => {
  it("counts repositories while the run goes, with no report yet", async () => {
    const w = await world();
    const { run } = await endedRun(w);
    const view = await readEnvironmentSession(w.deps, PROJECT, run.taskId);
    expect(view.status).toBe("running");
    expect(view.summary).toMatchObject({ ready: 1, needsYou: 1, total: 2, headline: WAITING_1_OF_2 });
    expect(view.report).toBeUndefined();
  });

  it("gives a report once the run has ended: the headline, what each repository proved, and what to do about the one that needs a person", async () => {
    const w = await world();
    const { run } = await endedRun(w);
    await w.end(run.taskId, "stopped");
    const view = await readEnvironmentSession(w.deps, PROJECT, run.taskId);
    expect(view.report?.headline).toBe(WAITING_1_OF_2);
    expect(view.report?.validation.map((entry) => [entry.repo, entry.install, entry.cleanCopy])).toEqual([["api", "passed", "checked"], ["web", "not_checked", "not_checked"]]);
    expect(view.report?.actionRequired).toEqual([{ repo: "api", fix: "save", words: SESSION_FIX_WORDS.save }, { repo: "web", fix: "ask", words: SESSION_ASK_WORDS.token }]);
  });

  it("counts a repository kept from an earlier run as ready in this run's headline", async () => {
    const w = await world();
    const { run } = await endedRun(w);
    await w.end(run.taskId, "stopped");
    const next = (await startEnvironmentSession(w.deps, PROJECT, { requestId: "7f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e11", continueOf: run.taskId })).started;
    await w.record(next.taskId, report("web", COMMIT_WEB));
    await w.end(next.taskId, "done");
    expect((await readEnvironmentSession(w.deps, PROJECT)).summary?.headline).toBe(SESSION_HEADLINES.all(2));
  });
});

describe("the one line at the end of the run", () => {
  it("is written once, in the session, from the fixed headline table, and a repeat of the end writes nothing more", async () => {
    const w = await world();
    const { run, sessionId } = await endedRun(w);
    expect(await end(w, run.taskId)).toBe(true);
    expect(await lines(w, sessionId)).toEqual([WAITING_1_OF_2]);
    await end(w, run.taskId);
    expect(await lines(w, sessionId)).toEqual([WAITING_1_OF_2]);
  });

  it("says the same thing for a run that was stopped, and never carries a worker's, a repository's or a model's words", async () => {
    const w = await world();
    const { run, sessionId } = await endedRun(w);
    const task = (await w.store.get(taskKey(run.taskId)))!;
    await w.store.put({ item: { ...task, setupAgentStop: { by: "p1", at: new Date(NOW).toISOString() } } });
    await w.record(run.taskId, report("api", COMMIT_API)).catch(() => undefined);
    expect(await end(w, run.taskId, "CANCELLED")).toBe(true);
    const said = await lines(w, sessionId);
    expect(said).toHaveLength(1);
    expect([WAITING_1_OF_2, SESSION_HEADLINES.all(2), SESSION_HEADLINES.some(0, 2), WAITING_0_OF_2]).toContain(said[0]);
    expect(RUN_MESSAGE_WORDS.unusedLine).not.toBe(said[0]);
  });
});

describe("what the run found for every task's prompt", () => {
  const found = [
    { repo: "api", kind: "rule", path: "CLAUDE.md" }, { repo: "api", kind: "skill", path: ".claude/skills" }, { repo: "web", kind: "mcp_server", name: "browser" },
    { repo: "elsewhere", kind: "rule", path: "RULES.md" },
  ];

  it("shows what the run found, only for the run's own repositories, as found and not saved: nothing is written to the project or its Environment", async () => {
    const w = await world();
    const { run } = await endedRun(w);
    expect(await recordLocations({ store: w.store, now: () => NOW }, w.scope(run.taskId), { kind: "locations", items: found })).toEqual({ stored: true });
    const view = await readEnvironmentSession(w.deps, PROJECT, run.taskId);
    expect(view.promptLocations.map((place) => [place.repo, place.kind, place.path ?? place.name])).toEqual([["api", "rule", "CLAUDE.md"], ["api", "skill", ".claude/skills"], ["web", "mcp_server", "browser"]]);
    const all: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    do {
      const page = await (w.store as unknown as { scanPage(request: { limit: number; cursor?: string }): Promise<{ items: Array<Record<string, unknown>>; cursor?: string }> }).scanPage({ limit: 1000, ...(cursor === undefined ? {} : { cursor }) });
      all.push(...page.items);
      cursor = page.cursor;
    } while (cursor !== undefined);
    expect(all.filter((item) => (typeof item["sk"] === "string" && item["sk"].startsWith("ENV#")) || (typeof item["entityType"] === "string" && /knowledge|mcp/iu.test(item["entityType"]))).map((item) => item["sk"])).toEqual([]);
  });

  it("keeps the first report, refuses a place that is not plain or a tool server with no name, and reads nothing for a run that sent none", async () => {
    const w = await world();
    const { run } = await endedRun(w);
    const token = `gh${"p"}_${"0123456789abcdef".repeat(2)}0123`;
    expect(await recordLocations({ store: w.store, now: () => NOW }, w.scope(run.taskId), { kind: "locations", items: [{ repo: "api", kind: "rule", path: token }] })).toEqual({ stored: false });
    expect(await recordLocations({ store: w.store, now: () => NOW }, w.scope(run.taskId), { kind: "locations", items: [{ repo: "api", kind: "mcp_server" }, { repo: "api", kind: "rule", path: "RULES.md" }] })).toEqual({ stored: true });
    expect(await recordLocations({ store: w.store, now: () => NOW }, w.scope(run.taskId), { kind: "locations", items: [{ repo: "web", kind: "rule", path: "OTHER.md" }] })).toEqual({ stored: false });
    expect((await readEnvironmentSession(w.deps, PROJECT, run.taskId)).promptLocations).toMatchObject([{ repo: "api", kind: "rule", path: "RULES.md" }]);
    const none = await world();
    const started = (await startEnvironmentSession(none.deps, PROJECT, { requestId: REQUEST })).started;
    expect((await readEnvironmentSession(none.deps, PROJECT, started.taskId)).promptLocations).toEqual([]);
  });
});
