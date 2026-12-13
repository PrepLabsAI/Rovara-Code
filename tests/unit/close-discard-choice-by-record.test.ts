// Beta 12-13: "Close with discard: no discard option appears in the Close confirm". The hosted install keeps no live inspection of a workspace (the close preview is `inspection_required`), so the confirm never knew of unpublished work and
// never carried the discard choice: a close threw built code away with its machine without a word. The record knows what was never published: a candidate no open or merged pull request holds. The confirm now carries the choice for it.
import { describe, expect, it } from "vitest";
import { describeClose, performClose, unpublishedByRecord } from "../../packages/broker/src/core/task-actions/effects/close.js";

const DIGEST = "a".repeat(64);
const OTHER = "b".repeat(64);
const candidate = { digest: DIGEST, repositories: [{ repositoryId: "api" }, { repositoryId: "web" }] };
const pr = (repositoryId: string, state: string, candidateDigest = DIGEST) => ({ repositoryId, number: 1, url: "https://github.example/o/r/pull/1", candidateDigest, required: true, state });
const task = (workflow: unknown) => ({ taskId: "11111111-1111-4111-8111-111111111111", workflow }) as never;

describe("unpublishedByRecord", () => {
  it("nothing before any code was built, and nothing when every repository's built code is on an open or merged pull request", () => {
    expect(unpublishedByRecord(task(undefined))).toEqual([]);
    expect(unpublishedByRecord(task({ pullRequests: [] }))).toEqual([]);
    expect(unpublishedByRecord(task({ candidate, pullRequests: [pr("api", "OPEN"), pr("web", "MERGED")] }))).toEqual([]);
  });
  it("names each repository whose built code no live pull request holds (none, closed, or another code)", () => {
    expect(unpublishedByRecord(task({ candidate }))).toEqual([{ repository: "api", reasons: ["not_published"] }, { repository: "web", reasons: ["not_published"] }]);
    expect(unpublishedByRecord(task({ candidate, pullRequests: [pr("api", "OPEN"), pr("web", "CLOSED")] }))).toEqual([{ repository: "web", reasons: ["not_published"] }]);
    expect(unpublishedByRecord(task({ candidate, pullRequests: [pr("api", "OPEN", OTHER), pr("web", "OPEN")] }))).toEqual([{ repository: "api", reasons: ["not_published"] }]);
  });
});

describe("the Close confirm on an install with no live inspection", () => {
  const env = { deps: undefined } as never;
  const caller = {} as never;
  const binding = { revision: 1 };
  const unpublished = task({ candidate });

  it("carries the discard choice and says what would be discarded, and the digest is bound to the choice", async () => {
    const asked = await describeClose(env, caller, unpublished, binding, {});
    expect(asked.spec.fields).toEqual([{ kind: "choice", id: "discard", label: "Unpublished work in this task's workspace", required: true, options: [{ value: "discard", label: "Discard it and close" }] }]);
    expect(asked.confirm?.lines.join("\n")).toContain("Not published in api: the built code is not on a pull request.");
    expect(asked.confirm?.lines).toContain("Choose to discard the unpublished work to close.");
    const chosen = await describeClose(env, caller, unpublished, binding, { discard: "discard" });
    expect(chosen.confirm?.lines).toContain("The unpublished work will be discarded.");
    expect(chosen.bound).toMatchObject({ discard: true, record: ["api", "web"] });
    expect(JSON.stringify(chosen.bound)).not.toBe(JSON.stringify(asked.bound));
  });

  it("a task with nothing unpublished has no choice, as before", async () => {
    const clean = await describeClose(env, caller, task({ candidate, pullRequests: [pr("api", "OPEN"), pr("web", "OPEN")] }), binding, {});
    expect(clean.spec.fields).toEqual([]);
    expect((await describeClose(env, caller, task(undefined), binding, {})).spec.fields).toEqual([]);
  });

  it("a yes without the choice is refused with nothing written; with the choice the close goes on to the engine", async () => {
    const refused = await performClose({ env, caller, task: unpublished, values: {}, requestId: "r1", deps: undefined } as never).then(() => undefined, (error: unknown) => error);
    expect(refused).toMatchObject({ code: "TASK_ACTION_NEEDS_INPUT" });
    // With the choice the guard is passed (the engine is the stub's: no deps, so its own refusal is a different error).
    const passed = await performClose({ env, caller, task: unpublished, values: { discard: "discard" }, requestId: "r1", deps: undefined } as never).then(() => undefined, (error: unknown) => error);
    expect(passed).not.toMatchObject({ code: "TASK_ACTION_NEEDS_INPUT" });
  });
});
