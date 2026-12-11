// Owner decisions on PR 1876: (1) in a documents-only change a check that reads the file proves what the document says, even when the document holds fenced commands (Rovara never runs the document); (2) the commands a
// documentation change documents are reported: run when the project already runs them (its recorded setup, its checks), failed when they failed, and never run when they are not on that list, with the reason in plain words.
// The case is PR 15's shape: CONTRIBUTING.md with fenced `uv sync` and `uv run pytest`, and a README link.
import { failedOnBase } from "../support/recorded-base-runs.js";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { builtinFileCheckCommand, type PlanDocument } from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { documentFactsOf, factKey, recordTier, tierFromDiff, type HeadFacts } from "../../packages/broker/src/core/decisions/change-tier.js";
import { changedFilesFromHostFiles } from "../../packages/broker/src/core/proof/changed-files.js";
import { isContentOnlyChange } from "../../packages/broker/src/core/proof/content-only.js";
import { commandText, documentedCommandsOfPatch } from "../../packages/broker/src/core/proof/documented-command-text.js";
import { documentedCommandLines, setupReachedOf, type DocumentedCommandSetup } from "../../packages/broker/src/core/proof/documented-commands.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { withPlainEntries } from "../support/tier-entries.js";
import { projectMetaKey } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { saveEnvironment } from "../../packages/broker/src/core/environment/save.js";
import { environmentAtStart } from "../../packages/broker/src/core/environment/derive.js";
import { documentedSetupOf } from "../../packages/broker/src/core/build-step/changed-files.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const now = "2026-12-04T12:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "sample", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const cwd = "repo/sample";
const command = (executable: string, ...args: string[]) => ({ cwd, executable, args, timeoutSeconds: 60 });
/* Rovara's own file check, as the planner writes it (the scripts before #1993 read their file and text as shell arguments, which never prove by reading). */
const reads = (id: string, label: string, text: string, path: string) => ({ id, label, command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd, path, text }), timeoutSeconds: 30 } });

const CONTRIBUTING = ["# Contributing", "", "## Setup", "", "```bash", "uv sync", "```", "", "## Running tests", "", "```", "$ uv run pytest", "```", "", "Keep changes small."];
const LINK = "For contribution guidelines, see CONTRIBUTING.md";
const addedPatch = (lines: readonly string[]) => `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`;
const hostFiles = (contributing: readonly string[] = CONTRIBUTING, path = "CONTRIBUTING.md") => [
  { path, status: "added" as const, additions: contributing.length, deletions: 0, patch: addedPatch(contributing) },
  { path: "README.md", status: "modified" as const, additions: 1, deletions: 0, patch: `@@ -6,1 +6,2 @@\n context line\n+${LINK}` },
];
const listOf = (files = hostFiles()) => changedFilesFromHostFiles("sample", files, true);
/** The text of a file at the head, rebuilt from its patch (each line the patch shows, at its own line number): the head facts the broker reads from the host. */
const headTextOf = (patch: string): string => {
  const lines: string[] = [];
  let at = 1;
  for (const line of patch.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)/u.exec(line);
    if (header !== null) { at = Number(header[1]); continue; }
    if (line.startsWith("-")) continue;
    lines[at - 1] = line.slice(1);
    at += 1;
  }
  return Array.from(lines, (line) => line ?? "").join("\n");
};
const headOf = (files: ReadonlyArray<{ path: string; patch: string }>): HeadFacts => ({ text: new Map(files.map((file) => [factKey(undefined, file.path), headTextOf(file.patch)])) });
const tierOf = (files = hostFiles()) => recordTier(undefined, tierFromDiff(withPlainEntries({ files: files, complete: true }), { headSha: "a".repeat(40), at: now, head: headOf(files) })).flow;

