// TE-H1 (Opus review of the coding-run capture): the project's own app runs on the agent's files and may write to them (a lockfile, a generated type file, a database file). After the candidate's side of the capture, and after a
// look, the working tree must be exactly the tree the agent left (the one the result names), or publication would refuse it / the writes would join the agent's diff. Real git; the app and the browser are fakes.
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { BrowserEvidenceExecutorLine, BrowserEvidenceRecipe } from "@agentx/contracts";
import { collectBrowserEvidence, lookAtPage, type BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";
import { createLookAtPageTool, LOOK_AT_PAGE_WORDS } from "../../packages/worker/src/browser-look-tool.js";
import { AgentFilesRestoreError, gitOriginalCode, keepingAgentTree } from "../../packages/worker/src/verification/original-code.js";
import { RunnerKillUnconfirmedError } from "../../packages/worker/src/collected-process.js";

const RECIPE: BrowserEvidenceRecipe = { startCommand: "npm run start", port: 4321, routes: [{ path: "/checkout", files: ["src/**"] }] };
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(400, 7)]);
const line = (value: BrowserEvidenceExecutorLine) => `${JSON.stringify(value)}\n`;
const git = (directory: string, ...args: string[]): string => execFileSync("git", ["-C", directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

/** A repository with a committed page and lockfile, and the agent's uncommitted change to the page (the candidate). */
async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "te-h1-keep-"));
  roots.push(root);
  const repo = join(root, "app");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "src/page.ts"), "export const page = 1;\n");
  await writeFile(join(repo, "package-lock.json"), "{}\n");
  await writeFile(join(repo, ".gitignore"), "node_modules\n");
  execFileSync("git", ["init", "-q", repo]);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "src/page.ts"), "export const page = 2;\n");
  const treeNow = (): string => execFileSync("sh", ["-c", "GIT_INDEX_FILE=$(mktemp -u) && export GIT_INDEX_FILE && git add -A && git write-tree"], { cwd: repo, encoding: "utf8" }).trim();
  /** What a started app does to the files: rewrites a tracked file, and creates an untracked one (and an ignored one, which is no part of the tree). */
  const appWrites = async () => {
    await writeFile(join(repo, "package-lock.json"), "{\"changed\":true}\n");
    await writeFile(join(repo, "next-env.d.ts"), "// generated\n");
    await mkdir(join(repo, "node_modules"), { recursive: true });
    await writeFile(join(repo, "node_modules/cache"), "x");
  };
  return { root, repo, base, treeNow, appWrites };
}

function fakes(w: Awaited<ReturnType<typeof workspace>>, over: { portBusy?: boolean } = {}) {
  const runners: BrowserEvidenceWorkInput["runners"] = {
    kind: "sandbox",
    async runProjectCommand(command, signal) {
      if (command.executable === "node") return { exitCode: over.portBusy === true ? 1 : 0, timedOut: false, stdout: "", stderr: "" };
      await w.appWrites();
      return new Promise((_resolve, reject) => { if (signal.aborted) reject(new Error("aborted")); else signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); });
    },
  };
  const docker: BrowserEvidenceWorkInput["docker"] = {
    async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
    async execBytes(args) {
      void args;
      return { exitCode: 0, stderr: "", stdout: Buffer.from(line({ t: "app", status: "ready" }) + line({ t: "shot", route: "/checkout", ok: true, consoleErrors: 0, jpegBase64: jpeg.toString("base64") })) };
    },
  };
  return { runners, docker };
}

