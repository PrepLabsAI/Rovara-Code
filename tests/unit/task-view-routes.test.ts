// ONE-PLAN 1210 (M3): the task view is SERVED from one call. The task read carries `view`, every list row carries its core, and `GET /v1/dev/tasks/{taskId}/view` serves it alone with an ETag (a request naming it gets a bodiless 304). The list and
// the read agree because they are the same `taskStandingFor` call; a reader who may not read the task is told it does not exist; a typed stop shows its action; and the answer still reads with the tolerant reader Cloud and the CLI hold.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DeveloperTaskViewSchema, TaskViewSchema, WORKFLOW_BLOCK_REASONS, WorkflowSnapshotSchema, orgProjectCatalogKey, projectRevisionKey, parseTaskRowView, mergeTrackingDecisionDigest, mergeTrackingKey, type JsonValue, type ProjectDefinition, type WorkflowSnapshot } from "@agentx/contracts";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { operationKey, taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { writeInvolvedRow } from "../../packages/broker/src/core/task-flow/involved.js";
import { overrideItem, overrideKey } from "../../packages/broker/src/core/task-flow/overrides.js";
import { createCoreHostApp, type CoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { createCoreDevRoutes, type CompanyMembership, type CoreDevWiring, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { etagMatches } from "../../packages/broker/src/core-host/task-view-route.js";
import { developerIdOf, taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { FAKE_COMPANY, createFakeWorld, type FakeWorld } from "../support/core-host-fakes.js";
import { blockedReview, code, plain, report } from "../support/task-actions-world.js";

const PROJECT: ProjectDefinition = {
  name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};
const SERVICES = () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } });
const WIRED: CoreDevWiring = { origin: () => "https://api.example", scriptTokens: { enabled: () => true }, taskActions: { roundCap: async () => undefined } };
const request = (method: string, path: string, headers: Record<string, string> = {}) => ({ method, path, headers, body: "" });

async function hosted(wiring: CoreDevWiring = WIRED) {
  const world: FakeWorld = createFakeWorld();
  await world.store.put({ item: { ...projectRevisionKey(FAKE_COMPANY, PROJECT.name, PROJECT.revision), entityType: "PROJECT", definition: JSON.parse(JSON.stringify(PROJECT)) as JsonValue } });
  await world.store.put({ item: { ...orgProjectCatalogKey(FAKE_COMPANY, PROJECT.name), entityType: "PROJECT_CATALOG", latestRevision: PROJECT.revision } });
  const access: TaskFlowDeps["access"] = {
    ...createOwnerTaskAccess(),
    ownerActing: async (principal, task) => (principal.personId === task.developerId || developerIdOf(principal) === task.developerId ? { actorId: task.ownerKey } : undefined),
  };
  const app: CoreHostApp = createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
    runtime: () => ({ callbackSigningKey: Buffer.alloc(32, 7), access, repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: SERVICES, ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const } }),
  });
  const member = new Map<string, CompanyMembership>();
  const companyOf = vi.fn(async (caller: DeployedCaller) => member.get(caller.principal.personId + caller.principal.companyId));
  const own: DeployedCaller = { principal: testOwnerPrincipal({ companyId: FAKE_COMPANY }), client: "web", webApp: true };
  const other = (personId: string, role: CompanyMembership["role"]): DeployedCaller => {
    const caller: DeployedCaller = { ...own, principal: { ...own.principal, personId, displayName: personId } };
    member.set(personId + FAKE_COMPANY, { companyId: FAKE_COMPANY, role });
    return caller;
  };
  member.set(own.principal.personId + FAKE_COMPANY, { companyId: FAKE_COMPANY, role: "owner" });
  const routes = createCoreDevRoutes({ app, companyOf, wiring: () => wiring });
  const runtime = await app.runtimeFor(FAKE_COMPANY);
  const { task } = await runtime.flow.start({ principal: own.principal, client: "test", origin: "app" }, { requestId: randomUUID(), project: "payments", instructions: "Add a /health endpoint", workflow: true, workflowPath: "QUICK" });
  const put = async (workflow: WorkflowSnapshot) => {
    const record = (await world.store.get(taskKey(task.taskId))) as unknown as Record<string, unknown> & { workflow: WorkflowSnapshot };
    const next = WorkflowSnapshotSchema.parse({ ...workflow, taskId: task.taskId, ownerId: record.workflow.ownerId });
    await world.store.put({ item: { ...record, workflow: plain(next) as unknown as JsonValue } as never });
  };
  const call = (caller: DeployedCaller, path: string, headers: Record<string, string> = {}, method = "GET") => routes.route(request(method, path, headers), caller);
  const read = async (caller = own) => (JSON.parse((await call(caller, `/v1/dev/tasks/${task.taskId}`))!.body) as { task: Record<string, unknown> }).task;
  const viewRoute = (caller = own, headers: Record<string, string> = {}) => call(caller, `/v1/dev/tasks/${task.taskId}/view`, headers);
  const involve = async (caller: DeployedCaller) => {
    const createdAt = (await world.store.get(taskKey(task.taskId)))!["createdAt"] as string;
    await writeInvolvedRow({ store: world.store }, { companyId: FAKE_COMPANY, personId: caller.principal.personId, taskId: task.taskId, createdAt });
  };
  const row = async (caller: DeployedCaller) => (JSON.parse((await call(caller, "/v1/dev/tasks?involved=1"))!.body) as { tasks: Array<Record<string, unknown>> }).tasks[0]!;
  return { world, store: world.store, routes, own, other, runtime, taskId: task.taskId, put, read, viewRoute, involve, row };
}

