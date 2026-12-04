// Never quietly unverified, the review follow-ups: (1) the "Rovara" Check on a head whose rerun of the builder's tests failed is never a green Ready, (2) the reviewers are told the rerun result as data,
// (3) a part of a split run records its commands, so the final rerun covers the parts.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { matchTestCommand, rovaraCheckOf, type RovaraCheckInput, type WorkflowSnapshot } from "../../packages/contracts/src/index.js";
import { reviewChecksOf } from "../../packages/broker/src/core/build-step/start.js";
import { syncSummaryCheck } from "../../packages/broker/src/core/merge/index.js";
import { CommandRecorder } from "../../packages/worker/src/verification/recorder.js";
import { partRecorder, partRecordingExtension, recordPart, rootedReplay } from "../../packages/worker/src/verification/part-recorder.js";
import { ORG, mergeWorld } from "../support/merge-world.js";

const DIGEST = "d".repeat(64);
const READY: RovaraCheckInput = { proof: { kind: "proceed", warns: false, relaxed: false, provenCount: 0, reasons: [] }, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed", firstSeenAtMs: 1, nowMs: 2 };

describe("the Rovara Check never says Ready for a head whose rerun of the builder's tests failed", () => {
  it("is neutral, says Rovara's test run failed, and names it in the text, even where the customer's CI passed", () => {
    for (const [agentRerun, words] of [["failed", "Rovara's test run failed"], ["partly", "Rovara's test run partly failed"]] as const) {
      const check = rovaraCheckOf({ ...READY, agentRerun });
      expect(check.status).toBe("completed");
      expect(check.conclusion).toBe("neutral");
      expect(check.title).toBe(`${words} (it does not block the merge)`);
      expect(check.text).toContain(`**Rovara's test run**\n- ${words}`);
      expect(`${check.title}${check.summary}`).not.toContain("Ready");
    }
  });
  it("is the green Ready it was when no rerun failed", () => {
    expect(rovaraCheckOf(READY).text).not.toContain("Rovara's test run");
    expect(rovaraCheckOf(READY)).toMatchObject({ conclusion: "success", title: "Ready" });
    expect(rovaraCheckOf({ ...READY, proof: { kind: "proceed", warns: false, relaxed: false, provenCount: 2, reasons: [] } }).title).toBe("Ready: the change proof holds");
  });
  it("a held proof or a failed full suite is still the failure it was", () => {
    expect(rovaraCheckOf({ ...READY, agentRerun: "failed", fullSuite: "failed" })).toMatchObject({ conclusion: "failure", title: "The full suite failed." });
    expect(rovaraCheckOf({ ...READY, agentRerun: "failed", proof: { kind: "held", reasons: ["proof_failed"], provenCount: 0 } }).conclusion).toBe("failure");
  });
  it("the schema refuses any other value, and then the Check is the fixed neutral refusal", () => {
    expect(rovaraCheckOf({ ...READY, agentRerun: "bogus" as never }).title).toBe("Rovara could not finish");
  });

  async function written(verification: unknown, candidateDigest = DIGEST) {
    const w = await mergeWorld();
    const pr = w.prs[0]!;
    const task = await w.task();
    const host = (await w.host.repository("web", 1, "app", ORG))!.codeHost;
    const result = await syncSummaryCheck({ store: w.store, now: () => 5, source: { enabled: () => true } }, {
      task: { ...task, orgId: ORG, workflow: { ...task.workflow, candidate: { digest: candidateDigest }, verification } as unknown as WorkflowSnapshot }, pullRequest: pr, codeHost: host, repositoryUrl: "https://github.com/acme/app", scope: { orgId: ORG },
      status: { headRevision: pr.head, draft: false, state: "open" }, ci: "passing", ciMode: "their_ci_fix", headByRovara: true, ready: true, proofHoldOn: false,
    });
    expect(result).toBe("written");
    return pr.model.summaryChecks[pr.model.summaryChecks.length - 1]!.payload;
  }
  const review = (agentRerun: Array<{ command: string; status: string }> | undefined, candidateDigest = DIGEST) => ({ candidateDigest, results: [], reviewOnly: true, ...(agentRerun === undefined ? {} : { agentRerun }) });

  it("through the pass: a failed or partly failed rerun for the candidate writes the warning, never Ready", async () => {
    expect((await written(review([{ command: "npm test", status: "FAILED" }]))).title).toContain("Rovara's test run failed");
    expect((await written(review([{ command: "a", status: "PASS" }, { command: "b", status: "FAILED" }]))).title).toContain("Rovara's test run partly failed");
    expect((await written(review([{ command: "a", status: "UNKNOWN" }]))).conclusion).toBe("neutral");
  });
  it("through the pass: a passing rerun, no rerun, or a rerun for an earlier candidate leaves the Check as it was", async () => {
    expect(await written(review([{ command: "npm test", status: "PASS" }]))).toMatchObject({ conclusion: "success" });
    expect(await written(review(undefined))).toMatchObject({ conclusion: "success" });
    expect(await written(review([{ command: "npm test", status: "FAILED" }], "e".repeat(64)))).toMatchObject({ conclusion: "success" });
  });
});

describe("the reviewers are told how Rovara's rerun of the builder's tests ended, as data", () => {
  const workflow = (verification: unknown, noneReason?: string) => ({ verification, ...(noneReason === undefined ? {} : { checkPolicy: { noneReason } }) }) as unknown as WorkflowSnapshot;
  it("a review-only task sends each rerun command and PASS, FAILED or UNKNOWN, cut and capped", () => {
    const sent = reviewChecksOf(workflow({ candidateDigest: DIGEST, results: [], reviewOnly: true, agentRerun: [{ command: "npm test", status: "PASS" }, { command: "x".repeat(400), status: "FAILED" }, { command: "go test", status: "timed_out" }] }));
    expect(sent).toMatchObject({ reviewOnly: true, checks: [] });
    expect(sent?.rerun).toEqual([{ command: "npm test", status: "PASS" }, { command: "x".repeat(300), status: "FAILED" }, { command: "go test", status: "UNKNOWN" }]);
    const many = reviewChecksOf(workflow({ candidateDigest: DIGEST, results: [], reviewOnly: true, agentRerun: Array.from({ length: 20 }, (_, index) => ({ command: `t${String(index)}`, status: "PASS" })) }));
    expect(many?.rerun).toHaveLength(16);
  });
  it("no rerun sends none, so the reviewers hear review only as before", () => {
    expect(reviewChecksOf(workflow({ candidateDigest: DIGEST, results: [], reviewOnly: true }, "Docs only."))).toEqual({ reviewOnly: true, checks: [], noneReason: "Docs only." });
  });
});

describe("a part of a split run records its commands, so the final rerun covers the parts", () => {
  function pretendPi() {
    const handlers = new Map<string, (event: never, context: { signal?: AbortSignal }) => unknown>();
    return { on: (name: string, handler: (event: never, context: { signal?: AbortSignal }) => unknown) => { handlers.set(name, handler); }, call: async (name: string, event: unknown) => handlers.get(name)?.(event as never, {}) };
  }
  const bash = (id: string, command: string) => ({ toolCallId: id, toolName: "bash", input: { command } });
  async function ran(part: CommandRecorder, command: string, exit: number, id = "c1") {
    const pi = pretendPi();
    (partRecordingExtension(part).factory as (pi: unknown) => void)(pi);
    await pi.call("tool_call", bash(id, command));
    await pi.call("tool_result", { ...bash(id, command), isError: exit !== 0, content: [{ type: "text", text: exit === 0 ? "ok" : `Command exited with code ${String(exit)}` }], structuredContent: { exit_code: exit } });
    await pi.call("tool_execution_end", { toolCallId: id });
    await part.settled();
  }
  const mainRecorder = () => new CommandRecorder({ fingerprint: async () => "main" });

  it("a part's test command is recorded by its recorder and adopted by the run's", async () => {
    const root = await mkdtemp(join(tmpdir(), "rovara-part-rec-"));
    try {
      const copy = join(root, ".parts/a/app"), repo = join(root, "repo/app");
      const part = partRecorder({ partDirectory: copy, repositoryDirectory: repo, rootPath: root, repositoryId: "app", onDiagnostic: () => undefined });
      await ran(part, "node --test demo/health.test.js", 0);
      const run = mainRecorder();
      expect(run.firstRuns()).toEqual([]);
      run.adopt(part.firstRuns());
      expect(run.firstRuns().map((entry) => entry.replay)).toEqual(["node --test demo/health.test.js"]);
      // The part's exit code was measured in its own copy: it is not the run's "before".
      expect(run.firstRuns()[0]).toMatchObject({ exitCode: undefined, afterFirstEdit: true });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("a command that is not a test is not recorded, and a replay the run already has is kept as it is", async () => {
    const root = await mkdtemp(join(tmpdir(), "rovara-part-rec-"));
    try {
      const part = partRecorder({ partDirectory: join(root, "p"), repositoryDirectory: join(root, "r"), rootPath: root, repositoryId: "app", onDiagnostic: () => undefined });
      await ran(part, "ls -la", 0, "a");
      await ran(part, "npm test", 1, "b");
      expect(part.firstRuns().map((entry) => entry.replay)).toEqual(["npm test"]);
      const run = mainRecorder();
      const first = (await (async () => { await ran(run, "npm test", 0, "m"); return run.firstRuns(); })())[0]!;
      run.adopt(part.firstRuns());
      expect(run.firstRuns()).toHaveLength(1);
      expect(run.firstRuns()[0]).toMatchObject({ exitCode: first.exitCode });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("a cd into a folder of the part's copy is read as the same folder of the repository, where the rerun runs it", async () => {
    const root = await mkdtemp(join(tmpdir(), "rovara-part-rec-"));
    try {
      const copy = join(root, ".parts/a/app"), repo = join(root, "repo/app");
      const part = partRecorder({ partDirectory: copy, repositoryDirectory: repo, rootPath: root, repositoryId: "app", onDiagnostic: () => undefined });
      await ran(part, `cd ${join(copy, "service")} && npm test`, 0);
      expect(part.firstRuns().map((entry) => entry.replay)).toEqual(["cd repo/app/service && npm test"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe("recordPart: the part's commands reach the run's recorder when the part ends, and the run uses it", () => {
  it("a command the part ran in its copy with no cd of its own is replayed in the repository's folder, never at the workspace root", () => {
    const where = { rootPath: "/w", repositoryDirectory: "/w/repo/app" };
    expect(rootedReplay(where, "node --test demo/health.test.js")).toBe("cd repo/app && node --test demo/health.test.js");
    expect(matchTestCommand(rootedReplay(where, "npm test"))).toBe("cd repo/app && npm test");
    expect(rootedReplay(where, "cd repo/app/service && npm test")).toBe("cd repo/app/service && npm test");
    expect(rootedReplay({ rootPath: "/w", repositoryDirectory: "/w" }, "npm test")).toBe("npm test");
  });

  it("finish hands the part's test commands to the run, win or lose, and never throws", async () => {
    const root = await mkdtemp(join(tmpdir(), "rovara-part-rec-"));
    try {
      const run = new CommandRecorder({ fingerprint: async () => "main" });
      const recording = recordPart({ partDirectory: join(root, "p"), repositoryDirectory: join(root, "r"), rootPath: root, repositoryId: "app", onDiagnostic: () => undefined }, run);
      const handlers = new Map<string, (event: never, context: { signal?: AbortSignal }) => unknown>();
      (recording.extension.factory as (pi: unknown) => void)({ on: (name: string, handler: (event: never, context: { signal?: AbortSignal }) => unknown) => { handlers.set(name, handler); } });
      const call = { toolCallId: "t1", toolName: "bash", input: { command: "pytest -q" } };
      await handlers.get("tool_call")?.(call as never, {});
      handlers.get("tool_result")?.({ ...call, isError: false, content: [{ type: "text", text: "ok" }], structuredContent: { exit_code: 0 } } as never, {});
      expect(run.firstRuns()).toEqual([]);
      await recording.finish();
      expect(run.firstRuns().map((entry) => entry.replay)).toEqual(["cd r && pytest -q"]);
      await expect(recording.finish()).resolves.toBeUndefined();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("the worker's parts use it: each part session carries the recording extension and ends by finishing it", async () => {
    // The parts run in a real session with a model, so the wiring is pinned in the source: both lines must stay where a part is made and where it ends.
    const source = await readFile(join(import.meta.dirname, "../../packages/worker/src/run-task.ts"), "utf8");
    const parts = source.slice(source.indexOf("const runOnePart"), source.indexOf("await executeParallelWorkflowDependencies"));
    expect(parts).toMatch(/const partCommands = recordPart\(\{[^}]*\}, recorder\);/u);
    expect(parts).toMatch(/extensionFactories: \[toolLoopGuardExtension\(guard\), partCommands\.extension\]/u);
    expect(parts.slice(parts.indexOf("} finally {"))).toContain("await partCommands.finish();");
  });
});
