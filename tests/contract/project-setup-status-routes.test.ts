// Guided onboarding PR 8: `GET /v1/dev/client/projects/{project}/setup-status` and `PUT .../setup-status/skips`.
// Each row's state comes from fixture records; two companies never read or change each other's project; a member reads but cannot set skips; the existing route table is unchanged.
import { eventsOf } from "../support/staged-events.js";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AgentXError, IMPLICIT_COMPANY_ID, NOT_IN_A_COMPANY_MESSAGE, ProjectSetupChecklistSchema, slackBindingPk, ProjectSetupSkipResponseSchema, workspaceProjectIndexValue } from "@agentx/contracts";
import { COMPANY_A, COMPANY_B } from "../../packages/testing/src/isolation/two-company.js";
import { companyMembershipFromDynamo } from "../../packages/broker/src/aws/company-check.js";
import { DEV_ROUTES } from "../../packages/broker/src/aws/dev-route-scopes.js";
import { routeDeveloperRequest, type DeveloperRouteDependencies } from "../../packages/broker/src/aws/developer-routes.js";
import {
  NOT_A_SETUP_ADMIN, SETUP_SKIPS_BODY, SETUP_SKIPS_STALE, SETUP_STATUS_UNREADABLE, readProjectSetupStatus, readSkips, setupSkipsKey,
} from "../../packages/broker/src/aws/project-setup-status.js";
import { projectSettingsKey } from "../../packages/broker/src/aws/project-settings.js";
import { setupAgentKey, setupPartition } from "../../packages/broker/src/core/environment/keys.js";
import { SETUP_AGENT_FAILURES } from "../../packages/broker/src/core/environment/run-state.js";
import { evalDiscoveryKey } from "../../packages/broker/src/core/eval-plan/eval-discovery.js";
import { modelSelectionPolicyKey } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { taskKey, workspacePartition } from "../../packages/broker/src/core/task-flow/keys.js";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { companyWorkspaceKey } from "../../packages/broker/src/aws/slack-workspace-binding.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { companyProjectRow } from "../support/company-layout-projects.js";
import { environmentCurrentKey, environmentDigest, environmentRevisionKey } from "../../packages/broker/src/core/environment/store.js";
import { CLIENT_MEMBERS_NOT_ALLOWED } from "../../packages/broker/src/aws/developer-routes.js";
import { LinearConnections, linearConnectionKey, linearTeamKey } from "../../packages/broker/src/aws/linear-connections.js";
import type { LinearConnectWiring } from "../../packages/broker/src/aws/linear-connect-routes.js";

const NOW = Date.parse("2026-11-17T12:00:00.000Z");
const TIME = "2026-11-01T09:00:00.000Z";
const ADA = "a".repeat(64);
const BEN = "b".repeat(64);
const CAT = "c".repeat(64);
const CANARY = "leak-canary-pr8";
const A = COMPANY_A.orgId;
const B = COMPANY_B.orgId;
const PATH = (project = "alpha") => `/v1/dev/client/projects/${project}/setup-status`;
const SKIPS = (project = "alpha") => `${PATH(project)}/skips`;
const TEAM = "T0123ABCD";
const CHANNEL = "C0123ABCD";

type Role = "owner" | "admin" | "member";
interface HarnessOptions { companies?: boolean; fullAccess?: boolean; linear?: boolean }

