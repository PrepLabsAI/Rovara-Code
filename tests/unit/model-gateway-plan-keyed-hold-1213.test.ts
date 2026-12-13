// AI behaviour checks (PROMPT-CHECKS-DESIGN-1213 phase 2): the eval hold keyed to the approved PLAN, in place of the project's stored eval spend approval. The grant names the plan (`plan:<digest>`); the approval source is told the task and
// the digest and answers the approval of THAT plan for THAT task. Everything else about the hold (the grant equals the approved spend, the approver's current role, the budget, the key's connection) is unchanged.
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { beforeAll, describe, expect, it } from "vitest";
import { FixedCapsSource } from "../../packages/model-gateway/src/caps.js";
import { EVAL_HOLD_PATH, PLAN_SELECTION_PREFIX, ProductEvalStages, type EvalApproval, type EvalApprovalWant } from "../../packages/model-gateway/src/product-eval.js";
import { handleGateway, type GatewayDependencies } from "../../packages/model-gateway/src/server.js";
import { MemorySink, mint, now } from "./model-gateway-fixture.js";
import { cid, pid, productGateway } from "./model-gateway-product-fixture.js";

const DIGEST = "e".repeat(64);
const SELECTION = `${PLAN_SELECTION_PREFIX}${DIGEST}`;
const grant = (over: Record<string, unknown> = {}) => ({ company: cid, project: pid, selection: SELECTION, role: "maintainer", inputsDigest: DIGEST, provider: "customer", connected: true, maxCalls: 400, maxCostMicros: 4_000_000, ...over });
const approval = (over: Partial<EvalApproval> = {}): EvalApproval => ({ selection: SELECTION, inputsDigest: DIGEST, maxCalls: 400, maxCostMicros: 4_000_000, approver: { personId: "p1", provider: "github" }, ...over });

async function kitOf(answer: (want: EvalApprovalWant | undefined) => EvalApproval | undefined) {
  const wants: Array<EvalApprovalWant | undefined> = [];
  const stages = new ProductEvalStages({
    approvals: { current: async (_iss, _cid, _project, _signal, want) => { wants.push(want); return answer(want); }, roleOf: async () => "maintainer" },
    now: () => now,
  });
  const g = await productGateway({ evalStages: stages, companyCaps: new FixedCapsSource({ task: 1_000_000_000, projectMonth: 1_000_000_000, companyMonth: 1_000_000_000 }) });
  return { g, wants };
}
async function hold(deps: GatewayDependencies, body: unknown) {
  const sink = new MemorySink();
  const bytes = Buffer.from(JSON.stringify(body));
  await handleGateway(deps, { method: "POST", url: EVAL_HOLD_PATH, headers: { "content-type": "application/json", "x-api-key": mint() }, body: (async function* () { yield bytes; })() }, sink);
  return sink;
}

describe("a hold keyed to the approved plan", () => {
  it("tells the approval source the task and the plan's digest, and holds when that plan's approval is the grant", async () => {
    const k = await kitOf((want) => (want?.selection === SELECTION && want.inputsDigest === DIGEST ? approval() : undefined));
    const sink = await hold(k.g.deps, { grant: grant(), calls: 10, costMicros: 100_000 });
    expect(sink.status).toBe(200);
    expect(k.wants).toHaveLength(1);
    expect(k.wants[0]).toMatchObject({ selection: SELECTION, inputsDigest: DIGEST });
    expect(typeof k.wants[0]!.taskId).toBe("string");
  });

  // Kills: a plan hold paid for by the project's old spend approval, or by an approval of another plan.
  it("is refused when the source has no approval of that plan, or answers the project's own spend approval or another plan's", async () => {
    for (const answer of [undefined, approval({ selection: "all-questions" }), approval({ selection: `${PLAN_SELECTION_PREFIX}${"f".repeat(64)}`, inputsDigest: "f".repeat(64) })]) {
      const k = await kitOf(() => answer);
      expect((await hold(k.g.deps, { grant: grant(), calls: 10, costMicros: 100_000 })).status).toBe(422);
    }
  });

  it("is refused when it asks for more than the plan's approval allows", async () => {
    const k = await kitOf(() => approval({ maxCalls: 100, maxCostMicros: 1_000_000 }));
    expect((await hold(k.g.deps, { grant: grant(), calls: 10, costMicros: 100_000 })).status).toBe(422);
  });

  it("an ordinary eval grant asks the source nothing new (no want)", async () => {
    const k = await kitOf(() => approval({ selection: "all-questions" }));
    expect((await hold(k.g.deps, { grant: grant({ selection: "all-questions" }), calls: 10, costMicros: 100_000 })).status).toBe(200);
    expect(k.wants).toEqual([undefined]);
  });
});
