// Switch-on lane L11: the decision cards, the session levels and how we work on the deployed core, from the company's own records. The session levels read live membership and the broker's
// project grant and fail closed; a card lists only the task's own person's waiting documents, in their own company, while they are a member with the grant; an act re-checks that live authority,
// carries the approvers point's own proof (lane L2a's issuer) through the real approval gate, and records the approver only as the task's owner.
import { createHash, randomUUID } from "node:crypto";
import type { GetCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import {
  INDEX_EXPIRY_ATTRIBUTE, PLAN_NEEDS_ADMIN_WORDS, DecisionCardSchema, agentXError, blockWorkflow, canonicalPlanJson, spendUnreadableWords, stopWords, DecisionCardsViewSchema, createWorkflowSnapshot, orgProjectCatalogKey, projectMetaKey, projectRevisionKey, submitWorkflowArtifact, change,
  type AdapterRegistry, type TransactItem, type ApprovalProof, type ApprovalRequest, type Approvers, type JsonValue, type OrgId, type OrgRole, type Principal, type ProjectDefinition, type WorkflowSnapshot,
} from "@agentx/contracts";
import { createCoreHostApp, type CoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { coreAdapter } from "../../packages/broker/src/core-host/registry.js";
import { NOT_ON_THE_CORE_YET, createCoreDevRoutes, type DeployedDecisionCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import {
  DECISION_ROW_CONCURRENCY, INVOLVED_TASKS_MAX, deployedDecisionCards, deployedDevWiringParts, deployedSessionMembers, approvalDecisionProofs,
  type DecisionAct, type DecisionProofIssuer, type DeployedPeople,
} from "../../packages/broker/src/core-host/deployed-decisions.js";
import type { CoreRuntime } from "../../packages/broker/src/core-host/core-runtime.js";
import { HOSTED_IDENTITY_PROVIDER, createHostedIdentity } from "../../packages/broker/src/core-host/hosted-modules.js";
import { planDeciderOf } from "../../packages/broker/src/core/task-flow/plan-decider.js";
import { createHostedApprovers, approvalProofKeyOf } from "../../packages/broker/src/core-host/hosted-approvers.js";
import { hostedTaskAccess } from "../../packages/broker/src/aws/core-engine-root.js";
import { DECISION_REFUSALS, routeDecisionCards } from "../../packages/broker/src/core/decisions/routes.js";
import { decisionCardPath, projectDecisionCards } from "../../packages/broker/src/core/decisions/project.js";
import { developerIdOf } from "../../packages/broker/src/core/sessions/create.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { taskIndexKey, taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { CompanyReadItemLimit } from "../../packages/broker/src/aws/company-check.js";
import { environmentRepoRowKey, setupAgentKey } from "../../packages/broker/src/core/environment/keys.js";
import { writeInvolvedRow } from "../../packages/broker/src/core/task-flow/involved.js";
import { decisionIndexItems } from "../../packages/broker/src/core/task-flow/decision-index.js";
import { commitWorkflow, blockTaskWorkflow } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { DECISIONS_RECONCILE_MAX_MS, createDecisionsReconcileService, reconcileCursorKey, withDecisionsReconcile } from "../../packages/broker/src/core-host/decisions-reconcile.js";
import { WAITING_ROWS_MAX, adminWaitingKey, adminWaitingPut, dropWaitingRow, listAdminWaitingRows, listWaitingRows, waitingRowKey, waitingRowPut } from "../../packages/broker/src/core/decisions/waiting-index.js";
import { taskOwnerKey } from "../../packages/broker/src/developer/task-records.js";
import type { TaskPeopleDependencies } from "../../packages/broker/src/developer/task-people.js";
import { FAKE_COMPANY, createFakeWorld, type FakeWorld } from "../support/core-host-fakes.js";
import { planDocument } from "../support/plan-documents.js";

const ORG = FAKE_COMPANY as OrgId;
const OTHER = "org_corehost00000000000b" as OrgId;
const METHOD = "test-deployed-step-up";
const PROJECT: ProjectDefinition = {
  name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};
const HONEST_CI = { honest: true as const, ciMode: () => "their_ci_fix" as const };
const SERVICES = () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } });

const principalOf = (personId: string, companyId: string = ORG): Principal => ({ companyId, personId, displayName: personId, roles: ["member"], provider: HOSTED_IDENTITY_PROVIDER });

/** The company's records: memberships and project grants, changeable mid-test. */
function records() {
  const memberships = new Map<string, { companyId: OrgId; role: OrgRole }>();
  const grants = new Map<string, "developer" | "administrator" | "viewer">();
  const people: DeployedPeople = {
    membershipOf: vi.fn(async (personId: string) => memberships.get(personId)),
    projectGrantRole: vi.fn(async (personId: string, project: string) => {
      const role = grants.get(`${personId}|${project}`);
      return role === "developer" || role === "administrator" ? role : undefined;
    }),
  };
  return { memberships, grants, people };
}

/** A permissive stand-in for the approvers point: vouches for whoever the act names (to test the gate's own owner-only rule behind a point that says yes). */
function permissivePoint() {
  const issued = new Map<string, DecisionAct>();
  const acts: DecisionAct[] = [];
  const proofs: DecisionProofIssuer = {
    method: METHOD,
    issue: vi.fn((act: DecisionAct) => { acts.push(act); const token = randomUUID(); issued.set(token, act); return { method: METHOD, token }; }),
  };
  const approvers: Approvers = {
    async requirement() { return { methods: [METHOD], minApprovers: 1, selfApprovalAllowed: true, strongMethods: [METHOD], rejectMethods: [METHOD], changesMethods: [METHOD] }; },
    async verify(_request: ApprovalRequest, proof: ApprovalProof) {
      const act = issued.get(proof.token);
      return act === undefined ? { approved: false, reason: "invalid_proof" } : { approved: true, approver: principalOf(act.personId, act.companyId), method: proof.method, proofId: proof.proofId };
    },
  };
  return { proofs, approvers, acts };
}

async function registerProject(world: FakeWorld, companyId: string): Promise<void> {
  await world.store.put({ item: { ...projectRevisionKey(companyId, PROJECT.name, PROJECT.revision), entityType: "PROJECT", definition: JSON.parse(JSON.stringify(PROJECT)) as JsonValue } });
  await world.store.put({ item: { ...orgProjectCatalogKey(companyId, PROJECT.name), entityType: "PROJECT_CATALOG", latestRevision: PROJECT.revision } });
}

/** The world, with lane L2a's real approvers point (the deployed identity over the company's memberships, the proof key) unless `permissive`. */
async function setup(options: { permissive?: boolean; people?: boolean; involved?: (caller: DeployedDecisionCaller) => Promise<readonly string[]>; /** Default true: the index's backfill has ended (false: as at deploy, before it). */ backfilled?: boolean; /** The approvers point asks the ONE plan rule (the asker, a maintainer, a company owner or admin), as the hosted root wires it. */ planRule?: boolean } = {}) {
  const world = createFakeWorld({ without: ["approvers", "identity"] });
  const { memberships, grants, people } = records();
  const identity = createHostedIdentity({ membershipOf: people.membershipOf, displayNameOf: async (personId) => personId });
  const key = approvalProofKeyOf("k".repeat(32));
  const acts: DecisionAct[] = [];
  const hosted = approvalDecisionProofs(key, () => world.clock.now);
  const fake = permissivePoint();
  const proofs: DecisionProofIssuer = options.permissive === true ? fake.proofs : { method: hosted.method, issue: vi.fn((act: DecisionAct) => { acts.push(act); return hosted.issue(act); }) };
  const point = { proofs, acts: options.permissive === true ? fake.acts : acts };
  // With `people`, the task access is the deployed one over the task's PEOPLE list (web task channel C6): the live proof of each person is the test's `proof` table (default: eligible and present).
  const proof = new Map<string, { eligible: boolean; channelMember: boolean }>();
  const check = vi.fn(async (_task: unknown, developerId: string) => {
    const state = proof.get(developerId);
    if (state === undefined) throw new Error("no such person on the task");
    return { subject: { developerId, slackUserId: `U0${developerId.slice(0, 8).toUpperCase()}` }, identity: { developerId, slackUserId: `U0${developerId.slice(0, 8).toUpperCase()}`, name: `Person ${developerId.slice(0, 4)}`, method: "slack", issuer: "https://slack.com", subject: developerId }, ...state };
  });
  const peopleDeps: TaskPeopleDependencies = {
    documentClient: { send: async (command) => ({ Item: await world.store.get((command as GetCommand).input.Key as { pk: string; sk: string }) }) }, tableName: "state", now: () => world.clock.now, checkTaskPerson: check as never,
  };
  const accessFor = (companyId: OrgId) => hostedTaskAccess({
    companyId, membershipOf: people.membershipOf, projectGrant: async (p, project) => (await people.projectGrantRole(p, project)) !== undefined,
    ...(options.people === true ? { storage: async () => world.store, people: peopleDeps } : {}),
  });
  world.modules.push(coreAdapter({ point: "identity", name: HOSTED_IDENTITY_PROVIDER, owner: "fake", create: () => identity }));
  world.modules.push(coreAdapter({
    point: "approvers", name: "deployed", owner: "fake",
    create: () => (options.permissive === true ? fake.approvers : createHostedApprovers({
      store: world.store, identity, key, now: () => new Date(world.clock.now),
      ...(options.people === true ? { taskOwner: ({ companyId, principal, task }) => accessFor(companyId).canAct(principal, task) } : {}),
      ...(options.planRule === true ? { planDecider: async ({ companyId, principal, task }) => { const membership = await people.membershipOf(principal.personId); return await planDeciderOf({ access: accessFor(companyId), companyId }, { principal, companyRole: membership?.companyId === companyId ? membership.role : undefined }, task) !== undefined; } } : {}),
    })),
  }));
  await registerProject(world, ORG);
  await registerProject(world, OTHER);
  // The reconcile's first complete cycle (the backfill) has ended in both companies: listings read the index (`waitingIndexBackfilled`).
  if (options.backfilled !== false) for (const companyId of [ORG, OTHER]) await world.store.put({ item: { ...reconcileCursorKey(companyId), entityType: "WAITING_RECONCILE_CURSOR", companyId, cycles: 1, backfilledAt: "2026-11-15T09:00:00.000Z" } });
  const app: CoreHostApp = createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
    runtime: (_registry, companyId) => ({
      callbackSigningKey: Buffer.alloc(32, 7), access: accessFor(companyId),
      repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: SERVICES, ciReporting: HONEST_CI,
    }),
  });
  for (const [personId, companyId, role] of [["dev-a", ORG, "member"], ["dev-b", ORG, "admin"], ["dev-m", ORG, "member"], ["dev-x", OTHER, "owner"]] as const) {
    memberships.set(personId, { companyId, role });
    grants.set(`${personId}|payments`, "developer");
  }
  const registry: AdapterRegistry = await app.registry();
  const runtime = await app.runtimeFor(ORG);
  const otherRuntime = await app.runtimeFor(OTHER);
  const log = vi.fn();
  const deps = deployedDecisionCards({ runtime, registry, people, proofs: point.proofs, log, ...(options.involved === undefined ? {} : { involvedTaskIds: options.involved }) });
  const otherDeps = deployedDecisionCards({ runtime: otherRuntime, registry, people, proofs: point.proofs, log, ...(options.involved === undefined ? {} : { involvedTaskIds: options.involved }) });

  /** A task of this person, waiting on a coding plan (Markdown unless `structured`), as the flow stores it. */
  const waitingTask = async (personId: string, companyId: OrgId = ORG, plan: { structured?: "bad" | "ok"; notInPlan?: string[]; closed?: boolean; notWaiting?: boolean; foreignKey?: boolean } = {}) => {
    const flow = companyId === ORG ? runtime.flow : otherRuntime.flow;
    const { task } = await flow.start({ principal: principalOf(personId, companyId), client: "test", origin: "app" }, { requestId: randomUUID(), project: "payments", instructions: "Add a /health endpoint", workflow: true, workflowPath: "QUICK" });
    const stored = (await world.store.get(taskKey(task.taskId)))!;
    const ownerKey = stored["ownerKey"] as string;
    const objectKey = plan.foreignKey === true ? `private/${"f".repeat(64)}/elsewhere/plan-v1.md` : `private/${ownerKey}/${stored["workspaceId"] as string}/plan-v1.${plan.structured === undefined ? "md" : "json"}`;
    const text = plan.structured === "ok" ? canonicalPlanJson(planDocument({ notInPlan: plan.notInPlan })) : "# Plan\n\nChange src/health.ts to answer 200.\n";
    const bytes = new TextEncoder().encode(text);
    await registry.require("object-storage").put(objectKey, bytes, { contentType: "text/markdown", metadata: {}, retention: "evidence-std" });
    const initial = createWorkflowSnapshot({ taskId: task.taskId, ownerId: ownerKey, now: "2026-11-15T09:59:00.000Z" });
    const workflow = plan.notWaiting === true ? initial : submitWorkflowArtifact(initial, {
      expectedRevision: initial.revision, now: "2026-11-15T10:00:00.000Z",
      artifact: { id: "plan-v1", type: "plan", version: 1, sha256: createHash("sha256").update(text).digest("hex"), producer: "agentx-planner", objectKey, createdAt: "2026-11-15T10:00:00.000Z", format: plan.structured === undefined ? "markdown" : "structured" },
    });
    await world.store.put({ item: { ...stored, workflow: JSON.parse(JSON.stringify(workflow)) as JsonValue, ...(plan.closed === true ? { closedAt: "2026-11-15T10:01:00.000Z" } : {}) } });
    // The change that made the task wait wrote its owners' "waiting on you" rows in its own transaction; this test seam writes the task directly, so it writes them the same way (the real helper).
    await keepIndex(flow.deps, task.taskId);
    return task.taskId;
  };
  /** The index rows the real writer would have put for the task's workflow as it is stored now (its own person and the owners its People list names). */
  const keepIndex = async (flowDeps: Parameters<typeof decisionIndexItems>[0], taskId: string) => {
    const row = (await world.store.get(taskKey(taskId)))!;
    const items = await decisionIndexItems(flowDeps, { task: { taskId, developerId: row["developerId"] as string, runEstimate: row["runEstimate"] as { highUsd?: unknown } | undefined }, after: row["workflow"] as unknown as WorkflowSnapshot });
    if (items.length > 0) await world.store.transact(items);
  };
  const stored = async (taskId: string) => (await world.store.get(taskKey(taskId)))!["workflow"] as unknown as WorkflowSnapshot;
  /** The task's PEOPLE list, as the broker keeps it (an explicit role per person; the proof table says who is eligible and present). */
  const seedPeople = async (taskId: string, entries: Array<[string, "owner" | "commenter" | "viewer" | "denied"]>, revision = 3, orphaned = false) => {
    for (const [developerId] of entries) if (!proof.has(developerId)) proof.set(developerId, { eligible: true, channelMember: true });
    await world.store.put({ item: { pk: `DEVTASK#${taskId}`, sk: "PEOPLE", schemaVersion: 1, revision, orphaned, people: entries.map(([developerId, role]) => ({ developerId, slackUserId: `U0${developerId.slice(0, 8).toUpperCase()}`, name: `Person ${developerId.slice(0, 4)}`, role })) } });
    const row = (await world.store.get(taskKey(taskId)))!;
    await keepIndex((row["companyId"] === OTHER ? otherRuntime : runtime).flow.deps, taskId);
  };
  return { world, app, registry, runtime, otherRuntime, deps, otherDeps, point, memberships, grants, people, log, waitingTask, stored, proof, check, seedPeople, accessFor, indexTask: keepIndex };
}

/** The caller the card routes pass: the signed-in person, with no sign-in time and no step-up (DEC 254zzz73). */
function cardCaller(personId: string, companyId: string = ORG): DeployedDecisionCaller {
  const principal = principalOf(personId, companyId);
  return { orgId: companyId, developerId: developerIdOf(principal), principal };
}

type Deps = ReturnType<typeof deployedDecisionCards>;
const call = (deps: Deps, who: DeployedDecisionCaller, method: string, pathname: string, body?: unknown) => routeDecisionCards(deps, who, { method, pathname, searchParams: new URLSearchParams(), body: body ?? {} });
const view = async (deps: Deps, personId: string, companyId: string = ORG) => DecisionCardsViewSchema.parse((await call(deps, cardCaller(personId, companyId), "GET", "/v1/app/decisions"))?.body);
const cardOf = (taskId: string) => `approve_plan:${taskId}`;

/** Opens the evidence and approves, as a page would; answers the approve's reply (or its refusal). */
async function approve(deps: Deps, taskId: string, who: DeployedDecisionCaller, viewer = who.principal.personId) {
  const shownDigest = (await view(deps, viewer, who.orgId)).digests[cardOf(taskId)]!;
  await call(deps, who, "POST", `${decisionCardPath(cardOf(taskId))}/evidence-opened`, { requestId: randomUUID(), shownDigest });
  return call(deps, who, "POST", `${decisionCardPath(cardOf(taskId))}/approve`, { requestId: randomUUID(), shownDigest });
}

describe("the deployed session levels (the company's own records)", () => {
  const people = (overrides: Partial<DeployedPeople> = {}): DeployedPeople => ({
    membershipOf: async (personId) => ({ "dev-o": { companyId: ORG, role: "owner" as const }, "dev-a": { companyId: ORG, role: "admin" as const }, "dev-m": { companyId: ORG, role: "member" as const }, "dev-x": { companyId: OTHER, role: "owner" as const } } as Record<string, { companyId: OrgId; role: OrgRole }>)[personId],
    projectGrantRole: async (personId, project) => (project !== "payments" ? undefined : personId === "dev-o" ? "administrator" : personId === "dev-m" || personId === "dev-x" ? "developer" : undefined),
    ...overrides,
  });
  const person = (personId: string, companyId: string = ORG) => ({ companyId, developerId: developerIdOf(principalOf(personId, companyId)), principal: principalOf(personId, companyId) });

  it("finds no one for another company's member, a non-member, a mismatched person, a re-check with no principal, or a read that fails", async () => {
    const members = deployedSessionMembers(ORG, people());
    const asked = [
      person("dev-x"), person("dev-x", OTHER), person("nobody"),
      // The session layer names one person, the principal another.
      { ...person("dev-o"), developerId: developerIdOf(principalOf("dev-m")) },
      // This company's principal asked about a session the layer says is another company's.
      { companyId: OTHER, developerId: developerIdOf(principalOf("dev-o")), principal: principalOf("dev-o") },
      // A principal of another company, under this company's session.
      { companyId: ORG, developerId: developerIdOf(principalOf("dev-o", OTHER)), principal: principalOf("dev-o", OTHER) },
      // A follower's re-check: the id only.
      { companyId: ORG, developerId: developerIdOf(principalOf("dev-o")) },
      { companyId: ORG, developerId: developerIdOf(principalOf("dev-o")), principal: null as never },
    ];
    for (const who of asked) {
      expect(await members.companyRole(who)).toBeUndefined();
      expect(await members.projectGrant(who, "payments")).toBeUndefined();
    }
    const failing = deployedSessionMembers(ORG, people({ membershipOf: async () => { throw new Error("dynamo down"); } }));
    // A read that FAILED is not "no membership" / "no grant": it throws the retryable failure (membership-read.ts), so no session answers "no such session" for it.
    await expect(failing.companyRole(person("dev-o"))).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    await expect(failing.projectGrant(person("dev-o"), "payments")).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    const grantFails = deployedSessionMembers(ORG, people({ projectGrantRole: async () => { throw new Error("dynamo down"); } }));
    await expect(grantFails.projectGrant(person("dev-o"), "payments")).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    // A revoked or unknown role is no membership.
    const odd = deployedSessionMembers(ORG, people({ membershipOf: async () => ({ companyId: ORG, role: "superuser" as never }) }));
    expect(await odd.companyRole(person("dev-o"))).toBeUndefined();
  });
});

describe("the deployed decision cards: what is listed", () => {
  it("lists only the caller's own waiting documents, in their own company (two companies, two people)", async () => {
    const t = await setup();
    const own = await t.waitingTask("dev-a");
    const theirs = await t.waitingTask("dev-b");
    const otherCompany = await t.waitingTask("dev-x", OTHER);
    expect((await view(t.deps, "dev-a")).cards.map((card) => card.id)).toEqual([cardOf(own)]);
    expect((await view(t.deps, "dev-b")).cards.map((card) => card.id)).toEqual([cardOf(theirs)]);
    expect((await view(t.otherDeps, "dev-x", OTHER)).cards.map((card) => card.id)).toEqual([cardOf(otherCompany)]);
    // A caller of the other company asking this company's cards, and this company's caller asking the other's, see nothing.
    expect((await view(t.deps, "dev-x", OTHER)).cards).toEqual([]);
    expect((await view(t.otherDeps, "dev-a")).cards).toEqual([]);
  });

  it("C-STOP review: the one-subject read a press makes (`only`) judges the named task like the full list, so naming another person's or another company's task draws nothing and its press is refused", async () => {
    const t = await setup();
    const own = await t.waitingTask("dev-a");
    const otherCompany = await t.waitingTask("dev-x", OTHER);
    // The owner's own one-subject read is their card alone.
    expect((await t.deps.sources.list(cardCaller("dev-a"), undefined, { subjectId: own })).map((item) => item.subjectId)).toEqual([own]);
    // A plain member who does not own the task, a person of another company, and a task id of another company: nothing (no setup asks or known failures either). A company admin may decide the plan (2026-12-11): the card is drawn for them.
    expect(await t.deps.sources.list(cardCaller("dev-m"), undefined, { subjectId: own })).toEqual([]);
    expect((await t.deps.sources.list(cardCaller("dev-b"), undefined, { subjectId: own })).map((item) => item.subjectId)).toEqual([own]);
    expect(await t.deps.sources.list(cardCaller("dev-x", OTHER), undefined, { subjectId: own })).toEqual([]);
    expect(await t.deps.sources.list(cardCaller("dev-a"), undefined, { subjectId: otherCompany })).toEqual([]);
    // The press itself (shortcut, then the full-list fallback) is refused to the plain member as a card that is not theirs, and the task is not approved.
    const before = await t.stored(own);
    const pressed = await call(t.deps, cardCaller("dev-m"), "POST", `${decisionCardPath(cardOf(own))}/approve`, { requestId: randomUUID(), shownDigest: "0".repeat(64) }).catch((error: unknown) => error);
    expect(pressed).toMatchObject({ code: "NOT_FOUND" });
    expect(await t.stored(own)).toEqual(before);
  });

  it("reads a document's facts only from the task's own storage: a pointer elsewhere reads as unread", async () => {
    const t = await setup();
    await t.waitingTask("dev-a");
    await t.waitingTask("dev-a", ORG, { foreignKey: true });
    const items = await t.deps.sources.list(cardCaller("dev-a", ORG));
    expect(items.map((item) => (item as { files?: readonly string[] }).files).sort()).toEqual([[], ["src/health.ts"]]);
    // The card lists the files the plan changes (`changeFiles`); the tier reads the wider `files`.
    expect(items.map((item) => (item as { changeFiles?: readonly string[] }).changeFiles).sort()).toEqual([[], ["src/health.ts"]]);
  });

  it("leaves out a closed task, a task that waits on nothing, and a structured document that does not read back", async () => {
    const t = await setup();
    await t.waitingTask("dev-a", ORG, { closed: true });
    await t.waitingTask("dev-a", ORG, { notWaiting: true });
    await t.waitingTask("dev-a", ORG, { structured: "bad" });
    expect((await view(t.deps, "dev-a")).cards).toEqual([]);
  });

  it("reads at most WAITING_ROWS_MAX waiting rows per listing, and says so when it cut", async () => {
    const t = await setup();
    const taskId = await t.waitingTask("dev-a");
    // More rows than a listing reads: forged ones for tasks that do not exist (each is stale and costs one read), around the real one.
    const extra = Array.from({ length: WAITING_ROWS_MAX + 20 }, () => randomUUID());
    for (const id of extra) await t.world.store.put({ item: waitingRowPut({ companyId: ORG, personId: "dev-a", taskId: id, revision: 1, kind: "document", at: "2026-11-15T10:00:00.000Z", nowMs: t.world.clock.now }).item });
    const reads = { tasks: 0 };
    const realGet = t.world.store.get.bind(t.world.store);
    vi.spyOn(t.world.store, "get").mockImplementation(async (key) => { if (key.sk === "META") reads.tasks += 1; return realGet(key); });
    await t.deps.sources.list(cardCaller("dev-a", ORG));
    expect(reads.tasks).toBeLessThanOrEqual(WAITING_ROWS_MAX + 2);
    expect(t.log).toHaveBeenCalledWith(expect.objectContaining({ event: "core_engine.decision_cards_cut", read: WAITING_ROWS_MAX }));
    expect(taskId).toBeDefined();
  });
});

