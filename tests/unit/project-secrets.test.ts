// SECRETS slice 1: a project's secrets, WRITTEN and READ (`/v1/dev/projects/{project}/secrets...`: core-host/project-secrets-routes.ts, core/project-secrets/{control,store}.ts). Every value here is a FAKE built at
// runtime. The mutants a reviewer would try are named in each test.
/* eslint-disable @typescript-eslint/no-explicit-any -- a JSON answer is read field by field */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { projectMetaKey, projectSecretKey, projectSecretStoreName, type AuditEvent, type OrgId } from "@agentx/contracts";
import { PROJECT_SECRET_STAND_IN_PREFIX, PROJECT_SECRET_WORDS } from "@preplabsai/rovara-code-api";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { isProjectSecretsPath, routeHostedProjectSecrets } from "../../packages/broker/src/core-host/project-secrets-routes.js";
import { admitSecretName, BEING_REMOVED_MESSAGE, type ConnectionSecrets } from "../../packages/broker/src/connections/org-secrets.js";
import type { RegistrySecretStore } from "../../packages/broker/src/core/project-registries/company-registry-control.js";
import { projectSecretReader } from "../../packages/broker/src/core/project-secrets/store.js";
import { deleteProjectSecrets } from "../../packages/broker/src/core/project-secrets/erase.js";
import type { SetupRunStanding } from "../../packages/broker/src/core-host/setup-run-routes.js";
import { COMPANY_A, COMPANY_B } from "../support/wiki-build-fixtures.js";

