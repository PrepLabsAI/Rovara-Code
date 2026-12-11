// The plan-decider read basis and the maintainer standing are narrowed to a waiting plan or the person's own decision (the reviewer's narrowing test for lane L).
import { describe, expect, it } from "vitest";
import { WorkflowSnapshotSchema, createWorkflowSnapshot } from "@agentx/contracts";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { decideTaskRead } from "../../packages/broker/src/core/task-flow/read-rule.js";
import { planDecisionInSight } from "../../packages/broker/src/core/task-flow/plan-decider.js";
import { standingOf } from "../../packages/broker/src/core/task-actions/standing.js";
import { taskOwnerKey } from "../../packages/broker/src/developer/task-records.js";
import { OWNER_KEY, NOW, TASK_ID, seed, taskOf } from "../support/task-actions-world.js";

const ASKER = "local-owner";
const MAINTAINER = "maintainer-maya";
const ADMIN = "admin-ada";
const access = (): TaskFlowDeps["access"] => ({
  ...createOwnerTaskAccess(),
  canAct: async (principal) => principal.personId === ASKER,
  canRead: async (principal) => principal.personId === ASKER,
  ownerActing: async (principal, task) => (principal.personId === ASKER ? { actorId: task.ownerKey } : undefined),
  projectAdministers: async (principal) => principal.personId === MAINTAINER,
});
const waiting = () => {
  const base = createWorkflowSnapshot({ taskId: TASK_ID, ownerId: OWNER_KEY, now: NOW, definitionVersion: "1.1.0" });
  const plan = { id: "plan-1", type: "plan", version: 1, sha256: "a".repeat(64), producer: "agentx-worker-untrusted", objectKey: `tasks/${TASK_ID}/plan-1.md`, createdAt: NOW };
  return WorkflowSnapshotSchema.parse({ ...base, stage: "PLAN_REVIEW", state: "WAITING", revision: 4, artifacts: [plan] });
};

async function readAs(workflow: unknown, personId: string, role: "member" | "admin") {
  const w = await seed({ ...(workflow === undefined ? {} : { workflow: workflow as never }), access: access() });
  const task = await taskOf(w.h);
  const principal = { ...w.h.owner.principal, personId, roles: [] };
  const read = await decideTaskRead(w.h.deps, { caller: { principal }, role, read: "task", deciders: true, task }).then(() => "shown", (e: { code?: string }) => `refused:${e.code}`);
  const standing = await standingOf(w.h.deps, { principal, companyRole: role } as never, task);
  return { read, standing: standing?.kind ?? "none", task };
}

describe("reviewer: the decider way is narrowed", () => {
  it("a maintainer and an admin see a task whose plan waits", async () => {
    expect((await readAs(waiting(), MAINTAINER, "member")).read).toBe("shown");
    expect((await readAs(waiting(), ADMIN, "admin")).read).toBe("shown");
    expect((await readAs(waiting(), MAINTAINER, "member")).standing).toBe("reader");
  });
  it("a maintainer (and an admin) never see a task in another state they never decided", async () => {
    const m = await readAs(undefined, MAINTAINER, "member"); // default: a blocked review, not PLAN_REVIEW/WAITING
    expect(m.task.workflow?.stage).not.toBe("PLAN_REVIEW");
    expect(m.read).toBe("refused:TASK_NOT_FOUND");
    expect(m.standing).toBe("none");
    expect((await readAs(undefined, ADMIN, "admin")).read).toBe("refused:TASK_NOT_FOUND");
    // A plain member, waiting plan: refused too.
    expect((await readAs(waiting(), "member-max", "member")).read).toBe("refused:TASK_NOT_FOUND");
  });
  it("planDecisionInSight: a PROJECT_ADMIN decision under the person's own key keeps the task in sight; anyone else's does not", () => {
    const task = { taskId: TASK_ID, workflow: { stage: "IMPLEMENT", state: "RUNNING", decisions: [{ actorId: taskOwnerKey(ADMIN, TASK_ID), actorRole: "PROJECT_ADMIN" }] } };
    expect(planDecisionInSight(task, ADMIN)).toBe("decided");
    expect(planDecisionInSight(task, MAINTAINER)).toBeUndefined();
    expect(planDecisionInSight({ ...task, workflow: { ...task.workflow, decisions: [{ actorId: taskOwnerKey(ADMIN, TASK_ID), actorRole: "TASK_OWNER" }] } }, ADMIN)).toBeUndefined();
    expect(planDecisionInSight({ taskId: TASK_ID, closedAt: NOW, workflow: { stage: "PLAN_REVIEW", state: "WAITING", decisions: [] } }, ADMIN)).toBeUndefined();
  });
});
