// The next-call spend bound travels through the BROKER (the owner's decision 2026-12-07: only the broker signs for the model gateway; the dispatcher asks). Beta stopped every task with "spend_unknown" because the
// dispatcher built its own signing reader without the task key. These tests pin: the strict event, the broker's refusals (company, task, project), the dispatcher's fail-closed reader (every failure is unknown,
// each logged in fixed words) and, assembled the way the deployed function assembles it, a dispatcher with NO task key that still gets a known bound and starts the task.
import { isReadFailure } from "../../packages/broker/src/core-host/gateway-read-retry.js";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { OrgId } from "@agentx/contracts";
import type { InvokeCommand } from "@aws-sdk/client-lambda";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { MODEL_ACCESS_SOURCES } from "../../packages/broker/src/aws/model-check-refresh.js";
import { createModelAccessHandler, nextCallBoundDepsFromEnvironment, nextCallBoundHandler } from "../../packages/broker/src/aws/model-access-helper.js";
import { NEXT_CALL_BOUND_FUNCTION_VARIABLE, NEXT_CALL_BOUND_SOURCE, answerNextCallBound, nextCallBoundEventOf, nextCallReaderFromBroker, type NextCallBoundDeps } from "../../packages/broker/src/aws/next-call-bound-request.js";
import { dispatcherSecurityModules } from "../../packages/broker/src/aws/dispatcher-security-modules.js";
import { createDispatcherCoreHost, dispatcherStopInstance } from "../../packages/broker/src/aws/worker-machines/dispatcher-core.js";
import { runStopWiredFrom } from "../../packages/broker/src/core-host/hosted-modules.js";
import { RATE_READ_FAILED, previewRateReaderFromEnvironment } from "../../packages/broker/src/core-host/start-estimates-rate-read.js";
import { publishAgentModelChoice } from "../../packages/broker/src/core-host/stored-agent-model-choice.js";
import { RUN_START_ACTION } from "../../packages/broker/src/core/task-flow/money-stop.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { COMPANY_A, createSessionMachinesWorld } from "../support/session-machines-world.js";
import { FakeDynamoDb } from "../support/ports/dynamodb-fake.js";
import { FakeSqs } from "../support/ports/sqs-fake.js";
import { FakeS3 } from "../support/ports/aws-fakes.js";

const A = COMPANY_A;
const B = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const FUNCTION = "agentx-test-broker-model-access";
const ONE_CALL = 210_000;

async function seedTask(store: MemoryDocumentStore, input: { companyId: OrgId; project?: string }): Promise<string> {
  const taskId = randomUUID();
  await store.put({ item: { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: input.companyId, project: input.project ?? "web" } });
  return taskId;
}
const reply = (body: unknown) => ({ StatusCode: 200, Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify(body) })) });
const payloadOf = (command: InvokeCommand): Record<string, unknown> => JSON.parse(Buffer.from(command.input.Payload as Uint8Array).toString("utf8")) as Record<string, unknown>;

describe("the next-call-bound event", () => {
  it("names exactly a company and a task (and optionally the task's project), nothing else", () => {
    expect(nextCallBoundEventOf({ source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId: "t-1" })).toEqual({ companyId: A, taskId: "t-1" });
    expect(nextCallBoundEventOf({ source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId: "t-1", project: "web" })).toEqual({ companyId: A, taskId: "t-1", project: "web" });
    for (const bad of [undefined, null, "x", {}, { source: NEXT_CALL_BOUND_SOURCE }, { source: NEXT_CALL_BOUND_SOURCE, companyId: A }, { source: NEXT_CALL_BOUND_SOURCE, companyId: "org_x", taskId: "t" },
      { source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId: "../t" }, { source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId: "t", extra: 1 }, { source: "agentx.model-check-refresh", companyId: A, taskId: "t" }]) {
      expect(nextCallBoundEventOf(bad)).toBeUndefined();
    }
  });
});