const ENV = "staging";
const PERSON = "p1".repeat(32);
const T0 = Date.parse("2026-11-30T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const PROJECT = "web";
/** A fake value assembled at runtime (never a literal in the source). */
const fakeValue = (tag: string): string => ["sk", "test", tag.padEnd(24, "x")].join("_");
const CANARY = fakeValue("CanaryOne");
const CANARY_TWO = fakeValue("CanaryTwo");
type Body = Record<string, any>;

const OWNER: SetupRunStanding = { access: "manage", basis: "company-owner", companyRole: "owner" };
const ADMIN: SetupRunStanding = { access: "manage", basis: "company-admin", companyRole: "admin" };
const PROJECT_ADMIN: SetupRunStanding = { access: "manage", basis: "project-admin", companyRole: "member", grant: "administrator" };
const VIEWER: SetupRunStanding = { access: "view" };
const NONE: SetupRunStanding = { access: "none" };

/** A company secret store that checks the name against the company (the real one's admit rule), keeps versions, knows secrets scheduled for deletion (7 days) and records every call. */
function fakeSecrets(now: () => number) {
  const held = new Map<string, string[]>();
  const scheduled = new Map<string, number>();
  const calls: Array<{ op: "put" | "scheduleDelete" | "read" | "restore"; company: string; name: string }> = [];
  let failWith: Error | undefined;
  const gone = (name: string): void => { const at = scheduled.get(name); if (at !== undefined && now() >= at + 7 * DAY) { held.delete(name); scheduled.delete(name); } };
  const store: ConnectionSecrets & RegistrySecretStore = {
    async read(company, name, versionId) {
      calls.push({ op: "read", company, name }); admitSecretName(ENV, company, name); gone(name);
      if (scheduled.has(name)) return undefined;
      if (versionId === undefined) return held.get(name)?.at(-1);
      const index = /^v(\d+)$/u.exec(versionId);
      return index === null ? undefined : held.get(name)?.[Number(index[1]) - 1];
    },
    async put() { throw new Error("project secrets never use the generic put"); },
    async putRegistryToken(company, name, value, hooks) {
      admitSecretName(ENV, company, name);
      if (!/\/org-connectors\/[^/]+\/pkgreg_[a-z0-9]{1,32}$/u.test(name)) throw new Error("that secret is not a company package token");
      if (failWith !== undefined) { calls.push({ op: "put", company, name }); throw failWith; }
      gone(name);
      const existed = held.has(name);
      let restored = false;
      if (scheduled.has(name)) { await hooks.beforeRestore(); calls.push({ op: "restore", company, name }); scheduled.delete(name); restored = true; }
      calls.push({ op: "put", company, name });
      const versions = held.get(name) ?? []; versions.push(value); held.set(name, versions);
      return { versionId: `v${versions.length}`, created: !existed, restored };
    },
    async scheduleDelete(company, name) { calls.push({ op: "scheduleDelete", company, name }); admitSecretName(ENV, company, name); if (failWith !== undefined) throw failWith; scheduled.set(name, now()); },
  };
  return { store, held, scheduled, calls, fail: (error: Error | undefined) => { failWith = error; } };
}

interface Options { standing?: SetupRunStanding; record?: (event: AuditEvent) => Promise<void> }

async function world(options: Options = {}) {
  const store = new MemoryDocumentStore();
  let clock = T0;
  let standing: SetupRunStanding | Error = options.standing ?? OWNER;
  const secrets = fakeSecrets(() => clock);
  const audited: AuditEvent[] = [];
  const audit = { record: async (event: AuditEvent) => { if (options.record !== undefined) await options.record(event); audited.push(event); } };
  for (const company of [COMPANY_A, COMPANY_B]) await store.put({ item: { ...projectMetaKey(company, PROJECT), entityType: "PROJECT_META", companyId: company, project: PROJECT, incarnationRevision: 1, status: "active" } });
  let projectExists = true;
  const flow = { store, projects: { latest: async () => (projectExists ? ({ definition: { name: PROJECT } } as never) : undefined) } };
  const call = async (method: string, path: string, input: { body?: unknown; raw?: string; company?: OrgId } = {}) => {
    const company = input.company ?? COMPANY_A;
    const answer = await routeHostedProjectSecrets({
      request: { method, path, headers: {}, body: input.raw ?? (input.body === undefined ? "" : JSON.stringify(input.body)) }, path,
      principal: { companyId: company, personId: PERSON, displayName: "x", roles: [], provider: "test" }, companyId: company, flow: flow as never,
      wiring: { env: ENV, secrets: secrets.store, standing: async () => { if (standing instanceof Error) throw standing; return standing; } }, audit, now: () => clock,
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Body, text: answer.body, headers: answer.headers };
  };
  const base = (name = "STRIPE_KEY", project = PROJECT) => `/v1/dev/projects/${project}/secrets/${name}`;
  const put = (name: string, value: string, extra: Record<string, unknown> = {}, who: { company?: OrgId } = {}) =>
    call("PUT", base(name), { body: { requestId: randomUUID(), expectedRevision: 0, value, ...extra }, ...who });
  const del = (name: string, extra: Record<string, unknown> = {}) => call("DELETE", base(name), { body: { requestId: randomUUID(), expectedRevision: 1, ...extra } });
  const list = (who: { company?: OrgId } = {}) => call("GET", `/v1/dev/projects/${PROJECT}/secrets`, who);
  return { store, secrets, audited, call, put, del, list, base, tick: (ms: number) => { clock += ms; }, now: () => clock, setStanding: (next: SetupRunStanding | Error) => { standing = next; }, removeProject: () => { projectExists = false; } };
}
type World = Awaited<ReturnType<typeof world>>;
const errorOf = (answer: { body: Body }): { code: string; message: string } => answer.body["error"] as { code: string; message: string };
const NAME = projectSecretStoreName(ENV, COMPANY_A, PROJECT, "STRIPE_KEY")!;
const everything = async (w: World): Promise<string> => {
  const rows = await w.store.query({ pk: projectSecretKey(COMPANY_A, PROJECT, "STRIPE_KEY").pk, limit: 1000 });
  return JSON.stringify({ rows: rows.items, audited: w.audited, calls: w.secrets.calls });
};

describe("the path", () => {
  it("is GET on the list and PUT or DELETE on one name, and nothing else", () => {
    expect(isProjectSecretsPath("/v1/dev/projects/web/secrets", "GET")).toBe(true);
    for (const method of ["PUT", "DELETE"]) expect(isProjectSecretsPath("/v1/dev/projects/web/secrets/STRIPE_KEY", method)).toBe(true);
    for (const [path, method] of [["/v1/dev/projects/web/secrets", "PUT"], ["/v1/dev/projects/web/secrets/STRIPE_KEY", "GET"], ["/v1/dev/projects/web/secrets/STRIPE_KEY", "POST"], ["/v1/dev/projects/web/secrets/A/B", "PUT"], ["/v1/dev/projects/web/secret", "GET"], ["/v1/app/projects/web/secrets", "GET"]]) {
      expect(isProjectSecretsPath(path!, method!), `${method} ${path}`).toBe(false);
    }
  });
});

describe("who may write", () => {
  // MUTANT W1: the capability row is dropped or widened (a viewer, contributor or plain member saves or deletes).
  it("a company owner, a company admin and the project's administrator save and delete; a reader is refused 403 in fixed words and nothing is stored", async () => {
    for (const standing of [OWNER, ADMIN, PROJECT_ADMIN]) {
      const w = await world({ standing });
      expect((await w.put("STRIPE_KEY", CANARY)).status).toBe(200);
      expect((await w.del("STRIPE_KEY")).status).toBe(200);
    }
    const w = await world({ standing: VIEWER });
    const refused = await w.put("STRIPE_KEY", CANARY);
    expect(refused.status).toBe(403);
    expect(errorOf(refused).message).toBe(PROJECT_SECRET_WORDS.adminOnly);
    expect((await w.del("STRIPE_KEY")).status).toBe(403);
    expect(w.secrets.calls).toEqual([]);
    expect(w.audited).toEqual([]);
    expect(await w.store.get(projectSecretKey(COMPANY_A, PROJECT, "STRIPE_KEY"))).toBeUndefined();
  });

  // MUTANT W2: a person with no role on the project (or another company's project) gets a different answer from a missing project.
  it("no role on the project, a missing project, a malformed name and an unreadable standing: the same 404 or a fixed 503, never a hint", async () => {
    const w = await world({ standing: NONE });
    expect((await w.list()).status).toBe(404);
    expect((await w.put("STRIPE_KEY", CANARY)).status).toBe(404);
    const missing = await world(); missing.removeProject();
    expect((await missing.list()).status).toBe(404);
    expect(errorOf(await missing.list()).message).toBe("project not found");
    const odd = await world();
    expect((await odd.call("GET", "/v1/dev/projects/%E0%A4%A/secrets")).status).toBe(404);
    const broken = await world({ standing: OWNER }); broken.setStanding(new Error("boom"));
    const answer = await broken.list();
    expect(answer.status).toBe(503);
    expect(errorOf(answer).message).toBe(PROJECT_SECRET_WORDS.unavailable);
  });
});

describe("saving", () => {
  // MUTANT S1: the value is kept in the row, the audit event or the answer.
  it("keeps the value in the company's secret store only: the row, the audit event, the answer and the list never hold it", async () => {
    const w = await world();
    const saved = await w.put("STRIPE_KEY", CANARY);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ name: "STRIPE_KEY", state: "set", revision: 1, setBy: PERSON });
    expect(w.secrets.held.get(NAME)).toEqual([CANARY]);
    expect(NAME).toMatch(/^agentx\/staging\/org-connectors\/org_a{20}\/pkgreg_p[0-9a-f]{30}$/u);
    expect(saved.text).not.toContain(CANARY);
    const listed = await w.list();
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({ secrets: [{ name: "STRIPE_KEY", state: "set", revision: 1 }], canEdit: true });
    expect(listed.text).not.toContain(CANARY);
    expect(await everything(w)).not.toContain(CANARY);
    expect(w.audited.map((event) => event.action)).toEqual(["project_secret.set"]);
    expect(w.audited[0]).toMatchObject({ companyId: COMPANY_A, actor: { type: "person", id: PERSON }, subject: { type: "project", id: PROJECT }, details: { project: PROJECT, name: "STRIPE_KEY", revision: 1, via: "form" } });
    expect(saved.headers["cache-control"]).toBe("no-store");
  });

  // MUTANT S2: the value or a fragment of it is logged by a console call on a refusal.
  it("logs nothing at all while saving or refusing", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    try {
      const w = await world();
      await w.put("STRIPE_KEY", CANARY);
      await w.put("path", CANARY);
      w.secrets.fail(new Error(`the store said ${CANARY}`));
      await w.put("OTHER_KEY", CANARY_TWO);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally { for (const spy of spies) spy.mockRestore(); }
  });

  // MUTANT N1: a reserved name (PATH, AWS_*, GIT_*, AGENTX_*, LD_*) or a lower-case name is accepted: it would rewrite the line's own environment.
  it("refuses names the system uses and names that are not capitals, in fixed words, before anything is stored", async () => {
    const w = await world();
    for (const name of ["PATH", "HOME", "AWS_SECRET_ACCESS_KEY", "GIT_ASKPASS", "AGENTX_TOKEN", "LD_PRELOAD", "BASH_ENV"]) {
      const answer = await w.put(name, CANARY);
      expect(answer.status, name).toBe(400);
      expect(errorOf(answer).message, name).toBe(PROJECT_SECRET_WORDS.nameReserved);
    }
    for (const name of ["stripe_key", "1KEY", "KEY-X", "A".repeat(65)]) {
      const answer = await w.put(name, CANARY);
      expect(answer.status, name).toBe(400);
      expect(errorOf(answer).message, name).toBe(PROJECT_SECRET_WORDS.nameInvalid);
    }
    expect(w.secrets.calls).toEqual([]);
    expect(w.audited).toEqual([]);
  });

  // MUTANT V1: a value under 8 characters is accepted (the redactor would not hide it); a value with a newline or a control character is accepted.
  it("refuses a value that is too short, too long, or not one plain line, without echoing it", async () => {
    const w = await world();
    for (const value of ["short", "x".repeat(4097), `${CANARY}\nsecond`, `${CANARY}\u0000`, `${CANARY}‮`]) {
      const answer = await w.put("STRIPE_KEY", value);
      expect(answer.status).toBe(400);
      expect(errorOf(answer).message).toBe(PROJECT_SECRET_WORDS.valueInvalid);
      expect(answer.text).not.toContain(CANARY);
    }
    expect(w.secrets.calls).toEqual([]);
  });

  // MUTANT T1: a stand-in value (Rovara's own placeholder) is stored as if it were a real secret, so it is later mistaken for one.
  it("refuses to store a stand-in value, in any case, and the reader never hands one out", async () => {
    const w = await world();
    for (const value of [`${PROJECT_SECRET_STAND_IN_PREFIX}STRIPE_KEY`, `x-${PROJECT_SECRET_STAND_IN_PREFIX.toUpperCase()}STRIPE_KEY`]) {
      const answer = await w.put("STRIPE_KEY", value);
      expect(answer.status).toBe(400);
      expect(errorOf(answer).message).toBe(PROJECT_SECRET_WORDS.standIn);
    }
    expect(w.secrets.calls).toEqual([]);
    await w.put("STRIPE_KEY", CANARY);
    w.secrets.held.set(NAME, [`${PROJECT_SECRET_STAND_IN_PREFIX}STRIPE_KEY`]);
    expect(await projectSecretReader({ env: ENV, store: w.store, secrets: w.secrets.store, now: w.now })(COMPANY_A, PROJECT, "STRIPE_KEY")).toBeUndefined();
  });

  it("refuses an unknown member, a bad request id and a missing revision, without echoing the body", async () => {
    const w = await world();
    for (const body of [{ requestId: randomUUID(), expectedRevision: 0, value: CANARY, extra: 1 }, { requestId: "nope", expectedRevision: 0, value: CANARY }, { requestId: randomUUID(), value: CANARY }]) {
      const answer = await w.call("PUT", w.base(), { body });
      expect(answer.status).toBe(400);
      expect(answer.text).not.toContain(CANARY);
    }
    expect((await w.call("PUT", w.base(), { raw: "{not json" })).status).toBe(400);
    expect(w.secrets.calls).toEqual([]);
  });

  // MUTANT R1: a replay of the request id writes a second version or a second audit record.
  it("answers a replay of the same request id with the status it made, writing and recording once", async () => {
    const w = await world();
    const requestId = randomUUID();
    const first = await w.call("PUT", w.base(), { body: { requestId, expectedRevision: 0, value: CANARY } });
    const again = await w.call("PUT", w.base(), { body: { requestId, expectedRevision: 0, value: CANARY } });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(w.secrets.held.get(NAME)).toHaveLength(1);
    expect(w.audited).toHaveLength(1);
  });

  // MUTANT R2: the revision fence is not checked (two admins overwrite each other).
  it("refuses a save made from a revision that is no longer current, and rotating means saving from the current one (a new version, the old one never served)", async () => {
    const w = await world();
    await w.put("STRIPE_KEY", CANARY);
    const stale = await w.put("STRIPE_KEY", CANARY_TWO);
    expect(stale.status).toBe(409);
    expect(errorOf(stale).message).toBe(PROJECT_SECRET_WORDS.stale);
    const rotated = await w.put("STRIPE_KEY", CANARY_TWO, { expectedRevision: 1 });
    expect(rotated.body).toMatchObject({ state: "set", revision: 2 });
    expect(w.audited.map((event) => event.action)).toEqual(["project_secret.set", "project_secret.replaced"]);
    const read = projectSecretReader({ env: ENV, store: w.store, secrets: w.secrets.store, now: w.now });
    expect(await read(COMPANY_A, PROJECT, "STRIPE_KEY")).toBe(CANARY_TWO);
  });

  // MUTANT A1: the secret is written before the audit record, or the save goes on when the record cannot be written.
  it("is not done when the audit record cannot be written: no secret, no row", async () => {
    const w = await world({ record: async () => { throw new Error("audit down"); } });
    const answer = await w.put("STRIPE_KEY", CANARY);
    expect(answer.status).toBe(503);
    expect(errorOf(answer).message).toBe(PROJECT_SECRET_WORDS.auditUnavailable);
    expect(w.secrets.calls).toEqual([]);
    expect(await w.store.get(projectSecretKey(COMPANY_A, PROJECT, "STRIPE_KEY"))).toBeUndefined();
  });

  // MUTANT E1: a secret store error is passed on in its own words (they can quote a name or a value).
  it("says fixed words when the secret store fails, whatever it said", async () => {
    const w = await world();
    w.secrets.fail(new Error(`the store said ${CANARY} at ${NAME}`));
    const answer = await w.put("STRIPE_KEY", CANARY);
    expect(answer.status).toBe(503);
    expect(errorOf(answer).message).toBe(PROJECT_SECRET_WORDS.unavailable);
    expect(answer.text).not.toContain(CANARY);
    expect(answer.text).not.toContain("pkgreg_");
    expect(await w.store.get(projectSecretKey(COMPANY_A, PROJECT, "STRIPE_KEY"))).toBeUndefined();
  });

  it("holds at most 32 secrets a project", async () => {
    const w = await world();
    for (let index = 0; index < 32; index += 1) expect((await w.put(`KEY_${String(index).padStart(2, "0")}`, CANARY)).status).toBe(200);
    const answer = await w.put("ONE_TOO_MANY", CANARY);
    expect(answer.status).toBe(400);
    expect(errorOf(answer).message).toBe(PROJECT_SECRET_WORDS.tooMany);
    // Replacing one that exists is still fine.
    expect((await w.put("KEY_00", CANARY_TWO, { expectedRevision: 1 })).status).toBe(200);
  });
});

