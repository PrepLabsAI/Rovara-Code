// Hotfix H2, alarm 2 (E2E C repeat 2, a false "couldn't check this change for a way to skip sign-in"). The sign-in bypass gate held any diff whose file LIST was capped (`CHANGED_FILES_MAX`), though its scan had read the whole
// diff TEXT. A coder's `pip install` into the repository's own `.venv` added 505 file names to a 2-file change. Now:
//   - the gate holds only when the diff TEXT was cut (a truncation note, a missing base), never for a capped list alone;
//   - its findings come from every path the text shows, so a bypass in the 201st file is still found (detection is never weaker).
import { describe, expect, it } from "vitest";
import { WorkflowSnapshotSchema, createWorkflowSnapshot } from "@agentx/contracts";
import { builtLoginBypass } from "../../packages/broker/src/core/build-step/login-bypass-gate.js";
import { CHANGED_FILES_MAX, parseChangedFiles } from "../../packages/broker/src/core/proof/changed-files.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const NOW = "2026-12-17T04:29:53.000Z";
const taskId = "5b0d9c55-6bb6-4bd2-9c51-0d3a3c0a3f12";
const DIGEST = "c".repeat(64);
const BYPASS = "+  if (process.env.E2E_LOGIN) return adminUser;";
const TRUNCATED = "\n\n[workspace diff truncated to fit the Rovara artifact limit]\n";
const MISSING_BASE = "[the commit this workspace was prepared at is not in this repository: the diff shows uncommitted changes only, not commits]";

const patch = (path: string, ...lines: string[]): string => [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1,2 @@", " x", ...lines].join("\n");
const workspaceDiff = (status: string[], patches: string[], note = ""): string => ["## app", "", `${note}${note === "" ? "" : "\n"}### status`, ...status, "### diff", ...patches].join("\n");
/** 505 new files Git does not track, under the repository's own `.venv` (names only: an untracked file carries no content in the diff). */
const venvStatus = Array.from({ length: 505 }, (_, at) => `?? .venv/lib/python3.12/site-packages/pkg${String(at)}/__init__.py`);
/** The real change: two files. */
const realChange = [patch("src/chunks/__init__.py", "+def chunk(items, size):", "+    return [items[i:i + size] for i in range(0, len(items), size)]"), patch("tests/test_chunks.py", "+def test_chunk():", "+    assert chunk([1, 2, 3], 2) == [[1, 2], [3]]")];
const manyFiles = (count: number, bypassAt?: number) => Array.from({ length: count }, (_, at) => patch(`src/m${String(at + 1)}.ts`, at + 1 === bypassAt ? BYPASS : `+export const v${String(at + 1)} = 1;`));

const deps = { companyId: TEST_COMPANY, log: () => undefined, store: { get: async () => undefined, put: async () => undefined, update: async () => undefined, query: async () => ({ items: [] }) } } as unknown as TaskFlowDeps;
const task = { taskId, workspaceId: "w" } as unknown as TaskRecord;
const workflow = () => WorkflowSnapshotSchema.parse(createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }));
const judge = (text: string) => builtLoginBypass(deps, task, workflow(), DIGEST, async () => parseChangedFiles(text));

describe("the reader tells a capped LIST from a cut TEXT, and scans every path", () => {
  it("the HO-12 shape: 2 real files and 505 untracked env files cap the list, but the text is whole", () => {
    const read = parseChangedFiles(workspaceDiff(venvStatus, realChange));
    expect(read.files).toHaveLength(CHANGED_FILES_MAX);
    expect(read.complete).toBe(false);
    expect(read.textComplete).toBe(true);
    expect(read.loginBypass).toEqual([]);
  });

  it("a truncation note or a missing base makes the text incomplete", () => {
    expect(parseChangedFiles(workspaceDiff([], realChange) + TRUNCATED)).toMatchObject({ complete: false, textComplete: false });
    expect(parseChangedFiles(workspaceDiff([], realChange, MISSING_BASE))).toMatchObject({ complete: false, textComplete: false });
    expect(parseChangedFiles(workspaceDiff([], realChange))).toMatchObject({ complete: true, textComplete: true });
  });

  it("a bypass in the 201st file is found though the list keeps only 200", () => {
    const read = parseChangedFiles(workspaceDiff([], manyFiles(201, 201)));
    expect(read.files).toHaveLength(CHANGED_FILES_MAX);
    expect(read.files.some((file) => file.loginBypass !== undefined)).toBe(false);
    expect(read.loginBypass).toEqual([{ path: "src/m201.ts", kind: "auth_skip_flag" }]);
  });
});

describe("the gate holds only when the diff TEXT was cut", () => {
  it("HO-12: 2 real files plus 505 env files ends with no hold", async () => {
    expect(await judge(workspaceDiff(venvStatus, realChange))).toEqual({ record: undefined });
  });

  it("a bypass in the 201st file is still blocked (the coder's one turn), with or without 505 env files beside it", async () => {
    for (const status of [[], venvStatus]) {
      const judged = await judge(workspaceDiff(status, manyFiles(201, 201)));
      expect(judged).toMatchObject({ block: "added", record: { files: [{ path: "src/m201.ts", kind: "auth_skip_flag" }], turnGiven: false } });
    }
  });

  it("a bypass far past the cap (file 450 of 450) is blocked too", async () => {
    expect(await judge(workspaceDiff([], manyFiles(450, 450)))).toMatchObject({ block: "added" });
  });

  it("a cut text that shows no bypass is still held (fails closed), whatever the list size", async () => {
    expect(await judge(workspaceDiff([], realChange) + TRUNCATED)).toEqual({ record: undefined, block: "unchecked" });
    expect(await judge(workspaceDiff(venvStatus, realChange) + TRUNCATED)).toEqual({ record: undefined, block: "unchecked" });
    expect(await judge(workspaceDiff([], realChange, MISSING_BASE))).toEqual({ record: undefined, block: "unchecked" });
  });

  it("a cut text that shows a bypass is blocked by it, not merely held", async () => {
    expect(await judge(workspaceDiff([], manyFiles(3, 2)) + TRUNCATED)).toMatchObject({ block: "added" });
  });

  it("a reader that gives only its listed files is judged as before: a capped list with no finding is held", async () => {
    const listed = parseChangedFiles(workspaceDiff(venvStatus, realChange));
    expect(await builtLoginBypass(deps, task, workflow(), DIGEST, async () => ({ files: listed.files, complete: listed.complete }))).toEqual({ record: undefined, block: "unchecked" });
  });
});
