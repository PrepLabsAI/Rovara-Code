import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { beforeEach, expect, it, vi } from "vitest";
import { MERGE_JOBS_AT_ONCE, forgetFeedbackCollections } from "../../packages/broker/src/services/merge-tracking.js";
import { SESSION_FULL_REFRESH_MS, sweepOpenSessions } from "../../packages/broker/src/core/sessions/sweep.js";
import { drainWebSink } from "../../packages/broker/src/core/notifier/index.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { createTaskSessionItems, taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

// The deployed sweep keeps, in this process, a collection of feedback that found nothing; every test here starts without one.
beforeEach(() => { forgetFeedbackCollections(); });

const A = "org_aaaaaaaaaaaaaaaaaaaa", B = "org_bbbbbbbbbbbbbbbbbbbb";

it("session sweep caps all scanned items even when its clock does not advance", async () => {
  const store = new MemoryDocumentStore();
  for (let n = 0; n < 101; n++) await store.put({ item: { pk: "OPEN_AGENT_SESSIONS", sk: `${A}#${n}`, orgId: A, sessionId: `ses_${String(n).padStart(20, "0")}` } });
  const result = await sweepOpenSessions({ store, facts: { read: async () => undefined }, cost: { costUsd: async () => 0 }, now: () => new Date(1000) }, { companyId: A, maxItems: 10, pageSize: 7, budgetMs: 100 });
  expect(result).toMatchObject({ visited: 10, complete: false });
});

it("notification sweep reads nothing once the total deadline expires", async () => {
  const store = new MemoryDocumentStore();
  const query = vi.spyOn(store, "query");
  await drainWebSink({ store, registry: createAdapterRegistry(), now: () => 1000 }, { companyId: A, deadlineMs: 1000 });
  expect(query).not.toHaveBeenCalled();
});

it("notification budget caps a large queue even with an oversized page", async () => {
  const store = new MemoryDocumentStore();
  let inspected = 0;
  const items = Array.from({ length: 100_000 }, (_, n) => ({ pk: "NOTIFY_PENDING", sk: `${B}#person#${n}#ready`, get orgId() { inspected++; return B; }, developerId: "person", sessionId: String(n), kind: "ready", at: "2026-11-09T10:00:00.000Z" }));
  vi.spyOn(store, "query").mockResolvedValue({ items, cursor: "more" });
  const get = vi.spyOn(store, "get");
  const result = await drainWebSink({ store, registry: createAdapterRegistry(), now: () => 1000, log: () => undefined }, { companyId: A, maxItems: 10, deadlineMs: 2000 });
  expect(result.people).toBe(0);
  expect(inspected).toBe(10);
  expect(get).not.toHaveBeenCalled();
});

it("rechecks company on shared index rows even if a store returns foreign rows", async () => {
  const store = new MemoryDocumentStore();
  vi.spyOn(store, "query").mockResolvedValue({ items: [{ pk: "OPEN_AGENT_SESSIONS", sk: `${B}#session`, orgId: B, sessionId: "session" }] });
  const get = vi.spyOn(store, "get");
  expect(await sweepOpenSessions({ store, facts: { read: async () => undefined }, cost: { costUsd: async () => 0 } }, { companyId: A })).toMatchObject({ visited: 0 });
  expect(get).not.toHaveBeenCalled();
});

