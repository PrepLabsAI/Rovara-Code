// G1204-156 (beta walk, 4 December): the plan reviewer flagged the check "Only expected files changed" as "Must fix: excludes those files from the diff check", and that finding locked Approve. The check is
// `git diff --quiet "$ROVARA_BASE_SHA" HEAD -- . ':(exclude)README.md' ':(exclude)docs'`, which proves nothing ELSE changed, so a point that only objects to the excludes is a note. This reproduces that exact plan through the
// real plan check (the task flow on its fakes), and pins the rule's limits: an exclude of a path the plan does not change, and any other point, still block.
import { describe, expect, it } from "vitest";
import { PLAN_CRITIQUE_INFO_STRING, type PlanDocument } from "@agentx/contracts";
import { PLAN_CRITIQUE_ARTIFACT_NAME } from "../../packages/broker/src/core/plan/check.js";
import { pathspecExcludesOf, soundExcludesOf, withoutPathspecFalseAlarms } from "../../packages/broker/src/core/plan/pathspec-excludes.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { planCritiquePrompt } from "../../packages/broker/src/rovara-code/critic.js";
import { REQUIREMENTS, SESSION, approve, design, finish, nextJob, planned, plannedStructured, sha, taskOf, world, type World } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";

void SESSION;
const CHECK = (id: string, label: string, args: string[], executable = "git") => ({ id, label, command: { cwd: "repo/sample-agent-py", executable, args, timeoutSeconds: 30 } });
const ONLY_EXPECTED = CHECK("only-expected", "Only expected files changed", ["diff", "--quiet", "$ROVARA_BASE_SHA", "HEAD", "--", ".", ":(exclude)README.md", ":(exclude)docs"]);

/** The walk's plan: a docs/TESTING.md page and a README link, checked by file text and by "only expected files changed". */
const WALK_PLAN: PlanDocument = planDocument({
  title: "Add a docs/TESTING.md page",
  filesChanged: ["README.md", "docs/TESTING.md"],
  claims: [
    { id: "1", text: "docs/TESTING.md explains how to run the tests and the linter.", children: [{ id: "1.1", text: "docs/TESTING.md uses the exact commands from README.md." }] },
    { id: "2", text: "README.md links to docs/TESTING.md." },
  ],
  notChanging: ["The rest of README.md stays as it is."],
  checks: { proposed: [CHECK("readme-link", "README links to TESTING.md", ["grep", "-F", "docs/TESTING.md", "README.md"], "grep"), ONLY_EXPECTED], proves: { "readme-link": ["2"], "only-expected": ["nc1"] } },
});

describe("a plan check's pathspec excludes (G1204-156)", () => {
  it("reads the excluded paths of a git pathspec list, in every spelling git has for it", () => {
    expect(pathspecExcludesOf([".", ":(exclude)README.md", ":(top,exclude)docs", ":!src/a.ts", ":^lib", ":(glob)*.md", "keep"])).toEqual(["README.md", "docs", "src/a.ts", "lib"]);
  });

  it("a git diff with excludes, labelled as an only-expected-files check, whose excludes are all the plan's own files, is sound", () => {
    expect(soundExcludesOf(ONLY_EXPECTED as never, WALK_PLAN)).toEqual(["README.md", "docs"]);
    // An exclude the plan does not change hides real changes: not sound.
    const hides = CHECK("only-expected", "Only expected files changed", ["diff", "--quiet", "$ROVARA_BASE_SHA", "HEAD", "--", ".", ":(exclude)README.md", ":(exclude)src"]);
    expect(soundExcludesOf(hides as never, WALK_PLAN)).toBeUndefined();
    // A glob, a parent path and a label that says nothing about "only" are not trusted either.
    expect(soundExcludesOf(CHECK("x", "Only expected files changed", ["diff", "--quiet", "A", "HEAD", "--", ".", ":(exclude)*.md"]) as never, WALK_PLAN)).toBeUndefined();
    expect(soundExcludesOf(CHECK("x", "Only expected files changed", ["diff", "--quiet", "A", "HEAD", "--", ".", ":(exclude)../docs"]) as never, WALK_PLAN)).toBeUndefined();
    expect(soundExcludesOf(CHECK("x", "Docs diff", ["diff", "--quiet", "A", "HEAD", "--", ".", ":(exclude)docs"]) as never, WALK_PLAN)).toBeUndefined();
    expect(soundExcludesOf(CHECK("x", "Only expected files changed", ["diff", "--quiet", "A", "HEAD", "--", "docs"]) as never, WALK_PLAN)).toBeUndefined();
  });

  it("turns the walk's blocking point into a note, and leaves every other point alone", () => {
    const points = [
      { id: "p1", severity: "blocking" as const, text: "Check Only expected files changed: excludes README.md and docs from the diff check, so it does not test them.", claimId: "2" },
      { id: "p2", severity: "blocking" as const, text: "Check README links to TESTING.md: the link text is a guess." },
      { id: "p3", severity: "blocking" as const, text: "The plan changes README.md but never says where in the file." },
      { id: "p4", severity: "note" as const, text: "Consider a short intro line." },
    ];
    const kept = withoutPathspecFalseAlarms(points, WALK_PLAN);
    expect(kept.map((point) => [point.id, point.severity])).toEqual([["p1", "note"], ["p2", "blocking"], ["p3", "blocking"], ["p4", "note"]]);
    // A point that does not name the check but names one of its excluded paths and its exclusion is the same finding.
    expect(withoutPathspecFalseAlarms([{ id: "p1", severity: "blocking" as const, text: "It excludes those files from the diff check." }], WALK_PLAN)[0]!.severity).toBe("blocking");
    expect(withoutPathspecFalseAlarms([{ id: "p1", severity: "blocking" as const, text: "The check excludes docs from the diff." }], WALK_PLAN)[0]!.severity).toBe("note");
  });

  it("keeps a blocking point about an exclude of a path the plan does not change", () => {
    const hides = { ...WALK_PLAN, checks: { ...WALK_PLAN.checks!, proposed: [CHECK("only-expected", "Only expected files changed", ["diff", "--quiet", "$ROVARA_BASE_SHA", "HEAD", "--", ".", ":(exclude)README.md", ":(exclude)src"])] } } as PlanDocument;
    const point = { id: "p1", severity: "blocking" as const, text: "Check Only expected files changed: excludes src, so changes there go unnoticed." };
    expect(withoutPathspecFalseAlarms([point], hides)[0]!.severity).toBe("blocking");
    expect(withoutPathspecFalseAlarms([point], undefined)[0]!.severity).toBe("blocking");
  });

  it("tells the critic the exclusion is correct", () => {
    const prompt = planCritiquePrompt({ plan: "p" });
    expect(prompt).toContain(":(exclude)README.md");
    expect(prompt).toMatch(/Do not report the exclusion as a problem/u);
  });
});

