// Owner decision 8 (2026-12-15): Get ready QUEUES at the open-workspace limit like a task, instead of being refused. Through the real route and the real task flow: the press at the limit answers 202 with a clear place in line
// ("Queued (1st in line)..."), the run holds nothing while it waits, it starts by itself when a place is given back (oldest first, in the SAME line as the person's tasks, under the person's live standing), Stop takes it out of the
// line free, and a run that can no longer start is stopped with the reason in words. Never two Get ready runs waiting for one project.
import { describe, expect, it } from "vitest";
import { INSTALL_PAUSED_WORDS } from "@agentx/contracts";
import { queuedRunKey } from "../../packages/broker/src/core/environment/queued-run.js";
import { QUEUED_RUN_NEUTRAL_WORDS } from "../../packages/broker/src/core/environment/session.js";
import { setupAgentKey } from "../../packages/broker/src/core/environment/keys.js";
import { queuedSetupStarterOf, routeHostedEnvironmentSession, type HostedSessionInput } from "../../packages/broker/src/core-host/environment-session-routes.js";
import { createSessionStartExtras } from "../../packages/broker/src/core-host/app/session-start.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { listQueue } from "../../packages/broker/src/core/task-flow/task-queue-read.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { COMPANY, createHarness, definition, newRequestId, type Harness } from "../support/task-flow-harness.js";

interface Queued { position: number; words: string; reason?: string; holders: Array<{ taskId: string; title: string; needsPerson: boolean }> }
interface Body { taskId: string; status?: string; failure?: string; stop?: string; queued?: Queued; repos: Array<{ repo: string }>; error?: { code: string; message: string } }
const BASE = "/v1/dev/projects/payments/environment/session";
const HEADS: Record<string, string> = { demo: "a".repeat(40) };
type Access = "manage" | "view" | "none";

async function world(limits: { member: number; organization: number } = { member: 1, organization: 5 }, access: { now: Access | "unreadable" } = { now: "manage" }, admission?: NonNullable<Parameters<typeof createHarness>[0]>["admission"]) {
  const h = createHarness({ limits, audit: "recording", ...(admission === undefined ? {} : { admission }) });
  await h.registerProject({ ...definition, repositories: [definition.repositories[0]!] });
  h.deps.startExtras = createSessionStartExtras(COMPANY);
  const standing = async () => {
    if (access.now === "unreadable") throw new Error("membership read timed out");
    return access.now === "manage" ? { access: "manage" as const, basis: "project-admin" as const } : { access: access.now };
  };
  // The deployment's wiring of the line's later start of a queued Get ready run (core-engine-root.ts).
  h.deps.queuedSetupStart = queuedSetupStarterOf({ companyId: COMPANY, flow: h.deps, wiring: { standing }, audit: h.deps.audit, now: () => h.clock.now });
  return { h, access };
}
async function call(h: Harness, access: Access, method: string, path: string, body?: unknown, principal = h.owner.principal) {
  const input: HostedSessionInput = {
    request: { method, path, headers: {}, body: body === undefined ? undefined : JSON.stringify(body) } as never, path: path.split("?")[0]!, principal, companyId: COMPANY, flow: h.deps,
    wiring: { standing: async () => (access === "manage" ? { access, basis: "project-admin" as const } : { access }), displayName: async () => "Pat" } as never,
    session: { image: () => undefined, repositories: async () => ({ names: Object.keys(HEADS), handles: Object.entries(HEADS).map(([name, head]) => ({ name, defaultBranch: "main", repository: { url: `https://examplehost/example/${name}.git` }, scope: { orgId: COMPANY }, host: { baseBranchHead: async () => head } })) as never }) },
    audit: h.deps.audit, now: () => h.clock.now,
  };
  const response = await routeHostedEnvironmentSession(input);
  return { status: response.statusCode, body: JSON.parse(response.body) as Body };
}
/** One task of the person, started a moment later than the last (so the line is in the order they were made). */
const task = (h: Harness, instructions: string) => { h.clock.advance(1); return h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions }); };
const press = (h: Harness) => { h.clock.advance(1); return call(h, "manage", "POST", BASE, { requestId: newRequestId() }); };
const lineOf = async (h: Harness) => (await listQueue(h.deps, h.owner.principal.personId, 50)).map((entry) => entry.title);

