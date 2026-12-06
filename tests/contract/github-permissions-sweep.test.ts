// The daily refresh of each GitHub installation's permission snapshot (github-permissions-sweep.ts), run by the reconciler: an installation bound before snapshots existed gets one without a claim or a
// webhook, at most once a day, with GitHub failures counted and logged and never failing the run, and an installation whose permissions are unknown never says "needs permissions".
import { describe, expect, it, vi } from "vitest";
import { GITHUB_APP_PERMISSIONS, githubGrantedPermissions, type GithubPermissionLevel } from "@agentx/contracts";
import { GithubInstallationBindings } from "../../packages/broker/src/aws/github-credentials.js";
import { githubConnectionsView } from "../../packages/broker/src/aws/github-connection-view.js";
import { SNAPSHOT_MAX_AGE_MS, SWEEP_BUDGET_MS, SWEEP_FAILURES_TO_STOP, SWEEP_INTERVAL_MS, SWEEP_READS_PER_RUN, sweepGithubPermissions } from "../../packages/broker/src/aws/github-permissions-sweep.js";
import { githubInstallationReader, githubPermissionsSweepFromEnvironment, installationReadOnlyFetch, withGithubPermissionsSweep } from "../../packages/broker/src/aws/github-permissions-sweep-wiring.js";
import { generateKeyPairSync } from "node:crypto";
import { GitHubAppCredentialProvider } from "../../packages/broker/src/plugins/code-host/github/client.js";
import { COMPANY_A, COMPANY_B } from "../../packages/testing/src/isolation/two-company.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";

const A = COMPANY_A.orgId, B = COMPANY_B.orgId;
const PERSON = "a".repeat(64);
const START = Date.parse("2026-12-05T12:00:00.000Z");
const FULL: Record<string, GithubPermissionLevel> = { ...GITHUB_APP_PERMISSIONS };
const LACKING: Record<string, GithubPermissionLevel> = { ...FULL, pull_requests: "read", checks: "read" };

/** The fake table with a ScanCommand (which it lacks): the table's own order, a start key, `Limit` items evaluated, then the sweep's filter on entityType and sort key. */
function scanning(db: FakeDynamoDb) {
  const calls = { scans: 0 };
  return { calls, send: async (command: { constructor: { name: string }; input: Record<string, unknown> }): Promise<unknown> => {
    if (command.constructor.name !== "ScanCommand") return db.send(command);
    calls.scans += 1;
    const { input } = command;
    const all = [...db.items.values()];
    const start = input.ExclusiveStartKey as { pk: string; sk: string } | undefined;
    const from = start === undefined ? 0 : all.findIndex((item) => item.pk === start.pk && item.sk === start.sk) + 1;
    const limit = input.Limit as number;
    const page = all.slice(from, from + limit);
    const values = input.ExpressionAttributeValues as Record<string, unknown>;
    const items = page.filter((item) => item.entityType === values[":binding"] && item.sk === values[":sk"]);
    const last = page.at(-1);
    return { Items: items.map((item) => ({ pk: item.pk, sk: item.sk, ...(item.state === undefined ? {} : { state: item.state }), ...(item.permissionsAt === undefined ? {} : { permissionsAt: item.permissionsAt }) })),
      ...(from + limit < all.length && last !== undefined ? { LastEvaluatedKey: { pk: last.pk, sk: last.sk } } : {}) };
  } };
}

