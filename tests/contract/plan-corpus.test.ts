// H-HARNESS item 4 (FABLE-FIX-DESIGN-1207 section 6): the plan corpus. Real planner answers from beta, across models, for code changes as well as documentation, with the malformed ones. The reader,
// the quality rules and the proof table run over every answer. A planner rule that changes what a real answer does (reads it, refuses it, flags it) fails here until the corpus's index says so,
// so a new rule is checked against what weak models really write and not only against the valid, short, README-shaped plans a unit test invents.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PLAN_CORPUS_DIRECTORY, corpusAnswer, corpusProofResults, planCorpus, readCorpusAnswer, unearnedProof } from "../support/plan-corpus.js";

const corpus = planCorpus();

describe("the plan corpus holds real answers of every kind", () => {
  it("has about thirty answers, from at least three models, code and documentation, readable and not", () => {
    expect(corpus.entries.length).toBeGreaterThanOrEqual(30);
    expect(new Set(corpus.entries.map((entry) => entry.model)).size).toBeGreaterThanOrEqual(3);
    for (const kind of ["docs", "code", "unreadable"] as const) expect(corpus.entries.filter((entry) => entry.kind === kind).length, kind).toBeGreaterThanOrEqual(3);
    expect(corpus.entries.filter((entry) => entry.kind === "code").length).toBeGreaterThanOrEqual(10);
    expect(corpus.entries.filter((entry) => !entry.expect.reads).length).toBeGreaterThanOrEqual(5);
    expect(corpus.entries.filter((entry) => entry.expect.reads && !entry.expect.readsWithoutChecks).length, "answers only the broker's checks reader refuses").toBeGreaterThanOrEqual(1);
  });

  it("lists every file in the folder and no file the folder lacks", () => {
    const files = readdirSync(PLAN_CORPUS_DIRECTORY).filter((name) => name.endsWith(".md")).sort();
    expect(corpus.entries.map((entry) => entry.file).sort()).toEqual(files);
    expect(new Set(corpus.entries.map((entry) => entry.id)).size).toBe(corpus.entries.length);
  });

  it("is redacted: no address, token or private key in any answer", () => {
    const secretShape = /[A-Za-z0-9._%+-]+@(?!(?:a|b|example)\.|example\.test)[A-Za-z0-9.-]+\.[a-z]{2,}|\b(?:xox[abprs]-|ghp_|github_pat_|sk-[A-Za-z0-9]{16}|AKIA[A-Z0-9]{16})|BEGIN [A-Z ]*PRIVATE KEY/u;
    for (const entry of corpus.entries) expect(secretShape.test(readFileSync(join(PLAN_CORPUS_DIRECTORY, entry.file), "utf8")), entry.id).toBe(false);
  });
});

describe("the reader and the quality rules over every real answer", () => {
  it.each(corpus.entries.map((entry) => [entry.id, entry] as const))("%s: the reader reads or refuses it as recorded", (_id, entry) => {
    const reading = readCorpusAnswer(corpusAnswer(entry));
    expect(reading.expectation.reads).toBe(entry.expect.reads);
    expect(reading.expectation.readsWithoutChecks).toBe(entry.expect.readsWithoutChecks);
    if (!entry.expect.reads) expect(reading.expectation.firstError).toBe(entry.expect.firstError);
  });

  it.each(corpus.entries.filter((entry) => entry.expect.reads).map((entry) => [entry.id, entry] as const))("%s: the quality rules flag no more than recorded", (_id, entry) => {
    const reading = readCorpusAnswer(corpusAnswer(entry));
    // A rule may stop flagging a real plan (fewer codes pass); one that starts to flag it must be added to the index on purpose, in a reviewed change.
    for (const code of reading.expectation.findingCodes ?? []) expect(entry.expect.findingCodes, `a new finding ${code} on a real plan`).toContain(code);
    expect(reading.expectation.revisableFindings ?? 0).toBeLessThanOrEqual(entry.expect.revisableFindings ?? 0);
  });

  it.each(corpus.entries.filter((entry) => entry.expect.reads).map((entry) => [entry.id, entry] as const))("%s: the proof table says proven only for what ran or what is a file's own text", (_id, entry) => {
    const reading = readCorpusAnswer(corpusAnswer(entry));
    const { whenNothingRan, whenEveryCheckPassed } = corpusProofResults(reading.plan!);
    // Nothing ran: nothing is proven or passed (the 12-06 gap: "verified" with zero tests).
    expect(whenNothingRan.filter((row) => row.result === "proven" || row.result === "passed")).toEqual([]);
    // Checks passed but no test was shown to fail on the original code: at most passed. A proven row is allowed only for a requirement about a file's own text proven by reading the file, or one that says the suite passes.
    expect(whenEveryCheckPassed.filter(unearnedProof)).toEqual([]);
  });
});
