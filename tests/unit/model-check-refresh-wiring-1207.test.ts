// The deployed wiring of "an expired model check is redone by the broker" (#1963 F1): the dispatcher holds no signer and no task key, so the refresh must travel as a broker invoke that exists in the real assembly.
// Links: the infrastructure gives the dispatcher the broker function and the invoke permission (tests/contract/model-check-refresh-infrastructure.test.ts); dispatcher.ts builds the asker from that variable; the core host hands it
// to every company's step rule; the broker's router answers the event with the model check's publish. A missing link fails here.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_MODEL_RULES, agentModelIdentity, type ModelRules, type OrgId } from "@agentx/contracts";
import type { InvokeCommand } from "@aws-sdk/client-lambda";
import { dispatchCoreAndOperatorEvent } from "../../packages/broker/src/aws/broker-router.js";
import { createDispatcherCoreHost, dispatcherStopInstance } from "../../packages/broker/src/aws/worker-machines/dispatcher-core.js";
import { createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { MODEL_CHECK_REFRESH_FAILED, MODEL_CHECK_REFRESH_FUNCTION_VARIABLE, MODEL_CHECK_REFRESH_SOURCE, modelCheckRefreshCompanyOf, modelCheckRefreshFromEnvironment, refreshModelCheckOf } from "../../packages/broker/src/aws/model-check-refresh.js";
import { policyWrite } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { COMPANY_A, createSessionMachinesWorld } from "../support/session-machines-world.js";
import { createFakeWorld } from "../support/core-host-fakes.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";
import { FakeDynamoDb } from "../support/ports/dynamodb-fake.js";
import { FakeSqs } from "../support/ports/sqs-fake.js";
import { FakeS3 } from "../support/ports/aws-fakes.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

const INSTALL = "claude-sonnet-5-5";
const FUNCTION = "agentx-test-broker";
const ORG = "org_wiring12070000000000" as OrgId;
const rules: ModelRules = { ...DEFAULT_MODEL_RULES, sources: ["openai_key"] };
const setup = { pattern: "balanced" as const, slots: { strong: agentModelIdentity("gpt-6.2-sol"), fast: agentModelIdentity("gpt-6.1-terra") }, stepUp: true, by: "person-priya", at: "2026-12-07T00:00:00.000Z" };

describe("the model-check refresh event", () => {
  it("names exactly one company and nothing else", () => {
    expect(modelCheckRefreshCompanyOf({ source: MODEL_CHECK_REFRESH_SOURCE, companyId: ORG })).toBe(ORG);
    for (const bad of [undefined, null, {}, { source: MODEL_CHECK_REFRESH_SOURCE }, { source: MODEL_CHECK_REFRESH_SOURCE, companyId: "org_x" }, { source: MODEL_CHECK_REFRESH_SOURCE, companyId: ORG, extra: 1 }, { source: "agentx.core-job", companyId: ORG }]) expect(modelCheckRefreshCompanyOf(bad)).toBeUndefined();
  });

  it("the broker's side throws when the company has no model choice (nothing is published)", async () => {
    await expect(refreshModelCheckOf({ companyId: ORG, ready: async () => undefined, choiceFor: () => undefined })).rejects.toThrow(MODEL_CHECK_REFRESH_FAILED);
  });
});

describe("the dispatcher's asker", () => {
  it("is undefined without the broker function variable (nothing wired: the check is not redone)", () => {
    expect(modelCheckRefreshFromEnvironment({}, {})).toBeUndefined();
    expect(modelCheckRefreshFromEnvironment({ [MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]: "" }, {})).toBeUndefined();
    expect(modelCheckRefreshFromEnvironment({ [MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]: FUNCTION }, {})).toBeTypeOf("function");
  });

  /** The broker as the router serves it, behind a fake Lambda client (the payload and the answer cross as bytes). */
  async function brokerBehind(publish: () => Promise<void>, choice = true) {
    const sent: Array<{ FunctionName?: string; InvocationType?: string; Payload?: string }> = [];
    const core = { handleEvent: async (event: unknown) => {
      const companyId = modelCheckRefreshCompanyOf(event);
      if (companyId === undefined) throw new Error("not the refresh event");
      return await refreshModelCheckOf({ companyId, ready: async () => undefined, choiceFor: () => (choice ? { republish: publish } : undefined) });
    } };
    const client = { send: async (command: InvokeCommand) => {
      const input = command.input as { FunctionName?: string; InvocationType?: string; Payload?: Uint8Array };
      sent.push({ ...input, Payload: Buffer.from(input.Payload!).toString("utf8") });
      const answer = await dispatchCoreAndOperatorEvent(core as never, {} as never, undefined, JSON.parse(Buffer.from(input.Payload!).toString("utf8")), undefined, { logStderr: () => undefined } as never);
      return { StatusCode: 200, Payload: Buffer.from(JSON.stringify(answer)) };
    } };
    return { sent, ask: modelCheckRefreshFromEnvironment({ [MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]: FUNCTION }, {}, client)! };
  }

  it("invokes the broker once, in order, with only the company, and resolves when the broker published", async () => {
    const publish = vi.fn(async () => undefined);
    const { sent, ask } = await brokerBehind(publish);
    await ask(ORG);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ FunctionName: FUNCTION, InvocationType: "RequestResponse" });
    expect(JSON.parse(sent[0]!.Payload!)).toEqual({ source: MODEL_CHECK_REFRESH_SOURCE, companyId: ORG });
  });

  it("throws (fixed words) when the broker's publish fails, when it has no choice for the company, and when the invoke itself fails", async () => {
    await expect((await brokerBehind(async () => { throw new Error("the list could not be read"); })).ask(ORG)).rejects.toThrow(MODEL_CHECK_REFRESH_FAILED);
    await expect((await brokerBehind(async () => undefined, false)).ask(ORG)).rejects.toThrow(MODEL_CHECK_REFRESH_FAILED);
    const failing = modelCheckRefreshFromEnvironment({ [MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]: FUNCTION }, {}, { send: async () => { throw new Error("AccessDeniedException"); } })!;
    await expect(failing(ORG)).rejects.toThrow(MODEL_CHECK_REFRESH_FAILED);
    const functionError = modelCheckRefreshFromEnvironment({ [MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]: FUNCTION }, {}, { send: async () => ({ StatusCode: 200, FunctionError: "Unhandled", Payload: Buffer.from("{}") }) })!;
    await expect(functionError(ORG)).rejects.toThrow(MODEL_CHECK_REFRESH_FAILED);
  });
});

