// Batch C (C5): the one-minute pass that starts Get ready for the projects a create made, through the REAL start route and the REAL task flow (the open-workspace limits and the person's line included). The rule this holds:
// every project ends with a run (started, or waiting in the person's line), a row that is still to be started, or a logged refusal, and never with nothing; and no project is ever started twice.
import { describe, expect, it } from "vitest";
import { queuedRunKey } from "../../packages/broker/src/core/environment/queued-run.js";
import { setupAgentKey } from "../../packages/broker/src/core/environment/keys.js";
import { listPendingStarts, recordPendingStarts } from "../../packages/broker/src/core/environment/pending-start.js";
import { queuedSetupStarterOf, routeHostedEnvironmentSession } from "../../packages/broker/src/core-host/environment-session-routes.js";
import { createGetReadyStarts } from "../../packages/broker/src/core-host/get-ready-starts.js";
import { createSessionStartExtras } from "../../packages/broker/src/core-host/app/session-start.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { startIdempotencyKey, taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { COMPANY, createHarness, definition, type Harness } from "../support/task-flow-harness.js";

const HEADS: Record<string, string> = { demo: "a".repeat(40) };
const names = (count: number) => Array.from({ length: count }, (_, index) => `proj-${String(index + 1).padStart(2, "0")}`);

async function world(count: number, limits: { member: number; organization: number }) {
  const h = createHarness({ limits, audit: "recording" });
  for (const name of names(count)) await h.registerProject({ ...definition, name, repositories: [definition.repositories[0]!] });
  h.deps.startExtras = createSessionStartExtras(COMPANY);
  const standing = async () => ({ access: "manage" as const, basis: "project-admin" as const });
  h.deps.queuedSetupStart = queuedSetupStarterOf({ companyId: COMPANY, flow: h.deps, wiring: { standing }, audit: h.deps.audit, now: () => h.clock.now });
  const log: Array<Record<string, unknown>> = [];
  const session = { image: () => undefined, repositories: async () => ({ names: Object.keys(HEADS), handles: Object.entries(HEADS).map(([name, head]) => ({ name, defaultBranch: "main", repository: { url: `https://examplehost/example/${name}.git` }, scope: { orgId: COMPANY }, host: { baseBranchHead: async () => head } })) as never }) };
  const wiring = { standing, modelAccessConfigured: () => true, displayName: async () => "Pat" } as never;
  const starts = createGetReadyStarts({
    companyId: COMPANY, flow: h.deps, wiring, session, audit: h.deps.audit, now: () => h.clock.now, log: (entry) => { log.push(entry); },
    principalOf: async (personId) => (personId === h.owner.principal.personId ? h.owner.principal : undefined),
  });
  await recordPendingStarts(h.store, { orgId: COMPANY, personId: h.owner.principal.personId, projects: names(count), nowMs: h.clock.now });
  return { h, starts, log, session, wiring };
}

/** Where each project stands: a run that started, a run waiting in the person's line, a row still to be started, or nothing. */
async function standing(h: Harness, count: number) {
  const pending = new Set((await listPendingStarts(h.store, COMPANY)).map((row) => row.project));
  const out: Record<string, "started" | "queued" | "pending" | "nothing"> = {};
  for (const project of names(count)) {
    const taskId = (await h.store.get(setupAgentKey(COMPANY, project)))?.["taskId"];
    const queued = await h.store.get(queuedRunKey(COMPANY, project));
    const marks = [typeof taskId === "string" ? "started" : undefined, queued === undefined ? undefined : "queued", pending.has(project) ? "pending" : undefined].filter((mark) => mark !== undefined);
    out[project] = marks.length === 1 ? marks[0]! as "started" | "queued" | "pending" : marks.length === 0 ? "nothing" : (`${marks.join("+")}` as never);
  }
  return out;
}