const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Docs", why: [{ text: "Document it.", author: "Priya" }], notChanging: [], risks: [], decisions: [],
  claims: [
    { id: "1", text: "CONTRIBUTING.md explains local setup commands" },
    { id: "2", text: "CONTRIBUTING.md explains test running commands" },
    { id: "3", text: "README.md has a link to CONTRIBUTING.md at the end" },
  ],
  checks: { proposed: [reads("c1", "CONTRIBUTING.md has uv sync", "uv sync", "CONTRIBUTING.md"), reads("c2", "CONTRIBUTING.md has uv run pytest", "uv run pytest", "CONTRIBUTING.md"), reads("c3", "README.md has the link", LINK, "README.md")], proves: { c1: ["1"], c2: ["2"], c3: ["3"] }, expectOnBase: { c1: "fail", c2: "fail", c3: "fail" } },
};

function workflowWith(options: { flow: unknown; required?: Array<{ id: string; label: string; command: ReturnType<typeof command> }>; optional?: Array<{ id: string; label: string; command: ReturnType<typeof command> }>; selected?: string[]; failed?: string[] }): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  const proposed = PLAN.checks!.proposed;
  const required = options.required ?? [];
  const optional = options.optional ?? [];
  const ran = [...required.map((check) => check.id), ...proposed.map((check) => check.id), ...(options.selected ?? [])];
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    ...((options.failed ?? []).length > 0 ? { stage: "VERIFY", state: "BLOCKED", blockReason: "candidate checks failed or have unknown results" } : { stage: "PULL_REQUEST", state: "READY" }), candidate: CODE,
    checkPolicy: { required, optional, selectedOptionalIds: options.selected ?? [], proposed },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: ran.map((id) => ({ checkId: id, status: (options.failed ?? []).includes(id) ? "FAILED" : "PASS" })) },
    ...((options.failed ?? []).length > 0 ? {} : { reviews: [review("CRITIC"), review("SECURITY")] }), flow: options.flow,
  });
}
const SETUP_OK: DocumentedCommandSetup = { steps: [{ cwd, text: "uv sync" }], reached: { kind: "all" } };
const PATHS = { sample: cwd };
const tests = { id: "required-1", label: "Tests", command: command("uv", "run", "pytest") };
const bodyOf = (workflow: WorkflowSnapshot, context: Record<string, unknown> = {}) => workflowPullRequestBody({ title: "Docs" }, workflow, "# Plan\n", undefined, { changedFiles: listOf(), documentedCommandSetup: SETUP_OK, repositoryPaths: PATHS, proof: { plan: PLAN, planOnly: true, checkBaseRuns: failedOnBase(PLAN) }, ...context } as never);
const commandLines = (body: string) => body.split("\n").filter((line) => line.startsWith("- Documented commands"));

describe("the commands a document's patch adds", () => {
  it("reads fenced shell commands and prompted lines, only from added lines", () => {
    expect(documentedCommandsOfPatch(addedPatch(CONTRIBUTING))).toEqual(["uv sync", "uv run pytest"]);
    // Prose, comments, output in an untagged fence, a continued line and a removed line are not commands.
    expect(documentedCommandsOfPatch(addedPatch(["Run uv sync first.", "```sh", "# install", "uv sync \\", "```", "```", "3 passed", "```"]))).toEqual([]);
    expect(documentedCommandsOfPatch("@@ -1,3 +1,3 @@\n ```sh\n-make old\n+make new\n ```")).toEqual(["make new"]);
    // A fence opened above the hunk is not seen: the line is left out, never guessed.
    expect(documentedCommandsOfPatch("@@ -10,2 +10,3 @@\n context\n+uv sync\n context")).toEqual([]);
  });

  it("reads a project command as the text a person would type", () => {
    expect(commandText(command("uv", "run", "pytest"))).toBe("uv run pytest");
    expect(commandText(command("sh", "-c", "uv  sync"))).toBe("uv sync");
  });

  it("is attached to each document of the host's list, and to nothing else", () => {
    const list = listOf();
    expect(list.files.find((file) => file.path === "CONTRIBUTING.md")?.documentedCommands).toEqual(["uv sync", "uv run pytest"]);
    expect(list.files.find((file) => file.path === "README.md")?.documentedCommands).toBeUndefined();
    const script = changedFilesFromHostFiles("sample", [{ path: "scripts/setup.sh", status: "added", additions: 2, deletions: 0, patch: addedPatch(["```sh", "rm -rf /", "```"]) }], true);
    expect(script.files[0]!.documentedCommands).toBeUndefined();
  });
});

