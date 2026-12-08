// Beta retest 1208f: "Add one line to the end of README.md" (PR #11 of the test repository, head daa72b1f). The plan's dry run recorded the end-of-file check FAILED on the unchanged code, the diff was
// kept at publish (PUBLISHED_DIFF), and the description was rebuilt after the diff's tier landed, yet it said "0 of 1 requirements proven" and "not tested (its checks only read files)".
// Cause: the tier read from the diff was `code_config`, not `docs`. The repository has a `.claude/` folder (slash commands only), and the head-facts read treated ANY existing instruction folder as one it "cannot list":
// `importsKnown: false`, so README.md was never plain prose, so the change was not documents only, so the proof table took the strict rule. The code host CAN list a folder (`directoryEntries`), so the folder is now
// listed and every file in it is read for the paths it names, like the root instruction files. What cannot be listed (no listing, a cut listing, a link or a submodule inside, too many files) is still not cleared.
import { describe, expect, it } from "vitest";
import type { ChangeRequestFile, CodeHost, DirectoryRead, PlanDocument } from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { estimateTier, recordTier, tierFromDiff, type HeadFacts } from "../../packages/broker/src/core/decisions/change-tier.js";
import { readHeadFacts, tierFilesOfRead } from "../../packages/broker/src/core/merge/change-tier-read.js";
import { isContentOnlyChange } from "../../packages/broker/src/core/proof/content-only.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";

const REPO = "seller-intel";
const HEAD = "daa72b1f9909e64e6e77a60fbf7ed7a1fd98a074";
const BASE = "31f7f0f5b1514baa872e78b91ddea7c747816bf2";
const now = "2026-12-08T23:02:30.000Z";
const LINE = "Slack release retest 1208f";

// The approved plan as the beta stored it (plan-documents/<id>.json), unchanged.
const ENDS_WITH_SCRIPT = "p=\"$2\"; while [ \"$p\" != \"${p%/*}\" ]; do p=\"${p%/*}\"; test ! -L \"$p\" || exit 1; done; test -f \"$2\" && test -r \"$2\" && test ! -L \"$2\" && [ \"$(tail -n 1 -- \"$2\" | wc -c)\" -eq \"$(tail -n 1 -- \"$2\" | tr -d '\\000' | wc -c)\" ] && l=\"$(tail -n 1 -- \"$2\")\" && r=\"$(printf '\\r')\" && [ \"${l%\"$r\"}\" = \"$1\" ]";
const CONTAINS_SCRIPT = "p=\"$2\"; while [ \"$p\" != \"${p%/*}\" ]; do p=\"${p%/*}\"; test ! -L \"$p\" || exit 1; done; test ! -L \"$2\" && grep -qF -e \"$1\" -- \"$2\"";
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Append retest line to README.md",
  why: [{ author: "Rovara member", text: `Add one line to the end of README.md: "${LINE}". No other changes. (Beta release retest 1208f)` }],
  claims: [{ id: "1", text: `README.md ends with the line "${LINE}".`, evidence: [{ kind: "code", path: "repo/seller-intel/README.md", startLine: 282, endLine: 284, anchor: "## License", note: "Current end of file; the new line goes after the last line." }] }],
  notChanging: ["All existing README.md content, such as the License section, stays as it is.", "All other files stay as they are."],
  risks: ["None"], decisions: [], filesChanged: ["repo/seller-intel/README.md"],
  checks: {
    expectOnBase: { "proposed-1": "fail", "proposed-2": "pass" },
    proposed: [
      { id: "proposed-1", label: "README ends with the new line", command: { executable: "sh", args: ["-c", ENDS_WITH_SCRIPT, "sh", LINE, "README.md"], cwd: "repo/seller-intel", timeoutSeconds: 600 } },
      { id: "proposed-2", label: "README keeps its License text", command: { executable: "sh", args: ["-c", CONTAINS_SCRIPT, "sh", "Personal use. Not intended for commercial distribution.", "README.md"], cwd: "repo/seller-intel", timeoutSeconds: 600 } },
    ],
    proves: { "proposed-1": ["1"], "proposed-2": ["nc1"] },
  },
};
// The plan's dry run on the unchanged code, as `.quality.json` recorded it (`tried`).
const BASE_RUNS = { "proposed-1": "failed", "proposed-2": "passed" } as const;

