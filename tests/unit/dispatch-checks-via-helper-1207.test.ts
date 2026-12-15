// Two dispatcher checks never ran on a deployed install: the dispatcher has no task key (only the broker's role may sign, the task key's policy), so it built no reader for (2) the host names of a project's own AI
// addresses (the egress refusal) and (3) the company's per-task budget (the dispatcher's cap, PRICING PR 12 F2). Both are now ASKED of the helper function (BrokerModelAccess, which runs as the broker's role), in the pattern of
// the next-call bound (next-call-via-broker-1207.test.ts): a strict event, a fixed-words answer, a dispatcher reader that fails closed, one fixed-words log line. These tests pin each piece, and the deployed assembly: the REAL
// dispatcher wiring with NO TASK_TOKEN_KEY_ARN, where the checks now run (and a mutant that restores the old wiring fails them).
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { OrgIdSchema, type ModelRules, type ModelSetup, type OrgId } from "@agentx/contracts";
import { DEFAULT_MODEL_RULES } from "../../packages/contracts/src/app-model-selection.js";
import type { InvokeCommand } from "@aws-sdk/client-lambda";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { policyRow } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { COMPANY_TASK_CAP_SOURCE, ENDPOINT_HOSTS_SOURCE, MODEL_ACCESS_SOURCES, MODEL_CHECK_REFRESH_FUNCTION_VARIABLE, NEXT_CALL_BOUND_SOURCE } from "../../packages/broker/src/aws/model-check-refresh.js";
import { answerEndpointHosts, endpointHostsEventOf, endpointHostsReaderFromBroker } from "../../packages/broker/src/aws/endpoint-hosts-request.js";
import { answerCompanyTaskCap, companyTaskCapEventOf, companyTaskReadersFromBroker, type CompanyTaskCapDeps } from "../../packages/broker/src/aws/company-task-cap-request.js";
import { companyTaskCapDepsFromEnvironment, companyTaskCapHandler, createModelAccessHandler, endpointHostsDepsFromEnvironment, endpointHostsHandler, nextCallBoundHandler, republisherFromEnvironment } from "../../packages/broker/src/aws/model-access-helper.js";
import { dispatcherHelperReaders, dispatcherSecurityModules } from "../../packages/broker/src/aws/dispatcher-security-modules.js";
import { dispatcherProjectTaskCap } from "../../packages/broker/src/aws/engine-policy-hook.js";
import { createDispatcherCoreHost, dispatcherStopInstance } from "../../packages/broker/src/aws/worker-machines/dispatcher-core.js";
import { COMPANY_TASK_CAP_READ_FAILED, companyTaskFiguresReader, companyTaskFiguresStrictReader } from "../../packages/broker/src/core-host/company-task-cap-read.js";
import { ENDPOINT_HOSTS_READ_FAILED } from "../../packages/broker/src/core-host/endpoint-hosts-http.js";
import { hostedTaskCapUsd, runStopWiredFrom } from "../../packages/broker/src/core-host/hosted-modules.js";
import { RUN_START_ACTION } from "../../packages/broker/src/core/task-flow/money-stop.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { COMPANY_A, createSessionMachinesWorld } from "../support/session-machines-world.js";
import { FakeDynamoDb } from "../support/ports/dynamodb-fake.js";
import { FakeSqs } from "../support/ports/sqs-fake.js";
import { FakeS3 } from "../support/ports/aws-fakes.js";
import { claimVector, signingWorld } from "../support/model-gateway.js";

const A = COMPANY_A;
const B = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const FUNCTION = "agentx-test-broker-model-access";
const GATEWAY = "https://gateway.example.test";
const ONE_CALL = 210_000;
const HOSTS = ["llm.example.org", "ai.example.net"];
const ENV = { [MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]: FUNCTION };
const reply = (body: unknown) => ({ StatusCode: 200, Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify(body) })) });
const payloadOf = (command: InvokeCommand): Record<string, unknown> => JSON.parse(Buffer.from(command.input.Payload as Uint8Array).toString("utf8")) as Record<string, unknown>;
const body = (answer: { body: string }) => JSON.parse(answer.body) as Record<string, unknown>;
async function seedTask(store: MemoryDocumentStore, input: { companyId: OrgId; project?: string }): Promise<string> {
  const taskId = randomUUID();
  await store.put({ item: { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: input.companyId, project: input.project ?? "web" } });
  return taskId;
}
const FORGED_HTTP = { version: "2.0", rawPath: "/v1/admin/x", requestContext: { authorizer: { jwt: { claims: { groups: ["admin"] } } } } };

describe("the endpoint-hosts event", () => {
  it("names exactly a company and a project, nothing else", () => {
    expect(endpointHostsEventOf({ source: ENDPOINT_HOSTS_SOURCE, companyId: A, project: "web-shop" })).toEqual({ companyId: A, project: "web-shop" });
    for (const bad of [undefined, null, "x", {}, { source: ENDPOINT_HOSTS_SOURCE }, { source: ENDPOINT_HOSTS_SOURCE, companyId: A }, { source: ENDPOINT_HOSTS_SOURCE, project: "web" }, { source: ENDPOINT_HOSTS_SOURCE, companyId: "org_x", project: "web" },
      { source: ENDPOINT_HOSTS_SOURCE, companyId: A, project: "Web" }, { source: ENDPOINT_HOSTS_SOURCE, companyId: A, project: "../web" }, { source: ENDPOINT_HOSTS_SOURCE, companyId: A, project: "web", extra: 1 }, { source: NEXT_CALL_BOUND_SOURCE, companyId: A, project: "web" }]) {
      expect(endpointHostsEventOf(bad)).toBeUndefined();
    }
  });
});

describe("the company-task-cap event", () => {
  it("names exactly a company and a task (and optionally the task's project), nothing else", () => {
    expect(companyTaskCapEventOf({ source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId: "t-1" })).toEqual({ companyId: A, taskId: "t-1" });
    expect(companyTaskCapEventOf({ source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId: "t-1", project: "web" })).toEqual({ companyId: A, taskId: "t-1", project: "web" });
    for (const bad of [undefined, null, {}, { source: COMPANY_TASK_CAP_SOURCE, companyId: A }, { source: COMPANY_TASK_CAP_SOURCE, taskId: "t" }, { source: COMPANY_TASK_CAP_SOURCE, companyId: "org_x", taskId: "t" }, { source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId: "../t" },
      { source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId: "t", extra: 1 }, { source: NEXT_CALL_BOUND_SOURCE, companyId: A, taskId: "t" }]) {
      expect(companyTaskCapEventOf(bad)).toBeUndefined();
    }
  });
});

