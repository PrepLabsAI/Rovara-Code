// OP-FIX 1227: the person presses Merge through the hosted route (`routeHostedMerge`) on a task whose workspace volume was released and whose preparation made again failed, then succeeded. Merge is never refused as a closed task for it
// (the failure writes no `releasedAt`), it is held while a preparation is under way and a step is due (the existing words), and it merges once when the task waits for its merge.
/* eslint-disable @typescript-eslint/no-explicit-any -- a JSON answer is read field by field */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CODE_SETTINGS, MERGE_NOT_READY_MESSAGES as M, PREPARATION_FAILURES_MAX, SYNC_FAILURES_MAX, WORKER_INVOCATION_FEATURES, WorkflowSnapshotSchema, change, startWorkflowBranchSync, startWorkflowFix, type JsonValue, type Principal } from "@agentx/contracts";
import { hostedMergeDependencies } from "../../packages/broker/src/aws/hosted-merge-deps.js";
import { routeHostedMerge } from "../../packages/broker/src/core-host/hosted-merge-routes.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { startBranchSync } from "../../packages/broker/src/core/build-step/maintain.js";
import { riskOfTask } from "../../packages/broker/src/core/merge/merge.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { createPolicyHookClient } from "../../packages/broker/src/core/policy-hook/client.js";
import { withPolicyHookApprovers } from "../../packages/broker/src/core/policy-hook/approvers.js";
import { dispatchRowItem } from "../../packages/broker/src/core/task-flow/dispatch-rows.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { startRePrepare } from "../../packages/broker/src/core/task-flow/re-prepare.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { recordOperationResult } from "../../packages/broker/src/core/task-flow/results.js";
import { host } from "../support/service-host.js";
import { ORG, TASK_ID } from "../support/merge-world.js";
import { fail, prepared, rePreparations, releasedTask, taskNow, workspaceNow } from "../support/re-prepare-world.js";
import { fakeService, ISSUER, makeKey, settingsFor, signerOf } from "./policy-hook-fixture.js";

const CREATOR = "task-creator", PRESSER = "different-presser";
const person = (personId: string): Principal => ({ companyId: ORG, personId, displayName: personId, provider: "rovara", roles: ["admin"] });
const settings = fixedCodeSettings({ ...DEFAULT_CODE_SETTINGS, allowSelfApproval: true });
const install = makeKey("hosted-install"), hookKey = makeKey("hosted-rules");
const allow = { allow: true, minApprovers: 1, secondPerson: false, selfApproval: true };

/** The hosted install's merge wiring over the fake host: the route reads the task, its pull requests and the host as the real one does. */
async function hostedRouteWorld() {
  const w = await host({ repositories: ["app"], machines: { startingChecks: 2, features: [...WORKER_INVOCATION_FEATURES] } });
  await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set(["ownerKey"], "owner-1"), change.set(["developerId"], CREATOR)] });
  const workspace = workspaceKey(ORG, "ws-1");
  await w.h.store.put({ item: { ...workspace, entityType: "WORKSPACE", id: "ws-1", companyId: ORG, ownerKey: "owner-1" } });
  const merges = w.world.prs.map((pr) => vi.spyOn(pr.model, "merge"));
  await w.world.seedTracking();
  const service = fakeService({ key: hookKey, now: () => w.clock.ms, answer: () => allow });
  const client = createPolicyHookClient({ settings: settingsFor(hookKey), install: { issuer: ISSUER, signer: signerOf(install) }, fetch: service.fetch, now: () => w.clock.ms, audit: w.h.deps.audit });
  w.registry.register("approvers", "rules", withPolicyHookApprovers(w.world.deps.approvers, client, { now: () => w.clock.ms }));
  const reviewerAccount = w.world.prs[0]!.model.accounts.get("priya")!.hostUserId;
  w.registry.register("identity", "test", {
    getPrincipal: async (companyId: string, id: string) => (companyId === ORG && id === CREATOR ? person(CREATOR) : undefined),
    resolveExternalAccount: async (companyId: string, account: { accountId: string }) => (companyId === ORG && account.accountId === reviewerAccount ? person(CREATOR) : undefined),
    accountsOf: async (companyId: string, id: string) => (companyId === ORG && [CREATOR, PRESSER].includes(id) ? [{ provider: "github", tenant: "", accountId: reviewerAccount }] : []),
  } as never);
  const runtime = { companyId: ORG, flow: w.h.flow, ciReporting: { honest: true, ciMode: async () => "their_ci_fix" as const } } as never;
  const shown = { expectedHeads: w.world.prs.map((pr) => ({ repositoryId: pr.repositoryId, number: pr.number, headSha: pr.head })), risk: riskOfTask((await w.world.task()).workflow, []).level, acceptUnchecked: 1 };
  const wiring = (audit: Parameters<typeof hostedMergeDependencies>[0]["audit"]) => hostedMergeDependencies({ runtime, registry: w.registry, settings, defaults: DEFAULT_CODE_SETTINGS, now: () => w.clock.ms, policyHook: true, audit, taskPeople: { documentClient: { send: async () => ({}) }, tableName: "state" } });
  const press = async () => {
    const path = `/v1/app/tasks/${TASK_ID}/merge`;
    const result = await routeHostedMerge({ path, request: { method: "POST", path, headers: {}, body: JSON.stringify({ requestId: randomUUID(), ...shown }) },
      companyId: ORG, principal: person(PRESSER), role: "admin", flow: w.h.deps, audit: w.h.deps.audit, now: () => w.clock.ms, webApp: true,
      wiring: { projectGrantRole: async () => undefined, afterMerge: async () => undefined,
        merge: (audit) => hostedMergeDependencies({ runtime, registry: w.registry, settings, defaults: DEFAULT_CODE_SETTINGS, now: () => w.clock.ms, policyHook: true, audit, taskPeople: { documentClient: { send: async () => ({}) }, tableName: "state" } }) },
    });
    return { status: result.statusCode, body: JSON.parse(result.body) as Record<string, any> };
  };
  return { ...w, merges, press, wiring };
}

