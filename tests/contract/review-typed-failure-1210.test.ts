// Stops lane (one-plan 1210, M1): a review's failure reason is typed where the failure happens and is never rewritten.
//   - a known reason is never replaced by USAGE_UNAVAILABLE (a review that never started, or whose usage could not be read): the lost usage is a note (`usageUnrecorded`) beside the first reason;
//   - no reason is chosen by matching words in an error message.
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PiSessionAdapter } from "../../packages/worker/src/pi-session.js";
import { runWorkflowReviews } from "../../packages/worker/src/verification/review.js";
import { readCandidateRepositories } from "../../packages/worker/src/verification/candidate.js";

const execFile = promisify(execFileCallback);
let rootPath = "";
let repositoryDirectory = "";
let candidate: Awaited<ReturnType<typeof readCandidateRepositories>>;
const repositories = () => [{ repositoryId: "payments", directory: repositoryDirectory }];
const base = { ruleFileBaseCommits: [], operationId: "11111111-1111-4111-8111-111111111111", model: { provider: "test", modelId: "review-v1" } } as const;

beforeAll(async () => {
  rootPath = await mkdtemp(join(tmpdir(), "agentx-review-typed-"));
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

interface Options { prompt?: () => Promise<void>; stats?: "ok" | "throws"; createFails?: Error }
function adapter(options: Options = {}): PiSessionAdapter {
  return {
    async create(input) {
      if (options.createFails !== undefined) throw options.createFails;
      const sessionFile = join(input.sessionDirectory, `${input.conversationId}.jsonl`);
      await writeFile(sessionFile, "{}");
      let listener: ((event: unknown) => void) | undefined;
      return {
        conversationId: input.conversationId ?? "review-session",
        sessionFile,
        async prompt() {
          await options.prompt?.();
          listener?.({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"findings":[]}' }] } });
        },
        async abort() {},
        getModel: () => ({ provider: "test", modelId: "review-v1" }),
        getSessionStats: () => { if (options.stats === "throws") throw new Error("no stats"); return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0 } as never; },
        subscribe(callback) { listener = callback; return () => { listener = undefined; }; },
        dispose() {},
      };
    },
  };
}
const run = (piAdapter: PiSessionAdapter, extra: Record<string, unknown> = {}) =>
  runWorkflowReviews({ ...base, rootPath, candidate, repositories: repositories(), piAdapter, onUsage: async () => undefined, ...extra });
const reasons = (reports: Array<{ status: string; failureReason?: string | undefined }>) => reports.map((report) => [report.status, report.failureReason]);
const unrecorded = (reports: Array<{ usageUnrecorded?: true | undefined }>) => reports.map((report) => report.usageUnrecorded === true);

describe("a review's failure reason is typed and never rewritten", () => {
  it("a session that ran and whose usage cannot be read keeps the reason it already had and notes the lost usage, even when the code also changed during it (it may have spent money)", async () => {
    const changing = adapter({ stats: "throws", prompt: async () => { await writeFile(join(repositoryDirectory, "app.ts"), `export const value = ${String(Math.random())};\n`); } });
    // The first review ran a session (its usage is lost, its reason CANDIDATE_CHANGED stands); the second found the code already changed and ran none, so it has no usage note.
    const reports = await run(changing);
    expect(reasons(reports)).toEqual([["UNKNOWN", "CANDIDATE_CHANGED"], ["UNKNOWN", "CANDIDATE_CHANGED"]]);
    expect(unrecorded(reports)).toEqual([true, false]);
    // put the file back so later cases see the candidate they were built from
    await writeFile(join(repositoryDirectory, "app.ts"), "export const value = 1;\n");
  });

  it("keeps CANDIDATE_CHANGED when the workspace changed before any reviewer session ran: fail closed, no usage, never USAGE_UNAVAILABLE", async () => {
    await writeFile(join(repositoryDirectory, "app.ts"), "export const value = 2;\n");
    try {
      const usage: unknown[] = [];
      const reports = await run(adapter(), { onUsage: async (entry: unknown) => { usage.push(entry); } });
      expect(reasons(reports)).toEqual([["UNKNOWN", "CANDIDATE_CHANGED"], ["UNKNOWN", "CANDIDATE_CHANGED"]]);
      // Never a pass: no finding-free answer was counted, and nothing was reported for a session that did not run.
      expect(reports.every((report) => report.status === "UNKNOWN" && report.findings.length === 0)).toBe(true);
      expect(usage).toEqual([]);
    } finally { await writeFile(join(repositoryDirectory, "app.ts"), "export const value = 1;\n"); }
  });

  it("keeps the reason of a review whose session never started: no usage is reported, and USAGE_UNAVAILABLE never replaces it", async () => {
    const usage: unknown[] = [];
    const reports = await run(adapter({ createFails: new Error("could not start") }), { onUsage: async (entry: unknown) => { usage.push(entry); } });
    expect(reasons(reports)).toEqual([["UNKNOWN", "SESSION_FAILED"], ["UNKNOWN", "SESSION_FAILED"]]);
    expect(usage).toEqual([]);
  });

  it("when a session ran and the usage reporter throws, TIMEOUT and SESSION_FAILED stay the reason and the lost usage is noted; a review with no earlier reason is USAGE_UNAVAILABLE", async () => {
    const stuck = adapter({ prompt: () => new Promise(() => undefined) });
    const ledgerDown = async () => { throw new Error("ledger down"); };
    const timedOut = await run(stuck, { timeoutMs: 5, onUsage: ledgerDown });
    expect(reasons(timedOut)).toEqual([["UNKNOWN", "TIMEOUT"], ["UNKNOWN", "TIMEOUT"]]);
    expect(unrecorded(timedOut)).toEqual([true, true]);
    const failing = adapter({ prompt: async () => { throw new Error("model call failed"); } });
    const failed = await run(failing, { onUsage: ledgerDown });
    expect(reasons(failed)).toEqual([["UNKNOWN", "SESSION_FAILED"], ["UNKNOWN", "SESSION_FAILED"]]);
    expect(unrecorded(failed)).toEqual([true, true]);
    // without a usage failure the true reasons stand
    expect(reasons(await run(stuck, { timeoutMs: 5 }))).toEqual([["UNKNOWN", "TIMEOUT"], ["UNKNOWN", "TIMEOUT"]]);
    expect(reasons(await run(failing))).toEqual([["UNKNOWN", "SESSION_FAILED"], ["UNKNOWN", "SESSION_FAILED"]]);
    expect(reasons(await run(adapter(), { onUsage: async () => { throw new Error("ledger down"); } }))).toEqual([["UNKNOWN", "USAGE_UNAVAILABLE"], ["UNKNOWN", "USAGE_UNAVAILABLE"]]);
  });

  it("never reads a reason out of an error's words", async () => {
    // Every word the old code looked for, in an error that is none of those failures: it is the session's.
    const misleading = new Error("candidate changed: timed out, interrupted, final assistant answer missing");
    expect(reasons(await run(adapter({ createFails: misleading })))).toEqual([["UNKNOWN", "SESSION_FAILED"], ["UNKNOWN", "SESSION_FAILED"]]);
  });

  it("still reports an interrupted review as INTERRUPTED", async () => {
    const stop = new AbortController();
    stop.abort();
    const reports = await run(adapter(), { signal: stop.signal });
    expect(reports.map((report) => report.status)).toEqual(["INTERRUPTED", "INTERRUPTED"]);
    expect(reports.map((report) => report.failureReason)).toEqual(["INTERRUPTED", "INTERRUPTED"]);
  });
});
