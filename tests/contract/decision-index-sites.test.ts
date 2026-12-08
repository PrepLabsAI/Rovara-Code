// The "waiting on you" index (core/decisions/waiting-index.ts) is only as good as its writers: a task must not start or stop waiting on a person without that person's row changing in the SAME transaction.
// This test is the lint: every file that writes a task's workflow state, or closes a task, must call the index helper (core/task-flow/decision-index.ts) or be one of the named exceptions below, whose reason
// is checked too. A new writer that skips the index fails here, and the reconcile job (`decisions.index_miss`) is only the net under what this cannot see.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { peopleKey } from "../../packages/broker/src/developer/task-people.js";
import { peopleListKey } from "../../packages/broker/src/core/task-flow/decision-index.js";

const SRC = join(process.cwd(), "packages/broker/src");
const sources: Array<{ path: string; text: string }> = [];
(function walk(dir: string): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full);
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) sources.push({ path: relative(SRC, full), text: readFileSync(full, "utf8") });
  }
})(SRC);

const HELPER = /\b(decisionIndex(Items|CloseItems|ItemsOfTask|ItemsOfStep|ItemsOfRecord|Steps|StepsOfStep)|decisionItems)\b/;
const textOf = (path: string): string => sources.find((source) => source.path === path)?.text ?? "";
/** Code lines only: not a comment, not an import. */
const codeOf = (text: string): string => text.split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*|import\b)/.test(line)).join("\n");

/** A file that DEFINES a workflow writer is not a writer. */
const DEFINES = new Set(["core/task-flow/flow-guard.ts", "core/merge/store.ts"]);
/** A writer that leaves the index to the one that calls it: file -> the file that adds the index steps to the same transaction. */
const COVERED_BY: Record<string, string> = {
  // The decision gate's workflow subject builds the update; `withWorkEvents` (services/decisions.ts) adds the index steps to the same transaction before it runs.
  "core/decisions/workflow-subject.ts": "services/decisions.ts",
};

describe("every writer of a task's workflow keeps the 'waiting on you' index in its own transaction", () => {
  const writers = sources.filter((source) => !DEFINES.has(source.path) && /\b(workflowWriteOps|workflowUpdateItem)\b/.test(codeOf(source.text)));

  it("finds the writers it is meant to find (a rename of the writers must update this test, not silence it)", () => {
    expect(writers.map((source) => source.path)).toEqual(expect.arrayContaining([
      "core/task-flow/stage-machine.ts", "core/decisions/workflow-subject.ts", "core/design-review/choice-subject.ts", "core/merge/merge-tracking.ts", "core/pr-feedback/collect.ts", "core/work-breakdown/progress.ts", "services/merge-tracking.ts",
    ]));
  });

  it("a writer that sets the workflow, its state or its stage itself (not through the named writers) is found too: it calls the helper or is named with its reason", () => {
    // Whole-workflow or state/stage writes by hand: `change.set("workflow", …)`, `change.set(["workflow"], …)`, `change.set(["workflow", "state" | "stage"], …)`, or a raw `SET workflow = …` expression.
    const RAW = /change\.set\(\s*(?:"workflow"\s*,|\[\s*"workflow"\s*(?:\]|,\s*"(?:state|stage)"))|SET\s+workflow\s*=/;
    const SAME_WAIT: Record<string, string> = {
      // The canvas lineage and closeout records: the stored workflow again with one record changed, under a condition on the SAME revision (its stage and state cannot move): no wait starts or ends.
      "aws/developer-task-notifier.ts": "workflow.revision = :revision",
    };
    const raw = sources.filter((source) => !DEFINES.has(source.path) && RAW.test(codeOf(source.text)));
    const bare = raw.filter((source) => !HELPER.test(codeOf(source.text)) && !(SAME_WAIT[source.path] !== undefined && source.text.includes(SAME_WAIT[source.path]!))).map((source) => source.path);
    expect(bare).toEqual([]);
    for (const path of Object.keys(SAME_WAIT)) expect(textOf(path), `${path} is gone: remove its exception`).not.toBe("");
  });

  it("each writer calls the index helper, or is covered by the file that does", () => {
    const bare = writers.filter((source) => COVERED_BY[source.path] === undefined && !HELPER.test(codeOf(source.text))).map((source) => source.path);
    expect(bare).toEqual([]);
    for (const [writer, cover] of Object.entries(COVERED_BY)) {
      expect(textOf(writer), `${writer} is gone: remove its exception`).not.toBe("");
      expect(HELPER.test(codeOf(textOf(cover))), `${cover} must add the index steps for ${writer}`).toBe(true);
    }
  });

  it("the closes remove the rows in the close's own transaction", () => {
    for (const path of ["core/task-flow/close.ts", "core/task-flow/close-recovery-finish.ts"]) {
      expect(/\bdecisionIndexCloseItems\(/.test(codeOf(textOf(path))), `${path} closes a task and must call decisionIndexCloseItems`).toBe(true);
    }
    // Any other writer of a task's `closedAt` must be named here with the reason it has nothing to remove.
    const closers = sources.filter((source) => /change\.set\("closedAt"/.test(codeOf(source.text)) && /\btaskKey\(/.test(codeOf(source.text))).map((source) => source.path).sort();
    const known = new Set([
      "core/task-flow/close.ts", "core/task-flow/close-recovery-finish.ts",
      // Cancels a task still in the queue: it never started, so it has no workflow and waits on no one.
      "core/task-flow/task-queue.ts",
    ]);
    expect(closers.filter((path) => !known.has(path))).toEqual([]);
  });

  it("the index reads the People list where the People change writes it", () => {
    expect(peopleListKey("task-1")).toEqual(peopleKey("task-1"));
  });

  it("the People changes keep the rows with the list (task-people.ts)", () => {
    expect(textOf("developer/task-people.ts")).toMatch(/waitingStep|ownerRowSteps/);
  });
});