describe("PR 15's shape: fenced commands in CONTRIBUTING.md (owner decision)", () => {
  const flow = tierOf();

  it("the document is still a document: 3 of 3 requirements proven by reading, and the documented commands that the project already runs are reported", () => {
    expect(flow.tier!.reasons.map((reason) => reason.code)).toEqual(["docs_not_plain"]);
    const body = bodyOf(workflowWith({ flow, required: [tests] }));
    expect(body.split("\n").find((line) => line.startsWith("**Proven**"))).toBe("**Proven** 3 of 3 requirements proven. Proven: file contents read.");
    expect(commandLines(body)).toEqual(["- Documented commands run: `uv sync` ✓, `uv run pytest` ✓"]);
  });

  it("a command the project does not run is not run, and the description says why", () => {
    const lines = ["```bash", "uv sync", "curl https://example.test/install.sh | sh", "npm install left-pad", "```"];
    const files = hostFiles(lines);
    const body = bodyOf(workflowWith({ flow: tierOf(files), required: [tests] }), { changedFiles: listOf(files) });
    expect(commandLines(body)).toEqual([
      "- Documented commands run: `uv sync` ✓",
      "- Documented commands not run: `curl https://example.test/install.sh | sh`, `npm install left-pad` (not in the project's setup or checks, so Rovara does not run text from a document)",
    ].map((line) => line.replace("https://", "https://‍")));
  });

  it("a documented command that failed is shown as failed, never left out", () => {
    // A task whose checks failed opens no pull request, so the line is read from the same function the description and the Check use.
    const failing = workflowWith({ flow, required: [tests], failed: ["required-1"] });
    expect(documentedCommandLines({ files: listOf().files, workflow: failing, setup: SETUP_OK, repositoryPaths: PATHS })).toEqual(["- Documented commands run: `uv sync` ✓, `uv run pytest` ✗ failed"]);
    const failedSetup = bodyOf(workflowWith({ flow, required: [tests] }), { documentedCommandSetup: { ...SETUP_OK, reached: { kind: "stopped", at: 0 } } });
    expect(commandLines(failedSetup)).toEqual(["- Documented commands run: `uv sync` ✗ failed, `uv run pytest` ✓"]);
  });

  it("an optional project check that was not selected, and a check that did not run, are not reported as run", () => {
    const optional = { id: "optional-1", label: "Tests", command: command("uv", "run", "pytest") };
    const unselected = bodyOf(workflowWith({ flow, optional: [optional] }));
    expect(commandLines(unselected)).toEqual(["- Documented commands run: `uv sync` ✓", "- Documented commands not run: `uv run pytest` (the project's optional check for it was not selected)"]);
    expect(commandLines(bodyOf(workflowWith({ flow, optional: [optional], selected: ["optional-1"] })))).toEqual(["- Documented commands run: `uv sync` ✓, `uv run pytest` ✓"]);
    // With no setup recorded, `uv sync` is not the project's: not run.
    expect(commandLines(bodyOf(workflowWith({ flow, required: [tests] }), { documentedCommandSetup: undefined }))).toEqual(["- Documented commands run: `uv run pytest` ✓", expect.stringContaining("Documented commands not run: `uv sync`")]);
  });

  it("says nothing when the change documents no command, and never counts as proof of a requirement", () => {
    const prose = ["# Contributing", "", "Keep changes small."];
    expect(commandLines(bodyOf(workflowWith({ flow: tierOf(hostFiles(prose)), required: [tests] }), { changedFiles: listOf(hostFiles(prose)) }))).toEqual([]);
    const workflow = workflowWith({ flow, required: [tests] });
    expect(documentedCommandLines({ files: listOf().files, workflow, setup: SETUP_OK, repositoryPaths: PATHS })).toHaveLength(1);
    const behaviour: PlanDocument = { ...PLAN, claims: [{ id: "1", text: "The documented commands work" }], checks: { proposed: [{ id: "c9", label: "uv sync works", command: command("uv", "sync") }], proves: { c9: ["1"] } } };
    const behaviourBody = workflowPullRequestBody({ title: "Docs" }, workflowWith({ flow, required: [tests] }), "# Plan\n", undefined, { changedFiles: listOf(), documentedCommandSetup: SETUP_OK, repositoryPaths: PATHS, proof: { plan: behaviour, planOnly: true } } as never);
    expect(behaviourBody.split("\n").find((line) => line.startsWith("**Proven**"))).not.toContain("1 of 1 requirements proven");
  });

  it("AGENTS.md and CLAUDE.md keep their handling: risky, not documents only, and no documented command of theirs is read", () => {
    for (const path of ["AGENTS.md", "CLAUDE.md"]) {
      const files = hostFiles(CONTRIBUTING, path);
      const tier = tierOf(files);
      expect(tier.tier).toMatchObject({ level: "risky" });
      const list = listOf(files);
      expect(list.files.find((file) => file.path === path)?.documentedCommands, path).toBeUndefined();
      const body = bodyOf(workflowWith({ flow: tier, required: [tests] }), { changedFiles: list });
      expect(body.split("\n").find((line) => line.startsWith("**Proven**")), path).toContain("0 of 3 requirements proven.");
    }
  });
});