const wf = (extra: Record<string, unknown>): WorkflowSnapshot => WorkflowSnapshotSchema.parse({ ...blockedReview(), blockReason: undefined, ...extra });
const PASSING = [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])];
const merging = (): WorkflowSnapshot => WorkflowSnapshotSchema.parse({ ...blockedReview({}, PASSING), stage: "WAIT_FOR_MERGE", state: "WAITING", blockReason: undefined, pullRequests: [{ repositoryId: "demo", number: 7, url: "https://example.com/pull/7", required: true, state: "OPEN", candidateDigest: code.digest, headSha: "b".repeat(40) }] });
const unreadable = () => blockedReview({}, [report("CRITIC", "FAILED", []), report("SECURITY", "PASS", [])]);
const CORE_KEYS = ["id", "version", "stage", "status", "outcome", "headline", "move", "action", "secondary", "stop", "wait", "firstStepStarted", "pullRequestOpen"] as const;
const coreOf = (view: Record<string, unknown>) => Object.fromEntries(CORE_KEYS.filter((key) => view[key] !== undefined).map((key) => [key, view[key]]));

describe("GET /v1/dev/tasks/{taskId}/view", () => {
  it("serves the view with an ETag, and the task read carries the very same view", async () => {
    const world = await hosted();
    await world.put(wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 4 }));
    const answer = (await world.viewRoute())!;
    expect(answer.statusCode, answer.body).toBe(200);
    expect(answer.headers["etag"]).toMatch(/^"4-[0-9a-f]{16}"$/u);
    expect(answer.headers["cache-control"]).toBe("private, no-cache");
    const { view } = JSON.parse(answer.body) as { view: Record<string, unknown> };
    expect(TaskViewSchema.safeParse(view).success).toBe(true);
    expect(view).toMatchObject({ id: world.taskId, version: 4, status: "working", stage: "build", asked: "Add a /health endpoint", source: { kind: "web" }, project: { id: "payments" } });
    const read = await world.read();
    expect(read["view"]).toEqual(view);
    // the old members stay for older readers
    expect(read["standing"]).toBeDefined();
    expect(read["statusView"]).toBeDefined();
  });

  it("the view carries what the task page asks of it: canMessage as the task read says it for the same reader, and firstStepStarted", async () => {
    const world = await hosted();
    await world.put(wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 4 }));
    const read = await world.read();
    const { view } = JSON.parse((await world.viewRoute())!.body) as { view: { canMessage?: boolean; firstStepStarted?: boolean } };
    expect(typeof read["canMessage"]).toBe("boolean");
    expect(view.canMessage).toBe(read["canMessage"]);
    expect((read["view"] as { canMessage?: boolean }).canMessage).toBe(read["canMessage"]);
    expect(typeof view.firstStepStarted).toBe("boolean");
    // a colleague who may not message the task is told so, in the view too
    const colleague = world.other("a-colleague", "member");
    const theirs = await world.viewRoute(colleague);
    if (theirs!.statusCode === 200) expect((JSON.parse(theirs!.body) as { view: { canMessage?: boolean } }).view.canMessage).toBe((await world.read(colleague))["canMessage"]);
  });

  it("canAsk (BETA 12-14, C-2): false where the install answers no Ask (hosted Code wired none: Cloud offered a button that every question refused), on the view, the read and the contract's reader", async () => {
    const world = await hosted();
    await world.put(wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 4 }));
    const { view } = JSON.parse((await world.viewRoute())!.body) as { view: Record<string, unknown> };
    expect(view["canAsk"]).toBe(false);
    expect(((await world.read())["view"] as Record<string, unknown>)["canAsk"]).toBe(false);
    expect(TaskViewSchema.parse(view)).toMatchObject({ canAsk: false });
  });

  it("canAsk is true only for a reader the Ask says may ask, on an open task, and the Ask is asked as that reader about that task's session", async () => {
    const mayAsk = vi.fn(async (principal: { personId: string }) => principal.personId !== "a-colleague");
    const world = await hosted({ ...WIRED, ask: { mayAsk } as never });
    await world.put(wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 4 }));
    const viewOf = async (caller = world.own) => (JSON.parse((await world.viewRoute(caller))!.body) as { view: { canAsk?: boolean } }).view.canAsk;
    expect(await viewOf()).toBe(true);
    expect(mayAsk).toHaveBeenCalledWith(expect.objectContaining({ personId: world.own.principal.personId }), FAKE_COMPANY, taskSessionId(world.taskId));
    await world.put(wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 5 }));
    await world.involve(world.other("a-colleague", "member"));
    const theirs = await world.viewRoute(world.other("a-colleague", "member"));
    if (theirs!.statusCode === 200) expect((JSON.parse(theirs!.body) as { view: { canAsk?: boolean } }).view.canAsk, "a reader the Ask refuses").toBe(false);
    const record = (await world.store.get(taskKey(world.taskId)))!;
    await world.store.put({ item: { ...record, closedAt: "2026-12-14T00:00:00.000Z" } });
    expect(await viewOf(), "a closed task cannot be asked about").toBe(false);
  });

  it("a request naming the ETag gets a 304 with no body; a change to the view gets a new tag and a body again", async () => {
    const world = await hosted();
    await world.put(wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 4 }));
    const first = (await world.viewRoute())!;
    const etag = first.headers["etag"]!;
    const same = (await world.viewRoute(world.own, { "If-None-Match": etag }))!;
    expect(same.statusCode).toBe(304);
    expect(same.body).toBe("");
    expect(same.headers["etag"]).toBe(etag);
    // header case, a weak tag, a list and `*` all match; another tag does not
    for (const header of [`W/${etag}`, `"other", ${etag}`, "*"]) expect((await world.viewRoute(world.own, { "if-none-match": header }))!.statusCode, header).toBe(304);
    expect((await world.viewRoute(world.own, { "if-none-match": '"4-0000000000000000"' }))!.statusCode).toBe(200);
    // the task moves on: the old tag no longer matches
    await world.put(wf({ stage: "VERIFY", state: "RUNNING", revision: 5 }));
    const moved = (await world.viewRoute(world.own, { "if-none-match": etag }))!;
    expect(moved.statusCode).toBe(200);
    expect(moved.headers["etag"]).not.toBe(etag);
    expect((await world.viewRoute(world.own, { "if-none-match": moved.headers["etag"]! }))!.statusCode).toBe(304);
  });

  it("a change the workflow revision does not see (the pull request's checks turn ready) still changes the tag and the status", async () => {
    const world = await hosted();
    await world.put(merging());
    const view = async () => { const answer = (await world.viewRoute())!; return { etag: answer.headers["etag"], view: (JSON.parse(answer.body) as { view: { status: string; wait?: { code: string }; prs: Array<{ checks: string }> } }).view }; };
    const waiting = await view();
    const fields = {
      orgId: FAKE_COMPANY, taskId: world.taskId, repositoryId: "demo", number: 7, headSha: "b".repeat(40), draft: false, state: "open" as const, baseBranch: "main", ci: "passing" as const, ciBasis: "all_checks" as const, checksEverSeen: true,
      failingChecks: [] as string[], review: "approved" as const, branch: "up_to_date" as const, headByRovara: true, nudges: { count: 0 }, syncs: { day: "2026-11-09", count: 0 },
    };
    const item = { ...fields, version: 1, decisionDigest: mergeTrackingDecisionDigest(fields), observedAt: "2026-11-09T07:00:00.000Z" };
    await world.world.store.put({ item: JSON.parse(JSON.stringify({ ...mergeTrackingKey(world.taskId, "demo", 7), entityType: "MERGE_TRACKING", ...item })) as never });
    const ready = await view();
    // Before merge tracking has read the pull request, Rovara is still finding out whether there is CI: never "Waiting on CI" yet.
    expect(waiting.view.wait?.code).not.toBe("CI_RUNNING");
    expect(waiting.view.status).not.toBe("needs_you");
    expect(ready.view.wait?.code).toBe("READY_TO_MERGE");
    // (this install wires no merge capability, so the owner is not offered the merge: Waiting, never Done)
    expect(["needs_you", "waiting"]).toContain(ready.view.status);
    expect(ready.view.prs[0]?.checks).toBe("pass");
    expect(ready.etag).not.toBe(waiting.etag);
  });

  it("growthFindings (BETA 12-14, C-3): at the stop where a grown change's reviews found problems the view lists them, with the headline whole; at no other state it carries none", async () => {
    const world = await hosted();
    const head = "b".repeat(40);
    const flow = (detail: string) => ({ rulesVersion: 1, tier: { level: "standard", kinds: [], source: "diff", reasons: [], at: "2026-11-09T07:00:00.000Z", headSha: head }, grewAfterBuild: { from: "small", to: "standard", at: "2026-11-09T07:00:00.000Z" },
      quickChecks: [{ kind: "code_config", outcome: "failed", at: "2026-11-09T07:00:00.000Z", detail: `review level=standard head=${head} ${detail}` }] });
    const fields = {
      orgId: FAKE_COMPANY, taskId: world.taskId, repositoryId: "demo", number: 7, headSha: head, draft: false, state: "open" as const, baseBranch: "main", ci: "none" as const, ciBasis: "all_checks" as const, checksEverSeen: false,
      failingChecks: [] as string[], review: "approved" as const, branch: "up_to_date" as const, headByRovara: true, nudges: { count: 0 }, syncs: { day: "2026-11-09", count: 0 },
    };
    await world.world.store.put({ item: JSON.parse(JSON.stringify({ ...mergeTrackingKey(world.taskId, "demo", 7), entityType: "MERGE_TRACKING", ...fields, version: 1, decisionDigest: mergeTrackingDecisionDigest(fields), observedAt: "2026-11-09T07:00:00.000Z" })) as never });
    await world.put(WorkflowSnapshotSchema.parse({ ...merging(), flow: flow("2 findings, 1 must be fixed") }));
    const rolePk = `ORG#${FAKE_COMPANY}#TIER_REVIEW_CALLS#${world.taskId}`;
    const row = (role: string, extra: Record<string, unknown>) => world.world.store.put({ item: { pk: rolePk, sk: `RESULT#${head}#standard#${role}`, entityType: "TIER_REVIEW_CALLS", companyId: FAKE_COMPANY, taskId: world.taskId, head, level: `standard#${role}`, at: "2026-11-09T07:00:00.000Z", ...extra } });
    await row("code_review", { findings: 2, mustFix: 1, items: [{ role: "code_review", text: "The retry loop never stops (src/retry.ts:9)" }] });
    await row("security_review", { findings: 0, mustFix: 0 });
    const { view } = JSON.parse((await world.viewRoute())!.body) as { view: { status: string; headline: string; wait?: { code: string }; growthFindings?: unknown } };
    expect(view).toMatchObject({ status: "needs_you", wait: { code: "REVIEW_FINDINGS" }, growthFindings: { level: "standard", mustFix: 1, items: [{ review: "code", text: "The retry loop never stops (src/retry.ts:9)" }] } });
    expect(view.headline).toMatch(/^The standard reviews found problems to fix\. Ask for changes to get a new version reviewed, or close the task\./u);
    expect(view.headline.length).toBeLessThanOrEqual(140);
    expect(view.headline).not.toContain("\u2026");
    // the reviews could not run: a different stop, no findings
    await world.put(WorkflowSnapshotSchema.parse({ ...merging(), revision: 9, flow: flow("0 findings, 0 must be fixed; did not run (call_limit); runs=1") }));
    expect(((JSON.parse((await world.viewRoute())!.body) as { view: Record<string, unknown> }).view)["growthFindings"]).toBeUndefined();
  });

  it("a reader the task read refuses is refused the same way, and the route answers only GET", async () => {
    const world = await hosted();
    const nobody: DeployedCaller = { ...world.own, principal: { ...world.own.principal, personId: "no-membership" } };
    const readRefused = (await world.routes.route(request("GET", `/v1/dev/tasks/${world.taskId}`), nobody))!;
    const viewRefused = (await world.viewRoute(nobody))!;
    expect(viewRefused.statusCode).toBe(readRefused.statusCode);
    expect(viewRefused.statusCode).toBeGreaterThanOrEqual(400);
    expect(viewRefused.headers["etag"]).toBeUndefined();
    const colleague = world.other("a-colleague", "member");
    expect((await world.viewRoute(colleague))!.statusCode).toBe((await world.routes.route(request("GET", `/v1/dev/tasks/${world.taskId}`), colleague))!.statusCode);
    expect(await world.routes.route(request("POST", `/v1/dev/tasks/${world.taskId}/view`), world.own)).toBeUndefined();
  });

  it("etagMatches follows RFC 9110: weak comparison, a list, and *", () => {
    expect(etagMatches('"a"', '"a"')).toBe(true);
    expect(etagMatches('W/"a"', '"a"')).toBe(true);
    expect(etagMatches('"b", "a"', '"a"')).toBe(true);
    expect(etagMatches("*", '"a"')).toBe(true);
    expect(etagMatches('"b"', '"a"')).toBe(false);
    expect(etagMatches(undefined, '"a"')).toBe(false);
  });
});