// The code host's file list for the pull request, as the PUBLISHED_DIFF row kept it.
const PATCH = `@@ -282,3 +282,4 @@ To use this for a different house:\n ## License\n \n Personal use. Not intended for commercial distribution.\n+${LINE}`;
const HOST_FILES = [{ path: "README.md", status: "modified", additions: 1, deletions: 0, patch: PATCH, entry: { head: "file", base: "file" } }] as unknown as ChangeRequestFile[];
const README_AT_HEAD = [...Array.from({ length: 280 }, (_, index) => `Line ${String(index + 1)} of the guide.`), "To use this for a different house:", "## License", "", "Personal use. Not intended for commercial distribution.", LINE].join("\n");
// The repository at the head: a root CLAUDE.md that names no document, and a `.claude/commands` folder of slash commands (one names an output file, none names README.md).
const REPO_FILES: Record<string, string> = {
  "README.md": README_AT_HEAD,
  "CLAUDE.md": "# Seller intel\n\nPython project. Run the collector with scripts/collect.sh.\n",
  ".claude/commands/collect.md": "Run the collector and summarise what it found.\n",
  ".claude/commands/market-pulse.md": "Summarise the market for the last week.\n",
  ".claude/commands/seller-memo.md": "1. Write a memo.\n3. Also save it to a file: write the memo content to `/home/me/seller-intel/output/memo_YYYY-MM-DD.md` (using today's date)\n",
};
const TREE: Record<string, DirectoryRead> = {
  ".claude": { entries: [{ name: "commands", kind: "dir" }], complete: true },
  ".claude/commands": { entries: [{ name: "collect.md", kind: "file" }, { name: "market-pulse.md", kind: "file" }, { name: "seller-memo.md", kind: "file" }], complete: true },
};

type Overrides = { files?: Record<string, string>; tree?: Record<string, DirectoryRead | Error>; listing?: boolean };
/** A code host as GitHub answers: files by path, what a path is, and a folder's direct children. */
function hostOf(overrides: Overrides = {}): CodeHost {
  const files = { ...REPO_FILES, ...overrides.files };
  const tree: Record<string, DirectoryRead | Error> = { ...TREE, ...overrides.tree };
  const kindOf = (path: string) => (path in tree ? "dir" : path in files ? "file" : "none");
  return {
    fileAtRevision: async (_repository: unknown, path: string) => files[path],
    pathKind: async (_repository: unknown, path: string) => kindOf(path),
    ...(overrides.listing === false ? {} : {
      directoryEntries: async (_repository: unknown, path: string) => {
        const read = tree[path];
        if (read === undefined) throw new Error("not a folder");
        if (read instanceof Error) throw read;
        return read;
      },
    }),
  } as unknown as CodeHost;
}

async function diffTierOf(host: CodeHost): Promise<{ head: HeadFacts; tier: ReturnType<typeof tierFromDiff> }> {
  const read = tierFilesOfRead(REPO, { files: HOST_FILES, complete: true });
  const head = await readHeadFacts([{ host, repositoryId: REPO, repositoryUrl: "https://github.com/acme/seller-intel.git", number: 11, headSha: HEAD }], read.files, { orgId: "org" });
  return { head, tier: tierFromDiff({ files: read.files, complete: read.complete }, { headSha: HEAD, mergeBase: BASE, at: now, head }) };
}