function harness(options: HarnessOptions = {}) {
  const db = new FakeDynamoDb({ seed: 5 });
  const claims: Record<string, unknown> = { azp: "web-app", env: "test", sub: ADA, sid: "s-ada", amr: "slack" };
  db.set({ pk: "SIGNIN_CLIENTS", sk: "CLIENT#web-app", entityType: "SIGN_IN_CLIENT", clientId: "web-app", name: "Web App", audience: "web-app", redirectUris: ["https://cloud.example.com/callback"], loopback: false, installLevel: true, secretHash: "f".repeat(64), ...(options.fullAccess === false ? {} : { fullAccess: true }), createdAt: TIME, updatedAt: TIME, updatedBy: "admin" });
  for (const [id, name, sid] of [[ADA, "Ada", "s-ada"], [BEN, "Ben", "s-ben"], [CAT, "Cat", "s-cat"]] as const) {
    db.set({ pk: `DEVELOPER#${id}`, sk: "META", developerId: id, provider: "slack", displayName: name, revoked: false });
    db.set({ pk: `SESSION#${sid}`, sk: "META", sessionId: sid, developerId: id, amr: "slack", clientId: "web-app", startedAt: new Date(NOW - 60_000).toISOString(), endsAt: NOW / 1000 + 3600 });
  }
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const deps: DeveloperRouteDependencies = {
    documentClient: db, tableName: "State", now: () => NOW,
    ...(options.companies === false ? {} : { companies: companyMembershipFromDynamo(db, "State") }),
    developer: {
      issuer: "https://signin.example.test", env: "test", methods: { slack: true, oidc: true }, signInTableName: "SignIn", slackTeamId: TEAM,
      verifyAccessToken: async () => claims, channelMembers: async (request) => ({ ok: true, memberOf: request.channelIds }),
      ...(options.linear === true ? { linearConnect: linearWiring(db) } : {}),
    },
  };
  const jwt = () => { const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url"); return `Bearer ${part({ alg: "none" })}.${part(claims)}.sig`; };
  const call = async (method: string, path: string, body?: unknown) => {
    const request = { method, path, headers: { authorization: jwt() }, requestId: "r", ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
    try { return { status: 200, body: await routeDeveloperRequest(deps, request, new URL(path, "https://broker.example.test")) as Record<string, unknown> }; } catch (error) {
      if (!(error instanceof AgentXError)) throw error;
      return { status: error.statusCode, body: { error: { code: error.code, message: error.message.slice(error.code.length + 2) } } as Record<string, unknown> };
    }
  };
  const as = (id: string, sid: string) => { claims.sub = id; claims.sid = sid; };
  // DEC 254zzz80: each person's live company decides where their grants live (a named company's own partition; the implicit company or none: the legacy row).
  const companyOfPerson = new Map<string, string>();
  const join = (id: string, companyId: string, role: Role) => (companyOfPerson.set(id, companyId), db.set({ pk: `COMPANY_MEMBER#${id}`, sk: "COMPANY", entityType: "COMPANY_MEMBERSHIP", personId: id, companyId, role, joinedAt: TIME }));
  const project = (name: string, companyId?: string, repositories: unknown[] = [{ name: "api", url: "https://github.com/acme/api", defaultBranch: "main" }]) =>
    db.set(companyProjectRow(companyId, name, 1, { repositories })); // DEC 254zzz80: a named company's project in its own partition
  const grantPk = (id: string) => { const companyId = companyOfPerson.get(id); return companyId === undefined || companyId === IMPLICIT_COMPANY_ID ? `MEMBER#${id}` : `ORG#${companyId}#MEMBER#${id}`; };
  const grant = (id: string, name: string, role: "administrator" | "developer") => db.set({ pk: grantPk(id), sk: `PROJECT#${name}`, entityType: "MEMBERSHIP", ownerKey: id, projectName: name, role, grantedAt: TIME });
  const ok = async (path = PATH()) => { const answer = await call("GET", path); expect(answer.status).toBe(200); return ProjectSetupChecklistSchema.parse(answer.body); };
  return { db, claims, deps, call, as, join, project, grant, ok };
}
/** The deployed Linear wiring's connections (linear-wiring.ts builds the same class) over the same table; nothing here talks to Linear. */
function linearWiring(db: FakeDynamoDb): LinearConnectWiring {
  const never = async () => { throw new Error("no Linear call in these tests"); };
  const connections = new LinearConnections({ documentClient: db, tableName: "State", sealer: { seal: never, open: never }, fetch: never, now: () => NOW, app: async () => undefined, log: () => undefined });
  return { connections, app: async () => undefined, fetch: never, log: () => undefined };
}
const pickTeam = (h: { db: FakeDynamoDb }, company: string, project: string, over: Record<string, unknown> = {}) => h.db.set({
  ...linearTeamKey(company, project), entityType: "LINEAR_PROJECT_TEAM", companyId: company, project, teamId: "team-1234", teamKey: "ENG", teamName: "Engineering", setBy: "a".repeat(64), setAt: TIME, ...over,
});
const linearConnected = (h: { db: FakeDynamoDb }, company: string, status: "connected" | "needs_reconnect" | "disconnected" = "connected") => h.db.set({
  ...linearConnectionKey(company), entityType: "LINEAR_CONNECTION", companyId: company, organizationId: "ws-1", workspaceName: "Acme", urlKey: "acme", status, statusAt: TIME,
  connectedBy: "a".repeat(64), connectedAt: TIME, version: 1,
});
type Harness = ReturnType<typeof harness>;
const error = (code: string, message: string) => ({ error: { code, message } });
const NOT_FOUND = { status: 404, body: error("NOT_FOUND", "project not found") };

// ---- fixtures: the saved Environment, the settings and the tasks as they look in the table

/** A repository's saved Environment (a CURRENT pointer and its revision), as a Get ready save leaves it. `noTests` is the "no automated tests" fact the revision may carry. */
function savedEnvironment(h: Harness, company: string, project: string, repo = "api", noTests?: { at: string; looked: string[] }, checks: Array<{ id: string; label: string; text: string }> = []) {
  const body = { repo, repoUrl: `https://github.com/acme/${repo}`, install: [], checks: checks.map((check) => ({ ...check, source: { kind: "person" as const } })) };
  const digest = environmentDigest(body);
  h.db.set({ ...environmentRevisionKey(company, project, repo, 1), entityType: "ENV_REVISION", ...body, revision: 1, parent: 0, digest, savedAt: TIME, savedBy: { kind: "person", id: "p" }, via: "person", ...(noTests === undefined ? {} : { noAutomatedTests: noTests }) });
  h.db.set({ ...environmentCurrentKey(company, project, repo), entityType: "ENV_CURRENT", repo, revision: 1, digest });
}
const RUN_STARTED = "2026-11-17T11:00:00.000Z";
/** A Get ready run that ended: the project's pointer (SETUP_DRAFT, AGENT) and its `setup_agent` task with the end the run recorded. */
function endedRun(h: Harness, company: string, project: string, result: Record<string, unknown>) {
  const taskId = `66666666-6666-4666-8666-${(company === A ? "1" : "2").padStart(12, "0")}`;
  h.db.set({ ...setupAgentKey(company, project), entityType: "SETUP_AGENT", orgId: company, project, taskId, requestId: "req-1", requestedBy: ADA, basedOnRevision: 1, startedAt: RUN_STARTED, limits: {} });
  h.db.set({ ...taskKey(taskId), entityType: "DEVELOPER_TASK", orgId: company, companyId: company, taskId, project, purpose: "setup_agent", sessionId: "sess-1", setupAgentResult: result });
}
/** A task a person started: the workspace in the project's index, its pointer and the task. */
function realTask(h: Harness, company: string, project: string, id: string, purpose?: string, legacy = false) {
  const taskId = `44444444-4444-4444-8444-${id.padStart(12, "0")}`;
  const workspaceId = `55555555-5555-4555-8555-${id.padStart(12, "0")}`;
  h.db.set({ pk: legacy ? `WORKSPACE#${workspaceId}` : workspacePartition(company, workspaceId), sk: "META", entityType: "WORKSPACE", id: workspaceId, companyId: company, orgId: company, projectName: project,
    workspaceProject: legacy ? project : workspaceProjectIndexValue(company, project), workspaceCreatedAt: TIME });
  h.db.set({ pk: legacy ? `WORKSPACE#${workspaceId}` : workspacePartition(company, workspaceId), sk: "DEVELOPER_TASK", entityType: "DEVELOPER_TASK_POINTER", taskId });
  h.db.set({ pk: `DEVTASK#${taskId}`, sk: "META", entityType: "DEVELOPER_TASK", companyId: company, taskId, project, ...(purpose === undefined ? {} : { purpose }) });
}
const bindChannel = (h: Harness, project: string, channelId = CHANNEL) => h.db.set({ pk: `SLACK_BINDING#${TEAM}`, sk: `CHANNEL#${channelId}`, teamId: TEAM, channelId, projectName: project, updatedAt: TIME });

/** Company A: Ada (admin), Ben (member), a project "alpha" of A. */
function companyA(options: HarnessOptions = {}) {
  const h = harness(options);
  h.join(ADA, A, "admin"); h.join(BEN, A, "member"); h.project("alpha", A);
  return h;
}

describe("the checklist's rows, each from its own records", () => {

  it("repos: a company's current revision with no readable repository is refused, never reported missing", async () => {
    // #1650: the built-in company's legacy project (read as stored, so unreadable or over-long repository lists reached this row) is gone; a company's project is read
    // from its own partition, where such a row does not parse as a project at all.
    const named = companyA();
    named.db.set({ pk: `ORG#${A}#PROJECT#empty`, sk: "REV#000000000001", entityType: "PROJECT", definition: { name: "empty", revision: 1, repositories: [{ nope: true }] } });
    // A named company's CURRENT revision that does not read is refused with the stable sentence (arch rule 9), not reported as a project that does not exist.
    const refused = await named.call("GET", PATH("empty"));
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain("[project_revision_unreadable]");
  });














  // L4-T5 (owner D9): the eval row is required only when evals were found. A finished run that found none leaves nothing to confirm, so the row is done by itself.





  it("AI and spend: the project's own budget, then the company's saved model, else the install's defaults", async () => {
    const h = companyA();
    expect((await h.ok()).aiAndSpend).toEqual({ state: "done", source: "default", companyModelSaved: false, modelBudgetUsd: null });
    h.db.set({ ...modelSelectionPolicyKey(A), entityType: "MODEL_SELECTION_POLICY", orgId: A, version: 1, revision: 2, rankingVersion: "g3-v1", stepOverrides: {} });
    expect((await h.ok()).aiAndSpend).toEqual({ state: "done", source: "company", companyModelSaved: true, modelBudgetUsd: null });
    h.db.set({ ...projectSettingsKey(A, "alpha"), entityType: "PROJECT_SETTINGS", companyId: A, projectName: "alpha", overrides: { model_budget_usd: 12.5 }, revision: 1, updatedAt: TIME, updatedBy: ADA });
    expect((await h.ok()).aiAndSpend).toEqual({ state: "done", source: "project", companyModelSaved: true, modelBudgetUsd: 12.5 });
  });

  it("AI and spend: a stored row that names another company or does not parse is a fixed 503, never a guess", async () => {
    const h = companyA();
    h.db.set({ ...projectSettingsKey(A, "alpha"), entityType: "PROJECT_SETTINGS", companyId: B, projectName: "alpha", overrides: { model_budget_usd: 1 }, revision: 1 });
    expect(await h.call("GET", PATH())).toEqual({ status: 503, body: error("RUNTIME_UNAVAILABLE", SETUP_STATUS_UNREADABLE) });
    h.db.delete(projectSettingsKey(A, "alpha").pk, "META");
    h.db.set({ ...modelSelectionPolicyKey(A), entityType: "MODEL_SELECTION_POLICY", orgId: B, version: 1, revision: 2, rankingVersion: "g3-v1", stepOverrides: {} });
    expect(await h.call("GET", PATH())).toEqual({ status: 503, body: error("RUNTIME_UNAVAILABLE", SETUP_STATUS_UNREADABLE) });
  });

  it("Slack channel: the project's binding in its company's own Slack partition makes it done; an old unscoped binding or another company's never counts", async () => {
    // An old unscoped binding of "alpha" on the install's team: never A's (#1650).
    const other = companyA();
    bindChannel(other, "alpha");
    expect((await other.ok()).slackChannel).toEqual({ state: "optional", channels: [] });
    // A's own binding, for a workspace A holds (the workspace service says whose a team is); B's binding of a same-named project is never A's.
    const h = companyA();
    h.deps.workspaces = { requireCompany: async (team: string) => (team === TEAM ? A : B) };
    for (const [company, team] of [[A, TEAM], [B, "T0BBBBBB1"]] as const) {
      h.db.set({ ...companyWorkspaceKey(company, team), entityType: "COMPANY_SLACK_WORKSPACE_VIEW", teamId: team, companyId: company, boundAt: TIME, boundBy: "operator" });
    }
    const bindIn = (company: string, team: string, project: string, channelId: string) => h.db.set({ pk: slackBindingPk(company, team), sk: `CHANNEL#${channelId}`, teamId: team, channelId, projectName: project, updatedAt: TIME });
    bindIn(A, TEAM, "alpha", CHANNEL); bindIn(A, TEAM, "other", "C0999ZZZZ"); bindIn(B, "T0BBBBBB1", "alpha", "C0888YYYY"); bindChannel(h, "alpha", "C0777XXXX");
    expect((await h.ok()).slackChannel).toEqual({ state: "done", channels: [{ channelId: CHANNEL }] });
  });

  it("linear and invites have no Code state yet: optional, or skipped", async () => {
    const h = companyA();
    expect(await h.call("PUT", SKIPS(), { row: "linear", skipped: true })).toMatchObject({ status: 200 });
    expect(await h.call("PUT", SKIPS(), { row: "invites", skipped: true })).toMatchObject({ status: 200 });
    const body = await h.ok();
    expect(body.linear).toEqual({ state: "skipped", team: null });
    expect(body.invites).toEqual({ state: "skipped" });
  });

  it("linear: the seam for the OAuth team pick (#838) makes it done, and a set-up row beats a skip", async () => {
    const h = companyA();
    h.db.set({ ...setupSkipsKey(A, "alpha"), entityType: "PROJECT_SETUP_SKIPS", companyId: A, project: "alpha", skipped: ["linear", "slackChannel"], revision: 1 });
    const status = await readProjectSetupStatus({
      documentClient: h.db, tableName: "State", now: () => NOW, companyId: A, project: "alpha", definition: { revision: 1, repositories: [] }, viewer: { companyRole: "admin", projectAdmin: false },
      readers: { channels: async () => [{ channelId: CHANNEL, name: "dev", isPrivate: false }], linearTeam: async () => ({ id: "team-1", name: "Platform" }) },
    });
    expect(status.linear).toEqual({ state: "done", team: { id: "team-1", name: "Platform" } });
    expect(status.slackChannel.state).toBe("done");
  });

  it("first task: a setup run's workspace is not a task; a task a person started is, and an old unscoped row never counts", async () => {
    const h = companyA();
    realTask(h, A, "alpha", "1", "setup_agent");
    // N5: a first task can start with no finished setup run (the AI row is done by default here).
    expect((await h.ok()).firstTask).toEqual({ state: "needs_you", hasTask: false, canStart: true });
    h.db.set({ pk: workspacePartition(A, "77777777-7777-4777-8777-777777777777"), sk: "META", entityType: "WORKSPACE", id: "77777777-7777-4777-8777-777777777777", companyId: A, orgId: A, projectName: "alpha", workspaceProject: workspaceProjectIndexValue(A, "alpha"), workspaceCreatedAt: TIME });
    expect((await h.ok()).firstTask.hasTask).toBe(false);
    realTask(h, A, "alpha", "2");
    expect((await h.ok()).firstTask).toEqual({ state: "done", hasTask: true, canStart: true });

    // #1650: a plain-named (unscoped) index row, seen from company A, is never read (company A reads its own partition only).
    const foreign = companyA();
    realTask(foreign, IMPLICIT_COMPANY_ID, "alpha", "4", undefined, true);
    // A legacy row that names no company at all: company A must not read it either.
    const bare = "88888888-8888-4888-8888-888888888881";
    foreign.db.set({ pk: `WORKSPACE#${bare}`, sk: "META", entityType: "WORKSPACE", id: bare, projectName: "alpha", workspaceProject: "alpha", workspaceCreatedAt: TIME });
    foreign.db.set({ pk: `WORKSPACE#${bare}`, sk: "DEVELOPER_TASK", entityType: "DEVELOPER_TASK_POINTER", taskId: "44444444-4444-4444-8444-000000000009" });
    foreign.db.set({ pk: "DEVTASK#44444444-4444-4444-8444-000000000009", sk: "META", entityType: "DEVELOPER_TASK", taskId: "44444444-4444-4444-8444-000000000009", project: "alpha" });
    expect((await foreign.ok()).firstTask.hasTask).toBe(false);
    // Defence in depth: a plain-named (legacy partition) row that even names company A is not read, because A never reads the legacy partition.
    const named = "88888888-8888-4888-8888-888888888882";
    foreign.db.set({ pk: `WORKSPACE#${named}`, sk: "META", entityType: "WORKSPACE", id: named, companyId: A, orgId: A, projectName: "alpha", workspaceProject: "alpha", workspaceCreatedAt: TIME });
    foreign.db.set({ pk: `WORKSPACE#${named}`, sk: "DEVELOPER_TASK", entityType: "DEVELOPER_TASK_POINTER", taskId: "44444444-4444-4444-8444-00000000000a" });
    foreign.db.set({ pk: "DEVTASK#44444444-4444-4444-8444-00000000000a", sk: "META", entityType: "DEVELOPER_TASK", companyId: A, taskId: "44444444-4444-4444-8444-00000000000a", project: "alpha" });
    expect((await foreign.ok()).firstTask.hasTask).toBe(false);
    // A task in A's own partition whose record names another org is not counted.
    realTask(foreign, A, "alpha", "b");
    foreign.db.set({ ...(foreign.db.get("DEVTASK#44444444-4444-4444-8444-00000000000b", "META") as object), orgId: B });
    expect((await foreign.ok()).firstTask.hasTask).toBe(false);
  });

});

// L4-T2 (setup review D1, G1, G6): "Setup run: Done" means a person APPROVED the setup and its check on a fresh machine is ready.

describe("AI and spend: done only while a model call is possible (G6)", () => {
  const read = async (modelCall?: () => Promise<boolean | null>) => {
    const h = companyA();
    savedEnvironment(h, A, "alpha");
    return ProjectSetupChecklistSchema.parse(await readProjectSetupStatus({
      documentClient: h.db, tableName: "State", now: () => NOW, companyId: A, project: "alpha", definition: { revision: 1, repositories: [{ name: "api", url: "https://github.com/acme/api", defaultBranch: "main" }] },
      viewer: { companyRole: "admin", projectAdmin: false }, readers: { channels: async () => [], ...(modelCall === undefined ? {} : { modelCall }) },
    }));
  };
  it("no key (the gateway says no call is possible): needs you, the first task cannot start, the AI row is the next required one", async () => {
    const body = await read(async () => false);
    expect(body.aiAndSpend).toEqual({ state: "needs_you", source: "default", companyModelSaved: false, modelBudgetUsd: null, modelCall: "none" });
    expect(body.firstTask.canStart).toBe(false);
    expect(body.progress.nextRequired).toBe("aiAndSpend");
    expect(body.setupRun.state).toBe("done");
  });
  it("a call is possible: done", async () => {
    const body = await read(async () => true);
    expect(body.aiAndSpend).toMatchObject({ state: "done", modelCall: "possible" });
    expect(body.firstTask.canStart).toBe(true);
  });
  it("the gateway could not say (null or a throw): not blocked on a guess, and said so", async () => {
    for (const reader of [async () => null, async (): Promise<boolean> => { throw new Error("gateway down"); }]) {
      const body = await read(reader);
      expect(body.aiAndSpend).toMatchObject({ state: "done", modelCall: "unknown" });
      expect(body.firstTask.canStart).toBe(true);
    }
  });
  it("an install with no gateway to ask: as before, no field", async () => {
    const body = await read();
    expect(body.aiAndSpend).toEqual({ state: "done", source: "default", companyModelSaved: false, modelBudgetUsd: null });
  });
});

describe("the setup row follows the saved Environment (SETUP-AGENT-REMOVAL)", () => {
  const read = async (h: Harness, repositories = [{ name: "api", url: "https://github.com/acme/api", defaultBranch: "main" }]) => ProjectSetupChecklistSchema.parse(await readProjectSetupStatus({
    documentClient: h.db, tableName: "State", now: () => NOW, companyId: A, project: "alpha", definition: { revision: 1, repositories },
    viewer: { companyRole: "admin", projectAdmin: false }, readers: { channels: async () => [] },
  }));
  it("no saved Environment and no run ever: the row needs you with status none, and the first task can still start (N5: a task is never blocked by setup)", async () => {
    const h = companyA();
    const body = await read(h);
    expect(body.setupRun).toEqual({ state: "needs_you", status: "none", approval: "none" });
    expect(body.firstTask.canStart).toBe(true);
  });
  // Row 139: the row reads the run's real result, never a hard-coded "none".
  it("a run that ended and saved nothing: the row says how it ended, with its stop word, its fixed sentence and what it cost", async () => {
    const h = companyA();
    endedRun(h, A, "alpha", { status: "failed", stop: "time_used", failure: SETUP_AGENT_FAILURES.time_used, summary: { stop: "time_used", commandsRun: 7, spendCents: 42, elapsedMs: 900_000, hostAsks: 0, partial: true } });
    const body = await read(h);
    expect(body.setupRun).toEqual({ state: "needs_you", status: "failed", approval: "none", startedAt: RUN_STARTED, elapsedMs: 900_000, costCents: 42, commandsRun: 7, partial: true, stop: "time_used", failure: SETUP_AGENT_FAILURES.time_used });
    expect(body.firstTask.canStart).toBe(true);
  });
  it("a run that ended ready but saved nothing reads ready; one that stopped at a limit with a partial proposal reads failed", async () => {
    const h = companyA();
    endedRun(h, A, "alpha", { status: "ready", stop: "proposed", summary: { stop: "proposed", commandsRun: 3, spendCents: 9, elapsedMs: 60_000, hostAsks: 0, partial: false } });
    expect((await read(h)).setupRun).toMatchObject({ state: "needs_you", status: "ready", costCents: 9, commandsRun: 3, stop: "proposed" });
    endedRun(h, A, "alpha", { status: "ready", stop: "budget_used", summary: { stop: "budget_used", commandsRun: 3, spendCents: 99, elapsedMs: 60_000, hostAsks: 0, partial: true } });
    expect((await read(h)).setupRun).toMatchObject({ state: "needs_you", status: "failed", partial: true, stop: "budget_used" });
  });
  it("a run another company started under the same project name is never read", async () => {
    const h = companyA();
    h.join(CAT, B, "admin"); h.project("alpha", B);
    endedRun(h, B, "alpha", { status: "failed", stop: "time_used", failure: SETUP_AGENT_FAILURES.time_used });
    expect((await read(h)).setupRun).toEqual({ state: "needs_you", status: "none", approval: "none" });
  });
  it("every repository saved: the row is done (approved, check ready), the eval row is done by itself and the first task can start", async () => {
    const h = companyA();
    savedEnvironment(h, A, "alpha");
    const body = await read(h);
    expect(body.setupRun).toEqual({ state: "done", status: "ready", approval: "approved", check: { status: "ready" } });
    expect(body.evalConfirm).toEqual({ state: "done", report: "none" });
    expect(body.firstTask.canStart).toBe(true);
  });
  it("one repository of two saved: not done", async () => {
    const h = companyA();
    savedEnvironment(h, A, "alpha", "api");
    const body = await read(h, [{ name: "api", url: "https://github.com/acme/api", defaultBranch: "main" }, { name: "web", url: "https://github.com/acme/web", defaultBranch: "main" }]);
    expect(body.setupRun.state).toBe("needs_you");
  });
  it("the saved Environment has no test command: ready_no_tests with where Rovara looked; a repository with a check never reads so", async () => {
    const h = companyA();
    const fact = { at: "2026-11-24T10:00:00.000Z", looked: ["tests_folder", "pytest_config"] };
    savedEnvironment(h, A, "alpha", "api", fact);
    expect((await read(h)).setupRun).toMatchObject({ state: "done", endState: "ready_no_tests", noAutomatedTests: fact });
    savedEnvironment(h, A, "alpha", "api", fact, [{ id: "unit", label: "Unit tests", text: "npm test" }]);
    expect((await read(h)).setupRun).not.toHaveProperty("endState");
  });
  it("an old setup-run record (the removed agent's pointer, proposal row or eval report) changes nothing: only the saved Environment counts", async () => {
    const h = companyA();
    h.db.set({ pk: setupPartition(A, "alpha"), sk: "APPLY", entityType: "SETUP_APPLY", orgId: A, project: "alpha", state: "approved" });
    h.db.set({ ...evalDiscoveryKey(A, "alpha", "11111111-1111-4111-8111-111111111111"), entityType: "EVAL_DISCOVERY", state: "reported" });
    const body = await read(h);
    expect(body.setupRun).toEqual({ state: "needs_you", status: "none", approval: "none" });
    expect(body.evalConfirm).toEqual({ state: "done", report: "none" });
  });
  it("another company's saved Environment under the same project name never counts", async () => {
    const h = companyA();
    h.join(CAT, B, "admin"); h.project("beta", B);
    savedEnvironment(h, B, "alpha");
    expect((await read(h)).setupRun.state).toBe("needs_you");
  });
});

describe("who may read, and which company's project it is", () => {
  it("any member of the project's company reads it, with no grant on the project", async () => {
    const h = companyA();
    h.as(BEN, "s-ben");
    const body = await h.ok();
    expect(body.viewer).toEqual({ companyRole: "member", projectAdmin: false, canSkip: false });
    expect(body.project).toBe("alpha");
  });

  it("another company's project, an unknown one and a bad name are the same answer", async () => {
    const h = companyA();
    h.project("foreign", B); h.grant(ADA, "foreign", "administrator");
    h.project("legacy"); // no company named: the implicit company's
    for (const project of ["foreign", "legacy", "nothing", "%E0%A4%A", "Bad_Name", CANARY]) {
      expect(await h.call("GET", PATH(project))).toEqual(NOT_FOUND);
      expect(await h.call("PUT", SKIPS(project), { row: "linear", skipped: true })).toEqual(NOT_FOUND);
    }
    // Nothing was written for any of them.
    expect(h.db.find((item) => typeof item.pk === "string" && item.pk.includes("SETUP_SKIPS#"))).toEqual([]);
  });

  it("a person who is not in any company, and a removed member, are refused like any company route (no company named)", async () => {
    const h = companyA();
    h.as(CAT, "s-cat");
    expect((await h.call("GET", PATH())).status).toBe(401);
    h.join(CAT, A, "member");
    h.db.set({ pk: `COMPANY_MEMBER#${CAT}`, sk: "COMPANY", entityType: "COMPANY_MEMBERSHIP", personId: CAT, companyId: A, role: "member", joinedAt: TIME, revokedAt: TIME });
    const refused = await h.call("GET", PATH());
    expect(refused.status).toBe(401);
    expect(JSON.stringify(refused.body)).not.toContain("alpha");
  });

  it("a sign-in client without full access is refused before the project is read", async () => {
    const h = companyA({ fullAccess: false });
    const refused = (method: string, path: string) => ({ status: 403, body: error("FORBIDDEN", `Web App needs full access for ${method} ${path}, which is off for it; an administrator can turn it on`) });
    expect(await h.call("GET", PATH())).toEqual(refused("GET", "/v1/dev/client/projects/{project}/setup-status"));
    expect(await h.call("PUT", SKIPS(), { row: "linear", skipped: true })).toEqual(refused("PUT", "/v1/dev/client/projects/{project}/setup-status/skips"));
  });

  it("two companies: company A reads only its own records for a project, whatever company B stored under the same name", async () => {
    const h = companyA();
    h.join(CAT, B, "admin"); h.project("beta", B);
    // B's records for B's project, and (a corrupted or hostile layout) B's records filed under A's project name.
    for (const [company, name] of [[B, "beta"], [B, "alpha"]] as const) {
      savedEnvironment(h, company, name);
      h.db.set({ ...setupSkipsKey(company, name), entityType: "PROJECT_SETUP_SKIPS", companyId: company, project: name, skipped: ["linear", "invites", "slackChannel"], revision: 1 });
      h.db.set({ ...projectSettingsKey(company, name), entityType: "PROJECT_SETTINGS", companyId: company, projectName: name, overrides: { model_budget_usd: 99 }, revision: 1, updatedAt: TIME, updatedBy: CAT });
      realTask(h, company, name, company === B && name === "alpha" ? "6" : "7");
    }
    h.db.set({ ...modelSelectionPolicyKey(B), entityType: "MODEL_SELECTION_POLICY", orgId: B, version: 1, revision: 5, rankingVersion: "g3-v1", stepOverrides: {} });
    const seenByA = await h.ok();
    expect(JSON.stringify(seenByA)).not.toContain(CANARY);
    // B's saved Environment under A's project name is B's, never A's: A's setup row is not done.
    expect(seenByA.setupRun).toEqual({ state: "needs_you", status: "none", approval: "none" });
    expect(seenByA.evalConfirm).toEqual({ state: "done", report: "none" });
    expect(seenByA.aiAndSpend).toEqual({ state: "done", source: "default", companyModelSaved: false, modelBudgetUsd: null });
    expect(seenByA.firstTask.hasTask).toBe(false);
    expect([seenByA.linear.state, seenByA.invites.state, seenByA.slackChannel.state]).toEqual(["optional", "optional", "optional"]);
    // And B's own project is B's alone.
    h.as(CAT, "s-cat");
    expect(await h.call("GET", PATH("alpha"))).toEqual(NOT_FOUND);
    const seenByB = await h.ok(PATH("beta"));
    expect(seenByB.setupRun).toMatchObject({ state: "done", approval: "approved" });
    expect(seenByB.aiAndSpend).toMatchObject({ source: "project", modelBudgetUsd: 99 });
  });

  it("two companies: company A cannot set company B's skips, and B's skip record is never read or changed", async () => {
    const h = companyA();
    h.join(CAT, B, "owner"); h.project("beta", B);
    h.db.set({ ...setupSkipsKey(B, "beta"), entityType: "PROJECT_SETUP_SKIPS", companyId: B, project: "beta", skipped: ["linear"], revision: 1 });
    const before = structuredClone(h.db.get(setupSkipsKey(B, "beta").pk, "META"));
    const logs = eventsOf(h.db).length;
    expect(await h.call("PUT", SKIPS("beta"), { row: "linear", skipped: false })).toEqual(NOT_FOUND);
    expect(await h.call("PUT", SKIPS("beta"), { row: "invites", skipped: true })).toEqual(NOT_FOUND);
    expect(h.db.get(setupSkipsKey(B, "beta").pk, "META")).toEqual(before);
    expect(eventsOf(h.db).length).toBe(logs);
    // A record filed under A's own key but naming B is refused, never applied.
    h.db.set({ ...setupSkipsKey(A, "alpha"), entityType: "PROJECT_SETUP_SKIPS", companyId: B, project: "alpha", skipped: ["linear"], revision: 1 });
    expect(await h.call("GET", PATH())).toEqual({ status: 503, body: error("RUNTIME_UNAVAILABLE", SETUP_STATUS_UNREADABLE) });
    expect(await h.call("PUT", SKIPS(), { row: "invites", skipped: true })).toEqual({ status: 503, body: error("RUNTIME_UNAVAILABLE", SETUP_STATUS_UNREADABLE) });
  });

  it("#1650: without a company layer there is no project: reads and skips are refused, and nothing is written", async () => {
    const h = harness({ companies: false });
    h.project("alpha"); h.grant(ADA, "alpha", "administrator");
    const refused = { status: 403, body: error("FORBIDDEN", NOT_IN_A_COMPANY_MESSAGE) };
    expect(await h.call("GET", PATH())).toEqual(refused);
    expect(await h.call("PUT", SKIPS(), { row: "linear", skipped: true })).toEqual(refused);
    expect(h.db.find((item) => item.entityType === "PROJECT_SETUP_SKIPS")).toEqual([]);
  });
});

describe("setting a skipped optional row", () => {
  it("a company owner or admin sets and clears it; the answer lists every skipped row in the table's order", async () => {
    const h = companyA();
    expect(await h.call("PUT", SKIPS(), { row: "invites", skipped: true })).toEqual({ status: 200, body: { project: "alpha", row: "invites", skipped: true, skippedRows: ["invites"] } });
    const second = await h.call("PUT", SKIPS(), { row: "slackChannel", skipped: true });
    expect(second.body).toEqual({ project: "alpha", row: "slackChannel", skipped: true, skippedRows: ["slackChannel", "invites"] });
    expect(ProjectSetupSkipResponseSchema.safeParse(second.body).success).toBe(true);
    expect((await h.ok()).slackChannel.state).toBe("skipped");
    expect((await h.call("PUT", SKIPS(), { row: "invites", skipped: false })).body).toMatchObject({ skipped: false, skippedRows: ["slackChannel"] });
    expect(await readSkips(h.db, "State", A, "alpha")).toEqual({ skipped: ["slackChannel"], revision: 3 });
    h.join(ADA, A, "owner");
    expect(await h.call("PUT", SKIPS(), { row: "linear", skipped: true })).toMatchObject({ status: 200 });
  });

  it("the project's administrator may set it though a plain company member", async () => {
    const h = companyA();
    h.grant(BEN, "alpha", "administrator");
    h.as(BEN, "s-ben");
    expect(await h.call("PUT", SKIPS(), { row: "linear", skipped: true })).toMatchObject({ status: 200 });
    expect((await h.ok()).viewer).toEqual({ companyRole: "member", projectAdmin: true, canSkip: true });
  });

  it("a member may read the checklist but not set a skip, with a fixed refusal and nothing written", async () => {
    const h = companyA();
    h.grant(BEN, "alpha", "developer");
    h.as(BEN, "s-ben");
    expect((await h.call("GET", PATH())).status).toBe(200);
    expect(await h.call("PUT", SKIPS(), { row: "linear", skipped: true })).toEqual({ status: 403, body: error("FORBIDDEN", NOT_A_SETUP_ADMIN) });
    expect(await h.call("PUT", SKIPS(), { row: CANARY, skipped: true })).toEqual({ status: 403, body: error("FORBIDDEN", NOT_A_SETUP_ADMIN) });
    expect(h.db.find((item) => typeof item.pk === "string" && item.pk.includes("SETUP_SKIPS#"))).toEqual([]);
  });

  it("each change writes an audit row naming the person, in the same transaction; a repeat writes nothing", async () => {
    const h = companyA();
    await h.call("PUT", SKIPS(), { row: "linear", skipped: true });
    const logs = () => eventsOf(h.db, "project.setup_skip_changed");
    expect(logs()).toHaveLength(1);
    expect(logs()[0]).toMatchObject({ company: A, actor: { type: "person", id: ADA }, scope: { project: "alpha" }, changes: [{ key: "row", after: "linear" }, { key: "skipped", after: true }] });
    const record = h.db.get(setupSkipsKey(A, "alpha").pk, "META");
    expect(await h.call("PUT", SKIPS(), { row: "linear", skipped: true })).toMatchObject({ status: 200, body: { skippedRows: ["linear"] } });
    expect(logs()).toHaveLength(1);
    expect(h.db.get(setupSkipsKey(A, "alpha").pk, "META")).toEqual(record);
    await h.call("PUT", SKIPS(), { row: "linear", skipped: false });
    expect(logs()).toHaveLength(2);
    // Clearing a mark that was never set is a repeat too.
    expect(await h.call("PUT", SKIPS(), { row: "invites", skipped: false })).toMatchObject({ status: 200, body: { skippedRows: [] } });
    expect(logs()).toHaveLength(2);
  });

  it("a change that loses a race is refused whole: no skip record change and no audit row", async () => {
    const h = companyA();
    await h.call("PUT", SKIPS(), { row: "linear", skipped: true });
    const logs = eventsOf(h.db).length;
    h.db.injectFault({ command: "TransactWriteCommand", error: { name: "TransactionCanceledException", cancellationReasons: [{ Code: "ConditionalCheckFailed" }, { Code: "None" }] } });
    expect(await h.call("PUT", SKIPS(), { row: "invites", skipped: true })).toEqual({ status: 409, body: error("CHANGE_STALE", SETUP_SKIPS_STALE) });
    expect(h.db.get(setupSkipsKey(A, "alpha").pk, "META")).toMatchObject({ skipped: ["linear"], revision: 1 });
    expect(eventsOf(h.db).length).toBe(logs);
  });

  it("a stale write really is refused by the revision condition (a second writer got there first)", async () => {
    const h = companyA();
    await h.call("PUT", SKIPS(), { row: "linear", skipped: true });
    // Another writer moves the record between our read and our write.
    const real = h.db.send;
    let moved = false;
    (h.db as { send: typeof real }).send = async (command) => {
      if (!moved && (command as { constructor: { name: string } }).constructor.name === "TransactWriteCommand") {
        moved = true;
        h.db.set({ ...setupSkipsKey(A, "alpha"), entityType: "PROJECT_SETUP_SKIPS", companyId: A, project: "alpha", skipped: ["linear", "invites"], revision: 2 });
      }
      return real(command);
    };
    expect(await h.call("PUT", SKIPS(), { row: "slackChannel", skipped: true })).toEqual({ status: 409, body: error("CHANGE_STALE", SETUP_SKIPS_STALE) });
    expect(h.db.get(setupSkipsKey(A, "alpha").pk, "META")).toMatchObject({ skipped: ["linear", "invites"], revision: 2 });
  });

  it("a first write that loses a race to another first write is refused, not overwritten", async () => {
    const h = companyA();
    const real = h.db.send;
    let moved = false;
    (h.db as { send: typeof real }).send = async (command) => {
      if (!moved && (command as { constructor: { name: string } }).constructor.name === "TransactWriteCommand") {
        moved = true;
        h.db.set({ ...setupSkipsKey(A, "alpha"), entityType: "PROJECT_SETUP_SKIPS", companyId: A, project: "alpha", skipped: ["invites"], revision: 1 });
      }
      return real(command);
    };
    expect(await h.call("PUT", SKIPS(), { row: "linear", skipped: true })).toEqual({ status: 409, body: error("CHANGE_STALE", SETUP_SKIPS_STALE) });
    expect(h.db.get(setupSkipsKey(A, "alpha").pk, "META")).toMatchObject({ skipped: ["invites"], revision: 1 });
  });

  it("a member gets the fixed 403 whatever the body is, even one that is not JSON; and for a foreign project the same 404", async () => {
    const h = companyA();
    h.project("foreign", B);
    h.as(BEN, "s-ben");
    const send = async (path: string, body: string) => {
      const request = { method: "PUT", path, headers: { authorization: `Bearer ${["{\"alg\":\"none\"}", JSON.stringify(h.claims)].map((p) => Buffer.from(p).toString("base64url")).join(".")}.sig` }, requestId: "r", body };
      try { return await routeDeveloperRequest(h.deps, request, new URL(path, "https://broker.example.test")); } catch (e) { return e as AgentXError; }
    };
    const memberRefused = await send(SKIPS(), "{not json");
    expect(memberRefused).toBeInstanceOf(AgentXError);
    expect((memberRefused as AgentXError).statusCode).toBe(403);
    const foreign = await send(SKIPS("foreign"), "{not json");
    expect((foreign as AgentXError).statusCode).toBe(404);
  });

  it("refuses unknown rows, extra fields and a missing flag in fixed words that echo nothing", async () => {
    const h = companyA();
    for (const body of [{ row: "setupRun", skipped: true }, { row: "repos", skipped: true }, { row: "linear" }, { skipped: true }, { row: "linear", skipped: "yes" }, { row: "linear", skipped: true, extra: CANARY }, { row: CANARY, skipped: true }, "text", [1]]) {
      const answer = await h.call("PUT", SKIPS(), body);
      expect(answer).toEqual({ status: 400, body: error("CONFIG_INVALID", SETUP_SKIPS_BODY) });
      expect(JSON.stringify(answer.body)).not.toContain(CANARY);
    }
    expect(h.db.find((item) => typeof item.pk === "string" && item.pk.includes("SETUP_SKIPS#"))).toEqual([]);
  });

  it("a stored skip record with an unknown row or a duplicate is unreadable, never partly applied", async () => {
    const h = companyA();
    for (const skipped of [["setupRun"], ["linear", "linear"], "linear"]) {
      h.db.set({ ...setupSkipsKey(A, "alpha"), entityType: "PROJECT_SETUP_SKIPS", companyId: A, project: "alpha", skipped, revision: 1 });
      expect(await h.call("GET", PATH())).toEqual({ status: 503, body: error("RUNTIME_UNAVAILABLE", SETUP_STATUS_UNREADABLE) });
    }
  });
});

// L4-T5: a run whose worker is dead no longer reads "running" for 26 hours. A live worker talks to the broker every few seconds (and the broker notes it on the task once a minute); a run silent for
// 10 minutes reads as stopped, and a run that has not spoken yet gets an hour from its start (its machine is still being made).


describe("what did not change", () => {
  it("the route table keeps every existing row exactly; the new rows are full-access only", () => {
    const added = ["GET /v1/dev/client/projects/{project}/setup-status", "PUT /v1/dev/client/projects/{project}/setup-status/skips", "POST /v1/dev/projects/{project}/lessons/{lessonId}/keep"];
    const rows = DEV_ROUTES.map((route) => `${route.method} ${route.path} ${route.requires}`);
    for (const row of added) expect(rows).toContain(`${row} full`);
    // INVITE-RESEND (DEC 254zzz184): preserve this lane's new company route outside the setup-status digest.
    const inviteResend = "POST /v1/dev/company/preapprovals/{inviteId}/resend full";
    expect(rows.filter((row) => row === inviteResend)).toEqual([inviteResend]);
    const preview = "POST /v1/dev/projects/{project}/start-estimates tasks:read";
    expect(rows.filter((row) => row.includes("/start-estimates "))).toEqual([preview]);
    // D-CORE: the approved read-only close preview is additive; all older hashes stay pinned.
    const closePreview = "GET /v1/dev/tasks/{taskId}/close tasks:read";
    // ONE-PLAN 1210 (view lane, Code API 1.44): the one task view read is additive, tasks:read only; pinned by name here and kept out of the older digest (removing exactly this row gives back the pin below).
    const taskView = "GET /v1/dev/tasks/{taskId}/view tasks:read";
    expect(rows.filter((row) => row === taskView)).toEqual([taskView]);
    // ONE-PLAN 1210 (action door lane, Code API 1.46): the task view's one action door is additive, tasks:act only (the scope of the moves it stands for); pinned by name here and kept out of the older digest (removing exactly this row gives back the pin below).
    const taskAction = "POST /v1/dev/tasks/{taskId}/actions/{actionId} tasks:act";
    expect(rows.filter((row) => row === taskAction)).toEqual([taskAction]);
    expect(rows.filter((row) => row === closePreview)).toEqual([closePreview]);
    const serverReads = ["GET /v1/dev/tasks/start-requests/{requestId} tasks:read", "POST /v1/dev/company/connections/impact full"];
    expect(rows.filter(row => serverReads.includes(row))).toEqual(serverReads);
    // R1 + L1 (rule D): the six Linear link rows (a member's own link, and the admin's list and removal) are additive, full access only; removing exactly those 6 rows gives back the pin below.
    const linearLinks = ["GET /v1/dev/me/tracker-accounts/linear full", "DELETE /v1/dev/me/tracker-accounts/linear full", "POST /v1/dev/me/tracker-accounts/linear/link full", "POST /v1/dev/me/tracker-accounts/linear/link/claim full",
      "GET /v1/dev/company/linear/people full", "DELETE /v1/dev/company/linear/people/{personId} full"];
    expect(rows.filter((row) => linearLinks.includes(row))).toEqual(linearLinks);
    // RD-2.0 (rule D): the four new task page reads (spec, checks, changes, timeline) are additive, task-read scope; removing exactly those 4 rows gives back the pin below.
    const taskPageReads = ["spec", "checks", "changes", "timeline"].map((read) => `GET /v1/dev/tasks/{taskId}/${read} tasks:read`);
    expect(rows.filter((row) => taskPageReads.includes(row))).toEqual(taskPageReads);
    // DOC-COMMENTS (Code API 1.27): resolving a comment is one added row; the comment POST row kept its method, path and scope.
    const resolveComment = "POST /v1/dev/tasks/{taskId}/comments/{commentId}/resolve tasks:act";
    expect(rows.filter((row) => row === resolveComment)).toEqual([resolveComment]);
    // #1613 (rule D): the company details rows (show and rename) are additive, full access only; removing exactly those 2 rows gives back the pins below.
    const companyDetails = ["GET /v1/dev/company/details full", "PUT /v1/dev/company/details full"];
    expect(rows.filter((row) => companyDetails.includes(row))).toEqual(companyDetails);
    // #1647 (rule D): the company invites list row is additive, full access only; removing exactly that row gives back the pins below.
    const inviteList = "GET /v1/dev/company/preapprovals full";
    expect(rows.filter((row) => row === inviteList)).toEqual([inviteList]);
    // #1649 (rule D): `rovara project add`'s own registration row is additive, with the create scope; removing exactly that row gives back the pins below.
    const personProjectAdd = ["POST /v1/dev/projects projects:create"];
    expect(rows.filter((row) => personProjectAdd.includes(row))).toEqual(personProjectAdd);
    // #1649 (rule D): `rovara channel add`'s bind row is additive, full access only; removing exactly that row gives back the pins below.
    const channelAddBind = ["PUT /v1/dev/company/slack/projects/{project}/bindings/{team}/{channel} full"];
    expect(rows.filter((row) => channelAddBind.includes(row))).toEqual(channelAddBind);
    // #1673 (rule D): `rovara admin task share-mode`'s own row, as the signed-in person, is additive, full access only; removing exactly that row gives back the pins below.
    const taskShareMode = "POST /v1/dev/tasks/{taskId}/share-mode full";
    expect(rows.filter((row) => row === taskShareMode)).toEqual([taskShareMode]);
    // ENVREC, SCAN and SESSION-1 (rule D): the Environment rows (read, one repository's scan, the session's four, save) are additive, full access only; removing exactly those rows gives back the pins below.
    const environmentRows = ["GET /v1/dev/projects/{project}/environment full", "GET /v1/dev/projects/{project}/environment/scan full",
      // SESSION-1: the Get ready session's four rows (start, read, stop, the journal).
      "POST /v1/dev/projects/{project}/environment/session full", "GET /v1/dev/projects/{project}/environment/session full", "POST /v1/dev/projects/{project}/environment/session/stop full", "POST /v1/dev/projects/{project}/environment/session/skip full", "GET /v1/dev/projects/{project}/environment/session/journal full",
      "PUT /v1/dev/projects/{project}/environment/{repo} full",
      // SAVE: a repository's revisions and restore, and the project's builds and Rebuild now.
      "GET /v1/dev/projects/{project}/environment/{repo}/revisions full", "POST /v1/dev/projects/{project}/environment/{repo}/restore full", "GET /v1/dev/projects/{project}/environment/builds full", "POST /v1/dev/projects/{project}/environment/builds full"];
    expect(rows.filter((row) => environmentRows.includes(row))).toEqual(environmentRows);
    // SECRETS (rule D): the project secrets' three rows (list, save, delete) are additive, full access only; removing exactly those rows gives back the pins below.
    const secretsRows = ["GET /v1/dev/projects/{project}/secrets full", "PUT /v1/dev/projects/{project}/secrets/{name} full", "DELETE /v1/dev/projects/{project}/secrets/{name} full"];
    expect(rows.filter((row) => secretsRows.includes(row))).toEqual(secretsRows);
    // NETWORK-B (rule D): the three allowed-address rows (read, add, remove) are additive, full access only; removing exactly those rows gives back the pins below.
    const addressRows = ["GET /v1/dev/projects/{project}/addresses full", "POST /v1/dev/projects/{project}/addresses full", "POST /v1/dev/projects/{project}/addresses/remove full"];
    expect(rows.filter((row) => addressRows.includes(row))).toEqual(addressRows);
    // Code API 1.31 (rule D): the eight Slack link and People confirmation rows (the app's own, web app only) are additive, full access only; removing exactly those rows gives back the pins below.
    const slackLinkRows = ["GET /v1/dev/me/slack-links full", "GET /v1/dev/me/slack-links/pending/{token} full", "POST /v1/dev/me/slack-links/pending/{token}/confirm full", "DELETE /v1/dev/me/slack-links/{teamId}/{linkId} full", "GET /v1/dev/company/slack/people full", "DELETE /v1/dev/company/slack/people/{personId} full", "GET /v1/dev/me/people-confirm/{token} full", "POST /v1/dev/me/people-confirm/{token} full"];
    expect(rows.filter((row) => slackLinkRows.includes(row))).toEqual(slackLinkRows);
    // AUTH-IDENTITY #21 (rule D): four rows for the identity link offer, full access only, additive; removing exactly them gives back the pins below.
    const identityLinkRows = ["GET /v1/dev/me/identity-link full", "POST /v1/dev/me/identity-link/start full", "POST /v1/dev/me/identity-link/finish full", "POST /v1/dev/me/identity-link/decline full"];
    expect(rows.filter((row) => identityLinkRows.includes(row))).toEqual(identityLinkRows);
    // AUTH-SESSIONS (rule D): the seven session and sign-in alert rows (a person's own sessions, and the alerts that a sign-in method was added or removed) are additive, full access only; removing exactly them gives back the pins below.
    const personSecurityRows = ["GET /v1/dev/me/sessions full", "DELETE /v1/dev/me/sessions/{ref} full", "POST /v1/dev/me/sessions/revoke-others full", "POST /v1/dev/me/sessions/revoke-all full", "GET /v1/dev/me/sign-in-alerts full", "POST /v1/dev/me/sign-in-alerts/{id}/not-me full", "POST /v1/dev/me/sign-in-alerts/{id}/dismiss full"];
    expect(rows.filter((row) => personSecurityRows.includes(row))).toEqual(personSecurityRows);
    // Model system slice 3 (rule D): the company record's read, Preview and Save rows (core host's, forwarded) are additive, full access only; removing exactly those rows gives back the pins below.
    const modelPolicyRows = ["GET /v1/dev/company/model-policy full", "GET /v1/dev/company/model-policy/preview full", "PUT /v1/dev/company/model-policy full"];
    expect(rows.filter((row) => modelPolicyRows.includes(row))).toEqual(modelPolicyRows);
    // Model system slice 4 (rule D): a person's change of the models for one task is one added row, with the task-act scope (the same as Stop); removing exactly that row gives back the pins below.
    const modelChangeRow = "POST /v1/dev/tasks/{taskId}/model-change tasks:act";
    expect(rows.filter((row) => row === modelChangeRow)).toEqual([modelChangeRow]);
    // Model system slice 6 (rule D): the one "Test this model" row is additive, full access only; removing exactly it gives back the pins below.
    const testModelRow = "POST /v1/dev/company/test-model full";
    // BV9 calibration (12-23): the one beta token row for the web app is additive, full access only; removing exactly it gives back the pins below.
    const visionCalRow = "POST /v1/dev/company/vision-cal/token full";
    // Join policy and requests (auth redesign 1209, item 23): the eight join rows (the web app's own) are additive, full access only; removing exactly those rows gives back the pins below.
    const joinRows = ["GET /v1/dev/join/found full", "GET /v1/dev/join/requests full", "POST /v1/dev/join full", "DELETE /v1/dev/join/requests/{companyId} full", "GET /v1/dev/company/join full", "PUT /v1/dev/company/join/policy full", "POST /v1/dev/company/join/requests/{personId}/approve full", "POST /v1/dev/company/join/requests/{personId}/decline full"];
    expect(rows.filter((row) => joinRows.includes(row))).toEqual(joinRows);
    expect(rows.filter((row) => row === testModelRow)).toEqual([testModelRow]);
    expect(rows.filter((row) => row === visionCalRow)).toEqual([visionCalRow]);
    // Row 141 (rule D): the project profile read is one added row, full access only; removing exactly that row gives back the pins below.
    const profileRow = "GET /v1/dev/projects/{project}/profile full";
    expect(rows.filter((row) => row === profileRow)).toEqual([profileRow]);
    const withPreview = rows.filter((row) => row !== testModelRow && row !== visionCalRow && row !== profileRow && row !== modelChangeRow && !modelPolicyRows.includes(row) && !slackLinkRows.includes(row) && !personSecurityRows.includes(row) && !identityLinkRows.includes(row) && !joinRows.includes(row) && !added.some((path) => row === `${path} full`) && row !== inviteResend && !serverReads.includes(row) && !linearLinks.includes(row) && !taskPageReads.includes(row) && row !== resolveComment && !companyDetails.includes(row) && !environmentRows.includes(row) && !secretsRows.includes(row) && !addressRows.includes(row) && row !== inviteList && !personProjectAdd.includes(row) && !channelAddBind.includes(row) && row !== taskShareMode && row !== taskView && row !== taskAction);
    const existing = withPreview.filter((row) => row !== preview && row !== closePreview);
    expect(existing).toHaveLength(DEV_ROUTES.length - 79);
    // R1 + L1 6.2b (rule D): the three hosted-only `/v1/dev/projects/{project}/intake*` rows moved to the one `/v1/app` address (the MCP and CLI's own). They are put back where they stood, so this pin proves exactly those three rows are gone and every other row is unchanged.
    const movedIntake = ["GET /v1/dev/projects/{project}/intake full", "POST /v1/dev/projects/{project}/intake/{itemId}/start full", "POST /v1/dev/projects/{project}/intake/{itemId}/dismiss full"];
    expect(rows.filter((row) => movedIntake.includes(row))).toEqual([]);
    existing.splice(existing.indexOf("GET /v1/dev/company/egress-addresses full") + 1, 0, ...movedIntake);
    // SETUP-AGENT-REMOVAL: the setup-status rows were never part of this digest (they are in `added` above), so removing `PUT .../setup-status/eval-none` leaves it as it was.
    expect(rows).not.toContain("PUT /v1/dev/client/projects/{project}/setup-status/eval-none full");
    // A digest of every other row, in order: any change to an existing route fails here and must be reviewed.
    expect(createHash("sha256").update(existing.join("\n")).digest("hex")).toBe(EXISTING_ROUTES_DIGEST);
    // L4-JA7 (rule D): the pin above moved only by the four hosted knowledge-switch rows; with exactly those removed the digest is the one the table had before.
    const switchRows = existing.filter((row) => row.includes("/lessons/local-tools "));
    expect(switchRows).toEqual(["GET /v1/dev/company/lessons/local-tools full", "PUT /v1/dev/company/lessons/local-tools full", "GET /v1/dev/projects/{project}/lessons/local-tools full", "PUT /v1/dev/projects/{project}/lessons/local-tools full"]);
    expect(createHash("sha256").update(existing.filter((row) => !switchRows.includes(row)).join("\n")).digest("hex")).toBe(EXISTING_ROUTES_DIGEST_BEFORE_JA7);
  });

  it("the project read, the members route and the code settings keep their answers; other methods on the new paths are not routes", async () => {
    const h = companyA();
    h.grant(ADA, "alpha", "administrator");
    expect(await h.call("GET", "/v1/dev/client/projects/alpha")).toEqual({ status: 200, body: { name: "alpha", latestRevision: 1, access: "administrator", repositories: [{ name: "api", url: "https://github.com/acme/api", defaultBranch: "main", fullName: "acme/api" }] } });
    expect((await h.call("GET", "/v1/dev/client/projects/alpha/code-settings")).status).toBe(200);
    expect((await h.call("GET", "/v1/dev/client/projects/alpha/members")).status).toBe(200);
    for (const [method, path] of [["POST", PATH()], ["DELETE", PATH()], ["PUT", PATH()], ["GET", SKIPS()], ["POST", SKIPS()], ["DELETE", SKIPS()], ["PUT", `${PATH()}/eval-none`]] as const) {
      expect((await h.call(method, path, method === "GET" ? undefined : { row: "linear", skipped: true })).status, `${method} ${path}`).toBe(404);
    }
  });

  it("reads are not writes: a status read changes no record", async () => {
    const h = companyA();
    savedEnvironment(h, A, "alpha");
    const before = JSON.stringify(h.db.find(() => true));
    await h.ok();
    expect(JSON.stringify(h.db.find(() => true))).toBe(before);
  });
});

// The sha256 of every route row (method, path, requirement) except the setup-status rows (PR 8's two and L2-5 c's eval-none), joined by newlines, as the table stood on code/next before this change.
// Batch 10: re-pinned with the batch's 22 new rows (all added, none changed; code/next's 81 rows in the same order still give 622d8b9d...): #830/#832 GitHub connect (5),
// #836/#840 Slack install and channel (9), #835 engine model (2), #839 archive/restore (4), #837 bulk create and available repositories (2).
// DEC 254y (2), batch 12: re-pinned for #838's 7 new /v1/dev/company/linear* rows and L2-4's 3 new /v1/dev/projects/{p}/intake* rows on top of batch 10's table (all added, none
// changed). Removing exactly those 10 rows still gives 805695cd...; removing instead the 9 Slack rows gives #848's approved e616631e...; removing both gives 9c594d20....
// Batch 12 (rule D): and for #869's 6 new connected sign-in rows (/v1/dev/me/sign-ins*, /v1/dev/company/members/{personId}/sign-ins*; all added, none changed; removing exactly
// those 6 rows still gives 0a31f2f4...).
// Batch 13 (rule D): and for #855's one new row (POST /v1/dev/tasks/{taskId}/answers tasks:act; added, none changed; removing exactly that row still gives ef0ea58f...).
// L4-LP12b (rule D): one new row, POST /v1/dev/projects/{project}/lessons/{lessonId}/keep (full; the answer to the weekly list's "Keep it?" card): added, none changed, so the digest of every other row is unchanged (it still gives the value below with this row removed).
// The batch's other new rows are APP_ROUTES rows (test environment, wiki map, wiki reads, setup confirm/discard/decide), which this DEV_ROUTES digest does not cover.
// Batch 14 (rule D): and for 4 new rows: GET/POST /v1/dev/projects/{project}/machine-size (tasks:read / full; #882/#901) and GET /v1/dev/tasks/{taskId}/people/candidates,
// POST /v1/dev/tasks/{taskId}/people/add (tasks:act; #888). All added, none changed: removing exactly those 4 rows still gives 8e72149c....
// L4-MF4 (rule D): re-pinned for the one new row GET /v1/dev/me/sign-in-factors (full; added, none changed; removing exactly that row still gives 8e72149c...).
// Rule D (proof list): and for one new row (GET /v1/dev/tasks/{taskId}/evidence tasks:read, Cloud's Proof tab; added, none changed; removing exactly that row still gives 8e72149c...).
// Batch 14 combined (rule D): those two rows plus #960's GET /v1/dev/projects/{project}/lessons/measure (full). All 3 added, none changed: removing exactly those 3 rows
// still gives 425c010b... (the batch-14 table above).
// L4-GH (rule D): and for the 4 new /v1/dev/me/github* rows (GET, DELETE, POST link, POST link/claim; all added, none changed; removing exactly those 4 rows still gives 8e72149c...).
// Batch 16 (rule D): with batch 14's rows above and #975's 4 /v1/dev/me/github* rows. All added, none changed: removing exactly those 4 rows still gives e585a614... (the batch-14 combined pin).
// L4-AK1H (rule D): and for the 2 hosted team knowledge rows (POST /v1/dev/projects/{project}/lessons full, POST /v1/dev/projects/{project}/knowledge/areas full; all added, none changed; removing exactly
// those 2 rows still gives 8e72149c128813727deb3c8af95007454d20f7fb60e4762249e438a8b497ca80).
// Batch 17 (rule D): with batch 16's table and the batch's 15 new /v1/dev rows (#992 lessons areas, learning-sources and its PUT; #1003's 9 graduation, Tidy, check-draft and rule rows; #995's POST lessons and
// knowledge/areas; #994's GET company/egress-addresses). All added, none changed: removing exactly those 15 rows still gives eaf715d5... (the batch-16 pin above).
// Batch 18 (rule D): with batch 16+17's table and the batch's new /v1/dev rows (#1017 GET lessons/tuning; #1029 POST lessons/{lessonId}/keep; #1034's five Rovara skills rows (GET skills, POST lessons/{lessonId}/skill,
// PUT skills/{skill}, POST skills/{skill}/approve and /retire); #1020's POST knowledge/propose; #1036's GET and PUT me/lessons-slack; #1051's GET lessons/replay). All added, none changed, the order of every earlier row kept:
// removing exactly those 11 rows gives back the batch 16+17 pin d036ff79418d38716e0e2487692bc4bacce9e4974f24e701b257d72b36591711.
// Owner DEC 254zzz73 (rule D): re-pinned for the ONE removed row GET /v1/dev/me/sign-in-factors (full; the step-up confirmation email and passkeys, removed with the step-up). Nothing else
// changed: putting exactly that row back where it stood (after DELETE /v1/dev/company/members/{personId}/sign-ins/{method}) gives the previous pin f0b1596216b1311864017ac1cc0c52761487654d42780c6daa737e89b9ef958b.
// Batch b20 (rule D): #1075 adds GET/PUT /v1/dev/company/learning-model (full). Removing exactly those two rows gives #1086's pin f116b191b61148567f889eb123e054dae473e9d80c3a61b601445af9d6e081b8.
// L4-JA7 (rule D): re-pinned for the 4 new knowledge-switch rows (GET and PUT company/lessons/local-tools, GET and PUT projects/{project}/lessons/local-tools; all full, added, none changed, order of every earlier row kept):
// removing exactly those 4 rows gives back the pin below.
const EXISTING_ROUTES_DIGEST_BEFORE_JA7 = "32f2bdf5d745929f8ff8b61964cd98a2cb3ce4467926ea6536e7380367787883";
// Batch b20 (rule D): with #1095 (the 4 local-tools rows) and #1104 (GET /v1/dev/projects/{project}/lessons/weekly, full) both added: removing the 4 rows gives the BEFORE_JA7 pin, and removing the weekly row too gives a3cfc661.
// Batch b20 (rule D): plus #1108's 2 hand-over rows; removing exactly those gives 9716249e (the pin before #1108).
// D1-2 (DEC 254zzz519, owner): re-pinned for the deletion of the one row `POST /v1/dev/tasks/{id}/merge` (declared change; every other row is as before).
const EXISTING_ROUTES_DIGEST = "1c846cccf1cd0f72302577dc50f7d7e992dd73bb5cb196dadd389153965c412e";
// (#1108) DEC 254zzz101 (rule D): plus #1100's two new rows (GET company/members/handovers, POST company/members/{personId}/handover). Added, none changed: removing exactly those 2 rows gives back
// f116b191b61148567f889eb123e054dae473e9d80c3a61b601445af9d6e081b8.
// L4-WK (rule D): re-pinned for the one new row GET /v1/dev/projects/{project}/lessons/tuning (full; added, none changed; removing exactly that row still gives e585a614...).

// Audit gap 11c (2026-11-18): the checklist's Linear row reads the project's picked Linear team where the install wires Linear (it was a seam nobody filled, so the row never turned done).
describe("the Linear row reads the project's picked team", () => {
  it("is done with the team's id and name once the project has a pick in its own company, and optional without one", async () => {
    const h = companyA({ linear: true });
    linearConnected(h, A);
    expect((await h.ok()).linear).toEqual({ state: "optional", team: null });
    pickTeam(h, A, "alpha");
    const body = await h.ok();
    expect(body.linear).toEqual({ state: "done", team: { id: "team-1234", name: "Engineering" } });
    expect(body.progress.done).toBeGreaterThan(0);
  });

  it("never reads another company's pick, nor another project's", async () => {
    const h = companyA({ linear: true });
    linearConnected(h, A);
    pickTeam(h, B, "alpha");
    pickTeam(h, A, "beta", { project: "beta" });
    expect((await h.ok()).linear).toEqual({ state: "optional", team: null });
  });

  it("a pick filed in this company's partition that names another company is no pick; one that does not read back is the fixed unreadable answer, never a guess", async () => {
    const h = companyA({ linear: true });
    linearConnected(h, A);
    pickTeam(h, A, "alpha", { companyId: B });
    expect((await h.ok()).linear).toEqual({ state: "optional", team: null });
    pickTeam(h, A, "alpha", { teamId: "bad id with spaces" });
    expect(await h.call("GET", PATH())).toEqual({ status: 503, body: error("RUNTIME_UNAVAILABLE", SETUP_STATUS_UNREADABLE) });
  });

  it("keeps the name within the contract's bounds, and leaves out an empty one", async () => {
    const h = companyA({ linear: true });
    linearConnected(h, A);
    pickTeam(h, A, "alpha", { teamName: "N".repeat(256) });
    expect((await h.ok()).linear.team).toEqual({ id: "team-1234", name: "N".repeat(200) });
    pickTeam(h, A, "alpha", { teamName: "  " });
    expect((await h.ok()).linear.team).toEqual({ id: "team-1234" });
  });

  it("a pick whose company connection is disconnected, needs reconnecting, or missing leaves the row not done", async () => {
    const h = companyA({ linear: true });
    pickTeam(h, A, "alpha");
    expect((await h.ok()).linear).toEqual({ state: "optional", team: null });
    for (const status of ["disconnected", "needs_reconnect"] as const) {
      linearConnected(h, A, status);
      expect((await h.ok()).linear, status).toEqual({ state: "optional", team: null });
    }
    // Another company's live connection does not count for this one.
    linearConnected(h, B);
    expect((await h.ok()).linear).toEqual({ state: "optional", team: null });
    linearConnected(h, A);
    expect((await h.ok()).linear.state).toBe("done");
  });

  it("without Linear wired the row stays optional whatever is stored (today's behaviour)", async () => {
    const h = companyA();
    pickTeam(h, A, "alpha");
    expect((await h.ok()).linear).toEqual({ state: "optional", team: null });
  });
});

// Audit gap 12c (2026-11-18; DEC 254n item 3, `lifecycleAccess`): a live company owner or admin manages every project of their company, so they see and change its members without a project grant.
describe("a project's members, for a live company owner or admin without a project grant", () => {
  const MEMBERS = (project = "alpha") => `/v1/dev/client/projects/${project}/members`;
  const REFUSED = { status: 403, body: error("FORBIDDEN", CLIENT_MEMBERS_NOT_ALLOWED) };

  it("an admin and an owner of the project's company list, add and remove its members", async () => {
    for (const role of ["admin", "owner"] as const) {
      const h = companyA();
      h.join(ADA, A, role); h.join(CAT, A, "member");
      expect(await h.call("GET", MEMBERS())).toEqual({ status: 200, body: { project: "alpha", members: [], grantableRoles: ["contributor", "maintainer"], canAdd: true, candidates: [], candidatesComplete: true } });
      expect(await h.call("PUT", `${MEMBERS()}/${CAT}`)).toMatchObject({ status: 200, body: { project: "alpha", developerId: CAT, outcome: "granted" } });
      expect(await h.call("GET", MEMBERS())).toMatchObject({ status: 200, body: { members: [{ developerId: CAT, name: "Cat", role: "developer" }] } });
      expect(await h.call("DELETE", `${MEMBERS()}/${CAT}`)).toMatchObject({ status: 200, body: { outcome: "revoked" } });
    }
  });

  it("refuses a member, with or without a developer grant, in fixed words that do not read like a missing project", async () => {
    const h = companyA();
    h.as(BEN, "s-ben");
    expect(await h.call("GET", MEMBERS())).toEqual(REFUSED);
    h.grant(BEN, "alpha", "developer");
    expect(await h.call("GET", MEMBERS())).toEqual(REFUSED);
    expect(await h.call("PUT", `${MEMBERS()}/${CAT}`)).toEqual(REFUSED);
    expect(JSON.stringify(REFUSED.body)).not.toContain("not found");
    // The project's own administrator still manages it, as before.
    h.grant(BEN, "alpha", "administrator");
    expect((await h.call("GET", MEMBERS())).status).toBe(200);
  });

  // DEC 254zzz81 (review High): the routes are always on, so a project-admin GRANT on another company's project (or the implicit company's) counts for nothing: it reads as missing, and nothing is written.
  it("a project-admin grant on another company's project, or on one with no company, does not open its members: 404, no write", async () => {
    const h = companyA();
    h.join(ADA, A, "member");
    h.project("beta", B); h.grant(ADA, "beta", "administrator");
    h.project("legacy"); h.grant(ADA, "legacy", "administrator");
    for (const project of ["beta", "legacy"]) {
      expect(await h.call("GET", MEMBERS(project)), project).toEqual(NOT_FOUND);
      expect(await h.call("PUT", `${MEMBERS(project)}/${CAT}`), project).toEqual(NOT_FOUND);
      expect(await h.call("DELETE", `${MEMBERS(project)}/${ADA}`), project).toEqual(NOT_FOUND);
    }
    // Batch b20 (DEC 254zzz80 layout): a grant row is MEMBER#<person> or ORG#<company>#MEMBER#<person>; both layouts are checked.
    expect(h.db.find((item) => String(item.pk).endsWith(`MEMBER#${CAT}`))).toEqual([]);
    expect(h.db.find((item) => String(item.pk).endsWith(`MEMBER#${ADA}`) && item.sk === "PROJECT#beta")).toHaveLength(1);
    // A project that does not exist reads the same (a 404 never tells another company's name apart from a missing one).
    expect(await h.call("GET", MEMBERS("nothing"))).toEqual(NOT_FOUND);
    // The same grant on the caller's own company's project still works.
    h.grant(ADA, "alpha", "administrator");
    expect((await h.call("GET", MEMBERS())).status).toBe(200);
  });

  it("refuses an owner of another company, and a project with no company (the implicit company's, never the caller's)", async () => {
    const h = companyA();
    h.join(ADA, A, "owner");
    h.project("beta", B);
    h.project("legacy");
    // DEC 254zzz81: another company's project, and one with no company, read as missing (as on every other /{project} row), no longer as a 403.
    expect(await h.call("GET", MEMBERS("beta"))).toEqual(NOT_FOUND);
    expect(await h.call("PUT", `${MEMBERS("beta")}/${CAT}`)).toEqual(NOT_FOUND);
    expect(await h.call("GET", MEMBERS("legacy"))).toEqual(NOT_FOUND);
    // Company B's owner manages B's project, and not A's.
    h.join(CAT, B, "owner");
    h.as(CAT, "s-cat");
    expect((await h.call("GET", MEMBERS("beta"))).status).toBe(200);
    expect(await h.call("GET", MEMBERS())).toEqual(NOT_FOUND);
  });

  it("refuses a removed owner, and anyone where the install has no company layer (#1650: the no-company refusal)", async () => {
    const h = companyA();
    h.db.set({ pk: `COMPANY_MEMBER#${ADA}`, sk: "COMPANY", entityType: "COMPANY_MEMBERSHIP", personId: ADA, companyId: A, role: "owner", joinedAt: TIME, revokedAt: TIME });
    // A removed person's sign-in no longer resolves a company: the sign-in refusal, before any project is read.
    expect((await h.call("GET", MEMBERS())).status).toBe(401);
    const plain = harness({ companies: false });
    plain.join(ADA, A, "owner"); plain.project("alpha", A);
    expect(await plain.call("GET", MEMBERS())).toEqual({ status: 403, body: error("FORBIDDEN", NO_COMPANY_REFUSED) });
  });
});
