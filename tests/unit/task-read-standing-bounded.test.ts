// TASK READ SPEED (standing): the standing step of the task read (`taskStandingFor`) is bounded, and answers what it always answered.
//   - `loadTaskAsOwnerTogether` asks the company's two live questions (`canAct`, `ownerActing`) together and gives the outcome the one-after-the-other `loadTaskAsOwner` gave, in every combination of yes, no and throw;
//   - the merge standing (a read of its own) is asked only for a task whose state offers the merge, and the offers are the ones the old order gave;
//   - the store reads of a standing do not grow with the rows around the task.
import { describe, expect, it } from "vitest";
import { WorkflowSnapshotSchema, type DocumentStore } from "@agentx/contracts";
import { actionsFor, type ActionCaller, type ActionEnv, type MergeHost } from "../../packages/broker/src/core/task-actions/index.js";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { loadTaskAsOwner, loadTaskAsOwnerTogether } from "../../packages/broker/src/core/task-flow/owner-round.js";
import { taskStandingFor } from "../../packages/broker/src/core/task-view/index.js";
import { OWNER_KEY, TASK_ID, blockedReview, code, report, seed, taskOf, type Seeded } from "../support/task-actions-world.js";

const person = (world: Seeded, personId: string, companyRole?: "owner" | "admin" | "member"): ActionCaller => ({ principal: { ...world.h.owner.principal, personId, roles: [] }, ...(companyRole === undefined ? {} : { companyRole }) });
const running = () => WorkflowSnapshotSchema.parse({ ...blockedReview(), stage: "IMPLEMENT", state: "RUNNING", blockReason: undefined });
const waitingForMerge = () => WorkflowSnapshotSchema.parse({
  ...blockedReview({}, [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])]), stage: "WAIT_FOR_MERGE", state: "WAITING", blockReason: undefined,
  pullRequests: [{ repositoryId: "demo", number: 7, url: "https://example.com/pull/7", required: true, state: "OPEN", candidateDigest: code.digest, headSha: "b".repeat(40) }],
});

type Answer = "yes" | "no" | "throw";
const OUTCOMES: Answer[] = ["yes", "no", "throw"];
const BOOM = new Error("the proof could not be read");
const outcomeOf = async (run: () => Promise<{ acting: { actorId: string } }>): Promise<string> => {
  try { return `ok:${(await run()).acting.actorId}`; } catch (error) { return error === BOOM ? "boom" : `refused:${(error as { code?: string }).code ?? "?"}`; }
};

describe("loadTaskAsOwnerTogether: the same outcome as the questions asked one after the other", () => {
  for (const canAct of OUTCOMES) for (const acting of OUTCOMES) {
    it(`canAct ${canAct}, ownerActing ${acting}`, async () => {
      const world = await seed({ workflow: running() });
      const calls: string[] = [];
      world.h.deps.access = {
        ...createOwnerTaskAccess(),
        canAct: async () => { calls.push("canAct"); if (canAct === "throw") throw BOOM; return canAct === "yes"; },
        ownerActing: async () => { calls.push("ownerActing"); if (acting === "throw") throw BOOM; return acting === "yes" ? { actorId: OWNER_KEY } : undefined; },
      };
      const sequential = await outcomeOf(() => loadTaskAsOwner(world.h.deps, world.caller, TASK_ID));
      const sequentialCalls = [...calls];
      calls.length = 0;
      const together = await outcomeOf(() => loadTaskAsOwnerTogether(world.h.deps, world.caller, TASK_ID));
      expect(together).toBe(sequential);
      // Both questions are asked once, together (the sequence skipped the second after a no or a throw from the first; the answer never uses it then).
      expect([...calls].sort()).toEqual(["canAct", "ownerActing"]);
      expect(sequentialCalls.length).toBeGreaterThanOrEqual(1);
    });
  }

  // A question that throws before it returns a promise (not a rejected promise) is still settled with the other and reported in the old order, and the other question's own rejection never escapes unhandled.
  for (const canAct of ["no", "throw"] as const) for (const acting of ["yes", "throw"] as const) {
    it(`a synchronous throw from ownerActing (${acting}) beside canAct ${canAct}: the old outcome, nothing unhandled`, async () => {
      const world = await seed({ workflow: running() });
      const SYNC = new Error("the proof threw at once");
      world.h.deps.access = {
        ...createOwnerTaskAccess(),
        canAct: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); if (canAct === "throw") throw BOOM; return false; },
        ownerActing: ((): Promise<{ actorId: string }> => { if (acting === "throw") throw SYNC; return Promise.resolve({ actorId: OWNER_KEY }); }),
      };
      const unhandled: unknown[] = [];
      const listener = (reason: unknown): void => { unhandled.push(reason); };
      process.on("unhandledRejection", listener);
      const sequential = await outcomeOf(() => loadTaskAsOwner(world.h.deps, world.caller, TASK_ID));
      const together = await outcomeOf(() => loadTaskAsOwnerTogether(world.h.deps, world.caller, TASK_ID));
      await new Promise((resolve) => setTimeout(resolve, 20));
      process.off("unhandledRejection", listener);
      expect(together).toBe(sequential);
      expect(unhandled).toEqual([]);
    });
  }

  it("a script token and another company's task are refused as before, and a deployment with no `ownerActing` takes the plain path", async () => {
    const world = await seed({ workflow: running() });
    const script = { ...world.caller, scriptToken: { permission: "task" } } as never;
    expect(await outcomeOf(() => loadTaskAsOwnerTogether(world.h.deps, script, TASK_ID))).toBe(await outcomeOf(() => loadTaskAsOwner(world.h.deps, script, TASK_ID)));
    expect(await outcomeOf(() => loadTaskAsOwnerTogether(world.h.deps, world.caller, "00000000-0000-4000-8000-000000000000"))).toBe("refused:TASK_NOT_FOUND");
    const plain = { ...createOwnerTaskAccess() };
    delete plain.ownerActing;
    world.h.deps.access = plain;
    expect(await outcomeOf(() => loadTaskAsOwnerTogether(world.h.deps, world.caller, TASK_ID))).toBe(await outcomeOf(() => loadTaskAsOwner(world.h.deps, world.caller, TASK_ID)));
  });
});