describe("the broker's answer", () => {
  function broker(store: MemoryDocumentStore, reader: ReturnType<NextCallBoundDeps["reader"]>) {
    const asked: Array<unknown[]> = [];
    const deps: NextCallBoundDeps = { store: async () => store, reader: () => (reader === undefined ? undefined : async (...args) => { asked.push(args); return reader(...args); }) };
    return { asked, answer: (event: unknown) => answerNextCallBound(event, deps) };
  }

  it("works out the bound with its own reader for the task's own project and change of models", async () => {
    const store = new MemoryDocumentStore();
    const taskId = await seedTask(store, { companyId: A, project: "web" });
    const w = broker(store, async () => ONE_CALL);
    expect(await w.answer({ source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId })).toEqual({ state: "known", micros: ONE_CALL });
    expect(await w.answer({ source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId, project: "web" })).toEqual({ state: "known", micros: ONE_CALL });
    expect(w.asked[0]).toEqual([A, "web", undefined, taskId]);
  });

  it("refuses a task of another company, a task that does not exist, a project the task is not in, and a malformed event, without reading any rate", async () => {
    const store = new MemoryDocumentStore();
    const mine = await seedTask(store, { companyId: A });
    const theirs = await seedTask(store, { companyId: B });
    const w = broker(store, async () => ONE_CALL);
    expect(await w.answer({ source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId: theirs })).toEqual({ state: "unknown", reason: "company_mismatch" });
    expect(await w.answer({ source: NEXT_CALL_BOUND_SOURCE, companyId: B, taskId: mine })).toEqual({ state: "unknown", reason: "company_mismatch" });
    expect(await w.answer({ source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId: randomUUID() })).toEqual({ state: "unknown", reason: "task_not_found" });
    expect(await w.answer({ source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId: mine, project: "other" })).toEqual({ state: "unknown", reason: "project_mismatch" });
    expect(await w.answer({ source: NEXT_CALL_BOUND_SOURCE, companyId: A })).toEqual({ state: "unknown", reason: "bad_event" });
    expect(w.asked).toEqual([]);
  });

  it("is unknown where the broker has no reader, its reader has no figure, or anything it reads fails (never a guess, never a throw)", async () => {
    const store = new MemoryDocumentStore();
    const taskId = await seedTask(store, { companyId: A });
    const event = { source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId };
    expect(await broker(store, undefined).answer(event)).toEqual({ state: "unknown", reason: "no_reader" });
    expect(await broker(store, async () => undefined).answer(event)).toEqual({ state: "unknown", reason: "bound_unavailable" });
    expect(await broker(store, async () => Number.NaN).answer(event)).toEqual({ state: "unknown", reason: "bound_unavailable" });
    expect(await broker(store, async () => { throw new Error("the gateway said secret-canary"); }).answer(event)).toEqual({ state: "unknown", reason: "read_failed" });
    const storeFails = answerNextCallBound(event, { store: async () => { throw new Error("no runtime"); }, reader: () => async () => ONE_CALL });
    expect(await storeFails).toEqual({ state: "unknown", reason: "read_failed" });
  });
});