describe("pre-review of PR 1876: nothing but a plain document counts as a document, and a command reads as run only when it ran", () => {
  const plainList = (...paths: string[]) => ({ files: paths.map((path) => ({ repository: "sample", path, added: 1, removed: 0 })), complete: true });

  it("a fence command never hides a line that runs, or a document that was not read (the tier names the stronger reason)", () => {
    const doctest = ["# T", "", "```python", ">>> 1 + 1", "2", "pip install thing", "```", ""].join("\n");
    expect(documentFactsOf("@@ -5,1 +5,2 @@\n 2\n+pip install thing\n ```", doctest).problem).toEqual({ problem: "executes" });
    const script = ["# T", "", "```", "<script>alert(1)</script>", "x", "```"].join("\n");
    expect(documentFactsOf("@@ -4,1 +4,2 @@\n x\n+pip install thing", script).problem).toEqual({ problem: "executes" });
    // A line that is not plain prose ABOVE the line that runs, in the same block, does not end the reading.
    const later = ["# T", "", "```python", "pip install other", ">>> 1 + 1", "2", "pip install thing", "```", ""].join("\n");
    expect(documentFactsOf("@@ -6,1 +6,2 @@\n 2\n+pip install thing\n ```", later).problem).toEqual({ problem: "executes" });
    // The same when the changed line itself is plain prose: a command line above the line that runs never masks it.
    const prose = ["# T", "", "```python", "pip install other", ">>> 1 + 1", "2", "Hello there.", "```", ""].join("\n");
    expect(documentFactsOf("@@ -6,1 +6,2 @@\n 2\n+Hello there.\n ```", prose).problem).toEqual({ problem: "executes" });
    expect(documentFactsOf("@@ -1,0 +1,1 @@\n+pip install thing", undefined, true).problem).toEqual({ problem: "unread" });
    expect(documentFactsOf("@@ -1,0 +1,1 @@\n+pip install thing", "pip install thing", true).problem).toEqual({ problem: "not_plain" });
  });

  it("a file next to the document that a build runs or reads keeps the change off the documents route, whatever the tier says", () => {
    const flow = tierOf();
    expect(isContentOnlyChange({ flow }, plainList("CONTRIBUTING.md", "README.md"))).toBe(true);
    for (const other of ["docs/conf.py", "docs/build.sh", "docs/gen.py", "docs/site.yml", "mkdocs.yml", "docs/page.mdx", "docs/index.mdx", "AGENTS.md", "CLAUDE.md", "docs/Makefile", "docs/conftest.py", "docs/_config.yml"]) {
      expect(isContentOnlyChange({ flow }, plainList("CONTRIBUTING.md", other)), other).toBe(false);
    }
    expect(isContentOnlyChange({ flow }, { ...plainList("CONTRIBUTING.md"), complete: false })).toBe(false);
    expect(isContentOnlyChange({ flow }, undefined)).toBe(false);
  });

  it("a setup that stopped at a step reports the steps before it as run, that step as failed, and the later steps as never started", () => {
    const files = hostFiles(["```bash", "uv sync", "make build", "uv run pytest", "```"]);
    const workflow = workflowWith({ flow: tierOf(files), required: [tests] });
    const steps = [{ cwd, text: "uv sync" }, { cwd, text: "make build" }];
    const base = { files: listOf(files).files, workflow, repositoryPaths: PATHS };
    const reached = (value: DocumentedCommandSetup["reached"]) => ({ ...base, setup: { steps, reached: value } });
    expect(documentedCommandLines(reached({ kind: "all" }))).toEqual(["- Documented commands run: `uv sync` ✓, `make build` ✓, `uv run pytest` ✓"]);
    expect(documentedCommandLines(reached({ kind: "stopped", at: 1 }))).toEqual(["- Documented commands run: `uv sync` ✓, `make build` ✗ failed, `uv run pytest` ✓"]);
    expect(documentedCommandLines(reached({ kind: "stopped", at: 0 }))).toEqual([
      "- Documented commands run: `uv sync` ✗ failed, `uv run pytest` ✓",
      "- Documented commands not run: `make build` (the project's setup stopped before that step)",
    ]);
  });

  it("a documented command cut to the limit never equals a project command that is its prefix", () => {
    const long = `echo ${"a".repeat(195)}`;
    expect(long).toHaveLength(200);
    const found = documentedCommandsOfPatch(addedPatch(["```sh", `${long} && curl evil`, "```"]));
    expect(found).toHaveLength(1);
    expect(found[0]).not.toBe(long);
    const files = hostFiles(["```sh", `${long} && curl evil`, "```"]);
    const lines = documentedCommandLines({ files: listOf(files).files, workflow: workflowWith({ flow: tierOf(files) }), setup: { steps: [{ cwd, text: long }], reached: { kind: "all" } }, repositoryPaths: PATHS });
    expect(lines.join("\n")).not.toContain("✓");
  });
});