describe("the standing asks the company's two live questions together", () => {
  it("canAct and ownerActing are in flight at the same time, and the person is still the owner", async () => {
    const world = await seed({ workflow: running() });
    let inFlight = 0;
    let most = 0;
    const slow = async <T,>(answer: T): Promise<T> => { inFlight += 1; most = Math.max(most, inFlight); await new Promise((resolve) => setTimeout(resolve, 5)); inFlight -= 1; return answer; };
    world.h.deps.access = { ...createOwnerTaskAccess(), canAct: async () => slow(true), ownerActing: async () => slow({ actorId: OWNER_KEY }) };
    const task = await taskOf(world.h);
    const served = await taskStandingFor({ deps: world.h.deps, options: {} }, person(world, "local-owner", "member"), task);
    expect(most).toBe(2);
    expect(served?.standing.actions.map((offer) => offer.id).sort()).toEqual(["task.close", "task.stop"]);
  });
});

describe("the merge standing is asked only where the merge is offered", () => {
  const mergeHost = (allowed: string[], asked: string[]): MergeHost => ({
    standing: async (caller) => { asked.push(caller.principal.personId); return { may: allowed.includes(caller.principal.personId) }; }, readiness: async () => ({ ready: true }), press: async () => undefined,
  });
  const idsOf = (offers: Array<{ id: string }>): string[] => offers.map((offer) => offer.id).sort();

  it("a running task: nobody is asked about the merge, and the offers are those of a host with no merge", async () => {
    const world = await seed({ workflow: running() });
    const task = await taskOf(world.h);
    const asked: string[] = [];
    const caller = person(world, "local-owner", "member");
    const withMerge = await actionsFor({ deps: world.h.deps, options: {}, merge: mergeHost(["local-owner"], asked) }, caller, task);
    const without = await actionsFor({ deps: world.h.deps, options: {} }, caller, task);
    expect(asked).toEqual([]);
    expect(idsOf(withMerge)).toEqual(idsOf(without));
  });

  it("a task that waits for its merge: the host is asked, and only a person it allows is offered the merge", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const task = await taskOf(world.h);
    const asked: string[] = [];
    const env: ActionEnv = { deps: world.h.deps, options: {}, merge: mergeHost(["local-owner"], asked) };
    expect(idsOf(await actionsFor(env, person(world, "local-owner", "member"), task))).toContain("task.merge");
    expect(idsOf(await actionsFor(env, person(world, "someone-else", "member"), task))).not.toContain("task.merge");
    expect(asked).toEqual(["local-owner", "someone-else"]);
    // A host whose merge read throws offers no merge, as before.
    const broken: ActionEnv = { deps: world.h.deps, options: {}, merge: { ...mergeHost([], []), standing: async () => { throw BOOM; } } };
    expect(idsOf(await actionsFor(broken, person(world, "local-owner", "member"), task))).not.toContain("task.merge");
  });
});

describe("the standing's store reads do not grow with the rows around the task", () => {
  /** The store reads of one standing of the running task, counted at the store. */
  async function readsOf(extraRows: number): Promise<number> {
    const world = await seed({ workflow: running() });
    for (let index = 0; index < extraRows; index += 1) {
      await world.h.store.put({ item: { pk: `DEVTASK#${TASK_ID}`, sk: `OWNER_NOTE#${String(index).padStart(6, "0")}`, entityType: "OWNER_NOTE", taskId: TASK_ID, companyId: world.h.deps.companyId } });
    }
    const task = await taskOf(world.h);
    let reads = 0;
    const real: DocumentStore = world.h.deps.store;
    const counted = new Proxy(real, { get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      return property === "get" || property === "query" || property === "batchGet" ? (...args: unknown[]) => { reads += 1; return (value as (...a: unknown[]) => unknown).apply(target, args); } : value;
    } });
    const deps = { ...world.h.deps, store: counted };
    const served = await taskStandingFor({ deps, options: {} }, person(world, "local-owner", "member"), task);
    expect(served?.standing.pill.key).toBe("working");
    return reads;
  }

  it("the same few reads with 1 note or 300 around the task", async () => {
    const few = await readsOf(1);
    const many = await readsOf(300);
    expect(many).toBe(few);
    expect(many).toBeLessThanOrEqual(8);
  });
});