describe("a Get ready press at the open-workspace limit waits in line", () => {
  it("answers 202 with the place in line and holds nothing: no workspace, no pointer, no worker message, one marker", async () => {
    const { h } = await world();
    const running = await task(h, "a running task");
    const queued = await press(h);
    expect(queued.status).toBe(202);
    expect(queued.body.queued).toMatchObject({ position: 1, reason: "some_running" });
    expect(queued.body.queued!.words).toMatch(/^Queued \(1st in line\)/u);
    expect(queued.body.queued!.holders.map((holder) => holder.taskId)).toEqual([running.task.taskId]);
    const stored = (await readTask(h.deps, queued.body.taskId))!;
    expect([stored.queued !== undefined, stored.purpose, stored.environmentRun?.repos.map((repo) => repo.repo)]).toEqual([true, "setup_agent", ["demo"]]);
    expect(await h.store.get(workspaceKey(h.deps.companyId, stored.workspaceId))).toBeUndefined();
    expect(await h.store.get(setupAgentKey(COMPANY, "payments"))).toBeUndefined();
    expect(await h.store.get(queuedRunKey(COMPANY, "payments"))).toMatchObject({ taskId: queued.body.taskId });
    expect(await lineOf(h)).toEqual(["Get payments ready"]);
  });

  it("reads as running with its place in line, and says nothing of progress it has not made", async () => {
    const { h } = await world();
    await task(h, "a running task");
    const queued = await press(h);
    const view = await call(h, "view", "GET", BASE);
    expect(view.body).toMatchObject({ status: "running", taskId: queued.body.taskId, queued: { position: 1 } });
    const named = await call(h, "view", "GET", `${BASE}?task=${queued.body.taskId}`);
    expect(named.body.queued?.words).toBe(queued.body.queued!.words);
  });

  it("answers a second press (even with another request id) with the run already waiting, and a repeat of the request with the same run: never two waiting for one project", async () => {
    const { h } = await world({ member: 1, organization: 5 });
    await task(h, "a running task");
    const requestId = newRequestId();
    const first = await call(h, "manage", "POST", BASE, { requestId });
    const repeat = await call(h, "manage", "POST", BASE, { requestId });
    const other = await press(h);
    expect([first.status, repeat.status, other.status]).toEqual([202, 200, 200]);
    expect(new Set([first.body.taskId, repeat.body.taskId, other.body.taskId]).size).toBe(1);
    expect(await lineOf(h)).toEqual(["Get payments ready"]);
  });

  it("two presses at the same moment (different request ids) leave ONE run waiting: the marker's own condition decides, the other press is told the project is busy or answers that run", async () => {
    const { h } = await world({ member: 1, organization: 5 });
    await task(h, "a running task");
    h.clock.advance(1);
    const [a, b] = await Promise.all([call(h, "manage", "POST", BASE, { requestId: newRequestId() }), call(h, "manage", "POST", BASE, { requestId: newRequestId() })]);
    expect(await lineOf(h)).toEqual(["Get payments ready"]);
    const marker = await h.store.get(queuedRunKey(COMPANY, "payments"));
    const winner = [a, b].find((press) => press.status === 202)!;
    expect(marker).toMatchObject({ taskId: winner.body.taskId });
    const loser = a === winner ? b : a;
    expect(loser.status === 200 ? loser.body.taskId : loser.body.error?.code).toBe(loser.status === 200 ? winner.body.taskId : "WORKSPACE_BUSY");
  });

  it("a stale marker is taken away only while it still names the stale run: a marker a new press wrote meanwhile stays", async () => {
    const { h } = await world();
    await task(h, "a running task");
    const first = await press(h);
    await h.flow.close(h.owner, first.body.taskId);
    // The close took the marker; put back a stale one, then let a new press queue between the read of the stale task and its removal.
    await h.store.transact([{ kind: "put", item: { ...queuedRunKey(COMPANY, "payments"), entityType: "SETUP_QUEUED_RUN", orgId: COMPANY, project: "payments", taskId: first.body.taskId, queuedAt: "x" } }]);
    const transact = h.store.transact.bind(h.store);
    let raced = false;
    h.store.transact = (async (items: Parameters<typeof transact>[0]) => {
      if (!raced && items.length === 1 && items[0]!.kind === "delete") {
        raced = true;
        await transact([{ kind: "put", item: { ...queuedRunKey(COMPANY, "payments"), entityType: "SETUP_QUEUED_RUN", orgId: COMPANY, project: "payments", taskId: "newer-run", queuedAt: "y" } }]);
      }
      return transact(items);
    });
    await call(h, "view", "GET", BASE);
    expect(raced).toBe(true);
    expect(await h.store.get(queuedRunKey(COMPANY, "payments"))).toMatchObject({ taskId: "newer-run" });
  });

  it("queues when the install is full too, not only the person (the same line a task takes)", async () => {
    const { h } = await world({ member: 5, organization: 1 });
    await task(h, "a running task");
    const queued = await press(h);
    expect(queued.status).toBe(202);
    expect(queued.body.queued).toMatchObject({ position: 1 });
  });

  it("is refused in words when the person already has five waiting, as a task is", async () => {
    const { h } = await world({ member: 1, organization: 5 });
    await task(h, "a running task");
    for (let n = 0; n < 5; n += 1) await task(h, `waiting ${String(n)}`);
    const refused = await press(h);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.message).toContain("You already have 5 tasks waiting to start. Cancel one, or wait for a task to finish, then press Get ready again.");
  });

  it("is not refused when there is room: it starts at once, with no queue and no marker", async () => {
    const { h } = await world({ member: 5, organization: 20 });
    const started = await press(h);
    expect([started.status, started.body.queued]).toEqual([202, undefined]);
    expect((await readTask(h.deps, started.body.taskId))?.queued).toBeUndefined();
    expect(await h.store.get(queuedRunKey(COMPANY, "payments"))).toBeUndefined();
    expect(await h.store.get(setupAgentKey(COMPANY, "payments"))).toMatchObject({ taskId: started.body.taskId });
  });
});