describe("the helper's answer (the broker's role): endpoint hosts", () => {
  const event = { source: ENDPOINT_HOSTS_SOURCE, companyId: A, project: "web" };
  it("answers the host names the gateway gave, read for exactly the named company and project", async () => {
    const read = vi.fn(async () => HOSTS);
    const reader = vi.fn(() => read);
    expect(await answerEndpointHosts(event, { reader })).toEqual({ state: "known", hosts: HOSTS });
    expect(reader).toHaveBeenCalledExactlyOnceWith(A);
    expect(read).toHaveBeenCalledExactlyOnceWith("web");
    expect(await answerEndpointHosts(event, { reader: () => async () => [] })).toEqual({ state: "known", hosts: [] });
  });

  it("is unknown (never a guess, never a throw) where there is no reader, the read fails, or the gateway's names are not plain host names", async () => {
    expect(await answerEndpointHosts(event, { reader: () => undefined })).toEqual({ state: "unknown", reason: "no_reader" });
    expect(await answerEndpointHosts(event, { reader: () => async () => { throw new Error("secret-canary"); } })).toEqual({ state: "unknown", reason: "read_failed" });
    expect(await answerEndpointHosts(event, { reader: () => { throw new Error("secret-canary"); } })).toEqual({ state: "unknown", reason: "read_failed" });
    expect(await answerEndpointHosts(event, { reader: () => async () => ["not a host"] })).toEqual({ state: "unknown", reason: "read_failed" });
    expect(await answerEndpointHosts(event, { reader: () => async () => Array.from({ length: 9 }, (_, n) => `h${n}.example.org`) })).toEqual({ state: "unknown", reason: "read_failed" });
    expect(await answerEndpointHosts({ ...event, extra: 1 }, { reader: () => async () => HOSTS })).toEqual({ state: "unknown", reason: "bad_event" });
  });

  it("is answered through the helper handler: 200 for the exact event, 400 and nothing read for every forged or malformed one", async () => {
    const reader = vi.fn(() => async () => HOSTS);
    const handle = createModelAccessHandler({ [ENDPOINT_HOSTS_SOURCE]: endpointHostsHandler({ reader }) });
    const ok = await handle(event);
    expect(ok.statusCode).toBe(200);
    expect(body(ok)).toEqual({ state: "known", hosts: HOSTS });
    reader.mockClear();
    const forged: unknown[] = [FORGED_HTTP, { ...event, requestContext: FORGED_HTTP.requestContext }, { source: "agentx.slack-ingress", action: "start-workflow", userId: "U1" }, { source: "agentx.github-binding-claim", installationId: 7, companyId: A },
      { ...event, extra: 1 }, { ...event, project: "../x" }, { ...event, companyId: "org_x" }, { source: ENDPOINT_HOSTS_SOURCE, companyId: A }, { ...event, source: `${ENDPOINT_HOSTS_SOURCE} ` }, null, [event], "x", undefined];
    for (const forgery of forged) {
      const answer = await handle(forgery);
      expect(answer.statusCode, JSON.stringify(forgery)).toBe(400);
      expect(body(answer)).toEqual({ error: "unsupported_event" });
    }
    expect(reader).not.toHaveBeenCalled();
  });
});

