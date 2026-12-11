// A task's own record changing refreshes its session at once on the hosted broker, without the session sweep (core-session-stream.ts). The broker's core root is real (registry, runtime, milestone host, the broker's own
// job services, the ticket write-back); only the deployment's adapters (the fake world) and Linear (a fake GraphQL behind the fetch seam) are stand-ins. The stream records are the shape DynamoDB gives the notifier.
// What a person relies on: the plan card is not a minute behind; one company's change never does work for another; a repeated, late or out-of-order record changes nothing; a record for a session that ended or never
// was creates nothing; and with the trigger off or failing, the sweep still catches every session up.
import { marshall } from "@aws-sdk/util-dynamodb";
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { agentSessionKey, companyScoped, intakeItemIdOf, openAgentSessionKey, orgProjectCatalogKey, projectRevisionKey, type JsonValue, type OrgId, type Principal, type ProjectDefinition } from "@agentx/contracts";
import { createBrokerCoreRoot } from "../../packages/broker/src/aws/core-engine-root.js";
import { createHostedBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import type { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { createNotifierHandler } from "../../packages/broker/src/aws/developer-task-notifier.js";
import { invokeCoreTaskChanges, projectTaskChangeStream, taskChangeRecordOf } from "../../packages/broker/src/aws/core-session-stream.js";
import { projectChanges, sessionTargetsOf } from "../../packages/broker/src/core/sessions/projector.js";
import { coreAdapter } from "../../packages/broker/src/core-host/registry.js";
import { ingestIntake } from "../../packages/broker/src/core/intake/engine.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { SessionStore, taskSessionId } from "../../packages/broker/src/core/sessions/index.js";
import { createFakeWorld, FAKE_COMPANY, type FakeWorld } from "../support/core-host-fakes.js";
import { fakeLinearWrites } from "../support/fake-linear-writes.js";

const adapters = vi.hoisted(() => ({ modules: [] as unknown[] }));
vi.mock("../../packages/broker/src/core-host/code-modules.js", () => ({ codeAdapterModules: () => adapters.modules }));
vi.mock("../../packages/broker/src/core-host/hosted-modules.js", async (original) => ({ ...await original<object>(), hostedSecurityModules: () => [] }));

const A = FAKE_COMPANY as OrgId;
const B = "org_corehost00000000000b" as OrgId;
const secret = Buffer.alloc(32, 7);
const MEMBER = (1).toString(16).padStart(64, "0");
const ADMIN = (2).toString(16).padStart(64, "0");
const PROJECT: ProjectDefinition = {
  name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};
const TICKET = { system: "linear", id: "ENG-1", url: "https://linear.app/acme/issue/ENG-1/x" };

async function setup(options: { refresh?: "real" | "throws" | "absent" } = {}) {
  const world = createFakeWorld();
  const member: Principal = { companyId: A, personId: MEMBER, displayName: "Maya Lee", roles: ["member"], provider: "hosted" };
  const admin: Principal = { companyId: A, personId: ADMIN, displayName: "Ada Admin", roles: ["admin"], provider: "hosted" };
  const identity = coreAdapter({ point: "identity", name: "deployed", owner: "fake", create: () => ({
    capabilities: { interactiveSignIn: false, externalAccounts: false },
    authenticate: async () => ({ ok: false as const, reason: "refused" as const }),
    resolveExternalAccount: async () => undefined,
    getPrincipal: async (company: string, person: string) => (company === A && person === MEMBER ? member : company === A && person === ADMIN ? admin : undefined),
  }) });
  adapters.modules = world.modules.map((module) => (module.point === "identity" ? identity : module));
  const rows = new Map<string, Record<string, unknown>>();
  rows.set(`signin|COMPANY_MEMBER#${MEMBER}|COMPANY`, { pk: `COMPANY_MEMBER#${MEMBER}`, sk: "COMPANY", entityType: "COMPANY_MEMBERSHIP", personId: MEMBER, companyId: A, role: "member", joinedAt: "2026-10-01T00:00:00.000Z" });
  rows.set(`signin|${companyScoped(A, "MEMBERS")}|MEMBER#${MEMBER}`, { pk: companyScoped(A, "MEMBERS"), sk: `MEMBER#${MEMBER}`, entityType: "COMPANY_MEMBER_VIEW", personId: MEMBER, companyId: A, role: "member", joinedAt: "2026-10-01T00:00:00.000Z" });
  rows.set(`signin|COMPANY_MEMBER#${ADMIN}|COMPANY`, { pk: `COMPANY_MEMBER#${ADMIN}`, sk: "COMPANY", entityType: "COMPANY_MEMBERSHIP", personId: ADMIN, companyId: A, role: "admin", joinedAt: "2026-10-01T00:00:00.000Z" });
  rows.set(`signin|${companyScoped(A, "MEMBERS")}|MEMBER#${ADMIN}`, { pk: companyScoped(A, "MEMBERS"), sk: `MEMBER#${ADMIN}`, entityType: "COMPANY_MEMBER_VIEW", personId: ADMIN, companyId: A, role: "admin", joinedAt: "2026-10-01T00:00:00.000Z" });
  rows.set(`signin|DEVELOPER#${ADMIN}|META`, { pk: `DEVELOPER#${ADMIN}`, sk: "META", displayName: "Ada Admin" });
  rows.set(`state|ORG#${A}#MEMBER#${ADMIN}|PROJECT#payments`, { pk: `ORG#${A}#MEMBER#${ADMIN}`, sk: "PROJECT#payments", projectName: "payments", role: "developer" });
  rows.set(`signin|DEVELOPER#${MEMBER}|META`, { pk: `DEVELOPER#${MEMBER}`, sk: "META", displayName: "Maya Lee" });
  rows.set(`state|ORG#${A}#MEMBER#${MEMBER}|PROJECT#payments`, { pk: `ORG#${A}#MEMBER#${MEMBER}`, sk: "PROJECT#payments", projectName: "payments", role: "developer" });
  const client = { async send(command: unknown) {
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input as { TableName: string; Key: { pk: string; sk: string } };
      if (TableName === "signin" || TableName === "state") return { Item: rows.get(`${TableName}|${Key.pk}|${Key.sk}`) };
      return { Item: await world.store.get(Key) };
    }
    if (command instanceof QueryCommand) {
      const input = command.input as { ExpressionAttributeValues: Record<string, string> };
      const pk = input.ExpressionAttributeValues[":pk"]!;
      const items = [...rows.entries()].filter(([k]) => k.startsWith(`signin|${pk}|`)).map(([, row]) => row);
      return { Items: items, ScannedCount: items.length };
    }
    throw new Error("unexpected write");
  } };
  const linear = fakeLinearWrites();
  const logs: Array<Record<string, unknown>> = [];
  const refreshed: Array<{ companyId: string; changes: number }> = [];
  const root = createBrokerCoreRoot({
    env: {}, documentClient: client, stateTableName: "state", signInTableName: "signin", callbackSigningKey: secret.toString(), repositoryGrantKey: secret,
    codeModules: () => ({}) as never, repositoryCredential: async () => { throw new Error("unused"); }, origin: () => "https://api.example", log: (entry) => logs.push(entry),
    now: () => new Date(world.clock.now), ciReporting: { honest: true, ciMode: async () => "sandbox_only" as const },
    services: (companyId, flow, registry, wiring) => {
      const built = createHostedBrokerCoreServices({ companyId, flow, registry, ciMode: wiring.ciMode!, taskPeople: { documentClient: client, tableName: "state" }, ...(wiring.ticketMoments === true ? { ticketMoments: true } : {}), ...(wiring.threadMoments === true ? { threadMoments: true } : {}), ...(wiring.notifier === undefined ? {} : { notifier: wiring.notifier }), ...(wiring.notification === undefined ? {} : { notification: wiring.notification }) });
      const { "session-refresh": real, ...others } = built;
      const refresh = options.refresh === "throws" ? { pass: async () => { throw new Error("private cause"); } } : { pass: async (run: Parameters<typeof real.pass>[0]) => { refreshed.push({ companyId, changes: run.changes?.length ?? 0 }); return await real.pass(run); } };
      return { ...others, ...(options.refresh === "absent" ? {} : { "session-refresh": refresh }), "admission-hold-sweep": { pass: async () => ({}) } };
    },
    linearIntake: { connections: { connection: async () => ({ status: "connected", organizationId: "ws-acme", urlKey: "acme" }) as never, accessToken: async (company: string) => `tok-${company}` }, fetch: linear.fetch },
  });
  return { root, world, linear, logs, refreshed };
}
type Setup = Awaited<ReturnType<typeof setup>>;

async function registerProject(world: FakeWorld): Promise<void> {
  await world.store.put({ item: { ...projectRevisionKey(A, PROJECT.name, PROJECT.revision), entityType: "PROJECT", definition: JSON.parse(JSON.stringify(PROJECT)) as JsonValue } });
  await world.store.put({ item: { ...orgProjectCatalogKey(A, PROJECT.name), entityType: "PROJECT_CATALOG", latestRevision: PROJECT.revision } });
}

/** A ticket nobody linked waits; the member presses Start: a real task and its real session, as the hosted product makes them. */
async function started(s: Setup): Promise<{ taskId: string; sessionId: string }> {
  await registerProject(s.world);
  await s.root.intake!.seedTicketUpdates(A, "payments", MEMBER);
  const ports = await s.root.intake!.intakeFor(A);
  await ingestIntake(ports!, { orgId: A, project: "payments", channel: "tracker", externalRef: TICKET, title: "Refunds fail", actor: { kind: "unknown" } });
  const result = await s.root.intake!.start(A, "payments", intakeItemIdOf(TICKET.system, TICKET.id), MEMBER);
  if (result.outcome !== "started") throw new Error(`the ticket did not start: ${JSON.stringify(result)}`);
  return { taskId: result.taskId, sessionId: result.sessionId! };
}

type TaskRow = Record<string, unknown> & { workflow: Record<string, unknown> };
const taskRow = async (s: Setup, taskId: string): Promise<TaskRow> => (await s.world.store.get(taskKey(taskId)))! as unknown as TaskRow;
/** The task's own record moves to this stage and state (what the workflow does as it goes), and the stream says so the way DynamoDB does: both images, whole, with a record far larger than the broker needs. */
async function moveTask(s: Setup, taskId: string, stage: string, state: string, sequence: string): Promise<Record<string, unknown>> {
  const before = await taskRow(s, taskId);
  const after = { ...before, workflow: { ...before.workflow, stage, state }, updatedAt: new Date(s.world.clock.now).toISOString(), padding: "x".repeat(50_000) };
  await s.world.store.put({ item: after as never });
  return streamRecord(before, after, sequence);
}
const streamRecord = (before: Record<string, unknown> | undefined, after: Record<string, unknown>, sequence: string, eventName = "MODIFY"): Record<string, unknown> => ({
  eventID: `e-${sequence}`, eventName, eventSource: "aws:dynamodb",
  dynamodb: { ApproximateCreationDateTime: 1, Keys: marshall({ pk: after.pk, sk: after.sk }), NewImage: marshall(after, { removeUndefinedValues: true }), ...(before === undefined ? {} : { OldImage: marshall(before, { removeUndefinedValues: true }) }), SequenceNumber: sequence, StreamViewType: "NEW_AND_OLD_IMAGES" },
});
const sessionOf = async (s: Setup, sessionId: string) => (await new SessionStore(s.world.store).get(A, sessionId))!;
const planComments = (s: Setup) => s.linear.commentsOf(A).filter((entry) => entry.parent !== undefined && entry.body.startsWith("Plan ready for review"));
const deliver = (s: Setup, records: unknown[]) => s.root.handleEvent({ Records: records }, { remainingMs: 25_000 });
const sweep = (s: Setup) => s.root.app.handleScheduledJob({ source: "agentx.core-job", job: "session-sweep" });
const stepTo = (s: Setup, seconds = 120) => { s.world.clock.advance(seconds); };

describe("a task record's change refreshes its session at once, without the sweep", () => {
  it("the plan waits for review: the summary and the ticket's plan-ready moment follow the stream record, and the sweep after it finds nothing left to do", async () => {
    const s = await setup();
    const { taskId, sessionId } = await started(s);
    const first = await sessionOf(s, sessionId);
    stepTo(s);
    const record = await moveTask(s, taskId, "PLAN_REVIEW", "WAITING", "101");
    expect(planComments(s)).toHaveLength(0);
    const answer = await deliver(s, [record]);
    expect(answer).toEqual({ batchItemFailures: [], sessions: { records: 1, companies: 1, refreshed: 1, failed: 0, deferred: 0, unreadable: 0, ambiguous: 0, poisoned: 0 } });
    const after = await sessionOf(s, sessionId);
    expect(after.summary.status).toBe("needs_person");
    expect(after.summary.digest).not.toBe(first.summary.digest);
    expect(after.summaryRevision).toBe(first.summaryRevision + 1);
    expect(planComments(s)).toHaveLength(1);
    expect(s.refreshed).toEqual([{ companyId: A, changes: 1 }]);
    // The refresh keeps the stamp of the task's record it read on the open-list row, as the sweep does, so the sweep can skip the session while the task is as it was.
    const listed = await s.world.store.get(openAgentSessionKey(A, sessionId));
    expect(listed?.["taskId"]).toBe(taskId);
    expect(typeof listed?.["stamp"]).toBe("string");
    expect(typeof listed?.["fullAt"]).toBe("string");
    // The sweep runs after, as it does every minute: the stream path already did the work (and stamped the task's record), so the sweep changes nothing and tells nothing again.
    stepTo(s, 30);
    expect(await sweep(s)).toMatchObject({ companies: [{ companyId: A, outcome: "ran" }] });
    expect((await sessionOf(s, sessionId)).summaryRevision).toBe(after.summaryRevision);
    expect(planComments(s)).toHaveLength(1);
  });

  it("is idempotent: a record delivered twice, and an older record delivered after a newer one, change nothing more and tell nothing twice", async () => {
    const s = await setup();
    const { taskId, sessionId } = await started(s);
    stepTo(s);
    const planRecord = await moveTask(s, taskId, "PLAN_REVIEW", "WAITING", "201");
    const settled = await deliver(s, [planRecord]);
    const revision = (await sessionOf(s, sessionId)).summaryRevision;
    expect(settled).toMatchObject({ sessions: { refreshed: 1 } });
    // The same record again (an at-least-once stream), then an out-of-order older record (the task's row is still at the plan): the refresh reads the task's row, never the record, so each is a look and nothing else.
    const again = await deliver(s, [planRecord, planRecord]);
    // The repeated record finds the task's record at the stamp the first refresh kept: no full refresh at all (one row read and one stamp read).
    expect(again).toMatchObject({ sessions: { records: 2, refreshed: 0, failed: 0 } });
    const older = streamRecord(undefined, { ...(await taskRow(s, taskId)), workflow: { ...(await taskRow(s, taskId)).workflow, stage: "IMPLEMENT", state: "RUNNING" } }, "150", "INSERT");
    expect(await deliver(s, [older])).toMatchObject({ sessions: { refreshed: 0, failed: 0 } });
    const after = await sessionOf(s, sessionId);
    expect(after.summaryRevision).toBe(revision);
    expect(after.summary.status).toBe("needs_person");
    expect(planComments(s)).toHaveLength(1);
  });

  it("two writes that leave the task as it was cost one refresh; a real change after them still refreshes", async () => {
    const s = await setup();
    const { taskId, sessionId } = await started(s);
    stepTo(s);
    const first = await moveTask(s, taskId, "PLAN_REVIEW", "WAITING", "251");
    expect(await deliver(s, [first])).toMatchObject({ sessions: { refreshed: 1 } });
    const planned = await sessionOf(s, sessionId);
    // The same row written again (nothing the stamp follows moved), in a later batch: skipped on the stamp, nothing written, nothing told.
    const row = await taskRow(s, taskId);
    await s.world.store.put({ item: row as never });
    expect(await deliver(s, [streamRecord(row, row, "252")])).toMatchObject({ sessions: { refreshed: 0, failed: 0 } });
    expect((await sessionOf(s, sessionId)).summaryRevision).toBe(planned.summaryRevision);
    expect(planComments(s)).toHaveLength(1);
    // A real change of the task: its stamp moved, so the session is refreshed in full.
    stepTo(s);
    expect(await deliver(s, [await moveTask(s, taskId, "IMPLEMENT", "RUNNING", "253")])).toMatchObject({ sessions: { refreshed: 1, failed: 0 } });
    const moved = await sessionOf(s, sessionId);
    expect(moved.summaryRevision).toBe(planned.summaryRevision + 1);
    expect(moved.summary.status).not.toBe(planned.summary.status);
  });

  it("a record for a session that has ended, or never existed, writes nothing and brings back no row", async () => {
    const s = await setup();
    const { taskId, sessionId } = await started(s);
    stepTo(s);
    await deliver(s, [await moveTask(s, taskId, "MERGED", "COMPLETE", "301")]);
    const ended = await sessionOf(s, sessionId);
    expect(ended.endedAt).toBeDefined();
    expect(["succeeded", "failed", "cancelled"]).toContain(ended.summary.status);
    expect(await s.world.store.get(openAgentSessionKey(A, sessionId))).toBeUndefined();
    // The task's row is moved back to running (a stale record, a bad write): the ended session never reopens, and the open-list row does not come back.
    stepTo(s);
    const reopen = await moveTask(s, taskId, "IMPLEMENT", "RUNNING", "302");
    expect(await deliver(s, [reopen])).toMatchObject({ sessions: { failed: 0 } });
    const still = await sessionOf(s, sessionId);
    expect(still.summaryRevision).toBe(ended.summaryRevision);
    expect(still.endedAt).toBe(ended.endedAt);
    expect(await s.world.store.get(openAgentSessionKey(A, sessionId))).toBeUndefined();
    // A task of the company that has no session at all: nothing is made for it.
    const lonely = { ...(await taskRow(s, taskId)), taskId: "99999999-9999-4999-8999-999999999999", pk: "DEVTASK#99999999-9999-4999-8999-999999999999" };
    expect(await deliver(s, [streamRecord(undefined, lonely, "303", "INSERT")])).toMatchObject({ sessions: { refreshed: 1, failed: 0 } });
    expect(await new SessionStore(s.world.store).get(A, taskSessionId("99999999-9999-4999-8999-999999999999"))).toBeUndefined();
    expect(await s.world.store.get(agentSessionKey(A, taskSessionId("99999999-9999-4999-8999-999999999999"), "META"))).toBeUndefined();
    expect(await s.world.store.get(openAgentSessionKey(A, taskSessionId("99999999-9999-4999-8999-999999999999")))).toBeUndefined();
  });
});

describe("one company's record never does work for another", () => {
  it("a mixed batch gives each company only its own changes, and a record that names two owners reaches nobody", async () => {
    const seen = new Map<string, string[]>();
    const task = (company: string, id: string, extra: Record<string, unknown> = {}) => ({ pk: `DEVTASK#${id}`, sk: "META", entityType: "DEVELOPER_TASK", companyId: company, taskId: id, ...extra });
    const IDS = { a1: "aaaaaaaa-0000-4000-8000-000000000001", a2: "aaaaaaaa-0000-4000-8000-000000000002", b1: "bbbbbbbb-0000-4000-8000-000000000001", forged: "cccccccc-0000-4000-8000-000000000001" };
    const records = [
      streamRecord(task(A, IDS.a1), task(A, IDS.a1), "1"), streamRecord(task(B, IDS.b1), task(B, IDS.b1), "2"), streamRecord(task(A, IDS.a2), task(A, IDS.a2), "3"),
      // Its new image says A and its old image says B (or the reverse): no owner, so no company's work.
      streamRecord(task(B, IDS.forged), task(A, IDS.forged), "4"),
    ];
    const result = await projectTaskChangeStream({ Records: records }, async (companyId, changes) => {
      seen.set(companyId, changes.map((entry) => entry.key.pk));
      return { companyId, outcome: "ran" as const, report: { refreshed: changes.length, failed: 0 } };
    });
    expect(seen.get(A)).toEqual([`DEVTASK#${IDS.a1}`, `DEVTASK#${IDS.a2}`]);
    expect(seen.get(B)).toEqual([`DEVTASK#${IDS.b1}`]);
    expect(JSON.stringify([...seen.values()])).not.toContain(IDS.forged);
    expect(result).toMatchObject({ records: 4, companies: 2, refreshed: 3, ambiguous: 2 });
  });

  it("a company's retry is given only what is left of the batch's budget, never a fresh one; with nothing left it is not called", async () => {
    const id = "eeeeeeee-0000-4000-8000-000000000001";
    const row = { pk: `DEVTASK#${id}`, sk: "META", entityType: "DEVELOPER_TASK", companyId: A, taskId: id };
    let clock = 1_000_000;
    const given: number[] = [];
    // The first attempt takes 12 s and fails: the retry gets the 8 s left of a 20 s budget.
    const slow = async (companyId: string, _changes: unknown, leftMs: number) => { given.push(leftMs); clock += 12_000; return { companyId, outcome: given.length === 1 ? "failed" as const : "ran" as const }; };
    expect(await projectTaskChangeStream({ Records: [streamRecord(row, row, "1")] }, slow, { budgetMs: 20_000, nowMs: () => clock, retryDelayMs: 0 })).toMatchObject({ poisoned: 0, deferred: 0 });
    expect(given).toEqual([20_000, 8_000]);
    // A budget larger than the trigger's own cap is cut to it.
    given.length = 0;
    await projectTaskChangeStream({ Records: [streamRecord(row, row, "2")] }, slow, { budgetMs: 60_000, nowMs: () => clock, retryDelayMs: 0 });
    expect(given[0]).toBe(20_000);
    // The first attempt takes the whole budget: no retry is started, the company is counted deferred and left to the sweep.
    given.length = 0;
    const spent = async (companyId: string, _changes: unknown, leftMs: number) => { given.push(leftMs); clock += 20_000; return { companyId, outcome: "failed" as const }; };
    expect(await projectTaskChangeStream({ Records: [streamRecord(row, row, "3")] }, spent, { budgetMs: 20_000, nowMs: () => clock, retryDelayMs: 0 })).toMatchObject({ deferred: 1, poisoned: 0 });
    expect(given).toEqual([20_000]);
  });

  it("a task row whose two owner fields disagree stays ownerless after the notifier cuts it down, so it reaches nobody", async () => {
    const id = "dddddddd-0000-4000-8000-000000000001";
    const row = { pk: `DEVTASK#${id}`, sk: "META", entityType: "DEVELOPER_TASK", companyId: A, orgId: B, taskId: id };
    const slim = taskChangeRecordOf(streamRecord(row, row, "9"));
    expect(slim).toMatchObject({ dynamodb: { NewImage: { companyId: { S: A }, orgId: { S: B } } } });
    const refresh = vi.fn(async (companyId: string) => ({ companyId, outcome: "ran" as const }));
    expect(await projectTaskChangeStream({ Records: [slim] }, refresh)).toMatchObject({ records: 1, refreshed: 0, ambiguous: 1 });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("the raw change feed is built in production only where every consumer subscribes through companyChangeFeed", async () => {
    const { execFileSync } = await import("node:child_process");
    const { readFileSync } = await import("node:fs");
    const sites = execFileSync("git", ["grep", "-l", "-F", "new DynamoStreamChangeFeed(", "--", "packages"], { encoding: "utf8" }).trim().split("\n").filter((path) => path.includes("/src/") && !path.startsWith("packages/aws-adapters/"));
    expect(sites).toEqual(["packages/broker/src/aws/core-session-stream.ts"]);
    const source = readFileSync(sites[0]!, "utf8");
    expect(source.match(/\.subscribe\(/gu)).toHaveLength(1);
    expect(source).toMatch(/companyChangeFeed\(feed, companyId, [^\n]*\)\.subscribe\(/u);
  });

  it("A's task record, forged to name B, refreshes nothing of A's; and a change of B's handed straight to A's service does nothing", async () => {
    const s = await setup();
    const { taskId, sessionId } = await started(s);
    stepTo(s);
    const before = await sessionOf(s, sessionId);
    // The record of A's task, but the stream says it belongs to B: B's own refresh runs (B has no such session), and A's session is not touched.
    const row = await taskRow(s, taskId);
    const forged = { ...row, companyId: B, workflow: { ...row.workflow, stage: "PLAN_REVIEW", state: "WAITING" } };
    await s.world.store.put({ item: { ...row, workflow: forged.workflow } as never });
    await deliver(s, [streamRecord({ ...row, companyId: B }, forged, "401")]);
    expect((await sessionOf(s, sessionId)).summaryRevision).toBe(before.summaryRevision);
    expect(planComments(s)).toHaveLength(0);
    // The service is a second check: a change another company owns, handed to this company's service, selects no session.
    const runtime = await s.root.app.runtimeFor(A);
    const foreign = { sequence: "1", kind: "modify" as const, cause: "write" as const, key: { pk: `DEVTASK#${taskId}`, sk: "META" }, after: { pk: `DEVTASK#${taskId}`, sk: "META", entityType: "DEVELOPER_TASK", companyId: B, taskId } };
    expect(await runtime.services["session-refresh"]!.pass({ budgetMs: 10_000, changes: [foreign] })).toMatchObject({ refreshed: 0, failed: 0 });
    expect((await sessionOf(s, sessionId)).summaryRevision).toBe(before.summaryRevision);
  });
});

describe("the sweep stays the backstop", () => {
  it("with the trigger not wired, a failing trigger, or no record at all, the next sweep catches the session up and the stream answer is never failed", async () => {
    for (const refresh of ["absent", "throws"] as const) {
      const s = await setup({ refresh });
      const { taskId, sessionId } = await started(s);
      stepTo(s);
      const first = await sessionOf(s, sessionId);
      const record = await moveTask(s, taskId, "PLAN_REVIEW", "WAITING", "501");
      const answer = await deliver(s, [record]);
      // A failed trigger is counted and left to the sweep: the stream batch is not failed, so the outbox relay behind it is never held.
      expect(answer).toMatchObject({ batchItemFailures: [] });
      expect((await sessionOf(s, sessionId)).summaryRevision, refresh).toBe(first.summaryRevision);
      stepTo(s, 60);
      await sweep(s);
      expect((await sessionOf(s, sessionId)).summary.status, refresh).toBe("needs_person");
      expect(planComments(s), refresh).toHaveLength(1);
    }
    // Nothing was streamed at all (the projector is off): the sweep alone does the same.
    const off = await setup();
    const { taskId, sessionId } = await started(off);
    stepTo(off);
    await moveTask(off, taskId, "PLAN_REVIEW", "WAITING", "601");
    await sweep(off);
    expect((await sessionOf(off, sessionId)).summary.status).toBe("needs_person");
    expect(planComments(off)).toHaveLength(1);
  });
});

describe("the records the notifier forwards", () => {
  const task = (extra: Record<string, unknown> = {}) => ({ pk: "DEVTASK#t1", sk: "META", entityType: "DEVELOPER_TASK", companyId: A, taskId: "t1", ...extra });
  it("keeps only a task's own record that names its company, cut to a few fields (the plan and the workflow snapshot never travel)", () => {
    const slim = taskChangeRecordOf(streamRecord(task(), task({ sessionId: "ses_x", plan: "secret plan", workflow: { stage: "PLAN_REVIEW" }, title: "private title" }), "7"));
    const text = JSON.stringify(slim);
    expect(slim).toMatchObject({ eventName: "MODIFY", dynamodb: { SequenceNumber: "7", Keys: { pk: { S: "DEVTASK#t1" }, sk: { S: "META" } }, NewImage: { companyId: { S: A }, sessionId: { S: "ses_x" } } } });
    for (const private_ of ["secret plan", "PLAN_REVIEW", "private title"]) expect(text).not.toContain(private_);
    expect(JSON.stringify(taskChangeRecordOf(slim))).toBe(text);
  });
  it.each([
    ["a removal", streamRecord(task(), task(), "1", "REMOVE")],
    ["another row of the task", streamRecord(task({ sk: "PLAN#1" }), task({ sk: "PLAN#1" }), "1")],
    ["a legacy install's task, with no company", streamRecord(task({ companyId: undefined }), task({ companyId: undefined }), "1")],
    ["a company that is not one", streamRecord(task({ companyId: "bad" }), task({ companyId: "bad" }), "1")],
    ["a task id that is not its key's", streamRecord(task(), task({ taskId: "t2" }), "1")],
    ["a pointer", streamRecord(task(), task({ entityType: "DEVELOPER_TASK_POINTER" }), "1")],
    ["an outbox insert", { eventSource: "aws:dynamodb", eventName: "INSERT", dynamodb: { SequenceNumber: "1", NewImage: { pk: { S: `ORG#${A}#OUTBOX#x` }, outboxState: { S: `PENDING#${A}` } } } }],
    ["a record with no sequence", { ...streamRecord(task(), task(), "1"), dynamodb: { ...(streamRecord(task(), task(), "1").dynamodb as object), SequenceNumber: undefined } }],
  ])("refuses %s", (_name, record) => { expect(taskChangeRecordOf(record)).toBeUndefined(); });
});

describe("the notifier forwards task changes on a call of their own", () => {
  const task = { pk: "DEVTASK#t1", sk: "META", entityType: "DEVELOPER_TASK", companyId: A, taskId: "t1", title: "private title" };
  const outbox = { eventSource: "aws:dynamodb", eventName: "INSERT", dynamodb: { SequenceNumber: "20", NewImage: { pk: { S: `ORG#${A}#OUTBOX#x` }, outboxState: { S: `PENDING#${A}` } } } };
  const harness = (relayCoreTaskChanges: ((records: unknown[], remainingMs?: number) => Promise<unknown>) | undefined, relayCoreOutbox = vi.fn<(records: unknown[]) => Promise<{ batchItemFailures: Array<{ itemIdentifier: string }> }>>(async () => ({ batchItemFailures: [] }))) => {
    const logs: Array<Record<string, unknown>> = [];
    const handle = createNotifierHandler({
      documentClient: { send: async () => ({}) }, tableName: "state", enqueue: async () => undefined, retryLater: async () => undefined, post: async () => ({ ts: "1" }),
      now: () => Date.now(), log: (entry) => logs.push(entry), deliveryFailed: () => undefined, relayCoreOutbox,
      ...(relayCoreTaskChanges === undefined ? {} : { relayCoreTaskChanges: relayCoreTaskChanges as never }),
    });
    return { handle, logs, relayCoreOutbox };
  };

  it("sends the cut-down task record in its own call, beside the outbox relay, with the function's time left", async () => {
    const calls: Array<{ records: unknown[]; remainingMs: number | undefined }> = [];
    const h = harness(async (records, remainingMs) => { calls.push({ records, remainingMs }); return { records: 1 }; });
    const answer = await h.handle({ Records: [streamRecord(task, { ...task, plan: "private plan" }, "10"), outbox] }, { getRemainingTimeInMillis: () => 21_000 });
    expect(answer).toEqual({ batchItemFailures: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.remainingMs).toBe(21_000);
    expect(calls[0]!.records).toEqual([taskChangeRecordOf(streamRecord(task, task, "10"))]);
    expect(JSON.stringify(calls)).not.toContain("private plan");
    expect(h.relayCoreOutbox).toHaveBeenCalledOnce();
    expect(h.relayCoreOutbox.mock.calls[0]![0]).toEqual([outbox]);
    expect(h.logs).toContainEqual({ event: "developer_notifier.task_changes", records: 1 });
  });

  it("answers the batch only after the broker call has answered, so a frozen function never drops the call", async () => {
    let answered = false;
    const h = harness(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); answered = true; return { records: 1 }; });
    await h.handle({ Records: [streamRecord(task, task, "11")] });
    expect(answered).toBe(true);
  });

  it("a refresh that fails is logged and never fails the batch, and an outbox failure is never repeated by it", async () => {
    const h = harness(async () => { throw new Error("private cause"); }, vi.fn<(records: unknown[]) => Promise<{ batchItemFailures: Array<{ itemIdentifier: string }> }>>(async () => ({ batchItemFailures: [{ itemIdentifier: "20" }] })));
    const answer = await h.handle({ Records: [streamRecord(task, task, "10"), outbox] });
    expect(answer).toEqual({ batchItemFailures: [{ itemIdentifier: "20" }] });
    expect(h.logs).toContainEqual({ event: "developer_notifier.task_changes_failed", records: 1 });
    expect(JSON.stringify(h.logs)).not.toContain("private");
  });

  it("calls nothing for a batch with no task change, and nothing where no broker is wired", async () => {
    const forward = vi.fn(async () => undefined);
    await harness(forward).handle({ Records: [outbox] });
    expect(forward).not.toHaveBeenCalled();
    const unwired = harness(undefined);
    expect(await unwired.handle({ Records: [streamRecord(task, task, "10")] })).toEqual({ batchItemFailures: [] });
  });
});

describe("the broker call for task changes", () => {
  const record = taskChangeRecordOf(streamRecord({ pk: "DEVTASK#t1", sk: "META", entityType: "DEVELOPER_TASK", companyId: A, taskId: "t1" }, { pk: "DEVTASK#t1", sk: "META", entityType: "DEVELOPER_TASK", companyId: A, taskId: "t1" }, "5"))!;
  const reply = (body: unknown) => ({ StatusCode: 200, Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ ...(body as object), requestId: "core-engine" }) })) });
  const client = (send: unknown) => ({ send }) as Pick<LambdaClient, "send">;
  const counts = { records: 1, companies: 1, refreshed: 1, failed: 0, deferred: 0, unreadable: 0, ambiguous: 0, poisoned: 0 };

  it("sends the records once, synchronously, with an abort budget, and reads the counts back", async () => {
    const send = vi.fn(async () => reply({ batchItemFailures: [], sessions: counts }));
    expect(await invokeCoreTaskChanges(client(send), "broker", [record], 25_000)).toEqual(counts);
    const [command, options] = send.mock.calls[0] as unknown as [InvokeCommand, { abortSignal: AbortSignal }];
    expect(command.input).toMatchObject({ FunctionName: "broker", InvocationType: "RequestResponse" });
    expect(JSON.parse((command.input.Payload as Buffer).toString("utf8"))).toEqual({ Records: [record] });
    expect(options.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it("refuses any record that is not a task change, an empty or oversized batch, and any answer that is not the fixed shape, in fixed words", async () => {
    const send = vi.fn();
    const outbox = { eventSource: "aws:dynamodb", eventName: "INSERT", dynamodb: { SequenceNumber: "1", NewImage: { pk: { S: `ORG#${A}#OUTBOX#x` }, outboxState: { S: "PENDING" } } } };
    for (const records of [[], [outbox], [record, outbox], Array.from({ length: 101 }, () => record)]) await expect(invokeCoreTaskChanges(client(send), "broker", records)).rejects.toThrow(/^core session refresh unavailable$/u);
    expect(send).not.toHaveBeenCalled();
    for (const response of [
      { ...reply({ batchItemFailures: [] }), StatusCode: 202 }, { ...reply({ batchItemFailures: [] }), FunctionError: "private cause" }, { StatusCode: 200, Payload: Buffer.from("private payload") },
      reply({ batchItemFailures: [{ itemIdentifier: "5" }] }), reply({ batchItemFailures: [], sessions: { ...counts, extra: "private" } }), reply({ batchItemFailures: [], unexpected: "private" }),
    ]) await expect(invokeCoreTaskChanges(client(async () => response), "broker", [record])).rejects.toThrow(/^core session refresh unavailable$/u);
    await expect(invokeCoreTaskChanges(client(async () => { throw new Error("private network cause"); }), "broker", [record])).rejects.toThrow(/^core session refresh unavailable$/u);
  });
});

describe("the projector's targets and allowance", () => {
  const A1 = "aaaaaaaa-0000-4000-8000-000000000001";
  const change = (company: string, id: string, extra: Record<string, unknown> = {}, sk = "META") => ({ sequence: "1", kind: "modify" as const, cause: "write" as const, key: { pk: `DEVTASK#${id}`, sk }, after: { pk: `DEVTASK#${id}`, sk, entityType: "DEVELOPER_TASK", companyId: company, taskId: id, ...extra } });

  it("a task's own record that names no session is about the one session its id gives; a record that names one is about that one; another row of the task is about neither", () => {
    expect(sessionTargetsOf([change(A, A1)])).toEqual([{ orgId: A, sessionId: taskSessionId(A1) }]);
    expect(sessionTargetsOf([change(A, A1, { sessionId: "ses_named" })])).toEqual([{ orgId: A, sessionId: "ses_named" }]);
    expect(sessionTargetsOf([change(A, A1, {}, "PLAN#1")])).toEqual([]);
    expect(sessionTargetsOf([change(A, A1, { entityType: "DEVELOPER_TASK_POINTER" })])).toEqual([]);
  });

  it("a company's narrowing keeps only its own changes, and an allowance that runs out defers the rest to the sweep", async () => {
    const mixed = [change(A, A1), change(B, "bbbbbbbb-0000-4000-8000-000000000001")];
    expect(sessionTargetsOf(mixed, A).map((target) => target.orgId)).toEqual([A]);
    const refreshed: string[] = [];
    const deps = { store: { get: async (key: { pk: string }) => { refreshed.push(key.pk); return undefined; } } } as never;
    const room = [true, false];
    const result = await projectChanges(deps, [change(A, A1), change(A, "aaaaaaaa-0000-4000-8000-000000000002")], { companyId: A, concurrency: 1, hasRoom: () => room.shift() ?? false });
    expect(result).toEqual({ refreshed: 1, failed: 0, deferred: 1 });
    expect(refreshed).toHaveLength(1);
  });
});