const CODE = createCandidateManifest([{ repositoryId: REPO, commitSha: "2d28b744".padEnd(40, "0"), treeSha: "e24ed7ebffad7d3af302cad4e9448f9f9709ceb2", baseCommitSha: BASE }]);
function workflowAt(tier: ReturnType<typeof tierFromDiff>): WorkflowSnapshot {
  // The forecast first (made from the plan's files before any code), then the tier read from the diff, as the beta task recorded them.
  const flow = recordTier(recordTier(undefined, estimateTier({ plannedPaths: ["repo/seller-intel/README.md"] }, { at: "2026-12-08T22:59:57.947Z" })).flow, tier).flow;
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: role === "CRITIC" ? "2c0be7b9-dff6-4deb-aef7-b1e6af542862" : "2c0be7b9-dff6-4deb-aef7-b1e6af542863", candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  const proposed = PLAN.checks!.proposed;
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "668fae26-df78-4a9d-bcda-5f1f6cba7fb5", ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: proposed.map((check) => ({ checkId: check.id, status: "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")], flow,
  });
}
// The host's complete list of changed files (VERIFIED_FILES).
const CHANGED = { files: [{ repository: REPO, path: "README.md", added: 1, removed: 0 }], complete: true };
const bodyOf = (workflow: WorkflowSnapshot, baseRuns: Record<string, "passed" | "failed" | "broken"> = BASE_RUNS) =>
  workflowPullRequestBody({ title: "Docs" }, workflow, "# Plan\n", undefined, { changedFiles: CHANGED, proof: { plan: PLAN, planOnly: true, checkBaseRuns: baseRuns } } as never);
const proofLine = (body: string) => body.split("\n").find((line) => line.startsWith("**Proven**")) ?? "";

describe("beta retest 1208f: a README append in a repository with a .claude/ folder", () => {
  it("the diff's tier is documents only: the .claude folder is listed and read, not taken as unreadable", async () => {
    const { head, tier } = await diffTierOf(hostOf());
    expect(head.importsKnown).toBe(true);
    expect(tier).toMatchObject({ level: "small", kinds: ["docs"], source: "diff" });
  });

  it("the pull request says 1 of 1 requirements proven, by reading the file that failed on the unchanged code", async () => {
    const workflow = workflowAt((await diffTierOf(hostOf())).tier);
    expect(isContentOnlyChange(workflow, CHANGED)).toBe(true);
    const body = bodyOf(workflow);
    expect(proofLine(body)).toContain("1 of 1 requirements proven.");
    expect(body).not.toContain("its checks only read files");
  });

  it("the Exact commands drawer shows the script's || as written, not the table's ¦¦", async () => {
    const body = bodyOf(workflowAt((await diffTierOf(hostOf())).tier));
    const exact = body.slice(body.indexOf("<summary>Exact commands</summary>"));
    expect(exact).toContain("test ! -L \"$p\" || exit 1");
    expect(exact.slice(0, exact.indexOf("</details>"))).not.toContain("¦");
  });

  it("the owner's rules stay: no recorded failing base run is not proven, and a forecast alone is not proven", async () => {
    const workflow = workflowAt((await diffTierOf(hostOf())).tier);
    expect(proofLine(bodyOf(workflow, { "proposed-2": "passed" }))).toContain("0 of 1 requirements proven.");
    expect(proofLine(bodyOf(workflow, { "proposed-1": "passed", "proposed-2": "passed" }))).toContain("0 of 1 requirements proven.");
    const forecastOnly = { ...workflow, flow: recordTier(undefined, estimateTier({ plannedPaths: ["repo/seller-intel/README.md"] }, { at: now })).flow };
    expect(isContentOnlyChange(forecastOnly, CHANGED)).toBe(false);
    expect(proofLine(bodyOf(forecastOnly))).toContain("0 of 1 requirements proven.");
  });

  it("a change of a document and code stays not proven", async () => {
    const workflow = workflowAt((await diffTierOf(hostOf())).tier);
    const mixed = { files: [...CHANGED.files, { repository: REPO, path: "src/app.py", added: 1, removed: 0 }], complete: true };
    expect(isContentOnlyChange(workflow, mixed)).toBe(false);
    const body = workflowPullRequestBody({ title: "Docs" }, workflow, "# Plan\n", undefined, { changedFiles: mixed, proof: { plan: PLAN, planOnly: true, checkBaseRuns: BASE_RUNS } } as never);
    expect(proofLine(body)).toContain("0 of 1 requirements proven.");
  });
});

