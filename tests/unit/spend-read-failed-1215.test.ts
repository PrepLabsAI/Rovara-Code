// Beta 2026-12-15 (INC-67DBDCD8): one slow read of the model gateway (the company's per-task limit, 4 seconds, one try, fail closed) ended a run for good with "this task's spending could not be worked out". Money stays fail
// closed (no run starts without a real reading), but a read that FAILED (no answer in time, a dropped connection, a 5xx) is told apart from a figure that was read and cannot be used:
//   - each gateway read (task limit, run price, rate quote) is asked once more, quickly, within a bounded time;
//   - the run-start gate asks again for the first few redeliveries before it stops the run, and then stops with words that say nothing of spending;
//   - a figure that is unusable still stops at once;
//   - the last good per-task-limit answer stands in for up to 10 minutes, only when a refresh fails (never over an answer that says the limit changed).
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Admission, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAllowAllAdmission } from "../../packages/broker/src/ports/policy-defaults.js";
import { MODEL_CHECK_REFRESH_FUNCTION_VARIABLE } from "../../packages/broker/src/aws/model-check-refresh.js";
import { answerCompanyTaskCap, companyTaskReadersFromBroker } from "../../packages/broker/src/aws/company-task-cap-request.js";
import { COMPANY_TASK_CAP_READ_FAILED, LAST_GOOD_FOR_MS, companyTaskFiguresReader, companyTaskFiguresStrictReader } from "../../packages/broker/src/core-host/company-task-cap-read.js";
import { GatewayAnswerUnusableError, GatewayReadFailedError, isReadFailure } from "../../packages/broker/src/core-host/gateway-read-retry.js";
import { runPriceReader } from "../../packages/broker/src/core-host/run-price-http.js";
import { previewRateQuoteReader } from "../../packages/broker/src/core-host/start-estimates-rate-read.js";
import { createHostedAdmission, createHostedLedger, type HostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";
import { RUN_START_ACTION, SPEND_READ_FAILED_STOP_REASON, SPEND_READ_RETRIES, SPEND_UNKNOWN_STOP_REASON } from "../../packages/broker/src/core/task-flow/money-stop.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { OperationRecord, WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { taskKeySigner } from "../../packages/broker/src/core-host/gateway-model-access.js";
import { COMPANY_A } from "../support/session-machines-world.js";
import { signingWorld, claimVector } from "../support/model-gateway.js";
import { localSigner } from "../support/developer-fakes.js";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { USAGE_CHECKPOINTS_FEATURE } from "@agentx/contracts";

const A = COMPANY_A;
const GATEWAY = "https://gateway.example.test";
const FUNCTION = "agentx-test-broker-model-access";
const hangsUntilAborted = (signal: AbortSignal | null | undefined): Promise<Response> => new Promise((_resolve, reject) => { signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); });

