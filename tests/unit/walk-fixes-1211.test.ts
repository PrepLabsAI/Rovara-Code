// The 12-11 evening beta walk's Code fixes: a closed task's list row carries its finished view (W1211-02), the core task's diff route has its GitHub reader (W1211-22), and the plan card's
// change button says "Ask for changes" (W1211-13).
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { DECISION_LABELS, parseTaskRowView } from "@agentx/contracts";
import { closedRowView, listRowIsFinished, taskDiffReader } from "../../packages/broker/src/aws/developer-tasks.js";

describe("W1211-02: a closed or cancelled row's view", () => {
  it("is the finished view, read by the row schema, so the app lists the task under Recently done", () => {
    const view = closedRowView({ taskId: "11111111-1111-4111-8111-111111111111", workflow: { revision: 7 } as never });
    expect(parseTaskRowView(view)).toMatchObject({ id: "11111111-1111-4111-8111-111111111111", version: 7, status: "done", outcome: "closed", stage: "done", move: { who: "nobody" } });
  });
  it("says answered for an answered task", () => {
    expect(closedRowView({ taskId: "t", workflow: { revision: 1, outcome: "ANSWERED" } as never }).outcome).toBe("answered");
  });
});

describe("RR1214-4: a cancelled row is read from the record alone only when the task itself ended", () => {
  const blocked = { workflow: { revision: 3, state: "BLOCKED", stage: "IMPLEMENT" } as never };
  it("a spending-limit stop cancels the run and leaves the task open: its row keeps its full standing (Stopped, Needs you), never Done: Closed", () => {
    expect(listRowIsFinished("CANCELLED", blocked)).toBe(false);
    expect(listRowIsFinished("CLOSED", blocked)).toBe(false);
  });
  it("a closed task, a task with no workflow and a completed workflow are finished rows", () => {
    expect(listRowIsFinished("CLOSED", { ...blocked, closedAt: "2026-12-14T10:00:00.000Z" })).toBe(true);
    expect(listRowIsFinished("CANCELLED", { workflow: undefined })).toBe(true);
    expect(listRowIsFinished("CLOSED", { workflow: { revision: 9, state: "COMPLETE", stage: "CLOSED" } as never })).toBe(true);
  });
  it("a row whose index status is not closed or cancelled is never read from the record alone", () => {
    expect(listRowIsFinished("RUNNING", { closedAt: "2026-12-14T10:00:00.000Z" })).toBe(false);
  });
});

describe("W1211-22: the core task's diff reader", () => {
  it("reads one page of 30 files of the pull request from the GitHub App", async () => {
    const getPullRequestFilesPage = vi.fn(async () => ({ files: [{ filename: "README.md", additions: 1, deletions: 0 }], more: false }));
    const read = taskDiffReader({ getPullRequestFilesPage } as never);
    await expect(read("https://github.com/acme/app", 1, 2)).resolves.toEqual({ files: [{ filename: "README.md", additions: 1, deletions: 0 }], more: false });
    expect(getPullRequestFilesPage).toHaveBeenCalledWith("https://github.com/acme/app", 1, 2, 30);
  });
  it("is wired into the core task's rules (it was dropped with the old workflow's routes, so every Changes tab failed)", () => {
    const source = readFileSync(new URL("../../packages/broker/src/aws/broker.ts", import.meta.url), "utf8");
    const rules = source.slice(source.indexOf("taskRules: (person, companyId) =>"));
    expect(rules.slice(0, rules.indexOf("\n    },"))).toContain("readPullRequestDiff: taskDiffReader(githubCredentials)");
  });
});

describe("W1211-13: the change button's word", () => {
  it("is Ask for changes, the owner's pick, in the one label table", () => {
    expect(DECISION_LABELS.requestChanges).toBe("Ask for changes");
  });
});
