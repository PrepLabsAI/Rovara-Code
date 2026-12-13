// PLAN-DECIDER (owner decision 2026-12-11): a plan can be approved, sent back with "Ask for changes" or rejected by the person who asked, a maintainer of the task's project, or an owner or admin of the company. Everyone
// else is refused. High risk plans still need the confirm step. ONE function (`planDeciderOf`) is the rule for every surface; this file tests it and the registry that asks it (the web door, the Slack buttons and the chat all press the registry),
// on the W0 fakes with a hosted company's access (the owner rule, the live project administrator read), one person per case:
//   the asker, a maintainer and a company admin decide; a plain member, a maintainer whose grant was removed, another company's admin and a script key do not;
//   the person recorded as deciding is the one who pressed (their own key, as the project's administrator), never the asker;
//   a high risk plan still asks for the line on why and the yes to the confirm, for a maintainer as for the asker;
//   no surface keeps a copy of the rule.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WorkflowSnapshotSchema, createWorkflowSnapshot, type ActionResult } from "@agentx/contracts";
import { TASK_ACTION_ENTRIES, actionsFor, describeAction, performRegistryAction, type ActionCaller, type ActionEnv, type PlanHost } from "../../packages/broker/src/core/task-actions/index.js";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { planDeciderOf } from "../../packages/broker/src/core/task-flow/plan-decider.js";
import { taskOwnerKey } from "../../packages/broker/src/developer/task-records.js";
import { OWNER_KEY, NOW, TASK_ID, seed, taskOf, type Seeded } from "../support/task-actions-world.js";

const ASKER = "local-owner";
const MAINTAINER = "maintainer-maya";
const ADMIN = "admin-ada";
const MEMBER = "member-max";
const REMOVED = "removed-rex";

/** A hosted company's access: the person the task runs for is its owner; a maintainer is whoever the project's administrator read names; everyone in the company may read. */
const maintainers = new Set<string>([MAINTAINER]);
const hostedAccess = (): TaskFlowDeps["access"] => ({
  ...createOwnerTaskAccess(), canAct: async () => true,
  ownerActing: async (principal, task) => (principal.personId === ASKER ? { actorId: task.ownerKey } : undefined),
  projectAdministers: async (principal) => maintainers.has(principal.personId),
});

const waiting = () => {
  const base = createWorkflowSnapshot({ taskId: TASK_ID, ownerId: OWNER_KEY, now: NOW, definitionVersion: "1.1.0" });
  const plan = { id: "plan-1", type: "plan", version: 1, sha256: "a".repeat(64), producer: "agentx-worker-untrusted", objectKey: `tasks/${TASK_ID}/plan-1.md`, createdAt: NOW };
  return WorkflowSnapshotSchema.parse({ ...base, stage: "PLAN_REVIEW", state: "WAITING", revision: 4, artifacts: [plan] });
};
const BINDING = { revision: 4, digest: "a".repeat(64) };
const world = (): Promise<Seeded> => seed({ workflow: waiting(), access: hostedAccess() });
const personOf = (w: Seeded, personId: string, companyRole?: ActionCaller["companyRole"]): ActionCaller => ({ principal: { ...w.h.owner.principal, personId, roles: [] }, companyRole });
const host = (extra: Partial<PlanHost> = {}, facts: Partial<Awaited<ReturnType<PlanHost["facts"]>> & object> = {}) => {
  const decide = vi.fn(async () => ({ status: "decided" as const }));
  const plan: PlanHost = { facts: async () => ({ risk: "low", riskReasons: [], reasonRequired: false, ...facts }), decide, ...extra };
  return { plan, decide };
};
const envOf = (w: Seeded, plan: PlanHost): ActionEnv => ({ deps: w.h.deps, options: {}, plan });
let counter = 0;
const press = (actionId: string, extra: Record<string, unknown> = {}) => ({ actionId, taskId: TASK_ID, binding: BINDING, requestKey: `plan-decider-${String(++counter)}`, via: "slack", ...extra });
const refused = (result: ActionResult): Extract<ActionResult, { status: "refused" }> => { expect(result.status).toBe("refused"); return result as Extract<ActionResult, { status: "refused" }>; };
const PLAN_MOVES = ["plan.approve", "plan.request-changes", "plan.reject"] as const;
const VALUES = { reason: "Because." };