interface Github { permissions?: Record<string, GithubPermissionLevel>; type?: string; fails?: Error; takesMs?: number }
function world(github: Record<number, Github>) {
  const db = new FakeDynamoDb({ seed: 5 });
  let now = START;
  const clock = () => now;
  const bindings = new GithubInstallationBindings(db, "State", clock);
  const store = scanning(db);
  const reads: number[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const run = () => sweepGithubPermissions({
    client: store, tableName: "State", now: clock, log: (entry) => logs.push(entry),
    installation: async (id) => {
      reads.push(id);
      const answer = github[id];
      now += answer?.takesMs ?? 0;
      if (answer?.fails !== undefined) throw answer.fails;
      return { ...(answer?.permissions === undefined ? {} : { permissions: answer.permissions }), account: { type: answer?.type ?? "Organization" } };
    },
    record: (id, permissions, login, type) => bindings.recordPermissions(id, permissions, login, type),
  });
  const bind = async (id: number, company: string, login: string, accountType?: "User" | "Organization") =>
    expect(await bindings.claimPerson(company, { installationId: id, accountLogin: login }, PERSON, accountType === undefined ? undefined : { accountType })).toBe("bound");
  const row = (id: number) => db.get(`GITHUB_INSTALLATION#${id}`, "BINDING")!;
  const read = async (company: string) => githubConnectionsView(await bindings.companyInstallations(company), new Map(), true);
  return { db, bindings, bind, run, reads, logs, row, read, advance: (ms: number) => { now += ms; } };
}

describe("the daily permission snapshot refresh", () => {
  it("stops a run when GitHub refuses several reads in a row (down, or the rate limit spent), goes on after them in the next run, and reads them again in the next pass", async () => {
    const down = Object.assign(new Error("GitHub App installation lookup failed with HTTP 403"), { name: "AgentXError" });
    const github: Record<number, Github> = {};
    for (let id = 1; id <= 6; id += 1) github[id] = id <= SWEEP_FAILURES_TO_STOP ? { fails: down } : { permissions: FULL };
    const h = world(github);
    for (let id = 1; id <= 6; id += 1) await h.bind(id, A, `acct${id}`);
    expect(await h.run()).toEqual({ state: "more", read: SWEEP_FAILURES_TO_STOP, recorded: 0, failed: SWEEP_FAILURES_TO_STOP });
    expect(h.reads).toEqual([1, 2, 3]);
    h.advance(600_000);
    expect(await h.run()).toEqual({ state: "done", read: 3, recorded: 3, failed: 0 });
    expect(h.reads).toEqual([1, 2, 3, 4, 5, 6]);
    for (let id = 1; id <= SWEEP_FAILURES_TO_STOP; id += 1) { expect(h.row(id).permissions).toBeUndefined(); github[id] = { permissions: FULL }; }
    h.advance(SWEEP_INTERVAL_MS);
    expect(await h.run()).toEqual({ state: "done", read: 6, recorded: 6, failed: 0 });
    expect(h.reads.slice(6)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("starts no GitHub read once the run's time is spent, even within one page, and resumes at the installation it did not read", async () => {
    const github: Record<number, Github> = {};
    for (let id = 1; id <= 4; id += 1) github[id] = { permissions: FULL, takesMs: SWEEP_BUDGET_MS / 2 };
    const h = world(github);
    for (let id = 1; id <= 4; id += 1) await h.bind(id, A, `acct${id}`);
    expect(await h.run()).toEqual({ state: "more", read: 2, recorded: 2, failed: 0 });
    expect(await h.run()).toEqual({ state: "done", read: 2, recorded: 2, failed: 0 });
    expect(h.reads).toEqual([1, 2, 3, 4]);
  });

  it("gives an installation bound before snapshots existed its snapshot, and its account type, without a claim or a webhook; then the connection read says what is missing", async () => {
    const h = world({ 101: { permissions: LACKING, type: "Organization" }, 202: { permissions: FULL, type: "User" } });
    await h.bind(101, A, "acme"); await h.bind(202, B, "beta");
    expect(h.row(101).permissions).toBeUndefined();
    // Before the refresh: unknown, so nothing is said (never a false "needs permissions").
    expect(await h.read(A)).not.toHaveProperty("reapprove");
    expect((await h.run())).toEqual({ state: "done", read: 2, recorded: 2, failed: 0 });
    expect(h.row(101)).toMatchObject({ permissions: LACKING, permissionsAt: new Date(START).toISOString(), accountType: "Organization" });
    expect(h.row(202)).toMatchObject({ permissions: FULL, accountType: "User" });
    expect(await h.read(A)).toMatchObject({ missing: ["Pull requests: Read and write", "Checks: Read and write"], reapproveUrl: "https://github.com/organizations/acme/settings/installations/101" });
    expect(await h.read(B)).not.toHaveProperty("reapprove");
  });

  it("points a legacy organization's installation at the organization's page once the refresh has read its type, and never changes a type already kept", async () => {
    const h = world({ 101: { permissions: LACKING, type: "Organization" }, 202: { permissions: LACKING, type: "User" } });
    await h.bind(101, A, "acme"); await h.bind(202, B, "beta", "Organization");
    expect(await h.read(A)).not.toHaveProperty("reapproveUrl");
    await h.run();
    expect(await h.read(A)).toMatchObject({ reapproveUrl: "https://github.com/organizations/acme/settings/installations/101" });
    // GitHub's answer does not overwrite what the claim recorded.
    expect(h.row(202).accountType).toBe("Organization");
  });

  it("reads an installation at most once a day: a fresh snapshot is skipped, and the pass itself starts once a day", async () => {
    const h = world({ 101: { permissions: FULL }, 202: { permissions: FULL } });
    await h.bind(101, A, "acme"); await h.bind(202, B, "beta");
    await h.run();
    expect(h.reads).toEqual([101, 202]);
    h.advance(SWEEP_INTERVAL_MS - 60_000);
    expect(await h.run()).toEqual({ state: "waiting", read: 0, recorded: 0, failed: 0 });
    expect(h.reads).toHaveLength(2);
    h.advance(60_000);
    // The pass starts again a day later, and each snapshot is by then older than the age a read waits for.
    expect(SNAPSHOT_MAX_AGE_MS).toBeLessThan(SWEEP_INTERVAL_MS);
    expect(await h.run()).toMatchObject({ state: "done", read: 2, recorded: 2 });
    expect(h.reads).toHaveLength(4);
  });

  it("skips an installation that is not active, and one whose snapshot is young", async () => {
    const h = world({ 101: { permissions: FULL }, 202: { permissions: FULL }, 303: { permissions: FULL } });
    await h.bind(101, A, "acme"); await h.bind(202, B, "beta"); await h.bind(303, A, "gamma");
    await h.bindings.markLifecycle(202, "suspend", "550e8400-e29b-41d4-a716-446655440011");
    await h.bindings.recordPermissions(303, LACKING);
    expect(await h.run()).toMatchObject({ read: 1, recorded: 1 });
    expect(h.reads).toEqual([101]);
    expect(h.row(303).permissions).toEqual(LACKING);
  });

  it("leaves what is unknown unknown: a refused read or one naming no permission records nothing, is logged by class only, and does not stop the others", async () => {
    const h = world({ 101: { fails: Object.assign(new Error("HTTP 401 for token ghs_secret_value"), { name: "AgentXError" }) }, 202: { }, 303: { permissions: LACKING } });
    await h.bind(101, A, "acme"); await h.bind(202, B, "beta"); await h.bind(303, A, "gamma");
    expect(await h.run()).toEqual({ state: "done", read: 3, recorded: 1, failed: 2 });
    expect(h.row(101).permissions).toBeUndefined();
    expect(h.row(202).permissions).toBeUndefined();
    expect(h.row(303).permissions).toEqual(LACKING);
    expect(h.logs).toContainEqual({ event: "github.permissions_sweep_read_failed", installationId: 101, errorName: "AgentXError" });
    expect(JSON.stringify(h.logs)).not.toContain("ghs_secret_value");
    expect(await h.read(B)).not.toHaveProperty("reapprove");
    // Tried again in the next pass, not in the next run.
    h.advance(60_000);
    expect(await h.run()).toMatchObject({ state: "waiting" });
    h.advance(SWEEP_INTERVAL_MS);
    await h.run();
    expect(h.reads.filter((id) => id === 101)).toHaveLength(2);
  });

  it("does a bounded amount per run and carries on from where it stopped", async () => {
    const ids = Array.from({ length: SWEEP_READS_PER_RUN + 5 }, (_, index) => 1000 + index);
    const h = world(Object.fromEntries(ids.map((id) => [id, { permissions: FULL }])));
    for (const id of ids) await h.bind(id, A, `org-${id}`);
    const first = await h.run();
    expect(first).toMatchObject({ state: "more", read: SWEEP_READS_PER_RUN, recorded: SWEEP_READS_PER_RUN });
    const second = await h.run();
    expect(second).toMatchObject({ state: "done", read: 5, recorded: 5 });
    expect(new Set(h.reads).size).toBe(ids.length);
    expect(h.reads).toHaveLength(ids.length);
  });

  it("saves where the pass ended so the next run waits; a run that loses the race to save its place changes nothing and fails nothing", async () => {
    const h = world({ 101: { permissions: FULL } });
    await h.bind(101, A, "acme");
    await h.run();
    const marker = h.db.get("GITHUB_PERMISSIONS_SWEEP", "STATE")!;
    expect(marker).toMatchObject({ entityType: "GITHUB_PERMISSIONS_SWEEP", nextSweepAt: new Date(START + SWEEP_INTERVAL_MS).toISOString() });
    expect(marker.cursor).toBeUndefined();
    const raced = world({ 101: { permissions: FULL } });
    await raced.bind(101, A, "acme");
    raced.db.injectFault({ command: "PutCommand", match: (input) => (input.Item as { pk?: string }).pk === "GITHUB_PERMISSIONS_SWEEP", error: { name: "ConditionalCheckFailedException" } });
    await expect(raced.run()).resolves.toMatchObject({ state: "done", read: 1 });
    expect(raced.db.get("GITHUB_PERMISSIONS_SWEEP", "STATE")).toBeUndefined();
  });

  it("is wired only where the reconciler has the table and the App's settings, and a failure in it never changes the reconciler's run", async () => {
    const secret = "arn:aws:secretsmanager:us-east-1:123456789012:secret:x";
    expect(githubPermissionsSweepFromEnvironment({}, { send: async () => ({}) }, "State", () => undefined)).toBeUndefined();
    expect(githubPermissionsSweepFromEnvironment({ GITHUB_APP_CREDENTIAL_REF: "ref" }, { send: async () => ({}) }, "State", () => undefined)).toBeUndefined();
    expect(githubPermissionsSweepFromEnvironment({ GITHUB_APP_CREDENTIAL_REF: "ref", GITHUB_APP_PRIVATE_KEY_SECRET_ARN: secret }, { send: async () => ({}) }, "", () => undefined)).toBeUndefined();
    expect(githubPermissionsSweepFromEnvironment({ GITHUB_APP_CREDENTIAL_REF: "ref", GITHUB_APP_PRIVATE_KEY_SECRET_ARN: secret }, { send: async () => ({}) }, "State", () => undefined)).toBeTypeOf("function");
    const logs: Array<Record<string, unknown>> = [];
    const failing = vi.fn(async () => { throw Object.assign(new Error("State unreachable"), { name: "ProvisionedThroughputExceededException" }); });
    const run = vi.fn(async () => ({ requeued: [] }));
    // With no sweep wired the run is the run itself.
    expect(withGithubPermissionsSweep(run, undefined, () => undefined)).toBe(run);
    const wired = withGithubPermissionsSweep(run, failing, (entry) => logs.push(entry));
    await expect(wired()).resolves.toEqual({ requeued: [] });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(logs).toEqual([{ event: "reconciler.github_permissions_sweep_failed", errorName: "ProvisionedThroughputExceededException" }]);
    // A run that throws still gets its sweep step, and its own error is the one the caller sees.
    const broken = withGithubPermissionsSweep(async () => { throw new Error("run failed"); }, async () => ({ state: "waiting" as const, read: 0, recorded: 0, failed: 0 }), () => undefined);
    await expect(broken()).rejects.toThrow("run failed");
  });
});

describe("a snapshot that cannot be trusted to be complete is no snapshot", () => {
  it("never reads a permission as missing when GitHub's answer for one the App needs is unreadable, or the answer is oversized", () => {
    expect(githubGrantedPermissions({ ...FULL, pull_requests: "owner" })).toBeUndefined();
    expect(githubGrantedPermissions({ ...FULL, checks: 3 })).toBeUndefined();
    expect(githubGrantedPermissions(Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`name_${String.fromCharCode(97 + (index % 26))}${"x".repeat(index % 7)}${String.fromCharCode(97 + Math.floor(index / 26))}`, "read"])))).toBeUndefined();
    // An unreadable entry for a permission the App does not use is simply dropped.
    expect(githubGrantedPermissions({ ...FULL, some_future_permission: "maybe" })).toEqual(FULL);
    expect(githubGrantedPermissions({})).toBeUndefined();
  });
});

describe("the sweep's GitHub access: the App's installation read and nothing else", () => {
  const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const ENV = { GITHUB_APP_CREDENTIAL_REF: "github-app", GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:111111111111:secret:agentx/github-app-AbCdEf" };
  function github() {
    const requests: Array<{ method: string; url: string; authorization: string }> = [];
    const secretReads: string[] = [];
    const fetchImplementation = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push({ method: init?.method ?? "GET", url, authorization: String((init?.headers as Record<string, string> | undefined)?.authorization ?? "") });
      const id = Number(/installations\/(\d+)$/u.exec(url)?.[1]);
      return new Response(JSON.stringify({ id, account: { login: `acct${id}`, id: 9, type: "Organization" }, repository_selection: "all", suspended_at: null, permissions: LACKING }), { status: 200 });
    }) as typeof fetch;
    const secrets = { send: async (command: { input: { SecretId: string } }) => { secretReads.push(command.input.SecretId); return { SecretString: KEY }; } };
    return { requests, secretReads, overrides: { fetchImplementation, secrets: secrets as never } };
  }

  it("reads each installation with GET /app/installations/{id} and the App's JWT only, and reads the key at most once a run, never keeping it for the next", async () => {
    const db = new FakeDynamoDb({ seed: 5 });
    const bindings = new GithubInstallationBindings(db, "State");
    for (const id of [101, 202]) expect(await bindings.claimPerson(A, { installationId: id, accountLogin: `acct${id}` }, PERSON)).toBe("bound");
    const g = github();
    const logs: string[] = [];
    const original = console.log;
    console.log = (line: unknown) => { logs.push(String(line)); };
    try {
      const step = githubPermissionsSweepFromEnvironment(ENV, scanning(db), "State", () => undefined, g.overrides)!;
      expect(await step()).toMatchObject({ state: "done", read: 2, recorded: 2 });
      expect(g.requests.map(({ method, url }) => `${method} ${url}`)).toEqual(["GET https://api.github.com/app/installations/101", "GET https://api.github.com/app/installations/202"]);
      for (const { authorization } of g.requests) expect(authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/u);
      expect(g.secretReads).toEqual([ENV.GITHUB_APP_PRIVATE_KEY_SECRET_ARN]);
      // The next pass (here: the marker and the snapshots made due again) is a new run: it reads the key again, so nothing of it was kept from the last run.
      db.delete("GITHUB_PERMISSIONS_SWEEP", "STATE");
      for (const id of [101, 202]) { const row = { ...db.get(`GITHUB_INSTALLATION#${id}`, "BINDING")! }; delete row.permissionsAt; db.set(row); }
      expect(await step()).toMatchObject({ state: "done", read: 2 });
      expect(g.secretReads).toHaveLength(2);
    } finally { console.log = original; }
    expect(logs.join("\n")).not.toContain("PRIVATE KEY");
    expect(logs.join("\n")).not.toContain(KEY.slice(40, 80));
  });

  it("refuses an installation token, a repository read or any write before it leaves the process, even if the client is asked for one", async () => {
    const g = github();
    const guarded = installationReadOnlyFetch(g.overrides.fetchImplementation);
    for (const [url, method] of [["https://api.github.com/app/installations/101/access_tokens", "POST"], ["https://api.github.com/repos/acme/app/contents/README.md", "GET"],
      ["https://api.github.com/app/installations/101", "DELETE"], ["https://api.github.com/app/installations/101?x=1", "GET"], ["https://evil.example/app/installations/101", "GET"]] as const) {
      await expect(guarded(url, { method }), `${method} ${url}`).rejects.toThrow("reads one installation and nothing else");
    }
    // The same guard under the App client: asking it for an installation token (it would POST /app/installations/{id}/access_tokens) fails, and GitHub is never called.
    const provider = new GitHubAppCredentialProvider({ credentialRef: "github-app", appId: "12345", getPrivateKey: async () => KEY, fetchImplementation: guarded });
    await expect(provider.organizationMembership(101, "acme", "ada", { system: "install" })).rejects.toThrow();
    expect(g.requests).toEqual([]);
    // The reader the sweep is given has the installation read and nothing else.
    expect(Object.keys(githubInstallationReader(ENV, g.overrides))).toEqual(["installation"]);
  });
});