describe("the project's app writes to the agent's files while it runs", () => {
  it("leaves the workspace exactly the candidate tree after the capture (tracked and untracked writes undone)", async () => {
    const w = await workspace();
    const before = w.treeNow();
    const { runners, docker } = fakes(w);
    const captured = await collectBrowserEvidence({
      recipe: RECIPE, repositories: [{ repositoryId: "demo", directory: w.repo, baseCommitSha: w.base }], candidateTrees: new Map([["demo", before]]), rootPath: w.root, runners, sandboxName: "agentx-task-op1-abcd1234",
      originalCode: (repositories) => gitOriginalCode([...repositories]), keepAgentTree: keepingAgentTree, docker, executorImage: "rovara-e2e-executor:test", signal: new AbortController().signal, budgetMs: 120_000,
      changedFilesOf: async () => ["src/page.ts"], seccompProfile: () => "/profile/executor-seccomp.json",
    });
    expect(captured.routes.some((row) => row.status === "shown")).toBe(true);
    expect(w.treeNow()).toBe(before);
    expect(await readFile(join(w.repo, "package-lock.json"), "utf8")).toBe("{}\n");
    await expect(readFile(join(w.repo, "next-env.d.ts"), "utf8")).rejects.toThrow();
    expect(await readFile(join(w.repo, "src/page.ts"), "utf8")).toBe("export const page = 2;\n");
  }, 60_000);

  it("without the keeper the same app leaves its writes in the tree (what the keeper is for)", async () => {
    const w = await workspace();
    const before = w.treeNow();
    const { runners, docker } = fakes(w);
    await collectBrowserEvidence({
      recipe: RECIPE, repositories: [{ repositoryId: "demo", directory: w.repo, baseCommitSha: w.base }], candidateTrees: new Map([["demo", before]]), rootPath: w.root, runners, sandboxName: "agentx-task-op1-abcd1234",
      originalCode: (repositories) => gitOriginalCode([...repositories]), docker, executorImage: "rovara-e2e-executor:test", signal: new AbortController().signal, budgetMs: 120_000,
      changedFilesOf: async () => ["src/page.ts"], seccompProfile: () => "/profile/executor-seccomp.json",
    });
    expect(w.treeNow()).not.toBe(before);
  }, 60_000);

  it("leaves the workspace exactly as it was after a look, through the tool", async () => {
    const w = await workspace();
    const before = w.treeNow();
    const { runners, docker } = fakes(w);
    const tool = createLookAtPageTool({
      recipe: RECIPE, signal: new AbortController().signal, budgetMs: () => 120_000, keepAgentTree: keepingAgentTree,
      look: (input) => lookAtPage({ ...input, seccompProfile: () => "/profile/executor-seccomp.json" }),
      base: { repositories: [{ repositoryId: "demo", directory: w.repo, baseCommitSha: w.base }], rootPath: w.root, runners, sandboxName: "agentx-task-op1-abcd1234", docker, executorImage: "rovara-e2e-executor:test" },
    });
    const execute = tool.tool.execute.bind(tool.tool) as unknown as (id: string, parameters: unknown) => Promise<{ content: Array<{ type: string; text?: string }> }>;
    const reply = await execute("1", { route: "/checkout" });
    expect(reply.content.map((part) => part.type)).toEqual(["text", "image"]);
    expect(w.treeNow()).toBe(before);
    await expect(readFile(join(w.repo, "next-env.d.ts"), "utf8")).rejects.toThrow();
  }, 60_000);

  it("says so in fixed words when something already listens on the port, and starts nothing", async () => {
    const w = await workspace();
    const { runners, docker } = fakes(w, { portBusy: true });
    const result = await lookAtPage({ recipe: RECIPE, route: "/checkout", signal: new AbortController().signal, budgetMs: 120_000, repositories: [{ repositoryId: "demo", directory: w.repo, baseCommitSha: w.base }], rootPath: w.root, runners, sandboxName: "agentx-task-op1-abcd1234", docker, executorImage: "rovara-e2e-executor:test", seccompProfile: () => "/profile/executor-seccomp.json" });
    expect(result).toEqual({ ok: false, reason: "port_in_use" });
    expect(LOOK_AT_PAGE_WORDS.port_in_use(4321)).toBe("Not looked at. Something is already listening on port 4321; stop it and look again.");
    await expect(readFile(join(w.repo, "next-env.d.ts"), "utf8")).rejects.toThrow();
  }, 60_000);
});

describe("keepingAgentTree", () => {
  it("restores after the work fails too, and throws the work's own error", async () => {
    const w = await workspace();
    const before = w.treeNow();
    await expect(keepingAgentTree([w.repo], async () => { await w.appWrites(); throw new Error("app broke"); })).rejects.toThrow("app broke");
    expect(w.treeNow()).toBe(before);
  }, 60_000);

  it("fails closed when a command that was stopped is not confirmed stopped: nothing is restored and the files stay under the ref", async () => {
    const w = await workspace();
    await expect(keepingAgentTree([w.repo], async () => { await w.appWrites(); throw new RunnerKillUnconfirmedError({ kind: "sandbox" }); })).rejects.toMatchObject({ name: "AgentFilesRestoreError", unconfirmedStop: true });
    expect(git(w.repo, "rev-parse", "--verify", "refs/agentx/agent-files")).toMatch(/^[0-9a-f]{40}$/u);
    await expect(Promise.reject(new AgentFilesRestoreError("x"))).rejects.toBeInstanceOf(AgentFilesRestoreError);
  }, 60_000);
});