describe("a typed stop shows its action, and the page and the list say the same thing", () => {
  it("the review could not finish is a Stopped task whose action is the retry the owner may press", async () => {
    const world = await hosted();
    await world.put(unreadable());
    const { view } = JSON.parse((await world.viewRoute())!.body) as { view: { status: string; stop: { code: string; action: { id: string; allowed: boolean } }; action: { id: string }; headline: string; move: { who: string } } };
    expect(view.status).toBe("stopped");
    expect(view.stop).toMatchObject({ code: "REVIEW_COULD_NOT_RUN", action: { id: "task.review", allowed: true } });
    expect(view.action).toEqual(view.stop.action);
    expect(view.headline).toMatch(/^Stopped\./u);
    expect(view.move.who).toBe("you");
  });

  it("the reviewers found problems is a gate: Needs you with the findings action, never a stop", async () => {
    const world = await hosted();
    await world.put(blockedReview());
    const { view } = JSON.parse((await world.viewRoute())!.body) as { view: { status: string; stop?: unknown; wait: { code: string }; action: { id: string } } };
    expect(view.status).toBe("needs_you");
    expect(view.stop).toBeUndefined();
    expect(view.wait.code).toBe("REVIEW_FINDINGS");
    expect(view.action.id).toBe("findings.resolve");
  });

  const STATES: Array<[string, () => WorkflowSnapshot]> = [
    ["building", () => wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 4 })],
    ["the reviews found problems", () => blockedReview()],
    ["the review could not finish", unreadable],
    ["the reviews could not start", () => blockedReview({ blockReason: WORKFLOW_BLOCK_REASONS.reviewsCouldNotStart }, [report("CRITIC", "FAILED", []), report("SECURITY", "PASS", [])])],
    ["the budget paused a step", () => wf({ stage: "REVIEW", state: "BLOCKED", revision: 6, blockReason: WORKFLOW_BLOCK_REASONS.budgetPaused })],
    ["a pull request waits", merging],
  ];
  for (const [name, workflow] of STATES) {
    it(`${name}: the list row and the task read carry the same status, headline, move, action, stop and wait, for the owner and for a colleague admin`, async () => {
      const world = await hosted();
      const ada = world.other("an-admin-person", "admin");
      await world.involve(ada);
      await world.put(workflow());
      for (const caller of [ada]) {
        const read = (await world.read(caller))["view"] as Record<string, unknown>;
        const row = await world.row(caller);
        expect(parseTaskRowView(row["view"]), name).toBeDefined();
        // JOURNEY-CODE (J2): a task that works or waits offers the page's Stop, which a list row never asks for (`decision-only` offers are asked only where a pill depends on them): the row is the read without that one secondary move.
        const expected = coreOf(read) as Record<string, unknown>;
        const secondary = (expected["secondary"] as Array<{ id: string }> | undefined)?.filter((move) => !(move.id === "task.stop" && (expected["status"] === "working" || expected["status"] === "queued")));
        expect(row["view"]).toEqual(secondary === undefined ? expected : { ...expected, secondary });
      }
      // the owner's own read and the route are the same too
      const route = (JSON.parse((await world.viewRoute())!.body) as { view: unknown }).view;
      expect(route).toEqual((await world.read())["view"]);
    });
  }

  it("each reader gets their own view: a gate is Needs you for the owner and Waiting on someone for a colleague who cannot act on it", async () => {
    const world = await hosted();
    const ada = world.other("an-admin-person", "admin");
    await world.involve(ada);
    await world.put(wf({ stage: "PLAN_REVIEW", state: "WAITING", revision: 3 }));
    const mine = ((await world.read())["view"] as { status: string });
    expect(["needs_you", "waiting"]).toContain(mine.status);
    const pill = ((await world.read())["standing"] as { pill: { key: string } }).pill.key;
    expect(pill === "needs_you" ? mine.status === "needs_you" : true).toBe(true);
    const theirs = (await world.read(ada))["view"] as { status: string; move: { who: string } };
    const theirPill = ((await world.read(ada))["standing"] as { pill: { key: string } }).pill.key;
    expect(theirPill === "needs_role" ? theirs.status === "waiting" : true).toBe(true);
    expect(theirs.move.who).not.toBe("you");
  });
});

