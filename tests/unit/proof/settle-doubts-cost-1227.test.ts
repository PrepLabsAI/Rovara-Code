// Review 2 of the doubted-check rule: (1) a table built to decide one row's doubts must not decide the others' in it (eight doubted checks took a minute, and the broker answers nothing meanwhile); (2) a doubt that still holds a part holds
// every requirement above it, also where everything else would let it go.
import { describe, expect, it } from "vitest";
import { DEFAULT_PAGE_MEASURE_POLICY, PROOF_RULES_VERSION, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { rowCountsAsProven } from "../../../packages/broker/src/core/proof/proof-summary.js";
import { buildProofTable, type ProofTableInput } from "../../../packages/broker/src/core/proof/proof-table.js";
import { settleDoubts, type RowPass, type SettledDoubts } from "../../../packages/broker/src/core/proof/settle-doubts.js";

const DIGEST = "d".repeat(64);

/** `count` requirements, each measured in the browser and reviewed, each with a doubted test of its own beside it (`weak`: which also passed on the old code, so the row does not read proven beside it). */
function doubtedEverywhere(count: number, weak = false): ProofTableInput {
  const ids = Array.from({ length: count }, (_, index) => String(index + 1));
  const check = (id: string) => `proposed-${id}`;
  const test = (id: string) => `test/t${id}.test.js::t${id}`;
  const pass = { pass: true, reason: "ok" };
  return {
    plan: {
      schemaVersion: 1, title: "Orders", why: [], notChanging: [], risks: [], decisions: [], claims: ids.map((id) => ({ id, text: `GET /orders/${id} returns the count.` })),
      checks: { proposed: ids.map((id) => ({ id: check(id), label: `test ${id}`, command: { cwd: "app", executable: "vitest", args: ["run", `test/t${id}.test.js`], timeoutSeconds: 60 } })), proves: Object.fromEntries(ids.map((id) => [check(id), [id]])), expectOnBase: Object.fromEntries(ids.map((id) => [check(id), "fail"])) },
      provesTests: Object.fromEntries(ids.map((id) => [id, [test(id)]])),
    } as unknown as PlanDocument,
    checkResults: ids.map((id) => ({ checkId: check(id), label: `test ${id}`, status: "PASS" })) as never, scenarioRows: [], candidateDigest: DIGEST, recordedCheckIds: ids.map(check),
    checkBaseRuns: Object.fromEntries(ids.map((id) => [check(id), "failed"])), doubtedCheckIds: ids.map(check),
    testProof: {
      schemaVersion: 1, candidateDigest: DIGEST, status: "checked", note: "completed", changedTests: { added: count, changed: 0, deleted: 0 }, durationMs: 1, proofRules: PROOF_RULES_VERSION,
      items: ids.map((id, index) => ({ checkId: `readiness:${String(index)}`, label: `test ${id}`, granularity: "test", test: test(id), ...(weak ? { verdict: "does_not_prove", reason: "passed_on_old" } : { verdict: "proves_change", reason: "assertion_failed_on_old" }) })),
    } as never,
    pageMeasures: ids.map((id) => ({ claimId: id, result: "proven", reason: "measured_failed_before_passes_now", checkIds: [`pm${id}`], policyId: DEFAULT_PAGE_MEASURE_POLICY.id })) as never,
    testRules: {
      reviews: Object.fromEntries(ids.map((id) => [testReviewKeyForRequirement(check(id), id), { ran: true, verdict: { checks: pass, failsForRightReason: pass, real: pass }, scoped: true }])) as never,
      testSources: ids.map((id) => ({ path: `test/t${id}.test.js`, source: `test("t${id}", () => { assert.equal(count("/orders/${id}"), 3); });` })), changedSources: ["src/orders.js"],
    },
  };
}

describe("deciding many doubts", () => {
  for (const weak of [false, true]) it(`eight doubted checks${weak ? ", each weak itself," : ""} on eight requirements are decided at once, each requirement by its own proof`, () => {
    const input = doubtedEverywhere(8, weak);
    // Counted, not timed: the plan's claims are read once per table built.
    let tables = 0;
    const claims = input.plan.claims;
    const plan = { ...input.plan };
    Object.defineProperty(plan, "scenarioProves", { enumerable: true, get: () => { tables += 1; return undefined; } });
    const { rows } = buildProofTable({ ...input, plan: { ...plan, claims } });
    expect(rows.map((row) => [row.claimId, rowCountsAsProven(row)])).toEqual(claims.map((claim) => [claim.id, true]));
    expect(tables).toBeLessThan(200);
    const started = performance.now();
    buildProofTable(doubtedEverywhere(8, weak));
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 120_000);
});

describe("a doubt that still holds a part", () => {
  const passes = (): RowPass[] => [{ checkId: "proposed-1", doubted: true, replyReason: undefined, item: { kind: "check", label: "t", state: "passed", notProvenReason: "doubted_by_plan_check" } }];
  const row = { claimId: "1", proven: true, covered: new Set(["1", "1.1"]), planned: ["1"], proves: { "proposed-1": ["1", "1.1"] }, evidence: [], resultOf: () => undefined };
  const input = doubtedEverywhere(1);
  const table = () => ({ rows: [{ claimId: "1", requirement: "r", evidence: [], result: "proven" as const }], reviewedOwn: new Set(["1"]) });
  const settled = (held: readonly string[]): SettledDoubts => ({ held: new Map([["1.1", new Set(held)]]), aside: new Map() });
  it("holds its parent, whatever proof the parent has of its own", () => {
    const held = passes();
    expect(settleDoubts(input, held, row, settled(["proposed-1"]), table)).toEqual({ notes: [] });
    expect(held[0]!.item.notProvenReason).toBe("doubted_by_plan_check");
  });
  it("and lets it go when the part's own doubt was set aside", () => {
    const free = passes();
    expect(settleDoubts(input, free, row, settled([]), table).notes).toHaveLength(1);
    expect(free[0]!.item).toMatchObject({ doubtSetAside: true });
  });
  it("a measurement whose reason this code does not know holds, never lets go", () => {
    const measured = (reason: string) => ({ ...input, testProof: { ...input.testProof!, items: [{ ...input.testProof!.items[0]!, reason }] } }) as ProofTableInput;
    const [known, unknown] = [passes(), passes()];
    expect(settleDoubts(measured("timed_out"), known, row, settled([]), table).notes).toHaveLength(1);
    expect(settleDoubts(measured("a_new_reason"), unknown, row, settled([]), table)).toEqual({ notes: [] });
    expect(unknown[0]!.item.notProvenReason).toBe("doubted_by_plan_check");
  });
  it("no test proof at all, also with no code named, hides nothing", () => {
    for (const candidateDigest of [DIGEST, undefined]) expect(rowCountsAsProven(buildProofTable({ ...input, testProof: undefined, candidateDigest }).rows[0]!)).toBe(true);
  });
  it("the row the table without the check does not prove keeps its doubt, and so does one with another open reason there", () => {
    for (const other of [{ result: "passed" as const, evidence: [] }, { result: "proven" as const, evidence: [{ kind: "check" as const, label: "o", state: "passed" as const, notProvenReason: "made_by_rovara" as const }] }]) {
      const kept = passes();
      expect(settleDoubts(input, kept, row, settled([]), () => ({ rows: [{ claimId: "1", requirement: "r", ...other }], reviewedOwn: new Set(["1"]) }))).toEqual({ notes: [] });
      expect(kept[0]!.item.doubtSetAside).toBeUndefined();
    }
  });
});
