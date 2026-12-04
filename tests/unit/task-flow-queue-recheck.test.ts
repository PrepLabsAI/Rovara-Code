// Review of PR #1846, round 2: a limit lowered while a task waited is never cut quietly; a place freed anywhere (and a minute's sweep) starts a task held up by a full install; two starts at once cannot go over the
// five-task line; a project admin may cancel a waiting task. Each test is on the real flow over the in-memory store.
import { describe, expect, it } from "vitest";
import { DeveloperTaskViewSchema, agentXError } from "@agentx/contracts";
import { SONNET_RATES } from "../support/estimate-stages.js";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { readTask, taskViewOf } from "../../packages/broker/src/core/task-flow/reads.js";
import { developerTaskView } from "../../packages/broker/src/core-host/app/task-view.js";
import { startEstimates } from "../../packages/broker/src/core/cost/start-estimates.js";
import { stopTaskOnRequest } from "../../packages/broker/src/core/task-flow/stop-request.js";
import { QUEUE_PER_PERSON_MAX, listQueue } from "../../packages/broker/src/core/task-flow/task-queue-read.js";
import { queueStoppedWithoutAmounts, LIMIT_BELOW_ESTIMATE_PLAIN, LIMIT_CHANGED_PLAIN, limitLoweredPlainWords } from "../../packages/broker/src/core/task-flow/task-queue-read.js";
import { limitBelowEstimateWords, limitLoweredCardWords, limitLoweredWords } from "../../packages/broker/src/core/task-flow/task-queue.js";
import { coreTimeline } from "../../packages/broker/src/aws/core-task-rule-routes.js";

const start = (h: Harness, instructions: string, caller = h.owner) => { h.clock.advance(1); return h.flow.start(caller, { requestId: newRequestId(), project: "payments", instructions }); };
const memberCount = async (h: Harness, who = "local-owner") => (await h.store.get({ pk: `DEVELOPER_LIMIT#${who}`, sk: "MEMBER" }))?.count;
const queueLength = async (h: Harness, who = "local-owner") => (await listQueue(h.deps, who, 50)).length;
const otherPerson = (h: Harness, personId: string): Harness["owner"] => ({ ...h.owner, principal: { ...h.owner.principal, personId, displayName: personId } });

