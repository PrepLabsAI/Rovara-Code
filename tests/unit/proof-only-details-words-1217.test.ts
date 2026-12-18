// Batch SC (E2E-C r16c7 issue 4, "W5"): when the only requirements not proven are implementation details, the merge card says "Ready to merge - 1 of 1 behaviour proven (1 implementation detail not proven)". Every other
// place that words the same proof says the same: the requirements sentence (list rows, Slack, Linear, ticket replies, the pull request check text), the merge box line and the box's own sentence. Never "Not proven: 1 of 2 requirements
// proven. Ask for more checks." beside "Ready to merge". The cases are generated, so no one record is what the words are fitted to.
import { describe, expect, it } from "vitest";
import {
  mergeAskOf, mergeBoxProofWords, prVerdictOf, readOnlyChecksProofWords, proofLevelFor, proofLine, proofLineForChannels, proofRequirementsSentence, proofSafeSentence, rovaraCheckOf, rovaraProofOf,
  type PrVerdictInput, type ProofRequirement, type ProofSummary, type TaskView, type VerdictRequirement,
} from "../../packages/contracts/src/index.js";
import { mergeBoxProofLine } from "../../packages/broker/src/core-host/app/attention.js";
import { proofLine as notifierProofLine } from "../../packages/broker/src/core/notifier/render.js";

const behaviour = (id: string, status: ProofRequirement["status"] = "proven"): ProofRequirement => ({ id, text: `Behaviour ${id}`, status, ...(status === "proven" ? { provenBy: "test" as const } : {}), evidence: status === "proven" ? [{ kind: "check", label: "A check", link: "" }] : [] });
const detail = (id: string, status: ProofRequirement["status"] = "not_proven"): ProofRequirement => ({ ...behaviour(id, status), text: `Detail ${id}`, implementationDetail: true });
const pass = { name: "Unit tests", result: "pass" as const, link: "" };
const summaryOf = (requirements: ProofRequirement[], checks: ProofSummary["checks"] = [pass]): ProofSummary => ({ level: proofLevelFor(requirements, checks), requirements, checks, pictures: [], notChecked: [] });

const DETAIL_WORDS = /\(\d+ implementation details? not proven\)/u;