describe("the gateway's per-task limit read: a read that failed is asked once more, an unusable answer is not", () => {
  const w = signingWorld();
  const v = claimVector();
  const answer = { version: 1, company: A, project: "web", taskCapMicros: 2_000_000 };
  const strict = (fetchImpl: typeof fetch, timeoutMs = 40) => companyTaskFiguresStrictReader({ gatewayUrl: GATEWAY, issuer: v.iss, signer: w.signer, fetch: fetchImpl, timeoutMs, retryPauseMs: 1 });

  it("a timeout is retried, and the second try's answer is the figure", async () => {
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => (++calls === 1 ? hangsUntilAborted(init?.signal) : new Response(JSON.stringify(answer)))) as unknown as typeof fetch;
    const started = Date.now();
    expect(await strict(fetchImpl)(A, "web")).toEqual({ capMicros: 2_000_000, defaultMicros: undefined });
    expect(calls).toBe(2);
    // Bounded: two tries and the pause take at most twice one try's time (plus slack for the machine).
    expect(Date.now() - started).toBeLessThan(40 * 2 + 400);
  });

  it("a 503 and a dropped connection are each retried once", async () => {
    for (const first of [async () => new Response("busy", { status: 503 }), async () => { throw new Error("socket hang up"); }]) {
      let calls = 0;
      const fetchImpl = (async () => (++calls === 1 ? first() : new Response(JSON.stringify(answer)))) as unknown as typeof fetch;
      expect((await strict(fetchImpl)(A, "web")).capMicros).toBe(2_000_000);
      expect(calls).toBe(2);
    }
  });

  it("repeated failure throws a READ failure (asked once more, no more), so the gate can ask again later", async () => {
    let calls = 0;
    const fetchImpl = (async () => { calls += 1; return new Response("busy", { status: 503 }); }) as unknown as typeof fetch;
    const error = await strict(fetchImpl)(A, "web").catch((caught: unknown) => caught);
    expect(error).toMatchObject({ message: COMPANY_TASK_CAP_READ_FAILED });
    expect(isReadFailure(error)).toBe(true);
    expect(calls).toBe(2);
  });

  it("a figure that was read and cannot be used stops at once: not retried, and not a READ failure", async () => {
    const unusable: Array<[string, () => Response]> = [
      ["404", () => new Response("{}", { status: 404 })], ["401", () => new Response("{}", { status: 401 })], ["not json", () => new Response("nope")], ["negative", () => new Response(JSON.stringify({ ...answer, taskCapMicros: -1 }))],
      ["another company", () => new Response(JSON.stringify({ ...answer, company: "org_bbbbbbbbbbbbbbbbbbbb" }))], ["extra key", () => new Response(JSON.stringify({ ...answer, extra: 1 }))],
    ];
    for (const [name, respond] of unusable) {
      let calls = 0;
      const fetchImpl = (async () => { calls += 1; return respond(); }) as unknown as typeof fetch;
      const error = await strict(fetchImpl)(A, "web").catch((caught: unknown) => caught);
      expect(error, name).toMatchObject({ message: COMPANY_TASK_CAP_READ_FAILED });
      expect(isReadFailure(error), name).toBe(false);
      expect(calls, name).toBe(1);
    }
  });
});

describe("the last good per-task-limit answer (the broker's own, lenient reader): used only when a refresh fails", () => {
  const w = signingWorld();
  const v = claimVector();
  const body = (taskCapMicros: number | null) => new Response(JSON.stringify({ version: 1, company: A, project: "web", taskCapMicros }));
  function reader(respond: () => Promise<Response>) {
    const clock = { now: 1_000_000 };
    const read = companyTaskFiguresReader({ gatewayUrl: GATEWAY, issuer: v.iss, signer: w.signer, fetch: respond, now: () => clock.now, timeoutMs: 30, retryPauseMs: 1 });
    return { clock, read };
  }

  it("a failed refresh serves the last good figure for 10 minutes, then none; a refresh that answers with another figure wins at once", async () => {
    let mode: "ok" | "down" | "changed" | "bad" = "ok";
    const { clock, read } = reader(async () => (mode === "down" ? new Response("busy", { status: 503 }) : mode === "changed" ? body(500_000) : mode === "bad" ? new Response("nope") : body(2_000_000)));
    expect((await read(A, "web")).capMicros).toBe(2_000_000);
    mode = "down";
    clock.now += 31_000;
    expect((await read(A, "web")).capMicros).toBe(2_000_000);
    clock.now += LAST_GOOD_FOR_MS - 60_000;
    expect((await read(A, "web")).capMicros).toBe(2_000_000);
    // The limit changed: the refresh says so, and that figure wins (and becomes the last good one).
    mode = "changed";
    clock.now += 31_000;
    expect((await read(A, "web")).capMicros).toBe(500_000);
    mode = "down";
    clock.now += 31_000;
    expect((await read(A, "web")).capMicros).toBe(500_000);
    // Past ten minutes from the last good read: nothing stands in.
    clock.now += LAST_GOOD_FOR_MS + 1_000;
    expect((await read(A, "web")).capMicros).toBeUndefined();
  });

  it("an answer that was received and is unusable is no failed refresh: the last good figure does not stand in for it", async () => {
    let mode: "ok" | "bad" = "ok";
    const { clock, read } = reader(async () => (mode === "bad" ? new Response("nope") : body(2_000_000)));
    expect((await read(A, "web")).capMicros).toBe(2_000_000);
    mode = "bad";
    clock.now += 31_000;
    expect((await read(A, "web")).capMicros).toBeUndefined();
  });
});