/** The route's world with the task's workspace and pull request records the flow reads, then the task's volume released (the state parked-volumes.ts leaves). `w` is the world the task-flow reads take; `h` presses Merge. */
async function releasedHostedTask() {
  const h = await hostedRouteWorld();
  const task = (await readTask(h.h.deps, TASK_ID))!;
  const at = new Date(h.clock.ms).toISOString();
  await h.h.store.put({ item: { ...workspaceKey(ORG, task.workspaceId), entityType: "WORKSPACE", id: task.workspaceId, companyId: ORG, orgId: ORG, ownerKey: "owner-1", projectName: "web", projectRevision: 1, status: "READY", activeOperationId: null, fence: 1, workspaceProject: "web", workspaceCreatedAt: at, createdAt: at, updatedAt: at } });
  await h.h.store.put({ item: { pk: workspaceKey(ORG, task.workspaceId).pk, sk: "DEVELOPER_TASK", entityType: "DEVELOPER_TASK_POINTER", taskId: TASK_ID } });
  h.h.deps.codeHosts ??= h.registry;
  for (const pr of h.world.prs) await h.h.store.put({ item: { ...pullRequestRecordKey(workspaceKey(ORG, task.workspaceId), pr.repositoryId, pr.number), entityType: "PULL_REQUEST", workspaceId: task.workspaceId, repository: pr.repositoryId, repositoryUrl: `https://github.com/acme/${pr.repositoryId}`, number: pr.number, url: pr.model.crUrl(String(pr.number)), state: "open", headBranch: "rovara/test", baseBranch: "main", expectedHeadCommit: pr.head, title: "Change", body: "", createdByOperationId: "11111111-1111-4111-8111-111111111111", updatedAt: at } });
  return { h, w: await releasedTask({ h: h.h, clock: h.clock, task }) };
}
type Released = Awaited<ReturnType<typeof releasedHostedTask>>["w"];

const withoutCard = async (w: Released) => { const { feedbackReview: _card, ...rest } = (await taskNow(w)).workflow!; void _card; return rest; };
const setWorkflow = (w: Released, workflow: unknown) => w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(workflow)) as JsonValue)] });
/** The base branch's merge comes due and meets the released workspace: its preparation is made again. */
const syncDue = async (w: Released) => {
  const due = startWorkflowBranchSync(await withoutCard(w), { repositoryId: "app", number: 1, reason: "behind", now: new Date(w.clock.ms).toISOString() });
  await setWorkflow(w, due);
  await w.h.store.transact([dispatchRowItem(w.h.deps, TASK_ID, due.revision, "SYNC", new Date(w.clock.ms).toISOString())]);
  await startBranchSync(w.h.deps, { taskId: TASK_ID, workflowRevision: due.revision }).catch(() => undefined);
};