describe("a queued Get ready run starts from the line", () => {
  it("starts by itself when a place is given back: the pointer, the workspace and the audit row appear, the marker and the place in line go", async () => {
    const { h } = await world();
    const running = await task(h, "a running task");
    const queued = await press(h);
    await h.flow.close(h.owner, running.task.taskId);
    const started = (await readTask(h.deps, queued.body.taskId))!;
    expect(started.queued).toBeUndefined();
    expect(started.closedAt).toBeUndefined();
    expect(await h.store.get(workspaceKey(h.deps.companyId, started.workspaceId))).toBeDefined();
    expect(await h.store.get(setupAgentKey(COMPANY, "payments"))).toMatchObject({ taskId: queued.body.taskId });
    expect(await h.store.get(queuedRunKey(COMPANY, "payments"))).toBeUndefined();
    expect(await lineOf(h)).toEqual([]);
    expect(h.audit.filter((event) => event.action === "setup_run.started").map((event) => event.subject)).toEqual([{ type: "project", id: "payments" }]);
    const view = await call(h, "view", "GET", BASE);
    expect(view.body.status).toBe("running");
    expect(view.body.queued).toBeUndefined();
  });

  it("goes in the SAME line as the person's tasks: oldest first, a task queued before it starts first", async () => {
    const { h } = await world();
    const running = await task(h, "a running task");
    const before = await task(h, "queued before");
    const queued = await press(h);
    expect(queued.body.queued).toMatchObject({ position: 2 });
    await h.flow.close(h.owner, running.task.taskId);
    expect((await readTask(h.deps, before.task.taskId))?.queued).toBeUndefined();
    expect((await readTask(h.deps, queued.body.taskId))?.queued).toBeDefined();
    await h.flow.close(h.owner, before.task.taskId);
    expect((await readTask(h.deps, queued.body.taskId))?.queued).toBeUndefined();
    expect(await h.store.get(setupAgentKey(COMPANY, "payments"))).toMatchObject({ taskId: queued.body.taskId });
  });

  it("is started under the person's LIVE standing: a person who may no longer manage the project stops it with the reason, it never starts", async () => {
    const { h, access } = await world();
    const running = await task(h, "a running task");
    const queued = await press(h);
    access.now = "view";
    await h.flow.close(h.owner, running.task.taskId);
    const stopped = (await readTask(h.deps, queued.body.taskId))!;
    expect([stopped.queued, stopped.closedAt !== undefined, stopped.queueStopped]).toEqual([undefined, true, expect.stringContaining("Only company owners and admins")]);
    expect(await h.store.get(setupAgentKey(COMPANY, "payments"))).toBeUndefined();
    expect(await h.store.get(queuedRunKey(COMPANY, "payments"))).toBeUndefined();
    const view = await call(h, "view", "GET", `${BASE}?task=${queued.body.taskId}`);
    expect(view.body).toMatchObject({ status: "failed" });
    expect(view.body.failure).toContain("Only company owners and admins");
  });

  it("keeps its place, not stopped, while another run of the project is going, and starts when that run ends", async () => {
    const { h } = await world({ member: 1, organization: 5 });
    const running = await task(h, "a running task");
    const queued = await press(h);
    // Another person's run of the same project starts at once (it pressed before the marker was there: the race the marker cannot close).
    await h.store.transact([{ kind: "delete", key: queuedRunKey(COMPANY, "payments") }]);
    h.clock.advance(1);
    const other = await call(h, "manage", "POST", BASE, { requestId: newRequestId() }, h.guest.principal);
    expect([other.status, other.body.queued]).toEqual([202, undefined]);
    expect(await h.store.get(setupAgentKey(COMPANY, "payments"))).toMatchObject({ taskId: other.body.taskId });
    // The owner's place comes back while the other run is going: the queued run waits on, first in line, never stopped.
    await h.flow.close(h.owner, running.task.taskId);
    const waiting = (await readTask(h.deps, queued.body.taskId))!;
    expect([waiting.queued !== undefined, waiting.closedAt, waiting.queueStopped]).toEqual([true, undefined, undefined]);
    expect(await lineOf(h)).toEqual(["Get payments ready"]);
    // The other run ends: the queued run starts, on the pointer the other run left.
    await h.flow.close(h.guest, other.body.taskId);
    const started = (await readTask(h.deps, queued.body.taskId))!;
    expect([started.queued, started.closedAt]).toEqual([undefined, undefined]);
    expect(await h.store.get(setupAgentKey(COMPANY, "payments"))).toMatchObject({ taskId: queued.body.taskId });
    expect(await lineOf(h)).toEqual([]);
  });

  it("keeps its place when the person's standing cannot be read just now, and starts once it reads; only a real \"no access\" stops it", async () => {
    const { h, access } = await world();
    const running = await task(h, "a running task");
    const queued = await press(h);
    access.now = "unreadable";
    await h.flow.close(h.owner, running.task.taskId);
    const waiting = (await readTask(h.deps, queued.body.taskId))!;
    expect([waiting.queued !== undefined, waiting.closedAt, waiting.queueStopped]).toEqual([true, undefined, undefined]);
    expect(await h.store.get(setupAgentKey(COMPANY, "payments"))).toBeUndefined();
    expect(await h.store.get(queuedRunKey(COMPANY, "payments"))).toMatchObject({ taskId: queued.body.taskId });
    access.now = "manage";
    await h.flow.queueSweepOnce();
    expect((await readTask(h.deps, queued.body.taskId))?.queued).toBeUndefined();
    expect(await h.store.get(setupAgentKey(COMPANY, "payments"))).toMatchObject({ taskId: queued.body.taskId });
  });

  it("a blocked Get ready at the head of the line does not hold up the tasks behind it: the next one starts in order, and the Get ready stays first and is tried first on the next place", async () => {
    const { h, access } = await world();
    const running = await task(h, "a running task");
    const queued = await press(h);
    const behind1 = await task(h, "behind 1");
    const behind2 = await task(h, "behind 2");
    expect(await lineOf(h)).toEqual(["Get payments ready", "behind 1", "behind 2"]);
    access.now = "unreadable";
    await h.flow.close(h.owner, running.task.taskId);
    // The place goes to the first entry that CAN start; the blocked Get ready keeps its place, first in line, and is not stopped.
    expect((await readTask(h.deps, behind1.task.taskId))?.queued).toBeUndefined();
    expect((await readTask(h.deps, behind2.task.taskId))?.queued).toBeDefined();
    const waiting = (await readTask(h.deps, queued.body.taskId))!;
    expect([waiting.queued !== undefined, waiting.closedAt, waiting.queueStopped]).toEqual([true, undefined, undefined]);
    expect(await lineOf(h)).toEqual(["Get payments ready", "behind 2"]);
    expect((await call(h, "view", "GET", BASE)).body.queued?.position).toBe(1);
    // The next place, once the standing reads: the Get ready is tried first and starts; the task behind it waits on.
    access.now = "manage";
    await h.flow.close(h.owner, behind1.task.taskId);
    expect((await readTask(h.deps, queued.body.taskId))?.queued).toBeUndefined();
    expect(await h.store.get(setupAgentKey(COMPANY, "payments"))).toMatchObject({ taskId: queued.body.taskId });
    expect(await lineOf(h)).toEqual(["behind 2"]);
  });

  it("is stopped with a sentence, never left waiting for ever, when the host that starts it is not wired", async () => {
    const { h } = await world();
    delete h.deps.queuedSetupStart;
    const running = await task(h, "a running task");
    const queued = await press(h);
    await h.flow.close(h.owner, running.task.taskId);
    const stopped = (await readTask(h.deps, queued.body.taskId))!;
    expect([stopped.queued, stopped.queueStopped]).toEqual([undefined, expect.stringContaining("not available here")]);
    expect(await h.store.get(queuedRunKey(COMPANY, "payments"))).toBeUndefined();
  });
});

