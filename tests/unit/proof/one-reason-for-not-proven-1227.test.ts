// OP-FIX-PROOFWORDS 1227 (item 1): a requirement that is not proven gives ONE reason on every surface of the pull request: its table row, the Proven line's sentence and the "check these" list. The Proven line and the list used to give
// a reason of their own: the default sentence of a pass that shows nothing (a row the table marks proven that the record downgrades), or the words of the doubt behind the pass whatever the record said.
import { describe, expect, it } from "vitest";
import { prVerdictOf } from "@agentx/contracts";
import { partsOf, type Case } from "../../support/doubted-parts-1227.js";
import { requirementsOf } from "../../../packages/broker/src/core/proof/pull-request-layout.js";
import { buildProofSummary } from "../../../packages/broker/src/core/proof/proof-summary.js";

const mock = (id: string) => ({ checkDependencies: new Map([[id, [{ dependencyId: "stripe", trust: "made_by_rovara" as const }]]]) }) as never;
const CASES: Record<string, Case> = {
  "a doubted check alone": {},
  "a measure nobody reviewed": { measured: ["1"], measureReview: "none" },
  "a measure the reviewer disagreed with": { measured: ["1"], measureReview: "disagrees" },
  "a measure that passes without the change": { measured: ["1"], measureCanFail: false },
  "a test whose review failed": { testProves: ["1"], testReview: false },
  "a measured proof beside a doubted check answered by a mock (the table says proven, the record does not)": { measured: ["1"], extra: mock("proposed-1") },
  "a reviewed test answered by a mock beside a doubted check": { testProves: ["1"], extra: mock("proposed-2") },
};

describe("one reason for a requirement that is not proven", () => {
  for (const [name, o] of Object.entries(CASES)) {
    it(name, () => {
      const parts = partsOf(o);
      const record = buildProofSummary({ table: parts.table, claimTexts: parts.claimTexts, checkResults: [], pictures: [] }).requirements[0]!;
      expect(record.status).not.toBe("proven");
      const reason = record.reason!;
      expect(reason).toBeTruthy();
      const verdict = prVerdictOf({ asOf: "2026-12-27T21:00:00Z", checks: [], risk: { level: "low", reasons: [], judged: true }, reviews: { code: "passed", security: "passed", accepted: [], partialDiff: false, sameModel: false }, requirements: requirementsOf(parts) } as never);
      // The table row, the Proven line, and (where the list names the requirement) the list: each says the record's reason.
      expect(parts.render(0).requirements.find((line) => line.startsWith("| 1"))).toContain(reason);
      expect(verdict.lines.proven).toContain(`(${reason})`);
      for (const item of verdict.items.filter((entry) => entry.kind === "requirement_not_proven")) expect(item.lines.join("\n")).toContain(`(${reason})`);
      expect(verdict.lines.proven).not.toContain("nothing shows it would fail without the change");
    });
  }
  it("the downgraded case is among them, and the list still names a requirement with a doubt only when it has one", () => {
    const parts = partsOf(CASES["a measured proof beside a doubted check answered by a mock (the table says proven, the record does not)"]!);
    expect(parts.table.rows[0]!.result).toBe("proven");
    expect(requirementsOf(parts)![0]).toMatchObject({ result: "passed", shown: { state: "not_proven" } });
  });
});