describe("the helper's answer (the broker's role): the company's per-task budget", () => {
  function helper(store: MemoryDocumentStore, figures: ReturnType<CompanyTaskCapDeps["figures"]>) {
    const asked: Array<[string, string]> = [];
    const deps: CompanyTaskCapDeps = { store: async () => store, figures: () => (figures === undefined ? undefined : async (companyId, project) => { asked.push([companyId, project]); return figures(companyId, project); }) };
    return { asked, deps, answer: (event: unknown) => answerCompanyTaskCap(event, deps) };
  }
  it("answers the gateway's figures for the TASK's own project (null where the company sets none)", async () => {
    const store = new MemoryDocumentStore();
    const taskId = await seedTask(store, { companyId: A, project: "web" });
    const w = helper(store, async () => ({ capMicros: 2_000_000, defaultMicros: undefined }));
    expect(await w.answer({ source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId })).toEqual({ state: "known", capMicros: 2_000_000, defaultMicros: null });
    expect(await w.answer({ source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId, project: "web" })).toEqual({ state: "known", capMicros: 2_000_000, defaultMicros: null });
    expect(w.asked[0]).toEqual([A, "web"]);
    expect(await helper(store, async () => ({ capMicros: undefined, defaultMicros: 5_000_000 })).answer({ source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId })).toEqual({ state: "known", capMicros: null, defaultMicros: 5_000_000 });
  });

  it("refuses a task of another company, a task that does not exist, a project the task is not in, and a malformed event, without reading the gateway", async () => {
    const store = new MemoryDocumentStore();
    const mine = await seedTask(store, { companyId: A });
    const theirs = await seedTask(store, { companyId: B });
    const w = helper(store, async () => ({ capMicros: 1, defaultMicros: undefined }));
    expect(await w.answer({ source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId: theirs })).toEqual({ state: "unknown", reason: "company_mismatch" });
    expect(await w.answer({ source: COMPANY_TASK_CAP_SOURCE, companyId: B, taskId: mine })).toEqual({ state: "unknown", reason: "company_mismatch" });
    expect(await w.answer({ source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId: randomUUID() })).toEqual({ state: "unknown", reason: "task_not_found" });
    expect(await w.answer({ source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId: mine, project: "other" })).toEqual({ state: "unknown", reason: "project_mismatch" });
    expect(await w.answer({ source: COMPANY_TASK_CAP_SOURCE, companyId: A })).toEqual({ state: "unknown", reason: "bad_event" });
    expect(w.asked).toEqual([]);
  });

  it("is unknown where there is no reader, the gateway read throws, or the store fails (never 'no cap', never a throw)", async () => {
    const store = new MemoryDocumentStore();
    const taskId = await seedTask(store, { companyId: A });
    const event = { source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId };
    expect(await helper(store, undefined).answer(event)).toEqual({ state: "unknown", reason: "no_reader" });
    expect(await helper(store, async () => { throw new Error("secret-canary"); }).answer(event)).toEqual({ state: "unknown", reason: "read_failed" });
    expect(await answerCompanyTaskCap(event, { store: async () => { throw new Error("no runtime"); }, figures: () => async () => ({ capMicros: 1, defaultMicros: undefined }) })).toEqual({ state: "unknown", reason: "read_failed" });
  });

  it("through the helper handler: 200 for the exact event; a 400 with no store read and no gateway read for every forged or malformed one", async () => {
    const store = new MemoryDocumentStore();
    const taskId = await seedTask(store, { companyId: A });
    const get = vi.spyOn(store, "get");
    get.mockClear();
    const figures = vi.fn(async () => ({ capMicros: 7, defaultMicros: undefined }));
    const handle = createModelAccessHandler({ [COMPANY_TASK_CAP_SOURCE]: companyTaskCapHandler({ store: async () => store, figures: () => figures }) });
    const good = { source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId };
    expect(body(await handle(good))).toEqual({ state: "known", capMicros: 7, defaultMicros: null });
    get.mockClear();
    figures.mockClear();
    const forged: unknown[] = [FORGED_HTTP, { ...good, requestContext: FORGED_HTTP.requestContext }, { source: "agentx.slack-ingress", action: "start-workflow", userId: "U1" }, { source: "agentx.github-binding-claim", installationId: 7, companyId: A },
      { ...good, extra: 1 }, { ...good, taskId: "../x" }, { ...good, companyId: "org_x" }, { source: COMPANY_TASK_CAP_SOURCE, companyId: A }, { source: COMPANY_TASK_CAP_SOURCE, taskId }, { ...good, project: 7 }, { ...good, source: `${COMPANY_TASK_CAP_SOURCE} ` }, null, [good], "x", undefined];
    for (const forgery of forged) {
      const answer = await handle(forgery);
      expect(answer.statusCode, JSON.stringify(forgery)).toBe(400);
      expect(body(answer)).toEqual({ error: "unsupported_event" });
    }
    expect(get).not.toHaveBeenCalled();
    expect(figures).not.toHaveBeenCalled();
  });

  it("another company's task named under the right company is a 200 unknown: nothing about the other company is read", async () => {
    const store = new MemoryDocumentStore();
    const theirs = await seedTask(store, { companyId: B });
    const figures = vi.fn(async () => ({ capMicros: 7, defaultMicros: undefined }));
    const handle = createModelAccessHandler({ [COMPANY_TASK_CAP_SOURCE]: companyTaskCapHandler({ store: async () => store, figures: () => figures }) });
    const answer = await handle({ source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId: theirs });
    expect(answer.statusCode).toBe(200);
    expect(body(answer)).toEqual({ state: "unknown", reason: "company_mismatch" });
    expect(figures).not.toHaveBeenCalled();
  });
});

describe("the real helper entry file wires both sources and the allowlist names them", () => {
  it("answers a malformed event of each as unsupported (never as not wired)", async () => {
    expect(MODEL_ACCESS_SOURCES).toEqual(expect.arrayContaining([ENDPOINT_HOSTS_SOURCE, COMPANY_TASK_CAP_SOURCE]));
    const { handler } = await import("../../packages/broker/src/aws/broker-model-access.js");
    for (const source of [ENDPOINT_HOSTS_SOURCE, COMPANY_TASK_CAP_SOURCE]) {
      const answer = await handler({ source, companyId: A, extra: 1 });
      expect(answer.statusCode, source).toBe(400);
      expect(JSON.parse(answer.body)).toEqual({ error: "unsupported_event" });
    }
  });
});

describe("the strict gateway reader of the company's budget (the helper's), against the lenient one (the broker's)", () => {
  const w = signingWorld();
  const v = claimVector();
  const input = (fetchImpl: typeof fetch) => ({ gatewayUrl: GATEWAY, issuer: v.iss, signer: w.signer, fetch: fetchImpl });
  const answer = (extra: Record<string, unknown> = {}) => ({ version: 1, company: A, project: "web", taskCapMicros: 2_000_000, ...extra });
  const json = (value: unknown, status = 200): typeof fetch => async () => new Response(JSON.stringify(value), { status });

  it("reads a valid 200 (a null cap is a figure: the company sets none) and asks for exactly that company and project", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: unknown) => { urls.push(String(url)); return new Response(JSON.stringify(answer({ taskDefaultMicros: 5_000_000 }))); }) as unknown as typeof fetch;
    expect(await companyTaskFiguresStrictReader(input(fetchImpl))(A, "web")).toEqual({ capMicros: 2_000_000, defaultMicros: 5_000_000 });
    expect(urls).toEqual([`${GATEWAY}/v1/service/companies/${A}/task-cap/web`]);
    expect(await companyTaskFiguresStrictReader(input(json(answer({ taskCapMicros: null }))))(A, "web")).toEqual({ capMicros: undefined, defaultMicros: undefined });
  });

  it("throws on every failure (non-200, an older gateway's 404, bad body, another company or project, network failure, malformed names), where the broker's reader reads 'no cap'", async () => {
    const down = (async () => { throw new Error("secret-canary"); }) as unknown as typeof fetch;
    const failures: Array<[string, typeof fetch, string?, string?]> = [
      ["503", json({ error: "x" }, 503), A, "web"], ["404", json({ error: "x" }, 404), A, "web"], ["not json", async () => new Response("nope"), A, "web"], ["extra key", json(answer({ extra: 1 })), A, "web"],
      ["another company", json(answer({ company: B })), A, "web"], ["another project", json(answer({ project: "other" })), A, "web"], ["negative", json(answer({ taskCapMicros: -1 })), A, "web"], ["network", down, A, "web"],
      ["bad company", json(answer()), "org_x", "web"], ["bad project", json(answer()), A, "Web"],
    ];
    for (const [name, fetchImpl, company, project] of failures) {
      await expect(companyTaskFiguresStrictReader(input(fetchImpl))(company!, project!), name).rejects.toThrow(COMPANY_TASK_CAP_READ_FAILED);
      expect(await companyTaskFiguresReader(input(fetchImpl))(company!, project!), `${name} (the broker's lenient reader, unchanged)`).toEqual({ capMicros: undefined, defaultMicros: undefined });
    }
  });
});

