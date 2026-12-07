// The plan corpus (H-HARNESS, FABLE-FIX-DESIGN-1207 section 6 item 4): real planner answers from beta (redacted), across models, for code changes as well as documentation, including the malformed ones.
// Nothing in a unit test writes a plan the way a weak model really does: hand-written plans are valid, short and almost always a README change. The reader, the quality rules and the proof table
// run over every answer here, and a planner rule that changes what a real answer does has to say so in the corpus's index.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePlanDocument, type PlanDocument, type PlanQualityFinding } from "@agentx/contracts";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { buildProofTable, isSuitePassRequirement, type ProofCheckResult } from "../../packages/broker/src/core/proof/proof-table.js";

export const PLAN_CORPUS_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "plan-corpus");

/** What a corpus answer did when it was added: the facts a planner rule must not change without saying so. */
export interface PlanCorpusExpectation {
  /** The coding-plan reader the broker uses (the checks are read too). */
  reads: boolean;
  /** The reader the worker uses for its one format retry (the checks are only shape-checked). */
  readsWithoutChecks: boolean;
  /** For an answer the broker's reader refuses: its first fixed sentence. Never the model's own words. */
  firstError?: string;
  /** For a readable answer: the quality findings it has, as codes (sorted, once each), and how many of them make the planner revise. A rule may only remove findings from this list; one that adds a finding must be reviewed here. */
  findingCodes?: string[];
  revisableFindings?: number;
}
export interface PlanCorpusEntry {
  id: string;
  file: string;
  /** The model that wrote it, from the run's usage record. */
  model: string;
  /** The day the answer was written (beta). */
  day: string;
  /** What kind of change was asked: documentation only, a code change, or an answer no reader could use. */
  kind: "docs" | "code" | "unreadable";
  expect: PlanCorpusExpectation;
}
export interface PlanCorpus { source: string; redaction: string; entries: PlanCorpusEntry[] }

export function planCorpus(): PlanCorpus {
  return JSON.parse(readFileSync(join(PLAN_CORPUS_DIRECTORY, "index.json"), "utf8")) as PlanCorpus;
}

export const corpusAnswer = (entry: Pick<PlanCorpusEntry, "file">): string => readFileSync(join(PLAN_CORPUS_DIRECTORY, entry.file), "utf8");

/** The repositories an answer cites (`repo/<name>`): the folders its checks may run in, as the broker's reader is told them. */
export const repositoryPathsOf = (answer: string): string[] => [...new Set(answer.match(/repo\/[A-Za-z0-9_-]+/gu) ?? [])].sort();

export interface PlanCorpusReading {
  expectation: PlanCorpusExpectation;
  plan: PlanDocument | undefined;
  findings: PlanQualityFinding[];
}

/** Runs the real reader and quality rules over an answer, and says what they did. */
export function readCorpusAnswer(answer: string): PlanCorpusReading {
  const broker = parsePlanDocument(answer, { kind: "plan", checks: { repositoryPaths: repositoryPathsOf(answer), required: [] } });
  const worker = parsePlanDocument(answer, { kind: "plan" });
  if (!broker.ok) return { expectation: { reads: false, readsWithoutChecks: worker.ok, firstError: broker.errors[0] ?? "" }, plan: undefined, findings: [] };
  const findings = planQualityFindings(broker.plan, { kind: "plan" });
  return {
    expectation: { reads: true, readsWithoutChecks: worker.ok, findingCodes: [...new Set(findings.map((finding) => finding.code))].sort(), revisableFindings: findings.filter((finding) => finding.revisable).length },
    plan: broker.plan,
    findings,
  };
}

export interface CorpusProofRow { result: string; basis: string | undefined; requirement: string }

/**
 * The proof table for a plan nothing has run on, and for the same plan when every proposed check passed (and no test proof, no document-only judgement): what the owner would be told is Proven.
 * With nothing run, nothing may be proven or passed; with checks passed and no test that fails on the original code, a requirement is at most `passed`, unless it is a requirement about a file's own text
 * that a check reading the file proved (`basis: "file_content"`, the rule of FILE_CONTENT_PROOF_EXPLANATION), or a requirement that says the suite passes (`isSuitePassRequirement`). A row proven on any other basis has no test behind it.
 */
export function corpusProofResults(plan: PlanDocument): { whenNothingRan: CorpusProofRow[]; whenEveryCheckPassed: CorpusProofRow[] } {
  const common = { plan, scenarioRows: [], testProof: undefined, candidateDigest: undefined } as const;
  const nothing = buildProofTable({ ...common, checkResults: [] });
  const proposed = plan.checks?.proposed ?? [];
  const passed: ProofCheckResult[] = proposed.map((check) => ({ checkId: check.id, label: check.label, status: "PASS" }));
  const everything = buildProofTable({ ...common, checkResults: passed });
  const rowOf = (row: { result: string; basis?: string | undefined; requirement: string }): CorpusProofRow => ({ result: row.result, basis: row.basis, requirement: row.requirement });
  return { whenNothingRan: nothing.rows.map(rowOf), whenEveryCheckPassed: everything.rows.map(rowOf) };
}

/** A proven row that no test and no file's own text stands behind: what a planner rule must never create. */
export const unearnedProof = (row: CorpusProofRow): boolean => row.result === "proven" && !(row.basis === "file_content" || (row.basis === "tests_ran" && isSuitePassRequirement(row.requirement)));
