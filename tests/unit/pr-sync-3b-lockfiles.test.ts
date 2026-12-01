// PR-SYNC-3b (owner Q2, option c): the files a project lists for regeneration, the command each gets (the project's own, else the built-in table's), and what the broker hands the worker.
import { describe, expect, it } from "vitest";
import { LOCKFILE_COMMANDS, LockfileRegenerationListSchema, WorkerInvocationSchema, lockfileCommandOf, type LockfileRegenerationEntry } from "@agentx/contracts";
import { lockfilesToRegenerate } from "../../packages/broker/src/core/build-step/maintain.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";

const task = { taskId: "t", project: "web" } as unknown as TaskRecord;
const depsOf = (list: (() => Promise<readonly LockfileRegenerationEntry[]>) | undefined): TaskFlowDeps => ({ ...(list === undefined ? {} : { lockfileRegeneration: list }) }) as unknown as TaskFlowDeps;

describe("the command of a listed file", () => {
  it("is the built-in table's by file name (install scripts off), at any depth; the project's own command wins; a file in neither has none", () => {
    expect(lockfileCommandOf({ path: "package-lock.json" })).toEqual(["npm", "install", "--package-lock-only", "--ignore-scripts"]);
    expect(lockfileCommandOf({ path: "apps/web/pnpm-lock.yaml" })).toEqual(["pnpm", "install", "--lockfile-only", "--ignore-scripts", "--ignore-pnpmfile"]);
    expect(lockfileCommandOf({ path: "yarn.lock" })).toEqual(["yarn", "install", "--mode=update-lockfile", "--ignore-scripts"]);
    expect(lockfileCommandOf({ path: "svc/uv.lock" })).toEqual(["uv", "lock", "--no-build"]);
    expect(lockfileCommandOf({ path: "package-lock.json", command: ["make", "lock"] })).toEqual(["make", "lock"]);
    expect(lockfileCommandOf({ path: "Cargo.lock" })).toBeUndefined();
    for (const argv of Object.values(LOCKFILE_COMMANDS)) expect(argv.every((part) => !/[\s;&|`$]/u.test(part))).toBe(true);
    expect(Object.values(LOCKFILE_COMMANDS).filter((argv) => argv[0] !== "uv").every((argv) => argv.includes("--ignore-scripts"))).toBe(true);
    // uv has no install scripts, but it would build source distributions (their build backends) to read their metadata: its table entry says not to.
    expect(LOCKFILE_COMMANDS["uv.lock"]).toContain("--no-build");
  });
  it("is listed only as a path inside the repository, once, at most 16 files, with a command that is an argument list", () => {
    const entry = (path: string, repository = "web") => ({ repository, path });
    expect(LockfileRegenerationListSchema.safeParse([entry("package-lock.json"), entry("apps/web/uv.lock")]).success).toBe(true);
    for (const bad of ["/etc/passwd", "../x.lock", "a/../b.lock", "a//b.lock", "a/./b.lock", "a b.lock", "", "x/"]) expect(LockfileRegenerationListSchema.safeParse([entry(bad)]).success, bad).toBe(false);
    expect(LockfileRegenerationListSchema.safeParse([entry("a.lock"), entry("a.lock")]).success).toBe(false);
    expect(LockfileRegenerationListSchema.safeParse(Array.from({ length: 17 }, (_, i) => entry(`p${String(i)}/uv.lock`))).success).toBe(false);
    expect(LockfileRegenerationListSchema.safeParse([{ ...entry("a.lock"), command: "make lock" }]).success).toBe(false);
    expect(LockfileRegenerationListSchema.safeParse([{ ...entry("a.lock"), command: [] }]).success).toBe(false);
    expect(LockfileRegenerationListSchema.safeParse([{ ...entry("a.lock"), shell: true }]).success).toBe(false);
    // A project's own command is one program with arguments, never a shell reading a line (the schema refuses the shells it knows).
    for (const shell of ["sh", "bash", "/bin/zsh", "PowerShell.exe", "cmd"]) expect(LockfileRegenerationListSchema.safeParse([{ ...entry("a.lock"), command: [shell, "-c", "make lock"] }]).success, shell).toBe(false);
    expect(LockfileRegenerationListSchema.safeParse([{ ...entry("a.lock"), command: ["make", "lock"] }]).success).toBe(true);
  });
});

describe("what the broker hands the worker", () => {
  it("lists nothing, and asks for no worker feature, when the project listed nothing, the read is absent, or the read fails", async () => {
    expect(await lockfilesToRegenerate(depsOf(undefined), task, "web")).toEqual({ payload: {}, requires: [] });
    expect(await lockfilesToRegenerate(depsOf(async () => []), task, "web")).toEqual({ payload: {}, requires: [] });
    expect(await lockfilesToRegenerate(depsOf(async () => { throw new Error("down"); }), task, "web")).toEqual({ payload: {}, requires: [] });
  });
  it("lists the files of THIS repository only (another repository's entry is never sent), each with its argument list, and asks for the worker feature", async () => {
    const listed: LockfileRegenerationEntry[] = [
      { repository: "web", path: "package-lock.json" }, { repository: "other", path: "package-lock.json" }, { repository: "web", path: "tools/uv.lock", command: ["uv", "lock", "--offline"] }, { repository: "web", path: "Cargo.lock" },
    ];
    expect(await lockfilesToRegenerate(depsOf(async () => listed), task, "web")).toEqual({
      payload: { lockfiles: [{ path: "package-lock.json", argv: ["npm", "install", "--package-lock-only", "--ignore-scripts"] }, { path: "tools/uv.lock", argv: ["uv", "lock", "--offline"] }] },
      requires: ["maintain.lockfileRegeneration"],
    });
  });
});

describe("the worker's invocation", () => {
  const base = { protocolVersion: 1, kind: "maintain", operationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222", fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64) };
  it("takes lockfiles only with a merge of the base branch (a sync of the recorded head)", () => {
    const head = "a".repeat(40);
    const payload = { action: "sync", project: { name: "demo", revision: 1, repositories: [{ name: "demo", url: "https://github.com/example/demo", path: "repo/demo", defaultBranch: "main", credentialRef: "github-app" }], setup: [], readiness: [], orchestratorInstructions: "x" }, repository: "demo", pullRequestNumber: 7, headBranch: "agentx/11111111-1111-4111-8111-111111111111", baseBranch: "main", expectedHeadCommit: head, repositoryGrant: "g" };
    const lockfiles = [{ path: "package-lock.json", argv: ["npm", "install"] }];
    const withSync = WorkerInvocationSchema.safeParse({ ...base, payload: { ...payload, workflowSync: { baseCommit: "b".repeat(40), expectedHeadCommit: head }, lockfiles } });
    const without = WorkerInvocationSchema.safeParse({ ...base, payload: { ...payload, lockfiles } });
    expect(without.success).toBe(false);
    // The path of a listed file is a path inside the repository: never absolute, never climbing out, no empty or dot parts.
    for (const path of ["../x/package-lock.json", "/abs/package-lock.json", "a/./b.lock", "a//b.lock", "a/../../b.lock", "a\\b.lock", "with space.lock"]) {
      expect(WorkerInvocationSchema.safeParse({ ...base, payload: { ...payload, workflowSync: { baseCommit: "b".repeat(40), expectedHeadCommit: head }, lockfiles: [{ path, argv: ["npm", "install"] }] } }).success, path).toBe(false);
    }
    expect(withSync.success, JSON.stringify(withSync.error?.issues.slice(0, 2))).toBe(true);
  });
});
