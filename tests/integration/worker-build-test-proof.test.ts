// FAIL BEFORE, PASS AFTER in Build: through the real IMPLEMENT run on the worker's real Pi session (the faux model writes the files), the project's check passes, the tests the
// builder added are compared with the code as it was before the change, and a test that passes there too gives the builder exactly one extra turn. The runner is the fake of
// tests/support/test-proof-fixture.ts, which reads the workspace files it finds, so the run on the original code really sees the original code. Offline.
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CheckReportSchema, PROOF_RULES_VERSION, TEST_PROOF_ARTIFACT, TestProofSchema, plannedTestLines, type CheckReport, type ProjectCommand, type WorkerInvocation } from "../../packages/contracts/src/index.js";
import type { WorkerArtifact } from "../../packages/worker/src/artifacts.js";
import type { WorkerEvent } from "../../packages/worker/src/events.js";
import { createDefaultPiSessionAdapter, type PiSessionAdapter } from "../../packages/worker/src/pi-session.js";
import { runTaskInvocation } from "../../packages/worker/src/run-task.js";
import { projectCheckKey } from "../../packages/worker/src/verification/check-history.js";
import { createFixtureDirectory } from "../fixtures/index.js";
import { FAUX_MODEL, fauxModelRuntime } from "../support/faux-model.js";
import { fakeTestRunner } from "../support/test-proof-fixture.js";

