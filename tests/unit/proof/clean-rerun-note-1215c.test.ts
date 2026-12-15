// Beta E2E 1215c (Code 0925c3ed6): the clean re-run / fallback note of #2208 ("No clean re-run: ...") was on no tab the tester read and not in the pull request; only the "Test proof: ..." line was. It IS recorded: the beta proof
// packs of NC3/W8/S2 (fx-db-app) and of the yarn-berry and Gradle cells carry `round.cleanRerunNote`, and each operation's events carry it as a progress line. But no broker code reads the pack's `round`, so the note reached only the
// Activity stream (which the task page shows only with Live on). The test proof (test-proof.json), which the broker does read for the pull request's and the task page's "Test proof" lines, did not carry it.
// Below: the beta test-proof.json and proof-pack notes of two 1215c cells, as the worker wrote them.
import { describe, expect, it } from "vitest";
import { TestProofSchema, TestProofWriteSchema, type TestProof } from "../../../packages/contracts/src/index.js";
import { testProofLinesOf } from "../../../packages/broker/src/core/proof/proof-table.js";
import { serializeTestProof, withCleanRerunNote } from "../../../packages/worker/src/verification/test-proof.js";

// fx-db-app (test services): beta workspaces/0801b2f3.../operations/048bf102.../test-proof.json and proof-pack.json round.cleanRerunNote.
const DB_APP = TestProofSchema.parse({
  schemaVersion: 1, proofRules: 3, candidateDigest: "db7646647b2083370aee01008e50433192d45254b4fd52d4f882e89048757f93", status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 },
  items: [
    { checkId: "readiness:0", label: "uv run pytest -q tests/test_health.py (in repo/fx-db-app)", granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" },
    { checkId: "readiness:1", label: "uv run pytest -q tests/test_items.py (in repo/fx-db-app)", granularity: "check", verdict: "does_not_prove", reason: "passed_on_old" },
  ],
  weakeningNotCompared: [{ checkId: "readiness:0", reason: "no_report" }, { checkId: "readiness:1", reason: "no_report" }], durationMs: 13142,
});
const SERVICES_NOTE = "No clean re-run: this project's checks use test services (such as a database), which the clean round does not run yet; Rovara compared in its own workspace.";
// fx-node-yarn-berry (a fallback): the note as the proof pack kept it (600 characters at most, the worker's own cut).
const YARN = TestProofSchema.parse({
  schemaVersion: 1, proofRules: 3, candidateDigest: "1ef3a571cffbf8e0a91102d2dc46c867e1b6761a325ecb781031ba96a299f54d", status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 },
  items: [
    { checkId: "readiness:0", label: "node --test test/sum-durations.test.js (in repo/fx-node-yarn-berry)", granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" },
    { checkId: "readiness:1", label: "node --test test/index.test.js (in repo/fx-node-yarn-berry)", granularity: "check", verdict: "does_not_prove", reason: "passed_on_old" },
  ],
  durationMs: 4959,
});
const YARN_NOTE = "Rovara could not compare the new tests with the original code on a clean copy (the check \"node --test test/sum-durations.test.js (in repo/fx-node-yarn-berry)\" did not pass on a clean copy (it did not run: Rovara did not run this check on a clean copy of the code: repo/fx-node-yarn-berry uses packageManager yarn@4, which Rovara cannot install in a clean proof round yet, so its checks were not run on a c)), so it compared them in the agent's own workspace. The per-test result may be less detailed.";

/** What the broker reads back: the saved bytes, parsed as a reader does. */
const savedAndRead = (proof: TestProof): unknown => JSON.parse(serializeTestProof(proof)) as unknown;