describe("the dispatcher's host reader fails closed", () => {
  function ask(env: NodeJS.ProcessEnv, send: (command: InvokeCommand) => Promise<unknown>) {
    const lines: Array<Record<string, unknown>> = [];
    const sent: InvokeCommand[] = [];
    const reader = endpointHostsReaderFromBroker(env, {}, (entry) => { lines.push(entry); }, { send: async (command: InvokeCommand) => { sent.push(command); return send(command); } })(A);
    return { lines, sent, reader };
  }
  it("invokes the helper with exactly the company and the project and returns the host names", async () => {
    const w = ask(ENV, async () => reply({ state: "known", hosts: HOSTS }));
    expect(await w.reader("web")).toEqual(HOSTS);
    expect(payloadOf(w.sent[0]!)).toEqual({ source: ENDPOINT_HOSTS_SOURCE, companyId: A, project: "web" });
    expect(w.sent[0]!.input).toMatchObject({ FunctionName: FUNCTION, InvocationType: "RequestResponse" });
    expect(w.lines).toEqual([]);
    expect(await ask(ENV, async () => reply({ state: "known", hosts: [] })).reader("web")).toEqual([]);
  });

  it("THROWS (so the flow restricts the invocation to the base list) on every failure, with one fixed-words line that never holds an error's text", async () => {
    const timeout = Object.assign(new Error("secret-canary timed out"), { name: "TimeoutError" });
    const cases: Array<[string, string, string, (command: InvokeCommand) => Promise<unknown>]> = [
      ["throws", "invoke", "invoke_failed", async () => { throw new Error("AccessDeniedException secret-canary"); }],
      ["times out", "invoke", "timeout", async () => { throw timeout; }],
      ["function error", "invoke", "invoke_failed", async () => ({ StatusCode: 200, FunctionError: "Unhandled", Payload: Buffer.from("{}") })],
      ["throttled status", "invoke", "invoke_failed", async () => ({ StatusCode: 429, Payload: Buffer.from("{}") })],
      ["no payload", "invoke", "invoke_failed", async () => ({ StatusCode: 200 })],
      ["not JSON", "answer", "bad_answer", async () => ({ StatusCode: 200, Payload: Buffer.from("nope") })],
      ["envelope status", "answer", "bad_answer", async () => ({ StatusCode: 200, Payload: Buffer.from(JSON.stringify({ statusCode: 400, body: "{}" })) })],
      ["extra key", "answer", "bad_answer", async () => reply({ state: "known", hosts: HOSTS, extra: true })],
      ["not a host name", "answer", "bad_answer", async () => reply({ state: "known", hosts: ["Not A Host"] })],
      ["too many hosts", "answer", "bad_answer", async () => reply({ state: "known", hosts: Array.from({ length: 9 }, (_, n) => `h${n}.example.org`) })],
      ["hosts not a list", "answer", "bad_answer", async () => reply({ state: "known", hosts: "llm.example.org" })],
      ["unknown reason", "answer", "bad_answer", async () => reply({ state: "unknown", reason: "because" })],
      ["empty object", "answer", "bad_answer", async () => reply({})],
      ["the helper says unknown", "broker", "read_failed", async () => reply({ state: "unknown", reason: "read_failed" })],
      ["the helper has no reader", "broker", "no_reader", async () => reply({ state: "unknown", reason: "no_reader" })],
    ];
    for (const [name, stage, reason, send] of cases) {
      const w = ask(ENV, send);
      await expect(w.reader("web"), name).rejects.toThrow(ENDPOINT_HOSTS_READ_FAILED);
      expect(w.lines, name).toEqual([{ event: "dispatch.endpoint_hosts_unknown", companyId: A, stage, reason }]);
      expect(JSON.stringify(w.lines)).not.toContain("secret-canary");
    }
  });

  it("throws, and sends nothing, with no helper function name; a log sink that throws still leaves it a throw", async () => {
    for (const env of [{}, { [MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]: "" }]) {
      const w = ask(env, async () => reply({ state: "known", hosts: HOSTS }));
      await expect(w.reader("web")).rejects.toThrow(ENDPOINT_HOSTS_READ_FAILED);
      expect(w.sent).toEqual([]);
      expect(w.lines).toEqual([{ event: "dispatch.endpoint_hosts_unknown", companyId: A, stage: "invoke", reason: "no_helper_function" }]);
    }
    await expect(endpointHostsReaderFromBroker({}, {}, () => { throw new Error("sink down"); })(A)("web")).rejects.toThrow(ENDPOINT_HOSTS_READ_FAILED);
  });
});

