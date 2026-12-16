// Batch B2 (DEEP-CHECK-1215 cluster D, "Verify"): every requirement of every readable plan in the beta plan corpus is labelled by hand with its kind (tests/fixtures/plan-corpus/kinds.json), with a held-out part. Measured here:
//   - the word classifiers' accuracy (`wordKindOf`, the fallback for untagged plans), on the labelled and the held-out part, and the one error that matters for safety: a requirement labelled behaviour that the words read as a detail;
//   - the plan check on CORRECT tags (the labels applied as the planner's tags): how often `requirement-kind-mismatch` flags a right tag (noise), and that one revision to a kind its links accept clears it with no other finding (no loop);
//   - with the labels as tags, the proof table never proves a row the words would not (the corpus side of the property in tests/unit/proof/row-kind-1216.test.ts).
// The planner's own tag accuracy needs plans written with the new prompt: `tagAccuracy` scores any corpus answer that carries tags, and reads "no tagged answers yet" until one is captured from beta.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PlanClaim, PlanDocument, RequirementKind } from "@agentx/contracts";
import { PLAN_CORPUS_DIRECTORY, corpusAnswer, corpusProofResults, planCorpus, readCorpusAnswer } from "../support/plan-corpus.js";
import { wordKindOf } from "../../packages/broker/src/core/proof/row-kind-words.js";
import { kindsLinksAccept, planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";

interface KindLabels { heldOut: string[]; labels: Record<string, Record<string, RequirementKind>> }
const labelled = JSON.parse(readFileSync(join(PLAN_CORPUS_DIRECTORY, "kinds.json"), "utf8")) as KindLabels;
const corpus = planCorpus();
const plans = corpus.entries.filter((entry) => entry.expect.reads).flatMap((entry) => {
  const plan = readCorpusAnswer(corpusAnswer(entry)).plan;
  return plan === undefined || plan.claims.length === 0 ? [] : [{ id: entry.id, docs: entry.kind === "docs", plan }];
});

const flat = (claims: readonly PlanClaim[], ancestors: readonly string[] = []): Array<{ claim: PlanClaim; ancestors: readonly string[]; top: boolean }> =>
  claims.flatMap((claim) => [{ claim, ancestors, top: ancestors.length === 0 }, ...flat(claim.children ?? [], [claim.text, ...ancestors])]);
const withTags = (claims: readonly PlanClaim[], labels: Record<string, RequirementKind>): PlanClaim[] =>
  claims.map((claim) => ({ ...claim, ...(labels[claim.id] === undefined ? {} : { kind: labels[claim.id] }), ...(claim.children === undefined ? {} : { children: withTags(claim.children, labels) }) }));

interface Score { total: number; right: number; behaviourReadAsDetail: number }
function wordScore(ids: ReadonlySet<string>): Score {
  const score: Score = { total: 0, right: 0, behaviourReadAsDetail: 0 };
  for (const { id, docs, plan } of plans.filter((entry) => ids.has(entry.id))) {
    for (const { claim, ancestors } of flat(plan.claims)) {
      const label = labelled.labels[id]?.[claim.id];
      if (label === undefined) continue;
      const words = wordKindOf(plan, claim, docs, ancestors);
      score.total += 1;
      if (words === label) score.right += 1;
      if (label === "behaviour" && words === "detail") score.behaviourReadAsDetail += 1;
    }
  }
  return score;
}
const percent = (score: Score): number => Math.round((100 * score.right) / Math.max(1, score.total));

describe("the plan corpus's kind labels", () => {
  it("label every requirement of every readable plan, and nothing else; about a third is held out", () => {
    for (const { id, plan } of plans) {
      const ids = flat(plan.claims).map((entry) => entry.claim.id).sort();
      expect(Object.keys(labelled.labels[id] ?? {}).sort(), id).toEqual(ids);
    }
    expect(Object.keys(labelled.labels).sort()).toEqual(plans.map((entry) => entry.id).sort());
    const all = plans.reduce((sum, entry) => sum + flat(entry.plan.claims).length, 0);
    const held = plans.filter((entry) => labelled.heldOut.includes(entry.id)).reduce((sum, entry) => sum + flat(entry.plan.claims).length, 0);
    expect(all).toBeGreaterThanOrEqual(100);
    expect(held / all).toBeGreaterThan(0.25);
  });
});

describe("the word classifiers (the fallback for an untagged plan), against the labels", () => {
  const dev = new Set(plans.map((entry) => entry.id).filter((id) => !labelled.heldOut.includes(id)));
  const held = new Set(labelled.heldOut);
  const devScore = wordScore(dev);
  const heldScore = wordScore(held);
  it(`read ${String(percent(devScore))}% right on the labelled part (${String(devScore.right)} of ${String(devScore.total)}) and ${String(percent(heldScore))}% on the held-out part (${String(heldScore.right)} of ${String(heldScore.total)})`, () => {
    // Pinned at what they measure today (no rule was tuned on these labels): a change that reads fewer rows right fails here.
    expect(devScore.right).toBeGreaterThanOrEqual(DEV_RIGHT);
    expect(heldScore.right).toBeGreaterThanOrEqual(HELD_RIGHT);
  });
  it("read no requirement labelled behaviour as an implementation detail (the error that could hide unproved behaviour)", () => {
    expect(devScore.behaviourReadAsDetail + heldScore.behaviourReadAsDetail).toBe(0);
  });
});

describe("the plan check on correct tags (the labels as the planner's tags)", () => {
  const tagged = plans.map(({ id, docs, plan }) => ({ id, docs, plan: { ...plan, claims: withTags(plan.claims, labelled.labels[id] ?? {}) } }));
  const flaggedOf = (plan: PlanDocument) => planQualityFindings(plan, { kind: "plan" }).filter((finding) => finding.code === "requirement-kind-mismatch").flatMap((finding) => finding.claimIds ?? []);
  const flagged = tagged.flatMap(({ id, plan }) => flaggedOf(plan).map((claimId) => `${id}:${claimId}`));
  const rows = tagged.reduce((sum, entry) => sum + flat(entry.plan.claims).length, 0);

  it(`flags ${String(flagged.length)} of ${String(rows)} correct tags (on these older plans, mostly real faults in their checks: new behaviour proved by a check predicted to pass today, text proved by a script)`, () => {
    expect(flagged.length).toBeLessThanOrEqual(FLAGGED_MAX);
  });

  it("one revision to a kind the links accept clears every flag and adds no other finding: the check cannot loop on a real plan", () => {
    for (const { id, plan } of tagged) {
      const before = new Set(planQualityFindings(plan, { kind: "plan" }).filter((finding) => finding.revisable).map((finding) => finding.code));
      const ids = new Set(flaggedOf(plan));
      const retag = (claims: readonly PlanClaim[], top: boolean): PlanClaim[] => claims.map((claim) => {
        const accepted = kindsLinksAccept(plan, claim, top);
        expect(accepted.length, `${id} ${claim.id}`).toBeGreaterThan(0);
        return { ...claim, ...(ids.has(claim.id) ? { kind: accepted[0] } : {}), ...(claim.children === undefined ? {} : { children: retag(claim.children, false) }) };
      });
      const revised = { ...plan, claims: retag(plan.claims, true) };
      expect(flaggedOf(revised), id).toEqual([]);
      const added = planQualityFindings(revised, { kind: "plan" }).filter((finding) => finding.revisable && !before.has(finding.code)).map((finding) => finding.code);
      expect(added, id).toEqual([]);
    }
  });

  it("the proof table proves no row with the tags that it does not prove by the words", () => {
    for (const { id, plan } of tagged) {
      const words = corpusProofResults(plans.find((entry) => entry.id === id)!.plan).whenEveryCheckPassed;
      const tags = corpusProofResults(plan).whenEveryCheckPassed;
      tags.forEach((row, index) => { if (row.result === "proven") expect(words[index]!.result, `${id} row ${String(index)}`).toBe("proven"); });
    }
  });
});

describe("the planner's own tags", () => {
  it("are scored against the labels for any corpus answer that carries them (none captured yet: the first beta run with the new prompt adds them)", () => {
    const answers = plans.filter((entry) => flat(entry.plan.claims).some(({ claim }) => claim.kind !== undefined));
    const scored = answers.flatMap(({ id, plan }) => flat(plan.claims).filter(({ claim }) => claim.kind !== undefined).map(({ claim }) => claim.kind === labelled.labels[id]?.[claim.id]));
    expect(scored.length === 0 || scored.filter(Boolean).length / scored.length >= 0.8).toBe(true);
  });
});

// The measured values (run of 2026-12-16 on this corpus), pinned so a change that reads fewer rows right, or flags more right tags, fails here.
const DEV_RIGHT = 47;
const HELD_RIGHT = 37;
const FLAGGED_MAX = 21;
