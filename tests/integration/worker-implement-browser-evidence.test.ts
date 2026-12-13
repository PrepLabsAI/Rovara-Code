// TE-H1 browser evidence at the end of a coding run (IMPLEMENT): through the real IMPLEMENT run on the worker's real Pi session (the faux model writes the files). When the broker sent the recipe, the pictures of the final code are
// taken AFTER the final checks report and BEFORE the result, with the same capture the CHECKS stage runs; a capture or an upload that fails never changes the verdict; a run that was sent no recipe takes nothing. Offline.
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { CheckReportSchema, decodeBrowserEvidenceUpload, type BrowserEvidenceRecipe, type CheckReport, type ProjectCommand, type WorkerInvocation } from "../../packages/contracts/src/index.js";
import type { WorkerArtifact } from "../../packages/worker/src/artifacts.js";
import type { WorkerEvent } from "../../packages/worker/src/events.js";
import { createDefaultPiSessionAdapter, type PiSessionAdapter } from "../../packages/worker/src/pi-session.js";
import { runTaskInvocation, type TaskInvocationDependencies } from "../../packages/worker/src/run-task.js";
import { projectCheckKey } from "../../packages/worker/src/verification/check-history.js";
import { createFixtureDirectory } from "../fixtures/index.js";
import { FAUX_MODEL, fauxModelRuntime } from "../support/faux-model.js";
import { fakeTestRunner } from "../support/test-proof-fixture.js";