describe("the dispatcher's company-budget readers fail closed", () => {
  const GATEWAY_ENV = { ...ENV, ROVARA_CORE_MODEL_GATEWAY_URL: GATEWAY };
  function ask(env: NodeJS.ProcessEnv, send: (command: InvokeCommand) => Promise<unknown>, now?: () => number) {
    const lines: Array<Record<string, unknown>> = [];
    const sent: InvokeCommand[] = [];
    const readers = companyTaskReadersFromBroker(env, {}, (entry) => { lines.push(entry); }, { client: { send: async (command: InvokeCommand) => { sent.push(command); return send(command); } } as never, ...(now === undefined ? {} : { now }) });
    return { lines, sent, readers: readers! };
  }
  it("has no readers only where the install has no model gateway at all (nothing to read), as before", () => {
    expect(companyTaskReadersFromBroker(ENV, {}, () => undefined)).toBeUndefined();
    expect(companyTaskReadersFromBroker(GATEWAY_ENV, {}, () => undefined)).toBeDefined();
  });

  it("invokes the helper with the company, the task and the project; a null figure is 'none' (undefined), a number is the figure; one ask serves both readers", async () => {
    const w = ask(GATEWAY_ENV, async () => reply({ state: "known", capMicros: 2_000_000, defaultMicros: null }));
    expect(await w.readers.cap(A, "web", "t-1")).toBe(2_000_000);
    expect(await w.readers.default(A, "web", "t-1")).toBeUndefined();
    expect(w.sent).toHaveLength(1);
    expect(payloadOf(w.sent[0]!)).toEqual({ source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId: "t-1", project: "web" });
    expect(w.lines).toEqual([]);
  });

  it("remembers a known answer for 30 seconds and never an unknown one", async () => {
    let clock = 0;
    let answers: unknown[] = [{ state: "unknown", reason: "read_failed" }, { state: "known", capMicros: 5, defaultMicros: null }, { state: "known", capMicros: 6, defaultMicros: null }];
    const w = ask(GATEWAY_ENV, async () => reply(answers.shift()), () => clock);
    await expect(w.readers.cap(A, "web", "t-1")).rejects.toThrow(COMPANY_TASK_CAP_READ_FAILED);
    expect(await w.readers.cap(A, "web", "t-1")).toBe(5);
    clock = 29_000;
    expect(await w.readers.cap(A, "web", "t-1")).toBe(5);
    expect(await w.readers.cap(A, "web", "t-2")).toBe(6);
    expect(w.sent).toHaveLength(3);
    clock = 31_000;
    answers = [{ state: "known", capMicros: 7, defaultMicros: null }];
    expect(await w.readers.cap(A, "web", "t-1")).toBe(7);
  });

  it("THROWS (so the run is refused as unknown spend, as for an unreadable project limit) on every failure, with one fixed-words line that never holds an error's text", async () => {
    const timeout = Object.assign(new Error("secret-canary timed out"), { name: "TimeoutError" });
    const cases: Array<[string, string, string, (command: InvokeCommand) => Promise<unknown>]> = [
      ["throws", "invoke", "invoke_failed", async () => { throw new Error("AccessDeniedException secret-canary"); }],
      ["times out", "invoke", "timeout", async () => { throw timeout; }],
      ["function error", "invoke", "invoke_failed", async () => ({ StatusCode: 200, FunctionError: "Unhandled", Payload: Buffer.from("{}") })],
      ["throttled status", "invoke", "invoke_failed", async () => ({ StatusCode: 429, Payload: Buffer.from("{}") })],
      ["no payload", "invoke", "invoke_failed", async () => ({ StatusCode: 200 })],
      ["not JSON", "answer", "bad_answer", async () => ({ StatusCode: 200, Payload: Buffer.from("nope") })],
      ["extra key", "answer", "bad_answer", async () => reply({ state: "known", capMicros: 1, defaultMicros: null, extra: true })],
      ["negative", "answer", "bad_answer", async () => reply({ state: "known", capMicros: -1, defaultMicros: null })],
      ["fraction", "answer", "bad_answer", async () => reply({ state: "known", capMicros: 1.5, defaultMicros: null })],
      ["string", "answer", "bad_answer", async () => reply({ state: "known", capMicros: "5", defaultMicros: null })],
      ["a figure left out", "answer", "bad_answer", async () => reply({ state: "known", capMicros: 5 })],
      ["empty object", "answer", "bad_answer", async () => reply({})],
      ["task of another company", "broker", "company_mismatch", async () => reply({ state: "unknown", reason: "company_mismatch" })],
      ["gateway unreadable", "broker", "read_failed", async () => reply({ state: "unknown", reason: "read_failed" })],
    ];
    for (const [name, stage, reason, send] of cases) {
      const w = ask(GATEWAY_ENV, send);
      await expect(w.readers.cap(A, "web", "t-1"), name).rejects.toThrow(COMPANY_TASK_CAP_READ_FAILED);
      await expect(w.readers.default(A, "web", "t-1"), name).rejects.toThrow(COMPANY_TASK_CAP_READ_FAILED);
      expect(w.lines[0], name).toEqual({ event: "dispatch.company_task_cap_unknown", companyId: A, taskId: "t-1", stage, reason });
      expect(JSON.stringify(w.lines)).not.toContain("secret-canary");
    }
  });

  it("throws, and sends nothing, with no helper function name or no task id; a log sink that throws still leaves it a throw", async () => {
    const noName = ask({ ROVARA_CORE_MODEL_GATEWAY_URL: GATEWAY }, async () => reply({ state: "known", capMicros: 1, defaultMicros: null }));
    await expect(noName.readers.cap(A, "web", "t-1")).rejects.toThrow(COMPANY_TASK_CAP_READ_FAILED);
    expect(noName.sent).toEqual([]);
    expect(noName.lines).toEqual([{ event: "dispatch.company_task_cap_unknown", companyId: A, taskId: "t-1", stage: "invoke", reason: "no_helper_function" }]);
    const noTask = ask(GATEWAY_ENV, async () => reply({ state: "known", capMicros: 1, defaultMicros: null }));
    await expect(noTask.readers.cap(A, "web")).rejects.toThrow(COMPANY_TASK_CAP_READ_FAILED);
    expect(noTask.sent).toEqual([]);
    const sinkDown = companyTaskReadersFromBroker(GATEWAY_ENV, {}, () => { throw new Error("sink down"); })!;
    await expect(sinkDown.cap(A, "web", "t-1")).rejects.toThrow(COMPANY_TASK_CAP_READ_FAILED);
  });
});

/** The helper function as the deployed one is assembled (all three handlers over one store), reached by the dispatcher's own Lambda client call. */
function helperClient(store: MemoryDocumentStore, answers: { nextCall?: (() => Promise<number | undefined>) | undefined; figures?: (() => Promise<{ capMicros: number | undefined; defaultMicros: number | undefined }>) | undefined; hosts?: (() => Promise<readonly string[]>) | undefined }) {
  const handle = createModelAccessHandler({
    [NEXT_CALL_BOUND_SOURCE]: nextCallBoundHandler({ store: async () => store, reader: () => answers.nextCall }),
    [ENDPOINT_HOSTS_SOURCE]: endpointHostsHandler({ reader: () => answers.hosts }),
    [COMPANY_TASK_CAP_SOURCE]: companyTaskCapHandler({ store: async () => store, figures: () => answers.figures }),
  });
  const sent: Array<Record<string, unknown>> = [];
  return { sent, send: async (command: InvokeCommand) => { const event = payloadOf(command); sent.push(event); return { StatusCode: 200, Payload: Buffer.from(JSON.stringify(await handle(event))) }; } };
}

