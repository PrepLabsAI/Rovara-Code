// F2-B: the task standing's reader lives in the Code API package (`TaskStandingSchema`), which imports nothing of Code's, so the pill keys, tones, words, role words and action ids it inlines are proved equal to the ones Code computes
// with (`@agentx/contracts`). A word or an id changed on one side fails here. Contracts' own reader is the package's.
import { describe, expect, it } from "vitest";
import { NEEDS_ROLE_WORDS, PILLS, PILL_KEYS, PILL_TONES, ROLE_WORDS, TASK_ACTION_IDS, TASK_STATUS_STATES, TASK_STATUS_WORDS, TaskStandingReaderSchema, TaskStatusReaderSchema as ContractsStatusReader, taskStatusNext as contractsStatusNext, taskStatusText as contractsStatusText } from "@agentx/contracts";
import { ROUTES, STANDING_ACTION_IDS, routeIdOf, STANDING_NEEDS_ROLE_WORDS, STANDING_PILLS, STANDING_PILL_KEYS, STANDING_PILL_TONES, STANDING_ROLE_WORDS, TASK_STATUS_STATES as PACKAGE_STATUS_STATES, TASK_STATUS_WORDS as PACKAGE_STATUS_WORDS, TaskListRowStatusSchema, TaskRowStandingSchema, TaskStandingSchema, TaskStandingWireSchema, TaskStatusReaderSchema, readLooseOffers, taskStatusNext, taskStatusText } from "@preplabsai/rovara-code-api";

describe("the Code API package's inlined standing words equal Code's own", () => {
  it("pill keys, tones, words and icons", () => {
    expect([...STANDING_PILL_KEYS]).toEqual([...PILL_KEYS]);
    expect([...STANDING_PILL_TONES]).toEqual([...PILL_TONES]);
    expect(STANDING_PILLS).toEqual(PILLS);
  });
  it("the words of the needs-role pill and of each role", () => {
    for (const [role, words] of Object.entries(NEEDS_ROLE_WORDS)) expect(STANDING_NEEDS_ROLE_WORDS[role]).toBe(words);
    expect(STANDING_NEEDS_ROLE_WORDS).toEqual(NEEDS_ROLE_WORDS);
    expect(STANDING_ROLE_WORDS).toEqual(ROLE_WORDS);
  });
  it("action ids, in order", () => {
    expect([...STANDING_ACTION_IDS]).toEqual([...TASK_ACTION_IDS]);
  });
  it("contracts' reader is the package's, and an offer with a new id is skipped by the default list", () => {
    expect(TaskStandingReaderSchema).toBe(TaskStandingSchema);
    const offer = (id: string) => ({ id, label: "x", risk: "routine", needsDialog: false, binding: { revision: 1 } });
    expect(readLooseOffers([offer("task.stop"), offer("task.teleport")]).map((entry) => entry.id)).toEqual(["task.stop"]);
  });
  it("the task read row names `standing` and reads it tolerantly: other members pass, a standing that does not read is dropped", () => {
    const row = ROUTES.find((route) => route.id === "tasks.read")!;
    expect(row.requires).toBe("tasks:read");
    const standing = { pill: { key: "working", words: "Rovara is working", tone: "running" }, actions: [] };
    expect(row.response!.parse({ task: { standing, taskId: "x", anything: 1 }, more: true })).toMatchObject({ task: { standing, taskId: "x", anything: 1 }, more: true });
    expect(row.response!.parse({ task: { standing: "garbage" } })).toEqual({ task: {} });
    expect(TaskStandingWireSchema.safeParse(standing).success).toBe(true);
  });

  it("the task read names the limit a spending stop stopped the task at (`workflow.stop`, `operations[].stopLimit`) and reads it tolerantly: a Code without them reads, a value that does not read is dropped, the words and other members pass", () => {
    const row = ROUTES.find((route) => route.id === "tasks.read")!;
    const stopped = { task: { workflow: { state: "BLOCKED", blockReason: "The words.", stop: { limit: "project_task" }, stage: "UNDERSTAND" }, operations: [{ id: "a", status: "CANCELLED", stopLimit: "project_task" }, { id: "b", status: "SUCCEEDED" }] } };
    expect(row.response!.parse(stopped)).toMatchObject(stopped);
    expect(row.response!.parse({ task: { workflow: { stop: { limit: "from-the-future" } } } })).toMatchObject({ task: { workflow: { stop: { limit: "from-the-future" } } } });
    expect(row.response!.parse({ task: { workflow: { state: "RUNNING" }, taskId: "x" } })).toEqual({ task: { workflow: { state: "RUNNING" }, taskId: "x" } });
    expect(row.response!.parse({ task: { workflow: { stop: "garbage" }, operations: [{ id: "a", stopLimit: 7 }] } })).toEqual({ task: { workflow: {}, operations: [{ id: "a" }] } });
    // One odd entry never drops the list: the others still read, the odd one passes as it is.
    expect(row.response!.parse({ task: { operations: ["odd", { id: "a", stopLimit: "task" }] } })).toEqual({ task: { operations: ["odd", { id: "a", stopLimit: "task" }] } });
  });
});

