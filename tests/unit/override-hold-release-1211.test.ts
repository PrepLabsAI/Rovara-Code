// Owner decision 2026-12-11, "Release the hold": when the login-bypass gate holds a build for a person (a bypass the one send back did not remove, or a change that could not be read), the people who may decide the task's plan
// (`planDeciderOf`) may release the hold with a typed reason (10 characters or more) naming the findings they saw. Through the REAL registry (hold.release), the REAL build step (`recordBuilt`) and the REAL gate:
//   an approver releases it; a plain member is refused; a stale diff head or findings list, a missing or short reason, a wrong count are refused and nothing is written;
//   the release is in the audit and on the pull request line ("Hold released by <name>: <reason>"); the gate lets the SAME code through and still holds other code or other findings;
//   Slack is told to open the page (it cannot type the reason); the task's view offers the move while the hold stands and not otherwise.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OVERRIDE_REASON_MIN, OVERRIDE_WORDS, WORKFLOW_BLOCK_REASONS, createCandidateManifest, change, type ActionResult, type CandidateManifest } from "@agentx/contracts";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type OperationRecord, type TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { builtLoginBypass } from "../../packages/broker/src/core/build-step/login-bypass-gate.js";
import { holdFindingsDigest, readHold, releaseHold } from "../../packages/broker/src/core/task-flow/hold-release.js";
import { overrideItem, overrideLinesOf, overridesOf, releasedHoldOf } from "../../packages/broker/src/core/task-flow/overrides.js";
import { actionsFor, describeAction, performRegistryAction, type ActionCaller, type ActionEnv } from "../../packages/broker/src/core/task-actions/index.js";
import { projectTaskViewCore, stateOf, type StandingFacts, type StandingWorkflow } from "../../packages/broker/src/core/task-view/index.js";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { randomUUID } from "node:crypto";
import { TEST_COMPANY } from "../support/test-owner.js";

const diff = vi.hoisted(() => ({ read: undefined as undefined | { files: Array<{ repository: string; path: string; loginBypass?: string[] }>; complete: boolean } }));
vi.mock("../../packages/broker/src/core/build-step/changed-files.js", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  reportedDiffRead: async () => diff.read,
}));

const FLAGGED = { repository: "demo", path: "src/auth/session.ts", loginBypass: ["auth_skip_flag"] };
const REASON = "The flag only exists in the demo seed script; reviewed the file.";
const clean = (sha: string): CandidateManifest => createCandidateManifest([{ repositoryId: "demo", commitSha: sha.repeat(40), treeSha: sha.repeat(40), baseCommitSha: "c".repeat(40) }]);

async function fixture() {
  const h = createHarness({ audit: "recording" }); await h.registerProject();
  // A hosted company's access: the person the task runs for is its owner (the asker); nobody else is a maintainer.
  h.deps.access = { ...createOwnerTaskAccess(), canAct: async () => true, ownerActing: async (principal, task) => (principal.personId === h.owner.principal.personId ? { actorId: task.ownerKey } : undefined), projectAdministers: async () => false };
  const start = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Retry payments", workflow: true, workflowPath: "QUICK" });
  const task = (await readTask(h.deps, start.task.taskId))!;
  task.workflow = { ...task.workflow!, revision: task.workflow!.revision + 1, stage: "IMPLEMENT", state: "RUNNING", reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }],
    checkPolicy: { required: [], optional: [], proposed: [], selectedOptionalIds: [], noneReason: "No checks apply" } };
  await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(task.workflow))] });
  const build = async (candidate: CandidateManifest) => {
    const sent = (await readTask(h.deps, task.taskId))!;
    if (sent.workflow!.state !== "RUNNING") {
      sent.workflow = { ...sent.workflow!, revision: sent.workflow!.revision + 1, stage: "IMPLEMENT", state: "RUNNING" };
      await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(sent.workflow))] });
    }
    const fresh = (await readTask(h.deps, task.taskId))!;
    const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
    const operation = { ...workspace, sk: `OPERATION#${randomUUID()}`, id: randomUUID(), entityType: "OPERATION", kind: "task", workflowMode: "IMPLEMENT", workflowRevision: fresh.workflow!.revision,
      companyId: h.deps.companyId, workspaceId: task.workspaceId } as unknown as OperationRecord;
    const ended = { status: "SUCCEEDED" as const, outcome: { kind: "built" as const, result: { checks: { status: "not_verified", notVerifiedReason: "no_checks", source: "none", preambleVersion: "v1", preambleSha256: "a".repeat(64), extraTry: "not_needed", agentClaim: "none", checks: [] }, workflowCandidateRepositories: candidate.repositories, workflowCheckCandidateRepositories: candidate.repositories } } } as never;
    await recordBuilt(h.deps, fresh, operation, ended);
    return (await readTask(h.deps, task.taskId))!;
  };
  // The coding run is over, so the workspace is free for the step the release starts again.
  const free = async (): Promise<void> => { await h.store.update({ key: workspaceKey(h.deps.companyId, task.workspaceId), ops: [change.set("status", "READY"), change.set("activeOperationId", null)] }); };
  /** The task held at the gate: the flagged code a and again b (the one send back is spent). */
  const held = async (): Promise<TaskRecord> => { diff.read = { files: [FLAGGED], complete: true }; await build(clean("a")); const held = await build(clean("b")); await free(); return held; };
  return { ...h, task, build, held, free };
}
type World = Awaited<ReturnType<typeof fixture>>;