describe("the dispatcher as deployed (no TASK_TOKEN_KEY_ARN): the company's budget now lowers the cap", () => {
  const environment = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    CORE_DISPATCH_QUEUE_URL: "https://sqs.us-west-2.amazonaws.com/111122223333/agentx-staging-core-dispatch", CORE_DISPATCH_DEAD_LETTER_URL: "https://sqs.us-west-2.amazonaws.com/111122223333/agentx-staging-core-dispatch-dead",
    STATE_TABLE_NAME: "State", ARTIFACT_BUCKET_NAME: "artifacts", AWS_REGION: "us-west-2", EC2_WORKER_SUBNETS: "us-west-2a=subnet-0aaaaaaaaaaaaaaaa", EC2_WORKER_LAUNCH_TEMPLATE_ID: "lt-0123456789abcdef0",
    ROVARA_CORE_MODEL_GATEWAY_URL: GATEWAY, ROVARA_CORE_AGENT_MODEL: "claude-sonnet-5-5", DEVELOPER_TOKEN_ISSUER: "https://signin.example.test/v1/auth", [MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]: FUNCTION, ...extra,
  });
  const SETTINGS = { taskCapMicros: 50_000_000, companyDayCapMicros: 500_000_000 };

  /** The very assembly dispatcher.ts uses (dispatcherHelperReaders -> dispatcherProjectTaskCap -> dispatcherSecurityModules), with only the Lambda client swapped for the helper's handlers. */
  async function dispatcher(options: { env?: NodeJS.ProcessEnv; answers?: Parameters<typeof helperClient>[1]; send?: (command: InvokeCommand) => Promise<unknown> }) {
    const env = options.env ?? environment();
    expect(env.TASK_TOKEN_KEY_ARN).toBeUndefined();
    const world = createSessionMachinesWorld();
    const lines: Array<Record<string, unknown>> = [];
    const held: { store?: MemoryDocumentStore; helper?: ReturnType<typeof helperClient> } = {};
    const readers = dispatcherHelperReaders({ clientConfiguration: {}, log: (entry) => { lines.push(entry); }, brokerClient: { send: async (command: InvokeCommand) => (options.send ?? ((c: InvokeCommand) => held.helper!.send(c)))(command) } });
    const projectTaskCap = dispatcherProjectTaskCap(env, { documentClient: world.db, tableName: "State", now: () => Date.now() }, { send: async () => { throw new Error("no kms in this test"); } }, readers.companyTaskReaders);
    const built = createDispatcherCoreHost({
      env, callbackSigningKey: "k".repeat(48), documentClient: world.db, clients: { dynamo: new FakeDynamoDb({ tableName: "State" }), sqs: new FakeSqs(), s3: new FakeS3({ bucket: "artifacts" }) },
      machines: { sessions: world.sessions, stopInstance: dispatcherStopInstance, sign: (message: Uint8Array) => world.sign(message), post: async () => ({ status: 500, body: "" }), ping: async () => undefined, verifyMachine: async () => ({ ok: true }) },
      changeVisibility: async () => undefined, log: (entry) => { lines.push(entry); }, now: () => new Date(),
      flow: { standingInstructions: null, modelAccess: { route: async () => ({ alias: "claude-sonnet-5-5", api: "anthropic-messages" as const, catalog: "claude-sonnet-5-5" }) }, learned: null },
      extraModules: dispatcherSecurityModules({ env, runStopWired: runStopWiredFrom(env), projectTaskCap, clientConfiguration: {}, log: (entry) => { lines.push(entry); }, brokerClient: { send: async (command: InvokeCommand) => (options.send ?? ((c: InvokeCommand) => held.helper!.send(c)))(command) } }),
    });
    const registry = await built.app.registry();
    const store = registry.require("storage") as unknown as MemoryDocumentStore;
    held.store = store;
    held.helper = helperClient(store, options.answers ?? {});
    const start = (taskId: string) => registry.require("admission").admit({ companyId: A, idempotencyKey: `${RUN_START_ACTION}:${randomUUID()}`, action: RUN_START_ACTION, projectName: "web", subject: { type: "task", id: taskId } });
    const capUsd = (taskId: string) => hostedTaskCapUsd({ store, companyId: A, settings: SETTINGS, projectTaskCap })({ companyId: A, taskId, project: "web" });
    return { store, start, capUsd, lines, sent: () => held.helper!.sent };
  }

  it("the company's budget (a known figure from the helper) lowers the cap the dispatcher holds a task to, and none leaves the $10 ceiling", async () => {
    const lowered = await dispatcher({ answers: { nextCall: async () => ONE_CALL, figures: async () => ({ capMicros: 2_000_000, defaultMicros: undefined }) } });
    const taskId = await seedTask(lowered.store, { companyId: A });
    expect(await lowered.capUsd(taskId)).toBe(2);
    expect(lowered.sent().some((event) => event.source === COMPANY_TASK_CAP_SOURCE && event.taskId === taskId && event.companyId === A && event.project === "web")).toBe(true);
    const none = await dispatcher({ answers: { nextCall: async () => ONE_CALL, figures: async () => ({ capMicros: undefined, defaultMicros: undefined }) } });
    expect(await none.capUsd(await seedTask(none.store, { companyId: A }))).toBe(10);
    const defaulted = await dispatcher({ answers: { nextCall: async () => ONE_CALL, figures: async () => ({ capMicros: undefined, defaultMicros: 3_000_000 }) } });
    expect(await defaulted.capUsd(await seedTask(defaulted.store, { companyId: A }))).toBe(3);
  });

  it("a task that already has a limit of its own is held to the company's budget too, and an unknown budget refuses it (the hard cap's failure is not swallowed)", async () => {
    const withLimit = async (store: MemoryDocumentStore) => {
      const taskId = randomUUID();
      await store.put({ item: { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: A, project: "web", taskLimitMicros: 4_000_000 } });
      return taskId;
    };
    const lowered = await dispatcher({ answers: { nextCall: async () => ONE_CALL, figures: async () => ({ capMicros: 1_500_000, defaultMicros: undefined }) } });
    expect(await lowered.capUsd(await withLimit(lowered.store))).toBe(1.5);
    const unknown = await dispatcher({ answers: { nextCall: async () => ONE_CALL, figures: async () => { throw new Error("gateway down"); } } });
    await expect(unknown.capUsd(await withLimit(unknown.store))).rejects.toThrow(COMPANY_TASK_CAP_READ_FAILED);
  });

  it("a run whose next call could pass the company's budget is stopped at dispatch (the check now runs), and one inside it starts", async () => {
    const tight = await dispatcher({ answers: { nextCall: async () => ONE_CALL, figures: async () => ({ capMicros: 100_000, defaultMicros: undefined }) } });
    const refused = await tight.start(await seedTask(tight.store, { companyId: A }));
    expect(refused).toMatchObject({ allowed: false });
    expect(refused).not.toMatchObject({ code: "spend_unknown" });
    const roomy = await dispatcher({ answers: { nextCall: async () => ONE_CALL, figures: async () => ({ capMicros: 5_000_000, defaultMicros: undefined }) } });
    expect(await roomy.start(await seedTask(roomy.store, { companyId: A }))).toEqual({ allowed: true });
  });

  it("an unknown company budget refuses the run as spend_unknown, the way an unreadable project limit does: helper unreachable, bad answer, no function name, another company's task, a gateway the helper cannot read", async () => {
    const answers = { nextCall: async () => ONE_CALL, figures: async () => ({ capMicros: 5_000_000, defaultMicros: undefined }) };
    const refusing = { nextCall: answers.nextCall, figures: async (): Promise<{ capMicros: number | undefined; defaultMicros: number | undefined }> => { throw new Error("gateway down"); } };
    const budgetOnly = (send: (command: InvokeCommand) => Promise<unknown>) => async (command: InvokeCommand) => (payloadOf(command).source === COMPANY_TASK_CAP_SOURCE ? send(command) : reply({ state: "known", micros: ONE_CALL }));
    // A read that FAILED (the helper or the gateway did not answer) is refused as `spend_read_failed`, which the run-start gate asks again for before it stops; an answer that cannot be used stops at once as `spend_unknown`.
    const cases: Array<[string, Parameters<typeof dispatcher>[0], string]> = [
      ["invoke fails", { send: budgetOnly(async () => { throw new Error("AccessDeniedException"); }) }, "spend_read_failed"],
      ["times out", { send: budgetOnly(async () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); }) }, "spend_read_failed"],
      ["bad answer", { send: budgetOnly(async () => reply({ state: "known", capMicros: "lots", defaultMicros: null })) }, "spend_unknown"],
      ["the helper cannot read the gateway", { answers: refusing }, "spend_read_failed"],
      ["no helper function name", { env: environment({ [MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]: "" }), answers }, "spend_unknown"],
    ];
    for (const [name, options, code] of cases) {
      const w = await dispatcher(options);
      const taskId = await seedTask(w.store, { companyId: A });
      await expect(w.capUsd(taskId), name).rejects.toThrow(COMPANY_TASK_CAP_READ_FAILED);
      expect(await w.start(taskId), name).toMatchObject({ allowed: false, code });
      expect(w.lines.filter((line) => line.event === "dispatch.company_task_cap_unknown").length, name).toBeGreaterThan(0);
    }
    // A task of another company: the helper refuses it, so the company's budget is unknown and the run stops; no figure of the other company is read.
    const figures = vi.fn(answers.figures);
    const w = await dispatcher({ answers: { ...answers, figures } });
    const theirs = await seedTask(w.store, { companyId: B });
    expect(await w.start(theirs)).toMatchObject({ allowed: false });
    expect(figures).not.toHaveBeenCalled();
  });

  it("without a model gateway there is no company budget to read: the cap is the install's, as before, and the helper is never asked", async () => {
    const env = environment();
    delete env.ROVARA_CORE_MODEL_GATEWAY_URL;
    delete env.ROVARA_CORE_AGENT_MODEL;
    const readers = dispatcherHelperReaders({ clientConfiguration: {}, log: () => undefined, brokerClient: { send: async () => { throw new Error("must not be asked"); } } });
    expect(readers.companyTaskReaders(env)).toBeUndefined();
    expect(readers.endpointHosts(A, env)).toBeUndefined();
  });
});