describe("the deployed decision cards: acting", () => {

  it("re-checks live authority at the act: a membership or grant lost after the card was drawn refuses, and nothing is decided", async () => {
    for (const lose of ["membership", "grant", "moved"] as const) {
      const t = await setup();
      const taskId = await t.waitingTask("dev-a");
      const who = cardCaller("dev-a");
      // The card as the person was shown it, drawn while they still had access.
      const item = await itemFor(t, taskId);
      if (lose === "membership") t.memberships.delete("dev-a");
      if (lose === "grant") t.grants.delete("dev-a|payments");
      if (lose === "moved") t.memberships.set("dev-a", { companyId: OTHER, role: "owner" });
      const outcome = await t.deps.performer.approve(who, { card: item.card, item: item.item, requestId: randomUUID() });
      expect(outcome, lose).toEqual({ kind: "refused", reason: "forbidden" });
      expect(t.point.proofs.issue, lose).not.toHaveBeenCalled();
      expect((await t.stored(taskId)).stage, lose).toBe("PLAN_REVIEW");
    }
  });

  it("refuses another person's task (a plain member's reach), and another company's caller", async () => {
    const t = await setup();
    const taskId = await t.waitingTask("dev-a");
    const item = await itemFor(t, taskId);
    // The last: this company's caller (orgId) carrying a principal that names another company.
    for (const who of [cardCaller("dev-m"), cardCaller("dev-x", OTHER), { ...cardCaller("dev-a"), developerId: developerIdOf(principalOf("dev-m")) }, { ...cardCaller("dev-a"), principal: principalOf("dev-a", OTHER) }]) {
      expect(await t.deps.performer.approve(who, { card: item.card, item: item.item, requestId: randomUUID() })).toEqual({ kind: "refused", reason: "forbidden" });
    }
    expect(t.point.proofs.issue).not.toHaveBeenCalled();
    expect((await t.stored(taskId)).stage).toBe("PLAN_REVIEW");
  });

  it("refuses when the point gives no usable proof (a throw, another method, an empty token), with nothing decided and no echo", async () => {
    for (const issue of [() => { throw new Error("secret-ish detail zzq"); }, () => ({ method: "local-session", token: "t" }), () => ({ method: METHOD, token: "" }), () => null as never]) {
      const t = await setup();
      const taskId = await t.waitingTask("dev-a");
      t.point.proofs.issue = vi.fn(issue);
      let thrown: unknown;
      try { await approve(t.deps, taskId, cardCaller("dev-a")); } catch (error) { thrown = error; }
      expect(thrown).toMatchObject({ code: "FORBIDDEN" });
      expect(String((thrown as Error).message)).not.toContain("zzq");
      expect((await t.stored(taskId)).stage).toBe("PLAN_REVIEW");
    }
  });

  it("requests changes on the card, and rejects through the performer, through the same gate, each with its own outcome in the proof", async () => {
    const t = await setup();
    const changed = await t.waitingTask("dev-a");
    const rejected = await t.waitingTask("dev-a");
    const who = cardCaller("dev-a");
    const shownDigest = (await view(t.deps, "dev-a")).digests[cardOf(changed)]!;
    const changes = await call(t.deps, who, "POST", `${decisionCardPath(cardOf(changed))}/request-changes`, { requestId: randomUUID(), shownDigest, reason: "Use the shared client." });
    expect(changes?.statusCode).toBe(200);
    expect((await t.stored(changed)).stage).not.toBe("PLAN_REVIEW");
    // A coding plan's card offers no Reject; the performer's reject still goes through the gate with its own outcome (a design or requirements card's).
    const item = await itemFor(t, rejected);
    expect(await t.deps.performer.reject(who, { card: item.card, item: item.item, requestId: randomUUID(), reason: "wrong_approach" })).toHaveProperty("kind");
    expect(t.point.acts.map((act) => [act.taskId, act.outcome])).toEqual([[changed, "request_changes"], [rejected, "reject"]]);
  });
});

/** The card and item the person was shown for one task (as the route projects them). */
async function itemFor(t: Awaited<ReturnType<typeof setup>>, taskId: string) {
  const items = await t.deps.sources.list(cardCaller("dev-a", ORG));
  const card = projectDecisionCards(items).cards.find((entry) => entry.id === cardOf(taskId));
  const item = items.find((entry) => entry.taskId === taskId);
  if (card === undefined || item === undefined) throw new Error("no card");
  return { card, item };
}

// People entries name a person by the broker's 64-hex developer id, so these tests' people are hex ids.
const hex = (name: string) => createHash("sha256").update(name).digest("hex");
const [PA, PB, PC, PD, PE, PF, PX] = ["dev-a", "dev-b", "dev-c", "dev-d", "dev-e", "dev-f", "dev-x"].map(hex) as [string, string, string, string, string, string, string];
async function hexSetup(options: Parameters<typeof setup>[0] = {}) {
  const t = await setup(options);
  for (const personId of [PA, PB, PC, PD, PE, PF]) { t.memberships.set(personId, { companyId: ORG, role: "member" }); t.grants.set(`${personId}|payments`, "developer"); }
  t.memberships.set(PX, { companyId: OTHER, role: "owner" }); t.grants.set(`${PX}|payments`, "developer");
  return t;
}
// Web task channel C6 (plan 4.1, decision D5): the task's People co-owners decide a core task's documents under the same live rule as the owner moves (live membership, the live proof of the person, the project
// grant, the People revision fenced into the decision); commenters and viewers never decide; no step-up is asked (DEC 254zzz73).
describe("the deployed decision cards: People co-owners (web task channel C6)", () => {
  
  /** A world with the deployed task access over PEOPLE; dev-a owns the task, dev-b co-owns it, dev-c comments, dev-d views, dev-e is not on it. `involved` is the task ids the involved rows would give. */
  async function peopleWorld(entries: Array<[string, "owner" | "commenter" | "viewer" | "denied"]> = [[PA, "owner"], [PB, "owner"], [PC, "commenter"], [PD, "viewer"]]) {
    const involved: string[] = [];
    const t = await hexSetup({ people: true, involved: async () => involved });
    const taskId = await t.waitingTask(PA);
    await t.seedPeople(taskId, entries);
    involved.push(taskId);
    return { ...t, taskId, involved };
  }
  type World = Awaited<ReturnType<typeof peopleWorld>>;
  const listFor = (t: World, personId: string, companyId: string = ORG) => (companyId === ORG ? t.deps : t.otherDeps).sources.list(cardCaller(personId, companyId));
  /** The card and item as the task's own person was shown them (drawn while everything still held). */
  async function shown(t: World) {
    const items = await listFor(t, PA);
    const card = projectDecisionCards(items).cards.find((entry) => entry.id === cardOf(t.taskId));
    const item = items.find((entry) => entry.taskId === t.taskId);
    if (card === undefined || item === undefined) throw new Error("no card");
    return { card, item };
  }
  // ROLES 2c: the card's money follows the task's STARTER (and the person its next step is charged to), whoever else is listed as an owner (DEC 254zzz398). The payer read is faked so the starter and the payer can differ.
  it("shows a card's cost to the member who started the task even when the step is charged to no one or to a co-owner, and to the charged co-owner too, never to another co-owner", async () => {
    const t = await peopleWorld([[PA, "owner"], [PB, "owner"], [PC, "owner"]]);
    await t.world.store.put({ item: { ...await t.world.store.get(taskKey(t.taskId)), runEstimate: { lowUsd: 4.37, highUsd: 12.71 } } as never });
    const revealed = async (personId: string) => (await listFor(t, personId)).find((item) => item.taskId === t.taskId)?.revealMoney;
    // A listing asks the payer through its own request's access (`forRequest`, which shares the live proofs across the listing), so the fake stands in there.
    const access = t.runtime.flow.deps.access;
    const forRequest = access.forRequest!.bind(access);
    const payer = vi.fn();
    const spied = vi.spyOn(access, "forRequest").mockImplementation(() => ({ ...forRequest(), checkStep: payer }));
    payer.mockResolvedValue({ allowed: false });
    expect([await revealed(PA), await revealed(PB), await revealed(PC)]).toEqual([true, false, false]);
    payer.mockResolvedValue({ allowed: true, owner: { personId: PB } });
    expect([await revealed(PA), await revealed(PB), await revealed(PC)]).toEqual([true, true, false]);
    spied.mockRestore();
  });

  it("gives a plan's card the whole range of the task's own estimate (and its time), not only the high end, so it reads like the start box", async () => {
    const t = await peopleWorld([[PA, "owner"]]);
    const costOf = async () => (await listFor(t, PA)).find((item) => item.taskId === t.taskId && item.kind === "approve_plan") as { cost?: unknown } | undefined;
    await t.world.store.put({ item: { ...await t.world.store.get(taskKey(t.taskId)), runEstimate: { lowUsd: 1, highUsd: 3, runLimitUsd: 6, stopAtUsd: 6, basis: "default", samples: 0, minutes: { low: 20, high: 45, basis: "default", samples: 0 } } } as never });
    expect((await costOf())?.cost).toEqual({ lowUsd: 1, highUsd: 3, minutes: { low: 20, high: 45 } });
    // An estimate with nothing but a high end, or an unsound low end, is shown as the one amount it has.
    await t.world.store.put({ item: { ...await t.world.store.get(taskKey(t.taskId)), runEstimate: { lowUsd: 9, highUsd: 3 } } as never });
    expect((await costOf())?.cost).toEqual({ highUsd: 3 });
  });

  const decided = async (t: World) => (await t.stored(t.taskId)).stage !== "PLAN_REVIEW";

  it("lists the card for a co-owner and approves it; the decision is recorded as the co-owner, with the point's proof for the co-owner", async () => {
    const t = await peopleWorld();
    const before = await t.stored(t.taskId);
    await t.world.store.put({ item: { ...await t.world.store.get(taskKey(t.taskId)), runEstimate: { lowUsd: 4.37, highUsd: 12.71 } } as never });
    expect(JSON.stringify(await view(t.deps, PB))).not.toMatch(/12\.71|4\.37|\$/u);
    expect(JSON.stringify(await view(t.deps, PA))).toContain("$12.71");
    expect((await view(t.deps, PB)).cards.map((card) => card.id)).toEqual([cardOf(t.taskId)]);
    const reply = await approve(t.deps, t.taskId, cardCaller(PB));
    expect(reply?.statusCode).toBe(200);
    expect(reply?.body).toMatchObject({ cardId: cardOf(t.taskId), outcome: "approved" });
    const after = await t.stored(t.taskId);
    expect(after.stage).toBe("IMPLEMENT");
    expect(after.decisions.at(-1)).toMatchObject({ decision: "APPROVE", actorId: taskOwnerKey(PB, t.taskId), actorRole: "TASK_OWNER" });
    expect(after.decisions.at(-1)!.actorId).not.toBe(before.ownerId);
    expect(t.point.acts).toEqual([expect.objectContaining({ companyId: ORG, personId: PB, taskId: t.taskId, outcome: "approve" })]);
  });

  it("the task's own person still decides while they are an owner on the list; requests changes and rejects as a co-owner too, each through the same gate", async () => {
    const t = await peopleWorld();
    expect((await approve(t.deps, t.taskId, cardCaller(PA)))?.statusCode).toBe(200);
    expect((await t.stored(t.taskId)).decisions.at(-1)).toMatchObject({ actorId: before0(t) });
    const u = await peopleWorld();
    const shownDigest = (await view(u.deps, PB)).digests[cardOf(u.taskId)]!;
    const changes = await call(u.deps, cardCaller(PB), "POST", `${decisionCardPath(cardOf(u.taskId))}/request-changes`, { requestId: randomUUID(), shownDigest, reason: "Use the shared client." });
    expect(changes?.statusCode).toBe(200);
    expect((await u.stored(u.taskId)).decisions.at(-1)).toMatchObject({ decision: "REQUEST_CHANGES", actorId: taskOwnerKey(PB, u.taskId) });
    const r = await peopleWorld();
    const item = await shown(r);
    expect(await r.deps.performer.reject(cardCaller(PB), { card: item.card, item: item.item, requestId: randomUUID(), reason: "wrong_approach" })).toHaveProperty("kind");
    expect(r.point.acts.map((act) => [act.personId, act.outcome])).toEqual([[PB, "reject"]]);
  });
  const before0 = (t: World) => taskOwnerKey(PA, t.taskId);

  it("refuses a co-owner at once when membership, the grant or the live proof is lost, or their role is cut, and decides nothing", async () => {
    const losses: Array<[string, (t: World) => Promise<void> | void]> = [
      ["membership gone", (t) => { t.memberships.delete(PB); }],
      ["moved to another company", (t) => { t.memberships.set(PB, { companyId: OTHER, role: "owner" }); }],
      ["grant gone", (t) => { t.grants.delete(`${PB}|payments`); }],
      ["proof: no longer eligible", (t) => { t.proof.set(PB, { eligible: false, channelMember: true }); }],
      ["proof: no longer present", (t) => { t.proof.set(PB, { eligible: true, channelMember: false }); }],
      ["proof: unreadable", (t) => { t.proof.delete(PB); }],
      ["role cut to commenter", (t) => t.seedPeople(t.taskId, [[PA, "owner"], [PB, "commenter"]], 4)],
      ["removed (denied)", (t) => t.seedPeople(t.taskId, [[PA, "owner"], [PB, "denied"]], 4)],
      ["no longer on the list", (t) => t.seedPeople(t.taskId, [[PA, "owner"]], 4)],
      ["the list is gone", (t) => { void t.world.store.delete({ key: { pk: `DEVTASK#${t.taskId}`, sk: "PEOPLE" } }); }],
    ];
    for (const [name, lose] of losses) {
      const t = await peopleWorld();
      const item = await shown(t);
      await lose(t);
      expect(await t.deps.performer.approve(cardCaller(PB), { card: item.card, item: item.item, requestId: randomUUID() }), name).toEqual({ kind: "refused", reason: "forbidden" });
      expect(await listFor(t, PB), name).toEqual([]);
      expect(t.point.proofs.issue, name).not.toHaveBeenCalled();
      expect(await decided(t), name).toBe(false);
    }
  });

  it("a co-owner decides with no step-up, while a commenter, a viewer and a person not on the task decide nothing", async () => {
    const t = await peopleWorld();
    for (const who of [PC, PD, PE]) await expect(approve(t.deps, t.taskId, cardCaller(who), who)).rejects.toBeDefined();
    expect(t.point.proofs.issue).not.toHaveBeenCalled();
    expect(await decided(t)).toBe(false);
    expect((await approve(t.deps, t.taskId, cardCaller(PB), PB))?.statusCode).toBe(200);
  });

  it("does not believe a rule that names another actor than the person asking (the engine records one actor under the person's own owner id)", async () => {
    for (const rogue of ["other-person", "legacy"] as const) {
      const t = await peopleWorld();
      const item = await shown(t);
      const access = t.runtime.flow.deps.access;
      const real = access.ownerActing!.bind(access);
      access.ownerActing = async (principal, task) => {
        const acting = await real(principal, task);
        return acting === undefined ? acting : rogue === "other-person" ? { ...acting, actorId: taskOwnerKey(PC, t.taskId) } : { actorId: task.ownerKey };
      };
      expect(await t.deps.performer.approve(cardCaller(PB), { card: item.card, item: item.item, requestId: randomUUID() }), rogue).toEqual({ kind: "refused", reason: "forbidden" });
      expect(t.point.proofs.issue, rogue).not.toHaveBeenCalled();
      expect(await decided(t), rogue).toBe(false);
    }
  });

  it("the workflow subject refuses a decision whose live owner rule throws, whatever the host", async () => {
    const t = await peopleWorld();
    const { createWorkflowDocumentSubject } = await import("../../packages/broker/src/core/decisions/workflow-subject.js");
    const workflow = await t.stored(t.taskId);
    const decide = async (ownerActing: NonNullable<Parameters<typeof createWorkflowDocumentSubject>[0]["ownerActing"]>) => {
      const subject = createWorkflowDocumentSubject({ store: t.world.store, ownerActing });
      const loaded = (await subject.load(ORG, t.taskId))!;
      return await subject.apply(loaded, { requestId: randomUUID(), outcome: "approve", seen: { revision: workflow.revision, artifactDigest: workflow.artifacts.at(-1)!.sha256 } } as never, [principalOf(PB)], new Date(t.world.clock.now).toISOString());
    };
    await expect(decide(async () => { throw new Error("people down zzq"); })).rejects.toMatchObject({ code: "not_the_approver" });
    await expect(decide(async () => undefined)).rejects.toMatchObject({ code: "not_the_approver" });
    // The same rule answering yes decides, as the co-owner, under the authority it names.
    const decided = await decide(async () => ({ actorId: taskOwnerKey(PB, t.taskId), authority: { actorId: taskOwnerKey(PB, t.taskId), ownerIds: [taskOwnerKey(PA, t.taskId), taskOwnerKey(PB, t.taskId)] }, items: [{ kind: "check", key: { pk: `DEVTASK#${t.taskId}`, sk: "PEOPLE" }, condition: { op: "eq", path: ["revision"], value: 3 } }] }));
    expect(decided.extra).toEqual([expect.objectContaining({ kind: "check" })]);
    // Two approvers carrying the same fence leave one fence item, not two (a transaction cannot name one key twice).
    const same: Awaited<ReturnType<NonNullable<Parameters<typeof createWorkflowDocumentSubject>[0]["ownerActing"]>>> = { actorId: taskOwnerKey(PB, t.taskId), authority: { actorId: taskOwnerKey(PB, t.taskId), ownerIds: [taskOwnerKey(PB, t.taskId)] }, items: [{ kind: "check", key: { pk: `DEVTASK#${t.taskId}`, sk: "PEOPLE" }, condition: { op: "eq", path: ["revision"], value: 3 } }] };
    const subject = createWorkflowDocumentSubject({ store: t.world.store, ownerActing: async () => same });
    const loaded = (await subject.load(ORG, t.taskId))!;
    const twice = await subject.apply(loaded, { requestId: randomUUID(), outcome: "approve", seen: { revision: workflow.revision, artifactDigest: workflow.artifacts.at(-1)!.sha256 } } as never, [principalOf(PB), principalOf(PB)], new Date(t.world.clock.now).toISOString());
    expect(twice.extra).toHaveLength(1);
  });

  it("without the host's owner rule only the task's own person decides (Code's rule), and nobody else is let in by the fallback", async () => {
    const t = await hexSetup();
    const taskId = await t.waitingTask(PA);
    const access = t.runtime.flow.deps.access;
    delete access.ownerActing;
    const bare = deployedDecisionCards({ runtime: t.runtime, registry: t.registry, people: t.people, proofs: t.point.proofs, log: t.log });
    const items = await bare.sources.list(cardCaller(PA, ORG));
    expect(items.map((entry) => entry.taskId)).toEqual([taskId]);
    const item = { item: items[0]!, card: projectDecisionCards(items).cards[0]! };
    expect(await bare.performer.approve(cardCaller(PB), { ...item, requestId: randomUUID() })).toEqual({ kind: "refused", reason: "forbidden" });
    expect(t.point.proofs.issue).not.toHaveBeenCalled();
  });

  it("reads the involved ids defensively in the reconcile: a throw, a malformed or foreign id, a repeat and an over-long list never widen or break the scan, and never reach a listing", async () => {
    const own = randomUUID();
    const t = await hexSetup({ people: true, involved: async () => { throw new Error("involved down zzq"); } });
    const mine = await t.waitingTask(PA);
    expect((await t.deps.sources.list(cardCaller(PA, ORG))).map((entry) => entry.taskId)).toEqual([mine]);
    await expect(t.deps.reconcilePerson(cardCaller(PA, ORG))).resolves.toMatchObject({ missing: 0 });
    const foreignTask = await t.waitingTask(PX, OTHER);
    const ids = ["not-a-task-id", "", 7 as never, foreignTask, own, mine, mine, ...Array.from({ length: 300 }, () => randomUUID())];
    const wide = deployedDecisionCards({ runtime: t.runtime, registry: t.registry, people: t.people, proofs: t.point.proofs, log: t.log, involvedTaskIds: async () => ids });
    expect((await wide.sources.list(cardCaller(PA, ORG))).map((entry) => entry.taskId)).toEqual([mine]);
    await expect(wide.reconcilePerson(cardCaller(PA, ORG))).resolves.toMatchObject({ missing: 0, repaired: 0 });
    expect(await t.world.store.get(waitingRowKey({ companyId: ORG, personId: PA, taskId: foreignTask }))).toBeUndefined();
    const store = t.runtime.flow.deps.store;
    const reads = vi.fn(store.get.bind(store));
    const counting = new Proxy(store, { get: (target, property): unknown => { const value: unknown = Reflect.get(target, property); return property === "get" ? reads : typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value; } });
    const counted = { companyId: ORG, flow: { deps: { ...t.runtime.flow.deps, store: counting } } } as unknown as CoreRuntime;
    const bounded = deployedDecisionCards({ runtime: counted, registry: t.registry, people: t.people, proofs: t.point.proofs, log: t.log, involvedTaskIds: async () => ids });
    await bounded.reconcilePerson(cardCaller(PA, ORG));
    // The involved ids are cut to INVOLVED_TASKS_MAX, each one read once (and only a task that is the person's reads more).
    expect(reads.mock.calls.length).toBeLessThanOrEqual(2 * (1 + INVOLVED_TASKS_MAX) + 20);
  });
  it("Keep going on a task paused at its limit: a People co-owner approves it like the task's owner (never past the company's maximum); a commenter, a viewer and a company admin who is not on the list neither approve nor close", async () => {
    const involved: string[] = [];
    const base = await hexSetup({ people: true, involved: async () => involved });
    const t = { ...base, taskId: await base.waitingTask(PA, ORG, { notWaiting: true }) };
    await t.seedPeople(t.taskId, [[PA, "owner"], [PB, "owner"], [PC, "commenter"], [PD, "viewer"]]);
    involved.push(t.taskId);
    t.memberships.set(PE, { companyId: ORG, role: "admin" });
    const listFor = (personId: string) => t.deps.sources.list(cardCaller(personId));
    const row = (await t.world.store.get(taskKey(t.taskId)))!;
    const stop = { limit: "keep_going" as const };
    const workflow = blockWorkflow(row["workflow"], stopWords(stop), "2026-11-15T10:00:00.000Z", { stop });
    await t.world.store.put({ item: { ...row, workflow: JSON.parse(JSON.stringify(workflow)) as JsonValue, taskLimitMicros: 10_000_000 } });
    await t.indexTask(t.runtime.flow.deps, t.taskId);
    const drawn = async (personId: string) => (await listFor(personId)).find((entry) => entry.taskId === t.taskId && entry.kind === "approve_spend");
    // The owner and the co-owner are shown the card; the commenter, the viewer and the admin who is not on the list are not.
    const item = (await drawn(PA))!;
    expect(item).toMatchObject({ kind: "approve_spend", keepGoing: { moreUsd: 5, answerer: "task_owner" } });
    for (const personId of [PC, PD, PE]) expect(await drawn(personId)).toBeUndefined();
    const card = projectDecisionCards([item]).cards[0]!;
    for (const personId of [PC, PD, PE]) {
      expect(await t.deps.performer.approve(cardCaller(personId), { card, item, requestId: randomUUID() })).toMatchObject({ kind: "refused" });
      expect(await t.deps.performer.reject(cardCaller(personId), { card, item, requestId: randomUUID(), reason: "not_needed" } as never)).toMatchObject({ kind: "refused" });
    }
    expect(((await t.world.store.get(taskKey(t.taskId)))!)["taskLimitMicros"]).toBe(10_000_000);
    expect(((await t.world.store.get(taskKey(t.taskId)))!)["closedAt"]).toBeUndefined();
    // The co-owner approves: the limit rises by the card's amount, as it does for the owner.
    const coOwnersItem = (await drawn(PB))!;
    expect(coOwnersItem).toMatchObject({ keepGoing: { moreUsd: 5 } });
    const outcome = await t.deps.performer.approve(cardCaller(PB), { card: projectDecisionCards([coOwnersItem]).cards[0]!, item: coOwnersItem, requestId: randomUUID() });
    expect(outcome).toMatchObject({ kind: "done" });
    expect(((await t.world.store.get(taskKey(t.taskId)))!)["taskLimitMicros"]).toBe(15_000_000);
  });
});

