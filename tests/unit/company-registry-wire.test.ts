// REGISTRY-WIRE: a company's stored package token reaches a task's prepare in the DEPLOYED roots (the dispatcher builds the prepare payload; the broker serves the one-time token to the worker). The
// pieces (store, prepare, exchange) have their own tests; this file proves the roots hand them the company's store, so a company that stored a token gets its registries in the prepare request, a company
// that did not is unchanged, and the token is in no log line, stored row, answer or error. FAKE token, built at run time.
import { describe, expect, it, vi } from "vitest";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { PREPARE_COMPANY_REGISTRIES_FEATURE, PREPARE_REGISTRIES_FEATURE, companyRegistrySecretName, type OrgId } from "@agentx/contracts";
import { createBrokerCoreRoot } from "../../packages/broker/src/aws/core-engine-root.js";
import { createDispatcherCoreHost, dispatcherStopInstance } from "../../packages/broker/src/aws/worker-machines/dispatcher-core.js";
import { companyRegistryKey, COMPANY_REGISTRY_ENTITY } from "../../packages/broker/src/core/project-registries/company-registry-store.js";
import { COMPANY_REGISTRIES_UNREADABLE, registriesForPrepare } from "../../packages/broker/src/core/project-registries/prepare.js";
import type { ConnectionSecrets } from "../../packages/broker/src/connections/org-secrets.js";
import type { CoreRuntime } from "../../packages/broker/src/core-host/core-runtime.js";
import { createBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import { createFakeWorld, FAKE_COMPANY } from "../support/core-host-fakes.js";
import { createSessionMachinesWorld, COMPANY_A } from "../support/session-machines-world.js";
import { FakeDynamoDb } from "../support/ports/dynamodb-fake.js";
import { FakeSqs } from "../support/ports/sqs-fake.js";
import { FakeS3 } from "../support/ports/aws-fakes.js";

const held = vi.hoisted(() => ({ secrets: undefined as ConnectionSecrets | undefined, modules: undefined as unknown[] | undefined }));
// The deployment's adapters and the company-secrets session are the only fakes: the roots, the registry and the runtimes are real.
vi.mock("../../packages/broker/src/core-host/code-modules.js", async (original) => {
  const actual = await original<Record<string, (...args: unknown[]) => unknown>>();
  return { ...actual, codeAdapterModules: (...args: unknown[]) => held.modules ?? actual.codeAdapterModules!(...args) };
});
vi.mock("../../packages/broker/src/core-host/hosted-modules.js", async (original) => {
  const actual = await original<Record<string, (...args: unknown[]) => unknown>>();
  return { ...actual, hostedSecurityModules: (...args: unknown[]) => (held.modules === undefined ? actual.hostedSecurityModules!(...args) : []) };
});
vi.mock("../../packages/broker/src/aws/company-secrets-sessions.js", async (original) => {
  const actual = await original<Record<string, unknown>>();
  return { ...actual, companySecretsFromEnvironment: () => (held.secrets === undefined ? undefined : { env: "staging", secrets: held.secrets }) };
});

const HOST = "npm.pkg.github.com";
const TOKEN = ["ghp", "_", "WireCanary".padEnd(36, "x")].join("");
const OTHER = "org_bbbbbbbbbbbbbbbbbbbb";
const OTHER_TOKEN = ["ghp", "_", "OtherCanary".padEnd(36, "y")].join("");
const FEATURES = [PREPARE_REGISTRIES_FEATURE, PREPARE_COMPANY_REGISTRIES_FEATURE];
const PROJECT = { name: "payments", repositories: [] } as never;

/** The company's settings row exactly as the token route writes it (company-registry-store.ts). */
const settingsRow = (companyId: string) => ({ ...companyRegistryKey(companyId, HOST), entityType: COMPANY_REGISTRY_ENTITY, orgId: companyId, host: HOST, state: "set", scopes: ["@acme", "@acme-tools"], revision: 1, setAt: "2026-11-29T12:00:00.000Z", setBy: "person-1", secretVersionId: "v1", requestId: "r1" });

const prepareOf = async (runtime: CoreRuntime, companyId: string) => registriesForPrepare({ project: PROJECT, companyId, install: runtime.flow.deps.projectRegistries, features: FEATURES });

describe("the dispatcher root (it builds the prepare payload)", () => {
  const env: NodeJS.ProcessEnv = {
    CORE_DISPATCH_QUEUE_URL: "https://sqs.us-west-2.amazonaws.com/111122223333/agentx-staging-core-dispatch",
    CORE_DISPATCH_DEAD_LETTER_URL: "https://sqs.us-west-2.amazonaws.com/111122223333/agentx-staging-core-dispatch-dead", STATE_TABLE_NAME: "State",
    ARTIFACT_BUCKET_NAME: "artifacts", AWS_REGION: "us-west-2", EC2_WORKER_SUBNETS: "us-west-2a=subnet-0aaaaaaaaaaaaaaaa", EC2_WORKER_LAUNCH_TEMPLATE_ID: "lt-0123456789abcdef0",
  };
  const build = async () => {
    held.modules = undefined;
    const logs: Array<Record<string, unknown>> = [];
    const world = createSessionMachinesWorld();
    const owed = new Set<string>(["admission", "metering", "identity", "approvers", "audit-sink", "model-keys"]);
    const built = createDispatcherCoreHost({
      env, callbackSigningKey: "k".repeat(48), documentClient: world.db, clients: { dynamo: new FakeDynamoDb({ tableName: "State" }), sqs: new FakeSqs(), s3: new FakeS3({ bucket: "artifacts" }) },
      machines: { sessions: world.sessions, stopInstance: dispatcherStopInstance, sign: (message: Uint8Array) => world.sign(message), post: async () => ({ status: 500, body: "" }), ping: async () => undefined, verifyMachine: async () => ({ ok: true }) },
      changeVisibility: async () => undefined, log: (entry) => { logs.push(entry); }, now: () => new Date(),
      extraModules: createFakeWorld().modules.filter((module) => owed.has(module.point)),
      flow: { standingInstructions: null, modelAccess: null, learned: null },
    });
    return { runtime: await built.app.runtimeFor(COMPANY_A), logs };
  };

  it("a company that stored a token: its prepare request carries the registry (host and every scope), and the request names no token", async () => {
    const { runtime, logs } = await build();
    await runtime.flow.deps.store.put({ item: settingsRow(COMPANY_A) });
    const answer = await prepareOf(runtime, COMPANY_A);
    expect(answer).toStrictEqual({ registries: [
      { name: "ghnpm-1", kind: "npm", format: "npm", url: `https://${HOST}/`, scope: "@acme" },
      { name: "ghnpm-2", kind: "npm", format: "npm", url: `https://${HOST}/`, scope: "@acme-tools" },
    ] });
    expect(JSON.stringify([answer, logs])).not.toContain(TOKEN);
  });

  it("a company that stored none: no registries, the prepare is what it was", async () => {
    const { runtime } = await build();
    expect(await prepareOf(runtime, COMPANY_A)).toStrictEqual({});
  });

  it("another company's row is never read for this company, even while this company has its own row; and the dispatcher has no way to hand out a token", async () => {
    const { runtime } = await build();
    const B = "org_bbbbbbbbbbbbbbbbbbbb";
    await runtime.flow.deps.store.put({ item: { ...settingsRow(B), scopes: ["@other-company"] } });
    expect(await prepareOf(runtime, COMPANY_A)).toStrictEqual({});
    await runtime.flow.deps.store.put({ item: settingsRow(COMPANY_A) });
    expect(JSON.stringify(await prepareOf(runtime, COMPANY_A))).not.toContain("other-company");
    // A call that names the other company reads as nothing (the store is held to this runtime's company).
    expect(await runtime.flow.deps.projectRegistries!.company!.entries(B)).toEqual([]);
    // Nothing behind this store can give a token, whatever row exists.
    expect(await runtime.flow.deps.projectRegistries!.company!.token(COMPANY_A, HOST)).toBeUndefined();
    expect(await runtime.flow.deps.projectRegistries!.company!.token(B, HOST)).toBeUndefined();
  });

  it("a settings read that fails ends the prepare in the fixed sentence, whatever the store said", async () => {
    const { runtime, logs } = await build();
    const failing = { ...runtime.flow.deps.projectRegistries, company: { ...runtime.flow.deps.projectRegistries!.company!, entries: async () => { throw new Error(`down ${TOKEN}`); } } };
    expect(await registriesForPrepare({ project: PROJECT, companyId: COMPANY_A, install: failing, features: FEATURES })).toBe(COMPANY_REGISTRIES_UNREADABLE);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
  });
});

describe("the hosted broker root (it serves the token to the worker)", () => {
  const A = FAKE_COMPANY as OrgId;
  const build = async (withRole: boolean) => {
    const world = createFakeWorld();
    world.clock.now = Date.now();
    held.modules = world.modules;
    const reads: string[] = [];
    const name = companyRegistrySecretName("staging", A, HOST)!;
    const otherName = companyRegistrySecretName("staging", OTHER, HOST)!;
    // Company B HAS a secret too: only the fence (the store held to this runtime's company) keeps A's runtime from reading it.
    held.secrets = withRole ? { read: async (company: string, secretName: string) => { reads.push(`${company}:${secretName}`); return company === A && secretName === name ? TOKEN : company === OTHER && secretName === otherName ? OTHER_TOKEN : undefined; } } as never : undefined;
    const logs: Array<Record<string, unknown>> = [];
    const client = { async send(command: unknown) { if (!(command instanceof GetCommand)) throw new Error("unexpected write"); return { Item: undefined }; } };
    const root = createBrokerCoreRoot({
      env: {}, documentClient: client, stateTableName: "state", signInTableName: "signin", callbackSigningKey: Buffer.alloc(32, 7).toString(), repositoryGrantKey: Buffer.alloc(32, 7),
      codeModules: () => ({}) as never, repositoryCredential: async () => { throw new Error("unused"); }, origin: () => "https://api.example", log: (entry) => { logs.push(entry); },
      now: () => new Date(world.clock.now), ciReporting: { honest: true, ciMode: async () => "sandbox_only" as const },
      services: (companyId, flow, registry, wiring) => createBrokerCoreServices({ companyId, flow, registry, ciMode: wiring.ciMode!, now: () => new Date(world.clock.now), taskPeople: { documentClient: { send: async () => ({}) }, tableName: "state" } }),
    });
    return { runtime: await root.app.runtimeFor(A), logs, reads };
  };

  it("a company that stored a token: the prepare carries its registry, and the exchange's reader gives the worker that company's token and no other", async () => {
    const { runtime, logs, reads } = await build(true);
    await runtime.flow.deps.store.put({ item: settingsRow(A) });
    const answer = await prepareOf(runtime, A);
    expect(answer).toMatchObject({ registries: [{ scope: "@acme", url: `https://${HOST}/` }, { scope: "@acme-tools" }] });
    expect(reads).toEqual([]);
    const company = runtime.flow.deps.projectRegistries!.company!;
    expect(await company.token(A, HOST)).toStrictEqual({ token: TOKEN });
    // Company B has a row, a scope and a secret of its own: A's runtime lists none of it and never reads its secret.
    await runtime.flow.deps.store.put({ item: { ...settingsRow(OTHER), scopes: ["@other-company"] } });
    expect(JSON.stringify(await prepareOf(runtime, A))).not.toContain("other-company");
    expect(await company.entries(OTHER)).toEqual([]);
    expect(await company.token(OTHER, HOST)).toBeUndefined();
    expect(reads.every((read) => read.startsWith(`${A}:`))).toBe(true);
    expect(JSON.stringify([answer, logs, reads])).not.toContain(OTHER_TOKEN);
    expect(JSON.stringify([answer, logs])).not.toContain(TOKEN);
  });

  it("a company that stored none: no registries, and the secret is never read", async () => {
    const { runtime, reads } = await build(true);
    expect(await prepareOf(runtime, A)).toStrictEqual({});
    expect(await runtime.flow.deps.projectRegistries!.company!.token(A, HOST)).toBeUndefined();
    expect(reads).toEqual([]);
  });

  it("an install with no company-secrets role has no registries wiring: unchanged from before", async () => {
    const { runtime } = await build(false);
    expect(runtime.flow.deps.projectRegistries).toBeUndefined();
    expect(await prepareOf(runtime, A)).toStrictEqual({});
  });
});