describe("two projects and two companies never meet", () => {
  // MUTANT I1: the secret's store name leaves out the project (two projects share one value).
  it("the same name in two projects, and in two companies, is four different secrets", () => {
    const names = new Set([
      projectSecretStoreName(ENV, COMPANY_A, "web", "STRIPE_KEY"), projectSecretStoreName(ENV, COMPANY_A, "api", "STRIPE_KEY"),
      projectSecretStoreName(ENV, COMPANY_B, "web", "STRIPE_KEY"), projectSecretStoreName(ENV, COMPANY_B, "api", "STRIPE_KEY"),
    ]);
    expect(names.size).toBe(4);
    expect([...names].every((name) => name !== undefined && /^agentx\/staging\/org-connectors\/org_[ab]{20}\/pkgreg_p[0-9a-f]{30}$/u.test(name))).toBe(true);
    expect(projectSecretStoreName(ENV, "not-a-company", "web", "STRIPE_KEY")).toBeUndefined();
    expect(projectSecretStoreName(ENV, COMPANY_A, "web", "PATH")).toBeUndefined();
    expect(projectSecretStoreName("BAD ENV", COMPANY_A, "web", "STRIPE_KEY")).toBeUndefined();
    // The company's package token's own name can never be one of these.
    expect(projectSecretStoreName(ENV, COMPANY_A, "web", "STRIPE_KEY")).not.toMatch(/pkgreg_ghnpm$/u);
  });

  it("a person of another company reads and writes nothing of this one's", async () => {
    const w = await world();
    await w.put("STRIPE_KEY", CANARY);
    const theirs = await w.list({ company: COMPANY_B });
    expect(theirs.body["secrets"]).toEqual([]);
    expect(w.secrets.held.size).toBe(1);
  });
});