it("composes exactly the three L3 company passes, and the change-triggered session refresh, and rejects a flow from another company", async () => {
  const { host, ORG } = await import("../support/service-host.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const w = await host();
  const options = { companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, summary: { facts: w.sessions.deps.facts, cost: w.sessions.deps.cost }, notification: { companyOf: async () => ORG }, now: () => new Date(w.clock.ms) };
  await w.h.store.transact(createTaskSessionItems({ orgId: B, sessionId: taskSessionId("8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6"), taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", project: "web", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: "Other", owner: testOwnerPrincipal(), origin: "app", payer: { kind: "member", developerId: "a".repeat(64) } as never, now: "2026-11-09T10:00:00.000Z" }));
  const services = createBrokerCoreServices(options);
  expect(Object.keys(services).sort()).toEqual(["merge-tracking", "notify-deliver", "session-refresh", "session-sweep", "test-reviews", "tier-checks"]);
  // Lane R: the test reviews pass runs over its company's own due list (empty here): it looks at nothing.
  expect(await services["test-reviews"].pass({ budgetMs: 1000 })).toMatchObject({ due: 0, looked: 0 });
  expect(await services["session-sweep"].pass({ budgetMs: 1000 })).toMatchObject({ visited: 1 });
  expect(await services["merge-tracking"].pass({ budgetMs: 1000 })).toMatchObject({ attempted: 1 });
  for (const orgId of [ORG, B]) await w.h.store.put({ item: { pk: "NOTIFY_PENDING", sk: `${orgId}#person#session#ready`, orgId, developerId: "person", sessionId: "session", kind: "ready", at: "2026-11-09T10:00:00.000Z" } });
  expect(await services["notify-deliver"].pass({ budgetMs: 1000 })).toMatchObject({ dropped: 1 });
  expect((await w.h.store.query({ pk: "NOTIFY_PENDING" })).items.some((row) => row["orgId"] === B)).toBe(true);
  expect(() => createBrokerCoreServices({ ...options, companyId: B })).toThrow("the core job company does not match its flow");
});

it("the deployed notify-deliver pass goes on where the last one stopped, on a fresh instance each time", async () => {
  const { host, ORG } = await import("../support/service-host.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const { notifySentKey } = await import("../../packages/broker/src/core/notifier/index.js");
  const w = await host();
  w.clock.ms = Date.now(); // The fixture store expires notification rows against the real clock.
  // 105 people inside their batching window (more than the pass's 100 rows), then one who is due for a session that is gone: the row behind the first hundred.
  for (let n = 0; n < 105; n++) {
    const developerId = `p${String(n).padStart(3, "0")}`;
    await w.h.store.put({ item: { pk: "NOTIFY_PENDING", sk: `${ORG}#${developerId}#session#ready`, orgId: ORG, developerId, sessionId: "session", kind: "ready", at: "2026-11-09T10:00:00.000Z" } });
    await w.h.store.put({ item: { ...notifySentKey(ORG, developerId), entityType: "NOTIFY_SENT", orgId: ORG, developerId, lastAt: w.clock.ms, failures: {}, retryAt: {} } });
  }
  await w.h.store.put({ item: { pk: "NOTIFY_PENDING", sk: `${ORG}#zz-due#session#ready`, orgId: ORG, developerId: "zz-due", sessionId: "session", kind: "ready", at: "2026-11-09T10:00:00.000Z" } });
  const options = { companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, notification: { companyOf: async () => ORG }, now: () => new Date(w.clock.ms) };
  const first = await createBrokerCoreServices(options)["notify-deliver"].pass({ budgetMs: 1000 });
  expect(first).toMatchObject({ dropped: 0, complete: false });
  // A new instance (new services, no memory of the first pass) reads the rest.
  expect(await createBrokerCoreServices(options)["notify-deliver"].pass({ budgetMs: 1000 })).toMatchObject({ dropped: 1 });
});

it("refuses an unscoped notification transport with fixed words", async () => {
  const { host, ORG } = await import("../support/service-host.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const w = await host();
  const services = createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people });
  await expect(services["notify-deliver"].pass({ budgetMs: 1000 })).rejects.toThrow(new Error("the core job could not finish"));
});

it("hosted job delivery keeps E2E results company-bound while composing the inbox service", async () => {
  const { host, ORG, SESSION, OWNER_ID, CONVERSATION } = await import("../support/service-host.js");
  const { createHostedBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const { taskKey } = await import("../../packages/broker/src/core/task-flow/keys.js");
  const { change, agentSessionKey } = await import("@agentx/contracts");
  for (const kind of ["task", "chain"] as const) for (const companyId of [ORG, B]) {
    const w = await host();
    w.clock.ms = Date.now(); // The fixture store expires notification rows against the real clock.
    const notice = vi.fn(async () => [{ type: "section", text: { type: "mrkdwn", text: "Recorded E2E result" } }]);
    w.h.deps.applicationE2E = { results: { notice } } as never;
    const deliver = vi.spyOn(w.chat, "deliver");
    await w.sessions.refresh(ORG, SESSION);
    w.state.facts.workflow = { stage: "PLAN_REVIEW", state: "WAITING" };
    await w.sessions.refresh(ORG, SESSION);
    expect((await w.h.store.query({ pk: "NOTIFY_PENDING" })).items).toHaveLength(1);
    await w.h.store.update({ key: taskKey(w.state.facts.taskId), ops: [change.set("companyId", companyId)] });
    if (kind === "chain") await w.h.store.update({ key: agentSessionKey(ORG, SESSION, "META"), ops: [
      change.set("kind", "chain"), change.set("subject", { kind: "chain", chainRunId: "crn_00000000000000000000" }),
    ] });
    const get = vi.spyOn(w.h.store, "get");
    await (await import("../../packages/broker/src/core/notify/prefs.js")).writeNotifyPrefs({ store: w.h.store, now: () => new Date(w.clock.ms) }, ORG, OWNER_ID, { targets: [{ channel: CONVERSATION.channel, conversation: CONVERSATION }] });
    const services = createHostedBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people,
      notification: { companyOf: async () => ORG, access: async () => ({ owner: true }) }, now: () => new Date(w.clock.ms) });
    expect(await services["notify-deliver"].pass({ budgetMs: 1000 })).toMatchObject({ sent: 1 });
    expect(notice).toHaveBeenCalledTimes(kind === "task" && companyId === ORG ? 1 : 0);
    expect(JSON.stringify(deliver.mock.calls).includes("Recorded E2E result")).toBe(kind === "task" && companyId === ORG);
    expect(get.mock.calls.some(([key]) => key.pk === "DEVTASK#undefined")).toBe(false);
    get.mockRestore();
  }
});

it("runs the deployed session defaults over a real flow task and cost ledger", async () => {
  const { randomUUID } = await import("node:crypto");
  const { createHarness, COMPANY } = await import("../support/task-flow-harness.js");
  const { createHostedMetering } = await import("../../packages/broker/src/core-host/hosted-modules.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const { soleOwnerPeople } = await import("../../packages/broker/src/core/merge/people.js");
  const h = createHarness();
  await h.registerProject();
  const started = await h.flow.start(h.owner, { requestId: randomUUID(), project: "payments", instructions: "Make a change" });
  await h.store.transact(createTaskSessionItems({ orgId: COMPANY, sessionId: taskSessionId(started.task.taskId), taskId: started.task.taskId, project: "payments", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: "Work", owner: h.owner.principal, origin: "app", payer: { kind: "member", developerId: "a".repeat(64) } as never, now: new Date(h.clock.now).toISOString() }));
  const registry = createAdapterRegistry();
  registry.register("metering", "test", createHostedMetering());
  const services = createBrokerCoreServices({ companyId: COMPANY, flow: h.flow, registry, ciMode: async () => "their_ci_fix" as const, people: soleOwnerPeople, now: () => new Date(h.clock.now) });
  expect(await services["session-sweep"].pass({ budgetMs: 1000 })).toMatchObject({ visited: 1, failed: 0 });
  expect(started.task.taskId).toBeTruthy();
  await h.store.put({ item: { pk: `ORG#${COMPANY}#COST#${started.task.taskId}`, sk: "TOTAL", currency: "EUR", micros: 100 } });
  // The cost is not in the stamp of the task's record: a session whose task did not change reads it again once its last full refresh is older than the age limit (never later), and before that it is skipped.
  expect(await services["session-sweep"].pass({ budgetMs: 1000 })).toMatchObject({ visited: 0, failed: 0, skipped: 1 });
  h.clock.now += SESSION_FULL_REFRESH_MS + 1000;
  expect(await services["session-sweep"].pass({ budgetMs: 1000 })).toMatchObject({ visited: 1, failed: 1, updated: 0 });
});

it("the session sweep tells its pass in counts only, so a sweep that reached few of the open sessions can be told from one that reached all", async () => {
  const { randomUUID } = await import("node:crypto");
  const { createHarness, COMPANY } = await import("../support/task-flow-harness.js");
  const { createHostedMetering } = await import("../../packages/broker/src/core-host/hosted-modules.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const { soleOwnerPeople } = await import("../../packages/broker/src/core/merge/people.js");
  const h = createHarness();
  await h.registerProject();
  const started = await h.flow.start(h.owner, { requestId: randomUUID(), project: "payments", instructions: "Make a change" });
  await h.store.transact(createTaskSessionItems({ orgId: COMPANY, sessionId: taskSessionId(started.task.taskId), taskId: started.task.taskId, project: "payments", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: "Work", owner: h.owner.principal, origin: "app", payer: { kind: "member", developerId: "a".repeat(64) } as never, now: new Date(h.clock.now).toISOString() }));
  const registry = createAdapterRegistry();
  registry.register("metering", "test", createHostedMetering());
  const lines: Array<Record<string, unknown>> = [];
  const services = createBrokerCoreServices({ companyId: COMPANY, flow: h.flow, registry, ciMode: async () => "their_ci_fix" as const, people: soleOwnerPeople, now: () => new Date(h.clock.now), log: (entry) => lines.push(entry) });
  await services["session-sweep"].pass({ budgetMs: 1000 });
  const pass = lines.find((entry) => entry["event"] === "agent_session.sweep_pass");
  expect(pass).toEqual({ event: "agent_session.sweep_pass", companyId: COMPANY, open: 1, refreshed: 1, updated: 1, failed: 0, deferred: 0, skipped: 0, due: 0, neverSwept: 1, resumedFrom: "never", complete: true });
  await services["session-sweep"].pass({ budgetMs: 1000 });
  const second = lines.filter((entry) => entry["event"] === "agent_session.sweep_pass")[1];
  // The session's task did not change and its full refresh is recent: the stamp lets the second pass skip it.
  expect(second).toMatchObject({ open: 1, refreshed: 0, skipped: 1, due: 0, neverSwept: 0, deferred: 0 });
  expect(String(second!["resumedFrom"])).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
});

it("rejects malformed company scopes before any queue read", async () => {
  const store = new MemoryDocumentStore();
  const query = vi.spyOn(store, "query");
  await expect(sweepOpenSessions({ store, facts: { read: async () => undefined }, cost: { costUsd: async () => 0 } }, { companyId: "private-canary" })).rejects.toThrow(new Error("the session sweep company is invalid"));
  await expect(drainWebSink({ store, registry: createAdapterRegistry(), now: () => 1000 }, { companyId: "private-canary" })).rejects.toThrow(new Error("the notification company is invalid"));
  expect(query).not.toHaveBeenCalled();
});

it("refuses a missing runtime CI reader instead of inheriting merge's fallback", async () => {
  const { host, ORG } = await import("../support/service-host.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const w = await host();
  expect(() => createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: undefined as never, people: w.people })).toThrow(new Error("the core jobs need a CI mode reader"));
});

it("processes an owned task in a large mixed queue before spending the pass on foreign locators", async () => {
  const { host, ORG } = await import("../support/service-host.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const w = await host();
  for (let n = 0; n < 300; n++) for (const side of ["0000", "zzzz"]) await w.h.store.put({ item: { pk: "WORKFLOW_MERGE_RECOVERY", sk: `TASK#${side}-${String(n).padStart(4, "0")}`, kind: "tracking", taskId: `${side}-${n}`, nextAttemptAt: 0 } });
  const services = createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, now: () => new Date(w.clock.ms) });
  const reports = [];
  for (let n = 0; n < 4; n++) reports.push(await services["merge-tracking"].pass({ budgetMs: 1000 }));
  expect(reports.some((report) => report["attempted"] === 1)).toBe(true);
});

it("reports a failed merge queue read explicitly without echoing its cause", async () => {
  const { host, ORG } = await import("../support/service-host.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const w = await host();
  vi.spyOn(w.h.store, "query").mockRejectedValue(new Error("private-canary"));
  const logs: unknown[] = [];
  const services = createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, now: () => new Date(w.clock.ms), log: (entry) => logs.push(entry) });
  const report = await services["merge-tracking"].pass({ budgetMs: 1000 });
  expect(report).toMatchObject({ attempted: 0, failed: 1, complete: false });
  expect(JSON.stringify([report, logs])).not.toContain("private-canary");
});

it("reports an incomplete notification pass when its people cap leaves recipients queued", async () => {
  const { host, ORG, SESSION, CONVERSATION } = await import("../support/service-host.js");
  const { writeNotifyPrefs } = await import("../../packages/broker/src/core/notify/prefs.js");
  const w = await host();
  w.state.facts.workflow = { stage: "PLAN_REVIEW", state: "WAITING" };
  await w.sessions.refresh(ORG, SESSION);
  for (let n = 0; n < 50; n++) {
    const developerId = String(n).padStart(64, "0");
    await writeNotifyPrefs({ store: w.h.store, now: () => new Date(w.clock.ms) }, ORG, developerId, { targets: [{ channel: CONVERSATION.channel, conversation: CONVERSATION }] });
    await w.h.store.put({ item: { pk: "NOTIFY_PENDING", sk: `${ORG}#${developerId}#${SESSION}#needs_you`, orgId: ORG, developerId, sessionId: SESSION, kind: "needs_you", at: "2026-11-09T10:00:00.000Z" } });
  }
  const report = await drainWebSink({ store: w.h.store, registry: w.registry, now: () => w.clock.ms, access: async () => ({ owner: false }), companyOf: async () => ORG, log: () => undefined }, { companyId: ORG, maxItems: 100, deadlineMs: w.clock.ms + 1000 });
  expect(report).toMatchObject({ people: 40, sent: 40, complete: false });
  expect((await w.h.store.query({ pk: "NOTIFY_PENDING" })).items).toHaveLength(10);
});

it("shares the notification deadline across targets instead of resetting it per send", async () => {
  const { host, ORG, OWNER_ID, SESSION, CONVERSATION } = await import("../support/service-host.js");
  const { writeNotifyPrefs } = await import("../../packages/broker/src/core/notify/prefs.js");
  const w = await host();
  w.state.facts.workflow = { stage: "PLAN_REVIEW", state: "WAITING" };
  await w.sessions.refresh(ORG, SESSION);
  await writeNotifyPrefs({ store: w.h.store, now: () => new Date(w.clock.ms) }, ORG, OWNER_ID, { targets: [CONVERSATION, { ...CONVERSATION, space: "other" }].map((conversation) => ({ channel: conversation.channel, conversation })) });
  await w.h.store.put({ item: { pk: "NOTIFY_PENDING", sk: `${ORG}#${OWNER_ID}#${SESSION}#needs_you`, orgId: ORG, developerId: OWNER_ID, sessionId: SESSION, kind: "needs_you", at: "2026-11-09T10:00:00.000Z" } });
  const deliver = vi.spyOn(w.chat, "deliver").mockImplementation(async () => { w.clock.ms += 6; });
  await drainWebSink({ store: w.h.store, registry: w.registry, now: () => w.clock.ms, companyOf: async () => ORG, log: () => undefined }, { companyId: ORG, deadlineMs: w.clock.ms + 5 });
  expect(deliver).toHaveBeenCalledTimes(1);
});

it("C2: each company's pass reads its OWN due index, and the old shared index only for its one-time enrolment; a later pass never reads it again", async () => {
  const { host, ORG } = await import("../support/service-host.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const { TASK_ID } = await import("../support/merge-world.js");
  const { recoveryRowKey } = await import("../../packages/broker/src/core/merge/store.js");
  const { mergeDuePk } = await import("../../packages/broker/src/core/merge/merge-due.js");
  const w = await host();
  const otherId = "33333333-3333-4333-8333-333333333333";
  const original = (await w.h.store.get({ pk: `DEVTASK#${TASK_ID}`, sk: "META" }))!;
  await w.h.store.put({ item: { ...original, pk: `DEVTASK#${otherId}`, taskId: otherId, companyId: B } });
  const { coreTaskMarkKey } = await import("../../packages/broker/src/core-host/core-task-mark.js");
  // The core's mark names its company (`coreTaskMarkItem`): the enrolment reads ownership from it.
  await w.h.store.put({ item: { ...(await w.h.store.get(coreTaskMarkKey(TASK_ID)))!, ...coreTaskMarkKey(otherId), taskId: otherId, orgId: B } });
  await w.h.store.put({ item: { ...recoveryRowKey(otherId), taskId: otherId, kind: "tracking", nextAttemptAt: 0 } });
  const query = vi.spyOn(w.h.store, "query");
  const services = [ORG, B].map((companyId) => createBrokerCoreServices({ companyId, flow: { ...w.h.flow, deps: { ...w.h.deps, companyId } }, registry: w.registry,
    ciMode: async () => "their_ci_fix" as const, repository: w.world.host.repository, people: w.people, now: () => new Date(w.clock.ms) }));
  for (const service of services) expect(await service["merge-tracking"].pass({ budgetMs: 1000 })).toMatchObject({ attempted: 1 });
  // Each company enrolled only its own row, in its own partition.
  expect((await w.h.store.get(recoveryRowKey(TASK_ID)))?.["companyId"]).toBe(ORG);
  expect((await w.h.store.get(recoveryRowKey(otherId)))?.["companyId"]).toBe(B);
  expect(query.mock.calls.filter(([input]) => input.pk === "WORKFLOW_MERGE_RECOVERY")).toHaveLength(2);
  query.mockClear();
  w.clock.ms += 30 * 60_000;
  for (const service of services) expect(await service["merge-tracking"].pass({ budgetMs: 1000 })).toMatchObject({ attempted: 1 });
  expect(query.mock.calls.filter(([input]) => input.pk === "WORKFLOW_MERGE_RECOVERY")).toEqual([]);
  for (const companyId of [ORG, B]) expect(query.mock.calls.filter(([input]) => input.pk === mergeDuePk(companyId)).length).toBeGreaterThan(0);
});

it("C2 review: an enrolment whose store call throws keeps its place: the page is read again next pass, so no old row is passed over without an entry", async () => {
  const { host, ORG } = await import("../support/service-host.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const { TASK_ID } = await import("../support/merge-world.js");
  const { recoveryRowKey } = await import("../../packages/broker/src/core/merge/store.js");
  const { mergeDuePk } = await import("../../packages/broker/src/core/merge/merge-due.js");
  const { companyScoped, DocumentStoreError } = await import("@agentx/contracts");
  const w = await host();
  // The task's row as the old code wrote it: no due entry yet.
  const { dueSk, companyId, ...legacy } = (await w.h.store.get(recoveryRowKey(TASK_ID)))!;
  void dueSk; void companyId;
  await w.h.store.put({ item: legacy });
  for (const entry of (await w.h.store.query({ pk: mergeDuePk(ORG) })).items) await w.h.store.delete({ key: { pk: entry.pk, sk: entry.sk } });
  await w.h.store.delete({ key: { pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE" } });
  const transact = w.h.store.transact.bind(w.h.store);
  let refuse = true;
  const spy = vi.spyOn(w.h.store, "transact").mockImplementation(async (items) => {
    if (refuse && items.some((item) => item.kind === "put" && String((item.item as Record<string, unknown>)["pk"]) === mergeDuePk(ORG))) throw new DocumentStoreError("unavailable", "the store is unavailable");
    return await transact(items);
  });
  const service = createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, repository: w.world.host.repository, people: w.people, now: () => new Date(w.clock.ms) });
  await service["merge-tracking"].pass({ budgetMs: 1000 });
  expect((await w.h.store.get(recoveryRowKey(TASK_ID)))?.["dueSk"]).toBeUndefined();
  expect((await w.h.store.get({ pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE" }))?.["done"]).toBeUndefined();
  refuse = false;
  await service["merge-tracking"].pass({ budgetMs: 1000 });
  expect(typeof (await w.h.store.get(recoveryRowKey(TASK_ID)))?.["dueSk"]).toBe("string");
  expect((await w.h.store.get({ pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE" }))?.["done"]).toBe(true);
  spy.mockRestore();
});

it("delivers pending attention when no application summary reader is installed", async () => {
  const { host, ORG, SESSION, OWNER_ID, CONVERSATION } = await import("../support/service-host.js");
  const w = await host(); w.clock.ms = Date.now();
  await w.sessions.refresh(ORG, SESSION);
  w.state.facts.workflow = { stage: "PLAN_REVIEW", state: "WAITING" }; await w.sessions.refresh(ORG, SESSION);
  const deliver = vi.spyOn(w.chat, "deliver");
  await (await import("../../packages/broker/src/core/notify/prefs.js")).writeNotifyPrefs({ store: w.h.store, now: () => new Date(w.clock.ms) }, ORG, OWNER_ID, { targets: [{ channel: CONVERSATION.channel, conversation: CONVERSATION }] });
  const result = await drainWebSink({ store: w.h.store, registry: w.registry, now: () => w.clock.ms, companyOf: async () => ORG,
    access: async () => ({ owner: true }) }, { companyId: ORG, deadlineMs: w.clock.ms + 10000 });
  expect(result.sent).toBe(1); expect(deliver).toHaveBeenCalled();
});

import { feedbackWorld } from "../support/pr-feedback-world.js";
import { composeHostedPrFeedbackRoutes, servesPrFeedbackDecisions } from "../../packages/broker/src/core-host/pr-feedback-routes.js";
import * as trackingModule from "../../packages/broker/src/services/merge-tracking.js";
import * as edgesModule from "../../packages/broker/src/core/merge/repository-edges.js";

it.each([false, true])("cold hosted job propagates only a served base (%s) to its exact bounded tracking object", async served => {
  const w = await feedbackWorld();
  w.h.deps.access.ownerActing = async () => ({ actorId: w.task.ownerKey });
  w.h.deps.taskCapUsd = async () => 10;
  w.h.deps.taskSpendUsd = async () => 0;
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const services = createBrokerCoreServices({ companyId: w.h.deps.companyId, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_watch" as const, people: w.people, repository: w.deps.repository, now: () => new Date(w.clock.ms) });
  if (served) composeHostedPrFeedbackRoutes(w.h.deps);
  const tracking = vi.spyOn(trackingModule, "createMergeTrackingService");
  const edges = vi.spyOn(edgesModule, "createTaskRepositoryEdgesSeam");
  await services["merge-tracking"].pass({ budgetMs: 1000 });
  const deps = tracking.mock.calls.at(-1)![0].flow;
  const sibling = edges.mock.calls.at(-1)![0].flow;
  expect(deps).not.toBe(w.h.deps);
  expect(deps.store).not.toBe(w.h.deps.store);
  expect(servesPrFeedbackDecisions(deps)).toBe(served);
  expect(servesPrFeedbackDecisions(sibling as TaskFlowDeps)).toBe(false);
  expect(w.read).toHaveBeenCalledTimes(served ? 1 : 0);
  const task = await w.h.store.get(w.task);
  expect(task?.["workflow"]).toMatchObject(served ? { feedbackReview: { status: "COLLECTING" } } : { revision: w.task.workflow!.revision });
});

it("a cold hosted job with a missing spend seam never recovers a collecting paid review", async () => {
  const { collectPrFeedback } = await import("../../packages/broker/src/core/pr-feedback/collect.js");
  const { readTask } = await import("../../packages/broker/src/core/task-flow/reads.js");
  const { dispatchRowKey, dispatchPartition } = await import("../../packages/broker/src/core/task-flow/keys.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const w = await feedbackWorld();
  await collectPrFeedback(w.deps, w.task, w.budget);
  const before = (await readTask(w.h.deps, w.task.taskId))!;
  expect(before.workflow!.feedbackReview?.status).toBe("COLLECTING");
  await w.h.store.delete({ key: dispatchRowKey(w.h.deps.companyId, before.taskId, before.workflow!.revision) });
  w.h.deps.access.ownerActing = async () => ({ actorId: w.task.ownerKey });
  w.h.deps.taskCapUsd = async () => 10;
  delete w.h.deps.taskSpendUsd;
  composeHostedPrFeedbackRoutes(w.h.deps);
  expect(servesPrFeedbackDecisions(w.h.deps)).toBe(false);
  w.read.mockClear(); w.put.mockClear();
  const admit = vi.spyOn(w.h.deps.admission, "admit");
  const services = createBrokerCoreServices({ companyId: w.h.deps.companyId, flow: w.h.flow, registry: w.registry, people: w.people, repository: w.deps.repository, ciMode: async () => "their_ci_watch" as const, now: () => new Date(w.clock.ms) });
  expect(await services["merge-tracking"].pass({ budgetMs: 1000 })).toMatchObject({ attempted: 1 });
  expect((await w.h.store.query({ pk: dispatchPartition(w.h.deps.companyId) })).items).toEqual([]);
  expect((await readTask(w.h.deps, w.task.taskId))!.workflow).toMatchObject(before.workflow!);
  expect(w.read).not.toHaveBeenCalled(); expect(w.put).not.toHaveBeenCalled(); expect(admit).not.toHaveBeenCalled();
});

it("the deployed broker gives the core job services a company-scoped log sink (a failed merge-tracking pass was built and then dropped without one)", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../../packages/broker/src/aws/broker.ts", import.meta.url), "utf8");
  const call = /createHostedBrokerCoreServices\(\{[\s\S]*?\n {4}\}\),/u.exec(source)?.[0];
  expect(call).toContain("log: companyLog(companyId, brokerLogLine)");
});

it("a notice the one notifier still owes is remembered and told again by the notices pass, also once the session has left the sweep, and forgotten when nothing is owed", async () => {
  const { host, ORG } = await import("../support/service-host.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const w = await host();
  w.clock.ms = Date.now();
  const notify = vi.fn<(taskId: string) => Promise<{ sent: number; failed: number; owed: number }>>(async () => ({ sent: 0, failed: 1, owed: 1 }));
  const services = createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, summary: { facts: w.sessions.deps.facts, cost: w.sessions.deps.cost }, notification: { companyOf: async () => ORG }, notifier: { notify }, now: () => new Date(w.clock.ms) });
  await services["session-sweep"].pass({ budgetMs: 1000 });
  expect(notify).toHaveBeenCalled();
  // The refresh did not fail for it, and the task is written down as owed.
  const owedPk = `ORG#${ORG}#NOTIFY_OWED`;
  const owed = (await w.h.store.query({ pk: owedPk })).items;
  expect(owed).toHaveLength(1);
  // The session ends: it is no longer swept. The notices pass still comes back for the notice, and forgets it once nothing is owed.
  for (const row of (await w.h.store.query({ pk: "OPEN_AGENT_SESSIONS" })).items) await w.h.store.delete({ key: { pk: String(row["pk"]), sk: String(row["sk"]) } });
  notify.mockClear();
  notify.mockResolvedValue({ sent: 1, failed: 0, owed: 0 });
  await services["notify-deliver"].pass({ budgetMs: 1000 });
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith(owed[0]!["sk"]);
  expect((await w.h.store.query({ pk: owedPk })).items).toEqual([]);
});

it("C2: 150 open pull requests with task records of beta's size (about 40 KB): the pass runs a job per row, each on its own cap, none cut off, the never-read row first, and only the rows run have their records read", async () => {
  const { host, ORG } = await import("../support/service-host.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const { TASK_ID } = await import("../support/merge-world.js");
  const { recoveryRowKey } = await import("../../packages/broker/src/core/merge/store.js");
  const { coreTaskMarkKey } = await import("../../packages/broker/src/core-host/core-task-mark.js");
  const { makeDue } = await import("../support/merge-due.js");
  const { companyScoped } = await import("@agentx/contracts");
  const w = await host();
  const original = (await w.h.store.get({ pk: `DEVTASK#${TASK_ID}`, sk: "META" }))!;
  const mark = (await w.h.store.get(coreTaskMarkKey(TASK_ID)))!;
  // A task record on beta is 30 to 50 KB (its workflow, plan and history): the padding stands for that.
  const padding = "x".repeat(40_000);
  await w.h.store.put({ item: { ...original, padding } });
  for (let n = 0; n < 149; n++) {
    const id = `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
    await w.h.store.put({ item: { ...original, padding, pk: `DEVTASK#${id}`, taskId: id, workflow: { ...(original["workflow"] as Record<string, unknown>), taskId: id } } });
    await w.h.store.put({ item: { ...mark, ...coreTaskMarkKey(id), taskId: id } });
    await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: 0, lastAttemptAt: 1, quiet: 20 } });
    await makeDue(w.h.store, ORG, id, 0, "T");
  }
  // The real task's row was never read: woken (the publish step enrols a new pull request in the woken band).
  await makeDue(w.h.store, ORG, TASK_ID, 0, "W");
  await w.h.store.put({ item: { pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE", done: true, at: w.clock.ms } });
  const recordReads: string[] = [];
  const get = w.h.store.get.bind(w.h.store);
  vi.spyOn(w.h.store, "get").mockImplementation(async (key) => { if (key.pk.startsWith("DEVTASK#") && key.sk === "META") recordReads.push(key.pk); return await get(key); });
  const getMany = w.h.store.getMany.bind(w.h.store);
  vi.spyOn(w.h.store, "getMany").mockImplementation(async (keys) => { for (const key of keys) if (key.pk.startsWith("DEVTASK#") && key.sk === "META") recordReads.push(key.pk); return await getMany(keys); });
  const logs: Record<string, unknown>[] = [];
  const services = createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, repository: w.world.host.repository, people: w.people, now: () => new Date(w.clock.ms), log: (entry) => logs.push(entry) });
  const report = await services["merge-tracking"].pass({ budgetMs: 20_000 });
  // (The copies share the real task's pull request, so their own reads answer "not this task's" and count as failed passes: a failure of the copy, never of a cap.)
  const attempted = (report as { attempted: number }).attempted;
  expect(attempted).toBeGreaterThanOrEqual(2);
  expect(logs.filter((entry) => entry["event"] === "sweep.claim_failed" || entry["event"] === "sweep.settle_failed" || entry["outcome"] === "cut_before_commit" || entry["capHit"] === true || entry["error"] === "PassBudgetExhausted")).toEqual([]);
  // The real task's row was read first and settled.
  expect(await w.h.store.get(recoveryRowKey(TASK_ID))).toMatchObject({ attempts: 0, lastAttemptAt: w.clock.ms });
  expect(logs.find((entry) => entry["event"] === "merge job cost" && entry["taskId"] === TASK_ID)).toBeDefined();
  expect(logs.find((entry) => entry["event"] === "sweep.pass")).toMatchObject({ slots: MERGE_JOBS_AT_ONCE, attempted });
  // Only the rows run had their task records read.
  expect(new Set(recordReads).size).toBe(attempted);
});

it("C2 (the shared scan's review): another company's 900 due rows are never read by this company's pass, which reaches its own row in its first pass", async () => {
  const { host, ORG } = await import("../support/service-host.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const { TASK_ID } = await import("../support/merge-world.js");
  const { recoveryRowKey } = await import("../../packages/broker/src/core/merge/store.js");
  const { coreTaskMarkKey } = await import("../../packages/broker/src/core-host/core-task-mark.js");
  const { mergeDuePk } = await import("../../packages/broker/src/core/merge/merge-due.js");
  const { makeDue } = await import("../support/merge-due.js");
  const { companyScoped } = await import("@agentx/contracts");
  const w = await host();
  const other = "org_bbbbbbbbbbbbbbbbbbbbbb";
  const mark = (await w.h.store.get(coreTaskMarkKey(TASK_ID)))!;
  for (let n = 0; n < 900; n++) {
    const id = `0${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;
    await w.h.store.put({ item: { ...mark, ...coreTaskMarkKey(id), taskId: id, orgId: other } });
    await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: 0 } });
    await makeDue(w.h.store, other, id);
  }
  await makeDue(w.h.store, ORG, TASK_ID);
  await w.h.store.put({ item: { pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE", done: true, at: w.clock.ms } });
  const read: string[] = [];
  const query = w.h.store.query.bind(w.h.store);
  vi.spyOn(w.h.store, "query").mockImplementation(async (q) => { const page = await query(q); for (const item of page.items) read.push(`${q.pk}|${typeof item["taskId"] === "string" ? item["taskId"] : ""}`); return page; });
  const logs: Record<string, unknown>[] = [];
  const services = createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, repository: w.world.host.repository, people: w.people, now: () => new Date(w.clock.ms), log: (entry) => logs.push(entry) });
  expect(await services["merge-tracking"].pass({ budgetMs: 20_000 })).toMatchObject({ attempted: 1 });
  expect((await w.h.store.get(recoveryRowKey(TASK_ID)))?.["lastAttemptAt"]).toBe(w.clock.ms);
  expect(read.filter((entry) => entry.startsWith(`${mergeDuePk(other)}|`) || entry.startsWith("WORKFLOW_MERGE_RECOVERY|"))).toEqual([]);
  expect(logs.filter((entry) => entry["event"] === "sweep.read_failed" || entry["error"] === "PassBudgetExhausted")).toEqual([]);
});
