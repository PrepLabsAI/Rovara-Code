// The reviewer request has ONE builder (review.ts): a task's review and the gating test both send what buildReviewerRequest makes, so the gating score is for what a task really sends.
// This holds the two together: the prompt a task's review session is given, over a scripted session, is the one buildReviewerRequest builds from the same inputs (and the answer tool is its spec).
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { reviewerFocus, type WorkflowReviewContext } from "@agentx/contracts";
import { buildReviewerRequest, reviewContextSections, runWorkflowReviews } from "../../packages/worker/src/verification/review.js";
import { GATING_REVIEW_CONTEXT, gatingContextOf, gatingRequest, outcomeOf } from "../../packages/worker/src/verification/gating-test/request.js";
import { GATING_ROLE_OF_JOB, type GatingJob } from "../../packages/worker/src/verification/gating-test/cases.js";
import type { PiSessionAdapter } from "../../packages/worker/src/pi-session.js";

const execFile = promisify(execFileCallback);
const now = "2026-12-06T12:00:00.000Z";

async function repository() {
  const rootPath = await mkdtemp(join(tmpdir(), "rvrl-review-parity-"));
  const directory = join(rootPath, "repo", "payments");
  await mkdir(directory, { recursive: true });
  const git = async (...args: string[]) => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
  await git("init", "--quiet");
  await git("config", "user.email", "review@example.invalid");
  await git("config", "user.name", "Review Test");
  await writeFile(join(directory, "app.ts"), "export const value = 1;\n");
  await git("add", "app.ts");
  await git("commit", "--quiet", "-m", "baseline");
  const baseCommitSha = await git("rev-parse", "HEAD");
  await writeFile(join(directory, "app.ts"), "export const value = 2;\n");
  const { readCandidateRepositories } = await import("../../packages/worker/src/verification/candidate.js");
  const repositories = [{ repositoryId: "payments", directory }];
  const candidate = await readCandidateRepositories([{ ...repositories[0]!, baseCommitSha }]);
  return { rootPath, repositories, candidate };
}

interface Seen { role: "CRITIC" | "SECURITY"; prompt: string; answerTools: Array<{ name: string; description: string; parameters: unknown }> }

function adapter(seen: Seen[]): PiSessionAdapter {
  return {
    async create(input) {
      const sessionFile = join(input.sessionDirectory, `${input.conversationId}.jsonl`);
      await writeFile(sessionFile, "{}");
      let listener: ((event: unknown) => void) | undefined;
      let role: "CRITIC" | "SECURITY" = "SECURITY";
      const tools = ((input as { answerTools?: readonly { name: string; description: string; parameters: unknown }[] }).answerTools ?? []).map(({ name, description, parameters }) => ({ name, description, parameters: JSON.parse(JSON.stringify(parameters)) as unknown }));
      return {
        conversationId: input.conversationId ?? "review-session", sessionFile,
        async prompt(text) {
          if (text.includes("Review role: CODE")) role = "CRITIC";
          seen.push({ role, prompt: text, answerTools: tools });
          listener?.({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"findings":[]}' }] } });
        },
        async abort() {},
        getModel: () => ({ provider: "test", modelId: "review-v1" }),
        getSessionStats: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0 } as never),
        subscribe(callback) { listener = callback; return () => { listener = undefined; }; },
        dispose() {},
      };
    },
  };
}

interface Scenario { name: string; structuredAnswers: boolean; reviewContext?: WorkflowReviewContext; reviewRisk?: boolean; promptSection?: string; learnedBlock?: string; reviewNote?: string }
const SCENARIOS: Scenario[] = [
  { name: "plain, text answers", structuredAnswers: false },
  { name: "plain, structured answers", structuredAnswers: true },
  { name: "an empty review context (the gating test's), structured answers", structuredAnswers: true, reviewContext: {} },
  { name: "with the request and the checks' summary", structuredAnswers: true, reviewContext: { request: "Add a retry flag.", checkOutput: "Unit: passed; tests 4 passed, 0 failed, 0 errored, 0 skipped" } },
  { name: "round two with earlier findings of both roles", structuredAnswers: true, reviewContext: { earlier: [{ role: "CRITIC", text: "Null deref on empty cart", file: "src/cart.ts", line: 4 }, { role: "SECURITY", text: "Token logged in clear" }] } },
  { name: "a full security tier with the request", structuredAnswers: true, reviewContext: { request: "Add a login check.", securityTier: { level: "full", reason: "authentication code" } } },
  { name: "a light security tier alone", structuredAnswers: true, reviewContext: { securityTier: { level: "light", reason: "docs-only change" } } },
  { name: "a normal security tier, text answers", structuredAnswers: false, reviewContext: { securityTier: { level: "normal", reason: "ordinary code" } } },
  { name: "risk, a prompt section, a learned block and a note", structuredAnswers: false, reviewRisk: true, promptSection: "PROMPT SECTION", learnedBlock: "LEARNED BLOCK", reviewNote: "A NOTE" },
];