describe("E2E 1215c: the clean re-run note reaches the test-proof lines", () => {
  it("as beta saved it (no note in the test proof), the lines say only the test proof (the symptom)", () => {
    expect(testProofLinesOf(savedAndRead(DB_APP), DB_APP.candidateDigest)).toEqual([
      "Test proof: 1 check fails on the original code and passes now",
      "New tests did not prove the change: 1 check also passes on the original code (uv run pytest -q tests/test_items.py (in repo/fx-db-app))",
    ]);
  });

  it("the worker keeps the note in the proof it saves; the pull request's and the task page's lines say it after the counts", () => {
    const saved = withCleanRerunNote(DB_APP, SERVICES_NOTE);
    expect(TestProofWriteSchema.safeParse(saved).success).toBe(true);
    const lines = testProofLinesOf(savedAndRead(saved), DB_APP.candidateDigest);
    expect(lines).toEqual([
      "Test proof: 1 check fails on the original code and passes now",
      SERVICES_NOTE,
      "New tests did not prove the change: 1 check also passes on the original code (uv run pytest -q tests/test_items.py (in repo/fx-db-app))",
    ]);
  });

  it("a fallback note (yarn 4 cannot be installed in the clean round) reads too, bounded as a test-proof line", () => {
    const lines = testProofLinesOf(savedAndRead(withCleanRerunNote(YARN, YARN_NOTE)), YARN.candidateDigest);
    expect(lines[0]).toBe("Test proof: 1 check fails on the original code and passes now");
    expect(lines[1]).toMatch(/^Rovara could not compare the new tests with the original code on a clean copy \(the check "node --test test\/sum-durations\.test\.js/u);
    expect(lines[1]!.length).toBeLessThanOrEqual(300);
  });

  it("no note (the comparison was made on a clean copy) leaves the proof's bytes and lines as they were", () => {
    expect(serializeTestProof(withCleanRerunNote(DB_APP, undefined))).toBe(serializeTestProof(DB_APP));
    expect(serializeTestProof(withCleanRerunNote(DB_APP, "  "))).toBe(serializeTestProof(DB_APP));
  });

  // ADVERSARIAL: the note may quote a check's command, which the agent wrote. It never opens markup, a mention or a link in the pull request, and a key-shaped value is redacted. It is never a verdict.
  it("a note quoting a hostile command is made plain and inert, and never changes a reading", () => {
    const hostile = "Rovara could not compare the new tests with the original code on a clean copy (the check \"npm test <!-- hide --> `x` @someone AKIAIOSFODNN7EXAMPLE\" did not pass), so it compared them in the agent's own workspace.";
    const saved = withCleanRerunNote(DB_APP, hostile);
    expect(saved.items).toEqual(DB_APP.items);
    const line = testProofLinesOf(savedAndRead(saved), DB_APP.candidateDigest)[1]!;
    expect(line).not.toMatch(/[<>`]/u);
    expect(line).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(line).not.toMatch(/(?<![\w`])@someone/u);
  });

  // Review of #2225 (adversarial): links, images, bare URLs, issue references, Linear words, an entity-spelled mention and a GitHub token in the quoted command.
  it("a note never links, embeds, references an issue, closes a Linear issue, mentions anyone or shows a token", () => {
    const token = `ghp_${"A1b2C3d4E5".repeat(4).slice(0, 36)}`;
    const hostile = `Rovara could not compare the new tests with the original code on a clean copy (the check "npm test ![x](https://evil.example/p.png) [docs](https://evil.example) https://evil.example/a www.evil.example #123 org/repo#45 GH-7 Fixes ENG-12 &#64;someone @org/team ${token}\n\n# Heading\n<!-- rovara:end -->" did not pass), so it compared them in the agent's own workspace.`;
    const line = testProofLinesOf(savedAndRead(withCleanRerunNote(DB_APP, hostile)), DB_APP.candidateDigest)[1]!;
    expect(line).not.toMatch(/[<>`\n]/u);
    expect(line).not.toContain(token);
    expect(line).not.toMatch(/!\[|\]\(|:\/\/(?!\u200D)|www\.(?!\u200D)|#\d|&#64;|@(?!\u200D)|GH-\d/u);
    expect(line).not.toMatch(/Fixes ENG-12/u);
    expect(line.startsWith("Rovara could not compare")).toBe(true);
  });

  it("a proof bound to other code, or a note that does not read, says nothing more", () => {
    expect(testProofLinesOf(savedAndRead(withCleanRerunNote(DB_APP, SERVICES_NOTE)), "f".repeat(64))).toEqual([]);
    const tooLong = { ...DB_APP, cleanRerunNote: "x".repeat(601) };
    expect(TestProofSchema.parse(tooLong).cleanRerunNote).toBeUndefined();
    expect(testProofLinesOf(tooLong, DB_APP.candidateDigest)).toHaveLength(2);
  });
});