const DONE = "Rovara result: done";
const npmTest: ProjectCommand = { cwd: "app", executable: "npm", args: ["test"], timeoutSeconds: 60 };
const RECIPE: BrowserEvidenceRecipe = { startCommand: "npm run start", port: 4321, routes: [{ path: "/checkout", files: ["src/**"] }] };
const NOT_RUN = { isolation: "sandbox" as const, durationMs: 5, routes: [], notShown: [], moreNotShown: 0, notRun: "no_changed_page" as const };
const gitIn = (directory: string, ...args: string[]): string => execFileSync("git", ["-C", directory, "-c", "user.name=AgentX Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();

async function workspace(): Promise<string> {
  const rootPath = await createFixtureDirectory("agentx-build-browser-");
  const repository = join(rootPath, "app");
  await mkdir(join(rootPath, ".agentx"));
  await mkdir(join(repository, "src"), { recursive: true });
  await writeFile(join(repository, "src/page.ts"), "export const page = 1;\n");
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

/** A report without the milliseconds each check took (two runs never take the same time). */
const withoutTimings = (report: unknown): unknown => JSON.parse(JSON.stringify(report), (key, value: unknown) => (key === "durationMs" ? 0 : value));

/** What the faux model was asked, per request: the system messages (they declare the tools it could use) and the other messages it saw. */
/** A test's own step in the agent's shell (it sees each command before it answers). */
let shellHook: ((command: string) => Promise<void>) | undefined;
const modelRequests: Array<{ system: string; messages: Array<{ role: string; content: unknown }> }> = [];

async function run(payload: Record<string, unknown>, deps: Partial<TaskInvocationDependencies> = {}, order: string[] = [], script?: FauxResponseStep[]) {
  const { modelRuntime, faux } = await fauxModelRuntime();
  const steps: FauxResponseStep[] = script ?? [
    fauxAssistantMessage([fauxToolCall("write", { path: "app/src/page.ts", content: "export const page = 2;\n" }, { id: "write-source" })], { stopReason: "toolUse" }),
    fauxAssistantMessage(`Changed the page.\n${DONE}`),
  ];
  modelRequests.length = 0;
  faux.setResponses(steps.map((step): FauxResponseStep => async (context: TranscriptContext, ...rest) => {
    modelRequests.push({ system: JSON.stringify(context.messages.filter((message) => (message as { role: string }).role === "system")), messages: JSON.parse(JSON.stringify(context.messages.filter((message) => (message as { role: string }).role !== "system"))) as never });
    return typeof step === "function" ? step(context, ...rest) : step;
  }));
  const base = createDefaultPiSessionAdapter({ modelRuntime: async () => ({ runtime: modelRuntime, model: FAUX_MODEL }) });
  const shell: BashOperations = { exec: async (command, cwd, options) => { await shellHook?.(command); options.onData(Buffer.from("ok\n")); return { exitCode: 0 }; } };
  const piAdapter: PiSessionAdapter = { create: (input) => base.create({ ...input, bashOperations: shell }) };
  const rootPath = await workspace();
  const invocation: Extract<WorkerInvocation, { kind: "task" }> = {
    protocolVersion: 1, kind: "task", operationId: randomUUID(), workspaceId: randomUUID(), fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64),
    payload: { conversationId: randomUUID(), prompt: "change the page", readiness: [npmTest], workflowMode: "IMPLEMENT", ...payload } as never,
  };
  const events: WorkerEvent[] = [];
  const artifacts: WorkerArtifact[] = [];
  let failure: unknown;
  try {
    await runTaskInvocation(invocation, {
      rootPath, model: FAUX_MODEL, piAdapter, checkRunners: fakeTestRunner(rootPath), browserEvidenceExecutorImage: "executor:test", ...deps,
      eventSink: async (batch) => { for (const event of batch) { events.push(event); if (event.type === "result") order.push("result"); } },
      artifactSink: async (artifact) => { artifacts.push(artifact); if (artifact.name === "checks.json") order.push("checks"); },
    });
  } catch (error) {
    failure = error;
  }
  const checks = artifacts.find((artifact) => artifact.name === "checks.json");
  const report: CheckReport | undefined = checks === undefined ? undefined : CheckReportSchema.parse(JSON.parse(checks.content));
  const progress = events.filter((event) => event.type === "progress").map((event) => JSON.stringify(event.payload));
  const result = events.find((event) => event.type === "result")?.payload as { status?: string; workflowCandidateRepositories?: Array<{ repositoryId: string; treeSha: string }> } | undefined;
  return { failure, report, progress, result };
}

describe("browser evidence at the end of a coding run", () => {
  it("takes the pictures of the final code after the final checks report and before the result, with the same capture as the CHECKS stage, and uploads them", async () => {
    const asked: Array<Record<string, unknown>> = [];
    const uploads: Uint8Array[] = [];
    const order: string[] = [];
    const world = await run({ evidenceCapture: true, browserEvidence: RECIPE }, {
      collectBrowserEvidence: async (input) => { order.push("capture"); asked.push({ ...input }); return NOT_RUN; },
      browserEvidenceSink: async (bytes) => { uploads.push(bytes); },
    }, order);
    expect(world.failure).toBeUndefined();
    expect(world.result?.status).toBe("SUCCEEDED");
    expect(world.report).toMatchObject({ status: "verified" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ recipe: RECIPE, executorImage: "executor:test", repositories: [{ repositoryId: "app" }] });
    // "After" is the candidate the run reports; "before" is the base commit the repository input carries.
    const trees = asked[0]!["candidateTrees"] as Map<string, string>;
    expect(trees.get("app")).toBe(world.result?.workflowCandidateRepositories?.[0]?.treeSha);
    expect((asked[0]!["repositories"] as Array<{ baseCommitSha?: string }>)[0]?.baseCommitSha).toMatch(/^[a-f0-9]{40}$/u);
    expect(uploads).toHaveLength(1);
    expect(decodeBrowserEvidenceUpload(uploads[0]!)).toMatchObject({ notRun: "no_changed_page" });
    expect(world.progress.some((line) => line.includes("Rovara took no screenshots of the changed pages"))).toBe(true);
    // The final checks report is saved, then the pictures are taken, then the result is sent.
    expect(order).toEqual(["checks", "capture", "result"]);
  }, 60_000);

  it("never changes the verdict when the capture throws, or the broker refuses the upload: a progress line only", async () => {
    const baseline = await run({}, {});
    const failing = await run({ evidenceCapture: true, browserEvidence: RECIPE }, { collectBrowserEvidence: async () => { throw new Error("chromium is missing at /opt/secret"); }, browserEvidenceSink: async () => undefined });
    expect(failing.failure).toBeUndefined();
    expect(withoutTimings(failing.report)).toEqual(withoutTimings(baseline.report));
    expect(failing.result?.status).toBe("SUCCEEDED");
    expect(failing.progress.join("\n")).toContain("Rovara could not keep the screenshots of the changed pages.");
    expect(failing.progress.join("\n")).not.toContain("secret");
    const refused = await run({ evidenceCapture: true, browserEvidence: RECIPE }, { collectBrowserEvidence: async () => NOT_RUN, browserEvidenceSink: async () => { throw new Error("HTTP 409"); } });
    expect(refused.failure).toBeUndefined();
    expect(withoutTimings(refused.report)).toEqual(withoutTimings(baseline.report));
    expect(refused.progress.join("\n")).toContain("Rovara could not keep the screenshots of the changed pages.");
  }, 120_000);

  it("takes nothing when the run was sent no recipe (a project without one, or a worker without the feature is sent none), and the contract refuses the capture flag without one", async () => {
    let calls = 0;
    const plain = await run({}, { collectBrowserEvidence: async () => { calls += 1; return NOT_RUN; }, browserEvidenceSink: async () => { calls += 1; } });
    expect(plain.failure).toBeUndefined();
    expect(plain.result?.status).toBe("SUCCEEDED");
    expect(calls).toBe(0);
    // A coding run carries `evidenceCapture` only together with the recipe.
    expect((await run({ evidenceCapture: true })).failure).toMatchObject({ name: "ZodError" });
  }, 120_000);

  it("PR 2158 review: the plan's page checks are never judged in the agent's own sandbox; with no clean round (runners given to the worker here) the pictures come without them and the run says so", async () => {
    const asked: Array<Record<string, unknown>> = [];
    const pageCheck = { id: "pc1", proves: ["1"], route: "/checkout", expect: [{ kind: "visible", by: { text: "Pay" } }] };
    const world = await run({ evidenceCapture: true, browserEvidence: RECIPE, browserEvidencePageChecks: [pageCheck] }, {
      collectBrowserEvidence: async (input) => { asked.push({ ...input }); return NOT_RUN; }, browserEvidenceSink: async () => undefined,
    });
    expect(world.failure).toBeUndefined();
    expect(world.result?.status).toBe("SUCCEEDED");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ recipe: RECIPE });
    expect(asked[0]).not.toHaveProperty("pageChecks");
    expect(world.progress.join("\n")).toContain("it did not judge the plan's page checks there");
  }, 60_000);

  it("only a coding run takes the end-of-run pictures: the capture is the CHECKS stage's own for a verification run", async () => {
    let calls = 0;
    const world = await run({ workflowMode: undefined, evidenceCapture: undefined }, { collectBrowserEvidence: async () => { calls += 1; return NOT_RUN; }, browserEvidenceSink: async () => undefined });
    expect(world.failure).toBeUndefined();
    expect(calls).toBe(0);
  }, 60_000);
});