// M1 STATUS (Code part): Cloud draws Code's words. The status states, their words and the one line that says them are the package's (a client builds against them); Code's contracts re-export them, so there is one implementation.
describe("the Code API package's status words equal Code's own, and are the one implementation", () => {
  it("states and words, in order", () => {
    expect([...PACKAGE_STATUS_STATES]).toEqual([...TASK_STATUS_STATES]);
    expect(PACKAGE_STATUS_WORDS).toEqual(TASK_STATUS_WORDS);
  });
  it("the status line and next step are the package's, whole: contracts re-exports them and an unknown state reads Status unavailable", () => {
    expect(contractsStatusText).toBe(taskStatusText);
    expect(contractsStatusNext).toBe(taskStatusNext);
    expect(ContractsStatusReader).toBe(TaskStatusReaderSchema);
    for (const state of TASK_STATUS_STATES) expect(taskStatusText({ state }), state).toBe(state === "needs_you" ? "Needs you: a person needs to decide what happens next" : state === "failed" ? "Stopped: it stopped with an error" : state === "queued" ? "Queued: starts when a place frees up" : TASK_STATUS_WORDS[state]);
    expect(taskStatusText({ state: "needs_you", reason: "The plan is waiting." })).toBe("Needs you: the plan is waiting");
    expect(taskStatusText({ state: "from_a_newer_server" })).toBe("Status unavailable");
    expect(taskStatusNext({ next: "mine", nextOthers: "theirs" }, true)).toBe("mine");
    expect(taskStatusNext({ next: "mine", nextOthers: "theirs" }, false)).toBe("theirs");
  });
  it("the status line lowers only a plain capitalised first word: proper nouns, product names and acronyms keep their case", () => {
    // Lowered: an ordinary sentence start, a single plain word, and the merge ask's own words.
    expect(taskStatusText({ state: "needs_you", reason: "Review before merging" })).toBe("Needs you: review before merging");
    expect(taskStatusText({ state: "failed", reason: "Checks failed." })).toBe("Stopped: checks failed");
    expect(taskStatusText({ state: "queued", reason: "Waiting" })).toBe("Queued: waiting");
    // Kept: a word with an inner capital, an acronym, a word with a digit, a one-letter word, and the product names a reason may start with.
    const kept: ReadonlyArray<[string, string]> = [
      ["needs_you", "GitHub is holding this"], ["needs_you", "GitLab is holding this"], ["failed", "CI is failing"], ["needs_you", "PR #7 conflicts with its base"], ["failed", "S3 refused the upload"], ["needs_you", "I need an answer"],
      ["failed", "Rovara could not get a machine for the task in time"], ["needs_you", "Slack's identity token names no Slack user"], ["needs_you", "Linear refused the update"],
    ];
    for (const [state, reason] of kept) expect(taskStatusText({ state, reason })).toBe(`${TASK_STATUS_WORDS[state as keyof typeof TASK_STATUS_WORDS]}: ${reason}`);
    // A word that only starts like a product name is still an ordinary word.
    expect(taskStatusText({ state: "needs_you", reason: "Slacking checks need a look" })).toBe("Needs you: slacking checks need a look");
  });
  it("the status reader keeps a state a newer Code adds, and passes unknown members", () => {
    expect(TaskStatusReaderSchema.parse({ state: "a_new_state", reason: "x", extra: 1 })).toEqual({ state: "a_new_state", reason: "x", extra: 1 });
    expect(TaskStatusReaderSchema.safeParse({ reason: "no state" }).success).toBe(false);
  });
});

describe("a work-list row's standing and status, as a client reads them (M1 STATUS, Code part)", () => {
  const pill = { key: "needs_you", words: "Needs you", tone: "attention", icon: "alert" };
  const row = { taskId: "t", title: "x", project: "p", status: "RUNNING", standing: { pill, phase: { key: "build", words: "Building" }, step: { key: "build", title: "Build", phase: "build", state: "active" } }, statusView: { state: "needs_you", reason: "the plan is waiting" }, more: 1 };
  it("reads the row's standing and statusView whole, and the row's other members pass through", () => {
    expect(TaskListRowStatusSchema.parse(row)).toEqual(row);
    expect(TaskRowStandingSchema.parse(row.standing)).toEqual(row.standing);
  });
  it("a row from a Code without the members reads, with neither member (the client says Status unavailable or falls back); a member that does not read is dropped, never a failure", () => {
    expect(TaskListRowStatusSchema.parse({ taskId: "t" })).toEqual({ taskId: "t" });
    expect(TaskListRowStatusSchema.parse({ taskId: "t", standing: "garbage", statusView: 7 })).toEqual({ taskId: "t" });
    expect(TaskListRowStatusSchema.parse({ taskId: "t", standing: { pill: { key: "from_newer", words: "New words", tone: "new_tone" } } })).toEqual({ taskId: "t", standing: { pill: { key: "from_newer", words: "New words", tone: "new_tone" } } });
  });
  it("the `tasks.list` row (GET /v1/dev/tasks) names the members: a served list reads whole, rows of a Code without them read too, and the list's own members pass through", () => {
    const list = ROUTES.find((route) => routeIdOf(route) === "tasks.list")!;
    expect([list.method, list.path, list.requires]).toEqual(["GET", "/v1/dev/tasks", "tasks:read"]);
    const served = { tasks: [row, { taskId: "u", title: "older Code", project: "p", status: "RUNNING" }], nextCursor: "abc", involved: true };
    expect(list.response!.parse(served)).toEqual(served);
    expect(list.response!.safeParse({}).success).toBe(true);
    expect(list.response!.safeParse({ tasks: ["not a row"] }).success).toBe(false);
    expect(TaskListRowStatusSchema.parse((list.response!.parse(served) as { tasks: unknown[] }).tasks[1])).toEqual({ taskId: "u", title: "older Code", project: "p", status: "RUNNING" });
  });
  it("a row's standing never carries the offers or the strip: those are the task read's", () => {
    expect(Object.keys(TaskRowStandingSchema.shape).sort()).toEqual(["phase", "pill", "step", "waitingOn"]);
  });
});