const env = (h: World, takesReasons = true): ActionEnv => ({ deps: h.deps, options: {}, ...(takesReasons ? { takesReasons: true as const } : {}) });
const personOf = (h: World, personId: string, companyRole?: ActionCaller["companyRole"]): ActionCaller => ({ principal: { ...h.owner.principal, personId, displayName: `Name of ${personId}`, roles: [] }, companyRole });
const owner = (h: World): ActionCaller => ({ principal: h.owner.principal });
let counter = 0;
const headOf = async (h: World, task: TaskRecord): Promise<string> => (await readHold(h.store, task))!.candidateDigest;
const bindingOf = async (h: World, task: TaskRecord) => ({ revision: task.workflow!.revision, digest: await headOf(h, task) });
const press = async (h: World, task: TaskRecord, extra: Record<string, unknown> = {}) => ({ actionId: "hold.release", taskId: task.taskId, binding: await bindingOf(h, task), requestKey: `hold-${String(++counter)}`, via: "web", ...extra });
const refused = (result: ActionResult): Extract<ActionResult, { status: "refused" }> => { expect(result.status).toBe("refused"); return result as Extract<ActionResult, { status: "refused" }>; };
const confirmOf = async (h: World, caller: ActionCaller, task: TaskRecord): Promise<string> => {
  const described = await describeAction(env(h), caller, { actionId: "hold.release", taskId: task.taskId, binding: await bindingOf(h, task) });
  expect(described).toMatchObject({ status: "ok", confirm: { danger: true } });
  return described.status === "ok" ? described.confirmDigest! : "";
};
const GOOD = { override_reason: REASON, findings_seen: "1" };