describe("who is told the starter's line (privacy: the GET is open to every project member)", () => {
  it("the starter sees their place's words and the tasks holding their places; another member sees neutral words, no holders and no title", async () => {
    const { h } = await world();
    await task(h, "secret title of the starter's own task");
    const queued = await press(h);
    const own = await call(h, "view", "GET", `${BASE}?task=${queued.body.taskId}`);
    expect(own.body.queued?.holders.map((holder) => holder.title)).toEqual(["secret title of the starter's own task"]);
    expect(own.body.queued?.words).not.toBe(QUEUED_RUN_NEUTRAL_WORDS);
    const member = { ...h.owner.principal, personId: "dev_another_member" };
    for (const path of [BASE, `${BASE}?task=${queued.body.taskId}`]) {
      const other = await call(h, "view", "GET", path, undefined, member);
      expect(other.body).toMatchObject({ status: "running", taskId: queued.body.taskId, queued: { position: 1, words: QUEUED_RUN_NEUTRAL_WORDS, holders: [] } });
      expect(other.body.queued?.reason).toBeUndefined();
      expect(JSON.stringify(other.body)).not.toContain("secret title");
    }
    // A press by another member answers the run already waiting, with the same neutral words.
    const second = await call(h, "manage", "POST", BASE, { requestId: newRequestId() }, member);
    expect(second.body.queued).toMatchObject({ words: QUEUED_RUN_NEUTRAL_WORDS, holders: [] });
    expect(JSON.stringify(second.body)).not.toContain("secret title");
  });
});

