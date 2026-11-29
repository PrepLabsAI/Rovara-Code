// SESSION-1: how a repository stands in a Get ready run, and the run's to-do list. Both are derived on read (never stored), so a reload shows the same thing, and the words never claim a "fresh machine".
import { describe, expect, it } from "vitest";
import { EnvironmentRunViewSchema, ENVIRONMENT_SESSION_EXAMPLE, SESSION_WORDS, repoReadiness, todosOf } from "@preplabsai/rovara-code-api";

describe("how a repository stands in the run", () => {
  it("says getting ready while the run goes and not started when it does not", () => {
    expect(repoReadiness({ running: true }).key).toBe("getting_ready");
    expect(repoReadiness({ running: false }).key).toBe("not_started");
  });
  it("is ready only when the repository was proved on a clean copy", () => {
    expect(repoReadiness({ row: { outcome: "ok", verified: true, asks: [] }, running: false }).key).toBe("ready");
    expect(repoReadiness({ row: { outcome: "ok", verified: false, asks: [] }, running: false }).key).toBe("works_with_limits");
    expect(repoReadiness({ row: { outcome: "limits", verified: true, asks: [] }, running: false }).key).toBe("works_with_limits");
  });
  it("needs you when something is asked, even if the install otherwise passed, and says failed when it could not", () => {
    expect(repoReadiness({ row: { outcome: "ok", verified: true, asks: [{ kind: "token" }] }, running: false }).key).toBe("needs_you");
    expect(repoReadiness({ row: { outcome: "needs_you", asks: [] }, running: false }).key).toBe("needs_you");
    expect(repoReadiness({ row: { outcome: "failed" }, running: false }).key).toBe("failed");
  });
  it("never claims a fresh machine", () => {
    for (const key of ["ready", "works_with_limits", "needs_you", "failed", "getting_ready", "not_started"] as const) expect(JSON.stringify(SESSION_WORDS[key])).not.toMatch(/fresh machine/iu);
  });
});

describe("the run's to-do list", () => {
  it("marks the first repository without a row as doing and the rest as to do", () => {
    const todos = todosOf({ status: "running", repos: [{ repo: "api", hasRow: true }, { repo: "web", hasRow: false }, { repo: "worker", hasRow: false }] });
    expect(todos.find((todo) => todo.id === "install:api")?.state).toBe("done");
    expect(todos.find((todo) => todo.id === "install:web")?.state).toBe("doing");
    expect(todos.find((todo) => todo.id === "install:worker")?.state).toBe("todo");
    expect(todos.find((todo) => todo.id === "report")?.state).toBe("todo");
  });
  it("adds a fix item only for a repository whose row spent the AI, and skips the work a stopped run never reached", () => {
    const todos = todosOf({ status: "stopped", repos: [{ repo: "api", hasRow: true, fixed: true }, { repo: "web", hasRow: false }] });
    expect(todos.map((todo) => todo.id)).toEqual(["scan", "install:api", "fix:api", "verify:api", "install:web", "verify:web", "report"]);
    expect(todos.find((todo) => todo.id === "install:web")?.state).toBe("skipped");
    expect(todos.find((todo) => todo.id === "report")?.state).toBe("skipped");
  });
  it("is done when the run is", () => {
    expect(todosOf({ status: "done", repos: [{ repo: "api", hasRow: true }] }).every((todo) => todo.state === "done")).toBe(true);
  });
});

describe("the read shape", () => {
  it("parses its own example and reads a run with members it does not know", () => {
    expect(EnvironmentRunViewSchema.parse(ENVIRONMENT_SESSION_EXAMPLE).repos[0]?.readiness.key).toBe("ready");
    const read = EnvironmentRunViewSchema.parse({ status: "paused-by-a-newer-code", repos: [{ repo: "api", startedFrom: "somewhere", readiness: { key: "new_key", words: "w", detail: "d" }, extra: 1 }], later: true });
    expect(read.status).toBe("failed");
    expect(read.repos[0]?.startedFrom).toBe("none");
  });
});
