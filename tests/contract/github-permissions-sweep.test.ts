// The daily refresh of each GitHub installation's permission snapshot (github-permissions-sweep.ts), run by the reconciler: an installation bound before snapshots existed gets one without a claim or a
// webhook, at most once a day, with GitHub failures counted and logged and never failing the run, and an installation whose permissions are unknown never says "needs permissions".
import { describe, expect, it, vi } from "vitest";
import { GITHUB_APP_PERMISSIONS, githubGrantedPermissions, type GithubPermissionLevel } from "@agentx/contracts";
import { GithubInstallationBindings } from "../../packages/broker/src/aws/github-credentials.js";
import { githubConnectionsView } from "../../packages/broker/src/aws/github-connection-view.js";
import { SNAPSHOT_MAX_AGE_MS, SWEEP_INTERVAL_MS, SWEEP_READS_PER_RUN, sweepGithubPermissions } from "../../packages/broker/src/aws/github-permissions-sweep.js";
import { githubPermissionsSweepFromEnvironment, withGithubPermissionsSweep } from "../../packages/broker/src/aws/github-permissions-sweep-wiring.js";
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

interface Github { permissions?: Record<string, GithubPermissionLevel>; type?: string; fails?: Error }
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
    expect(githubPermissionsSweepFromEnvironment({}, { send: async () => ({}) }, "State")).toBeUndefined();
    expect(githubPermissionsSweepFromEnvironment({ GITHUB_APP_CREDENTIAL_REF: "ref" }, { send: async () => ({}) }, "State")).toBeUndefined();
    expect(githubPermissionsSweepFromEnvironment({ GITHUB_APP_CREDENTIAL_REF: "ref", GITHUB_APP_PRIVATE_KEY_SECRET_ARN: secret }, { send: async () => ({}) }, "")).toBeUndefined();
    expect(githubPermissionsSweepFromEnvironment({ GITHUB_APP_CREDENTIAL_REF: "ref", GITHUB_APP_PRIVATE_KEY_SECRET_ARN: secret }, { send: async () => ({}) }, "State")).toBeTypeOf("function");
    const logs: Array<Record<string, unknown>> = [];
    const failing = vi.fn(async () => { throw Object.assign(new Error("State unreachable"), { name: "ProvisionedThroughputExceededException" }); });
    const run = vi.fn(async () => ({ requeued: [] }));
    // With no sweep wired the run is the run itself.
    expect(withGithubPermissionsSweep(run, undefined)).toBe(run);
    const wired = withGithubPermissionsSweep(run, failing, (entry) => logs.push(entry));
    await expect(wired()).resolves.toEqual({ requeued: [] });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(logs).toEqual([{ event: "reconciler.github_permissions_sweep_failed", errorName: "ProvisionedThroughputExceededException" }]);
    // A run that throws still gets its sweep step, and its own error is the one the caller sees.
    const broken = withGithubPermissionsSweep(async () => { throw new Error("run failed"); }, async () => ({ state: "waiting" as const, read: 0, recorded: 0, failed: 0 }));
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