describe("a queued Get ready run refused when its turn comes (combined AB-2: L3's line + B3's typed stops)", () => {
  it("keeps the refusal's typed stop reason: the emergency stop reads as install_paused with its own words, never as the machine's fault", async () => {
    const paused = { on: false };
    const refusal = { allowed: false as const, code: "install_paused", message: INSTALL_PAUSED_WORDS, stop: { limit: "install_paused" } };
    const admission = { enforcesCost: false, admit: async () => (paused.on ? refusal : { allowed: true as const }), stage: async () => (paused.on ? { decision: refusal, items: [] } : { decision: { allowed: true as const }, items: [] }), settle: async () => undefined, release: async () => undefined };
    const { h } = await world(undefined, undefined, admission);
    const running = await task(h, "a running task");
    const queued = await press(h);
    expect(queued.status).toBe(202);
    paused.on = true;
    await h.flow.close(h.owner, running.task.taskId);
    const stopped = (await readTask(h.deps, queued.body.taskId))!;
    expect([stopped.queued, stopped.closedAt !== undefined, stopped.queueStopped, stopped.queueStopKind]).toEqual([undefined, true, INSTALL_PAUSED_WORDS, "install_paused"]);
    const view = await call(h, "view", "GET", `${BASE}?task=${queued.body.taskId}`);
    expect(view.body).toMatchObject({ status: "failed", stop: "install_paused", failure: INSTALL_PAUSED_WORDS });
  });
});