async function answerCheck(w: World, operation: { id: string }, answer: string) {
  const objectKey = `critique/${operation.id}.md`;
  w.blobs.set(objectKey, answer);
  await w.h.store.put({ item: { pk: workspaceKey(w.company, w.workspaceId).pk, sk: `ARTIFACT#${operation.id}#critique`, name: PLAN_CRITIQUE_ARTIFACT_NAME, objectKey, sha256: sha(answer) } });
  await finish(w, operation as never);
}
const critic = (points: Array<{ id: string; severity: "blocking" | "note"; text: string; claimId?: string }>, verdict: "ok" | "revise") => `Review.\n\n\`\`\`${PLAN_CRITIQUE_INFO_STRING}\n${JSON.stringify({ verdict, points })}\n\`\`\`\n`;

/** A Full task up to its plan being written, with the walk's plan; the plan check is the next job. */
async function toPlanCheck(w: World) {
  const prepare = await nextJob(w);
  await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: "b".repeat(40) }] });
  const understand = await nextJob(w);
  await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "FULL", restatement: "Add a testing page.", assumptions: [] } });
  const requirements = await nextJob(w);
  await finish(w, requirements.operation, planned(w, requirements.operation, "requirements", REQUIREMENTS, 1));
  await approve(w);
  const designing = await nextJob(w);
  await finish(w, designing.operation, planned(w, designing.operation, "design", design(), 1));
  await approve(w);
  const planning = await nextJob(w);
  await finish(w, planning.operation, plannedStructured(w, planning.operation, WALK_PLAN, 1));
  return nextJob(w);
}

describe("the plan check on the walk's plan (G1204-156)", () => {
  it("the false 'Must fix' about the excludes does not hold Approve: the plan goes to the person with a note, and is not sent back to the planner", async () => {
    const w = await world({ mode: "never", quote: true });
    const check = await toPlanCheck(w);
    await answerCheck(w, check.operation, critic([{ id: "p1", severity: "blocking", text: "Check Only expected files changed: excludes README.md and docs from the diff check.", claimId: "2" }], "revise"));
    const task = await taskOf(w);
    expect(task.workflow.stage).toBe("PLAN_REVIEW");
    expect(task.workflow.state).toBe("WAITING");
    const latest = task.workflow.critique!.critiques.at(-1)!;
    expect(latest.verdict).toBe("ok");
    expect(latest.points).toEqual([expect.objectContaining({ severity: "note" })]);
    expect(task.workflow.critique!.critiques).toHaveLength(1);
  });

  it("a real blocking point beside it still sends the plan back", async () => {
    const w = await world({ mode: "never", quote: true });
    const check = await toPlanCheck(w);
    await answerCheck(w, check.operation, critic([
      { id: "p1", severity: "blocking", text: "Check Only expected files changed: excludes README.md and docs from the diff check." },
      { id: "p2", severity: "blocking", text: "Check README links to TESTING.md: it greps a path that the plan never creates." },
    ], "revise"));
    const task = await taskOf(w);
    expect(task.workflow.stage).toBe("PLAN");
    expect(task.workflow.critique!.critiques.at(-1)!.points.map((point) => point.severity)).toEqual(["note", "blocking"]);
  });
});
