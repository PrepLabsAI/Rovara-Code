// Beta 2026-12-15 (stop words): a spending limit that refuses a REVIEWER's model call ended the review as a review with no answer (status UNKNOWN, SESSION_FAILED), so the run SUCCEEDED, no limit was recorded, and the task page said the review did not
// finish with a Retry reviews the spent limit would refuse again. The limit now ends the run with its own typed stop (`error.stop`, which the worker sends beside the error), after the reviewer's spend was reported and with no reviewer left running.
//   - every limit a customer sets (the task's own, the company's month...) is that stop; a reviewer's own ceiling, or a limit this release does not know, is still one review with no answer;
//   - a key the control plane refuses for a spent limit (before any call) is that stop too.
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ModelBudgetExhaustedError } from "@agentx/model-runtime";
import { budgetExhaustedMarker, type ModelBudgetScope } from "../../packages/model-runtime/src/budget.js";
import type { PiSessionAdapter } from "../../packages/worker/src/pi-session.js";
import { runWorkflowReviews } from "../../packages/worker/src/verification/review.js";
import { readCandidateRepositories } from "../../packages/worker/src/verification/candidate.js";

const execFile = promisify(execFileCallback);
let rootPath = "";
let repositoryDirectory = "";
let candidate: Awaited<ReturnType<typeof readCandidateRepositories>>;
const repositories = () => [{ repositoryId: "payments", directory: repositoryDirectory }];
const base = { ruleFileBaseCommits: [], operationId: "11111111-1111-4111-8111-111111111111", model: { provider: "test", modelId: "review-v1" } } as const;
const TASK_FIGURES = { spentMicros: 10_000_000, limitMicros: 10_000_000 };

beforeAll(async () => {
  rootPath = await mkdtemp(join(tmpdir(), "agentx-review-limit-"));
  repositoryDirectory = join(rootPath, "repo", "payments");
  await mkdir(repositoryDirectory, { recursive: true });
  const git = async (...args: string[]) => { await execFile("git", ["-C", repositoryDirectory, ...args], { encoding: "utf8" }); };
  await git("init", "--quiet");
  await git("config", "user.email", "review@example.invalid");
  await git("config", "user.name", "Review Test");
  await writeFile(join(repositoryDirectory, "app.ts"), "export const value = 1;\n");
  await git("add", "app.ts");
  await git("commit", "--quiet", "-m", "baseline");
  const head = (await execFile("git", ["-C", repositoryDirectory, "rev-parse", "HEAD"], { encoding: "utf8" })).stdout.trim();
  candidate = await readCandidateRepositories([{ ...repositories()[0]!, baseCommitSha: head }]);
});
afterAll(async () => { await rm(rootPath, { recursive: true, force: true }); });

/** A reviewer whose model call the gateway refused for `scope` (Pi carries only text: the refusal reaches the session as the assistant message's error text), or whose key was refused before any call. */
function refusedBy(scope: ModelBudgetScope, options: { figures?: typeof TASK_FIGURES; keyRefused?: boolean } = {}): { adapter: PiSessionAdapter; created: () => number } {
  let created = 0;
  return {
    created: () => created,
    adapter: {
      async create(input) {
        created += 1;
        if (options.keyRefused === true) throw new ModelBudgetExhaustedError(scope, undefined, options.figures);
        const sessionFile = join(input.sessionDirectory, `${input.conversationId}.jsonl`);
        await writeFile(sessionFile, "{}");
        let listener: ((event: unknown) => void) | undefined;
        return {
          conversationId: input.conversationId ?? "review-session",
          sessionFile,
          async prompt() { listener?.({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: budgetExhaustedMarker(scope, undefined, options.figures), content: [] } }); },
          async abort() {},
          getModel: () => ({ provider: "test", modelId: "review-v1" }),
          getSessionStats: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0 }) as never,
          subscribe(callback) { listener = callback; return () => { listener = undefined; }; },
          dispose() {},
        };
      },
    },
  };
}
const run = (piAdapter: PiSessionAdapter, extra: Record<string, unknown> = {}) =>
  runWorkflowReviews({ ...base, rootPath, candidate, repositories: repositories(), piAdapter, onUsage: async () => undefined, ...extra });

describe("a spending limit that refuses a reviewer ends the run with that limit's own stop", () => {
  it("the task's own limit, reached at the first reviewer: the run ends with the typed stop and the task's figures, after the reviewer's spend was reported, and the second review never starts", async () => {
    const refused = refusedBy("task", { figures: TASK_FIGURES });
    const usage: string[] = [];
    const ended = await run(refused.adapter, { onUsage: async (entry: { role: string }) => { usage.push(entry.role); } }).then(() => undefined, (error: unknown) => error);
    expect(ended).toBeInstanceOf(ModelBudgetExhaustedError);
    expect((ended as ModelBudgetExhaustedError).stop).toEqual({ limit: "task", ...TASK_FIGURES });
    expect(usage, "what the refused reviewer spent is reported before the run ends").toEqual(["CRITIC"]);
    expect(refused.created(), "the other review is not paid for once the limit refused the first").toBe(1);
  });

  it.each<ModelBudgetScope>(["org", "company_day", "member", "project", "project_task", "upkeep", "rovara_allowance"])("the %s limit ends the run with its own stop (never a review that merely has no answer)", async (scope) => {
    const ended = await run(refusedBy(scope).adapter).then(() => undefined, (error: unknown) => error);
    expect(ended).toBeInstanceOf(ModelBudgetExhaustedError);
    expect((ended as ModelBudgetExhaustedError).stop.limit).toBe(scope === "project_task" ? "project_task" : scope);
  });

  it("a key refused for a spent limit before any call is that stop too", async () => {
    const ended = await run(refusedBy("org", { keyRefused: true }).adapter).then(() => undefined, (error: unknown) => error);
    expect(ended).toBeInstanceOf(ModelBudgetExhaustedError);
    expect((ended as ModelBudgetExhaustedError).stop.limit).toBe("org");
  });

  it.each<ModelBudgetScope>(["reviewer", "stage", "other"])("a %s ceiling is not a limit a customer sets: that review alone has no answer, as before", async (scope) => {
    const reports = await run(refusedBy(scope).adapter);
    expect(reports.map((report) => [report.status, report.failureReason])).toEqual([["UNKNOWN", "SESSION_FAILED"], ["UNKNOWN", "SESSION_FAILED"]]);
  });
});