const DONE = "Rovara result: done";
const npmTest: ProjectCommand = { cwd: "app", executable: "npm", args: ["test"], timeoutSeconds: 60 };
const SOURCE = (n: number, note = "") => `export const value = ${String(n)};${note}\n`;
const TEST = (n: number) => `import { value } from "./bug.js";\nexpect(value).toBe(${String(n)});\n`;
const gitIn = (directory: string, ...args: string[]): string => execFileSync("git", ["-C", directory, "-c", "user.name=AgentX Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();

/** A workspace root whose manifest names one committed repository `app` (src/bug.ts = 1), with the project check prepared. */
async function workspace(): Promise<string> {
  const rootPath = await createFixtureDirectory("agentx-build-proof-");
  const repository = join(rootPath, "app");
  await mkdir(join(rootPath, ".agentx"));
  await mkdir(join(repository, "src"), { recursive: true });
  await writeFile(join(repository, "src/bug.ts"), SOURCE(1));
  await writeFile(join(repository, "README.md"), "fixture\n");
  execFileSync("git", ["init", "-q", repository]);
  gitIn(repository, "add", ".");
  gitIn(repository, "commit", "-qm", "fixture");
  await writeFile(join(rootPath, ".agentx/preparation-manifest.json"), JSON.stringify({
    schemaVersion: 2, projectName: "verify", projectRevision: 1,
    repositories: [{ name: "app", path: "app", defaultBranch: "main", resolvedCommit: gitIn(repository, "rev-parse", "HEAD"), resolvedAt: new Date().toISOString(), completedAt: new Date().toISOString() }],
    completedSetupSteps: [], readinessResults: [], readinessCommandKeys: [projectCheckKey(npmTest)], creationIdentity: "fixture", arch: process.arch, complete: true, updatedAt: new Date().toISOString(),
  }));
  return rootPath;
}

const writes = (source: string, test: string) => fauxAssistantMessage([
  fauxToolCall("write", { path: "app/src/bug.ts", content: source }, { id: "write-source" }),
  fauxToolCall("write", { path: "app/src/bug.test.ts", content: test }, { id: "write-test" }),
], { stopReason: "toolUse" });

/** `broker` is what the broker said: "new" sends `checkReportNewTests` on a build run (it reads `newTests`), "old" is a broker that does not know the field and sends nothing. */
async function run(steps: FauxResponseStep[], workflowMode: "IMPLEMENT" | undefined, toolCallLimit?: number, broker: "new" | "old" = "new", planMarkdown?: string) {
  const { modelRuntime, faux } = await fauxModelRuntime();
  const requests: Array<Array<{ role: string; content: unknown }>> = [];
  faux.setResponses(steps.map((step): FauxResponseStep => async (context: TranscriptContext, ...rest) => {
    requests.push(JSON.parse(JSON.stringify(context.messages.filter((message) => (message as { role: string }).role !== "system"))) as typeof requests[number]);
    return typeof step === "function" ? step(context, ...rest) : step;
  }));
  const base = createDefaultPiSessionAdapter({ modelRuntime: async () => ({ runtime: modelRuntime, model: FAUX_MODEL }) });
  const shell: BashOperations = { exec: async (_command, _cwd, options) => { options.onData(Buffer.from("ok\n")); return { exitCode: 0 }; } };
  const piAdapter: PiSessionAdapter = { create: (input) => base.create({ ...input, bashOperations: shell }) };
  const rootPath = await workspace();
  const invocation: Extract<WorkerInvocation, { kind: "task" }> = {
    protocolVersion: 1, kind: "task", operationId: randomUUID(), workspaceId: randomUUID(), fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64),
    payload: { conversationId: randomUUID(), prompt: "fix it", readiness: [npmTest], ...(workflowMode === undefined ? {} : { workflowMode }), ...(broker === "new" && workflowMode === "IMPLEMENT" ? { checkReportNewTests: true as const } : {}),
      ...(planMarkdown === undefined ? {} : { workflowApprovedPlan: { markdown: planMarkdown, sha256: "a".repeat(64), ownerInstructions: [] } }) },
  };
  const events: WorkerEvent[] = [];
  const artifacts: WorkerArtifact[] = [];
  let failure: unknown;
  try {
    await runTaskInvocation(invocation, {
      rootPath, model: FAUX_MODEL, piAdapter, checkRunners: fakeTestRunner(rootPath), ...(toolCallLimit === undefined ? {} : { toolCallLimit }),
      eventSink: async (batch) => { events.push(...batch); },
      artifactSink: async (artifact) => { artifacts.push(artifact); },
    });
  } catch (error) {
    failure = error;
  }
  const checks = artifacts.find((artifact) => artifact.name === "checks.json");
  const report: CheckReport | undefined = checks === undefined ? undefined : CheckReportSchema.parse(JSON.parse(checks.content));
  const progress = events.filter((event) => event.type === "progress").map((event) => JSON.stringify(event.payload));
  const lastRequestText = (requests.at(-1) ?? []).flatMap((message) => (Array.isArray(message.content) ? (message.content as Array<{ text?: string }>).map((part) => part.text ?? "") : [])).join("\n");
  // Beta 1211: the comparison behind `newTests`, saved beside the report for the broker's proof table.
  const proofFile = artifacts.find((artifact) => artifact.name === TEST_PROOF_ARTIFACT);
  const testProof = proofFile === undefined ? undefined : TestProofSchema.parse(JSON.parse(proofFile.content));
  return { failure, report, checksJson: checks?.content, progress, requests, lastRequestText, rootPath, readFile, testProof };
}

describe("fail before, pass after in the build step", () => {
  it("a new test that passes on the old code gets one extra turn naming it, then the result is recorded and the task is still verified", async () => {
    const result = await run([
      writes(SOURCE(1, " // refactored"), TEST(1)), fauxAssistantMessage(`Added a test.\n${DONE}`),
      fauxAssistantMessage(`Left the test as it is: the behaviour did not change.\n${DONE}`),
    ], "IMPLEMENT");
    expect(result.failure).toBeUndefined();
    // The model was asked three times: the work, the work's end, and the one extra turn. Never a fourth.
    expect(result.requests).toHaveLength(3);
    expect(result.lastRequestText).toContain("pass on the old code too, so they don't prove the change.");
    expect(result.lastRequestText).toContain("You have one more turn");
    expect(result.report).toMatchObject({ status: "verified", extraTry: "not_needed", newTests: { outcome: "did_not_prove", extraTurn: "given" } });
    // The comparison that stands is the one after the extra turn: it is saved, and it says the test passes on the old code too.
    expect(result.testProof?.items.some((item) => item.verdict === "does_not_prove")).toBe(true);
    expect(result.progress.some((line) => line.includes("New tests did not prove the change"))).toBe(true);
  }, 60_000);

  // Kills: `planned` left out in run-task.ts (review 1229).
  it("gives no extra turn when the plan the broker sent keeps behaviour only", async () => {
    const markdown = `# Plan\n\n## Tests named for each requirement\n${plannedTestLines({ requirements: [{ id: "1", keep: true, tests: [] }], onlyKeep: true }).join("\n")}\n`;
    const result = await run([writes(SOURCE(1, " // refactored"), TEST(1)), fauxAssistantMessage(`Added a test.\n${DONE}`)], "IMPLEMENT", undefined, "new", markdown);
    expect(result.failure).toBeUndefined();
    expect(result.requests).toHaveLength(2);
    expect(result.report).toMatchObject({ status: "verified", newTests: { outcome: "did_not_prove", extraTurn: "not_needed" } });
  }, 60_000);

  it("respects the tool-call limit: with too few calls left the builder is not given the turn, and the result is recorded at once", async () => {
    const result = await run([writes(SOURCE(1, " // refactored"), TEST(1)), fauxAssistantMessage(`Added a test.\n${DONE}`)], "IMPLEMENT", 21);
    expect(result.failure).toBeUndefined();
    expect(result.requests).toHaveLength(2);
    expect(result.report).toMatchObject({ status: "verified", newTests: { outcome: "did_not_prove", extraTurn: "not_needed" } });
    expect(result.progress.some((line) => line.includes("did not prove the change"))).toBe(true);
  }, 60_000);

  it("a correct test gets no extra turn and is recorded as proving the change", async () => {
    const result = await run([writes(SOURCE(2), TEST(2)), fauxAssistantMessage(`Fixed it, with a test.\n${DONE}`)], "IMPLEMENT");
    expect(result.failure).toBeUndefined();
    expect(result.requests).toHaveLength(2);
    expect(result.report).toMatchObject({ status: "verified", extraTry: "not_needed", newTests: { outcome: "proved", extraTurn: "not_needed" } });
    expect(result.progress.some((line) => line.includes("did not prove the change"))).toBe(false);
    // Beta 1211: the measurement is saved as test-proof.json, bound to the checked code, naming the check that failed on the original code, stamped with the proof rules.
    expect(result.testProof).toMatchObject({ status: "checked", proofRules: PROOF_RULES_VERSION, items: [expect.objectContaining({ checkId: "readiness:0", verdict: "proves_change" })] });
  }, 60_000);

  it("is the build step's only: another kind of coding run compares nothing and gives no turn", async () => {
    const result = await run([writes(SOURCE(1, " // refactored"), TEST(1)), fauxAssistantMessage(`Added a test.\n${DONE}`)], undefined);
    expect(result.failure).toBeUndefined();
    expect(result.requests).toHaveLength(2);
    expect(result.report?.newTests).toBeUndefined();
  }, 60_000);

  it("an older broker that sent no checkReportNewTests gets the report it always got: no comparison, no extra turn, no newTests (its strict schema would refuse the field)", async () => {
    const result = await run([writes(SOURCE(1, " // refactored"), TEST(1)), fauxAssistantMessage(`Added a test.\n${DONE}`)], "IMPLEMENT", undefined, "old");
    expect(result.failure).toBeUndefined();
    expect(result.requests).toHaveLength(2);
    expect(result.report).toMatchObject({ status: "verified" });
    expect(result.report).not.toHaveProperty("newTests");
    expect(result.testProof).toBeUndefined();
    // The report as the older broker reads it: the same strict schema without the field.
    const { newTests: _newTests, ...old } = CheckReportSchema.shape;
    void _newTests;
    expect(z.object(old).strict().safeParse(JSON.parse(result.checksJson ?? "{}")).success).toBe(true);
    expect(result.progress.some((line) => line.includes("did not prove the change"))).toBe(false);
  }, 60_000);
});