describe("the dispatcher's company-budget reader: a read that failed is told from one that cannot be used, and the last good answer stands in", () => {
  const ENVIRONMENT = { [MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]: FUNCTION, ROVARA_CORE_MODEL_GATEWAY_URL: GATEWAY };
  const reply = (body: unknown) => ({ StatusCode: 200, Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify(body) })) });
  function dispatcher(send: (command: unknown) => Promise<unknown>) {
    const clock = { now: 5_000_000 };
    const lines: Array<Record<string, unknown>> = [];
    const readers = companyTaskReadersFromBroker(ENVIRONMENT, {}, (entry) => { lines.push(entry); }, { client: { send } as never, now: () => clock.now })!;
    return { clock, lines, readers };
  }
  const timeout = () => Object.assign(new Error("timed out"), { name: "TimeoutError" });

  it("a helper timeout or a gateway read that failed throws a READ failure; a refused question or an unusable answer does not; each line carries the task", async () => {
    const cases: Array<[string, () => Promise<unknown>, boolean]> = [
      ["helper timeout", async () => { throw timeout(); }, true], ["invoke failed", async () => ({ StatusCode: 502, Payload: Buffer.from("{}") }), true],
      ["gateway read failed", async () => reply({ state: "unknown", reason: "read_failed" }), true],
      ["gateway answer unusable", async () => reply({ state: "unknown", reason: "unreadable" }), false], ["task not found", async () => reply({ state: "unknown", reason: "task_not_found" }), false],
      ["bad answer", async () => ({ StatusCode: 200, Payload: Buffer.from("nope") }), false],
    ];
    for (const [name, send, readFailed] of cases) {
      const d = dispatcher(send);
      const error = await d.readers.cap(A, "web", "t-1").catch((caught: unknown) => caught);
      expect(error, name).toMatchObject({ message: COMPANY_TASK_CAP_READ_FAILED });
      expect(isReadFailure(error), name).toBe(readFailed);
      expect(d.lines[0], name).toMatchObject({ event: "dispatch.company_task_cap_unknown", companyId: A, taskId: "t-1" });
    }
  });

  it("serves the last good answer of the same company and project (another task's too) when a refresh fails, for 10 minutes, and says so in a line", async () => {
    let mode: "ok" | "timeout" | "gone" | "changed" = "ok";
    const d = dispatcher(async () => (mode === "timeout" ? Promise.reject(timeout()) : mode === "gone" ? reply({ state: "unknown", reason: "task_not_found" }) : reply({ state: "known", capMicros: mode === "changed" ? 100 : 2_000_000, defaultMicros: null })));
    expect(await d.readers.cap(A, "web", "t-1")).toBe(2_000_000);
    mode = "timeout";
    d.clock.now += 31_000;
    expect(await d.readers.cap(A, "web", "t-1")).toBe(2_000_000);
    expect(await d.readers.cap(A, "web", "t-2")).toBe(2_000_000);
    expect(d.lines).toContainEqual(expect.objectContaining({ event: "dispatch.company_task_cap_last_good_used", companyId: A, taskId: "t-2" }));
    // Not for a question the helper refused (the task is not the company's): that is no failed refresh.
    mode = "gone";
    d.clock.now += 31_000;
    await expect(d.readers.cap(A, "web", "t-3")).rejects.toThrow(COMPANY_TASK_CAP_READ_FAILED);
    // A refresh that says the limit changed wins.
    mode = "changed";
    expect(await d.readers.cap(A, "web", "t-4")).toBe(100);
    // Ten minutes after the last good read, nothing stands in.
    mode = "timeout";
    d.clock.now += LAST_GOOD_FOR_MS + 1_000;
    await expect(d.readers.cap(A, "web", "t-5")).rejects.toMatchObject({ readFailed: true });
  });

  it("the last good answer never crosses to another company or project, and one check asks the helper once while it stands in", async () => {
    const B = "org_bbbbbbbbbbbbbbbbbbbb";
    let mode: "ok" | "timeout" = "ok";
    let sends = 0;
    const d = dispatcher(async () => { sends += 1; return mode === "timeout" ? Promise.reject(timeout()) : reply({ state: "known", capMicros: 2_000_000, defaultMicros: 1_000_000 }); });
    expect(await d.readers.cap(A, "web", "t-1")).toBe(2_000_000);
    mode = "timeout";
    d.clock.now += 31_000;
    // Another company, or another project of the same company, has no last good answer of its own: the failure stands.
    await expect(d.readers.cap(B, "web", "t-1")).rejects.toMatchObject({ readFailed: true });
    await expect(d.readers.cap(A, "api", "t-1")).rejects.toMatchObject({ readFailed: true });
    sends = 0;
    // The same company and project: the hard cap, the cap and the default of one check are one ask of the helper.
    expect(await d.readers.cap(A, "web", "t-1")).toBe(2_000_000);
    expect(await d.readers.default(A, "web", "t-1")).toBe(1_000_000);
    expect(await d.readers.cap(A, "web", "t-1")).toBe(2_000_000);
    expect(sends).toBe(1);
    // A few seconds on, it is asked again (and a refresh that answers wins).
    mode = "ok";
    d.clock.now += 11_000;
    expect(await d.readers.cap(A, "web", "t-1")).toBe(2_000_000);
    expect(sends).toBe(2);
  });

  it("the helper says unreadable for an answer it cannot use, and read_failed for any other way of not getting one (a failed read, a failed signature, a store that fails)", async () => {
    const store = new MemoryDocumentStore();
    const taskId = randomUUID();
    await store.put({ item: { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: A, project: "web" } });
    const deps = (failure: Error) => ({ store: async () => store, figures: () => async () => { throw failure; } });
    const event = { source: "agentx.company-task-cap", companyId: A, taskId, project: "web" };
    expect(await answerCompanyTaskCap(event, deps(new GatewayReadFailedError("x")))).toEqual({ state: "unknown", reason: "read_failed" });
    expect(await answerCompanyTaskCap(event, deps(new Error("x")))).toEqual({ state: "unknown", reason: "read_failed" });
    expect(await answerCompanyTaskCap(event, deps(new GatewayAnswerUnusableError("x")))).toEqual({ state: "unknown", reason: "unreadable" });
  });
});