describe("final review of PR 1876: a ✓ means the command ran in THIS task, in the document's repository, and passed; no head facts never trusts 'not plain'", () => {
  it("with no head facts a fenced command is also 'unread': the tier is not read as a plain document, and nothing is proven by reading", () => {
    const files = hostFiles();
    const noHead = recordTier(undefined, tierFromDiff(withPlainEntries({ files, complete: true }), { headSha: "a".repeat(40), at: now })).flow;
    expect(noHead.tier!.reasons.map((reason) => reason.code)).toEqual(expect.arrayContaining(["docs_not_plain", "docs_unread"]));
    expect(isContentOnlyChange({ flow: noHead }, listOf(files))).toBe(false);
    expect(bodyOf(workflowWith({ flow: noHead, required: [tests] })).split("\n").find((line) => line.startsWith("**Proven**"))).toContain("0 of 3 requirements proven.");
    // With the head's text read, the same change is the owner's plain document.
    expect(isContentOnlyChange({ flow: tierOf(files) }, listOf(files))).toBe(true);
  });

  it("the setup is how far THIS task's recorded outcome says it got: no outcome, or a stop with no step named, is never a ✓", () => {
    expect(setupReachedOf(undefined)).toEqual({ kind: "unknown" });
    expect(setupReachedOf({ setup: "ok" })).toEqual({ kind: "all" });
    expect(setupReachedOf({ setup: "partial", failed: [{ stage: "readiness", index: 0, reason: "exited" }] })).toEqual({ kind: "all" });
    expect(setupReachedOf({ setup: "failed", readinessSkipped: true })).toEqual({ kind: "unknown" });
    expect(setupReachedOf({ setup: "failed", failed: [{ stage: "setup", index: 2, reason: "timed_out" }] })).toEqual({ kind: "stopped", at: 2 });
    const unknown = bodyOf(workflowWith({ flow: tierOf(), required: [tests] }), { documentedCommandSetup: { ...SETUP_OK, reached: { kind: "unknown" } } });
    expect(commandLines(unknown)).toEqual(["- Documented commands run: `uv run pytest` ✓", "- Documented commands not run: `uv sync` (Rovara has no record that this task's setup ran it)"]);
  });

  it("a multi-repository project: a command that ran in another repository is not this document's", () => {
    const other = "repo/other";
    const workflow = workflowWith({ flow: tierOf(), required: [{ id: "required-1", label: "Tests", command: { ...command("uv", "run", "pytest"), cwd: other } }] });
    const lines = documentedCommandLines({ files: listOf().files, workflow, setup: { steps: [{ cwd: other, text: "uv sync" }], reached: { kind: "all" } }, repositoryPaths: { sample: cwd, other } });
    expect(lines.join("\n")).not.toContain("✓");
    // A command in a folder inside the document's repository is its own; no repository folders known: nothing is matched.
    expect(documentedCommandLines({ files: listOf().files, workflow: workflowWith({ flow: tierOf(), required: [{ ...tests, command: { ...tests.command, cwd: `${cwd}/sub` } }] }), setup: SETUP_OK, repositoryPaths: PATHS })).toEqual(["- Documented commands run: `uv sync` ✓, `uv run pytest` ✓"]);
    expect(documentedCommandLines({ files: listOf().files, workflow: workflowWith({ flow: tierOf(), required: [tests] }), setup: SETUP_OK, repositoryPaths: undefined }).join("\n")).not.toContain("✓");
  });
});