describe("the real dispatcher assembly", () => {
  const owed = new Set<string>(["admission", "metering", "identity", "approvers", "audit-sink", "model-keys"]);
  const route = { route: async () => ({ alias: INSTALL, api: "anthropic-messages" as const, catalog: INSTALL }) };
  function host(refreshModelCheck?: (companyId: OrgId) => Promise<void>, environment: NodeJS.ProcessEnv = {}, brokerClient?: { send(command: InvokeCommand): Promise<unknown> }) {
    const world = createSessionMachinesWorld();
    const clock = { ms: Date.now() };
    const inputs = {
      env: { CORE_DISPATCH_QUEUE_URL: "https://sqs.us-west-2.amazonaws.com/111122223333/agentx-staging-core-dispatch", CORE_DISPATCH_DEAD_LETTER_URL: "https://sqs.us-west-2.amazonaws.com/111122223333/agentx-staging-core-dispatch-dead", STATE_TABLE_NAME: "State",
        ARTIFACT_BUCKET_NAME: "artifacts", AWS_REGION: "us-west-2", EC2_WORKER_SUBNETS: "us-west-2a=subnet-0aaaaaaaaaaaaaaaa", EC2_WORKER_LAUNCH_TEMPLATE_ID: "lt-0123456789abcdef0", ...environment },
      callbackSigningKey: "k".repeat(48), documentClient: world.db, clients: { dynamo: new FakeDynamoDb({ tableName: "State" }), sqs: new FakeSqs(), s3: new FakeS3({ bucket: "artifacts" }) },
      machines: { sessions: world.sessions, stopInstance: dispatcherStopInstance, sign: (message: Uint8Array) => world.sign(message), post: async () => ({ status: 500, body: "" }), ping: async () => undefined, verifyMachine: async () => ({ ok: true }) },
      changeVisibility: async () => undefined, log: () => undefined, now: () => new Date(clock.ms),
      flow: { standingInstructions: null, modelAccess: route, learned: null },
      extraModules: createFakeWorld().modules.filter((module) => owed.has(module.point)),
      ...(refreshModelCheck === undefined ? {} : { refreshModelCheck }), ...(brokerClient === undefined ? {} : { brokerClient }),
    } as Parameters<typeof createDispatcherCoreHost>[0];
    return { built: createDispatcherCoreHost(inputs), clock };
  }

  /** The company's setup saved and its check published (as the broker did), then the step waits past the check's 60 seconds. `asker`: what the host is given (undefined: nothing wired). */
  async function assembled(asker: "none" | "broker" | "fails" | "environment", out: { republish?: () => Promise<void> } = {}, brokerClient?: { send(command: InvokeCommand): Promise<unknown> }) {
    const asked: string[] = [];
    const held: { broker?: ReturnType<typeof createAgentModelChoice> } = {};
    const given = asker === "none" || asker === "environment" ? undefined : async (companyId: OrgId) => { asked.push(companyId); if (asker === "fails") throw new Error("the broker could not be invoked"); await held.broker!.republish(); };
    const { built, clock } = host(given, asker === "environment" ? { [MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]: FUNCTION } : {}, brokerClient);
    const registry = await built.app.registry();
    const store = registry.require("storage");
    const reader = createFakeOfferedModels();
    reader.set(COMPANY_A, [INSTALL, "gpt-6.2-sol", "gpt-6.1-terra"]);
    const broker = held.broker = createAgentModelChoice({ store, companyId: COMPANY_A, audit: registry.require("audit-sink"), approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: COMPANY_A }), now: () => new Date(clock.ms) }), reader, defaultModel: async () => INSTALL, now: () => clock.ms });
    await store.transact(policyWrite({ orgId: COMPANY_A, seenRevision: 0, rules, pins: {}, setup, by: "person-priya", at: "2026-12-07T00:00:00.000Z" }));
    out.republish = () => broker.republish();
    await broker.stepModels.choose({ stage: "build" });
    clock.ms += 61_000;
    return { choose: async () => (await built.app.runtimeFor(COMPANY_A)).flow.deps.stepModels!.choose({ stage: "build" }), asked };
  }

  it("a company's step rule asks the broker (with that company) when its check ran out, and the step then runs on the setup's model", async () => {
    const w = await assembled("broker");
    expect(await w.choose()).toMatchObject({ ok: true, step: { model: { modelId: "gpt-6.1-terra" } } });
    expect(w.asked).toEqual([COMPANY_A]);
  });

  it("with no asker given, the host builds one from the dispatcher's environment (BROKER_FUNCTION_NAME): the real assembly invokes the broker function, and the step runs on the setup's model", async () => {
    const invoked: Array<{ name: string | undefined; payload: unknown }> = [];
    const held: { republish?: () => Promise<void> } = {};
    const brokerClient = { send: async (command: InvokeCommand) => {
      invoked.push({ name: command.input.FunctionName, payload: JSON.parse(Buffer.from(command.input.Payload as Uint8Array).toString("utf8")) });
      await held.republish!();
      return { StatusCode: 200, Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ refreshed: true, requestId: "core-engine" }) })) };
    } };
    try {
      const w = await assembled("environment", held, brokerClient);
      expect(await w.choose()).toMatchObject({ ok: true, step: { model: { modelId: "gpt-6.1-terra" } } });
      expect(invoked).toEqual([{ name: FUNCTION, payload: { source: MODEL_CHECK_REFRESH_SOURCE, companyId: COMPANY_A } }]);
    } finally { /* nothing to restore: the client is injected */ }
  });

  it("an asker that fails stops the step; with no asker wired the step stops as before and nothing is asked", async () => {
    const failing = await assembled("fails");
    expect(await failing.choose()).toMatchObject({ ok: false, code: "MODEL_STALE" });
    expect(failing.asked).toEqual([COMPANY_A]);
    const none = await assembled("none");
    expect(await none.choose()).toMatchObject({ ok: false, code: "MODEL_STALE" });
    expect(none.asked).toEqual([]);
  });
});

describe("dispatcher.ts", () => {
  const source = readFileSync(new URL("../../packages/broker/src/aws/dispatcher.ts", import.meta.url), "utf8");

  it("F1: no task-key signer or list reader of its own is built for the model check (the broker signs; the host builds the asker from the environment)", () => {
    expect(source).not.toContain("offeredModelsReaderFromEnvironment");
    expect(source).not.toMatch(/offeredModels:/u);
    expect(source).toMatch(/createDispatcherCoreHost\(\{\s*env: process\.env,/u);
  });
});