describe("deleting", () => {
  it("schedules the value's deletion with the recovery window and says so; the value is not served while it waits, and it is a plain 'not set' after the window", async () => {
    const w = await world();
    await w.put("STRIPE_KEY", CANARY);
    const deleted = await w.del("STRIPE_KEY");
    expect(deleted.body).toMatchObject({ state: "being_removed", revision: 2 });
    expect(w.secrets.calls.filter((call) => call.op === "scheduleDelete")).toHaveLength(1);
    expect(w.audited.map((event) => event.action)).toEqual(["project_secret.set", "project_secret.deleted"]);
    const read = projectSecretReader({ env: ENV, store: w.store, secrets: w.secrets.store, now: w.now });
    expect(await read(COMPANY_A, PROJECT, "STRIPE_KEY")).toBeUndefined();
    w.tick(8 * DAY);
    expect((await w.list()).body["secrets"]).toEqual([]);
    const again = await w.put("STRIPE_KEY", CANARY_TWO, { expectedRevision: 2 });
    expect(again.body).toMatchObject({ state: "set", revision: 3 });
    expect(await read(COMPANY_A, PROJECT, "STRIPE_KEY")).toBe(CANARY_TWO);
  });

  // SECRETS round 2, S2. MUTANT S2: PUT on a name in its recovery window is refused (a leaked key cannot be rotated for a week, and the words pointed at an action nobody could do).
  it("a name in its recovery window can be set again at once: the value is restored (audited), a new version is written, the row says set again, and the old value is never served", async () => {
    const w = await world();
    await w.put("STRIPE_KEY", CANARY);
    await w.del("STRIPE_KEY");
    w.tick(2 * DAY);
    const during = await w.put("STRIPE_KEY", CANARY_TWO, { expectedRevision: 2 });
    expect(during.status).toBe(200);
    expect(during.body).toMatchObject({ state: "set", revision: 3 });
    expect(during.body).not.toHaveProperty("removedAt");
    expect(w.audited.map((event) => event.action)).toEqual(["project_secret.set", "project_secret.deleted", "project_secret.replaced", "project_secret.restored"]);
    expect(w.secrets.calls.filter((call) => call.op === "restore")).toHaveLength(1);
    const read = projectSecretReader({ env: ENV, store: w.store, secrets: w.secrets.store, now: w.now });
    expect(await read(COMPANY_A, PROJECT, "STRIPE_KEY")).toBe(CANARY_TWO);
    // After the old window would have ended, the new value is still there (the deletion was cancelled).
    w.tick(10 * DAY);
    expect(await read(COMPANY_A, PROJECT, "STRIPE_KEY")).toBe(CANARY_TWO);
    expect(PROJECT_SECRET_WORDS.beingRemoved).not.toMatch(/anew/u);
  });

  it("refuses to delete what is not set, and a stale delete, in fixed words", async () => {
    const w = await world();
    expect((await w.del("STRIPE_KEY", { expectedRevision: 0 })).status).toBe(404);
    await w.put("STRIPE_KEY", CANARY);
    expect((await w.del("STRIPE_KEY", { expectedRevision: 5 })).status).toBe(409);
    expect(BEING_REMOVED_MESSAGE).toBeTruthy();
  });

  it("a delete the secret store refuses leaves the row as it was", async () => {
    const w = await world();
    await w.put("STRIPE_KEY", CANARY);
    w.secrets.fail(new Error("denied"));
    expect((await w.del("STRIPE_KEY")).status).toBe(503);
    expect((await w.list()).body["secrets"]).toMatchObject([{ state: "set", revision: 1 }]);
  });
});