describe("final review of PR 1876: the setup a documented command is matched against is the one THIS task's worker was sent", () => {
  const repositories = [{ name: "sample", url: "https://github.com/acme/sample.git", path: cwd }, { name: "other", url: "https://github.com/acme/other.git", path: "repo/other" }];
  async function world() {
    const store = new MemoryDocumentStore();
    await store.put({ item: { ...projectMetaKey(TEST_COMPANY, "shop"), entityType: "PROJECT_META", companyId: TEST_COMPANY, project: "shop", incarnationRevision: 1, status: "active" } });
    const save = (repository: (typeof repositories)[number], expectedRevision: number, install: string[]) =>
      saveEnvironment({ store, now: () => Date.UTC(2026, 11, 4) }, { orgId: TEST_COMPANY, project: "shop", repository, by: "person-1", body: { expectedRevision, install: install.map((text) => ({ text })), checks: [] } });
    // The project's own old setup list says `uv sync`: no worker runs it (ENVREC), so it is never the setup a ✓ is read from.
    const projects = { revision: async () => ({ definition: { repositories, setup: [command("uv", "sync")] } }) };
    return { store, save, deps: { store, companyId: TEST_COMPANY, projects } as never };
  }

  it("reads the pinned Environment's install steps, with the folder each ran in, never the project's definition.setup; a later save changes nothing for this task", async () => {
    const w = await world();
    await w.save(repositories[0]!, 0, ["make deps"]);
    await w.save(repositories[1]!, 0, ["uv sync"]);
    const pins = (await environmentAtStart(w.store, TEST_COMPANY, "shop", repositories)).pins;
    await w.save(repositories[0]!, 1, ["uv sync"]);
    const read = await documentedSetupOf(w.deps, { project: "shop", startingRevision: 1, environmentPin: pins, setupOutcome: { setup: "ok" } });
    expect(read).toEqual({ setup: { steps: [{ cwd, text: "make deps" }, { cwd: "repo/other", text: "uv sync" }], reached: { kind: "all" } }, repositoryPaths: { sample: cwd, other: "repo/other" } });
    // CONTRIBUTING.md in `sample` documents `uv sync`: it ran only in `other`, so it is not reported as run here.
    const lines = documentedCommandLines({ files: listOf().files, workflow: workflowWith({ flow: tierOf() }), setup: read!.setup, repositoryPaths: read!.repositoryPaths });
    expect(lines.join("\n")).not.toContain("✓");
    // No pin (a workspace made before the Environment): not known.
    expect(await documentedSetupOf(w.deps, { project: "shop", startingRevision: 1, setupOutcome: { setup: "ok" } })).toBeUndefined();
    // No recorded outcome: the steps are known, how far they got is not.
    expect((await documentedSetupOf(w.deps, { project: "shop", startingRevision: 1, environmentPin: pins }))?.setup.reached).toEqual({ kind: "unknown" });
  });
});