describe("the dispatcher's reader", () => {
  const ENV = { [NEXT_CALL_BOUND_FUNCTION_VARIABLE]: FUNCTION };
  function ask(env: NodeJS.ProcessEnv, send: (command: InvokeCommand) => Promise<unknown>) {
    const lines: Array<Record<string, unknown>> = [];
    const sent: InvokeCommand[] = [];
    const reader = nextCallReaderFromBroker(env, {}, (entry) => { lines.push(entry); }, { send: async (command: InvokeCommand) => { sent.push(command); return send(command); } });
    return { lines, sent, reader };
  }

  it("invokes the helper once with the company, the task and the project, and returns the broker's number", async () => {
    const w = ask(ENV, async () => reply({ state: "known", micros: ONE_CALL }));
    expect(await w.reader(A, "web", undefined, "t-1")).toBe(ONE_CALL);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.input).toMatchObject({ FunctionName: FUNCTION, InvocationType: "RequestResponse" });
    expect(payloadOf(w.sent[0]!)).toEqual({ source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId: "t-1", project: "web" });
    expect(w.lines).toEqual([]);
  });

  it("is unknown (undefined), with one fixed-words line, when the broker says unknown", async () => {
    const w = ask(ENV, async () => reply({ state: "unknown", reason: "company_mismatch" }));
    expect(await w.reader(A, "web", undefined, "t-1")).toBeUndefined();
    expect(w.lines).toEqual([{ event: "dispatch.next_call_bound_unknown", companyId: A, stage: "broker", reason: "company_mismatch" }]);
  });

  it("MONEY-READ: when the broker's gateway read got no answer (`read_failed`) it is a READ failure (thrown, with the line), so the run-start gate asks again before it stops", async () => {
    const w = ask(ENV, async () => reply({ state: "unknown", reason: "read_failed" }));
    const error = await w.reader(A, "web", undefined, "t-1").then(() => undefined, (caught: unknown) => caught);
    expect(isReadFailure(error)).toBe(true);
    expect(w.lines).toEqual([{ event: "dispatch.next_call_bound_unknown", companyId: A, stage: "broker", reason: "read_failed" }]);
  });

  it("is unknown when the invoke throws, times out, answers a function error or a status other than 200, or answers anything but the exact shapes; the line never holds the error's text", async () => {
    const timeout = Object.assign(new Error("secret-canary timed out"), { name: "TimeoutError" });
    const cases: Array<[string, string, string, (command: InvokeCommand) => Promise<unknown>]> = [
      ["throws", "invoke", "invoke_failed", async () => { throw new Error("AccessDeniedException secret-canary"); }],
      ["times out", "invoke", "timeout", async () => { throw timeout; }],
      ["function error", "invoke", "invoke_failed", async () => ({ StatusCode: 200, FunctionError: "Unhandled", Payload: Buffer.from("{}") })],
      ["status 500", "invoke", "invoke_failed", async () => ({ StatusCode: 500, Payload: Buffer.from("{}") })],
      ["no payload", "invoke", "invoke_failed", async () => ({ StatusCode: 200 })],
      ["not JSON", "answer", "bad_answer", async () => ({ StatusCode: 200, Payload: Buffer.from("nope") })],
      ["envelope status", "answer", "bad_answer", async () => ({ StatusCode: 200, Payload: Buffer.from(JSON.stringify({ statusCode: 500, body: "{}" })) })],
      ["extra key", "answer", "bad_answer", async () => reply({ state: "known", micros: 1, extra: true })],
      ["negative", "answer", "bad_answer", async () => reply({ state: "known", micros: -1 })],
      ["fraction", "answer", "bad_answer", async () => reply({ state: "known", micros: 1.5 })],
      ["string", "answer", "bad_answer", async () => reply({ state: "known", micros: "5" })],
      ["unknown reason", "answer", "bad_answer", async () => reply({ state: "unknown", reason: "because" })],
      ["empty object", "answer", "bad_answer", async () => reply({})],
    ];
    for (const [name, stage, reason, send] of cases) {
      const w = ask(ENV, send);
      expect(await w.reader(A, "web", undefined, "t-1"), name).toBeUndefined();
      expect(w.lines, name).toEqual([{ event: "dispatch.next_call_bound_unknown", companyId: A, stage, reason }]);
      expect(JSON.stringify(w.lines)).not.toContain("secret-canary");
    }
  });

  it("is unknown, and sends nothing, with no helper function name or no task", async () => {
    for (const env of [{}, { [NEXT_CALL_BOUND_FUNCTION_VARIABLE]: "" }]) {
      const w = ask(env, async () => reply({ state: "known", micros: 1 }));
      expect(await w.reader(A, "web", undefined, "t-1")).toBeUndefined();
      expect(w.sent).toEqual([]);
      expect(w.lines).toEqual([{ event: "dispatch.next_call_bound_unknown", companyId: A, stage: "invoke", reason: "no_helper_function" }]);
    }
    const noTask = ask(ENV, async () => reply({ state: "known", micros: 1 }));
    expect(await noTask.reader(A, "web")).toBeUndefined();
    expect(noTask.sent).toEqual([]);
  });

  it("a log sink that throws still leaves the bound unknown", async () => {
    const reader = nextCallReaderFromBroker({}, {}, () => { throw new Error("sink down"); });
    expect(await reader(A, "web", undefined, "t-1")).toBeUndefined();
  });
});