describe("who may decide a plan: the asker, a project maintainer, a company owner or admin", () => {
  it("is offered all three plan moves, and each press decides as the person who pressed", async () => {
    for (const [who, role] of [[ASKER, "member"], [MAINTAINER, "member"], [ADMIN, "admin"], ["owner-olga", "owner"]] as const) {
      const w = await world();
      const { plan, decide } = host();
      const env = envOf(w, plan);
      const caller = personOf(w, who, role);
      const offered = (await actionsFor(env, caller, await taskOf(w.h))).map((offer) => offer.id);
      expect(offered, `${who} is offered the plan moves`).toEqual(expect.arrayContaining([...PLAN_MOVES]));
      expect(await performRegistryAction(env, caller, press("plan.approve"))).toEqual({ status: "started" });
      expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "approve", caller: expect.objectContaining({ principal: expect.objectContaining({ personId: who }) as unknown }) as unknown }));
      expect(await performRegistryAction(env, caller, press("plan.request-changes", { values: VALUES }))).toEqual({ status: "done" });
      expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "request_changes", reason: "Because." }));
      expect(await performRegistryAction(env, caller, press("plan.reject", { values: VALUES }))).toEqual({ status: "done" });
      expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "reject", reason: "Because." }));
      expect(decide).toHaveBeenCalledTimes(3);
    }
  });

  it("refuses a plain member (a reader: not yours), and writes nothing", async () => {
    const w = await world();
    const { plan, decide } = host();
    const env = envOf(w, plan);
    const member = personOf(w, MEMBER, "member");
    expect((await actionsFor(env, member, await taskOf(w.h))).map((offer) => offer.id)).not.toEqual(expect.arrayContaining(["plan.approve"]));
    for (const id of PLAN_MOVES) expect(refused(await performRegistryAction(env, member, press(id, { values: VALUES }))), id).toMatchObject({ code: "FORBIDDEN", reason: "not_yours", writes: "none" });
    expect(decide).not.toHaveBeenCalled();
  });

  it("refuses a maintainer whose grant was removed, and a company admin who is no longer a member", async () => {
    const w = await world();
    const { plan, decide } = host();
    const env = envOf(w, plan);
    const caller = personOf(w, MAINTAINER, "member");
    expect(await performRegistryAction(env, caller, press("plan.approve"))).toEqual({ status: "started" });
    // The grant is removed: the administrator read is live, so the next press is refused.
    maintainers.delete(MAINTAINER);
    try {
      expect((await actionsFor(env, caller, await taskOf(w.h))).map((offer) => offer.id)).not.toContain("plan.approve");
      for (const id of PLAN_MOVES) expect(refused(await performRegistryAction(env, caller, press(id, { values: VALUES }))), id).toMatchObject({ reason: "not_yours", writes: "none" });
    } finally { maintainers.add(MAINTAINER); }
    // A removed company admin has no company role (the live membership read gives none) and no grant.
    const removed = personOf(w, ADMIN, undefined);
    for (const id of PLAN_MOVES) expect(refused(await performRegistryAction(env, removed, press(id, { values: VALUES }))), id).toMatchObject({ reason: "not_yours", writes: "none" });
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("refuses another company's admin as a missing task, and a key, whatever their role", async () => {
    const w = await world();
    const { plan, decide } = host();
    const env = envOf(w, plan);
    const foreign: ActionCaller = { principal: { ...w.h.owner.principal, personId: ADMIN, roles: [], companyId: "another-company" }, companyRole: "admin" };
    for (const id of PLAN_MOVES) expect(refused(await performRegistryAction(env, foreign, press(id, { values: VALUES }))), id).toMatchObject({ code: "TASK_NOT_FOUND", reason: "not_found", writes: "none" });
    const key: ActionCaller = { ...personOf(w, ADMIN, "admin"), scriptToken: { permissions: ["read"], projects: ["payments"] } as never };
    for (const id of PLAN_MOVES) expect(refused(await performRegistryAction(env, key, press(id, { values: VALUES }))), id).toMatchObject({ reason: "not_found", writes: "none" });
    expect(decide).not.toHaveBeenCalled();
  });

  it("still asks a maintainer for the line on why and the yes to the confirm on a high risk plan (as it asks the asker)", async () => {
    const w = await world();
    const { plan, decide } = host({ decidesHighRisk: true }, { risk: "high", riskReasons: ["It opens a new door."] });
    const env = envOf(w, plan);
    for (const who of [MAINTAINER, ASKER]) {
      const caller = personOf(w, who, "member");
      const described = await describeAction(env, caller, { actionId: "plan.approve", taskId: TASK_ID, binding: BINDING });
      expect(described, who).toMatchObject({ status: "ok", confirm: { danger: true } });
      const digest = described.status === "ok" ? described.confirmDigest! : "";
      // No confirm, no reason, a confirm but no reason: each writes nothing.
      expect(refused(await performRegistryAction(env, caller, press("plan.approve"))), `${who}: no confirm`).toMatchObject({ reason: "needs_input", writes: "none" });
      expect(refused(await performRegistryAction(env, caller, press("plan.approve", { confirmDigest: digest }))), `${who}: no reason`).toMatchObject({ reason: "needs_input", writes: "none" });
    }
    expect(decide).not.toHaveBeenCalled();
    const caller = personOf(w, MAINTAINER, "member");
    const described = await describeAction(env, caller, { actionId: "plan.approve", taskId: TASK_ID, binding: BINDING });
    const digest = described.status === "ok" ? described.confirmDigest! : "";
    expect(await performRegistryAction(env, caller, press("plan.approve", { confirmDigest: digest, values: { reason: "Reviewed the door." } }))).toEqual({ status: "started" });
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ outcome: "approve", reason: "Reviewed the door." }));
  });
});