describe("the one reader", () => {
  const readerOf = (w: World) => projectSecretReader({ env: ENV, store: w.store, secrets: w.secrets.store, now: w.now });

  // MUTANT X1: the reader serves the CURRENT version rather than the one the row names, a version a losing save wrote, or another project's value.
  it("serves the version the row names, only while it is set, only for this company and project", async () => {
    const w = await world();
    await w.put("STRIPE_KEY", CANARY);
    const read = readerOf(w);
    expect(await read(COMPANY_A, PROJECT, "STRIPE_KEY")).toBe(CANARY);
    // A version written by a save that lost its fence: nobody reads it.
    await w.secrets.store.putRegistryToken(COMPANY_A, NAME, CANARY_TWO, { beforeRestore: async () => undefined });
    expect(await read(COMPANY_A, PROJECT, "STRIPE_KEY")).toBe(CANARY);
    expect(await read(COMPANY_B, PROJECT, "STRIPE_KEY")).toBeUndefined();
    expect(await read(COMPANY_A, "api", "STRIPE_KEY")).toBeUndefined();
    expect(await read(COMPANY_A, PROJECT, "OTHER_KEY")).toBeUndefined();
    expect(await read(COMPANY_A, PROJECT, "PATH")).toBeUndefined();
  });

  // MUTANT X2: a value too short to be redacted (or with a control character) is handed on.
  it("treats a stored value that is too short or is not one plain line as not set", async () => {
    const w = await world();
    await w.put("STRIPE_KEY", CANARY);
    w.secrets.held.set(NAME, ["short"]);
    expect(await readerOf(w)(COMPANY_A, PROJECT, "STRIPE_KEY")).toBeUndefined();
    w.secrets.held.set(NAME, [`${CANARY}\nmore`]);
    expect(await readerOf(w)(COMPANY_A, PROJECT, "STRIPE_KEY")).toBeUndefined();
  });

  it("treats a damaged row as not set", async () => {
    const w = await world();
    await w.put("STRIPE_KEY", CANARY);
    const key = projectSecretKey(COMPANY_A, PROJECT, "STRIPE_KEY");
    await w.store.put({ item: { ...key, entityType: "PROJECT_SECRET", orgId: COMPANY_B, project: PROJECT, name: "STRIPE_KEY", state: "set", revision: 1, setAt: "x", setBy: "y", secretVersionId: "v1" } });
    expect(await readerOf(w)(COMPANY_A, PROJECT, "STRIPE_KEY")).toBeUndefined();
    expect((await w.put("STRIPE_KEY", CANARY_TWO, { expectedRevision: 1 })).status).toBe(503);
  });
});