describe("a rate read with no signer", () => {
  it("sends nothing, fails the read, and says so once in fixed words (the company only)", async () => {
    const lines: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const reader = previewRateReaderFromEnvironment({ ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example.test" }, () => undefined, (companyId) => { lines.push(companyId); });
    const read = await reader!(A, "claude-sonnet-5-5");
    expect(read).toEqual(RATE_READ_FAILED);
    expect(lines).toEqual([A]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe("the dispatcher as deployed: no task key, the broker answers", () => {
  // The environment of the real dispatcher: the gateway's address and model, the helper function, and NO TASK_TOKEN_KEY_ARN (the key policy lets only the broker's role sign).
  const environment = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    CORE_DISPATCH_QUEUE_URL: "https://sqs.us-west-2.amazonaws.com/111122223333/agentx-staging-core-dispatch", CORE_DISPATCH_DEAD_LETTER_URL: "https://sqs.us-west-2.amazonaws.com/111122223333/agentx-staging-core-dispatch-dead",
    STATE_TABLE_NAME: "State", ARTIFACT_BUCKET_NAME: "artifacts", AWS_REGION: "us-west-2", EC2_WORKER_SUBNETS: "us-west-2a=subnet-0aaaaaaaaaaaaaaaa", EC2_WORKER_LAUNCH_TEMPLATE_ID: "lt-0123456789abcdef0",
    ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example.test", ROVARA_CORE_AGENT_MODEL: "claude-sonnet-5-5", DEVELOPER_TOKEN_ISSUER: "https://signin.example.test/v1/auth", ...extra,
  });

  async function dispatcher(options: { env?: NodeJS.ProcessEnv; brokerAnswers?: (store: MemoryDocumentStore, event: unknown) => Promise<unknown>; send?: (command: InvokeCommand) => Promise<unknown> }) {
    const env = options.env ?? environment({ [NEXT_CALL_BOUND_FUNCTION_VARIABLE]: FUNCTION });
    expect(env.TASK_TOKEN_KEY_ARN).toBeUndefined();
    const world = createSessionMachinesWorld();
    const lines: Array<Record<string, unknown>> = [];
    const held: { store?: MemoryDocumentStore } = {};
    const sent: unknown[] = [];
    const brokerClient = { send: options.send ?? (async (command: InvokeCommand) => {
      const event = payloadOf(command); sent.push(event);
      return reply(await options.brokerAnswers!(held.store!, event));
    }) } as never;
    const built = createDispatcherCoreHost({
      env, callbackSigningKey: "k".repeat(48), documentClient: world.db, clients: { dynamo: new FakeDynamoDb({ tableName: "State" }), sqs: new FakeSqs(), s3: new FakeS3({ bucket: "artifacts" }) },
      machines: { sessions: world.sessions, stopInstance: dispatcherStopInstance, sign: (message: Uint8Array) => world.sign(message), post: async () => ({ status: 500, body: "" }), ping: async () => undefined, verifyMachine: async () => ({ ok: true }) },
      changeVisibility: async () => undefined, log: (entry) => { lines.push(entry); }, now: () => new Date(),
      flow: { standingInstructions: null, modelAccess: { route: async () => ({ alias: "claude-sonnet-5-5", api: "anthropic-messages" as const, catalog: "claude-sonnet-5-5" }) }, learned: null },
      // The very assembly dispatcher.ts uses (dispatcherSecurityModules), with only the Lambda client and the log swapped.
      extraModules: dispatcherSecurityModules({ env, runStopWired: runStopWiredFrom({ ...env, ...{} }), projectTaskCap: undefined, clientConfiguration: {}, log: (entry) => { lines.push(entry); }, brokerClient }),
    });
    const registry = await built.app.registry();
    const store = registry.require("storage") as unknown as MemoryDocumentStore;
    held.store = store;
    const start = (taskId: string) => registry.require("admission").admit({ companyId: A, idempotencyKey: `${RUN_START_ACTION}:${randomUUID()}`, action: RUN_START_ACTION, projectName: "web", subject: { type: "task", id: taskId } });
    return { store, start, lines, sent };
  }
  const seed = async (store: MemoryDocumentStore, companyId: OrgId = A): Promise<string> => {
    const taskId = randomUUID();
    await store.put({ item: { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId, project: "web" } });
    return taskId;
  };
  const brokerOver = (reader: (() => Promise<number | undefined>) | undefined) => (store: MemoryDocumentStore, event: unknown) => answerNextCallBound(event, { store: async () => store, reader: () => reader });

  it("with no TASK_TOKEN_KEY_ARN and a broker that answers known, the task is NOT stopped as spend_unknown", async () => {
    const w = await dispatcher({ brokerAnswers: brokerOver(async () => ONE_CALL) });
    const taskId = await seed(w.store);
    expect(await w.start(taskId)).toEqual({ allowed: true });
    expect(w.sent).toEqual([{ source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId, project: "web" }]);
    expect(w.lines).toEqual([]);
  });

  it("a broker that cannot work the bound out stops the task as spend_unknown, with one fixed-words line naming the company, the stage and the reason", async () => {
    const w = await dispatcher({ brokerAnswers: brokerOver(async () => undefined) });
    expect(await w.start(await seed(w.store))).toMatchObject({ allowed: false, code: "spend_unknown" });
    expect(w.lines).toEqual([{ event: "dispatch.next_call_bound_unknown", companyId: A, stage: "broker", reason: "bound_unavailable" }]);
  });

  it("an invoke that fails or times out, a bad answer, and an install with no helper function name each stop the task as spend_unknown", async () => {
    const failing = await dispatcher({ send: async () => { throw new Error("AccessDeniedException"); } });
    expect(await failing.start(await seed(failing.store))).toMatchObject({ allowed: false, code: "spend_unknown" });
    const timedOut = await dispatcher({ send: async () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); } });
    expect(await timedOut.start(await seed(timedOut.store))).toMatchObject({ allowed: false, code: "spend_unknown" });
    expect(timedOut.lines).toEqual([{ event: "dispatch.next_call_bound_unknown", companyId: A, stage: "invoke", reason: "timeout" }]);
    const garbled = await dispatcher({ brokerAnswers: async () => ({ state: "known", micros: "lots" }) });
    expect(await garbled.start(await seed(garbled.store))).toMatchObject({ allowed: false, code: "spend_unknown" });
    const unwired = await dispatcher({ env: environment(), brokerAnswers: brokerOver(async () => ONE_CALL) });
    expect(await unwired.start(await seed(unwired.store))).toMatchObject({ allowed: false, code: "spend_unknown" });
    expect(unwired.sent).toEqual([]);
    expect(unwired.lines).toEqual([{ event: "dispatch.next_call_bound_unknown", companyId: A, stage: "invoke", reason: "no_helper_function" }]);
  });

  it("a task of another company is refused by the broker's answer, so the run stops as spend_unknown and no rate is read", async () => {
    const reader = vi.fn(async () => ONE_CALL);
    const w = await dispatcher({ brokerAnswers: brokerOver(reader) });
    expect(await w.start(await seed(w.store, B))).toMatchObject({ allowed: false });
    expect(reader).not.toHaveBeenCalled();
  });
});

describe("the helper function (BrokerModelAccess) answers the next-call event", () => {
  const helperOver = (store: MemoryDocumentStore, reader: (() => Promise<number | undefined>) | undefined) => {
    const asked = vi.fn(reader ?? (async () => undefined));
    const handle = createModelAccessHandler({ [NEXT_CALL_BOUND_SOURCE]: nextCallBoundHandler({ store: async () => store, reader: () => (reader === undefined ? undefined : asked) }) });
    return { handle, asked };
  };
  const body = (answer: { body: string }) => JSON.parse(answer.body) as Record<string, unknown>;

  it("is on the allowlist, and an exact event is answered 200 with the broker's bound", async () => {
    expect(MODEL_ACCESS_SOURCES).toContain(NEXT_CALL_BOUND_SOURCE);
    const store = new MemoryDocumentStore();
    const taskId = await seedTask(store, { companyId: A });
    const h = helperOver(store, async () => ONE_CALL);
    const answer = await h.handle({ source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId, project: "web" });
    expect(answer.statusCode).toBe(200);
    expect(body(answer)).toEqual({ state: "known", micros: ONE_CALL });
  });

  it("answers another company's task, or a missing one, as 200 unknown without reading a rate", async () => {
    const store = new MemoryDocumentStore();
    const theirs = await seedTask(store, { companyId: B });
    const h = helperOver(store, async () => ONE_CALL);
    expect(body(await h.handle({ source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId: theirs }))).toEqual({ state: "unknown", reason: "company_mismatch" });
    expect(body(await h.handle({ source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId: randomUUID() }))).toEqual({ state: "unknown", reason: "task_not_found" });
    expect(h.asked).not.toHaveBeenCalled();
  });

  it("refuses forged events with a 400 before any store or rate is touched: HTTP claims, a Slack action, a GitHub claim, extra keys, missing or malformed fields", async () => {
    const store = new MemoryDocumentStore();
    const get = vi.spyOn(store, "get");
    const taskId = await seedTask(store, { companyId: A });
    get.mockClear();
    const h = helperOver(store, async () => ONE_CALL);
    const good = { source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId };
    const forged: unknown[] = [
      { version: "2.0", rawPath: "/v1/admin/x", requestContext: { authorizer: { jwt: { claims: { groups: ["admin"] } } } } },
      { ...good, requestContext: { authorizer: { jwt: { claims: { groups: ["admin"] } } } } },
      { source: "agentx.slack-ingress", action: "start-workflow", userId: "U1" }, { source: "agentx.github-binding-claim", installationId: 7, companyId: A },
      { ...good, extra: 1 }, { ...good, taskId: "../x" }, { ...good, companyId: "org_x" }, { source: NEXT_CALL_BOUND_SOURCE, companyId: A }, { source: NEXT_CALL_BOUND_SOURCE, taskId }, { ...good, project: 7 },
      { ...good, source: `${NEXT_CALL_BOUND_SOURCE} ` }, null, [good], "x", undefined,
    ];
    for (const event of forged) {
      const answer = await h.handle(event);
      expect(answer.statusCode, JSON.stringify(event)).toBe(400);
      expect(body(answer)).toEqual({ error: "unsupported_event" });
    }
    expect(get).not.toHaveBeenCalled();
    expect(h.asked).not.toHaveBeenCalled();
  });

  it("the real entry file wires the source, so it is not 'not_wired' (a malformed event is refused as unsupported, never as unwired)", async () => {
    const { handler } = await import("../../packages/broker/src/aws/broker-model-access.js");
    const answer = await handler({ source: NEXT_CALL_BOUND_SOURCE, companyId: A, extra: 1 });
    expect(answer.statusCode).toBe(400);
    expect(JSON.parse(answer.body)).toEqual({ error: "unsupported_event" });
  });

  it("dispatcher -> helper, end to end over the helper's own answer envelope: known, and a refused event is unknown on the dispatcher", async () => {
    const store = new MemoryDocumentStore();
    const taskId = await seedTask(store, { companyId: A });
    const h = helperOver(store, async () => ONE_CALL);
    const lines: Array<Record<string, unknown>> = [];
    const reader = nextCallReaderFromBroker({ [NEXT_CALL_BOUND_FUNCTION_VARIABLE]: FUNCTION }, {}, (entry) => { lines.push(entry); }, {
      send: async (command: InvokeCommand) => ({ StatusCode: 200, Payload: Buffer.from(JSON.stringify(await h.handle(payloadOf(command)))) }),
    });
    expect(await reader(A, "web", undefined, taskId)).toBe(ONE_CALL);
    expect(await reader(A, "web", undefined, "../bad")).toBeUndefined();
    expect(lines).toEqual([{ event: "dispatch.next_call_bound_unknown", companyId: A, stage: "answer", reason: "bad_answer" }]);
  });
});

describe("the helper builds the broker's reader from its own four environment values", () => {
  // STATE_TABLE_NAME (the store), the gateway's settings (AGENTX_SETTINGS, unpacked at start), TASK_TOKEN_KEY_ARN and DEVELOPER_TOKEN_ISSUER: nothing else is read to answer.
  const helperEnvironment: NodeJS.ProcessEnv = { STATE_TABLE_NAME: "State", ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example.test", ROVARA_CORE_AGENT_MODEL: "claude-sonnet-4-6",
    TASK_TOKEN_KEY_ARN: "arn:aws:kms:us-west-2:111122223333:key/abc", DEVELOPER_TOKEN_ISSUER: "https://signin.example.test/v1/auth" };
  const quoteBody = () => ({ state: "available", value: { version: 1, currency: "USD", unit: "micros_per_million_tokens", model: { provider: "anthropic", modelId: "claude-sonnet-4-6" }, source: { kind: "company_key", id: "key-1", name: "Company AI", provider: "anthropic", connectionRevision: "1" },
    ref: { authority: "gateway", version: "1", hash: "a".repeat(64), fetchedAt: new Date(Date.now() - 120_000).toISOString() }, asOf: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 300_000).toISOString(), region: "global",
    base: { input: 3_000_000, output: 15_000_000, cacheRead: 300_000, cacheWrite5m: 3_750_000, cacheWrite1h: 6_000_000 }, longContext: [], derived: [] } });

  async function answerWith(env: NodeJS.ProcessEnv, fetchAnswer: () => Promise<Response>) {
    const store = new MemoryDocumentStore();
    const taskId = await seedTask(store, { companyId: A });
    // The company's model check, as the broker saved it (a fresh one, naming the install's agent model): the steps run on it, so each is priced at the gateway.
    await publishAgentModelChoice({ store, companyId: A, offered: { version: 1, models: [{ model: "claude-sonnet-4-6" }] }, defaultModel: "claude-sonnet-4-6", now: Date.now });
    const signed: unknown[] = [];
    const publicKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" });
    const kms = { send: async (command: { constructor: { name: string } }) => { signed.push(command.constructor.name); return { Signature: Buffer.alloc(256, 1), PublicKey: publicKey, KeyUsage: "SIGN_VERIFY" }; } };
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(fetchAnswer);
    try {
      const answer = await answerNextCallBound({ source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId }, nextCallBoundDepsFromEnvironment({ env, store: () => store, kms: () => kms, now: Date.now }));
      return { answer, signed, urls: fetcher.mock.calls.map((call) => typeof call[0] === "string" ? call[0] : "") };
    } finally { fetcher.mockRestore(); }
  }

  it("signs with the task key (the broker's role alone may) and answers known from the gateway's quote", async () => {
    const w = await answerWith(helperEnvironment, async () => new Response(JSON.stringify(quoteBody())));
    expect(w.answer).toMatchObject({ state: "known" });
    expect(w.signed).toContain("SignCommand");
    expect(w.urls.every((url) => url.startsWith("https://gateway.example.test/v1/service/companies/"))).toBe(true);
  });

  it("without the task key nothing is sent and the answer is unknown (the bound is never guessed)", async () => {
    const without = { ...helperEnvironment };
    delete without.TASK_TOKEN_KEY_ARN;
    const w = await answerWith(without, async () => new Response(JSON.stringify(quoteBody())));
    expect(w.answer).toEqual({ state: "unknown", reason: "bound_unavailable" });
    expect(w.urls).toEqual([]);
  });

  it("a gateway that fails (no answer, after the shared client's retry) is unknown as a READ failure, so the dispatcher's gate asks again", async () => {
    const w = await answerWith(helperEnvironment, async () => new Response("down", { status: 503 }));
    expect(w.answer).toEqual({ state: "unknown", reason: "read_failed" });
  });
});