describe("cancelling a queued Get ready run", () => {
  it("Stop takes it out of the line free: no place was held, the marker goes, the view says stopped, the next press can queue again", async () => {
    const { h } = await world();
    await task(h, "a running task");
    const queued = await press(h);
    const stop = await call(h, "manage", "POST", `${BASE}/stop`, { requestId: newRequestId() });
    expect(stop.status).toBe(202);
    expect(stop.body).toMatchObject({ status: "stopped", stop: "stopped_by_person" });
    const stopped = (await readTask(h.deps, queued.body.taskId))!;
    expect([stopped.queued, stopped.closedAt !== undefined]).toEqual([undefined, true]);
    expect(await lineOf(h)).toEqual([]);
    expect(await h.store.get(queuedRunKey(COMPANY, "payments"))).toBeUndefined();
    expect(await h.store.get(setupAgentKey(COMPANY, "payments"))).toBeUndefined();
    // A second Stop changes nothing; a new press queues a new run.
    expect((await call(h, "manage", "POST", `${BASE}/stop`, { requestId: newRequestId() })).status).toBe(200);
    const again = await press(h);
    expect([again.status, again.body.queued?.position]).toEqual([202, 1]);
    expect(again.body.taskId).not.toBe(queued.body.taskId);
  });

  it("a place given back after the cancel starts nothing: the cancelled run is not started", async () => {
    const { h } = await world();
    const running = await task(h, "a running task");
    const queued = await press(h);
    await call(h, "manage", "POST", `${BASE}/stop`, { requestId: newRequestId() });
    await h.flow.close(h.owner, running.task.taskId);
    expect(await h.store.get(setupAgentKey(COMPANY, "payments"))).toBeUndefined();
    expect((await readTask(h.deps, queued.body.taskId))?.closedAt).toBeDefined();
  });

  it("closing the queued run as a task (the task's own close) also takes the marker with it", async () => {
    const { h } = await world();
    await task(h, "a running task");
    const queued = await press(h);
    await h.flow.close(h.owner, queued.body.taskId);
    expect(await h.store.get(queuedRunKey(COMPANY, "payments"))).toBeUndefined();
    expect(await lineOf(h)).toEqual([]);
  });
});