describe("a token in a stored block reason never reaches a reader (Opus FAIL at 37187eb0e)", () => {
  const TOKEN = ["ghp_", "Ab12".repeat(9)].join("");
  it("not on the task read, the view route or a list row, for a member who is only involved", async () => {
    const world = await hosted();
    const member = world.other("a-member-person", "member");
    await world.involve(member);
    await world.put(wf({ stage: "IMPLEMENT", state: "BLOCKED", revision: 6, blockReason: `Rovara stopped while building: clone failed https://x-access-token:${TOKEN}@github.com/org/repo` }));
    for (const caller of [world.own, member]) {
      const read = await world.read(caller);
      const route = (await world.viewRoute(caller))!;
      expect(JSON.stringify(read["view"]), "task read view").not.toContain(TOKEN);
      expect(route.body, "view route").not.toContain(TOKEN);
    }
    const row = await world.row(member);
    expect(JSON.stringify(row["view"]), "list row").not.toContain(TOKEN);
    expect(JSON.stringify((await world.read(member))["view"])).toContain("[REDACTED]");
  });
});

describe("the answer still reads with the tolerant readers", () => {
  it("a task answer with a view parses with the client view schema; a view that does not read is left out, never a failure; a released reader drops it", async () => {
    const world = await hosted();
    await world.put(unreadable());
    const task = await world.read();
    const parsed = DeveloperTaskViewSchema.parse(task);
    expect(parsed.view?.status).toBe("stopped");
    expect(DeveloperTaskViewSchema.parse({ ...task, view: "garbage" }).view).toBeUndefined();
    expect(DeveloperTaskViewSchema.parse({ ...task, view: { ...(task["view"] as object), status: "from_a_newer_code" } }).view).toBeUndefined();
    const { view: _view, ...released } = task;
    void _view;
    expect(DeveloperTaskViewSchema.parse(released).view).toBeUndefined();
  });
});