describe("the helper builds both readers from its own four environment values (no new variable)", () => {
  const helperEnvironment: NodeJS.ProcessEnv = { STATE_TABLE_NAME: "State", ROVARA_CORE_MODEL_GATEWAY_URL: GATEWAY, ROVARA_CORE_AGENT_MODEL: "claude-sonnet-4-6",
    TASK_TOKEN_KEY_ARN: "arn:aws:kms:us-west-2:111122223333:key/abc", DEVELOPER_TOKEN_ISSUER: "https://signin.example.test/v1/auth" };
  const publicKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" });
  const fakeKms = (signed: string[] = []) => ({ send: async (command: { constructor: { name: string } }) => { signed.push(command.constructor.name); return { Signature: Buffer.alloc(256, 1), PublicKey: publicKey, KeyUsage: "SIGN_VERIFY" }; } });
  const withFetch = async <T>(answer: () => Promise<Response>, run: () => Promise<T>): Promise<{ result: T; urls: string[] }> => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(answer);
    try { const result = await run(); return { result, urls: spy.mock.calls.map((call) => typeof call[0] === "string" ? call[0] : "") }; } finally { spy.mockRestore(); }
  };

  it("host names: signs with the task key (the broker's role alone may) and answers the gateway's names for that company and project", async () => {
    const signed: string[] = [];
    const deps = endpointHostsDepsFromEnvironment({ env: helperEnvironment, store: () => new MemoryDocumentStore(), kms: () => fakeKms(signed) });
    const w = await withFetch(async () => new Response(JSON.stringify({ hosts: HOSTS })), () => answerEndpointHosts({ source: ENDPOINT_HOSTS_SOURCE, companyId: A, project: "web" }, deps));
    expect(w.result).toEqual({ state: "known", hosts: HOSTS });
    expect(signed).toContain("SignCommand");
    expect(w.urls).toEqual([`${GATEWAY}/v1/service/companies/${A}/projects/web/endpoint-hosts`]);
  });

  it("host names: no task key sends nothing and is unknown; a gateway that fails is unknown", async () => {
    const without = { ...helperEnvironment };
    delete without.TASK_TOKEN_KEY_ARN;
    const none = await withFetch(async () => new Response(JSON.stringify({ hosts: HOSTS })), () => answerEndpointHosts({ source: ENDPOINT_HOSTS_SOURCE, companyId: A, project: "web" }, endpointHostsDepsFromEnvironment({ env: without, store: () => new MemoryDocumentStore(), kms: () => fakeKms() })));
    expect(none.result).toEqual({ state: "unknown", reason: "no_reader" });
    expect(none.urls).toEqual([]);
    const down = await withFetch(async () => new Response("down", { status: 503 }), () => answerEndpointHosts({ source: ENDPOINT_HOSTS_SOURCE, companyId: A, project: "web" }, endpointHostsDepsFromEnvironment({ env: helperEnvironment, store: () => new MemoryDocumentStore(), kms: () => fakeKms() })));
    expect(down.result).toEqual({ state: "unknown", reason: "read_failed" });
  });

  it("company budget: the task's own project is asked of the gateway; a gateway that fails or lacks the route is unknown, never 'no cap'; no task key sends nothing", async () => {
    const store = new MemoryDocumentStore();
    const taskId = await seedTask(store, { companyId: A, project: "web" });
    const event = { source: COMPANY_TASK_CAP_SOURCE, companyId: A, taskId };
    const build = (env: NodeJS.ProcessEnv) => companyTaskCapDepsFromEnvironment({ env, store: () => store, kms: () => fakeKms() });
    const okBody = { version: 1, company: A, project: "web", taskCapMicros: 2_000_000 };
    const ok = await withFetch(async () => new Response(JSON.stringify(okBody)), () => answerCompanyTaskCap(event, build(helperEnvironment)));
    expect(ok.result).toEqual({ state: "known", capMicros: 2_000_000, defaultMicros: null });
    expect(ok.urls).toEqual([`${GATEWAY}/v1/service/companies/${A}/task-cap/web`]);
    // An older gateway's 404 is an answer that cannot be used; a 503 is a read that failed (asked once more, then unknown as a failed read).
    for (const [status, reason] of [[404, "unreadable"], [503, "read_failed"]] as const) expect((await withFetch(async () => new Response("x", { status }), () => answerCompanyTaskCap(event, build(helperEnvironment)))).result, String(status)).toEqual({ state: "unknown", reason });
    const without = { ...helperEnvironment };
    delete without.TASK_TOKEN_KEY_ARN;
    const none = await withFetch(async () => new Response(JSON.stringify(okBody)), () => answerCompanyTaskCap(event, build(without)));
    expect(none.result).toEqual({ state: "unknown", reason: "no_reader" });
    expect(none.urls).toEqual([]);
  });
});