describe("what no route can do", () => {
  // MUTANT Z1: a route that answers a value (a GET on one name, a 'reveal' member in the status).
  it("has no way to read one name, and a status line holds no value-shaped member", async () => {
    const w = await world();
    await w.put("STRIPE_KEY", CANARY);
    expect((await w.call("GET", w.base())).status).toBe(404);
    const status = ((await w.list()).body["secrets"] as Array<Record<string, unknown>>)[0]!;
    expect(Object.keys(status).sort()).toEqual(["name", "revision", "setAt", "setBy", "state"]);
  });
});

describe("round 2: audit ids and a project's removal", () => {
  // SECRETS round 2, S5. MUTANT S5: the event id is action:company:project:requestId, so two names saved under one request id collide (a sink that dedupes drops the second change, one that throws refuses it).
  it("the audit event id names the secret: one request id used for two names records two events", async () => {
    const w = await world();
    const requestId = randomUUID();
    expect((await w.put("STRIPE_KEY", CANARY, { requestId })).status).toBe(200);
    expect((await w.put("OTHER_KEY", CANARY_TWO, { requestId })).status).toBe(200);
    const ids = w.audited.map((event) => event.eventId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toContain("STRIPE_KEY");
    expect(ids[1]).toContain("OTHER_KEY");
  });

  // SECRETS round 2, S7. MUTANT S7: a removed project's rows and values stay (a project made again under the name would ADOPT the orphan value, and the values would be kept for ever).
  it("a project's removal schedules the deletion of every value it holds and removes every row, for that company and project only; repeating it is safe", async () => {
    const w = await world();
    await w.put("STRIPE_KEY", CANARY);
    await w.put("OTHER_KEY", CANARY_TWO);
    await w.del("OTHER_KEY");
    await w.put("STRIPE_KEY", CANARY, {}, { company: COMPANY_B });
    const before = w.secrets.calls.filter((call) => call.op === "scheduleDelete").length;
    const erased = await deleteProjectSecrets({ store: w.store, companyId: COMPANY_A, env: ENV, secrets: w.secrets.store }, PROJECT);
    expect(erased).toEqual({ rows: 2, scheduled: 2 });
    expect(w.secrets.calls.filter((call) => call.op === "scheduleDelete").length - before).toBe(2);
    expect((await w.list()).body["secrets"]).toEqual([]);
    expect(await w.store.get(projectSecretKey(COMPANY_A, PROJECT, "STRIPE_KEY"))).toBeUndefined();
    expect(await w.store.get(projectSecretKey(COMPANY_A, PROJECT, "OTHER_KEY"))).toBeUndefined();
    const read = projectSecretReader({ env: ENV, store: w.store, secrets: w.secrets.store, now: w.now });
    expect(await read(COMPANY_A, PROJECT, "STRIPE_KEY")).toBeUndefined();
    // The other company's project is untouched.
    expect((await w.list({ company: COMPANY_B })).body["secrets"]).toHaveLength(1);
    expect(await read(COMPANY_B, PROJECT, "STRIPE_KEY")).toBe(CANARY);
    expect(await deleteProjectSecrets({ store: w.store, companyId: COMPANY_A, env: ENV, secrets: w.secrets.store }, PROJECT)).toEqual({ rows: 0, scheduled: 0 });
    // A project made again under the name starts empty, and a first PUT is revision 1 (the old value is restored, then replaced, never read).
    const again = await w.put("STRIPE_KEY", CANARY_TWO);
    expect(again.body).toMatchObject({ state: "set", revision: 1 });
    expect(await read(COMPANY_A, PROJECT, "STRIPE_KEY")).toBe(CANARY_TWO);
  });

  it("a failure to schedule a value's deletion leaves its row, so the removal is repeated", async () => {
    const w = await world();
    await w.put("STRIPE_KEY", CANARY);
    w.secrets.fail(new Error("store down"));
    await expect(deleteProjectSecrets({ store: w.store, companyId: COMPANY_A, env: ENV, secrets: w.secrets.store }, PROJECT)).rejects.toThrow();
    expect(await w.store.get(projectSecretKey(COMPANY_A, PROJECT, "STRIPE_KEY"))).toBeDefined();
    w.secrets.fail(undefined);
    expect(await deleteProjectSecrets({ store: w.store, companyId: COMPANY_A, env: ENV, secrets: w.secrets.store }, PROJECT)).toEqual({ rows: 1, scheduled: 1 });
  });
});