describe("hold.release through the registry", () => {
  beforeEach(() => { diff.read = undefined; });

  it("is offered with its two inputs to an approver while the gate holds the build, and the task view names it", async () => {
    const h = await fixture();
    const task = await h.held();
    expect(task.workflow).toMatchObject({ stage: "VERIFY", state: "BLOCKED", blockReason: WORKFLOW_BLOCK_REASONS.loginBypassStopped });
    expect((await actionsFor(env(h), owner(h), task)).map((offer) => offer.id)).toContain("hold.release");
    const described = await describeAction(env(h), owner(h), { actionId: "hold.release", taskId: task.taskId, binding: await bindingOf(h, task) });
    const fields = described.status === "ok" ? described.spec.fields : [];
    expect(fields.find((field) => field.id === "override_reason")).toMatchObject({ kind: "text", required: true, min: OVERRIDE_REASON_MIN });
    expect(fields.find((field) => field.id === "findings_seen")).toMatchObject({ required: true });
    // A surface that cannot type a reason (Slack) is not offered it.
    expect((await actionsFor(env(h, false), owner(h), task)).map((offer) => offer.id)).not.toContain("hold.release");
  });

  it("is not offered when nothing is held", async () => {
    const h = await fixture();
    diff.read = { files: [{ repository: "demo", path: "src/a.ts" }], complete: true };
    const task = await h.build(clean("a"));
    expect((await actionsFor(env(h), owner(h), task)).map((offer) => offer.id)).not.toContain("hold.release");
  });

  it("an approver releases the hold: a row with their name, an audit event, and the step runs again", async () => {
    const h = await fixture();
    const task = await h.held();
    const caller = owner(h);
    const pressed = await performRegistryAction(env(h), caller, await press(h, task, { confirmDigest: await confirmOf(h, caller, task), values: GOOD }));
    expect(pressed, JSON.stringify(pressed)).toMatchObject({ status: expect.stringMatching(/started|done/u) as unknown });
    const rows = await overridesOf(h.store, task.taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "login_bypass", reason: REASON, candidateDigest: await headOf(h, task), files: [{ path: "src/auth/session.ts", kind: "auth_skip_flag" }] });
    expect(rows[0]!.name.length).toBeGreaterThan(0);
    // The line for the pull request of THIS code, and none for other code.
    expect(overrideLinesOf(rows, await headOf(h, task))).toEqual([`Hold released by ${rows[0]!.name}: ${REASON}`]);
    expect(overrideLinesOf(rows, "f".repeat(64))).toEqual([]);
    const audit = h.audit.find((event) => event.action === "task.hold_released");
    expect(audit).toMatchObject({ actor: { id: h.owner.principal.personId }, subject: { id: task.taskId } });
    expect(audit?.details).toMatchObject({ reason: REASON, findings: 1 });
    // The hold is gone: the step ran again.
    const after = (await readTask(h.deps, task.taskId))!;
    expect(after.workflow!.blockReason).not.toBe(WORKFLOW_BLOCK_REASONS.loginBypassStopped);
  });

  it("a plain member (not the asker, no maintainer grant, no admin role) is refused, and nothing is written", async () => {
    const h = await fixture();
    const task = await h.held();
    const member = personOf(h, "member-max", "member");
    expect(refused(await performRegistryAction(env(h), member, await press(h, task, { values: GOOD }))), "member").toMatchObject({ reason: "not_yours", writes: "none" });
    expect((await actionsFor(env(h), member, task)).map((offer) => offer.id)).not.toContain("hold.release");
    expect(await overridesOf(h.store, task.taskId)).toEqual([]);
    expect((await readTask(h.deps, task.taskId))!.workflow!.blockReason).toBe(WORKFLOW_BLOCK_REASONS.loginBypassStopped);
  });

  it("a missing or short reason and a wrong count are refused and nothing is written", async () => {
    const h = await fixture();
    const task = await h.held();
    const caller = owner(h);
    const confirmDigest = await confirmOf(h, caller, task);
    expect(refused(await performRegistryAction(env(h), caller, await press(h, task, { values: GOOD })))).toMatchObject({ reason: "needs_input", writes: "none" }); // no confirm
    for (const values of [{ findings_seen: "1" }, { override_reason: "", findings_seen: "1" }, { override_reason: "too short", findings_seen: "1" }, { override_reason: "z".repeat(401), findings_seen: "1" }, { override_reason: REASON }, { override_reason: REASON, findings_seen: "0" }, { override_reason: REASON, findings_seen: "2" }]) {
      expect(refused(await performRegistryAction(env(h), caller, await press(h, task, { confirmDigest, values }))), JSON.stringify(values)).toMatchObject({ reason: "needs_input", writes: "none" });
    }
    expect(await overridesOf(h.store, task.taskId)).toEqual([]);
    expect((await readTask(h.deps, task.taskId))!.workflow!.blockReason).toBe(WORKFLOW_BLOCK_REASONS.loginBypassStopped);
  });

  it("a stale diff head or revision (the code changed since the person looked) is refused and nothing is written", async () => {
    const h = await fixture();
    const task = await h.held();
    const caller = owner(h);
    const confirmDigest = await confirmOf(h, caller, task);
    // The diff head the person saw is not the code the hold is for now.
    const stale = { ...await press(h, task, { confirmDigest, values: GOOD }), binding: { revision: task.workflow!.revision, digest: "e".repeat(64) } };
    expect(refused(await performRegistryAction(env(h), caller, stale))).toMatchObject({ reason: "stale", writes: "none" });
    // A later revision of the task: the binding names the one before.
    const older = { ...await press(h, task, { confirmDigest, values: GOOD }), binding: { revision: task.workflow!.revision - 1, digest: await headOf(h, task) } };
    expect(refused(await performRegistryAction(env(h), caller, older))).toMatchObject({ writes: "none" });
    expect(await overridesOf(h.store, task.taskId)).toEqual([]);
  });

  it("an unreadable change is held too, and its release names no findings (the person says they saw the file list was unreadable)", async () => {
    const h = await fixture();
    diff.read = { files: [], complete: false };
    const task = await h.build(clean("a"));
    await h.free();
    expect(task.workflow).toMatchObject({ stage: "VERIFY", state: "BLOCKED", blockReason: WORKFLOW_BLOCK_REASONS.loginBypassUnchecked });
    expect(await readHold(h.store, task)).toMatchObject({ unchecked: true, files: [] });
    const caller = owner(h);
    const confirmDigest = await confirmOf(h, caller, task);
    const unseen = refused(await performRegistryAction(env(h), caller, await press(h, task, { confirmDigest, values: { override_reason: REASON, findings_seen: "1" } })));
    expect(unseen).toMatchObject({ writes: "none" });
    expect(await performRegistryAction(env(h), caller, await press(h, task, { confirmDigest, values: { override_reason: REASON, findings_seen: OVERRIDE_WORDS.holdUncheckedValue } }))).toMatchObject({ status: expect.stringMatching(/started|done/u) as unknown });
    expect(await overridesOf(h.store, task.taskId)).toHaveLength(1);
  });
});