describe("an instruction folder that cannot be read whole still keeps every document off the docs route", () => {
  const notCleared = async (host: CodeHost) => {
    const { head, tier } = await diffTierOf(host);
    expect(head.importsKnown).toBe(false);
    expect(tier.kinds).not.toEqual(["docs"]);
    expect(isContentOnlyChange(workflowAt(tier), CHANGED)).toBe(false);
  };
  it("a host with no folder listing", async () => { await notCleared(hostOf({ listing: false })); });
  it("a listing the host cut", async () => { await notCleared(hostOf({ tree: { ".claude/commands": { entries: [{ name: "collect.md", kind: "file" }], complete: false } } })); });
  it("a listing the host could not give", async () => { await notCleared(hostOf({ tree: { ".claude": new Error("rate limited") } })); });
  it("a link or a submodule inside the folder", async () => {
    await notCleared(hostOf({ tree: { ".claude/commands": { entries: [{ name: "collect.md", kind: "symlink" }], complete: true } } }));
    await notCleared(hostOf({ tree: { ".claude": { entries: [{ name: "vendor", kind: "submodule" }], complete: true } } }));
  });
  it("a file in the folder that cannot be read", async () => {
    const host = hostOf();
    await notCleared({ ...host, fileAtRevision: async (_repository: unknown, path: string) => { if (path === ".claude/commands/collect.md") throw new Error("denied"); return REPO_FILES[path]; } });
  });
  it("a folder with more files than are read", async () => {
    const many = Array.from({ length: 60 }, (_, index) => ({ name: `c${String(index)}.md`, kind: "file" as const }));
    // Every one of them readable and naming nothing: only the count keeps the folder from being cleared.
    const files = Object.fromEntries(many.map((entry) => [`.claude/commands/${entry.name}`, "Run the collector.\n"]));
    await notCleared(hostOf({ files, tree: { ".claude/commands": { entries: many, complete: true } } }));
  });
  it("a file in the folder that names README.md makes it an instruction: risky, not documents only", async () => {
    const { head, tier } = await diffTierOf(hostOf({ files: { ".claude/commands/collect.md": "First read README.md, then run the collector.\n" } }));
    expect([...(head.instructionImports ?? [])].some((key) => key.toLowerCase() === `${REPO}\u0000readme.md`)).toBe(true);
    expect(tier.level).toBe("risky");
    expect(tier.reasons.map((reason) => reason.code)).toContain("instruction_import");
    expect(isContentOnlyChange(workflowAt(tier), CHANGED)).toBe(false);
  });
});