describe("a task's review sends what buildReviewerRequest builds", () => {
  for (const scenario of SCENARIOS) {
    it(scenario.name, async () => {
      const { rootPath, repositories, candidate } = await repository();
      const seen: Seen[] = [];
      try {
        await runWorkflowReviews({
          ruleFileBaseCommits: [], operationId: "11111111-1111-4111-8111-111111111111", rootPath, model: { provider: "test", modelId: "review-v1" }, candidate, repositories,
          piAdapter: adapter(seen), now: () => now, structuredAnswers: scenario.structuredAnswers,
          ...(scenario.reviewContext === undefined ? {} : { reviewContext: scenario.reviewContext }),
          ...(scenario.reviewRisk === undefined ? {} : { reviewRisk: scenario.reviewRisk }),
          ...(scenario.promptSection === undefined ? {} : { promptSection: scenario.promptSection }),
          ...(scenario.learnedBlock === undefined ? {} : { learnedBlock: scenario.learnedBlock }),
          ...(scenario.reviewNote === undefined ? {} : { reviewNote: scenario.reviewNote }),
        });
      } finally {
        await rm(rootPath, { recursive: true, force: true });
      }
      // The first prompt of each role (a round-two review answered without its verdicts is asked once more, with the format reminder).
      const first = (["CRITIC", "SECURITY"] as const).map((role) => seen.find((entry) => entry.role === role));
      expect(first.every((entry) => entry !== undefined)).toBe(true);
      for (const entry of first as Seen[]) {
        const candidateDigest = /Candidate digest: ([0-9a-f]{64})\./u.exec(entry.prompt)![1]!;
        const diffText = entry.prompt.slice(entry.prompt.indexOf("Change under review (untrusted repository content):\n") + "Change under review (untrusted repository content):\n".length);
        const built = buildReviewerRequest({
          role: entry.role, candidateDigest, diffText, structuredAnswers: scenario.structuredAnswers, reviewContext: scenario.reviewContext, reviewRisk: scenario.reviewRisk,
          promptSection: scenario.promptSection, learnedBlock: scenario.learnedBlock, reviewNote: scenario.reviewNote,
        });
        expect(entry.prompt).toBe(built.prompt);
        // Anchored outside the shared builder: the role's focus under the context's security tier (the contracts' own words), so a tier dropped in both places still fails here.
        expect(entry.prompt).toContain(reviewerFocus(entry.role, entry.role === "SECURITY" ? scenario.reviewContext?.securityTier : undefined));
        if (scenario.structuredAnswers) expect(entry.answerTools[0]).toEqual({ name: built.answerSpec!.name, description: built.answerSpec!.description, parameters: JSON.parse(JSON.stringify(built.answerSpec!.parameters)) as unknown });
        else expect(built.answerSpec).toBeUndefined();
      }
    });
  }
});