describe("the one function, `planDeciderOf`", () => {
  const taskOfWorld = async (w: Seeded) => await taskOf(w.h);

  it("names why each person may decide, and records the one who pressed: the asker as the owner, anyone else as the project's administrator under their own key", async () => {
    const w = await world();
    const task = await taskOfWorld(w);
    const asker = await planDeciderOf(w.h.deps, personOf(w, ASKER, "member"), task);
    expect(asker).toMatchObject({ basis: "task-owner", actor: { actorId: OWNER_KEY, role: "TASK_OWNER" } });
    const maintainer = await planDeciderOf(w.h.deps, personOf(w, MAINTAINER, "member"), task);
    expect(maintainer).toMatchObject({ basis: "project-maintainer", actor: { actorId: taskOwnerKey(MAINTAINER, TASK_ID), role: "PROJECT_ADMIN" } });
    const admin = await planDeciderOf(w.h.deps, personOf(w, ADMIN, "admin"), task);
    expect(admin).toMatchObject({ basis: "company-admin", actor: { actorId: taskOwnerKey(ADMIN, TASK_ID), role: "PROJECT_ADMIN" } });
    expect(await planDeciderOf(w.h.deps, personOf(w, "owner-olga", "owner"), task)).toMatchObject({ basis: "company-admin" });
    // Who pressed is never the asker: a maintainer or an admin is recorded under a key that is not the task's owner id, and carries no owner authority.
    for (const found of [maintainer, admin]) { expect(found!.actor.actorId).not.toBe(OWNER_KEY); expect(found!.authority).toBeUndefined(); }
  });

  it("is no one for a member, a maintainer who lost the grant, another company's admin, a key, and a read that fails", async () => {
    const w = await world();
    const task = await taskOfWorld(w);
    expect(await planDeciderOf(w.h.deps, personOf(w, MEMBER, "member"), task)).toBeUndefined();
    expect(await planDeciderOf(w.h.deps, personOf(w, MEMBER, undefined), task)).toBeUndefined();
    expect(await planDeciderOf(w.h.deps, personOf(w, REMOVED, "auditor" as never), task)).toBeUndefined();
    expect(await planDeciderOf(w.h.deps, { principal: { ...w.h.owner.principal, personId: ADMIN, roles: [], companyId: "another-company" }, companyRole: "admin" }, task)).toBeUndefined();
    expect(await planDeciderOf(w.h.deps, { ...personOf(w, ADMIN, "admin"), scriptToken: {} }, task)).toBeUndefined();
    // A task of another company is nobody's.
    expect(await planDeciderOf(w.h.deps, personOf(w, ADMIN, "admin"), { ...task, companyId: "another-company" })).toBeUndefined();
    // A read that fails is not a maintainer, and not an owner.
    const failing: TaskFlowDeps = { ...w.h.deps, access: { ...hostedAccess(), projectAdministers: async () => { throw new Error("people unreadable"); }, ownerActing: async () => { throw new Error("people unreadable"); } } };
    expect(await planDeciderOf(failing, personOf(w, MAINTAINER, "member"), task)).toBeUndefined();
    expect(await planDeciderOf(failing, personOf(w, ASKER, "member"), task)).toBeUndefined();
    // A company admin is enough by their live role alone, even when the People reads fail.
    expect(await planDeciderOf(failing, personOf(w, ADMIN, "admin"), task)).toMatchObject({ basis: "company-admin" });
  });

  it("keeps Code's own rule where the host gives no owner rule: the install's owner or the person the task runs for", async () => {
    const w = await seed({ workflow: waiting() });
    const task = await taskOf(w.h);
    expect(await planDeciderOf(w.h.deps, { principal: w.h.owner.principal }, task)).toMatchObject({ basis: "task-owner", actor: { role: "TASK_OWNER" } });
    expect(await planDeciderOf(w.h.deps, { principal: { ...w.h.owner.principal, personId: MEMBER, roles: [] } }, task)).toBeUndefined();
  });
});