describe("a limit lowered while a task waited", () => {
  /** A harness whose starts are quoted, and whose per-task maximum can be changed after the task queued. */
  function quoted() {
    let maximumUsd: number | undefined;
    const h: Harness = createHarness({
      limits: { member: 1, organization: 5 }, understandFirst: false,
      extra: () => ({
        taskMaximumUsd: async () => maximumUsd,
        captureStartComparison: async ({ project, inputText }: { project: string; inputText: string }) => startEstimates({ store: h.store }, { orgId: h.deps.companyId, project, request: { quoteVersion: 2, inputText }, asOf: new Date(h.clock.now).toISOString(), context: { policyRevision: "policy-1", stages: { build: {
          model: { state: "available", value: { provider: "anthropic", modelId: "claude-test" } },
          source: { state: "available", value: { kind: "company_key", id: "own", name: "Own", provider: "anthropic", connectionRevision: "1" } },
          price: { state: "available", value: { authority: "gateway", version: "1", hash: "a".repeat(64), fetchedAt: "2026-11-09T09:00:00.000Z" } },
          rates: SONNET_RATES,
        } }, limits: [] } }),
      }),
    });
    return { h, setMaximumUsd: (value: number | undefined) => { maximumUsd = value; } };
  }
  const body = (instructions: string) => ({ requestId: newRequestId(), project: "payments", instructions, workflow: true as const, workflowPath: "QUICK" as const });

  async function queuedPair() {
    const world = quoted();
    await world.h.registerProject();
    const running = await world.h.flow.start(world.h.owner, body("running"));
    world.h.clock.advance(1);
    const waiting = await world.h.flow.start(world.h.owner, body("waiting"));
    const queued = (await readTask(world.h.deps, waiting.task.taskId))!;
    const limit = queued.taskLimitMicros!;
    const estimate = Math.max(...queued.startComparison!.options.flatMap((option) => (option.range.state === "available" ? [option.range.value.highMicros] : [])));
    return { ...world, running, waiting, limit, estimate };
  }

  it("starts under the new limit when its estimate still fits, and says so", async () => {
    const world = await queuedPair();
    expect(world.limit).toBeGreaterThan(world.estimate);
    const lowered = Math.floor((world.estimate + world.limit) / 2);
    world.setMaximumUsd(lowered / 1_000_000);
    await world.h.flow.close(world.h.owner, world.running.task.taskId);
    const started = (await readTask(world.h.deps, world.waiting.task.taskId))!;
    expect(started.queued).toBeUndefined();
    expect(started.closedAt).toBeUndefined();
    expect(started.taskLimitMicros).toBe(lowered);
    expect(started.limitLoweredWhileQueued).toEqual({ at: expect.any(String) as string, limitMicros: lowered });
    expect(limitLoweredWords(lowered)).toBe(`The limit changed to $${(lowered / 1_000_000).toFixed(2)} while it waited; it runs under $${(lowered / 1_000_000).toFixed(2)}.`);
  });

  it("the task view carries Code's two sentences for it (the page's and the card's), and the served view reads", async () => {
    const world = await queuedPair();
    const lowered = Math.floor((world.estimate + world.limit) / 2);
    world.setMaximumUsd(lowered / 1_000_000);
    await world.h.flow.close(world.h.owner, world.running.task.taskId);
    const record = (await readTask(world.h.deps, world.waiting.task.taskId))!;
    const view = await taskViewOf(world.h.deps, record);
    const dollars = `$${(lowered / 1_000_000).toFixed(2)}`;
    expect(view.limitLoweredWhileQueued).toEqual({ at: expect.any(String) as string, limitMicros: lowered, words: `The limit changed to ${dollars} while it waited; it runs under ${dollars}.`, cardWords: `Limit lowered to ${dollars} while it waited` });
    expect(view.limitLoweredWhileQueued?.cardWords).toBe(limitLoweredCardWords(lowered));
    const served = await developerTaskView(record, view, {} as never, undefined, undefined, true);
    expect(served["limitLoweredWhileQueued"]).toEqual(view.limitLoweredWhileQueued);
    // A reader who may not see the task's money (a viewer of a shared task) is told it without the limit or any amount.
    for (const starter of [false, true]) {
      const plain = (await developerTaskView(record, view, {} as never, undefined, undefined, false, starter))["limitLoweredWhileQueued"] as { at: string; limitMicros?: number; words: string; cardWords: string };
      expect(plain).toEqual({ at: view.limitLoweredWhileQueued!.at, words: "The limit changed while it waited; it runs under the new limit.", cardWords: "Limit lowered while it waited" });
      expect(`${plain.words} ${plain.cardWords}`).not.toMatch(/\$|\d/u);
      expect(plain).not.toHaveProperty("limitMicros");
      expect(DeveloperTaskViewSchema.parse({ ...served, limitLoweredWhileQueued: plain, shared: false }).limitLoweredWhileQueued?.cardWords).toBe("Limit lowered while it waited");
    }
    expect(DeveloperTaskViewSchema.parse({ ...served, shared: false }).limitLoweredWhileQueued?.cardWords).toBe(`Limit lowered to ${dollars} while it waited`);
  });

  it("the task view of a task whose limit did not change, or that never queued, says nothing of a lowered limit", async () => {
    const world = await queuedPair();
    world.setMaximumUsd(world.limit / 1_000_000);
    await world.h.flow.close(world.h.owner, world.running.task.taskId);
    const started = await taskViewOf(world.h.deps, (await readTask(world.h.deps, world.waiting.task.taskId))!);
    expect(started).not.toHaveProperty("limitLoweredWhileQueued");
    const record = (await readTask(world.h.deps, world.running.task.taskId))!;
    const plain = await taskViewOf(world.h.deps, record);
    expect(plain).not.toHaveProperty("limitLoweredWhileQueued");
    expect(await developerTaskView(record, plain, {} as never)).not.toHaveProperty("limitLoweredWhileQueued");
  });

  it("is not started, with the reason in words, when its estimate no longer fits", async () => {
    const world = await queuedPair();
    const lowered = Math.floor(world.estimate / 2);
    world.setMaximumUsd(lowered / 1_000_000);
    await world.h.flow.close(world.h.owner, world.running.task.taskId);
    const stopped = (await readTask(world.h.deps, world.waiting.task.taskId))!;
    expect(stopped.closedAt).toBeDefined();
    expect(stopped.queued).toBeUndefined();
    expect(stopped.queueStopped).toBe(limitBelowEstimateWords(lowered, world.estimate));
    expect(stopped.queueStopped).toMatch(/^the project's limit is now \$\d+\.\d\d per task, below the \$\d+\.\d\d estimate you queued with$/u);
    expect(await memberCount(world.h)).toBe(0);
  });

  it("a reader who may not see the task's money gets the stop reason without the two amounts; one who may gets Code's words", async () => {
    const world = await queuedPair();
    const lowered = Math.floor(world.estimate / 2);
    world.setMaximumUsd(lowered / 1_000_000);
    await world.h.flow.close(world.h.owner, world.running.task.taskId);
    const record = (await readTask(world.h.deps, world.waiting.task.taskId))!;
    const view = await taskViewOf(world.h.deps, record);
    const full = limitBelowEstimateWords(lowered, world.estimate);
    expect(full).toMatch(/\$/u);
    expect((await developerTaskView(record, view, {} as never, undefined, undefined, true))["queueStopped"]).toBe(full);
    const plain = (await developerTaskView(record, view, {} as never, undefined, undefined, false))["queueStopped"] as string;
    expect(plain).toBe("the project's limit is now below this task's estimate");
    expect(plain).toBe(LIMIT_BELOW_ESTIMATE_PLAIN);
    expect(plain).not.toMatch(/\d/u);
  });

  it("the amount-free stop reason: the known sentence, any other sentence with an amount, and one with none", () => {
    expect(queueStoppedWithoutAmounts(limitBelowEstimateWords(1_500_000, 4_000_000))).toBe(LIMIT_BELOW_ESTIMATE_PLAIN);
    expect(queueStoppedWithoutAmounts("the limit is $2.50 now")).toBe(LIMIT_CHANGED_PLAIN);
    expect(queueStoppedWithoutAmounts("it could not be started")).toBe("it could not be started");
    expect(limitLoweredPlainWords).not.toMatch(/[\d$]/u);
  });

  it("keeps the limit it queued with when the limit did not change, and says nothing", async () => {
    const world = await queuedPair();
    world.setMaximumUsd(world.limit / 1_000_000);
    await world.h.flow.close(world.h.owner, world.running.task.taskId);
    const started = (await readTask(world.h.deps, world.waiting.task.taskId))!;
    expect(started.queued).toBeUndefined();
    expect(started.taskLimitMicros).toBe(world.limit);
    expect(started.limitLoweredWhileQueued).toBeUndefined();
  });

  it("keeps its place when the limit cannot be read", async () => {
    const world = await queuedPair();
    world.h.deps.taskMaximumUsd = async () => { throw new Error("settings store unavailable"); };
    await world.h.flow.close(world.h.owner, world.running.task.taskId);
    const kept = (await readTask(world.h.deps, world.waiting.task.taskId))!;
    expect(kept.queued).toBeDefined();
    expect(kept.queueStopped).toBeUndefined();
    expect(await queueLength(world.h)).toBe(1);
  });
});

describe("a place freed anywhere starts the tasks it makes room for", () => {
  /** Person A has a running task and a waiting one (one place each); the install holds two. A start of a third person's takes the room A's finishing freed, just as A's pump looks. */
  async function heldUpByFullInstall() {
    const h = createHarness({ limits: { member: 1, organization: 2 } });
    await h.registerProject();
    const b = otherPerson(h, "person-b");
    const c = otherPerson(h, "person-c");
    const a1 = await start(h, "a running");
    const b1 = await start(h, "b running", b);
    const a2 = await start(h, "a waiting");
    expect(a2.queued).toBeDefined();
    const original = h.deps.afterPlaceFreed!;
    let raced = false;
    h.deps.afterPlaceFreed = async (charge) => {
      if (!raced) { raced = true; await start(h, "c running", c); }
      await original(charge);
    };
    await h.flow.close(h.owner, a1.task.taskId);
    h.deps.afterPlaceFreed = original;
    return { h, b, a2, b1 };
  }

  it("install full -> a task finishes -> the queued task starts (the finishing task is another person's)", async () => {
    const { h, a2, b1 } = await heldUpByFullInstall();
    // A's pump found the install full and went away: the task still waits.
    expect((await readTask(h.deps, a2.task.taskId))?.queued).toBeDefined();
    await h.flow.close(otherPerson(h, "person-b"), b1.task.taskId);
    const started = (await readTask(h.deps, a2.task.taskId))!;
    expect(started.queued).toBeUndefined();
    expect(started.closedAt).toBeUndefined();
    expect(await memberCount(h)).toBe(1);
    expect(await queueLength(h)).toBe(0);
  });

  it("the minute's sweep starts it too, when nothing else freed a place through the flow", async () => {
    const { h, a2, b1 } = await heldUpByFullInstall();
    const original = h.deps.afterPlaceFreed!;
    h.deps.afterPlaceFreed = async () => undefined;
    await h.flow.close(otherPerson(h, "person-b"), b1.task.taskId);
    h.deps.afterPlaceFreed = original;
    expect((await readTask(h.deps, a2.task.taskId))?.queued).toBeDefined();
    await h.flow.queueSweepOnce();
    expect((await readTask(h.deps, a2.task.taskId))?.queued).toBeUndefined();
    expect(await memberCount(h)).toBe(1);
  });

  it("the sweep leaves a line that still has no room alone, and clears the marker of a line that emptied", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 } });
    await h.registerProject();
    const running = await start(h, "running");
    const waiting = await start(h, "waiting");
    await h.flow.queueSweepOnce();
    expect((await readTask(h.deps, waiting.task.taskId))?.queued).toBeDefined();
    expect(await queueLength(h)).toBe(1);
    await h.flow.close(h.owner, running.task.taskId);
    await h.flow.queueSweepOnce();
    expect(await queueLength(h)).toBe(0);
    expect(await h.store.get({ pk: `${h.deps.companyId}#TASK_QUEUE_PEOPLE`, sk: "DEVELOPER#local-owner" })).toBeUndefined();
  });
});