describe("the coding agent's own look at a page", () => {
  const looks = (route: string) => [
    fauxAssistantMessage([fauxToolCall("look_at_page", { route }, { id: "look-1" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("write", { path: "app/src/page.ts", content: "export const page = 2;\n" }, { id: "write-source" })], { stopReason: "toolUse" }),
    fauxAssistantMessage(`Changed the page.\n${DONE}`),
  ];
  const jpeg = new Uint8Array(300); jpeg.set([0xff, 0xd8, 0xff]);

  it("is offered only to a coding run that was sent the recipe, and returns the picture and the console errors to the model", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const world = await run({ evidenceCapture: true, browserEvidence: RECIPE }, {
      lookAtPage: async (input) => { seen.push({ ...input }); return { ok: true, jpeg, consoleErrors: 3 }; },
      collectBrowserEvidence: async () => NOT_RUN, browserEvidenceSink: async () => undefined,
    }, [], looks("/checkout"));
    expect(world.failure).toBeUndefined();
    expect(modelRequests[0]!.system).toContain("look_at_page");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ route: "/checkout", recipe: RECIPE });
    // The next request carries the tool's result: the text and the picture.
    const result = modelRequests[1]!.messages.find((message) => message.role === "toolResult") as { content: Array<{ type: string; text?: string; mimeType?: string }> };
    expect(result.content[0]).toMatchObject({ type: "text", text: "Picture of /checkout on your current code. The page printed 3 console errors." });
    expect(result.content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    expect(world.result?.status).toBe("SUCCEEDED");
  }, 60_000);

  it("is not offered without the recipe, nor to any run but a coding run", async () => {
    let calls = 0;
    const deps = { lookAtPage: async () => { calls += 1; return { ok: true as const, jpeg, consoleErrors: 0 }; } };
    const plain = await run({}, deps, [], [fauxAssistantMessage([fauxToolCall("write", { path: "app/src/page.ts", content: "export const page = 2;\n" }, { id: "write-source" })], { stopReason: "toolUse" }), fauxAssistantMessage(`Changed the page.\n${DONE}`)]);
    expect(plain.failure).toBeUndefined();
    expect(modelRequests[0]!.system).not.toContain("look_at_page");
    const checks = await run({ workflowMode: undefined }, deps, [], [fauxAssistantMessage(`Looked.\n${DONE}`)]);
    expect(checks.failure).toBeUndefined();
    expect(modelRequests[0]!.system).not.toContain("look_at_page");
    expect(calls).toBe(0);
  }, 120_000);

  it("a look that cannot be taken here (no sandbox in this test) says so in fixed words and the run goes on", async () => {
    const world = await run({ evidenceCapture: true, browserEvidence: RECIPE }, { collectBrowserEvidence: async () => NOT_RUN, browserEvidenceSink: async () => undefined }, [], looks("/checkout"));
    expect(world.failure).toBeUndefined();
    const result = modelRequests[1]!.messages.find((message) => message.role === "toolResult") as { content: Array<{ type: string; text?: string }> };
    expect(result.content).toHaveLength(1);
    expect(result.content[0]?.text).toContain("Not looked at.");
    expect(world.result?.status).toBe("SUCCEEDED");
  }, 60_000);
});