describe("a core task's read by the People list's commenters and viewers (web task channel C6)", () => {
  const TASK_GET = (taskId: string) => ({ method: "GET", path: `/v1/dev/tasks/${taskId}`, headers: {} });
  async function readWorld() {
    const t = await hexSetup({ people: true });
    const taskId = await t.waitingTask(PA);
    await t.seedPeople(taskId, [[PA, "owner"], [PB, "owner"], [PC, "commenter"], [PD, "viewer"]]);
    const companyOf = async (caller: { principal: Principal }) => t.memberships.get(caller.principal.personId);
    const routes = createCoreDevRoutes({ app: t.app, companyOf, wiring: async (runtime) => ({ origin: () => "https://api.example", ...deployedDevWiringParts({ runtime, registry: t.registry, people: t.people, decisionProofs: t.point.proofs }) }) });
    const get = async (personId: string, extra: { scriptToken?: { tokenId: string } } = {}) => routes.route(TASK_GET(taskId), { principal: principalOf(personId), client: "app", ...extra });
    return { ...t, taskId, get, routes };
  }

  it("returns HTTP 404 to a same-company non-reader on a hosted task with People", async () => {
    const t = await readWorld();
    const task = await t.world.store.get(taskKey(t.taskId));
    await t.world.store.put({ item: { ...task!, provider: "rovara-sign-in" } });
    const original = t.check.getMockImplementation()!;
    t.check.mockImplementation(async (task, developerId) => {
      if (developerId === PE) throw agentXError("PROJECT_ACCESS_DENIED", "task access could not be verified");
      return original(task, developerId);
    });
    expect((await t.get(PA))?.statusCode).toBe(200);
    expect((await t.get(PE))?.statusCode).toBe(404);
  });

  it("refuses the reader when membership, the grant or the live proof is lost, or the list has no one left to own the task, at once", async () => {
    const losses: Array<[string, (t: Awaited<ReturnType<typeof readWorld>>) => Promise<void> | void]> = [
      ["membership", (t) => { t.memberships.delete(PC); }],
      ["other company", (t) => { t.memberships.set(PC, { companyId: OTHER, role: "member" }); }],
      ["grant", (t) => { t.grants.delete(`${PC}|payments`); }],
      ["proof ineligible", (t) => { t.proof.set(PC, { eligible: false, channelMember: true }); }],
      ["proof unreadable", (t) => { t.proof.delete(PC); }],
      ["orphaned", (t) => t.seedPeople(t.taskId, [[PA, "denied"], [PC, "commenter"]], 4, true)],
      ["denied", (t) => t.seedPeople(t.taskId, [[PA, "owner"], [PC, "denied"]], 4)],
    ];
    for (const [name, lose] of losses) {
      const t = await readWorld();
      expect((await t.get(PC))?.statusCode, name).toBe(200);
      await lose(t);
      expect((await t.get(PC))?.statusCode, name).not.toBe(200);
    }
  });

  it("answers the approvers point's owner check with the same rule as the owner moves (hostedTaskOwner)", async () => {
    const t = await readWorld();
    const { hostedTaskOwner } = await import("../../packages/broker/src/aws/core-engine-root.js");
    const people = { documentClient: { send: async (command: unknown) => ({ Item: await t.world.store.get((command as GetCommand).input.Key as { pk: string; sk: string }) }) }, tableName: "state", now: () => t.world.clock.now, checkTaskPerson: t.check as never };
    const rule = hostedTaskOwner({ membershipOf: t.people.membershipOf, projectGrant: async (p, project) => (await t.people.projectGrantRole(p, project)) !== undefined, people });
    const task = { taskId: t.taskId, developerId: PA, project: "payments" };
    const asked = (personId: string, companyId: OrgId = ORG) => rule({ companyId, store: t.world.store, principal: principalOf(personId, companyId), task });
    expect(await asked(PA)).toBe(true);
    expect(await asked(PB)).toBe(true);
    expect(await asked(PC)).toBe(false);
    expect(await asked(PD)).toBe(false);
    expect(await asked(PB, OTHER)).toBe(false);
    expect(await asked(PE)).toBe(false);
  });
});

describe("lane L11's wiring parts", () => {
  it("gives the session levels always, the cards only with the point's proof issuer, and how we work only with a code host and the company's settings", async () => {
    const t = await setup();
    const bare = deployedDevWiringParts({ runtime: t.runtime, registry: t.registry, people: t.people });
    expect(bare.members).toBeDefined();
    expect(bare.decisions).toBeUndefined();
    expect(bare.playbook).toBeUndefined();
    const full = deployedDevWiringParts({ runtime: t.runtime, registry: t.registry, people: t.people, decisionProofs: t.point.proofs, codeSettings: fixedCodeSettings() });
    expect(full.decisions).toBeDefined();
    expect(full.playbook).toBeDefined();
    // A registry with no code host registered (the deployed broker's until lane L1b): no how we work, never "no file".
    const noHost = { ...t.registry, names: (point: string) => (point === "code-host" ? [] : t.registry.names(point as never)) } as unknown as AdapterRegistry;
    expect(deployedDevWiringParts({ runtime: t.runtime, registry: noHost, people: t.people, codeSettings: fixedCodeSettings() }).playbook).toBeUndefined();
  });

  it("on the deployed routes: without the issuer the cards answer \"not on the core yet\"; with it the caller's own cards are listed", async () => {
    const t = await setup();
    const taskId = await t.waitingTask("dev-a");
    const companyOf = async (caller: { principal: Principal }) => t.memberships.get(caller.principal.personId);
    const caller = { principal: principalOf("dev-a"), client: "app" };
    const without = createCoreDevRoutes({ app: t.app, companyOf, wiring: async (runtime) => ({ origin: () => "https://api.example", ...deployedDevWiringParts({ runtime, registry: t.registry, people: t.people }) }) });
    const unwired = await without.route({ method: "GET", path: "/v1/app/decisions", headers: {} }, caller);
    expect(unwired?.statusCode).toBe(404);
    expect(JSON.parse(unwired!.body)).toMatchObject({ error: { message: NOT_ON_THE_CORE_YET } });
    const wired = createCoreDevRoutes({ app: t.app, companyOf, wiring: async (runtime) => ({ origin: () => "https://api.example", ...deployedDevWiringParts({ runtime, registry: t.registry, people: t.people, decisionProofs: t.point.proofs }) }) });
    const listed = await wired.route({ method: "GET", path: "/v1/app/decisions", headers: {} }, caller);
    expect(listed?.statusCode).toBe(200);
    expect(DecisionCardsViewSchema.parse(JSON.parse(listed!.body)).cards.map((card) => card.id)).toEqual([cardOf(taskId)]);
  });
});

// Web task channel, involved wiring: the host feeds C5's involved rows to the cards listing, so a co-owner who did not start the task sees its card. The ids are only a source: the live owner rule judges each.
describe("the deployed decision cards fed by the involved rows (the host's own wiring)", () => {
  async function involvedWorld() {
    const t = await hexSetup({ people: true });
    const taskId = await t.waitingTask(PA);
    await t.seedPeople(taskId, [[PA, "owner"], [PB, "owner"], [PC, "commenter"], [PD, "viewer"]]);
    const createdAt = (await t.world.store.get(taskKey(taskId)))!["createdAt"] as string;
    const wired = (runtime: CoreRuntime) => deployedDevWiringParts({ runtime, registry: t.registry, people: t.people, decisionProofs: t.point.proofs }).decisions!;
    const list = async (personId: string, companyId: string = ORG) => (await wired(companyId === ORG ? t.runtime : t.otherRuntime).sources.list(cardCaller(personId, companyId))).map((item) => item.taskId);
    const row = (personId: string, companyId: string = ORG) => ({ companyId, personId, taskId, createdAt });
    return { ...t, taskId, list, row, createdAt, wired };
  }

  it("lists a co-owner's card from the waiting row the transition wrote for them, and not without one; the reconcile finds it through their involved row", async () => {
    const t = await involvedWorld();
    // The People list names PB an owner, so the change that made the task wait wrote PB's row as well as PA's.
    expect(await t.list(PB)).toEqual([t.taskId]);
    expect(await t.list(PA)).toEqual([t.taskId]);
    // A person who is no owner (a commenter) has no row and no card.
    expect(await t.list(PC)).toEqual([]);
    // Without PB's row (a row lost, or a task that waited before the index) the listing shows nothing: it nominates from the index only.
    await t.world.store.delete({ key: waitingRowKey({ companyId: ORG, personId: PB, taskId: t.taskId }) });
    expect(await t.list(PB)).toEqual([]);
    // The reconcile's own scan finds the card (their involved row) and writes the row back.
    await writeInvolvedRow({ store: t.world.store }, t.row(PB));
    const counts = await (t.wired(t.runtime) as Deps).reconcilePerson(cardCaller(PB));
    expect(counts).toMatchObject({ missing: 1, missingCards: 1, repaired: 1 });
    expect(await t.list(PB)).toEqual([t.taskId]);
  });

  it("stops listing it when the co-owner is removed or demoted: the stale row costs one read, is removed, and is not listed", async () => {
    const t = await involvedWorld();
    expect(await t.list(PB)).toEqual([t.taskId]);
    await t.seedPeople(t.taskId, [[PA, "owner"], [PB, "commenter"]], 4);
    expect(await t.list(PB)).toEqual([]);
    expect(await t.world.store.get(waitingRowKey({ companyId: ORG, personId: PB, taskId: t.taskId }))).toBeUndefined();
    expect(await t.list(PA)).toEqual([t.taskId]);
  });

});

it.each(["tracker", "chosen", "none"] as const)("real approve_plan confirms only a suggestion (%s)", async (kind) => {
  const t = await setup();
  const taskId = await t.waitingTask("dev-a");
  const { createFeatureStore } = await import("../../packages/broker/src/core/report/feature-store.js");
  const features = createFeatureStore({ store: t.world.store, companyId: ORG, audit: t.runtime.flow.deps.audit, now: () => t.world.clock.now });
  const feature = await features.create({ name: "Payments" }, { type: "system", id: "test" });
  await features.setTaskFeature({ taskId, project: "payments", featureId: kind === "none" ? null : feature.id, source: kind === "tracker" ? "tracker" : "chosen" }, { type: "person", id: "dev-a" });
  const result = await approve(t.deps, taskId, cardCaller("dev-a"));
  expect(result?.statusCode).toBe(200);
  expect((await t.stored(taskId)).decisions.at(-1)?.decision).toBe("APPROVE");
  expect(await features.taskFeature(taskId)).toMatchObject({ featureId: kind === "none" ? null : feature.id, source: kind === "tracker" ? "confirmed_at_plan" : "chosen" });
});

it("a feature-store failure cannot turn a committed approval into an error", async () => {
  const t = await setup();
  const taskId = await t.waitingTask("dev-a");
  const get = t.world.store.get.bind(t.world.store);
  vi.spyOn(t.world.store, "get").mockImplementation(async (key) => { if (key.sk.startsWith("TASKFEAT#")) throw new Error("private canary"); return get(key); });
  expect((await approve(t.deps, taskId, cardCaller("dev-a")))?.statusCode).toBe(200);
  expect((await t.stored(taskId)).decisions.at(-1)?.decision).toBe("APPROVE");
});

// ---- lead 4 PCF: the feature line on a coding plan's card

describe("the plan card's feature line (lead 4 PCF)", () => {
  async function withFeatures() {
    const t = await setup();
    const { createFeatureStore } = await import("../../packages/broker/src/core/report/feature-store.js");
    const features = (companyId: OrgId = ORG) => createFeatureStore({ store: t.world.store, companyId, audit: (companyId === ORG ? t.runtime : t.otherRuntime).flow.deps.audit, now: () => t.world.clock.now });
    return { ...t, features };
  }
  const planFeature = async (t: Awaited<ReturnType<typeof withFeatures>>, personId: string, taskId: string, companyId: OrgId = ORG) => (await view(companyId === ORG ? t.deps : t.otherDeps, personId, companyId)).cards.find((card) => card.id === cardOf(taskId))?.planFeature;

  it("names the Linear parent the tracker suggested; an admin may also make a feature, a member may not", async () => {
    const t = await withFeatures();
    const parent = await t.features().create({ name: "Checkout v2", trackerLink: { tracker: "linear", id: "PRJ-1", url: "https://linear.app/x/project/1" } }, { type: "system", id: "test" });
    const member = await t.waitingTask("dev-a"), admin = await t.waitingTask("dev-b");
    for (const taskId of [member, admin]) await t.features().setTaskFeature({ taskId, project: "payments", featureId: parent.id, source: "tracker" }, { type: "system", id: "tracker" });
    expect(await planFeature(t, "dev-a", member)).toMatchObject({ line: "Feature: Checkout v2 (from the Linear parent)", feature: { id: parent.id, source: "tracker" }, canChange: true, canCreate: false });
    expect(await planFeature(t, "dev-b", admin)).toMatchObject({ canChange: true, canCreate: true });
  });

  // ROLES 2c: who may replace a feature that was chosen on purpose is the "manager": a company owner or admin, or the project's administrator. The task's own person may file (`mayFile`) but may not replace a deliberate choice.
  it("lets a company admin or the project's administrator who owns the task change a chosen feature, and a plain member owner not", async () => {
    const t = await withFeatures();
    const feature = await t.features().create({ name: "Payments" }, { type: "system", id: "test" });
    const mine = { member: await t.waitingTask("dev-a"), admin: await t.waitingTask("dev-b") };
    for (const taskId of Object.values(mine)) await t.features().setTaskFeature({ taskId, project: "payments", featureId: feature.id, source: "chosen" }, { type: "system", id: "test" });
    expect(await planFeature(t, "dev-a", mine.member)).toMatchObject({ canChange: false });
    expect(await planFeature(t, "dev-b", mine.admin)).toMatchObject({ canChange: true });
    t.grants.set("dev-a|payments", "administrator");
    expect(await planFeature(t, "dev-a", mine.member)).toMatchObject({ canChange: true });
  });

  it("an item whose feature line does not read is left off the card, and the card stays", () => {
    const base = { kind: "approve_plan" as const, subjectId: randomUUID(), project: "payments", title: "t", createdAt: "2026-11-15T10:00:00.000Z", openPath: "/app/tasks/x", contentVersion: "v1", path: "quick" as const, files: [], claims: 0, untestedClaims: 0 };
    const good = { line: "Feature: A (chosen)", feature: null, canChange: true, canCreate: false };
    expect(projectDecisionCards([{ ...base, planFeature: good }]).cards[0]!.planFeature).toEqual(good);
    const bad = projectDecisionCards([{ ...base, planFeature: { ...good, line: "x\u0000y" } }]);
    expect(bad.cards).toHaveLength(1);
    expect(bad.cards[0]!.planFeature).toBeUndefined();
    // only a plan card carries one
    const requirements = projectDecisionCards([{ kind: "approve_requirements", subjectId: randomUUID(), project: "payments", title: "t", createdAt: base.createdAt, openPath: "/app/tasks/x", contentVersion: "v1", claims: 0, planFeature: good } as never]);
    expect(requirements.cards[0]!.planFeature).toBeUndefined();
  });
});