describe("the line of five holds under two starts at once", () => {
  it("lets only one of two simultaneous starts take the last place", async () => {
    const h = createHarness({ limits: { member: 1, organization: 20 } });
    await h.registerProject();
    await start(h, "running");
    for (let n = 1; n < QUEUE_PER_PERSON_MAX; n += 1) await start(h, `waiting ${String(n)}`);
    expect(await queueLength(h)).toBe(QUEUE_PER_PERSON_MAX - 1);
    const results = await Promise.allSettled([start(h, "last place a"), start(h, "last place b")]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const refused = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(refused[0]!.reason).toMatchObject({ code: "WORKSPACE_LIMIT", message: expect.stringContaining("tasks waiting to start") as string });
    expect(await queueLength(h)).toBe(QUEUE_PER_PERSON_MAX);
  });

  it("frees a place for the next start when a waiting task leaves, and never leaves the count above the line", async () => {
    const h = createHarness({ limits: { member: 1, organization: 20 } });
    await h.registerProject();
    await start(h, "running");
    const waiting = [];
    for (let n = 1; n <= QUEUE_PER_PERSON_MAX; n += 1) waiting.push(await start(h, `waiting ${String(n)}`));
    await expect(start(h, "one too many")).rejects.toMatchObject({ code: "WORKSPACE_LIMIT" });
    await stopTaskOnRequest(h.deps, { ...h.owner, companyRole: "owner" }, waiting[0]!.task.taskId, () => ({ requestId: newRequestId() }));
    expect(await queueLength(h)).toBe(QUEUE_PER_PERSON_MAX - 1);
    expect((await start(h, "fits again")).queued).toBeDefined();
    await expect(start(h, "full again")).rejects.toMatchObject({ code: "WORKSPACE_LIMIT" });
  });
});

describe("who may cancel a waiting task", () => {
  async function waitingTask() {
    const h = createHarness({ limits: { member: 1, organization: 5 } });
    await h.registerProject();
    await start(h, "running");
    const waiting = await start(h, "waiting");
    return { h, waiting };
  }
  const caller = (h: Harness, personId: string, companyRole: "owner" | "admin" | "member") => ({ ...otherPerson(h, personId), companyRole });
  /** The host's rules as the hosted install states them: the task's owner (by person id), and who administers which project. */
  const rules = (h: Harness, administers: (personId: string, project: string) => Promise<boolean>) => {
    h.deps.access = { ...h.deps.access, canAct: async () => true, ownerActing: async (principal: { personId: string }) => (principal.personId === "local-owner" ? { actorId: "owner" } : undefined), projectAdministers: async (principal, project) => administers(principal.personId, project) };
  };

  it("lets the task's owner, a project admin of its project, and a company owner or admin cancel it", async () => {
    for (const who of [["local-owner", "member"], ["project-admin", "member"], ["company-owner", "owner"], ["company-admin", "admin"]] as const) {
      const { h, waiting } = await waitingTask();
      rules(h, async (personId, project) => personId === "project-admin" && project === "payments");
      const stopped = await stopTaskOnRequest(h.deps, caller(h, who[0], who[1]), waiting.task.taskId, () => ({ requestId: newRequestId() }));
      expect(stopped, who[0]).toMatchObject({ repeated: false, nothingRunning: true });
      expect((await readTask(h.deps, waiting.task.taskId))?.queued, who[0]).toBeUndefined();
      expect(await queueLength(h), who[0]).toBe(0);
      expect(await memberCount(h), who[0]).toBe(1);
    }
  });

  it("refuses a project admin of another project, an ordinary member, and a person whose admin check fails (still waiting)", async () => {
    const { h, waiting } = await waitingTask();
    rules(h, async (personId, project) => {
      if (personId === "broken") throw agentXError("RUNTIME_UNAVAILABLE", "grant store unavailable");
      return personId === "other-project-admin" && project === "elsewhere";
    });
    for (const personId of ["other-project-admin", "plain-member", "broken"]) {
      await expect(stopTaskOnRequest(h.deps, caller(h, personId, "member"), waiting.task.taskId, () => ({ requestId: newRequestId() })), personId).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect((await readTask(h.deps, waiting.task.taskId))?.queued).toBeDefined();
    expect(await queueLength(h)).toBe(1);
  });

  it("gives nobody project-admin standing on an install that does not state one", async () => {
    const { h, waiting } = await waitingTask();
    h.deps.access = { ...h.deps.access, canAct: async () => true, ownerActing: async () => undefined };
    delete h.deps.access.projectAdministers;
    await expect(stopTaskOnRequest(h.deps, caller(h, "project-admin", "member"), waiting.task.taskId, () => ({ requestId: newRequestId() }))).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("the Activity of a task that started under a lowered limit", () => {
  it("says the limit changed, in the plain line, at the time the task started; a task that did not lower says nothing", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 } });
    await h.registerProject();
    const made = await start(h, "task");
    const task = (await readTask(h.deps, made.task.taskId))!;
    const quiet = await coreTimeline(h.store, h.deps.companyId, task as never, 50);
    expect(quiet.map((event) => event.text).filter((text) => /limit changed/u.test(text))).toEqual([]);
    const lowered = { ...task, limitLoweredWhileQueued: { at: "2026-11-09T10:05:00.000Z", limitMicros: 2_500_000 } };
    // A reader who may see the task's money gets the amounts; any other reader the same line without them.
    const events = await coreTimeline(h.store, h.deps.companyId, lowered as never, 50, true);
    expect(events.filter((event) => event.at === "2026-11-09T10:05:00.000Z")).toEqual([{ at: "2026-11-09T10:05:00.000Z", kind: "status", text: "The limit changed to $2.50 while it waited; it runs under $2.50." }]);
    for (const hidden of [await coreTimeline(h.store, h.deps.companyId, lowered as never, 50), await coreTimeline(h.store, h.deps.companyId, lowered as never, 50, false)]) {
      expect(hidden.filter((event) => event.at === "2026-11-09T10:05:00.000Z")).toEqual([{ at: "2026-11-09T10:05:00.000Z", kind: "status", text: "The limit changed while it waited; it runs under the new limit." }]);
    }
  });
});