describe("the run price and the rate quote reads: one quick retry of a read that failed, none for an unusable answer", () => {
  const w = signingWorld();
  const price = { companyId: A, model: "company-alias", provider: "bedrock", sourceId: "operator-ai", connectionRevision: "r1", catalogModel: "zai.glm-5", snapshotHash: "a".repeat(64), snapshotVersion: 7, inputUsdPerMillion: 10, outputUsdPerMillion: 40, cacheWriteUsdPerMillion: 30, cacheReadUsdPerMillion: 2, expiresAt: Date.now() + 300_000 };
  const priceReader = (fetchImpl: typeof fetch) => runPriceReader({ gatewayUrl: GATEWAY, issuer: "https://install.example/v1/auth", signer: w.signer, fetch: fetchImpl, timeoutMs: 40, retryPauseMs: 1 });

  it("run price: a timeout is retried and then read; two failures are no price; an unusable body is no price after ONE try", async () => {
    let calls = 0;
    expect(await priceReader((async (_u: unknown, init?: RequestInit) => (++calls === 1 ? hangsUntilAborted(init?.signal) : Response.json({ runPrice: price }))))(A, "company-alias")).toEqual(price);
    expect(calls).toBe(2);
    calls = 0;
    expect(await priceReader((async () => { calls += 1; return new Response("busy", { status: 503 }); }))(A, "company-alias")).toBeUndefined();
    expect(calls).toBe(2);
    calls = 0;
    expect(await priceReader((async () => { calls += 1; return Response.json({ runPrice: { ...price, model: "other" } }); }))(A, "company-alias")).toBeUndefined();
    expect(calls).toBe(1);
    calls = 0;
    expect(await priceReader((async () => { calls += 1; return new Response("{}", { status: 404 }); }))(A, "company-alias")).toBeUndefined();
    expect(calls).toBe(1);
  });

  const issuer = "https://api.example/v1/auth";
  const now = Date.parse("2026-11-18T12:00:00.000Z");
  const rateReader = (fetchImpl: typeof fetch) => previewRateQuoteReader({ gatewayUrl: GATEWAY, issuer, signer: taskKeySigner(localSigner()), now: () => now, fetch: fetchImpl, timeoutMs: 40, retryPauseMs: 1 });

  it("rate quote: a timeout or a 5xx is retried once; an unusable answer is a failed read after ONE try; 'not priced' is unchanged", async () => {
    let calls = 0;
    const missing = JSON.stringify({ state: "unavailable", reason: "missing_price" });
    expect(await rateReader((async (_u: unknown, init?: RequestInit) => (++calls === 1 ? hangsUntilAborted(init?.signal) : new Response(missing))))(A, "claude-sonnet-4-6")).toEqual({ state: "not_priced" });
    expect(calls).toBe(2);
    calls = 0;
    expect(await rateReader((async () => { calls += 1; return new Response("down", { status: 503 }); }))(A, "claude-sonnet-4-6")).toEqual({ state: "read_failed", transient: true });
    expect(calls).toBe(2);
    calls = 0;
    expect(await rateReader((async () => { calls += 1; return new Response("{}", { status: 401 }); }))(A, "claude-sonnet-4-6")).toEqual({ state: "read_failed" });
    expect(calls).toBe(1);
  });
});