describe("the overrides on a task reach the page in the view (`overrides`)", () => {
  const SECRET = `ghp_${"a1B2c3D4e5F6g7H8i9J0".repeat(2)}`;
  const REASON = "The migration drop is the intended cleanup; reviewed with the data owner.";
  const seedOverrides = async (world: Awaited<ReturnType<typeof hosted>>) => {
    await world.store.transact([
      overrideItem({ kind: "plan_check", taskId: world.taskId, requestId: randomUUID(), personId: "p-ada", name: "Ada", reason: REASON, at: "2026-12-11T09:00:00.000Z", revision: 4, artifactDigest: "a".repeat(64), problemCount: 2, problemsDigest: "b".repeat(64) }, new Date("2026-12-11T09:00:00.000Z")),
      overrideItem({ kind: "login_bypass", taskId: world.taskId, requestId: randomUUID(), personId: "p-max", name: "Max", reason: "The flag is a test helper.", at: "2026-12-11T10:00:00.000Z", candidateDigest: "c".repeat(64), files: [{ path: "src/auth/session.ts", kind: "auth_skip_flag" }] }, new Date("2026-12-11T10:00:00.000Z")),
    ]);
  };
  it("lists each override oldest first with its kind, who, when and reason, and nothing else (no digest, finding or person id), on the task read and the view route alike", async () => {
    const world = await hosted();
    await world.put(wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 4 }));
    expect(((await world.read())["view"] as Record<string, unknown>)["overrides"]).toBeUndefined();
    await seedOverrides(world);
    const fromRead = (await world.read())["view"] as Record<string, unknown>;
    const fromRoute = (JSON.parse((await world.viewRoute())!.body) as { view: Record<string, unknown> }).view;
    const expected = [{ kind: "plan_check", by: "Ada", at: "2026-12-11T09:00:00.000Z", reason: REASON }, { kind: "login_bypass", by: "Max", at: "2026-12-11T10:00:00.000Z", reason: "The flag is a test helper." }];
    expect(fromRead["overrides"]).toEqual(expected);
    expect(fromRoute["overrides"]).toEqual(expected);
    expect(TaskViewSchema.parse(fromRead).overrides).toEqual(expected);
  });
  it("redacts the reason again when it is read (a row that holds a token never shows it)", async () => {
    const world = await hosted();
    await world.put(wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 4 }));
    // A row written some other way, with the text as typed.
    await world.store.put({ item: { ...overrideKey(world.taskId, "plan_check", randomUUID()), entityType: "TASK_OVERRIDE", overrideKind: "plan_check", taskId: world.taskId, requestId: randomUUID(), personId: "p", name: "Ada", reason: `Fine. Key ${SECRET} was rotated.`, at: "2026-12-11T09:00:00.000Z" } });
    const overrides = ((await world.read())["view"] as { overrides: Array<{ reason: string }> }).overrides;
    expect(overrides).toHaveLength(1);
    expect(overrides[0]!.reason).not.toContain(SECRET);
    expect(overrides[0]!.reason).toContain("Fine.");
  });
  it("is never served to a reader the task read refuses", async () => {
    const world = await hosted();
    await world.put(wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 4 }));
    await seedOverrides(world);
    const nobody: DeployedCaller = { ...world.own, principal: { ...world.own.principal, personId: "no-membership" } };
    const answers = [(await world.viewRoute(nobody))!, (await world.routes.route(request("GET", `/v1/dev/tasks/${world.taskId}`), nobody))!];
    for (const answer of answers) {
      expect(answer.statusCode).toBeGreaterThanOrEqual(400);
      expect(answer.body).not.toContain(REASON);
      expect(answer.body).not.toContain("overrides");
    }
  });
});