describe("the app's own writes while a look is taken", () => {
  it("are undone before the run goes on: the workspace is exactly the candidate the result names, and the look's reply is unchanged", async () => {
    const { readFile } = await import("node:fs/promises");
    const jpegBytes = new Uint8Array(300); jpegBytes.set([0xff, 0xd8, 0xff]);
    let root = "";
    const world = await run({ evidenceCapture: true, browserEvidence: RECIPE }, {
      lookAtPage: async (input) => {
        root = input.rootPath;
        // What a started app does: rewrites a tracked file and creates an untracked one.
        await writeFile(join(input.rootPath, "app/src/page.ts"), "export const page = 'written by the app';\n");
        await writeFile(join(input.rootPath, "app/next-env.d.ts"), "// generated\n");
        return { ok: true, jpeg: jpegBytes, consoleErrors: 0 };
      },
      collectBrowserEvidence: async () => NOT_RUN, browserEvidenceSink: async () => undefined,
    }, [], [
      fauxAssistantMessage([fauxToolCall("look_at_page", { route: "/checkout" }, { id: "look-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("write", { path: "app/src/page.ts", content: "export const page = 2;\n" }, { id: "write-source" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(`Changed the page.\n${DONE}`),
    ]);
    expect(world.failure).toBeUndefined();
    expect(world.result?.status).toBe("SUCCEEDED");
    await expect(readFile(join(root, "app/next-env.d.ts"), "utf8")).rejects.toThrow();
    expect(await readFile(join(root, "app/src/page.ts"), "utf8")).toBe("export const page = 2;\n");
    const tree = execFileSync("sh", ["-c", "GIT_INDEX_FILE=$(mktemp -u) && export GIT_INDEX_FILE && git add -A && git write-tree"], { cwd: join(root, "app"), encoding: "utf8" }).trim();
    expect(tree).toBe(world.result?.workflowCandidateRepositories?.[0]?.treeSha);
  }, 60_000);
});

describe("a look and the agent's own tool calls in one message", () => {
  const jpegBytes = new Uint8Array(300); jpegBytes.set([0xff, 0xd8, 0xff]);
  const pageOf = async (root: string) => (await import("node:fs/promises")).readFile(join(root, "app/src/page.ts"), "utf8");
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it.each([["look first", ["look", "shell", "write"]], ["shell first", ["shell", "look", "write"]]] as const)("run one after the other (%s): nothing runs beside the look, and the edit is never undone by its restore", async (_name, order) => {
    const spans: Array<{ name: string; from: number; to: number }> = [];
    const span = async (name: string, ms: number) => { const from = Date.now(); await pause(ms); spans.push({ name, from, to: Date.now() }); };
    let root = "";
    shellHook = async () => { await span("shell", 300); };
    const calls = {
      look: fauxToolCall("look_at_page", { route: "/checkout" }, { id: "look-1" }),
      shell: fauxToolCall("bash", { command: "echo hi" }, { id: "shell-1" }),
      write: fauxToolCall("write", { path: "app/src/page.ts", content: "export const page = 3;\n" }, { id: "write-1" }),
    };
    let world: Awaited<ReturnType<typeof run>>;
    try {
      world = await run({ evidenceCapture: true, browserEvidence: RECIPE }, {
        lookAtPage: async (input) => { root = input.rootPath; await span("look", 300); return { ok: true, jpeg: jpegBytes, consoleErrors: 0 }; },
        collectBrowserEvidence: async () => NOT_RUN, browserEvidenceSink: async () => undefined,
      }, [], [fauxAssistantMessage(order.map((name) => calls[name]), { stopReason: "toolUse" }), fauxAssistantMessage(`Changed the page.\n${DONE}`)]);
    } finally { shellHook = undefined; }
    expect(world.failure).toBeUndefined();
    const look = spans.find((entry) => entry.name === "look")!;
    const shell = spans.find((entry) => entry.name === "shell")!;
    expect(look.to <= shell.from || shell.to <= look.from).toBe(true);
    expect(await pageOf(root)).toBe("export const page = 3;\n");
    const tree = execFileSync("sh", ["-c", "GIT_INDEX_FILE=$(mktemp -u) && export GIT_INDEX_FILE && git add -A && git write-tree"], { cwd: join(root, "app"), encoding: "utf8" }).trim();
    expect(tree).toBe(world.result?.workflowCandidateRepositories?.[0]?.treeSha);
  }, 60_000);

  it("a message with no look runs its tool calls side by side as before (and a run with no recipe is not touched)", async () => {
    const spans: Array<{ from: number; to: number }> = [];
    shellHook = async () => { const from = Date.now(); await pause(300); spans.push({ from, to: Date.now() }); };
    try {
      const world = await run({ evidenceCapture: true, browserEvidence: RECIPE }, { collectBrowserEvidence: async () => NOT_RUN, browserEvidenceSink: async () => undefined }, [], [
        fauxAssistantMessage([fauxToolCall("bash", { command: "echo a" }, { id: "s1" }), fauxToolCall("bash", { command: "echo b" }, { id: "s2" }), fauxToolCall("write", { path: "app/src/page.ts", content: "export const page = 2;\n" }, { id: "w1" })], { stopReason: "toolUse" }),
        fauxAssistantMessage(`Changed the page.\n${DONE}`),
      ]);
      expect(world.failure).toBeUndefined();
    } finally { shellHook = undefined; }
    // Two shell calls of one message with no look: the default of Pi is kept (the shell tool is not sequential), so the two overlap.
    expect(spans).toHaveLength(2);
    expect(spans[0]!.from < spans[1]!.to && spans[1]!.from < spans[0]!.to).toBe(true);
  }, 60_000);
});

describe("pre-review additions: the faults that must stop the task, and the code the capture leaves behind", () => {
  it("a capture that cannot put the agent's files back fails the run (no result is sent), unlike every other capture fault", async () => {
    const { AgentFilesRestoreError } = await import("../../packages/worker/src/verification/original-code.js");
    const world = await run({ evidenceCapture: true, browserEvidence: RECIPE }, { collectBrowserEvidence: async () => { throw new AgentFilesRestoreError("could not restore"); }, browserEvidenceSink: async () => undefined });
    expect(world.failure).toBeInstanceOf(AgentFilesRestoreError);
    expect(world.result).toBeUndefined();
  }, 60_000);

  it("with the real base-code swap, the base code is shown while the capture runs and the workspace is exactly the candidate the result names afterwards", async () => {
    const { gitOriginalCode } = await import("../../packages/worker/src/verification/original-code.js");
    const { readFile } = await import("node:fs/promises");
    const seen: string[] = [];
    let root = "";
    const world = await run({ evidenceCapture: true, browserEvidence: RECIPE }, {
      collectBrowserEvidence: async (input) => {
        root = input.rootPath;
        const repos = input.repositories.map((repository) => ({ directory: repository.directory, commit: repository.baseCommitSha ?? "" }));
        await gitOriginalCode(repos).run(async () => { seen.push(await readFile(join(input.rootPath, "app/src/page.ts"), "utf8")); });
        return NOT_RUN;
      },
      browserEvidenceSink: async () => undefined,
    });
    expect(world.failure).toBeUndefined();
    expect(seen).toEqual(["export const page = 1;\n"]);
    expect(await readFile(join(root, "app/src/page.ts"), "utf8")).toBe("export const page = 2;\n");
    // The reported candidate is the tree of the working files now: add them in a throwaway index and compare.
    const tree = execFileSync("sh", ["-c", "GIT_INDEX_FILE=$(mktemp -u) && export GIT_INDEX_FILE && git add -A && git write-tree"], { cwd: join(root, "app"), encoding: "utf8" }).trim();
    expect(tree).toBe(world.result?.workflowCandidateRepositories?.[0]?.treeSha);
  }, 60_000);
});