describe("an earlier release of other findings on the same code does not swallow a new press", () => {
  beforeEach(() => { diff.read = undefined; });
  it("an 'unchecked' release on a head, then a hold that names findings on that head: the new press writes its own row and audit event", async () => {
    const h = await fixture();
    const task = await h.held();
    const hold = (await readHold(h.store, task))!;
    // An earlier release for the same code that named NO findings (the change could not be read then).
    await h.store.transact([overrideItem({ kind: "login_bypass", taskId: task.taskId, requestId: randomUUID(), personId: "p-earlier", name: "Earlier Person", reason: REASON, at: "2026-12-11T09:00:00.000Z", candidateDigest: hold.candidateDigest, files: [] }, new Date("2026-12-11T09:00:00.000Z"))]);
    const answer = await releaseHold(h.deps, { taskId: task.taskId, requestId: randomUUID(), person: { personId: h.owner.principal.personId, displayName: "Ada" }, expectedRevision: task.workflow!.revision, candidateDigest: hold.candidateDigest, findingsDigest: holdFindingsDigest(hold), reason: REASON });
    expect(answer).toBe("released");
    const rows = await overridesOf(h.store, task.taskId);
    expect(rows.filter((row) => row.files !== undefined && row.files.length > 0)).toHaveLength(1);
    expect(h.audit.filter((event) => event.action === "task.hold_released")).toHaveLength(1);
  });

  it("a repeat of the very same press (same request id) is still a replay and writes nothing twice", async () => {
    const h = await fixture();
    const task = await h.held();
    const hold = (await readHold(h.store, task))!;
    const input = { taskId: task.taskId, requestId: randomUUID(), person: { personId: h.owner.principal.personId, displayName: "Ada" }, expectedRevision: task.workflow!.revision, candidateDigest: hold.candidateDigest, findingsDigest: holdFindingsDigest(hold), reason: REASON };
    expect(await releaseHold(h.deps, input)).toBe("released");
    expect(await releaseHold(h.deps, input)).toBe("replayed");
    expect(await overridesOf(h.store, task.taskId)).toHaveLength(1);
  });
});