describe("the run-start admission: a gateway read that failed is its own refusal; an unusable figure stays unknown spend", () => {
  const SETTINGS: HostedAdmissionSettings = { taskCapMicros: 25_000_000, companyDayCapMicros: 0 };
  const NOW = new Date("2026-12-15T10:00:00.000Z");
  async function admit(failure: Error) {
    const store = new MemoryDocumentStore();
    const ledger = createHostedLedger({ store, metering: { async price() { return null; }, async record() { throw new Error("unused"); } }, now: () => NOW });
    const taskId = randomUUID();
    await store.put({ item: { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: A, project: "web" } });
    const admission = createHostedAdmission({ settings: SETTINGS, store, ledger, now: () => NOW, runStopWired: true, projectTaskCap: async () => { throw failure; } });
    return admission.admit({ companyId: A, idempotencyKey: `${RUN_START_ACTION}:${randomUUID()}`, action: RUN_START_ACTION, projectName: "web", subject: { type: "task", id: taskId } });
  }
  it("refuses with spend_read_failed (and words about the pricing service) for a read failure, and with spend_unknown for anything else", async () => {
    expect(await admit(new GatewayReadFailedError("x"))).toMatchObject({ allowed: false, code: "spend_read_failed", message: SPEND_READ_FAILED_STOP_REASON });
    expect(await admit(new Error("the project's limit is not readable"))).toMatchObject({ allowed: false, code: "spend_unknown" });
  });
});