describe("every surface asks the one function, and none keeps a copy of the rule", () => {
  const read = (path: string): string => readFileSync(join(import.meta.dirname, "../..", path), "utf8");

  it("the three plan entries are the plan-decider rule, and no other entry is", () => {
    // The two overrides (owner decision 2026-12-11) and "Design first" on a Quick plan (the second design review decision point) are decided by the same people, by the same function; so are PROMPT-CHECKS' three plan-card moves (add, edit and delete an AI behaviour check, 12-13), which change what approving the plan approves.
    expect(TASK_ACTION_ENTRIES.filter((entry) => entry.who === "plan-decider").map((entry) => entry.id).sort()).toEqual([...PLAN_MOVES, "plan.approve-anyway", "hold.release", "design.first", "prompt_check.add", "prompt_check.delete", "prompt_check.edit"].sort());
    // Stop keeps its own rule, and the other moves stay the owner's.
    expect(TASK_ACTION_ENTRIES.find((entry) => entry.id === "task.stop")!.who).toBe("owner-or-admin");
    expect(TASK_ACTION_ENTRIES.find((entry) => entry.id === "task.close")!.who).toBe("owner");
  });

  it("the registry (web door, Slack buttons), the approval gate's checks, the web decision and its replay, the approvers point and the task page's read all ask planDeciderOf", () => {
    expect(read("packages/broker/src/core/task-actions/standing.ts")).toContain("planDeciderOf(");
    // The gate's workflow subject and the web decision take who decides from the host's rule, which is the one function.
    expect(read("packages/broker/src/core-host/deployed-decisions.ts").match(/planDeciderOf\(/gu)?.length).toBe(2);
    expect(read("packages/broker/src/aws/core-engine-root.ts")).toContain("planDeciderOf(");
    expect(read("packages/broker/src/core/task-flow/read-rule.ts")).toContain("planDeciderOf(");
    // The approvers point asks it for a document's proof and a chat press.
    expect(read("packages/broker/src/core-host/hosted-approvers.ts")).toContain("isDocumentKind(kind) && options.planDecider");
    expect(read("packages/broker/src/core-host/hosted-chat-approval.ts")).toContain("deps.planDecider");
  });
});
