// SECRETS slice 1, the broker half of the worker's exchange: `POST .../operations/<id>/project-secrets` (core/project-secrets/exchange.ts). Every value here is a FAKE built at runtime. What is held:
//   - the values go to the live, whole PREPARE of this company's workspace, for the names a PERSON-WRITTEN setup line of the Environment that workspace PINNED declares, and to nothing else;
//   - every release is audited before it leaves, counted, no-store, and in no log, error, record or audit event.
import { describe, expect, it, vi } from "vitest";
import { change, projectMetaKey, type AuditEvent, type JsonValue } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { RepositoryGrantService } from "../../packages/broker/src/repository-access.js";
import { createCallbackHandler } from "../../packages/broker/src/services/callbacks.js";
import { operationKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { saveEnvironment } from "../../packages/broker/src/core/environment/save.js";
import { environmentRevisionKey, type EnvironmentRepository } from "../../packages/broker/src/core/environment/store.js";
import { PROJECT_SECRET_REQUESTS_MAX_PER_OPERATION } from "../../packages/broker/src/core/project-secrets/exchange.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";
const OTHER_COMPANY = "org_bbbbbbbbbbbbbbbbbbbb";
const WS = "11111111-1111-4111-8111-111111111111";
const OP = "22222222-2222-4222-8222-222222222222";
const KEY = "k".repeat(32);
const PROJECT = "payments";
const API: EnvironmentRepository = { name: "api", url: "https://github.com/acme/api.git", path: "repo/api" };
const fakeValue = (tag: string): string => ["sk", "test", tag.padEnd(24, "x")].join("_");
const STRIPE = fakeValue("StripeOne");
const DB = fakeValue("DatabaseOne");
const NOW = Date.parse("2026-11-30T12:00:00.000Z");

interface Options { operation?: Record<string, unknown>; workspace?: Record<string, unknown>; noPin?: boolean; failAudit?: boolean; install?: "none"; values?: Record<string, string | undefined> }

async function world(options: Options = {}) {
  const store = new MemoryDocumentStore();
  const grants = new RepositoryGrantService(Buffer.alloc(32, 7), async () => ({ token: "unused" }));
  const log = vi.fn();
  const audit: AuditEvent[] = [];
  const auditSink = { stage: () => [], record: async (event: AuditEvent) => { if (options.failAudit === true) throw new Error(`ledger down ${STRIPE}`); audit.push(event); } };
  const values: Record<string, string | undefined> = options.values ?? { STRIPE_KEY: STRIPE, DATABASE_URL: DB };
  const reads: Array<{ orgId: string; project: string; name: string }> = [];
  const read = async (orgId: string, project: string, name: string) => { reads.push({ orgId, project, name }); return orgId === COMPANY && project === PROJECT ? values[name] : undefined; };
  for (const owner of [COMPANY, OTHER_COMPANY]) await store.put({ item: { ...projectMetaKey(owner, PROJECT), entityType: "PROJECT_META", companyId: owner, project: PROJECT, incarnationRevision: 1, status: "active" } });
  // The pinned Environment: a person's saved lines, one of which names the secrets.
  const saved = await saveEnvironment({ store, now: () => NOW }, {
    orgId: COMPANY, project: PROJECT, repository: API, by: "person-1",
    body: { expectedRevision: 0, install: [{ text: "npm ci" }, { text: "node scripts/seed.js", secrets: ["STRIPE_KEY", "DATABASE_URL"] }], checks: [] },
  });
  const pin = options.noPin === true ? {} : { environmentPin: [{ repo: "api", state: "set_up", revision: saved.revision, digest: saved.digest }] as unknown as JsonValue };
  await store.put({ item: { ...workspaceKey(COMPANY, WS), companyId: COMPANY, orgId: COMPANY, id: WS, projectName: PROJECT, projectRevision: 1, status: "PREPARING", activeOperationId: OP, fence: 1, ...pin, ...(options.workspace ?? {}) } });
  await store.put({ item: { ...operationKey(COMPANY, WS, OP), companyId: COMPANY, id: OP, workspaceId: WS, kind: "prepare", status: "RUNNING", fence: 1, requester: { personId: "person-1", provider: "test" }, dispatch: { payload: {} }, ...(options.operation ?? {}) } });
  const handlerFor = (owner: string) => createCallbackHandler({ flow: { store, companyId: owner, callbackSigningKey: KEY, projects: {} as never, ...(options.install === "none" ? {} : { projectSecrets: { read } }), audit: auditSink, log } as never, blobs: {} as never, grants });
  const grant = (input: { workspaceId?: string; operationId?: string; project?: string } = {}) => grants.issue({ ownerKey: "owner", projectName: input.project ?? PROJECT, workspaceId: input.workspaceId ?? WS, operationId: input.operationId ?? OP, repositories: [{ credentialRef: "github-app", repositoryUrl: API.url, access: "clone" }] });
  const ask = async (input: { company?: string; names?: unknown; body?: unknown; grantValue?: string | null } = {}) => {
    const grantValue = input.grantValue === undefined ? grant() : input.grantValue;
    return await handlerFor(input.company ?? COMPANY)({
      method: "POST", path: `/v1/internal/workspaces/${WS}/operations/${OP}/project-secrets`,
      headers: grantValue === null ? {} : { "x-agentx-repository-grant": grantValue }, body: JSON.stringify(input.body ?? { names: input.names ?? ["STRIPE_KEY"] }),
    });
  };
  const everythingStored = async (): Promise<string> => {
    const items: unknown[] = [];
    for (let cursor: string | undefined, page = await store.scanPage({ limit: 500 }); ; page = await store.scanPage({ limit: 500, cursor })) {
      items.push(...page.items);
      cursor = page.cursor;
      if (cursor === undefined) break;
    }
    return JSON.stringify(items);
  };
  return { store, grants, grant, ask, log, audit, reads, everythingStored, saved };
}
const body = (answer: { body?: string | undefined }): Record<string, unknown> => JSON.parse(answer.body ?? "{}") as Record<string, unknown>;

describe("the project secrets route", () => {
  it("gives the values a person-written line declared to the running preparation, no-store, audited, and nothing else stores or logs them", async () => {
    const w = await world();
    const answer = await w.ask({ names: ["STRIPE_KEY", "DATABASE_URL"] });
    expect(answer.statusCode, answer.body).toBe(200);
    expect(body(answer)).toStrictEqual({ values: { STRIPE_KEY: STRIPE, DATABASE_URL: DB }, missing: [] });
    expect(answer.headers?.["cache-control"]).toBe("no-store");
    expect(w.audit).toHaveLength(1);
    expect(w.audit[0]).toMatchObject({ companyId: COMPANY, action: "project_secret.used", actor: { type: "person", id: "person-1" }, subject: { type: "project", id: PROJECT }, details: { project: PROJECT, names: ["STRIPE_KEY", "DATABASE_URL"], workspaceId: WS, operationId: OP } });
    expect(w.log.mock.calls[0]?.[0]).toMatchObject({ event: "project_secrets.released", project: PROJECT, count: 2, missing: 0 });
    const everything = JSON.stringify(w.log.mock.calls) + JSON.stringify(w.audit) + await w.everythingStored();
    for (const value of [STRIPE, DB]) expect(everything).not.toContain(value);
  });

  // MUTANT D1: the broker trusts the worker's list (a name no line declared is released).
  it("refuses the whole request when a name is not declared by a line of the pinned Environment, reading and recording nothing", async () => {
    const w = await world();
    for (const names of [["OTHER_KEY"], ["STRIPE_KEY", "OTHER_KEY"]]) {
      const answer = await w.ask({ names });
      expect(answer.statusCode).toBe(403);
      expect(answer.body).not.toContain(STRIPE);
    }
    expect(w.reads).toEqual([]);
    expect(w.audit).toEqual([]);
  });

  // MUTANT D2: a line that is not a person's (scan, agent, learned) is allowed to declare: an AI-written script reaches a secret.
  it("releases nothing for a line that is not the person's, however the record came to hold the declaration", async () => {
    const w = await world();
    const key = environmentRevisionKey(COMPANY, PROJECT, "api", w.saved.revision);
    await w.store.update({ key, ops: [change.set("install", [{ text: "npm ci", source: { kind: "person" } }, { text: "node scripts/seed.js", source: { kind: "agent" }, secrets: ["STRIPE_KEY"] }] as unknown as JsonValue)] });
    expect((await w.ask({ names: ["STRIPE_KEY"] })).statusCode).toBe(403);
    expect(w.reads).toEqual([]);
  });

  // MUTANT D3: the broker reads the project's CURRENT record (a newer save declaring more) instead of the pinned one.
  it("judges the Environment the workspace PINNED, not a newer save", async () => {
    const w = await world();
    await saveEnvironment({ store: w.store, now: () => NOW + 1 }, { orgId: COMPANY, project: PROJECT, repository: API, by: "person-1", body: { expectedRevision: 1, install: [{ text: "npm ci" }, { text: "node scripts/seed.js", secrets: ["STRIPE_KEY", "DATABASE_URL", "EXTRA_KEY"] }], checks: [] } });
    expect((await w.ask({ names: ["EXTRA_KEY"] })).statusCode).toBe(403);
    expect((await w.ask({ names: ["STRIPE_KEY"] })).statusCode).toBe(200);
  });

  it("refuses a workspace with no pin and a pin that is not set up", async () => {
    const none = await world({ noPin: true });
    expect((await none.ask()).statusCode).toBe(403);
    const unreadable = await world({ workspace: { environmentPin: [{ repo: "api", state: "unreadable" }] } });
    expect((await unreadable.ask()).statusCode).toBe(403);
    expect(none.reads).toEqual([]);
    expect(unreadable.reads).toEqual([]);
  });

  it("says which names are not set, gives the rest, and records both", async () => {
    const w = await world({ values: { STRIPE_KEY: STRIPE } });
    const answer = await w.ask({ names: ["STRIPE_KEY", "DATABASE_URL"] });
    expect(body(answer)).toStrictEqual({ values: { STRIPE_KEY: STRIPE }, missing: ["DATABASE_URL"] });
    expect(w.audit[0]?.details).toMatchObject({ names: ["STRIPE_KEY"], missing: ["DATABASE_URL"] });
  });

  // MUTANT K1: another kind of operation (a task, a publication, a review), a preparation that is over, or one that only reads, is given a secret.
  it("is for a live, whole PREPARE only: not a task, not a read-only or pull-request preparation, not a stale fence, not an ended one", async () => {
    const cases: Array<[string, Options]> = [
      ["a task", { operation: { kind: "task" } }], ["a publication", { operation: { kind: "publish" } }],
      ["a read-only preparation (a Get ready session)", { operation: { dispatch: { payload: { readOnly: true } } } }],
      ["a preparation that checks out a pull request's head", { operation: { dispatch: { payload: { checkout: { pull: 3 } } } } }],
      ["a finished operation", { operation: { status: "SUCCEEDED" } }], ["a workspace no longer preparing", { workspace: { status: "READY" } }],
      ["another active operation", { workspace: { activeOperationId: "99999999-9999-4999-8999-999999999999" } }], ["a stale fence", { operation: { fence: 2 } }],
    ];
    for (const [label, options] of cases) {
      const w = await world(options);
      const answer = await w.ask();
      expect(answer.statusCode, label).toBe(403);
      expect(answer.body, label).not.toContain(STRIPE);
      expect(w.reads, label).toEqual([]);
      expect(w.audit, label).toEqual([]);
    }
  });

  it("needs this operation's own grant, signed, for this workspace, operation and project", async () => {
    const w = await world();
    expect((await w.ask({ grantValue: null })).statusCode).toBe(403);
    expect((await w.ask({ grantValue: "not-a-grant" })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await w.ask({ grantValue: w.grant({ operationId: "99999999-9999-4999-8999-999999999999" }) })).statusCode).toBe(403);
    expect((await w.ask({ grantValue: w.grant({ project: "billing" }) })).statusCode).toBe(403);
    expect(w.reads).toEqual([]);
  });

  // MUTANT C1: another company's flow reaches this company's workspace and values.
  it("takes the company from the stored record: another company's flow does not find the workspace, and reads nothing", async () => {
    const w = await world();
    const answer = await w.ask({ company: OTHER_COMPANY });
    expect(answer.statusCode).toBeGreaterThanOrEqual(400);
    expect(answer.body).not.toContain(STRIPE);
    expect(w.reads).toEqual([]);
  });

  it("answers a request a few times at most per operation", async () => {
    const w = await world();
    for (let count = 0; count < PROJECT_SECRET_REQUESTS_MAX_PER_OPERATION; count += 1) expect((await w.ask()).statusCode).toBe(200);
    const over = await w.ask();
    expect(over.statusCode).toBe(403);
    expect(over.body).not.toContain(STRIPE);
  });

  // MUTANT A1: the values leave although the release could not be recorded.
  it("refuses, with fixed words and no value, when the release cannot be recorded", async () => {
    const w = await world({ failAudit: true });
    const answer = await w.ask();
    expect(answer.statusCode).toBe(503);
    expect(answer.body).not.toContain(STRIPE);
    expect(JSON.stringify(w.log.mock.calls)).not.toContain(STRIPE);
  });

  it("is off on an install with no secret store", async () => {
    const w = await world({ install: "none" });
    const answer = await w.ask();
    expect(answer.statusCode).toBe(403);
    expect(w.reads).toEqual([]);
  });

  it("takes only a strict request: names in capitals, each at most once, not empty, nothing else", async () => {
    const w = await world();
    for (const bad of [{ names: [] }, { names: ["stripe_key"] }, { names: ["STRIPE_KEY"], extra: 1 }, { names: "STRIPE_KEY" }, {}, { names: Array.from({ length: 33 }, (_, index) => `K${index}`) }]) {
      expect((await w.ask({ body: bad })).statusCode, JSON.stringify(bad)).toBe(400);
    }
    // A name asked for twice is given once.
    expect(body(await w.ask({ names: ["STRIPE_KEY", "STRIPE_KEY"] }))).toStrictEqual({ values: { STRIPE_KEY: STRIPE }, missing: [] });
    expect(w.reads.filter((read) => read.name === "STRIPE_KEY").length).toBe(1);
  });
});