describe("Merge pressed on a branch that is behind after Rovara gave up on updating it", () => {
  it("is a person's ask: the hosted merge wiring lets the merge of the base try once more, and the same press again within a minute does not reopen it", async () => {
    const { h, w } = await releasedHostedTask();
    const workflow = (await taskNow(w)).workflow!;
    const head = workflow.pullRequests![0]!.headSha!;
    await setWorkflow(w, WorkflowSnapshotSchema.parse({ ...workflow, syncFailures: { headSha: head, count: SYNC_FAILURES_MAX, preparation: PREPARATION_FAILURES_MAX }, revision: workflow.revision + 1 }));
    const deps = h.wiring(w.h.deps.audit);
    const task = (await deps.host.loadTask(TASK_ID))!;
    await deps.host.requireSyncForMerge!(task);
    const reopened = (await taskNow(w)).workflow!;
    expect(reopened.syncFailures).toEqual({ headSha: head, count: SYNC_FAILURES_MAX - 1, preparation: PREPARATION_FAILURES_MAX - 1 });
    await deps.host.requireSyncForMerge!(task);
    expect((await taskNow(w)).workflow!.revision, "the same ask").toBe(reopened.revision);
    // The try that was let go fails at once (the preparation is made again and fails): the same press repeated within the minute is still the same ask, so the stop stands...
    const stopped = { ...reopened, revision: reopened.revision + 1, syncFailures: { headSha: head, count: SYNC_FAILURES_MAX, preparation: PREPARATION_FAILURES_MAX } };
    await setWorkflow(w, WorkflowSnapshotSchema.parse(stopped));
    await deps.host.requireSyncForMerge!(task);
    expect((await taskNow(w)).workflow, "one ask, one try").toMatchObject({ revision: stopped.revision, syncFailures: { count: SYNC_FAILURES_MAX } });
    // ...and the next ask, minutes later, is one more.
    w.h.clock.advance(5 * 60);
    h.clock.ms += 5 * 60_000;
    await deps.host.requireSyncForMerge!(task);
    expect((await taskNow(w)).workflow!.syncFailures).toMatchObject({ count: SYNC_FAILURES_MAX - 1 });
  });
});

describe("Merge pressed through the hosted route after a failed preparation made again", () => {
  it("is held while the preparation is under way, and merges once after it failed and after the next one succeeded; it is never refused as a closed task", async () => {
    const { h, w } = await releasedHostedTask();
    await syncDue(w);
    const underWay = await h.press();
    expect(underWay.status, "held while a merge of the base is due").not.toBe(200);
    expect(JSON.stringify(underWay.body)).not.toContain(M.taskClosed);
    await fail(w, (await rePreparations(w)).at(-1)!);
    expect(((await taskNow(w)) as { releasedAt?: string }).releasedAt, "the failure never marks the task over").toBeUndefined();
    // The next preparation: due again, prepared this time.
    await syncDue(w);
    await recordOperationResult(w.h.deps, { workspaceId: w.task.workspaceId, operationId: (await rePreparations(w)).at(-1)!.id, fence: (await rePreparations(w)).at(-1)!.fence, status: "SUCCEEDED", outcome: prepared as never });
    expect(await workspaceNow(w)).not.toHaveProperty("volumeReleasedAt");
    const waiting = (await taskNow(w)).workflow!;
    if (waiting.branchSync !== undefined) { const { branchSync: _marker, ...rest } = waiting; void _marker; await setWorkflow(w, { ...rest, state: "WAITING", revision: waiting.revision + 1 }); }
    const merged = await h.press();
    expect(JSON.stringify(merged.body)).not.toContain(M.taskClosed);
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect(h.merges[0]).toHaveBeenCalledTimes(1);
    // A task that was really merged refuses a second press.
    const again = await h.press();
    expect(again.status).not.toBe(200);
    expect(h.merges[0]).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("with the failure the task waits for its merge again and a press merges once, on the same task that held no place", async () => {
    const { h, w } = await releasedHostedTask();
    await syncDue(w);
    await fail(w, (await rePreparations(w)).at(-1)!);
    expect((await taskNow(w)).workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    const pressed = await h.press();
    expect(JSON.stringify(pressed.body)).not.toContain(M.taskClosed);
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(200);
    expect(h.merges[0]).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("a CI fix whose preparation failed is stopped for a person: the press says so in the task's words and never calls the task closed", async () => {
    const { h, w } = await releasedHostedTask();
    await setWorkflow(w, startWorkflowFix(await withoutCard(w), { source: "ci", problems: ["unit"], now: new Date(w.clock.ms).toISOString() }));
    expect(await startRePrepare(w.h.deps, await taskNow(w), await workspaceNow(w))).toBe(true);
    await fail(w, (await rePreparations(w)).at(-1)!);
    expect((await taskNow(w)).workflow).toMatchObject({ state: "BLOCKED" });
    const pressed = await h.press();
    expect(pressed.status).not.toBe(200);
    expect(JSON.stringify(pressed.body)).not.toContain(M.taskClosed);
    expect(h.merges[0]).not.toHaveBeenCalled();
  }, 60_000);
});

