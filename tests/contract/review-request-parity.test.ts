// The reviewer request has ONE builder (review.ts): a task's review and the gating test both send what buildReviewerRequest makes, so the gating score is for what a task really sends.
// This holds the two together: the prompt a task's review session is given, over a scripted session, is the one buildReviewerRequest builds from the same inputs (and the answer tool is its spec).
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { WorkflowReviewContext } from "@agentx/contracts";
import { buildReviewerRequest, runWorkflowReviews } from "../../packages/worker/src/verification/review.js";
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

interface Seen { role: "CRITIC" | "SECURITY"; prompt: string; answerTools: Array<{ name: string; description: string }> }

function adapter(seen: Seen[]): PiSessionAdapter {
  return {
    async create(input) {
      const sessionFile = join(input.sessionDirectory, `${input.conversationId}.jsonl`);
      await writeFile(sessionFile, "{}");
      let listener: ((event: unknown) => void) | undefined;
      let role: "CRITIC" | "SECURITY" = "SECURITY";
      const tools = ((input as { answerTools?: readonly { name: string; description: string }[] }).answerTools ?? []).map(({ name, description }) => ({ name, description }));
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
  { name: "with the request and the checks' summary", structuredAnswers: true, reviewContext: { request: "Add a retry flag.", checkOutput: "Unit: passed; tests 4 passed, 0 failed, 0 errored, 0 skipped" } },
  { name: "round two with earlier findings of both roles", structuredAnswers: true, reviewContext: { earlier: [{ role: "CRITIC", text: "Null deref on empty cart", file: "src/cart.ts", line: 4 }, { role: "SECURITY", text: "Token logged in clear" }] } },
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
        if (scenario.structuredAnswers) expect(entry.answerTools[0]).toEqual({ name: built.answerSpec!.name, description: built.answerSpec!.description });
        else expect(built.answerSpec).toBeUndefined();
      }
    });
  }
});