describe("the task view puts the release where the person looks", () => {
  const wf = (blockReason: string): StandingWorkflow => ({ stage: "VERIFY", state: "BLOCKED", path: "QUICK", definitionVersion: "1.1.0", revision: 5, blockReason });
  const facts = (blockReason: string): StandingFacts => ({ closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false, workflow: wf(blockReason) });
  const offer = (id: string) => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 5 } }) as never;
  const coreOf = (blockReason: string, offers: string[]) => { const full = facts(blockReason); return projectTaskViewCore({ facts: full, state: stateOf(full), needed: true, actions: offers.map(offer), owner: { id: "dev-1", name: "Ada" }, readerIsOwner: true }); };

  it("a hold for a person makes Release the hold a next move beside Send back, and another stop does not", () => {
    for (const reason of [WORKFLOW_BLOCK_REASONS.loginBypassStopped, WORKFLOW_BLOCK_REASONS.loginBypassUnchecked]) {
      const core = coreOf(reason, ["work.send-back", "hold.release", "task.close"]);
      expect(JSON.stringify(core), reason).toContain("hold.release");
    }
    expect(JSON.stringify(coreOf(WORKFLOW_BLOCK_REASONS.checksBroken, ["work.send-back", "task.close"]))).not.toContain("hold.release");
  });
});

describe("the gate and the worker honour a release for exactly that code and those findings", () => {
  const deps = (store: MemoryDocumentStore) => ({ companyId: TEST_COMPANY, store, log: () => undefined }) as never;
  const task = { taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", workspaceId: "w" } as never;
  const workflow = {} as never;
  const read = (files: Array<{ repository: string; path: string; loginBypass?: string[] }>, complete = true) => async () => ({ files, complete }) as never;
  const release = async (store: MemoryDocumentStore, candidateDigest: string, files: Array<{ path: string; kind: "auth_skip_flag" }>) => {
    await store.transact([overrideItem({ kind: "login_bypass", taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", requestId: randomUUID(), personId: "p", name: "Ada", reason: REASON, at: "2026-12-11T10:00:00.000Z", candidateDigest, files }, new Date("2026-12-11T10:00:00.000Z"))]);
  };
  const FIRST = "a".repeat(64);

  it("lets the released findings through on that code, and still holds other code, other files and unreadable changes", async () => {
    const store = new MemoryDocumentStore();
    await release(store, FIRST, [{ path: "src/auth/session.ts", kind: "auth_skip_flag" }]);
    // The same code and findings: gone.
    expect(await builtLoginBypass(deps(store), task, workflow, FIRST, read([FLAGGED]))).toMatchObject({ record: undefined });
    expect(await builtLoginBypass(deps(store), task, workflow, FIRST, read([FLAGGED]))).not.toHaveProperty("block");
    // Other code (another diff head): judged as ever.
    expect(await builtLoginBypass(deps(store), task, workflow, "b".repeat(64), read([FLAGGED]))).toMatchObject({ block: "added" });
    // Another file in the same code: held.
    expect(await builtLoginBypass(deps(store), task, workflow, FIRST, read([FLAGGED, { repository: "demo", path: "src/auth/other.ts", loginBypass: ["auth_skip_flag"] }]))).toMatchObject({ block: "added" });
    // A change that cannot be read is not passed by a release that named findings.
    expect(await builtLoginBypass(deps(store), task, workflow, FIRST, read([], false))).toMatchObject({ block: "unchecked" });
    expect((await releasedHoldOf(store, "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", FIRST))?.name).toBe("Ada");
    expect(await releasedHoldOf(store, "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", "b".repeat(64))).toBeUndefined();
  });

  it("a findings release does not pass an incomplete diff that still shows the released finding", async () => {
    const store = new MemoryDocumentStore();
    await release(store, FIRST, [{ path: "src/auth/session.ts", kind: "auth_skip_flag" }]);
    expect(await builtLoginBypass(deps(store), task, workflow, FIRST, read([FLAGGED], false))).toMatchObject({ block: "unchecked" });
  });

  it("with no release, nothing changes: the hold stands", async () => {
    const store = new MemoryDocumentStore();
    expect(await builtLoginBypass(deps(store), task, workflow, FIRST, read([FLAGGED]))).toMatchObject({ block: "added" });
  });
});