describe("adversarial review: an instruction folder file names a document indirectly, or is itself the change", () => {
  const namesReadme = async (text: string, file = ".claude/commands/collect.md") => {
    const { head, tier } = await diffTierOf(hostOf({ files: { [file]: text } }));
    expect([...(head.instructionImports ?? [])], text).toContain(`${REPO}\u0000readme.md`);
    expect(tier.level, text).toBe("risky");
    expect(isContentOnlyChange(workflowAt(tier), CHANGED), text).toBe(false);
  };
  it("a glob that matches README.md counts as naming it", async () => {
    await namesReadme("Before you start, read every *.md file in the repository.\n");
    await namesReadme("Follow the docs in **/*.md.\n");
    await namesReadme("Load `*.{md,txt}` first.\n");
    await namesReadme("Read /READ*.md first.\n");
  });
  it("a relative path and another case count as naming it", async () => {
    await namesReadme("Read ../../README.md first.\n");
    await namesReadme("Read [the guide](../../ReadMe.MD) first.\n");
  });
  it("a glob that cannot match README.md leaves it plain docs", async () => {
    const { head, tier } = await diffTierOf(hostOf({ files: { ".claude/commands/collect.md": "Lint src/**/*.ts and docs/*.md, then **run** the collector.\n" } }));
    expect(head.importsKnown).toBe(true);
    expect(tier).toMatchObject({ level: "small", kinds: ["docs"] });
  });
  it("a listed folder file that then reads as nothing (a submodule GitHub lists as a file) is not cleared", async () => {
    const host = hostOf();
    const { head, tier } = await diffTierOf({ ...host, fileAtRevision: async (_repository: unknown, path: string) => (path === ".claude/commands/collect.md" ? undefined : REPO_FILES[path]) });
    expect(head.importsKnown).toBe(false);
    expect(tier.kinds).not.toEqual(["docs"]);
  });
  it("more folders than are read is not cleared", async () => {
    const dirs = Array.from({ length: 25 }, (_, index) => `d${String(index)}`);
    const tree: Record<string, DirectoryRead> = { ".claude": { entries: dirs.map((name) => ({ name, kind: "dir" as const })), complete: true } };
    for (const name of dirs) tree[`.claude/${name}`] = { entries: [], complete: true };
    const { head } = await diffTierOf(hostOf({ tree }));
    expect(head.importsKnown).toBe(false);
  });
  it("an instruction folder that is itself a link is not listed through, and not cleared", async () => {
    const host = hostOf();
    const { head, tier } = await diffTierOf({ ...host, pathKind: async (repository: never, path: string, revision: string, scope: never) => (path === ".claude" ? "symlink" : host.pathKind!(repository, path, revision, scope)) });
    expect(head.importsKnown).toBe(false);
    expect(tier.kinds).not.toEqual(["docs"]);
  });
  it("a glob with no folder matches a changed document at any depth", async () => {
    const files = [{ path: "docs/guide.md", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n x\n+y", entry: { head: "file", base: "file" } }] as unknown as ChangeRequestFile[];
    const read = tierFilesOfRead(REPO, { files, complete: true });
    const host = hostOf({ files: { "docs/guide.md": "x\ny\n", ".claude/commands/collect.md": "Read every *.md file first.\n" } });
    const head = await readHeadFacts([{ host, repositoryId: REPO, repositoryUrl: "https://github.com/acme/seller-intel.git", number: 11, headSha: HEAD }], read.files, { orgId: "org" });
    expect([...(head.instructionImports ?? [])]).toContain(`${REPO}\u0000docs/guide.md`);
  });
  it("the listing is read at the pull request's head commit", async () => {
    const revisions = new Set<string>();
    const host = hostOf();
    await diffTierOf({ ...host, directoryEntries: async (repository: never, path: string, revision: string, scope: never) => { revisions.add(revision); return host.directoryEntries!(repository, path, revision, scope); } });
    expect([...revisions]).toEqual([HEAD]);
  });
  it("a change to a file inside an instruction folder is an instruction change, never documents only", async () => {
    for (const path of [".claude/commands/collect.md", ".cursor/rules/style.mdc", ".github/copilot-instructions.md", "AGENTS.md", "docs/CLAUDE.md"]) {
      const files = [{ path, status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n x\n+y", entry: { head: "file", base: "file" } }] as unknown as ChangeRequestFile[];
      const read = tierFilesOfRead(REPO, { files, complete: true });
      const head = await readHeadFacts([{ host: hostOf({ files: { [path]: "x\ny\n" } }), repositoryId: REPO, repositoryUrl: "https://github.com/acme/seller-intel.git", number: 11, headSha: HEAD }], read.files, { orgId: "org" });
      const tier = tierFromDiff({ files: read.files, complete: true }, { headSha: HEAD, mergeBase: BASE, at: now, head });
      expect(tier.level, path).toBe("risky");
      expect(tier.reasons.map((reason) => reason.code), path).toContain("instruction_file");
    }
  });
});