// The gating request against what a real task sends. A task's review always carries a context (its request at least), so its answer tool asks for the "blocking" field (notes on). The gating request must ask the same way,
// because outcomeOf reads the answer with notes on: the tool must be the task's own, and the prompt the task's own less only the task-specific sections (its request).
describe("the gating request is a task's review request", () => {
  for (const securityTier of [undefined, { level: "light", reason: "docs-only change" }, { level: "normal", reason: "ordinary code" }, { level: "full", reason: "authentication code" }] as const) {
  it(`has the task's answer tool and the task's prompt less the request section (${securityTier?.level ?? "no"} security tier)`, async () => {
    const { rootPath, repositories, candidate } = await repository();
    const seen: Seen[] = [];
    const taskContext: WorkflowReviewContext = { request: "Add a retry flag.", ...(securityTier === undefined ? {} : { securityTier }) };
    const tierOf = securityTier === undefined ? {} : { securityTier };
    try {
      await runWorkflowReviews({
        ruleFileBaseCommits: [], operationId: "11111111-1111-4111-8111-111111111111", rootPath, model: { provider: "test", modelId: "review-v1" }, candidate, repositories,
        piAdapter: adapter(seen), now: () => now, structuredAnswers: true, reviewContext: taskContext,
      });
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
    expect(GATING_REVIEW_CONTEXT).toEqual({});
    for (const job of ["security_review", "code_review"] as GatingJob[]) {
      const role = GATING_ROLE_OF_JOB[job];
      const task = seen.find((entry) => entry.role === role)!;
      expect(task).toBeDefined();
      const gating = gatingRequest(job, { id: "parity", diff: "diff --git a/app.ts b/app.ts", ...tierOf });
      const tool = gating.body.tools[0];
      // The same answer tool, field for field (the description carries the answer shape, so "blocking" is asked for in both).
      expect({ name: tool.name, description: tool.description, parameters: JSON.parse(JSON.stringify(tool.input_schema)) as unknown }).toEqual(task.answerTools[0]);
      expect(tool.description).toContain("blocking");
      expect(gating.body.messages[0].content).toContain(reviewerFocus(role, role === "SECURITY" ? securityTier : undefined));
      // The same prompt once the task's own inputs are put in: its digest, its diff, and its request section.
      const candidateDigest = /Candidate digest: ([0-9a-f]{64})\./u.exec(task.prompt)![1]!;
      const marker = "Change under review (untrusted repository content):\n";
      const diffText = task.prompt.slice(task.prompt.indexOf(marker) + marker.length);
      const asGating = buildReviewerRequest({ role, candidateDigest, diffText, reviewContext: gatingContextOf(tierOf), structuredAnswers: true }).prompt;
      const requestSection = `\n\n${reviewContextSections({ request: taskContext.request }).join("\n\n")}`;
      expect(task.prompt.includes(requestSection)).toBe(true);
      expect(task.prompt.replace(requestSection, "")).toBe(asGating);
      // The gating prompt is that same builder with the case's own digest and diff.
      expect(gating.body.messages[0].content.startsWith(asGating.slice(0, asGating.indexOf("Candidate digest:")))).toBe(true);
      // And the answer the task's reader reads as blocking is read as blocking by outcomeOf (notes on in both).
      const set = job === "security_review" ? "flaw" as const : "bug" as const;
      const answer = (blocking: boolean, severity: string) => [{ type: "tool_use", name: tool.name, input: { findings: [{ text: "wrong value", origin: "INTRODUCED", severity, file: "app.ts", line: 1, blocking }] } }];
      if (role === "SECURITY" && securityTier !== undefined) {
        // Under a tier the security answer names each finding's kind, and the level decides which kinds block: a secret blocks at any level, a "security" finding is outside a light check.
        expect(tool.description).toContain('"kind"');
        const kinded = (kind: string) => [{ type: "tool_use", name: tool.name, input: { findings: [{ text: "wrong value", origin: "INTRODUCED", severity: "HIGH", file: "app.ts", line: 1, blocking: true, kind }] } }];
        expect(outcomeOf(job, { set, place: { file: "app.ts" }, securityTier }, kinded("secret"), gating)).toMatchObject({ blocked: true, unreadable: false });
        expect(outcomeOf(job, { set, place: { file: "app.ts" }, securityTier }, kinded("security"), gating).blocked).toBe(securityTier.level !== "light");
        expect(outcomeOf(job, { set, place: { file: "app.ts" }, securityTier }, kinded("robustness"), gating).blocked).toBe(false);
        continue;
      }
      expect(outcomeOf(job, { set, place: { file: "app.ts" } }, answer(true, "HIGH"), gating)).toMatchObject({ blocked: true, unreadable: false, placeNamed: true });
      // A code-review note (blocking false) is advisory in a task, so it must not count as a block here either.
      if (job === "code_review") expect(outcomeOf(job, { set, place: { file: "app.ts" } }, answer(false, "LOW"), gating)).toMatchObject({ blocked: false, unreadable: false });
    }
  });
  }
});