describe("only implementation details are not proven: every wording of the proof agrees with the Ready card", () => {
  const record = summaryOf([behaviour("1"), detail("1.1")]);

  it("the card is Ready, and the requirements sentence says the same count in the card's words", () => {
    expect(mergeAskOf(record)).toMatchObject({ state: "proven", headline: "Ready to merge · 1 of 1 behaviour proven (1 implementation detail not proven)" });
    expect(proofRequirementsSentence(record)).toBe("Proven: 1 of 1 behaviour (1 implementation detail not proven).");
  });

  it("the merge box says it and offers no 'Ask for more checks'", () => {
    expect(mergeBoxProofWords(record)).toEqual({ sentence: "Proven 1 of 1 behaviour (1 implementation detail not proven)", canAskForChecks: false });
    const line = mergeBoxProofLine(record);
    expect(line).toBe("Proof: Proven 1 of 1 behaviour (1 implementation detail not proven). Proven: test - A check. Checks: 1 passed.");
    expect(line).not.toMatch(/Not proven|Ask for more checks/u);
  });

  it("the list-row, Slack, Linear and ticket line (`proofLine`, `proofLineForChannels`, the notifier's own) begin with it", () => {
    expect(proofLine(record).startsWith("Proven: 1 of 1 behaviour (1 implementation detail not proven).")).toBe(true);
    expect(proofLineForChannels(record)).toBe("Proven: 1 of 1 behaviour (1 implementation detail not proven). Proven: test.");
    const view = { proof: record, stage: "merge", status: "running" } as unknown as Pick<TaskView, "proof" | "stage" | "status">;
    expect(notifierProofLine(view)).toBe(proofLineForChannels(record));
    for (const line of [proofLine(record), proofLineForChannels(record), notifierProofLine(view)!]) expect(line).not.toMatch(/Not proven|Ask for more checks|1 of 2/u);
  });

  it("the summary box and the Check title say it too (the other places that already did)", () => {
    expect(proofSafeSentence(record).sentence).toBe("Safe to merge as far as Rovara can check: all 1 behaviour proven and no check failed (1 implementation detail not proven).");
    const check = rovaraCheckOf({ proof: rovaraProofOf(record), ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed", firstSeenAtMs: 0, nowMs: 1 });
    expect(check).toMatchObject({ conclusion: "success", title: "Proven 1 of 1 by Rovara's checks; 1 implementation detail not proven (does not decide the merge)" });
  });

  it("says details in the plural, with the behaviours' own count", () => {
    const many = summaryOf([behaviour("1"), behaviour("2"), detail("2.1"), detail("2.2", "not_checked")]);
    expect(proofRequirementsSentence(many)).toBe("Proven: 2 of 2 behaviours (2 implementation details not proven).");
    expect(mergeBoxProofWords(many).sentence).toBe("Proven 2 of 2 behaviours (2 implementation details not proven)");
  });

  it.each([
    ["a behaviour is also not proven", summaryOf([behaviour("1"), behaviour("2", "not_proven"), detail("1.1")]), /^Not proven: 1 of 3 requirements proven\./u],
    ["a behaviour no check covers", summaryOf([behaviour("1"), behaviour("2", "not_checked"), detail("1.1")]), /^Not proven: 1 of 3 requirements proven\./u],
    ["a check failed", summaryOf([behaviour("1"), detail("1.1")], [pass, { name: "Lint", result: "fail", link: "" }]), /^Failed: a check failed\./u],
    ["a check could not run", summaryOf([behaviour("1"), detail("1.1")], [pass, { name: "E2E", result: "could_not_run", link: "" }]), /^Not proven: 1 of 2 requirements proven\./u],
    ["a check was already failing", summaryOf([behaviour("1"), detail("1.1")], [pass, { name: "Old", result: "failing_before", link: "" }]), /^Not proven: 1 of 2 requirements proven\./u],
    ["the detail's own test review is still being asked", summaryOf([behaviour("1"), { ...detail("1.1"), reviewPending: true }]), /^Not proven: 1 of 2 requirements proven\./u],
    ["no behaviour is proven", summaryOf([detail("1.1")]), /^Not proven/u],
  ])("keeps the unproven words when %s", (_label, proof, sentence) => {
    expect(proofRequirementsSentence(proof)).toMatch(sentence);
    expect(proofRequirementsSentence(proof)).not.toMatch(DETAIL_WORDS);
    expect(mergeBoxProofWords(proof).sentence).not.toMatch(DETAIL_WORDS);
    expect(mergeBoxProofWords(proof).canAskForChecks).toBe(true);
  });
});

describe("the words and the card never disagree (generated records)", () => {
  const checkSets: ProofSummary["checks"][] = [
    [], [pass], [pass, { name: "x", result: "could_not_run", link: "" }], [pass, { name: "x", result: "fail", link: "" }], [pass, { name: "x", result: "failing_before", link: "" }],
  ];
  const kinds: Array<(id: string) => ProofRequirement> = [
    (id) => behaviour(id, "proven"), (id) => behaviour(id, "not_proven"), (id) => behaviour(id, "not_checked"),
    (id) => detail(id, "proven"), (id) => detail(id, "not_proven"), (id) => detail(id, "not_checked"), (id) => ({ ...detail(id, "not_proven"), reviewPending: true }),
  ];
  const records: ProofSummary[] = [];
  const build = (prefix: ProofRequirement[], depth: number): void => {
    if (prefix.length > 0) for (const checks of checkSets) records.push(summaryOf(prefix, checks));
    if (depth === 0) return;
    for (const kind of kinds) build([...prefix, kind(String(prefix.length + 1))], depth - 1);
  };
  build([], 3);

  it("wherever the card is Ready with details not proven, every line says so; nowhere else does one", () => {
    expect(records.length).toBeGreaterThan(1_000);
    let readyWithDetails = 0;
    for (const proof of records) {
      const ask = mergeAskOf(proof);
      const counts = mergeAskOf(proof).headline.match(/^Ready to merge · (\d+) of (\d+) behaviours? proven \((\d+) implementation details? not proven\)$/u);
      const lines = [proofRequirementsSentence(proof), mergeBoxProofWords(proof).sentence, proofLine(proof), proofLineForChannels(proof), mergeBoxProofLine(proof)];
      const label = JSON.stringify(proof);
      if (counts !== null && ask.state === "proven") {
        readyWithDetails += 1;
        const [, proven, total, details] = counts;
        for (const line of lines) {
          expect(line, label).toContain(`${proven} of ${total} ${total === "1" ? "behaviour" : "behaviours"}`);
          expect(line, label).toContain(`${details} implementation ${details === "1" ? "detail" : "details"} not proven`);
          expect(line, label).not.toMatch(/Not proven|Ask for more checks/u);
        }
        expect(mergeBoxProofWords(proof).canAskForChecks, label).toBe(false);
      } else {
        for (const line of lines) expect(line, label).not.toMatch(/implementation details? not proven/u);
      }
      // A Ready card never stands beside "Ask for more checks" in the box.
      if (ask.state === "proven") expect(mergeBoxProofWords(proof).canAskForChecks, label).toBe(false);
    }
    expect(readyWithDetails).toBeGreaterThan(50);
  });
});

// The pull request description's Proven line and heading (`prVerdictOf`) count the requirement table's rows; with the proof record beside it, they say the same count in the card's words for the same case.
describe("the pull request description says it too", () => {
  const table = (rows: Array<[string, VerdictRequirement["result"]]>): VerdictRequirement[] => rows.map(([id, result]) => ({ id, text: `Row ${id}`, result }));
  const base = (proof: ProofSummary, requirements: VerdictRequirement[], over: Partial<PrVerdictInput> = {}): PrVerdictInput => ({
    asOf: "2026-12-10T12:00:00.000Z", checks: [{ label: "unit tests", status: "passed", passedTests: 3 }], risk: { level: "low", reasons: [], judged: true },
    reviews: { code: "passed", security: "passed", accepted: [], partialDiff: false, sameModel: false }, requirements, proof, ...over,
  });
  const only = summaryOf([behaviour("1"), detail("1.1")]);
  const rows = table([["1", "proven"], ["1.1", "not_tested"]]);

  it("the Proven line and the heading carry the card's count, and drop the 'not proven' reasons that belong to the detail rows", () => {
    const verdict = prVerdictOf(base(only, rows));
    expect(verdict.lines.proven).toContain("1 of 1 behaviour proven (1 implementation detail not proven).");
    expect(verdict.lines.proven).not.toMatch(/1 of 2|Not proven|no check covers/u);
    expect(verdict.result).toBe("Rovara's checks passed · 1 of 1 behaviour proven (1 implementation detail not proven)");
    expect(mergeAskOf(only).headline).toBe(`Ready to merge · ${verdict.lines.proven.match(/1 of 1 behaviour proven \(1 implementation detail not proven\)/u)![0]}`);
  });

  it("the same words when the checks only read files, and for no check having run", () => {
    const readOnly = table([["1", "proven"], ["1.1", "not_tested"]]).map((row) => ({ ...row, readOnly: true as const }));
    expect(prVerdictOf(base(only, readOnly, { checks: [{ label: "reads", status: "passed" }] })).result).toBe("Checks ran: 1 of 1 passed (they read files). 1 of 1 behaviour proven (1 implementation detail not proven).");
    // The words for no check having run at all (the same shared count).
    expect(readOnlyChecksProofWords({ proven: 1, total: 2 }, [], { proven: 1, total: 1, details: 1 })).toBe("No tests ran. 1 of 1 behaviour proven (1 implementation detail not proven).");
    expect(readOnlyChecksProofWords({ proven: 1, total: 2 }, [])).toBe("No tests ran. 1 of 2 requirements proven.");
  });

  it("without the proof record, or where the record says more is not proven, the words are what they were", () => {
    const { proof: _none, ...withoutProof } = base(only, rows);
    void _none;
    expect(prVerdictOf(withoutProof).lines.proven).toContain("1 of 2 requirements proven.");
    expect(prVerdictOf(withoutProof).result).toBe("Rovara's checks passed · 1 of 2 requirements proven");
    const other = summaryOf([behaviour("1"), behaviour("2", "not_proven"), detail("1.1")]);
    const verdict = prVerdictOf(base(other, table([["1", "proven"], ["2", "not_tested"], ["1.1", "not_tested"]])));
    expect(verdict.lines.proven).toContain("1 of 3 requirements proven.");
    expect(verdict.result).toBe("Rovara's checks passed · 1 of 3 requirements proven");
    // A table row that failed is never worded away.
    expect(prVerdictOf(base(only, table([["1", "proven"], ["1.1", "failed"]]))).lines.proven).toContain("1 of 2 requirements proven.");
  });

  it("generated records: the description says the details words exactly where the card is Ready with details not proven", () => {
    const kinds: Array<[ProofRequirement, VerdictRequirement["result"]]> = [
      [behaviour("1"), "proven"], [behaviour("1", "not_proven"), "not_tested"], [detail("1", "not_proven"), "not_tested"], [detail("1", "not_checked"), "not_tested"], [detail("1", "proven"), "proven"],
    ];
    let said = 0;
    for (const a of kinds) for (const b of kinds) for (const c of kinds) for (const checks of [[pass], [pass, { name: "x", result: "could_not_run" as const, link: "" }]]) {
      const reqs = [a, b, c].map(([requirement], index) => ({ ...requirement, id: String(index + 1) }));
      const proof = summaryOf(reqs, checks);
      const verdict = prVerdictOf(base(proof, [a, b, c].map(([, result], index) => ({ id: String(index + 1), text: "r", result }))));
      const card = /^Ready to merge · (.*)$/u.exec(mergeAskOf(proof).headline);
      const label = JSON.stringify(proof);
      if (card !== null && /implementation details? not proven/u.test(card[1]!)) {
        said += 1;
        expect(verdict.lines.proven, label).toContain(`${card[1]!}.`);
      } else expect(verdict.lines.proven, label).not.toMatch(/implementation details? not proven/u);
    }
    expect(said).toBeGreaterThan(10);
  });
});