describe("the dispatcher's run-start gate: ask again for a read that failed, stop at once for an unusable figure", () => {
  const FEATURES = ["task.workflowMode", "task.structuredPlans", USAGE_CHECKPOINTS_FEATURE];
  const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
  /** A deployed-install flow whose run.start check refuses as `refusals` says, one answer per ask (the last one repeats); the rest is allowed. */
  function world(refusals: Array<{ code: string; message: string } | "allow">) {
    const base = createAllowAllAdmission();
    const asked: string[] = [];
    const admission: Admission = { ...base, async admit(request) {
      if (request.action !== RUN_START_ACTION) return base.admit(request);
      const next = refusals[Math.min(asked.length, refusals.length - 1)]!;
      asked.push(request.idempotencyKey);
      return next === "allow" ? { allowed: true } : { allowed: false, ...next };
    } };
    const lines: Array<Record<string, unknown>> = [];
    const h = createHarness({ companyId: COMPANY, machines: { features: FEATURES }, admission, extra: () => ({ moneyStop: { pollMs: 1_000, sleep: async () => undefined }, log: (entry: Record<string, unknown>) => { lines.push(entry); } }) });
    return { h, asked, lines };
  }
  async function toPlan(h: Harness) {
    await h.registerProject();
    const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Rename the flag", workflow: true, workflowPath: "FULL" });
    const drain = async (): Promise<void> => { for (let round = 0; round < 40; round += 1) { if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0 && round > 0) { h.clock.advance(20); if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0) return; } h.clock.advance(20); } };
    await drain();
    const workspace = (await h.store.get(workspaceKey(h.deps.companyId, started.task.workspaceId))) as unknown as WorkspaceRecord;
    const prepare = h.machines.delivered(workspace.machine!.machineId).at(-1)!;
    h.machines.finish(workspace.machine!.machineId, prepare.operationId);
    await h.flow.recordResult({ workspaceId: workspace.id, operationId: prepare.operationId, fence: 1, status: "SUCCEEDED", outcome: { kind: "prepared" } });
    await drain();
    return { started, workspace, drain };
  }
  const taskRuns = (h: Harness, workspace: WorkspaceRecord) => h.machines.delivered(workspace.machine!.machineId).filter((invocation) => invocation.kind === "task");
  const operationsOf = async (h: Harness, workspace: WorkspaceRecord) => (await h.store.query({ pk: workspaceKey(workspace.companyId, workspace.id).pk, sk: { op: "beginsWith", prefix: "OPERATION#" } })).items as unknown as OperationRecord[];
  const READ_FAILED = { code: "spend_read_failed", message: SPEND_READ_FAILED_STOP_REASON };

  it("a read that failed twice and then answered starts the run: asked again, never stopped", async () => {
    const { h, asked, lines } = world([READ_FAILED, READ_FAILED, "allow"]);
    const { workspace } = await toPlan(h);
    expect(asked.length).toBeGreaterThanOrEqual(3);
    expect(taskRuns(h, workspace)).toHaveLength(1);
    expect((await operationsOf(h, workspace)).filter((operation) => operation.kind === "task")).toEqual([expect.not.objectContaining({ status: "CANCELLED" })]);
    // One line for each ask again, carrying the task and the operation.
    const retried = lines.filter((line) => line["event"] === "task_flow.run_start_read_failed");
    expect(retried).toHaveLength(2);
    expect(retried[0]).toMatchObject({ next: "retry", receiveCount: 1 });
    expect(typeof retried[0]!["taskId"]).toBe("string");
    expect(typeof retried[0]!["operationId"]).toBe("string");
  });

  it("a read that keeps failing stops the run after the redeliveries, with words that say nothing of spending, and starts no worker", async () => {
    const { h, asked, lines } = world([READ_FAILED]);
    const { started, workspace } = await toPlan(h);
    expect(asked).toHaveLength(SPEND_READ_RETRIES + 1);
    expect(taskRuns(h, workspace)).toEqual([]);
    const runs = (await operationsOf(h, workspace)).filter((operation) => operation.kind === "task");
    expect(runs).toEqual([expect.objectContaining({ status: "CANCELLED", stopReason: "spend_read_failed", error: SPEND_READ_FAILED_STOP_REASON })]);
    const view = await h.flow.get(h.owner, started.task.taskId);
    expect(view.workflow).toMatchObject({ state: "BLOCKED", blockReason: SPEND_READ_FAILED_STOP_REASON });
    expect(SPEND_READ_FAILED_STOP_REASON).not.toMatch(/spend|limit|budget|cost/iu);
    const last = lines.filter((line) => line["event"] === "task_flow.run_start_read_failed").at(-1);
    expect(last).toMatchObject({ next: "stop", receiveCount: SPEND_READ_RETRIES + 1, operationId: runs[0]!.id });
  });

  it("a figure that was read and cannot be used stops at once, with the unknown-spend words, asked once", async () => {
    const { h, asked } = world([{ code: "spend_unknown", message: "x" }]);
    const { workspace } = await toPlan(h);
    expect(asked).toHaveLength(1);
    expect(taskRuns(h, workspace)).toEqual([]);
    expect((await operationsOf(h, workspace)).filter((operation) => operation.kind === "task")).toEqual([expect.objectContaining({ status: "CANCELLED", stopReason: "spend_unknown", error: SPEND_UNKNOWN_STOP_REASON })]);
  });
});

void vi;