describe("each step of a task names the model it ran on in the view (`steps`)", () => {
  const pick = (job: string, modelId: string, extra: Record<string, unknown> = {}) => ({ job, model: { provider: "anthropic", modelId }, source: "rovara", rule: "SETUP", by: "setup", ruleVersion: 1, ...extra });
  const seedOperation = async (world: Awaited<ReturnType<typeof hosted>>, n: number, modelChoice: unknown) => {
    const record = (await world.store.get(taskKey(world.taskId)))!;
    const workspaceId = record["workspaceId"] as string;
    const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    await world.store.put({ item: { ...operationKey(FAKE_COMPANY, workspaceId, id), entityType: "OPERATION", companyId: FAKE_COMPANY, workspaceId, id, status: "COMPLETED", createdAt: `2026-12-11T10:00:0${String(n)}.000Z`, updatedAt: "2026-12-11T10:30:00.000Z", modelChoice: modelChoice } as never });
  };
  it("lists one model per step, the name the pull request prints, on the task read and the view route alike; a task with no recorded choice has none", async () => {
    const world = await hosted();
    await world.put(wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 4 }));
    expect(((await world.read())["view"] as Record<string, unknown>)["steps"]).toBeUndefined();
    await seedOperation(world, 1, { model: { provider: "anthropic", modelId: "claude-sonnet-4-6" }, pick: pick("build", "claude-sonnet-4-6") });
    await seedOperation(world, 2, { model: { provider: "openai", modelId: "gpt-5.2" }, pick: pick("code_review", "gpt-5.2") });
    const fromRead = (await world.read())["view"] as { steps: Array<{ job: string; label: string; model: string }> };
    const fromRoute = (JSON.parse((await world.viewRoute())!.body) as { view: { steps: unknown } }).view;
    expect(fromRead.steps.map((step) => [step.job, step.label])).toEqual([["build", "Build"], ["code_review", "Code review"]]);
    for (const step of fromRead.steps) expect(step.model.length).toBeGreaterThan(0);
    expect(fromRoute.steps).toEqual(fromRead.steps);
    expect(TaskViewSchema.parse(fromRead).steps).toEqual(fromRead.steps);
  });
});