describe("a pass over the rows a create made, through the real start and line", () => {
  it.each([15, 40])("%i projects at a limit of 3 open workspaces: every project is started, queued or still a row, none is ever 'nothing' or two of them, and places given back carry the rest through", async (count) => {
    const { h, starts } = await world(count, { member: 3, organization: 100 });
    let guard = 0;
    for (;;) {
      await starts.pass({ budgetMs: 600_000 });
      const where = await standing(h, count);
      expect(Object.values(where).filter((place) => place !== "started" && place !== "queued" && place !== "pending")).toEqual([]);
      const rows = Object.values(where);
      if (guard === 0) {
        // The first pass: three places started, the person's line holds five, the rest wait as rows (the line is full for them).
        expect(rows.filter((place) => place === "started")).toHaveLength(3);
        expect(rows.filter((place) => place === "queued")).toHaveLength(5);
        expect(rows.filter((place) => place === "pending")).toHaveLength(count - 8);
      }
      if (rows.every((place) => place !== "pending") && rows.every((place) => place !== "queued")) break;
      // The people give places back: the runs that started are closed, the line starts the next ones, the rows go on.
      for (const project of names(count)) {
        const taskId = (await h.store.get(setupAgentKey(COMPANY, project)))?.["taskId"];
        if (typeof taskId === "string") { const task = await readTask(h.deps, taskId); if (task !== undefined && task.closedAt === undefined) await h.flow.close(h.owner, taskId); }
      }
      h.clock.advance(60);
      guard += 1;
      expect(guard).toBeLessThan(count * 2);
    }
    expect(Object.values(await standing(h, count)).every((place) => place === "started")).toBe(true);
    expect(await listPendingStarts(h.store, COMPANY)).toEqual([]);
  });

  it("a start that worked but whose answer was lost (a timeout) is the first one's duplicate when the pass makes it again: one run, the row gone", async () => {
    const { h, starts, session, wiring } = await world(3, { member: 10, organization: 100 });
    const [row] = await listPendingStarts(h.store, COMPANY);
    const path = `/v1/dev/projects/${row!.project}/environment/session`;
    const first = await routeHostedEnvironmentSession({ request: { method: "POST", path, headers: {}, body: JSON.stringify({ requestId: row!.requestId }) }, path, principal: h.owner.principal, companyId: COMPANY, flow: h.deps, wiring, session, audit: h.deps.audit, now: () => h.clock.now });
    expect(first.statusCode).toBe(202);
    const report = await starts.pass({ budgetMs: 600_000 });
    expect(report).toMatchObject({ found: 3, started: 3, gone: 0 });
    expect(await listPendingStarts(h.store, COMPANY)).toEqual([]);
    const taskOf = async (project: string) => (await h.store.get(setupAgentKey(COMPANY, project)))?.["taskId"];
    expect((JSON.parse(first.body) as { taskId: string }).taskId).toBe(await taskOf(row!.project));
    const again = await starts.pass({ budgetMs: 600_000 });
    expect(again).toMatchObject({ found: 0 });
  });

  it("a repeat whose idempotency record (the person's own, no company in its key) names another company's run never answers with that run", async () => {
    const { h, session, wiring } = await world(1, { member: 10, organization: 100 });
    const [row] = await listPendingStarts(h.store, COMPANY);
    const foreign = "task_foreign_company_run";
    await h.store.put({ item: { ...startIdempotencyKey(h.owner.principal.personId, row!.requestId), entityType: "IDEMPOTENCY", taskId: foreign, payloadHash: "x" } });
    await h.store.put({ item: { ...taskKey(foreign), entityType: "DEVTASK", taskId: foreign, companyId: "org_another_company", project: row!.project, sessionId: "sess_foreign", environmentRun: { repos: [{ repo: "demo", startedFrom: "none" }] } } });
    const path = `/v1/dev/projects/${row!.project}/environment/session`;
    const answer = await routeHostedEnvironmentSession({ request: { method: "POST", path, headers: {}, body: JSON.stringify({ requestId: row!.requestId }) }, path, principal: h.owner.principal, companyId: COMPANY, flow: h.deps, wiring, session, audit: h.deps.audit, now: () => h.clock.now });
    expect(answer.statusCode).not.toBe(200);
    expect(answer.body).not.toContain(foreign);
    expect(answer.body).not.toContain("sess_foreign");
  });

  it("a person who is no longer a member starts nothing, and the row is dropped with its reason", async () => {
    const { h, log } = await world(2, { member: 10, organization: 100 });
    const gone = createGetReadyStarts({
      companyId: COMPANY, flow: h.deps, wiring: { standing: async () => ({ access: "manage" as const, basis: "project-admin" as const }), modelAccessConfigured: () => true }, session: {} as never, audit: h.deps.audit, now: () => h.clock.now,
      log: (entry) => { log.push(entry); }, principalOf: async () => undefined,
    });
    expect(await gone.pass({ budgetMs: 600_000 })).toMatchObject({ found: 2, started: 0, gone: 2 });
    expect(await listPendingStarts(h.store, COMPANY)).toEqual([]);
    expect(log.filter((entry) => entry["reason"] === "not_a_member")).toHaveLength(2);
    expect(Object.values(await standing(h, 2))).toEqual(["nothing", "nothing"]);
  });
});