describe("the retired workflow decision wire shape on deployed core", () => {
  it("decides through the real hosted proof and gate, replays, and rejects a stale digest", async () => {
    const { app, deps, waitingTask, stored, world } = await setup();
    const taskId = await waitingTask("dev-a");
    const workflow = await stored(taskId);
    const request = { requestId: randomUUID(), expectedRevision: workflow.revision, artifactDigest: workflow.artifacts.at(-1)!.sha256, decision: "APPROVE" as const, reason: "Ship it" };
    const routes = createCoreDevRoutes({ app, companyOf: async () => ({ companyId: ORG, role: "member" }), wiring: () => ({ origin: () => "https://api.example", workflowDecision: deps.decideWorkflow }) });
    const reply = await routes.route({ method: "POST", path: `/v1/dev/tasks/${taskId}/workflow/decision`, headers: {}, body: JSON.stringify(request) }, { principal: principalOf("dev-a"), client: "cli" });
    expect(reply?.statusCode).toBe(200);
    const audit = world.audit.find((event) => event.action === "decision.approved");
    expect(audit?.actor).toEqual({ type: "person", id: "dev-a" });
    expect(audit?.details?.["via"]).toBe("tool");
    expect(JSON.parse(reply!.body)).toMatchObject({ task: { taskId, workflow: { stage: "IMPLEMENT" } } });
    expect(await stored(taskId)).toMatchObject({ stage: "IMPLEMENT", decisions: [expect.objectContaining({ requestId: request.requestId, decision: "APPROVE" })] });
    const after = await stored(taskId);
    await deps.decideWorkflow(cardCaller("dev-a"), taskId, request);
    expect(await stored(taskId)).toEqual(after);
    await expect(deps.decideWorkflow(cardCaller("dev-a"), taskId, { ...request, requestId: randomUUID(), artifactDigest: "f".repeat(64) })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  describe("a plan that leaves parts of the request out", () => {
    const LEFT = ["Paste the six network checks into the pull request: the pull request text is Rovara's."];
    const requestOf = async (stored: (id: string) => Promise<WorkflowSnapshot>, taskId: string, extra: Record<string, unknown> = {}) => {
      const workflow = await stored(taskId);
      return { requestId: randomUUID(), expectedRevision: workflow.revision, artifactDigest: workflow.artifacts.at(-1)!.sha256, decision: "APPROVE" as const, reason: "Ship it", ...extra };
    };

    it("refuses an approval that does not carry the acceptance, with one plain sentence, and records nothing", async () => {
      const { deps, waitingTask, stored, runtime, registry } = await setup();
      runtime.flow.deps.artifacts = registry.require("object-storage");
      const taskId = await waitingTask("dev-a", ORG, { structured: "ok", notInPlan: LEFT });
      const before = await stored(taskId);
      await expect(deps.decideWorkflow(cardCaller("dev-a"), taskId, await requestOf(stored, taskId))).rejects.toThrow("This plan leaves out part of the request. Open the task in the Rovara web app, tick \"I accept that these parts are left out\", then approve.");
      expect(await stored(taskId)).toEqual(before);
    });

    it("approves it once the acceptance is sent", async () => {
      const { deps, waitingTask, stored, runtime, registry } = await setup();
      runtime.flow.deps.artifacts = registry.require("object-storage");
      const taskId = await waitingTask("dev-a", ORG, { structured: "ok", notInPlan: LEFT });
      await deps.decideWorkflow(cardCaller("dev-a"), taskId, await requestOf(stored, taskId, { acknowledgedNotInPlan: true }));
      expect(await stored(taskId)).toMatchObject({ stage: "IMPLEMENT" });
    });

    it("leaves a plan that covers every ask as it was: approved with no acceptance", async () => {
      const { deps, waitingTask, stored, runtime, registry } = await setup();
      runtime.flow.deps.artifacts = registry.require("object-storage");
      const taskId = await waitingTask("dev-a", ORG, { structured: "ok" });
      await deps.decideWorkflow(cardCaller("dev-a"), taskId, await requestOf(stored, taskId));
      expect(await stored(taskId)).toMatchObject({ stage: "IMPLEMENT" });
    });

    it("lists the left-out parts on the plan's card", async () => {
      const { deps, waitingTask } = await setup();
      const taskId = await waitingTask("dev-a", ORG, { structured: "ok", notInPlan: LEFT });
      const items = await deps.sources.list(cardCaller("dev-a"));
      const card = projectDecisionCards(items).cards.find((entry) => entry.taskId === taskId);
      expect(card?.notInPlan).toEqual(LEFT);
    });

    it("never takes a surface's own word for what the plan leaves out: the stored plan decides", async () => {
      const { deps, waitingTask, stored, runtime, registry } = await setup();
      runtime.flow.deps.artifacts = registry.require("object-storage");
      const taskId = await waitingTask("dev-a", ORG, { structured: "ok", notInPlan: LEFT });
      await expect(deps.decideWorkflow(cardCaller("dev-a"), taskId, await requestOf(stored, taskId, { acknowledgedNotInPlan: undefined }))).rejects.toThrow("left out");
    });

    it("refuses a forged empty list sent by a surface: the stored plan's list still asks for the acceptance, and nothing is recorded", async () => {
      const { deps, waitingTask, stored, runtime, registry } = await setup();
      runtime.flow.deps.artifacts = registry.require("object-storage");
      const taskId = await waitingTask("dev-a", ORG, { structured: "ok", notInPlan: LEFT });
      const before = await stored(taskId);
      await expect(deps.decideWorkflow(cardCaller("dev-a"), taskId, await requestOf(stored, taskId, { notInPlan: [] }))).rejects.toThrow("This plan leaves out part of the request.");
      expect(await stored(taskId)).toEqual(before);
    });

    it("never lets an approval bound to an older plan version approve the newer one that leaves parts out", async () => {
      const { deps, waitingTask, stored, runtime, registry, world } = await setup();
      runtime.flow.deps.artifacts = registry.require("object-storage");
      // Version 1 covered every ask; version 2 (now waiting) leaves a part out.
      const taskId = await waitingTask("dev-a", ORG, { structured: "ok" });
      const v1 = (await stored(taskId)).artifacts.at(-1)!;
      const text = canonicalPlanJson(planDocument({ notInPlan: LEFT }));
      const objectKey = v1.objectKey.replace("plan-v1", "plan-v2");
      await registry.require("object-storage").put(objectKey, new TextEncoder().encode(text), { contentType: "text/markdown", metadata: {}, retention: "evidence-std" });
      const v2 = { ...v1, id: "plan-v2", version: 2, sha256: createHash("sha256").update(text).digest("hex"), objectKey, createdAt: "2026-11-15T10:00:30.000Z" };
      const row = (await world.store.get(taskKey(taskId)))!;
      const workflow = await stored(taskId);
      await world.store.put({ item: { ...row, workflow: JSON.parse(JSON.stringify({ ...workflow, artifacts: [...workflow.artifacts, v2] })) as JsonValue } });
      const before = await stored(taskId);
      // Naming version 1's digest (as a stale page would, with or without its acceptance) is out of date; the new version still needs its own acceptance.
      for (const extra of [{}, { acknowledgedNotInPlan: true }]) {
        await expect(deps.decideWorkflow(cardCaller("dev-a"), taskId, { ...await requestOf(stored, taskId, extra), artifactDigest: v1.sha256 })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
      }
      await expect(deps.decideWorkflow(cardCaller("dev-a"), taskId, await requestOf(stored, taskId))).rejects.toThrow("This plan leaves out part of the request.");
      expect(await stored(taskId)).toEqual(before);
      await deps.decideWorkflow(cardCaller("dev-a"), taskId, await requestOf(stored, taskId, { acknowledgedNotInPlan: true }));
      expect(await stored(taskId)).toMatchObject({ stage: "IMPLEMENT" });
    });
  });

  it("keeps live owner, membership, grant and company checks before issuing a proof", async () => {
    const { deps, waitingTask, stored, point, grants, memberships } = await setup();
    const taskId = await waitingTask("dev-a");
    const workflow = await stored(taskId);
    const request = { requestId: randomUUID(), expectedRevision: workflow.revision, artifactDigest: workflow.artifacts.at(-1)!.sha256, decision: "REQUEST_CHANGES" as const, reason: "Add tests" };
    for (const caller of [cardCaller("dev-m"), cardCaller("dev-x", OTHER)]) await expect(deps.decideWorkflow(caller, taskId, request)).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
    grants.delete("dev-a|payments");
    await expect(deps.decideWorkflow(cardCaller("dev-a"), taskId, request)).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
    grants.set("dev-a|payments", "developer");
    memberships.delete("dev-a");
    await expect(deps.decideWorkflow(cardCaller("dev-a"), taskId, request)).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
    expect(point.acts).toHaveLength(0);
    expect(await stored(taskId)).toEqual(workflow);
  });
});


describe("hosted tool approval owner ruling DEC 254zzz334", () => {
  it.each(["approve", "reject"] as const)("keeps the strong-method refusal for %s", async (outcome) => {
    const t = await setup({ permissive: true });
    const taskId = await t.waitingTask("dev-a");
    const before = await t.stored(taskId);
    await t.world.store.put({ item: { ...await t.world.store.get(taskKey(taskId)), runEstimate: { highUsd: 1_000 } } as never });
    vi.spyOn(t.registry.require("approvers"), "requirement").mockResolvedValue({ methods: [METHOD], minApprovers: 1, selfApprovalAllowed: true, strongMethods: ["code-host-comment"], rejectMethods: ["code-host-comment"] });
    await expect(t.deps.decideWorkflow(cardCaller("dev-a"), taskId, { requestId: randomUUID(), expectedRevision: before.revision, artifactDigest: before.artifacts.at(-1)!.sha256, decision: outcome === "approve" ? "APPROVE" : "REJECT", reason: "Owner answer" })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    expect(await t.stored(taskId)).toEqual(before);
    expect(t.world.audit.filter((event) => event.action.startsWith("decision."))).toEqual([]);
  });

  it.each(["spent", "unknown-spend", "unknown-cap", "unreadable"] as const)("enforces the task run limit on tool and page approvals: %s", async (state) => {
    const t = await setup();
    const taskId = await t.waitingTask("dev-a");
    const before = await t.stored(taskId);
    t.runtime.flow.deps.taskCapUsd = async () => state === "unknown-cap" ? undefined : 10;
    t.runtime.flow.deps.taskSpendUsd = async () => { if (state === "unreadable") throw new Error("unreadable"); return state === "unknown-spend" ? undefined : 10; };
    await expect(t.deps.decideWorkflow(cardCaller("dev-a"), taskId, { requestId: randomUUID(), expectedRevision: before.revision, artifactDigest: before.artifacts.at(-1)!.sha256, decision: "APPROVE", reason: "Ship it", acknowledgedRunLimitUsd: 100_000 })).rejects.toThrow(state === "spent" ? "used its run limit" : spendUnreadableWords());
    const items = await t.deps.sources.list(cardCaller("dev-a"));
    const item = items.find((entry) => entry.taskId === taskId)!;
    const card = projectDecisionCards(items).cards.find((entry) => entry.id === cardOf(taskId))!;
    expect(await t.deps.performer.approve(cardCaller("dev-a"), { item, card, requestId: randomUUID() })).toMatchObject({ kind: "refused" });
    expect(await t.stored(taskId)).toEqual(before);
    expect(t.world.audit.filter((event) => event.action.startsWith("decision."))).toEqual([]);
  });

  it("approves below the task limit and replays after the limit is reached without another decision", async () => {
    const t = await setup();
    const taskId = await t.waitingTask("dev-a");
    const before = await t.stored(taskId);
    let spent = 9;
    t.runtime.flow.deps.taskCapUsd = async () => 10;
    t.runtime.flow.deps.taskSpendUsd = async () => spent;
    const request = { requestId: randomUUID(), expectedRevision: before.revision, artifactDigest: before.artifacts.at(-1)!.sha256, decision: "APPROVE" as const, reason: "Ship it" };
    await t.deps.decideWorkflow(cardCaller("dev-a"), taskId, request);
    const after = await t.stored(taskId);
    expect(after.stage).toBe("IMPLEMENT");
    spent = 10;
    await t.deps.decideWorkflow(cardCaller("dev-a"), taskId, request);
    expect(await t.stored(taskId)).toEqual(after);
    expect(t.world.audit.filter((event) => event.action === "decision.approved")).toHaveLength(1);
  });
});

it("lets a hosted tool token with decisions:decide approve as its person, and refuses a token missing that scope", async () => {
  const { MAYA, TOOL_CLIENT, clientBearer, createDeveloperTaskBroker } = await import("../support/developer-task-broker.js");
  const { coreTaskEntryFrom } = await import("../../packages/broker/src/aws/engine-boundary.js");
  const { coreTaskMarkKey } = await import("../../packages/broker/src/core-host/core-task-mark.js");
  const t = await setup();
  t.memberships.set(MAYA.developerId, { companyId: ORG, role: "member" });
  t.grants.set(`${MAYA.developerId}|payments`, "developer");
  const taskId = await t.waitingTask(MAYA.developerId);
  const before = await t.stored(taskId);
  const routes = createCoreDevRoutes({ app: t.app, companyOf: async (caller) => t.memberships.get(caller.principal.personId), wiring: () => ({ origin: () => "https://api.example", workflowDecision: t.deps.decideWorkflow }) });
  const coreTasks = coreTaskEntryFrom(routes, async (caller) => ({ principal: principalOf(caller.developerId), client: caller.clientId }));
  const broker = await createDeveloperTaskBroker({ register: false, developerExtra: { coreTasks } });
  for (const key of [taskKey(taskId), coreTaskMarkKey(taskId)]) broker.db.set({ ...await t.world.store.get(key), ...key });
  const request = { requestId: randomUUID(), expectedRevision: before.revision, artifactDigest: before.artifacts.at(-1)!.sha256, decision: "APPROVE", reason: "Ship it" };
  const path = `/v1/dev/tasks/${taskId}/workflow/decision`;
  const denied = await broker.client("tool", MAYA, "POST", path, request);
  expect(denied.status).toBe(403);
  expect(await t.stored(taskId)).toEqual(before);
  expect(t.point.acts).toHaveLength(0);
  broker.db.set({ ...broker.db.get("SIGNIN_CLIENTS", "CLIENT#tool-app")!, scopes: ["tasks:read", "tasks:act", "decisions:decide"] });
  const response = await broker.handler({ version: "2.0", rawPath: path, rawQueryString: "", headers: { authorization: await clientBearer(MAYA, { ...TOOL_CLIENT, scope: "decisions:decide" }, `${TOOL_CLIENT.clientId}-${MAYA.sessionId}`) }, body: JSON.stringify(request), requestContext: { requestId: randomUUID(), http: { method: "POST" } } });
  expect(response.statusCode).toBe(200);
  expect(await t.stored(taskId)).toMatchObject({ stage: "IMPLEMENT", decisions: [expect.objectContaining({ actorId: taskOwnerKey(MAYA.developerId, taskId), decision: "APPROVE" })] });
  const audit = t.world.audit.find((event) => event.action === "decision.approved");
  expect(audit?.actor).toEqual({ type: "person", id: MAYA.developerId });
  expect(audit?.details?.["via"]).toBe("tool");
  const after = await t.stored(taskId);
  const replay = await broker.handler({ version: "2.0", rawPath: path, rawQueryString: "", headers: { authorization: await clientBearer(MAYA, { ...TOOL_CLIENT, scope: "decisions:decide" }, `${TOOL_CLIENT.clientId}-${MAYA.sessionId}`) }, body: JSON.stringify(request), requestContext: { requestId: randomUUID(), http: { method: "POST" } } });
  expect(replay.statusCode).toBe(200);
  expect(await t.stored(taskId)).toEqual(after);
  expect(t.world.audit.filter((event) => event.action === "decision.approved")).toHaveLength(1);
});

describe("the deployed decision cards: what Get ready still needs (setup asks)", () => {
  const RUN = "22222222-2222-4222-8222-222222222222";
  const NEXT_RUN = "33333333-3333-4333-8333-333333333333";
  async function askWorld() {
    const t = await setup();
    t.memberships.set("dev-o", { companyId: ORG, role: "owner" });
    t.grants.set("dev-o|payments", "developer");
    // A project administrator who is only a member of the company, and a plain member with no grant on the project.
    t.memberships.set("dev-m", { companyId: ORG, role: "member" });
    t.grants.set("dev-m|payments", "administrator");
    t.memberships.set("dev-n", { companyId: ORG, role: "member" });
    const seedRun = async (companyId: OrgId, project: string, asks: unknown[], taskId = RUN, repo = "api") => {
      await t.world.store.put({ item: { ...setupAgentKey(companyId, project), entityType: "SETUP_AGENT", orgId: companyId, project, taskId } });
      await t.world.store.put({ item: {
        ...environmentRepoRowKey({ orgId: companyId, project, taskId }, repo), entityType: "ENV_SESSION_REPO", orgId: companyId, project, taskId,
        row: { repo, commit: "a".repeat(40), startedFrom: "scan", outcome: "needs_you", install: [], checks: [], verified: false, asks, aiCents: 0, notes: [], at: "2026-11-30T10:00:00.000Z" } as unknown as JsonValue,
      } });
    };
    return { ...t, seedRun };
  }
  const askCards = async (deps: Deps, personId: string, companyId: OrgId = ORG, query = "also=setup_ask") => DecisionCardsViewSchema.parse(
    (await routeDecisionCards(deps, cardCaller(personId, companyId), { method: "GET", pathname: "/v1/app/decisions", searchParams: new URLSearchParams(query), body: {} }))?.body,
  ).cards.filter((card) => card.kind === "setup_ask");

  it("draws one card per need of the current run, for a company owner or admin and for the project's administrator, and opens the Environment tab", async () => {
    const t = await askWorld();
    await t.seedRun(ORG, "payments", [{ kind: "token", name: "NPM_TOKEN" }, { kind: "version" }, { kind: "token", name: "NPM_TOKEN" }, { kind: "address", host: "registry.example.com" }]);
    for (const person of ["dev-o", "dev-b", "dev-m"]) {
      const cards = await askCards(t.deps, person);
      expect(cards.map((card) => card.title).sort(), person).toEqual(["api needs a package token", "api needs a tool version"]);
      const token = cards.find((card) => card.title.includes("token"))!;
      expect(token).toMatchObject({ kind: "setup_ask", project: "payments", taskId: RUN, status: "pending", risk: "low" });
      expect(token.actions).toEqual([{ kind: "open", label: "Open the environment", href: "/app/projects/payments?tab=environment", method: "GET" }]);
      expect(token.evidence.map((chip) => chip.value)).toContain("NPM_TOKEN");
      // The address is the website card's (`setup_host`), never a second card for the same thing.
      expect(JSON.stringify(cards)).not.toContain("registry.example.com");
    }
  });

  it("shows nothing to a member who may not answer it, to a non-member, or to a client that did not say it reads the kind", async () => {
    const t = await askWorld();
    await t.seedRun(ORG, "payments", [{ kind: "secret", name: "STRIPE_TEST_KEY" }]);
    for (const person of ["dev-a", "dev-n", "nobody"]) expect(await askCards(t.deps, person), person).toEqual([]);
    for (const person of ["dev-o", "dev-b", "dev-m"]) expect(await askCards(t.deps, person, ORG, ""), person).toEqual([]);
    expect((await view(t.deps, "dev-b")).cards.filter((card) => card.kind === "setup_ask")).toEqual([]);
  });

  it("does the setup-ask lookup only for a listing that wants the kind", async () => {
    const t = await askWorld();
    await t.seedRun(ORG, "payments", [{ kind: "secret", name: "STRIPE_TEST_KEY" }]);
    const query = vi.spyOn(t.world.store, "query");
    const catalogReads = () => query.mock.calls.filter(([input]) => (input as { sk?: { prefix?: string } }).sk?.prefix === "PROJECT#").length;
    const caller = cardCaller("dev-b", ORG);
    expect((await t.deps.sources.list(caller, new Set())).filter((item) => item.kind === "setup_ask")).toEqual([]);
    expect((await t.deps.sources.list(caller, new Set(["other"]))).filter((item) => item.kind === "setup_ask")).toEqual([]);
    expect(catalogReads()).toBe(0);
    expect((await t.deps.sources.list(caller, new Set(["setup_ask"]))).filter((item) => item.kind === "setup_ask")).toHaveLength(1);
    expect(catalogReads()).toBe(1);
    expect((await t.deps.sources.list(caller)).filter((item) => item.kind === "setup_ask")).toHaveLength(1);
    expect(catalogReads()).toBe(2);
  });

  it("goes when the run moves on: a newer run's rows replace the older run's asks, and a run with no ask leaves no card", async () => {
    const t = await askWorld();
    await t.seedRun(ORG, "payments", [{ kind: "choice" }]);
    expect(await askCards(t.deps, "dev-b")).toHaveLength(1);
    await t.seedRun(ORG, "payments", [], NEXT_RUN);
    expect(await askCards(t.deps, "dev-b")).toEqual([]);
  });

  it("lists nothing for an archived project, never reads another company's rows, and never puts a value-shaped name on a card", async () => {
    const t = await askWorld();
    await t.seedRun(ORG, "payments", [{ kind: "secret", name: "AKIAIOSFODNN7EXAMPLE" }]);
    const cards = await askCards(t.deps, "dev-b");
    expect(cards).toHaveLength(1);
    expect(JSON.stringify(cards)).not.toContain("AKIAIOSFODNN7EXAMPLE");
    await t.world.store.put({ item: { ...projectMetaKey(ORG, "payments"), entityType: "PROJECT_META", companyId: ORG, project: "payments", status: "archived" } });
    expect(await askCards(t.deps, "dev-b")).toEqual([]);
    await t.seedRun(OTHER, "payments", [{ kind: "token", name: "THEIRS_TOKEN" }]);
    expect(await askCards(t.deps, "dev-b")).toEqual([]);
    const theirs = await askCards(t.otherDeps, "dev-x", OTHER);
    expect(theirs).toHaveLength(1);
    expect(JSON.stringify(theirs)).toContain("THEIRS_TOKEN");
  });

  it("gives the same card the same id on the next run, so a person's place on Home does not move", async () => {
    const t = await askWorld();
    await t.seedRun(ORG, "payments", [{ kind: "token", name: "NPM_TOKEN" }]);
    const first = (await askCards(t.deps, "dev-b"))[0]!;
    await t.seedRun(ORG, "payments", [{ kind: "token", name: "NPM_TOKEN" }], NEXT_RUN);
    const second = (await askCards(t.deps, "dev-b"))[0]!;
    expect(second.id).toBe(first.id);
    expect(second.taskId).toBe(NEXT_RUN);
  });
});

describe("the card Keep going? (owner decision 2026-12-06)", () => {
  const NOW_ISO = "2026-11-15T10:00:00.000Z";
  /** A task of this person that stopped at its limit: blocked with the keep-going stop's own words, with its limit (and what earlier answers added) on the task. */
  async function stoppedWorld(options: { limitMicros?: number; addedMicros?: number; stop?: "keep_going" | "planning" } = {}) {
    const t = await setup();
    const taskId = await t.waitingTask("dev-a", ORG, { notWaiting: true });
    const row = (await t.world.store.get(taskKey(taskId)))!;
    const stop = { limit: options.stop ?? "keep_going" as const };
    const workflow = blockWorkflow(row["workflow"], stopWords(stop), NOW_ISO, { stop });
    await t.world.store.put({ item: { ...row, workflow: JSON.parse(JSON.stringify(workflow)) as JsonValue, taskLimitMicros: options.limitMicros ?? 10_000_000, ...(options.addedMicros === undefined ? {} : { keepGoingAddedMicros: options.addedMicros }) } });
    await t.indexTask(t.runtime.flow.deps, taskId);
    const keepGoing = async (personId = "dev-a") => (await t.deps.sources.list(cardCaller(personId))).find((entry) => entry.taskId === taskId && entry.kind === "approve_spend" && "keepGoing" in entry && entry.keepGoing !== undefined);
    return { ...t, taskId, keepGoing };
  }
  const taskRow = async (t: { world: { store: { get: (key: { pk: string; sk: string }) => Promise<Record<string, unknown> | undefined> } } }, taskId: string) => (await t.world.store.get(taskKey(taskId)))!;

  it("lists the card to the task's own person with the amount Approve adds (half the ceiling, at least $5), and to no one else", async () => {
    const t = await stoppedWorld();
    const item = (await t.keepGoing())!;
    expect(item).toMatchObject({ kind: "approve_spend", amountUsd: 5, keepGoing: { moreUsd: 5 }, taskId: t.taskId, subjectId: t.taskId });
    expect((item as { keepGoing: object }).keepGoing).not.toHaveProperty("needsAdmin");
    const card = projectDecisionCards([item]).cards[0]!;
    expect(card.question).toBe("Keep going? This task reached its limit. Add $5.00 more?");
    expect(card.actions.map((action) => [action.kind, action.label])).toEqual(expect.arrayContaining([["approve", "Keep going"], ["reject", "Close task"]]));
    // Another person of the company, and another company's person, are not listed it.
    expect(await t.keepGoing("dev-b")).toBeUndefined();
    expect((await t.otherDeps.sources.list(cardCaller("dev-x", OTHER))).filter((entry) => entry.taskId === t.taskId)).toEqual([]);
  });

  it("a member who may not see money gets the question with no dollars anywhere on the card", async () => {
    const t = await stoppedWorld();
    const item = (await t.keepGoing())!;
    const card = projectDecisionCards([{ ...item, revealMoney: false }]).cards[0]!;
    expect(card.question).toBe("Keep going? This task reached its limit.");
    expect(JSON.stringify(card)).not.toMatch(/\$\d/u);
  });

  it("C-STOP (G1206-269): the one-subject read of a press gives the pressed task's card alone, and nothing for another subject (the route then reads the whole list)", async () => {
    const t = await stoppedWorld();
    const who = cardCaller("dev-a");
    const alone = await t.deps.sources.list(who, undefined, { subjectId: t.taskId });
    expect(alone.map((entry) => [entry.kind, entry.taskId])).toEqual([["approve_spend", t.taskId]]);
    expect(await t.deps.sources.list(who, undefined, { subjectId: randomUUID() })).toEqual([]);
    // A subject that is no task (a setup ask) is not narrowed: the whole list answers.
    expect((await t.deps.sources.list(who, undefined, { subjectId: "ask-1" })).some((entry) => entry.taskId === t.taskId)).toBe(true);
  });

  it("a task stopped before the one ceiling (the planning stop) is answered by the same card", async () => {
    const t = await stoppedWorld({ stop: "planning" });
    expect(await t.keepGoing()).toMatchObject({ kind: "approve_spend", keepGoing: { moreUsd: 5 } });
  });

  it("a task that is not waiting on the stop has no card; one whose per-task maximum leaves no room has a card that says so plainly and offers only Close (D4: nobody goes past the maximum)", async () => {
    const stopped = await stoppedWorld();
    const row = await taskRow(stopped, stopped.taskId);
    await stopped.world.store.put({ item: { ...row, closedAt: NOW_ISO } as never });
    expect(await stopped.keepGoing()).toBeUndefined();
    const capped = await stoppedWorld({ limitMicros: 1_000_000_000 });
    const none = (await capped.keepGoing())!;
    expect(none).toMatchObject({ kind: "approve_spend", keepGoing: { moreUsd: 0, noRoom: true, answerer: "task_owner" } });
    const card = projectDecisionCards([none]).cards[0]!;
    expect(card.question).toBe("This task is at the company's limit for one task.");
    expect(card.actions.map((action) => action.kind)).not.toContain("approve");
    expect(card.actions.map((action) => action.kind)).toContain("reject");
    expect(card.keepGoing).toMatchObject({ moreUsd: 0, noRoom: true });
    // No approve route for it, and a forced answer is refused: nothing is raised.
    expect(await capped.deps.performer.approve(cardCaller("dev-a"), { card, item: none, requestId: randomUUID() })).toMatchObject({ kind: "refused" });
    expect((await taskRow(capped, capped.taskId))["taskLimitMicros"]).toBe(1_000_000_000);
  });

  it("D4: past twice the ceiling the task's owner still answers: the card carries the figures as fields and no admin line, and the answer adds the amount", async () => {
    const t = await stoppedWorld({ limitMicros: 20_000_000, addedMicros: 10_000_000 });
    const item = (await t.keepGoing())!;
    expect(item).toMatchObject({ keepGoing: { moreUsd: 5, limitUsd: 20, answerer: "task_owner" } });
    expect((item as { keepGoing: object }).keepGoing).not.toHaveProperty("needsAdmin");
    const card = projectDecisionCards([item]).cards[0]!;
    expect(card.actions.map((action) => action.kind)).toContain("approve");
    // The figures ride on the card for a person who may see money; the chips are plain facts (no "check this" state), and the words name the company's maximum.
    expect(card.keepGoing).toEqual({ moreUsd: 5, limitUsd: 20, answerer: "task_owner", ...(card.keepGoing?.companyMaxUsd === undefined ? {} : { companyMaxUsd: card.keepGoing.companyMaxUsd }) });
    expect(card.evidence.map((chip) => chip.state)).not.toContain("warning");
    expect(card.recommended.why).toMatch(/^The task is paused until a person decides\. Your company's maximum per task still applies/u);
    expect(JSON.stringify(card)).not.toMatch(/install/iu);
    // A member's copy has no figure and no fields.
    expect(projectDecisionCards([{ ...item, revealMoney: false }]).cards[0]!.keepGoing).toBeUndefined();
    expect(await t.deps.performer.approve(cardCaller("dev-a"), { card, item, requestId: randomUUID() })).toMatchObject({ kind: "done" });
    expect((await taskRow(t, t.taskId))["taskLimitMicros"]).toBe(25_000_000);
  });

  it("Keep going adds the amount, runs the step again, and acts once for the same stop", async () => {
    const t = await stoppedWorld();
    const item = (await t.keepGoing())!;
    const card = projectDecisionCards([item]).cards[0]!;
    const who = cardCaller("dev-a");
    const outcome = await t.deps.performer.approve(who, { card, item, requestId: randomUUID() });
    expect(outcome).toMatchObject({ kind: "done" });
    const after = await taskRow(t, t.taskId);
    expect(after["taskLimitMicros"]).toBe(15_000_000);
    expect(after["keepGoingAddedMicros"]).toBe(5_000_000);
    expect((after["workflow"] as WorkflowSnapshot).state).not.toBe("BLOCKED");
    // The same card pressed again: the stop is gone, so it is stale and the limit stays.
    expect(await t.deps.performer.approve(who, { card, item, requestId: randomUUID() })).toEqual({ kind: "refused", reason: "stale" });
    expect((await taskRow(t, t.taskId))["taskLimitMicros"]).toBe(15_000_000);
  });

  describe("a company owner or admin who does not own the task (D4: the card is the task's owner's alone, admin included)", () => {
    it("is not listed the card, may not answer it and may not close the task; nothing is raised", async () => {
      const t = await stoppedWorld({ limitMicros: 20_000_000, addedMicros: 10_000_000 });
      // dev-b is a company admin (see `setup`): D4 has no admin path, so the admin sees no card for another person's task.
      expect(await t.keepGoing("dev-b")).toBeUndefined();
      const item = (await t.keepGoing("dev-a"))!;
      const card = projectDecisionCards([item]).cards[0]!;
      expect(await t.deps.performer.approve(cardCaller("dev-b"), { card, item, requestId: randomUUID() })).toEqual({ kind: "refused", reason: "forbidden" });
      expect(await t.deps.performer.reject(cardCaller("dev-b"), { card, item, requestId: randomUUID(), reason: "not_needed" } as never)).toEqual({ kind: "refused", reason: "forbidden" });
      expect((await taskRow(t, t.taskId))["taskLimitMicros"]).toBe(20_000_000);
      expect((await taskRow(t, t.taskId))["closedAt"]).toBeUndefined();
    });

    it("a plain member, and another company's owner, are neither listed the card nor allowed to answer it", async () => {
      const t = await stoppedWorld({ limitMicros: 20_000_000, addedMicros: 10_000_000 });
      t.memberships.set("dev-m", { companyId: ORG, role: "member" });
      t.grants.set("dev-m|payments", "developer");
      expect(await t.keepGoing("dev-m")).toBeUndefined();
      const item = (await t.keepGoing("dev-a"))!;
      const card = projectDecisionCards([item]).cards[0]!;
      expect(await t.deps.performer.approve(cardCaller("dev-m"), { card, item, requestId: randomUUID() })).toEqual({ kind: "refused", reason: "forbidden" });
      expect((await t.otherDeps.sources.list(cardCaller("dev-x", OTHER))).filter((entry) => entry.taskId === t.taskId)).toEqual([]);
      expect(await t.otherDeps.performer.approve(cardCaller("dev-x", OTHER), { card, item, requestId: randomUUID() })).toEqual({ kind: "refused", reason: "forbidden" });
      expect((await taskRow(t, t.taskId))["taskLimitMicros"]).toBe(20_000_000);
    });
  });

  it("Close task ends the task and raises nothing", async () => {
    const t = await stoppedWorld();
    const item = (await t.keepGoing())!;
    const card = projectDecisionCards([item]).cards[0]!;
    const outcome = await t.deps.performer.reject(cardCaller("dev-a"), { card, item, requestId: randomUUID(), reason: "not_needed" } as never);
    expect(outcome).toMatchObject({ kind: "done" });
    const after = await taskRow(t, t.taskId);
    expect(after["closedAt"]).toBeDefined();
    expect(after["taskLimitMicros"]).toBe(10_000_000);
  });

  it("only someone who may decide the task acts: another member, a lost grant and another company are refused, and nothing is raised", async () => {
    const t = await stoppedWorld();
    const item = (await t.keepGoing())!;
    const card = projectDecisionCards([item]).cards[0]!;
    expect(await t.deps.performer.approve(cardCaller("dev-b"), { card, item, requestId: randomUUID() })).toEqual({ kind: "refused", reason: "forbidden" });
    t.grants.delete("dev-a|payments");
    expect(await t.deps.performer.approve(cardCaller("dev-a"), { card, item, requestId: randomUUID() })).toEqual({ kind: "refused", reason: "forbidden" });
    expect(await t.otherDeps.performer.approve(cardCaller("dev-x", OTHER), { card, item, requestId: randomUUID() })).toEqual({ kind: "refused", reason: "forbidden" });
    expect((await taskRow(t, t.taskId))["taskLimitMicros"]).toBe(10_000_000);
  });
});

describe("a plan above $25 says so on its card (owner decision 2026-12-03)", () => {
  async function planWorld(highUsd: number) {
    const t = await setup();
    const taskId = await t.waitingTask("dev-a");
    await t.world.store.put({ item: { ...(await t.world.store.get(taskKey(taskId)))!, runEstimate: { lowUsd: 1, highUsd, runLimitUsd: highUsd * 2, stopAtUsd: highUsd * 2, basis: "default", samples: 0 } } });
    const plan = async (personId = "dev-a") => (await t.deps.sources.list(cardCaller(personId))).find((entry) => entry.taskId === taskId && entry.kind === "approve_plan") as { needsAdmin?: { viewerMay: boolean } } | undefined;
    return { ...t, taskId, plan };
  }

  it("at $25 or below the card is as before; above it the card names who approves, and for a plain member carries no Approve", async () => {
    const low = await planWorld(25);
    expect((await low.plan())!.needsAdmin).toBeUndefined();
    const high = await planWorld(25.5);
    const item = (await high.plan())!;
    expect(item.needsAdmin).toEqual({ viewerMay: false });
    const card = projectDecisionCards([item as never]).cards[0]!;
    expect(JSON.stringify(card)).toContain("A company owner or admin");
    expect(card.actions.map((action) => action.kind)).not.toContain("approve");
    // The card JSON the web app receives carries it too, so a viewer who may not approve looks different from one who may before the server refuses.
    expect(card.needsAdmin).toEqual({ viewerMay: false });
    expect(DecisionCardSchema.safeParse(card).success).toBe(true);
    const mayView = await planWorld(25.5);
    mayView.memberships.set("dev-a", { companyId: ORG, role: "admin" });
    expect(projectDecisionCards([(await mayView.plan())! as never]).cards[0]!.needsAdmin).toEqual({ viewerMay: true });
    expect(projectDecisionCards([(await low.plan())! as never]).cards[0]).not.toHaveProperty("needsAdmin");
  });

  it("through the deployed gate: a plain member is refused in words and nothing is decided; a company admin approves", async () => {
    const t = await planWorld(40);
    const who = cardCaller("dev-a");
    // The card has no Approve for them; a call made anyway (an old page, a hand-made request) is refused by the decision itself.
    const item = (await t.plan())! as never;
    const card = projectDecisionCards([item]).cards[0]!;
    const refused = await t.deps.performer.approve(who, { card, item, requestId: randomUUID() });
    expect(refused).toMatchObject({ kind: "refused", reason: "needs_admin" });
    expect(DECISION_REFUSALS.needs_admin.message).toBe(PLAN_NEEDS_ADMIN_WORDS);
    expect((await t.stored(t.taskId)).stage).toBe("PLAN_REVIEW");
    t.memberships.set("dev-a", { companyId: ORG, role: "admin" });
    expect(((await t.plan())!).needsAdmin).toEqual({ viewerMay: true });
    const done = await approve(t.deps, t.taskId, who);
    expect(JSON.stringify(done)).not.toMatch(/needs_admin|only a company owner/u);
    expect((await t.stored(t.taskId)).stage).not.toBe("PLAN_REVIEW");
  });
});

// A plan above the company's spending limit for one task waits on every live company owner and admin too: they read it in "Needs you" (the admins' pool, one row per task). In the ordinary case an admin is never nominated.
describe("a plan that only a company admin may approve is in every admin's list (owner decision 2026-12-11)", () => {
  async function adminWorld(highUsd: number) {
    const t = await setup({ planRule: true });
    t.memberships.set("dev-c", { companyId: ORG, role: "admin" });
    t.memberships.set("dev-o", { companyId: ORG, role: "owner" });
    const taskId = await t.waitingTask("dev-a");
    await t.world.store.put({ item: { ...(await t.world.store.get(taskKey(taskId)))!, runEstimate: { lowUsd: 1, highUsd, runLimitUsd: highUsd * 2, stopAtUsd: highUsd * 2, basis: "default", samples: 0 } } });
    await t.indexTask(t.runtime.flow.deps, taskId);
    const has = async (personId: string) => (await t.deps.sources.list(cardCaller(personId))).some((entry) => entry.taskId === taskId && entry.kind === "approve_plan");
    const poolRows = async () => (await listAdminWaitingRows(t.world.store, ORG)).rows.map((row) => row.taskId);
    return { ...t, taskId, has, poolRows };
  }

  it("an over-limit plan is in the list of every live company admin and owner, and still in its asker's", async () => {
    const t = await adminWorld(40);
    expect(await t.poolRows()).toEqual([t.taskId]);
    for (const admin of ["dev-b", "dev-c", "dev-o"]) expect(await t.has(admin)).toBe(true);
    expect(await t.has("dev-a")).toBe(true);
    // A plain member who is not the asker, and a person of another company, never see it.
    expect(await t.has("dev-m")).toBe(false);
    expect((await t.otherDeps.sources.list(cardCaller("dev-x", OTHER))).some((entry) => entry.taskId === t.taskId)).toBe(false);
  });

  it("a plan under the limit is not in an admin's list, and writes no admin row", async () => {
    const t = await adminWorld(25);
    expect(await t.poolRows()).toEqual([]);
    for (const admin of ["dev-b", "dev-c", "dev-o"]) expect(await t.has(admin)).toBe(false);
    expect(await t.has("dev-a")).toBe(true);
  });

  it("a decided plan leaves every admin's list, and its row goes with the decision", async () => {
    const t = await adminWorld(40);
    expect(await t.has("dev-b")).toBe(true);
    const done = await approve(t.deps, t.taskId, cardCaller("dev-b"), "dev-b");
    expect(JSON.stringify(done)).not.toMatch(/needs_admin|refused/u);
    expect(await t.poolRows()).toEqual([]);
    for (const admin of ["dev-b", "dev-c", "dev-o"]) expect(await t.has(admin)).toBe(false);
  });

  it("a plan that is no longer over the limit (a new plan version) leaves the admins' lists: the writer removes the row, and a listing removes one a writer missed", async () => {
    const t = await adminWorld(40);
    await t.world.store.put({ item: { ...(await t.world.store.get(taskKey(t.taskId)))!, runEstimate: { lowUsd: 1, highUsd: 10, runLimitUsd: 20, stopAtUsd: 20, basis: "default", samples: 0 } } });
    // The writer, asked about the same wait at the new figure, takes the row out.
    await t.indexTask(t.runtime.flow.deps, t.taskId);
    expect(await t.poolRows()).toEqual([]);
    expect(await t.has("dev-b")).toBe(false);
    // A row that outlived its figure (a writer that did not see the new estimate) is judged live and removed by the listing.
    const row = (await t.world.store.get(taskKey(t.taskId)))!;
    await t.world.store.put({ item: adminWaitingPut({ companyId: ORG, taskId: t.taskId, revision: (row["workflow"] as { revision: number }).revision, at: "2026-11-15T10:00:00.000Z", nowMs: t.world.clock.now }).item });
    expect(await t.poolRows()).toEqual([t.taskId]);
    expect(await t.has("dev-c")).toBe(false);
    expect(await t.poolRows()).toEqual([]);
  });

  it("a cancelled (closed) over-limit plan leaves the admins' lists", async () => {
    const t = await adminWorld(40);
    await t.world.store.put({ item: { ...(await t.world.store.get(taskKey(t.taskId)))!, closedAt: "2026-11-15T10:05:00.000Z" } });
    for (const admin of ["dev-b", "dev-c", "dev-o"]) expect(await t.has(admin)).toBe(false);
    expect(await t.poolRows()).toEqual([]);
  });

  it("an admin who was removed from the company, or demoted, does not see it (the row is read only for a live owner or admin), while the others still do", async () => {
    const t = await adminWorld(40);
    expect(await t.has("dev-c")).toBe(true);
    t.memberships.delete("dev-c");
    expect(await t.has("dev-c")).toBe(false);
    t.memberships.set("dev-b", { companyId: ORG, role: "member" });
    expect(await t.has("dev-b")).toBe(false);
    // The row is still the plan's: it is not removed because one person lost the right to read it.
    expect(await t.poolRows()).toEqual([t.taskId]);
    expect(await t.has("dev-o")).toBe(true);
  });

  it("a plan that was already waiting before the pool existed gets its row from the reconcile of its asker", async () => {
    const t = await adminWorld(40);
    await t.world.store.delete({ key: adminWaitingKey({ companyId: ORG, taskId: t.taskId }) });
    expect(await t.has("dev-b")).toBe(false);
    await t.deps.reconcilePerson(cardCaller("dev-a"));
    expect(await t.poolRows()).toEqual([t.taskId]);
    expect(await t.has("dev-b")).toBe(true);
  });
});

// The decision list must stay fast for a person with many tasks: the tasks of a listing are read a few at a time (never more than eight), the person's membership and project grants are read once for the listing, and
// the cards come back in the order the tasks are listed. None of this changes who is shown a card: a task of another company, or of another person, in the middle of a batch is never listed, and a read that runs
// out of its budget fails the listing instead of leaving a card out.
describe("the deployed decision cards: a listing of many tasks", () => {
  /** Counts the person's membership and grant reads and the task reads in flight, and lets a test slow or fail one task read. */
  async function speedWorld(hook: (taskId: string, nth: number) => Promise<void> | void = () => undefined) {
    const t = await setup({ people: true });
    const stats = { inFlight: 0, maxInFlight: 0, taskReads: 0, atFirstRead: 0 };
    const seenReads = new Map<string, number>();
    const realGet = t.world.store.get.bind(t.world.store);
    vi.spyOn(t.world.store, "get").mockImplementation(async (key) => {
      const task = /^DEVTASK#(.+)$/u.exec(key.pk);
      if (task === null || key.sk !== "META") return realGet(key);
      const nth = (seenReads.get(task[1]!) ?? 0) + 1;
      seenReads.set(task[1]!, nth);
      stats.taskReads += 1; stats.inFlight += 1; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      try { await new Promise((resolve) => setImmediate(resolve)); await hook(task[1]!, nth); return await realGet(key); } finally { stats.inFlight -= 1; }
    });
    return { t, stats };
  }
  const listed = async (t: Awaited<ReturnType<typeof setup>>, personId = "dev-a") => (await t.deps.sources.list(cardCaller(personId, ORG))).map((item) => (item as { taskId?: string }).taskId);
  /**
   * `count` tasks of one person (a person may have only a few waiting to start, so one is started for real and the rest are copies of its records under their own ids): every `waitingEvery`-th waits on a plan, the
   * others are closed. Answers the ids of the waiting ones, newest first.
   */
  async function crowd(t: Awaited<ReturnType<typeof setup>>, personId: string, count: number, waitingEvery: number): Promise<string[]> {
    const base = await t.waitingTask(personId);
    const meta = (await t.world.store.get(taskKey(base)))!;
    const indexRows = (await t.world.store.query({ pk: taskIndexKey(personId, "", "").pk, limit: 100 })).items;
    const row = indexRows.find((entry) => entry["taskId"] === base)!;
    const waiting: string[] = [base];
    for (let n = 1; n < count; n += 1) {
      const taskId = randomUUID();
      const createdAt = new Date(Date.parse(meta["createdAt"] as string) + n * 1000).toISOString();
      const isWaiting = n % waitingEvery === 0;
      const ownerKey = taskOwnerKey(personId, taskId);
      const workflow = { ...(meta["workflow"] as Record<string, unknown>), taskId, ownerId: ownerKey } as unknown as JsonValue;
      await t.world.store.put({ item: { ...meta, ...taskKey(taskId), taskId, createdAt, ownerKey, workflow, ...(isWaiting ? {} : { closedAt: createdAt }) } });
      await t.world.store.put({ item: { ...row, ...taskIndexKey(personId, createdAt, taskId), taskId, createdAt } });
      if (isWaiting) { waiting.unshift(taskId); await t.indexTask(t.runtime.flow.deps, taskId); }
    }
    return waiting;
  }

  it("reads the person's membership and grant once for the listing, not once per task (read count, 30 tasks, 6 of them waiting)", async () => {
    const { t, stats } = await speedWorld();
    const waiting = await crowd(t, "dev-a", 30, 5);
    expect(waiting).toHaveLength(6);
    vi.mocked(t.people.membershipOf).mockClear();
    vi.mocked(t.people.projectGrantRole).mockClear();
    const taskIds = await listed(t);
    expect(taskIds.slice().sort()).toEqual(waiting.slice().sort());
    // The owner checks of the 30 tasks share one membership read and one grant read; only what a waiting card's own money and filing checks ask is left (one read each per card, 6), so the reads no longer grow with
    // the closed tasks. Before this change every one of the 30 tasks' owner checks read both, and every card's manager check read the grant again.
    expect(vi.mocked(t.people.membershipOf).mock.calls.length).toBeLessThanOrEqual(2 + waiting.length);
    expect(vi.mocked(t.people.projectGrantRole).mock.calls.length).toBeLessThanOrEqual(2 + waiting.length);
    expect(stats.maxInFlight).toBeGreaterThan(1);
    expect(stats.maxInFlight).toBeLessThanOrEqual(DECISION_ROW_CONCURRENCY);
  });

  it("asks a task that can give no card for nothing but its own record (read count, 30 tasks, 1 waiting, a People list on a closed one)", async () => {
    const t = await setup({ people: true });
    const waiting = await crowd(t, "dev-a", 30, 1000);
    expect(waiting).toHaveLength(1);
    const closed = (await t.world.store.query({ pk: taskIndexKey("dev-a", "", "").pk, limit: 100 })).items.map((row) => row["taskId"] as string).find((id) => id !== waiting[0])!;
    await t.seedPeople(closed, [["dev-a", "owner"]]);
    t.check.mockClear();
    const realGet = t.world.store.get.bind(t.world.store);
    const reads = { task: 0, people: 0 };
    vi.spyOn(t.world.store, "get").mockImplementation(async (key) => { if (key.sk === "META") reads.task += 1; if (key.sk === "PEOPLE") reads.people += 1; return realGet(key); });
    expect(await listed(t)).toEqual(waiting);
    // Each of the 30 tasks is read once; only the one waiting task asks the owner rule (its own record and People list again). Before this change all 30 did: 30 more task reads, 30 more People reads and the live proof of every listed person.
    expect(reads.task).toBeLessThanOrEqual(30 + 2);
    expect(reads.people).toBeLessThanOrEqual(4);
    expect(t.check).not.toHaveBeenCalled();
  });

  it("keeps the order the rows are stored in (by task id), however long each one takes to read", async () => {
    // The first rows read slowest, so a listing that kept the order of whichever finished first would put them last.
    const delay = new Map<string, number>();
    const { t, stats } = await speedWorld(async (taskId, nth) => { if (nth === 1) for (let turn = 0; turn < (delay.get(taskId) ?? 0); turn += 1) await new Promise((resolve) => setImmediate(resolve)); });
    const ids = (await crowd(t, "dev-a", 20, 1)).slice().sort();
    expect(ids).toHaveLength(20);
    ids.forEach((taskId, position) => delay.set(taskId, (20 - position) * 2));
    const first = await listed(t);
    expect(first).toEqual(ids);
    expect(await listed(t)).toEqual(first);
    expect(stats.maxInFlight).toBeGreaterThanOrEqual(20);
    expect(stats.maxInFlight).toBeLessThanOrEqual(DECISION_ROW_CONCURRENCY);
  });

  it("judges the waiting rows together: no lone first row, no groups of eight one after another (beta: 21 rows took four chains of reads, 2.6 to 3.0 s)", async () => {
    let inFlightAtFirst = 0;
    let first = false;
    const { t, stats } = await speedWorld(async () => { if (first) { first = false; inFlightAtFirst = stats.inFlight; } });
    await crowd(t, "dev-a", 12, 1);
    first = true;
    expect(await listed(t)).toHaveLength(12);
    // When the first row's own read answers, all twelve rows were already asking.
    expect(inFlightAtFirst).toBe(12);
  });

  it("a listing of twenty-one waiting rows (six plans, fifteen stopped tasks with no card) reads a bounded number of records, once each, all together (read count, beta 2026-12-09)", async () => {
    const t = await hexSetup({ people: true });
    for (let n = 0; n < 6; n += 1) await t.seedPeople(await t.waitingTask(PA), [[PA, "owner"], [PB, "viewer"]]);
    for (let n = 0; n < 15; n += 1) {
      const taskId = await t.waitingTask(PA, ORG, { notWaiting: true });
      const row = (await t.world.store.get(taskKey(taskId)))!;
      // Stopped by something no limit explains: the task is blocked, but no card answers it (the beta person had fourteen of these among twenty-one rows, and the listing took 2.5 s for five cards).
      const stop = { limit: "other" as const };
      const workflow = blockWorkflow(row["workflow"], stopWords(stop), "2026-11-15T10:00:00.000Z", { stop });
      await t.world.store.put({ item: { ...row, workflow: JSON.parse(JSON.stringify(workflow)) as JsonValue, taskLimitMicros: 10_000_000 } });
      await t.seedPeople(taskId, [[PA, "owner"], [PB, "viewer"]]);
    }
    expect((await listWaitingRows(t.world.store, ORG, PA)).rows).toHaveLength(21);
    const reads = new Map<string, number>();
    let inFlight = 0, widest = 0;
    for (const name of ["get", "getMany", "query"] as const) {
      const real = (t.world.store[name] as (...args: unknown[]) => Promise<unknown>).bind(t.world.store);
      vi.spyOn(t.world.store, name).mockImplementation((async (...args: unknown[]) => {
        const key = args[0] as { pk?: string; sk?: string } | undefined;
        const kind = `${name} ${typeof key?.pk === "string" ? key.pk.split("#")[0]! : "many"}/${typeof key?.sk === "string" ? key.sk.split("#")[0]! : ""}`;
        reads.set(kind, (reads.get(kind) ?? 0) + 1);
        inFlight += 1; widest = Math.max(widest, inFlight);
        try { await new Promise((resolve) => setImmediate(resolve)); return await real(...args); } finally { inFlight -= 1; }
      }) as never);
    }
    const puts = vi.spyOn(t.registry.require("object-storage"), "get");
    vi.mocked(t.people.membershipOf).mockClear();
    vi.mocked(t.people.projectGrantRole).mockClear();
    t.check.mockClear();
    const items = await t.deps.sources.list(cardCaller(PA));
    // Only the six plans draw a card; the fifteen stopped tasks are left to the reconcile.
    expect(items.filter((item) => item.kind === "approve_plan")).toHaveLength(6);
    expect(items).toHaveLength(6);
    const count = (prefix: string) => [...reads.entries()].filter(([kind]) => kind.startsWith(prefix)).reduce((sum, [, n]) => sum + n, 0);
    // The person's own rows are one query; no page of their tasks is read.
    expect(count("query ORG")).toBeLessThanOrEqual(2);
    expect(count("query DEVTASK")).toBe(0);
    // A stopped task with no card costs the one read of its record and nothing else: no People list, no live proof of anyone, no second read of the record. A plan costs the record twice (the card's judgement and the
    // owner rule) and its People list once.
    expect(count("get DEVTASK/META")).toBeLessThanOrEqual(15 + 2 * 6);
    expect(count("get DEVTASK/PEOPLE")).toBeLessThanOrEqual(6);
    expect(count("get")).toBeLessThanOrEqual(15 + 5 * 6 + 4);
    // Each plan's owner is proved live ONCE for the whole listing (the owner rule and the payer of the step share it), and a stopped task's owner is not proved at all.
    expect(t.check.mock.calls.length).toBeLessThanOrEqual(6);
    // The person's membership and each project's grant are read once for the whole listing (plus what a card's own filing line asks), not per task.
    expect(vi.mocked(t.people.membershipOf).mock.calls.length).toBeLessThanOrEqual(8);
    expect(vi.mocked(t.people.projectGrantRole).mock.calls.length).toBeLessThanOrEqual(8);
    // The six plans' documents: one read of each plan and one of its self-check, never one per question.
    expect(puts.mock.calls.length).toBeLessThanOrEqual(2 * 6);
    // All rows were judged at the same time.
    expect(widest).toBeGreaterThanOrEqual(21);
    // The listing removed nothing: a stopped task's row stays for the reconcile to judge in full.
    expect((await listWaitingRows(t.world.store, ORG, PA)).rows).toHaveLength(21);
    // One timing line for the listing: counts and milliseconds, no id, title or name. Fifteen rows were left out without a proof, six paid the proofs and drew a card.
    const lines = (t.log.mock.calls as Array<[Record<string, unknown>]>).map((call) => call[0]).filter((entry) => entry["event"] === "decisions.list_timing");
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0]!).sort()).toEqual(["cards", "event", "ms", "proved", "rows", "skipped"]);
    expect(lines[0]).toMatchObject({ event: "decisions.list_timing", rows: 21, skipped: 15, proved: 6, cards: 6 });
    expect(typeof lines[0]!["ms"]).toBe("number");
    expect(JSON.stringify(lines)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|PA|payments/u);
  });

  /** A person's plan card, listed with the grant read held back until a document read has started (and the membership read until the person's rows were asked for): what each read waited for. */
  async function chainWorld() {
    const t = await hexSetup({ people: true });
    const plan = await t.waitingTask(PA);
    await t.seedPeople(plan, [[PA, "owner"]]);
    const seen = { documentBeforeGrant: undefined as boolean | undefined, rowsBeforeMembership: undefined as boolean | undefined, documentReads: 0, rowReads: 0, grantAsked: false, membershipAsked: false };
    const storage = t.registry.require("object-storage");
    const realGet = storage.get.bind(storage);
    vi.spyOn(storage, "get").mockImplementation(async (...args: Parameters<typeof realGet>) => { if (String(args[0]).startsWith("private/")) seen.documentReads += 1; return realGet(...args); });
    const realQuery = t.world.store.query.bind(t.world.store);
    vi.spyOn(t.world.store, "query").mockImplementation(async (request) => { if (request.pk.includes("WAITING_ON_YOU")) seen.rowReads += 1; return realQuery(request); });
    const patient = async (done: () => boolean): Promise<boolean> => { for (let turn = 0; turn < 200 && !done(); turn += 1) await new Promise((resolve) => setImmediate(resolve)); return done(); };
    const grant = vi.mocked(t.people.projectGrantRole).getMockImplementation()!;
    vi.mocked(t.people.projectGrantRole).mockImplementation(async (...args: Parameters<typeof grant>) => { if (!seen.grantAsked) { seen.grantAsked = true; seen.documentBeforeGrant = await patient(() => seen.documentReads > 0); } return grant(...args); });
    const membership = vi.mocked(t.people.membershipOf).getMockImplementation()!;
    vi.mocked(t.people.membershipOf).mockImplementation(async (...args: Parameters<typeof membership>) => { if (!seen.membershipAsked) { seen.membershipAsked = true; seen.rowsBeforeMembership = await patient(() => seen.rowReads > 0); } return membership(...args); });
    return { t, plan, seen };
  }

  it("starts a plan card's document read beside the owner and grant proofs, and the person's rows beside the membership proof, not one after another (the chain: membership, rows, task, proofs, document)", async () => {
    const { t, plan, seen } = await chainWorld();
    const items = await t.deps.sources.list(cardCaller(PA));
    expect(items.map((item) => (item as { taskId?: string }).taskId)).toEqual([plan]);
    // When the grant was asked for, the document was already being read; when the membership was asked for, the rows already were.
    expect(seen.documentBeforeGrant).toBe(true);
    expect(seen.rowsBeforeMembership).toBe(true);
  });

  it("never shows a card whose proofs fail, though its document was already read; nothing keeps reading after the listing answers, and a person who is no member reads nothing and shows nothing", async () => {
    const { t, plan, seen } = await chainWorld();
    // PB has a row for the plan (a stale one: they are a viewer of it, not an owner) and PX is a member of another company.
    const workflow = (await t.world.store.get(taskKey(plan)))!["workflow"] as unknown as WorkflowSnapshot;
    await t.world.store.put({ item: waitingRowPut({ companyId: ORG, personId: PB, taskId: plan, revision: workflow.revision, kind: "document", at: "2026-11-15T10:00:00.000Z", nowMs: Date.parse("2026-11-15T10:00:00.000Z") }).item });
    await t.seedPeople(plan, [[PA, "owner"], [PB, "viewer"]]);
    t.check.mockClear();
    const shown = await t.deps.sources.list(cardCaller(PB));
    expect(shown).toEqual([]);
    expect((await view(t.deps, PB)).total).toBe(0);
    // The document was read for the row (the reads start beside the proofs), and none of them is still running or started afterwards.
    expect(seen.documentReads).toBeGreaterThan(0);
    const reads = seen.documentReads;
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(seen.documentReads).toBe(reads);
    // A person of another company, and a person who is no member at all, are shown nothing; whatever was read for them is dropped.
    expect(await t.deps.sources.list(cardCaller(PX, ORG))).toEqual([]);
    expect(await t.deps.sources.list(cardCaller("nobody-here"))).toEqual([]);
    // The owner still has the card.
    expect((await view(t.deps, PA)).cards.map((card) => card.id)).toEqual([cardOf(plan)]);
  });

  it("fails the listing of a member when their rows cannot be read, as before (never an empty list), and reads nothing more", async () => {
    const t = await hexSetup({ people: true });
    await t.seedPeople(await t.waitingTask(PA), [[PA, "owner"]]);
    const realQuery = t.world.store.query.bind(t.world.store);
    vi.spyOn(t.world.store, "query").mockImplementation(async (request) => { if (request.pk.includes("WAITING_ON_YOU")) throw new CompanyReadItemLimit(); return realQuery(request); });
    await expect(t.deps.sources.list(cardCaller(PA))).rejects.toBeInstanceOf(CompanyReadItemLimit);
    // A non-member's list is empty, not an error, even when the rows read failed beside the proof.
    expect(await t.deps.sources.list(cardCaller("nobody-here"))).toEqual([]);
  });

  /** A task of `personId`, stopped by something no limit explains (blocked, no "Keep going?", no document): it can draw no card for anyone. */
  const stoppedTask = async (t: Awaited<ReturnType<typeof hexSetup>>, personId: string): Promise<string> => {
    const taskId = await t.waitingTask(personId, ORG, { notWaiting: true });
    const row = (await t.world.store.get(taskKey(taskId)))!;
    const stop = { limit: "other" as const };
    const workflow = blockWorkflow(row["workflow"], stopWords(stop), "2026-11-15T10:00:00.000Z", { stop });
    await t.world.store.put({ item: { ...row, workflow: JSON.parse(JSON.stringify(workflow)) as JsonValue, taskLimitMicros: 10_000_000 } });
    return taskId;
  };

  it("a stopped task with no card, of a person who lost access to it, leaks nothing into the listing or the view (no card, count, tab or digest); the listing keeps its row and the reconcile removes it", async () => {
    const t = await hexSetup({ people: true });
    const plan = await t.waitingTask(PA);
    await t.seedPeople(plan, [[PA, "owner"], [PB, "owner"]]);
    const removed = await stoppedTask(t, PA);
    await t.seedPeople(removed, [[PA, "owner"], [PB, "owner"]]);
    const moved = await stoppedTask(t, PA);
    await t.seedPeople(moved, [[PA, "owner"], [PB, "owner"]]);
    const rowsOf = async (personId: string) => (await listWaitingRows(t.world.store, ORG, personId)).rows.map((row) => row.taskId).sort();
    expect(await rowsOf(PB)).toEqual([plan, removed, moved].sort());
    // PB is taken off one task's People list; the other moves to a project PB holds no grant on. PB's rows stay behind.
    await t.seedPeople(removed, [[PA, "owner"]], 4);
    const meta = (await t.world.store.get(taskKey(moved)))!;
    await t.world.store.put({ item: { ...meta, project: "ledger" } });
    t.check.mockClear();
    const shown = await view(t.deps, PB);
    expect(shown.total).toBe(1);
    expect(shown.cards.map((card) => card.id)).toEqual([cardOf(plan)]);
    const text = JSON.stringify(shown);
    for (const taskId of [removed, moved]) expect(text).not.toContain(taskId);
    expect(Object.keys(shown.digests)).toEqual([cardOf(plan)]);
    expect(Object.keys(shown.tabs)).toEqual([]);
    // Nobody was proved for the two stopped tasks: the only proofs asked are the plan's.
    expect(t.check.mock.calls.every((call) => (call as unknown[])[0] !== undefined && ((call as unknown[])[0] as { taskId: string }).taskId === plan)).toBe(true);
    // The listing left both rows to the reconcile, which judges them in full and removes them.
    expect(await rowsOf(PB)).toEqual([plan, removed, moved].sort());
    await t.deps.reconcilePerson(cardCaller(PB));
    expect(await rowsOf(PB)).toEqual([plan]);
  });

  it("the reconcile removes the row of a stopped task with no card from its own starter's index once the starter lost the grant on its project (the task is among the starter's own scanned tasks)", async () => {
    const t = await hexSetup({ people: true });
    const stopped = await stoppedTask(t, PA);
    await t.seedPeople(stopped, [[PA, "owner"]]);
    const rowsOfPA = async () => (await listWaitingRows(t.world.store, ORG, PA)).rows.map((row) => row.taskId);
    expect(await rowsOfPA()).toEqual([stopped]);
    t.grants.delete(`${PA}|payments`);
    expect(await t.deps.sources.list(cardCaller(PA))).toEqual([]);
    expect(await rowsOfPA()).toEqual([stopped]);
    await t.deps.reconcilePerson(cardCaller(PA));
    expect(await rowsOfPA()).toEqual([]);
  });

  it("a listing removes the row of a closed stopped task at once, with no proof of anyone (closing needs none to say so)", async () => {
    const t = await hexSetup({ people: true });
    const stopped = await stoppedTask(t, PA);
    await t.seedPeople(stopped, [[PA, "owner"]]);
    const meta = (await t.world.store.get(taskKey(stopped)))!;
    await t.world.store.put({ item: { ...meta, closedAt: "2026-11-15T10:05:00.000Z" } });
    expect((await listWaitingRows(t.world.store, ORG, PA)).rows.map((row) => row.taskId)).toEqual([stopped]);
    t.check.mockClear();
    expect(await t.deps.sources.list(cardCaller(PA))).toEqual([]);
    expect(t.check).not.toHaveBeenCalled();
    expect((await listWaitingRows(t.world.store, ORG, PA)).rows).toEqual([]);
  });

  it("a listing's shared live proof is per task as well as per person: a person proved on one task is not taken as proved on another", async () => {
    const t = await hexSetup({ people: true });
    const proved = await t.waitingTask(PA);
    await t.seedPeople(proved, [[PA, "owner"], [PB, "owner"]]);
    const refused = await t.waitingTask(PA);
    await t.seedPeople(refused, [[PA, "owner"], [PB, "owner"]]);
    // PB's live proof holds on one task and not on the other (the proof reads the task's own registry and stored person).
    const eligibleOn = (taskId: string) => taskId !== refused;
    const fallback = t.check.getMockImplementation()!;
    t.check.mockImplementation(async (task: unknown, developerId: string) => {
      const answer = await fallback(task, developerId);
      return developerId === PB && !eligibleOn((task as { taskId: string }).taskId) ? { ...answer, eligible: false } : answer;
    });
    try {
      expect((await t.deps.sources.list(cardCaller(PB))).map((item) => item.taskId)).toEqual([proved]);
    } finally {
      t.check.mockImplementation(fallback);
    }
  });

  it("proves a co-owner once for a Keep going card, though the owner rule and the payer of the step (the money line) both ask", async () => {
    const t = await hexSetup({ people: true });
    const taskId = await t.waitingTask(PA, ORG, { notWaiting: true });
    await t.seedPeople(taskId, [[PA, "owner"], [PB, "owner"]]);
    const row = (await t.world.store.get(taskKey(taskId)))!;
    const stop = { limit: "keep_going" as const };
    const workflow = blockWorkflow(row["workflow"], stopWords(stop), "2026-11-15T10:00:00.000Z", { stop });
    await t.world.store.put({ item: { ...row, workflow: JSON.parse(JSON.stringify(workflow)) as JsonValue, taskLimitMicros: 10_000_000 } });
    await t.indexTask(t.runtime.flow.deps, taskId);
    t.check.mockClear();
    const items = await t.deps.sources.list(cardCaller(PB));
    expect(items.map((item) => [item.taskId, item.kind])).toEqual([[taskId, "approve_spend"]]);
    const proved = t.check.mock.calls.map((call) => String((call as unknown[])[1]));
    expect(proved).toContain(PB);
    expect(new Set(proved).size).toBe(proved.length);
  });

  it("proves each owner of a plan live once for the whole listing, though the owner rule and the payer of the step both ask (a co-owner is not the starter, so the payer is read)", async () => {
    const t = await hexSetup({ people: true });
    const taskId = await t.waitingTask(PA);
    await t.seedPeople(taskId, [[PA, "owner"], [PB, "owner"]]);
    t.check.mockClear();
    const items = await t.deps.sources.list(cardCaller(PB));
    expect(items.map((item) => item.taskId)).toEqual([taskId]);
    const proved = t.check.mock.calls.map((call) => String((call as unknown[])[1]));
    expect(proved.length).toBeGreaterThan(0);
    expect(new Set(proved).size).toBe(proved.length);
  });

  it("never lists a task of another company or of another person that a stale or forged waiting row names among the person's own, in the middle of a batch; the rows are removed", async () => {
    const { t, stats } = await speedWorld();
    const own = await crowd(t, "dev-a", 24, 1);
    const foreign = await t.waitingTask("dev-x", OTHER);
    const colleague = await t.waitingTask("dev-b");
    // dev-a's own waiting rows, written for those two tasks (a stale or forged row), so they sit among dev-a's rows.
    for (const taskId of [foreign, colleague]) await t.world.store.put({ item: waitingRowPut({ companyId: ORG, personId: "dev-a", taskId, revision: 1, kind: "document", at: "2026-11-15T10:00:00.000Z", nowMs: t.world.clock.now }).item });
    expect((await listWaitingRows(t.world.store, ORG, "dev-a")).rows).toHaveLength(26);
    const taskIds = await listed(t);
    expect(taskIds).not.toContain(foreign);
    expect(taskIds).not.toContain(colleague);
    expect(taskIds.slice().sort()).toEqual(own.slice().sort());
    expect((await listWaitingRows(t.world.store, ORG, "dev-a")).rows.map((row) => row.taskId).sort()).toEqual(own.slice().sort());
    expect(stats.maxInFlight).toBeGreaterThan(1);
    expect(stats.maxInFlight).toBeLessThanOrEqual(DECISION_ROW_CONCURRENCY);
  });

  it("a co-owner who loses access between the index write and the listing gets no plan card, though the rows are judged together: removed from People, moved project, revoked grant, failed live proof", async () => {
    const t = await hexSetup({ people: true });
    const kept: string[] = [];
    for (let n = 0; n < 3; n += 1) { const taskId = await t.waitingTask(PA); await t.seedPeople(taskId, [[PA, "owner"], [PB, "owner"]]); kept.push(taskId); }
    const removed = await t.waitingTask(PA);
    await t.seedPeople(removed, [[PA, "owner"], [PB, "owner"]]);
    const moved = await t.waitingTask(PA);
    await t.seedPeople(moved, [[PA, "owner"], [PB, "owner"]]);
    const rowsOfPB = async () => (await listWaitingRows(t.world.store, ORG, PB)).rows.map((row) => row.taskId).sort();
    const cardsOfPB = async () => (await t.deps.sources.list(cardCaller(PB))).filter((item) => item.kind === "approve_plan").map((item) => item.taskId).sort();
    // The index rows were written while PB owned all five.
    expect(await rowsOfPB()).toEqual([...kept, removed, moved].sort());
    expect(await cardsOfPB()).toEqual([...kept, removed, moved].sort());
    // Then, with PB's rows left behind: PB is taken off one task's People list, and another task moves to a project PB holds no grant on.
    await t.seedPeople(removed, [[PA, "owner"]], 4);
    const meta = (await t.world.store.get(taskKey(moved)))!;
    await t.world.store.put({ item: { ...meta, project: "ledger" } });
    expect(await cardsOfPB()).toEqual(kept.slice().sort());
    expect(await rowsOfPB()).toEqual(kept.slice().sort());
    // The task's own person still sees the one that stayed in their project.
    expect((await t.deps.sources.list(cardCaller(PA))).map((item) => item.taskId)).toContain(removed);
    // A live proof that no longer holds hides every card of the person at once.
    t.proof.set(PB, { eligible: false, channelMember: true });
    expect(await cardsOfPB()).toEqual([]);
    t.proof.set(PB, { eligible: true, channelMember: true });
    expect(await cardsOfPB()).toEqual([]);
    // (The rows went with the cards above; a grant revoked after fresh rows are written hides them too.)
    for (const taskId of kept) await t.seedPeople(taskId, [[PA, "owner"], [PB, "owner"]], 5);
    expect(await cardsOfPB()).toEqual(kept.slice().sort());
    t.grants.delete(`${PB}|payments`);
    expect(await cardsOfPB()).toEqual([]);
    expect(await rowsOfPB()).toEqual([]);
  });

  it("the listing's own grant check holds on its own, and a grant read that fails fails the listing, even when the owner rule (asked beside it) says yes", async () => {
    const t = await setup();
    const own = [await t.waitingTask("dev-a"), await t.waitingTask("dev-a")];
    // An owner rule that never reads the grant: the task's own person is its owner. Only the listing's own grant check can then refuse.
    const access = t.runtime.flow.deps.access;
    // A wrapper that changes the rule drops `forRequest` (deps.ts).
    const rule = { ...access };
    delete rule.forRequest;
    t.runtime.flow.deps.access = { ...rule, ownerActing: async (principal, task) => (principal.personId === task.developerId ? { actorId: task.ownerKey } : undefined) };
    try {
      expect((await listed(t)).sort()).toEqual(own.slice().sort());
      // A revoked grant: no card, though the owner rule still says yes.
      t.grants.delete("dev-a|payments");
      expect(await listed(t)).toEqual([]);
      // A grant read that fails is no "yes": the listing fails (never a card drawn on a failed read). Only the listing's own grant read fails; any later read (the card's filing line) would answer.
      t.grants.set("dev-a|payments", "developer");
      for (const taskId of own) await t.indexTask(t.runtime.flow.deps, taskId);
      vi.mocked(t.people.projectGrantRole).mockRejectedValueOnce(new Error("grant table down"));
      await expect(t.deps.sources.list(cardCaller("dev-a", ORG))).rejects.toBeDefined();
      expect((await listed(t)).sort()).toEqual(own.slice().sort());
    } finally {
      vi.mocked(t.people.projectGrantRole).mockReset();
      t.runtime.flow.deps.access = access;
    }
  });

  it("answers from the live records of each listing: a membership that ends between two listings shows nothing in the second", async () => {
    const { t } = await speedWorld();
    await t.waitingTask("dev-a");
    expect(await listed(t)).toHaveLength(1);
    t.memberships.delete("dev-a");
    expect(await listed(t)).toEqual([]);
    t.memberships.set("dev-a", { companyId: ORG, role: "member" });
    t.grants.delete("dev-a|payments");
    expect(await listed(t)).toEqual([]);
  });

  it("fails the listing when a task's owner check runs out of read budget, and never lists the rest as if that task had no card", async () => {
    let failing: string | undefined;
    const { t } = await speedWorld((taskId, nth) => { if (nth === 2 && taskId === failing) throw new CompanyReadItemLimit(); });
    const ids = await crowd(t, "dev-a", 10, 1);
    failing = ids[4];
    await expect(t.deps.sources.list(cardCaller("dev-a", ORG))).rejects.toBeInstanceOf(CompanyReadItemLimit);
    failing = undefined;
    expect(await listed(t)).toHaveLength(10);
  });
});

// ---- The "waiting on you" index (core/decisions/waiting-index.ts): written with each change of a task's wait, read by the listing, repaired by the reconcile ----
describe("the 'waiting on you' index", () => {
  const rowOf = (t: Awaited<ReturnType<typeof setup>>, personId: string, taskId: string, companyId: OrgId = ORG) => t.world.store.get(waitingRowKey({ companyId, personId, taskId }));
  const rowsOf = async (t: Awaited<ReturnType<typeof setup>>, personId: string, companyId: OrgId = ORG) => (await listWaitingRows(t.world.store, companyId, personId)).rows;
  /** The workflow `next` of a task, as the stage machine commits it (the plan it submits is the one the test's own task already stored). */
  async function submitPlan(t: Awaited<ReturnType<typeof setup>>, taskId: string, version: number) {
    const task = (await readTask(t.runtime.flow.deps, taskId))!;
    const text = `# Plan v${version}\n\nChange src/health.ts to answer 200.\n`;
    const objectKey = `private/${task.ownerKey}/${(await t.world.store.get(taskKey(taskId)))!["workspaceId"] as string}/plan-v${version}.md`;
    await t.registry.require("object-storage").put(objectKey, new TextEncoder().encode(text), { contentType: "text/markdown", metadata: {}, retention: "evidence-std" }, { overwrite: true });
    const next = submitWorkflowArtifact(task.workflow!, {
      expectedRevision: task.workflow!.revision, now: "2026-11-15T11:00:00.000Z",
      artifact: { id: `plan-v${version}`, type: "plan", version, sha256: createHash("sha256").update(text).digest("hex"), producer: "agentx-planner", objectKey, createdAt: "2026-11-15T11:00:00.000Z", format: "markdown" },
    });
    return { task, next };
  }

  it("a change that opens a decision writes the row in the same transaction; a transaction that fails writes neither", async () => {
    const t = await setup();
    const taskId = await t.waitingTask("dev-a", ORG, { notWaiting: true });
    expect(await rowsOf(t, "dev-a")).toEqual([]);
    const { task, next } = await submitPlan(t, taskId, 1);
    const real = t.world.store.transact.bind(t.world.store);
    const failing = vi.spyOn(t.world.store, "transact").mockRejectedValueOnce(new Error("transaction failed"));
    await expect(commitWorkflow(t.runtime.flow.deps, task, next)).rejects.toThrow("transaction failed");
    failing.mockRestore();
    // Neither the new workflow nor the row.
    expect((await t.stored(taskId)).revision).toBe(task.workflow!.revision);
    expect(await rowOf(t, "dev-a", taskId)).toBeUndefined();
    void real;
    expect(await commitWorkflow(t.runtime.flow.deps, task, next)).toBe(true);
    expect(await rowOf(t, "dev-a", taskId)).toMatchObject({ taskId, personId: "dev-a", companyId: ORG, revision: next.revision, kind: "document" });
    // The listing draws the card from the row.
    expect((await view(t.deps, "dev-a")).cards.map((card) => card.id)).toEqual([cardOf(taskId)]);
  });

  it("the decision that closes it (an approval) removes the row in the same transaction; a transaction that fails changes neither", async () => {
    const t = await setup();
    const taskId = await t.waitingTask("dev-a");
    expect(await rowOf(t, "dev-a", taskId)).toBeDefined();
    const shownDigest = (await view(t.deps, "dev-a")).digests[cardOf(taskId)]!;
    const who = cardCaller("dev-a");
    await call(t.deps, who, "POST", `${decisionCardPath(cardOf(taskId))}/evidence-opened`, { requestId: randomUUID(), shownDigest });
    const before = await t.stored(taskId);
    const failing = vi.spyOn(t.world.store, "transact").mockRejectedValue(new Error("transaction failed"));
    await expect(call(t.deps, who, "POST", `${decisionCardPath(cardOf(taskId))}/approve`, { requestId: randomUUID(), shownDigest })).rejects.toBeDefined();
    failing.mockRestore();
    expect(await t.stored(taskId)).toEqual(before);
    expect(await rowOf(t, "dev-a", taskId)).toBeDefined();
    expect((await call(t.deps, who, "POST", `${decisionCardPath(cardOf(taskId))}/approve`, { requestId: randomUUID(), shownDigest }))?.statusCode).toBe(200);
    expect((await t.stored(taskId)).decisions.at(-1)?.decision).toBe("APPROVE");
    expect(await rowOf(t, "dev-a", taskId)).toBeUndefined();
  });

  it("requesting changes ends the wait and a new plan (a re-plan) replaces the row at its new revision: the old decision is superseded, never two rows", async () => {
    const t = await setup();
    const taskId = await t.waitingTask("dev-a");
    const first = await rowOf(t, "dev-a", taskId);
    const oldDigest = (await view(t.deps, "dev-a")).digests[cardOf(taskId)]!;
    const who = cardCaller("dev-a");
    expect((await call(t.deps, who, "POST", `${decisionCardPath(cardOf(taskId))}/request-changes`, { requestId: randomUUID(), shownDigest: oldDigest, reason: "Use the shared client." }))?.statusCode).toBe(200);
    expect(await rowOf(t, "dev-a", taskId)).toBeUndefined();
    // The planner submits the next plan: the same person and task get one row again, at the new revision.
    // (The planner's step starts first: the PLAN stage runs, which waits on no one.)
    const afterChanges = (await readTask(t.runtime.flow.deps, taskId))!;
    const running = { ...afterChanges.workflow!, state: "RUNNING" as const, revision: afterChanges.workflow!.revision + 1 };
    expect(await commitWorkflow(t.runtime.flow.deps, afterChanges, running)).toBe(true);
    expect(await rowOf(t, "dev-a", taskId)).toBeUndefined();
    const { task, next } = await submitPlan(t, taskId, 2);
    expect(await commitWorkflow(t.runtime.flow.deps, task, next)).toBe(true);
    const rows = await rowsOf(t, "dev-a");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.revision).toBe(next.revision);
    expect(rows[0]!.revision).toBeGreaterThan(first!['revision'] as number);
    // One card, with a new digest; an approval bound to the old plan is refused.
    const now = await view(t.deps, "dev-a");
    expect(now.cards.map((card) => card.id)).toEqual([cardOf(taskId)]);
    expect(now.digests[cardOf(taskId)]).not.toBe(oldDigest);
    await expect(call(t.deps, who, "POST", `${decisionCardPath(cardOf(taskId))}/approve`, { requestId: randomUUID(), shownDigest: oldDigest })).rejects.toMatchObject({ code: "CHANGE_STALE" });
  });

  it("a block opens a 'blocked' row in the transition's transaction; closing the task removes it in the close's own transaction", async () => {
    const t = await setup();
    // A step that cannot go on is blocked: the person's "blocked" row is written with the block.
    const taskId = await t.waitingTask("dev-a", ORG, { notWaiting: true });
    expect(await rowOf(t, "dev-a", taskId)).toBeUndefined();
    await blockTaskWorkflow(t.runtime.flow.deps, taskId, (await t.stored(taskId)).revision, "The check failed.");
    expect(await rowOf(t, "dev-a", taskId)).toMatchObject({ kind: "blocked" });
    const principal = principalOf("dev-a");
    const failing = vi.spyOn(t.world.store, "transact").mockRejectedValue(new Error("transaction failed"));
    await expect(t.runtime.flow.close({ principal, client: "test", origin: "app" }, taskId)).rejects.toBeDefined();
    failing.mockRestore();
    expect(await rowOf(t, "dev-a", taskId)).toBeDefined();
    expect((await t.world.store.get(taskKey(taskId)))!["closedAt"]).toBeUndefined();
    await t.runtime.flow.close({ principal, client: "test", origin: "app" }, taskId);
    expect((await t.world.store.get(taskKey(taskId)))!["closedAt"]).toBeDefined();
    expect(await rowOf(t, "dev-a", taskId)).toBeUndefined();
  });

  it("co-owners get rows too: every owner the People list names, not the commenter or the viewer; the decision that ends the wait removes every owner's row", async () => {
    const t = await hexSetup({ people: true });
    const taskId = await t.waitingTask(PA, ORG, { notWaiting: true });
    await t.seedPeople(taskId, [[PA, "owner"], [PB, "owner"], [PC, "commenter"], [PD, "viewer"]]);
    const { task, next } = await submitPlan(t, taskId, 1);
    expect(await commitWorkflow(t.runtime.flow.deps, task, next)).toBe(true);
    expect((await rowsOf(t, PA)).map((row) => row.taskId)).toEqual([taskId]);
    expect((await rowsOf(t, PB)).map((row) => row.taskId)).toEqual([taskId]);
    expect(await rowsOf(t, PC)).toEqual([]);
    expect(await rowsOf(t, PD)).toEqual([]);
    // The decision that ends the wait removes every owner's row.
    const shownDigest = (await view(t.deps, PB)).digests[cardOf(taskId)]!;
    const who = cardCaller(PB);
    await call(t.deps, who, "POST", `${decisionCardPath(cardOf(taskId))}/evidence-opened`, { requestId: randomUUID(), shownDigest });
    expect((await call(t.deps, who, "POST", `${decisionCardPath(cardOf(taskId))}/approve`, { requestId: randomUUID(), shownDigest }))?.statusCode).toBe(200);
    expect(await rowsOf(t, PA)).toEqual([]);
    expect(await rowsOf(t, PB)).toEqual([]);
  });

  it("a People change that lands between the owners' read and the commit: the commit is tried once more with the owners read again, and the new co-owner gets their row; a task that moved on is never retried", async () => {
    const t = await hexSetup({ people: true });
    const taskId = await t.waitingTask(PA, ORG, { notWaiting: true });
    await t.seedPeople(taskId, [[PA, "owner"]]);
    t.proof.set(PB, { eligible: true, channelMember: true });
    const peopleWith = (revision: number) => ({ pk: `DEVTASK#${taskId}`, sk: "PEOPLE", schemaVersion: 1, revision, orphaned: false, people: [PA, PB].map((developerId) => ({ developerId, slackUserId: `U0${developerId.slice(0, 8).toUpperCase()}`, name: `Person ${developerId.slice(0, 4)}`, role: "owner" })) });
    const real = t.world.store.transact.bind(t.world.store);
    // The People change commits after the transition read the owners (PA alone) and before its commit.
    // Counts the transition's own commits (those that write the task's workflow), not the writes that follow a commit.
    const writesTask = (items: readonly TransactItem[], id: string) => items.some((item) => item.kind === "update" && item.key.pk === taskKey(id).pk && item.key.sk === taskKey(id).sk && item.ops.some((op) => (op.path as readonly unknown[])[0] === "workflow"));
    let calls = 0;
    const spy = vi.spyOn(t.world.store, "transact").mockImplementation(async (items) => { if (writesTask(items, taskId)) { calls += 1; if (calls === 1) await t.world.store.put({ item: peopleWith(4) }); } return await real(items); });
    const { task, next } = await submitPlan(t, taskId, 1);
    expect(await commitWorkflow(t.runtime.flow.deps, task, next)).toBe(true);
    expect(calls).toBe(2);
    spy.mockRestore();
    expect((await t.stored(taskId)).revision).toBe(next.revision);
    expect(await rowOf(t, PA, taskId)).toMatchObject({ revision: next.revision });
    expect(await rowOf(t, PB, taskId)).toMatchObject({ revision: next.revision });
    expect((await view(t.deps, PB)).cards.map((card) => card.id)).toEqual([cardOf(taskId)]);
    // The same race while another writer moved the task on: the commit is refused and NOT tried again (its writer reads the task again).
    const other = await t.waitingTask(PA, ORG, { notWaiting: true });
    await t.seedPeople(other, [[PA, "owner"]]);
    const moved = await submitPlan(t, other, 1);
    calls = 0;
    const racing = vi.spyOn(t.world.store, "transact").mockImplementation(async (items) => {
      if (!writesTask(items, other)) return await real(items);
      calls += 1;
      if (calls === 1) {
        await t.world.store.put({ item: { ...peopleWith(4), pk: `DEVTASK#${other}` } });
        await t.world.store.update({ key: taskKey(other), ops: [change.set(["workflow", "revision"], moved.task.workflow!.revision + 7)] });
      }
      return await real(items);
    });
    expect(await commitWorkflow(t.runtime.flow.deps, moved.task, moved.next)).toBe(false);
    expect(calls).toBe(1);
    racing.mockRestore();
  });

  it("the listing judges the NEWEST waiting rows when a person has more than it reads: a crowd of older rows never cuts the latest cards", async () => {
    const t = await setup();
    // Older rows (their task ids sort FIRST, so a listing in key order would read only them) and three real tasks that started waiting after them.
    const old = Array.from({ length: WAITING_ROWS_MAX + 100 }, (_, n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`);
    for (const id of old) await t.world.store.put({ item: waitingRowPut({ companyId: ORG, personId: "dev-a", taskId: id, revision: 1, kind: "document", at: "2026-01-01T00:00:00.000Z", nowMs: t.world.clock.now }).item });
    const newest = [await t.waitingTask("dev-a"), await t.waitingTask("dev-a"), await t.waitingTask("dev-a")];
    const listedRows = await listWaitingRows(t.world.store, ORG, "dev-a");
    expect(listedRows.cut).toBe(true);
    expect(listedRows.rows).toHaveLength(WAITING_ROWS_MAX);
    expect(listedRows.rows.slice(0, 3).map((row) => row.taskId).sort()).toEqual(newest.slice().sort());
    expect((await view(t.deps, "dev-a")).cards.map((card) => card.id).sort()).toEqual(newest.map(cardOf).sort());
    expect(t.log).toHaveBeenCalledWith(expect.objectContaining({ event: "core_engine.decision_cards_cut" }));
  });

  it("the reconcile renews the expiry of a row it confirms (scanned or not), so a task that waits longer than the retention keeps its row; its write time and place stay", async () => {
    const t = await hexSetup({ people: true });
    const taskId = await t.waitingTask(PA, ORG, { notWaiting: true });
    await t.seedPeople(taskId, [[PA, "owner"], [PB, "owner"]]);
    const { task, next } = await submitPlan(t, taskId, 1);
    expect(await commitWorkflow(t.runtime.flow.deps, task, next)).toBe(true);
    const day = 86_400_000;
    // Both rows written 390 days ago: ten days of the 400 left.
    for (const person of [PA, PB]) {
      const row = (await rowOf(t, person, taskId))!;
      await t.world.store.put({ item: { ...row, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor((t.world.clock.now - 390 * day) / 1000) + 400 * 86_400 } });
    }
    const before = (await rowOf(t, PB, taskId))!;
    // PA's scan reaches the task (their own); PB's does not (no involved rows here): the row is confirmed from the index itself.
    for (const person of [PA, PB]) expect(await t.deps.reconcilePerson(cardCaller(person))).toMatchObject({ renewed: 1, missing: 0 });
    for (const person of [PA, PB]) expect((await rowOf(t, person, taskId))![INDEX_EXPIRY_ATTRIBUTE]).toBeGreaterThanOrEqual(Math.floor(t.world.clock.now / 1000) + 399 * 86_400);
    expect((await rowOf(t, PB, taskId))!["at"]).toBe(before["at"]);
    // A row with most of its time left is not written again.
    expect(await t.deps.reconcilePerson(cardCaller(PA))).toMatchObject({ renewed: 0 });
  });

  it("two companies never share a row: the partition names the company, a row of one company is never read for the other, and the same task id in both is kept apart", async () => {
    const t = await setup();
    const own = await t.waitingTask("dev-a");
    const other = await t.waitingTask("dev-x", OTHER);
    expect((await rowsOf(t, "dev-a")).map((row) => row.taskId)).toEqual([own]);
    expect((await rowsOf(t, "dev-x", OTHER)).map((row) => row.taskId)).toEqual([other]);
    // The same person asked about the other company, and the other company's person asked here: nothing.
    expect(await rowsOf(t, "dev-a", OTHER)).toEqual([]);
    expect(await rowsOf(t, "dev-x")).toEqual([]);
    expect(waitingRowKey({ companyId: ORG, personId: "dev-a", taskId: own }).pk).not.toBe(waitingRowKey({ companyId: OTHER, personId: "dev-a", taskId: own }).pk);
    // A row of the other company forged under this company's person is not this company's row (the row names its company) and is never read.
    await t.world.store.put({ item: { ...waitingRowPut({ companyId: ORG, personId: "dev-a", taskId: other, revision: 1, kind: "document", at: "2026-11-15T10:00:00.000Z", nowMs: t.world.clock.now }).item, companyId: OTHER } });
    expect((await rowsOf(t, "dev-a")).map((row) => row.taskId)).toEqual([own]);
    expect((await view(t.deps, "dev-a")).cards.map((card) => card.id)).toEqual([cardOf(own)]);
    expect((await view(t.otherDeps, "dev-x", OTHER)).cards.map((card) => card.id)).toEqual([cardOf(other)]);
    // A person's erase takes only that company's rows.
    const { eraseWaitingRows } = await import("../../packages/broker/src/core/decisions/waiting-index.js");
    await t.world.store.put({ item: waitingRowPut({ companyId: OTHER, personId: "dev-a", taskId: other, revision: 1, kind: "document", at: "2026-11-15T10:00:00.000Z", nowMs: t.world.clock.now }).item });
    expect(await eraseWaitingRows(t.world.store, ORG, "dev-a")).toBeGreaterThan(0);
    expect(await rowsOf(t, "dev-a")).toEqual([]);
    expect((await rowsOf(t, "dev-a", OTHER)).map((row) => row.taskId)).toEqual([other]);
  });

  it("a stale row is cleaned: a closed or decided task, a person who lost the grant or the ownership: the listing draws no card, removes the row, and a newer row is never removed by an older read", async () => {
    const t = await setup();
    const closed = await t.waitingTask("dev-a");
    const moved = await t.waitingTask("dev-a");
    // The tasks stop waiting by writes that did not keep the index (a stale row is what a lost race or an old writer would leave).
    await t.world.store.update({ key: taskKey(closed), ops: [change.set("closedAt", "2026-11-15T10:05:00.000Z")] });
    const task = (await t.world.store.get(taskKey(moved)))!;
    await t.world.store.put({ item: { ...task, workflow: JSON.parse(JSON.stringify(createWorkflowSnapshot({ taskId: moved, ownerId: task["ownerKey"] as string, now: "2026-11-15T09:59:00.000Z" }))) as JsonValue } });
    expect((await rowsOf(t, "dev-a")).map((row) => row.taskId).sort()).toEqual([closed, moved].sort());
    expect(await view(t.deps, "dev-a")).toMatchObject({ cards: [] });
    expect(await rowsOf(t, "dev-a")).toEqual([]);
    expect(t.log).toHaveBeenCalledWith(expect.objectContaining({ event: "decisions.index_stale_dropped", removed: true }));
    // A removal that read an older row never removes a newer one.
    const live = await t.waitingTask("dev-a");
    const [row] = await rowsOf(t, "dev-a");
    await t.world.store.put({ item: waitingRowPut({ companyId: ORG, personId: "dev-a", taskId: live, revision: row!.revision + 5, kind: "document", at: "2026-11-15T10:00:00.000Z", nowMs: t.world.clock.now }).item });
    expect(await dropWaitingRow(t.world.store, row!)).toBe(false);
    expect((await rowsOf(t, "dev-a"))[0]!.revision).toBe(row!.revision + 5);
    // Nor one written again AT THE SAME revision after the read (a person made an owner again, the reconcile's repair): the write's own time is held too.
    const [current] = await rowsOf(t, "dev-a");
    await t.world.store.put({ item: waitingRowPut({ companyId: ORG, personId: "dev-a", taskId: live, revision: current!.revision, kind: "document", at: "2026-11-15T10:30:00.000Z", nowMs: t.world.clock.now }).item });
    expect(await dropWaitingRow(t.world.store, current!)).toBe(false);
    expect((await rowsOf(t, "dev-a"))[0]).toMatchObject({ revision: current!.revision, at: "2026-11-15T10:30:00.000Z" });
    // A person who lost the project grant is listed nothing and the row goes.
    t.grants.delete("dev-a|payments");
    expect(await view(t.deps, "dev-a")).toMatchObject({ cards: [] });
    expect(await rowsOf(t, "dev-a")).toEqual([]);
  });

  describe("the reconcile job", () => {
    async function reconcileWorld(options: { backfilled?: boolean } = {}) {
      const t = await setup(options);
      const metric = vi.fn();
      const logs: Array<Record<string, unknown>> = [];
      const service = createDecisionsReconcileService({
        companyId: ORG, store: t.world.store, now: () => t.world.clock.now, log: (entry) => { logs.push(entry); }, metric,
        members: async () => [...t.memberships.entries()].filter(([, member]) => member.companyId === ORG).map(([personId]) => personId),
        principalOf: async (personId) => principalOf(personId),
        reconcilePerson: (caller) => t.deps.reconcilePerson(caller),
      });
      return { t, metric, logs, service };
    }

    it("finds a deliberately removed row, repairs it, and logs the miss with counts only (never a name or an id)", async () => {
      const { t, metric, logs, service } = await reconcileWorld();
      const kept = await t.waitingTask("dev-a");
      const lost = await t.waitingTask("dev-a");
      const theirs = await t.waitingTask("dev-b");
      // The first full cycle finds the index complete.
      expect(await service.pass({ budgetMs: 60_000 })).toMatchObject({ cycleComplete: true, missing: 0, nominated: 3, repaired: 0 });
      expect(logs.some((entry) => entry["event"] === "decisions.index_miss")).toBe(false);
      await t.world.store.delete({ key: waitingRowKey({ companyId: ORG, personId: "dev-a", taskId: lost }) });
      expect((await view(t.deps, "dev-a")).cards.map((card) => card.id)).toEqual([cardOf(kept)]);
      const report = await service.pass({ budgetMs: 60_000 });
      expect(report).toMatchObject({ missing: 1, missingCards: 1, repaired: 1 });
      const miss = logs.find((entry) => entry["event"] === "decisions.index_miss")!;
      expect(miss).toMatchObject({ companyId: ORG, missing: 1, missingCards: 1, repaired: 1 });
      // Counts only: no task id, person id or title anywhere in the log line.
      expect(JSON.stringify(miss)).not.toMatch(new RegExp(`${lost}|${kept}|${theirs}|dev-a|dev-b|health`));
      expect(metric).toHaveBeenCalledWith("DecisionsIndexMiss", 1);
      // The row is back and the card is listed again.
      expect((await view(t.deps, "dev-a")).cards.map((card) => card.id).sort()).toEqual([cardOf(kept), cardOf(lost)].sort());
      expect((await view(t.deps, "dev-b")).cards.map((card) => card.id)).toEqual([cardOf(theirs)]);
    });

    it("the first cycle is the backfill: tasks that waited before the index existed are written without raising the miss alarm, a person at a time across passes if the budget ends", async () => {
      const { t, metric, logs, service } = await reconcileWorld({ backfilled: false });
      const a = await t.waitingTask("dev-a");
      const b = await t.waitingTask("dev-b");
      // As if they had waited since before the index: no rows.
      for (const [person, taskId] of [["dev-a", a], ["dev-b", b]] as const) await t.world.store.delete({ key: waitingRowKey({ companyId: ORG, personId: person, taskId }) });
      // At deploy, before the backfill: the listing reads the person's tasks the old way, so the cards are there (never an empty "waiting on you" while they exist).
      expect((await view(t.deps, "dev-a")).cards.map((card) => card.id)).toEqual([cardOf(a)]);
      expect(t.log).toHaveBeenCalledWith(expect.objectContaining({ event: "decisions.index_not_backfilled" }));
      const report = await service.pass({ budgetMs: 60_000 });
      expect(report).toMatchObject({ backfilling: true, cycleComplete: true, missing: 2, repaired: 2 });
      expect(logs.some((entry) => entry["event"] === "decisions.index_backfill")).toBe(true);
      expect(logs.some((entry) => entry["event"] === "decisions.index_miss")).toBe(false);
      expect(metric).toHaveBeenCalledWith("DecisionsIndexBackfilled", 2);
      expect(metric).not.toHaveBeenCalledWith("DecisionsIndexMiss", expect.anything());
      expect((await view(t.deps, "dev-a")).cards.map((card) => card.id)).toEqual([cardOf(a)]);
      const cursor = await t.world.store.get(reconcileCursorKey(ORG));
      expect(cursor?.["cycles"]).toBe(1);
      expect(typeof cursor?.["backfilledAt"]).toBe("string");
      // After the backfill the listing reads the index: a row removed now is a card left out (until the reconcile repairs it), and the old scan is not read.
      t.log.mockClear();
      await t.world.store.delete({ key: waitingRowKey({ companyId: ORG, personId: "dev-a", taskId: a }) });
      expect(await view(t.deps, "dev-a")).toMatchObject({ cards: [] });
      expect(t.log).not.toHaveBeenCalledWith(expect.objectContaining({ event: "decisions.index_not_backfilled" }));
      // A budget that is already spent reconciles no one, and keeps its place.
      const spent = await service.pass({ budgetMs: 0 });
      expect(spent).toMatchObject({ persons: 0 });
    });

    it("a backfill cycle in which a person could not be reconciled is not the backfill: listings keep reading the old way, and the next cycle tries everyone again", async () => {
      const t = await setup({ backfilled: false });
      const logs: Array<Record<string, unknown>> = [];
      let failing = true;
      const service = createDecisionsReconcileService({
        companyId: ORG, store: t.world.store, now: () => t.world.clock.now, log: (entry) => { logs.push(entry); },
        members: async () => ["dev-a", "dev-b"], principalOf: async (personId) => principalOf(personId),
        reconcilePerson: async (caller) => { if (failing && caller.principal.personId === "dev-a") throw new Error("boom"); return await t.deps.reconcilePerson(caller); },
      });
      const a = await t.waitingTask("dev-a");
      await t.world.store.delete({ key: waitingRowKey({ companyId: ORG, personId: "dev-a", taskId: a }) });
      expect(await service.pass({ budgetMs: 60_000 })).toMatchObject({ cycleComplete: true, failed: 1, backfilling: true });
      expect((await t.world.store.get(reconcileCursorKey(ORG)))?.["backfilledAt"]).toBeUndefined();
      // dev-a's row was never written, and the listing still shows the card.
      expect((await view(t.deps, "dev-a")).cards.map((card) => card.id)).toEqual([cardOf(a)]);
      // A failure in one pass of a cycle that spans several passes holds the backfill too.
      let clock = 0;
      const slow = createDecisionsReconcileService({
        companyId: ORG, store: t.world.store, now: () => clock, log: () => undefined,
        members: async () => ["dev-a", "dev-b"], principalOf: async (personId) => principalOf(personId),
        reconcilePerson: async (caller) => { clock += 40_000; if (failing && caller.principal.personId === "dev-a") throw new Error("boom"); return await t.deps.reconcilePerson(caller); },
      });
      expect(await slow.pass({ budgetMs: 50_000 })).toMatchObject({ persons: 1, failed: 1, cycleComplete: false });
      expect(await slow.pass({ budgetMs: 50_000 })).toMatchObject({ persons: 1, failed: 0, cycleComplete: true });
      expect((await t.world.store.get(reconcileCursorKey(ORG)))?.["backfilledAt"]).toBeUndefined();
      // The person can be read again: the next complete cycle is the backfill.
      failing = false;
      expect(await service.pass({ budgetMs: 60_000 })).toMatchObject({ cycleComplete: true, failed: 0, repaired: 1 });
      expect(typeof (await t.world.store.get(reconcileCursorKey(ORG)))?.["backfilledAt"]).toBe("string");
      expect((await view(t.deps, "dev-a")).cards.map((card) => card.id)).toEqual([cardOf(a)]);
      expect(logs.filter((entry) => entry["event"] === "decisions.reconcile_person_failed")).toHaveLength(1);
    });

    it("a task closed while blocked waits on no one: the reconcile never counts it as a missing row, cycle after cycle", async () => {
      const { t, metric, service } = await reconcileWorld();
      const taskId = await t.waitingTask("dev-a", ORG, { notWaiting: true });
      await blockTaskWorkflow(t.runtime.flow.deps, taskId, (await t.stored(taskId)).revision, "The check failed.");
      await t.runtime.flow.close({ principal: principalOf("dev-a"), client: "test", origin: "app" }, taskId);
      expect((await t.stored(taskId)).state).toBe("BLOCKED");
      for (let cycle = 0; cycle < 2; cycle += 1) expect(await service.pass({ budgetMs: 60_000 })).toMatchObject({ cycleComplete: true, nominated: 0, missing: 0 });
      expect(metric).not.toHaveBeenCalled();
    });

    it("never reads or repairs another company's rows, and a person who is no longer a member is skipped", async () => {
      const { t, service } = await reconcileWorld();
      const other = await t.waitingTask("dev-x", OTHER);
      await t.world.store.delete({ key: waitingRowKey({ companyId: OTHER, personId: "dev-x", taskId: other }) });
      const left = await t.waitingTask("dev-b");
      await t.world.store.delete({ key: waitingRowKey({ companyId: ORG, personId: "dev-b", taskId: left }) });
      t.memberships.delete("dev-b");
      const report = await service.pass({ budgetMs: 60_000 });
      // The other company's person is not this company's member, and a member who left is skipped: neither's row is written.
      expect(report).toMatchObject({ missing: 0, repaired: 0 });
      expect(await rowOf(t, "dev-x", other, OTHER)).toBeUndefined();
      expect(await rowOf(t, "dev-b", left)).toBeUndefined();
    });
  });

  describe("the miss count is not fooled by the ordinary races of a scan", () => {
    it("a card decided while the scan runs (judged waiting, its row removed by the decision before the row read) is no miss: nothing is counted, no row is written, the alarm's metric is never emitted", async () => {
      const t = await setup();
      const taskId = await t.waitingTask("dev-a");
      const who = cardCaller("dev-a");
      const shownDigest = (await view(t.deps, "dev-a")).digests[cardOf(taskId)]!;
      await call(t.deps, who, "POST", `${decisionCardPath(cardOf(taskId))}/evidence-opened`, { requestId: randomUUID(), shownDigest });
      const real = t.world.store.getMany.bind(t.world.store);
      let decided = false;
      const spy = vi.spyOn(t.world.store, "getMany").mockImplementation(async (keys) => {
        // The person approves after the scan judged the task (it waited) and before the scan reads its row.
        if (!decided && keys.some((key) => key.sk === `TASK#${taskId}`)) {
          decided = true;
          expect((await call(t.deps, who, "POST", `${decisionCardPath(cardOf(taskId))}/approve`, { requestId: randomUUID(), shownDigest }))?.statusCode).toBe(200);
        }
        return await real(keys);
      });
      const counts = await t.deps.reconcilePerson(who);
      spy.mockRestore();
      expect(decided).toBe(true);
      expect(counts).toMatchObject({ missing: 0, missingCards: 0, repaired: 0 });
      expect(await rowOf(t, "dev-a", taskId)).toBeUndefined();
    });

    it("a task that waits with no row is still a miss, counted once its row is written and the wait confirmed (a single bad writer pages)", async () => {
      const t = await setup();
      const taskId = await t.waitingTask("dev-a");
      await t.world.store.delete({ key: waitingRowKey({ companyId: ORG, personId: "dev-a", taskId }) });
      expect(await t.deps.reconcilePerson(cardCaller("dev-a"))).toMatchObject({ missing: 1, missingCards: 1, repaired: 1 });
      expect(await rowOf(t, "dev-a", taskId)).toBeDefined();
    });

    it("a wait that ends in the moment after the scan wrote its row (a decision) is no miss either", async () => {
      const t = await setup();
      const taskId = await t.waitingTask("dev-a");
      const who = cardCaller("dev-a");
      const shownDigest = (await view(t.deps, "dev-a")).digests[cardOf(taskId)]!;
      await call(t.deps, who, "POST", `${decisionCardPath(cardOf(taskId))}/evidence-opened`, { requestId: randomUUID(), shownDigest });
      await t.world.store.delete({ key: waitingRowKey({ companyId: ORG, personId: "dev-a", taskId }) });
      const real = t.world.store.put.bind(t.world.store);
      let ended = false;
      const spy = vi.spyOn(t.world.store, "put").mockImplementation(async (request) => {
        const result = await real(request);
        // The person approves right after the scan's row is written: the decision removes the row with the wait.
        if (!ended && request.item.sk === `TASK#${taskId}`) { ended = true; expect((await call(t.deps, who, "POST", `${decisionCardPath(cardOf(taskId))}/approve`, { requestId: randomUUID(), shownDigest }))?.statusCode).toBe(200); }
        return result;
      });
      const counts = await t.deps.reconcilePerson(who);
      spy.mockRestore();
      expect(ended).toBe(true);
      expect(counts).toMatchObject({ missing: 0, missingCards: 0 });
      expect(await rowOf(t, "dev-a", taskId)).toBeUndefined();
    });
  });

  describe("two passes at once (an event delivered twice) cannot write each other's place away", () => {
    it("a pass whose cursor write is overtaken stops and writes nothing more: the end of the backfill another pass wrote stays", async () => {
      const t = await setup({ backfilled: false });
      const base = { companyId: ORG, store: t.world.store, now: () => t.world.clock.now, log: () => undefined, members: async () => ["dev-a"], principalOf: async (personId: string) => principalOf(personId) };
      const quick = createDecisionsReconcileService({ ...base, reconcilePerson: (caller) => t.deps.reconcilePerson(caller) });
      const seen: Array<boolean | undefined> = [];
      const slow = createDecisionsReconcileService({
        ...base,
        // The same pass, started at the same time, runs to its end while this one is inside dev-a's scan, then this one saves its place.
        reconcilePerson: async (caller, scan) => {
          expect(await quick.pass({ budgetMs: 60_000 })).toMatchObject({ cycleComplete: true });
          const place = { phase: "tasks" as const, cursor: "x", read: 25, calls: 1 };
          await scan?.checkpoint?.(place);
          seen.push(scan?.hasRoom?.());
          return { scanned: 0, nominated: 0, cards: 0, missing: 0, missingCards: 0, repaired: 0, renewed: 0, resume: place };
        },
      });
      const report = await slow.pass({ budgetMs: 60_000 });
      // Its checkpoint was refused, so the scan was told to stop (no room), and its final write was refused too.
      expect(seen).toEqual([false]);
      expect(report).toMatchObject({ overtaken: true, cycleComplete: false });
      const cursor = await t.world.store.get(reconcileCursorKey(ORG));
      expect(typeof cursor?.["backfilledAt"]).toBe("string");
      expect(cursor?.["scan"]).toBeUndefined();
      expect(cursor?.["cycles"]).toBe(1);
    });
  });

  describe("a person's scan is resumable (the first person of a pass cannot stall the backfill)", () => {
    /** A company where dev-a has `count` waiting tasks (rows removed: as if they waited before the index), against a clock where each chunk of a scan takes `chunkMs`. */
    async function slowWorld(count: number, chunkMs: number) {
      const t = await setup({ backfilled: false });
      const base = await t.waitingTask("dev-a");
      const taskIds: string[] = [base];
      // The workspace queue allows a few waiting starts, so the rest are copies of the first (each its own task, waiting on dev-a, a second apart).
      const meta = (await t.world.store.get(taskKey(base)))!;
      const indexRow = (await t.world.store.query({ pk: taskIndexKey("dev-a", "", "").pk, limit: 100 })).items.find((entry) => entry["taskId"] === base)!;
      for (let n = 1; n < count; n += 1) {
        const taskId = randomUUID();
        const createdAt = new Date(Date.parse(meta["createdAt"] as string) + n * 1000).toISOString();
        const ownerKey = taskOwnerKey("dev-a", taskId);
        const workflow = { ...(meta["workflow"] as Record<string, unknown>), taskId, ownerId: ownerKey } as unknown as JsonValue;
        await t.world.store.put({ item: { ...meta, ...taskKey(taskId), taskId, createdAt, ownerKey, workflow } });
        await t.world.store.put({ item: { ...indexRow, ...taskIndexKey("dev-a", createdAt, taskId), taskId, createdAt } });
        taskIds.push(taskId);
      }
      for (const taskId of taskIds) await t.world.store.delete({ key: waitingRowKey({ companyId: ORG, personId: "dev-a", taskId }) });
      const bTask = await t.waitingTask("dev-b");
      await t.world.store.delete({ key: waitingRowKey({ companyId: ORG, personId: "dev-b", taskId: bTask }) });
      let clock = t.world.clock.now;
      const chunks: Array<{ at: number; saved: Record<string, unknown> | undefined }> = [];
      const service = createDecisionsReconcileService({
        companyId: ORG, store: t.world.store, now: () => clock, log: () => undefined,
        members: async () => ["dev-a", "dev-b"], principalOf: async (personId) => principalOf(personId),
        reconcilePerson: async (caller, scan) => await t.deps.reconcilePerson(caller, scan === undefined ? undefined : {
          ...scan,
          checkpoint: async (place) => {
            // One chunk of the scan has been done: it took `chunkMs`.
            clock += chunkMs;
            await scan.checkpoint?.(place);
            chunks.push({ at: clock, saved: (await t.world.store.get(reconcileCursorKey(ORG)))?.["scan"] as Record<string, unknown> | undefined });
          },
        }),
      });
      return { t, service, taskIds, bTask, chunks, clock: () => clock };
    }

    it("a person whose scan is longer than a whole pass advances a chunk at a time, saves its place after each chunk, and the backfill completes (no stall at the first person)", async () => {
      // 55 tasks are three pages of 25; each chunk takes 5 s; the pass is the reconcile's 8 s. In one pass: two chunks (the second leaves no room for a third).
      const { t, service, taskIds, bTask, chunks, clock } = await slowWorld(55, 5_000);
      const reports: Array<Record<string, unknown>> = [];
      const passMs: number[] = [];
      for (let pass = 0; pass < 12; pass += 1) {
        const began = clock();
        const report = await service.pass({ budgetMs: DECISIONS_RECONCILE_MAX_MS });
        passMs.push(clock() - began);
        reports.push(report);
        if (report["cycleComplete"] === true) break;
      }
      // The first pass stopped inside dev-a: partial, not advanced past them, and its place saved after EACH chunk (a pass cut dead mid-way still leaves it).
      expect(reports[0]).toMatchObject({ partial: true, cycleComplete: false, persons: 1 });
      expect(chunks[0]!.saved).toMatchObject({ personId: "dev-a", phase: "tasks", read: 25, calls: 1 });
      expect(chunks[1]!.saved).toMatchObject({ personId: "dev-a", phase: "tasks", read: 50, calls: 2 });
      // Every pass did at most its budget plus the one chunk that started inside it: bounded, whatever the person's scan.
      for (const spent of passMs) expect(spent).toBeLessThanOrEqual(DECISIONS_RECONCILE_MAX_MS + 5_000);
      // It did finish, in a few passes, and everyone was reconciled: every row of dev-a and dev-b is back, and the backfill ended.
      expect(reports.at(-1)).toMatchObject({ cycleComplete: true, partial: false, backfilling: true });
      expect(reports.length).toBeGreaterThan(2);
      expect(reports.length).toBeLessThan(12);
      const cursor = await t.world.store.get(reconcileCursorKey(ORG));
      expect(typeof cursor?.["backfilledAt"]).toBe("string");
      expect(cursor?.["scan"]).toBeUndefined();
      for (const taskId of taskIds) expect(await rowOf(t, "dev-a", taskId)).toBeDefined();
      expect(await rowOf(t, "dev-b", bTask)).toBeDefined();
      // Nothing was scanned twice over the passes: the tasks are counted once (a restart from the first page every pass would never finish, and count more).
      expect(reports.reduce((sum, report) => sum + (report["repaired"] as number), 0)).toBe(56);
    });

    it("carries on from the saved place in a cold instance (a new service over the same store), not from the first page", async () => {
      const { t, taskIds, service } = await slowWorld(55, 5_000);
      await service.pass({ budgetMs: DECISIONS_RECONCILE_MAX_MS });
      const saved = (await t.world.store.get(reconcileCursorKey(ORG)))?.["scan"] as { personId: string; phase: string; read: number } | undefined;
      expect(saved).toMatchObject({ personId: "dev-a", phase: "tasks", read: 50 });
      const scans: Array<unknown> = [];
      const cold = createDecisionsReconcileService({
        companyId: ORG, store: t.world.store, now: () => t.world.clock.now, log: () => undefined,
        members: async () => ["dev-a", "dev-b"], principalOf: async (personId) => principalOf(personId),
        reconcilePerson: async (caller, scan) => { scans.push(scan?.resume); return await t.deps.reconcilePerson(caller, scan); },
      });
      await cold.pass({ budgetMs: 60_000 });
      expect(scans[0]).toMatchObject({ personId: "dev-a", phase: "tasks", read: 50, calls: 2 });
      // dev-b starts fresh (nothing to resume), and the cycle ended.
      expect(scans[1]).toBeUndefined();
      expect(await rowOf(t, "dev-a", taskIds[54]!)).toBeDefined();
      expect((await t.world.store.get(reconcileCursorKey(ORG)))?.["scan"]).toBeUndefined();
    });

    it("a saved place of a person who is not next in line (or not a member now) is dropped and never carried onto someone else; an unreadable one is ignored; a pass that does nothing keeps its place", async () => {
      const t = await setup({ backfilled: false });
      const a = await t.waitingTask("dev-a");
      await t.world.store.delete({ key: waitingRowKey({ companyId: ORG, personId: "dev-a", taskId: a }) });
      const resumes: Array<unknown> = [];
      const service = createDecisionsReconcileService({
        companyId: ORG, store: t.world.store, now: () => t.world.clock.now, log: () => undefined,
        members: async () => ["dev-a", "dev-b"], principalOf: async (personId) => principalOf(personId),
        reconcilePerson: async (caller, scan) => { resumes.push(scan?.resume); return await t.deps.reconcilePerson(caller, scan); },
      });
      const put = (row: Record<string, unknown>) => t.world.store.put({ item: { ...reconcileCursorKey(ORG), entityType: "WAITING_RECONCILE_CURSOR", companyId: ORG, cycles: 0, ...row } });
      // A place that belongs to someone who is no longer a member: dev-a is reconciled from the start.
      await put({ scan: { personId: "dev-zz", phase: "tasks", cursor: "x", read: 50, calls: 2 } });
      await service.pass({ budgetMs: 60_000 });
      expect(resumes[0]).toBeUndefined();
      expect((await t.world.store.get(reconcileCursorKey(ORG)))?.["scan"]).toBeUndefined();
      // Unreadable shapes are ignored, never trusted.
      for (const bad of [{ personId: "dev-a", phase: "nope", read: 1, calls: 1 }, { personId: "dev-a", phase: "tasks", read: -1, calls: 1 }, { personId: "dev-a", phase: "tasks", read: 1, calls: 1, cursor: 5 }, "x", 7]) {
        resumes.length = 0;
        await put({ scan: bad });
        await service.pass({ budgetMs: 60_000 });
        expect(resumes[0]).toBeUndefined();
      }
      // A pass that does nothing (a spent budget) keeps the place it was given, never starting the cycle over.
      await put({ after: "dev-a", scan: { personId: "dev-b", phase: "involved", read: 0, calls: 0 } });
      expect(await service.pass({ budgetMs: 0 })).toMatchObject({ persons: 0 });
      expect(await t.world.store.get(reconcileCursorKey(ORG))).toMatchObject({ after: "dev-a", scan: { personId: "dev-b", phase: "involved" } });
    });
  });

  describe("the reconcile rides the notify-deliver pass (no schedule of its own)", () => {
    it("runs after the notices with what is left of the pass, skips when too little is left, and a failure never fails the notices", async () => {
      const order: string[] = [];
      const notices = { pass: async (options: { budgetMs: number }) => { order.push(`notices:${String(options.budgetMs)}`); return { delivered: 1 }; } };
      let clock = 0;
      const logs: Array<Record<string, unknown>> = [];
      const reconcile = { pass: vi.fn(async (options: { budgetMs: number }) => { order.push(`reconcile:${String(options.budgetMs)}`); return { persons: 1 }; }) };
      const wrap = (service: typeof reconcile) => withDecisionsReconcile({ "notify-deliver": { pass: async (options) => { clock += 5_000; return await notices.pass(options); } } }, { reconcile: service, companyId: ORG, now: () => clock, log: (entry) => { logs.push(entry); } })["notify-deliver"]!;
      expect(await wrap(reconcile).pass({ budgetMs: 60_000 })).toEqual({ delivered: 1, decisionsReconcile: { persons: 1 } });
      // At most DECISIONS_RECONCILE_MAX_MS: the run's later companies are given what this one leaves, so the reconcile never takes the rest of the run.
      expect(order).toEqual(["notices:60000", `reconcile:${String(DECISIONS_RECONCILE_MAX_MS)}`]);
      reconcile.pass.mockClear();
      expect(await wrap(reconcile).pass({ budgetMs: 10_000 })).toEqual({ delivered: 1 });
      expect(reconcile.pass).not.toHaveBeenCalled();
      const broken = { pass: async () => { throw new Error("boom"); } };
      expect(await wrap(broken as never).pass({ budgetMs: 60_000 })).toEqual({ delivered: 1 });
      expect(logs).toEqual([{ event: "decisions.reconcile_failed", companyId: ORG, error: "Error" }]);
      // No reconcile wired: the services are returned as they were.
      const same = { "notify-deliver": notices };
      expect(withDecisionsReconcile(same, { reconcile: undefined, companyId: ORG, now: () => 0, log: () => undefined })).toBe(same);
    });
  });

  describe("reads of the decisions list are bounded", () => {
    /** Counts every call to the store, whatever the call. */
    function counting(t: Awaited<ReturnType<typeof setup>>) {
      const calls = { n: 0 };
      for (const method of ["get", "getMany", "query", "queryIndex", "put", "update", "delete", "transact"] as const) {
        const store = t.world.store as unknown as Record<string, (...args: unknown[]) => unknown>;
        const real = store[method]!.bind(t.world.store);
        vi.spyOn(store, method).mockImplementation((...args: unknown[]) => { calls.n += 1; return real(...args); });
      }
      return calls;
    }

    it("a person with 500+ old tasks and 3 waiting: the GET reads in the tens; the old scan (now the reconcile's) read hundreds", async () => {
      const t = await setup({ people: true });
      const crowdIds: string[] = [];
      const base = await t.waitingTask("dev-a");
      crowdIds.push(base);
      const meta = (await t.world.store.get(taskKey(base)))!;
      const indexRow = (await t.world.store.query({ pk: taskIndexKey("dev-a", "", "").pk, limit: 100 })).items.find((entry) => entry["taskId"] === base)!;
      const waiting = [base];
      for (let n = 1; n <= 520; n += 1) {
        const taskId = randomUUID();
        const createdAt = new Date(Date.parse(meta["createdAt"] as string) + n * 1000).toISOString();
        const isWaiting = n % 200 === 0;
        const ownerKey = taskOwnerKey("dev-a", taskId);
        const workflow = { ...(meta["workflow"] as Record<string, unknown>), taskId, ownerId: ownerKey } as unknown as JsonValue;
        await t.world.store.put({ item: { ...meta, ...taskKey(taskId), taskId, createdAt, ownerKey, workflow, ...(isWaiting ? {} : { closedAt: createdAt }) } });
        await t.world.store.put({ item: { ...indexRow, ...taskIndexKey("dev-a", createdAt, taskId), taskId, createdAt } });
        if (isWaiting) { waiting.push(taskId); await t.indexTask(t.runtime.flow.deps, taskId); }
      }
      expect(waiting).toHaveLength(3);
      const calls = counting(t);
      const listed = await view(t.deps, "dev-a");
      expect(listed.cards.map((card) => card.id).sort()).toEqual(waiting.map(cardOf).sort());
      const after = calls.n;
      expect(after).toBeLessThanOrEqual(90);
      // Before this change the same listing walked the person's task index (500 tasks) and judged each; that scan is the reconcile's now, and costs what the request used to.
      calls.n = 0;
      await t.deps.reconcilePerson(cardCaller("dev-a"));
      const before = calls.n;
      expect(before).toBeGreaterThan(5 * after);
      expect(before).toBeGreaterThan(500);
      console.info(`decisions list store calls: before (full scan) ${before}, after (index) ${after}`);
    });

    it("the one-card read (GET /v1/app/decisions/{kind}/{subject}, or ?task=) returns only that card, nothing for a foreign or unknown task, nothing for a decided card, in a few reads", async () => {
      const t = await setup();
      const own = await t.waitingTask("dev-a");
      const second = await t.waitingTask("dev-a");
      const foreign = await t.waitingTask("dev-x", OTHER);
      const who = cardCaller("dev-a");
      const getOne = (path: string, query = "") => routeDecisionCards(t.deps, who, { method: "GET", pathname: path, searchParams: new URLSearchParams(query), body: {} });
      const calls = counting(t);
      const one = DecisionCardsViewSchema.parse((await getOne(decisionCardPath(cardOf(own))))?.body);
      expect(one.cards.map((card) => card.id)).toEqual([cardOf(own)]);
      expect(one.digests[cardOf(own)]).toBe((await view(t.deps, "dev-a")).digests[cardOf(own)]);
      calls.n = 0;
      await getOne(decisionCardPath(cardOf(second)));
      expect(calls.n).toBeLessThanOrEqual(40);
      // By ?task=
      const byTask = DecisionCardsViewSchema.parse((await getOne("/v1/app/decisions", `task=${second}`))?.body);
      expect(byTask.cards.map((card) => card.id)).toEqual([cardOf(second)]);
      // Another company's task, a task of another person, a task that does not exist, a kind the server does not know: nothing.
      await expect(getOne(decisionCardPath(cardOf(foreign)))).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(getOne(decisionCardPath(`approve_plan:${randomUUID()}`))).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(getOne("/v1/app/decisions/nonsense_kind/abc")).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(DecisionCardsViewSchema.parse((await getOne("/v1/app/decisions", `task=${foreign}`))?.body).cards).toEqual([]);
      expect(DecisionCardsViewSchema.parse((await routeDecisionCards(t.deps, cardCaller("dev-m"), { method: "GET", pathname: "/v1/app/decisions", searchParams: new URLSearchParams(`task=${own}`), body: {} }))?.body).cards).toEqual([]);
      await expect(routeDecisionCards(t.deps, cardCaller("dev-m"), { method: "GET", pathname: decisionCardPath(cardOf(own)), searchParams: new URLSearchParams(), body: {} })).rejects.toMatchObject({ code: "NOT_FOUND" });
      // A decided card reads as gone.
      expect((await approve(t.deps, own, who))?.statusCode).toBe(200);
      await expect(getOne(decisionCardPath(cardOf(own)))).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(DecisionCardsViewSchema.parse((await getOne("/v1/app/decisions", `task=${own}`))?.body).cards).toEqual([]);
      // The other card is still there.
      expect(DecisionCardsViewSchema.parse((await getOne(decisionCardPath(cardOf(second))))?.body).cards).toHaveLength(1);
    });
  });
});