describe("SOURCE-PIN (#1954): the helper's refusal is logged in fixed words", () => {
  const COMPANY = A;
  const setup: ModelSetup = { pattern: "customize", stepUp: false, by: "someone", at: "2026-12-01T00:00:00.000Z" };
  const rules: ModelRules = { ...DEFAULT_MODEL_RULES, sources: ["anthropic_key"] };
  const env: NodeJS.ProcessEnv = { STATE_TABLE_NAME: "State", ROVARA_CORE_MODEL_GATEWAY_URL: GATEWAY, ROVARA_CORE_AGENT_MODEL: "claude-sonnet-4-6", TASK_TOKEN_KEY_ARN: "arn:aws:kms:us-west-2:111122223333:key/abc", DEVELOPER_TOKEN_ISSUER: "https://signin.example.test/v1/auth" };

  it("a pinned company whose gateway has not confirmed the pin: the republish is refused, and the helper writes {event, companyId, reason} and nothing else (no error text)", async () => {
    const store = new MemoryDocumentStore();
    await store.put({ item: policyRow({ orgId: OrgIdSchema.parse(COMPANY), revision: 1, rules, pins: {}, setup, by: "someone", at: "2026-12-01T00:00:00.000Z" }) });
    const publicKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" });
    const kms = { send: async () => ({ Signature: Buffer.alloc(256, 1), PublicKey: publicKey, KeyUsage: "SIGN_VERIFY" }) };
    const lines: Array<Record<string, unknown>> = [];
    // The gateway never says it reads the claim (its health answer fails): the pinned company's call is refused, never sent unpinned.
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("down", { status: 503 }));
    try {
      const republish = republisherFromEnvironment({ env, store, kms: kms, now: Date.now, log: (entry) => { lines.push(entry); } });
      await expect(republish(COMPANY)).rejects.toThrow();
    } finally { fetcher.mockRestore(); }
    // One line per refused read (the helper reads the offered list and the engine list), each exactly the fixed fields.
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toEqual({ event: "source_pin_refused", companyId: COMPANY, reason: "gateway_not_confirmed" });
  });

  it("the deployed entry file gives the helper that sink (a stderr line with fixed fields), and each reader takes the log", () => {
    const entry = readFileSync(new URL("../../packages/broker/src/aws/broker-model-access.ts", import.meta.url), "utf8");
    expect(entry).toContain('const log = (entry: Record<string, unknown>): void => { process.stderr.write(');
    for (const call of ["republisherFromEnvironment(", "nextCallBoundDepsFromEnvironment(", "endpointHostsDepsFromEnvironment(", "companyTaskCapDepsFromEnvironment("]) {
      const line = entry.split("\n").find((text) => text.includes(call))!;
      expect(line, call).toMatch(/\blog\b/u);
    }
  });
});

describe("the wiring in dispatcher.ts (the deployed function, pinned as text where a unit cannot import it)", () => {
  const source = readFileSync(new URL("../../packages/broker/src/aws/dispatcher.ts", import.meta.url), "utf8");
  it("builds both reads over the helper and holds no signing path of its own for them", () => {
    expect(source).toContain("const helperReaders = dispatcherHelperReaders({ clientConfiguration: awsClientConfiguration, log: dispatcherLogLine });");
    expect(source).toContain("endpointHosts: helperReaders.endpointHosts,");
    expect(source).toContain("kms, helperReaders.companyTaskReaders)");
    // No reader of the dispatcher signs with the task key: the old reads are gone.
    expect(source).not.toContain("taskTokensFromEnvironment");
    expect(source).not.toContain("endpointHostsReader(");
    expect(source).not.toContain("companyTaskReadersFromEnvironment");
  });
});
