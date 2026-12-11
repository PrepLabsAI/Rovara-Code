// ONE-PLAN 1210 (M3): the Code API package names the task view as a CLIENT reads it (`packages/code-api/src/task-view.ts`) and imports nothing of Code's, so the words it writes out are proven here to equal the ones Code computes with, the route
// row is pinned, and a view Code serves reads with the package's tolerant schemas (unknown members pass, a null member reads as absent, a status a newer Code adds still reads).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ROUTES, TASK_VIEW_EXAMPLE, TASK_VIEW_MOVE_KEYS, TASK_VIEW_OUTCOME_KEYS, TASK_VIEW_STAGE_KEYS, TASK_VIEW_STATUS_KEYS, TASK_VIEW_STOP_CODES, TASK_VIEW_WAIT_CODES,
  TaskListRowStatusSchema, TaskRowViewWireSchema, TaskViewReadSchema, TaskViewWireSchema, routeIdOf,
} from "@preplabsai/rovara-code-api";
import { STOP_CODES, TASK_MOVE_WHO, TASK_VIEW_OUTCOMES, TASK_VIEW_STAGES, TASK_VIEW_STATUSES, WAIT_CODES, parseTaskView, TaskViewSchema } from "@agentx/contracts";

describe("the words the package writes out are the ones Code computes with", () => {
  it("status words, stages, moves, outcomes, stop codes and wait codes", () => {
    expect([...TASK_VIEW_STATUS_KEYS]).toEqual([...TASK_VIEW_STATUSES]);
    expect([...TASK_VIEW_STAGE_KEYS]).toEqual([...TASK_VIEW_STAGES]);
    expect([...TASK_VIEW_MOVE_KEYS]).toEqual([...TASK_MOVE_WHO]);
    expect([...TASK_VIEW_OUTCOME_KEYS]).toEqual([...TASK_VIEW_OUTCOMES]);
    expect([...TASK_VIEW_STOP_CODES]).toEqual([...STOP_CODES]);
    expect([...TASK_VIEW_WAIT_CODES]).toEqual([...WAIT_CODES]);
  });
});

describe("the view route's row", () => {
  const row = ROUTES.find((route) => routeIdOf(route) === "tasks.view")!;

  it("is a GET under the task read's scope, with a tolerant schema, an example that reads with it and with Code's own reader, and the not-served refusal", () => {
    expect([row.method, row.path, row.requires]).toEqual(["GET", "/v1/dev/tasks/{taskId}/view", "tasks:read"]);
    expect(z.toJSONSchema(row.response!)).toBeDefined();
    expect(row.response!.safeParse(row.example!.response).success).toBe(true);
    expect(TaskViewReadSchema.safeParse(TASK_VIEW_EXAMPLE).success).toBe(true);
    expect(TaskViewSchema.safeParse(TASK_VIEW_EXAMPLE.view).success).toBe(true);
    expect(parseTaskView(TASK_VIEW_EXAMPLE.view)?.stop?.action.id).toBe("step.retry");
    expect(row.errors).toEqual([{ code: "TASK_NOT_FOUND", status: 404 }, { code: "ROUTE_NOT_SERVED", status: 404 }]);
  });

  it("reads an empty answer, an unknown member, a status a newer Code adds, and null members", () => {
    expect(row.response!.safeParse({}).success).toBe(true);
    expect(row.response!.safeParse({ ...TASK_VIEW_EXAMPLE, aNewerMember: 1, view: { ...TASK_VIEW_EXAMPLE.view, status: "snoozed", stop: { ...TASK_VIEW_EXAMPLE.view.stop, code: "A_NEWER_CODE" }, tomorrow: { x: 1 } } }).success).toBe(true);
    expect(TaskViewWireSchema.safeParse({ ...TASK_VIEW_EXAMPLE.view, action: null, stop: null, wait: null, cost: null }).success).toBe(true);
  });
});

describe("the task read and the list carry the view", () => {
  it("the task read's `view` is named on the row; a view that does not read leaves the answer as it is", () => {
    const read = ROUTES.find((route) => routeIdOf(route) === "tasks.read")!.response!;
    const parsed = read.parse({ task: { view: TASK_VIEW_EXAMPLE.view, other: 1 } }) as { task: { view?: { status?: string } } };
    expect(parsed.task.view?.status).toBe("stopped");
    expect((read.parse({ task: { view: "garbage" } }) as { task: { view?: unknown } }).task.view).toBeUndefined();
  });

  it("a list row's `view` is the core; a row without it, or with one that does not read, reads as before", () => {
    const core = { id: "t", version: 1, status: "needs_you", headline: "The plan is waiting for approval.", move: { who: "you" }, action: { id: "plan.approve", label: "Approve", allowed: true } };
    expect(TaskRowViewWireSchema.safeParse(core).success).toBe(true);
    expect(TaskListRowStatusSchema.parse({ taskId: "t", view: core }).view?.status).toBe("needs_you");
    expect(TaskListRowStatusSchema.parse({ taskId: "t" }).view).toBeUndefined();
    expect(TaskListRowStatusSchema.parse({ taskId: "t", view: 5 }).view).toBeUndefined();
  });
});

describe("the members the Cloud task page reads (Cloud #572)", () => {
  it("read tolerantly: canMessage, firstStepStarted, a link action's href and a question gate's options", () => {
    const view = { ...TASK_VIEW_EXAMPLE.view, canMessage: false, firstStepStarted: false, action: { id: "github.reconnect", label: "Reconnect", allowed: true, href: "https://example.com/x" }, wait: { code: "QUESTION", questions: [{ id: "q", text: "Which?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], recommended: "a" }] } };
    const parsed = TaskViewWireSchema.parse(view);
    expect([parsed.canMessage, parsed.firstStepStarted, parsed.action?.href, parsed.wait?.questions?.[0]?.options?.length]).toEqual([false, false, "https://example.com/x", 2]);
    expect(TaskViewSchema.parse(view).wait?.questions?.[0]?.recommended).toBe("a");
    expect(TaskViewWireSchema.safeParse({ ...view, canMessage: null, firstStepStarted: null }).success).toBe(true);
    expect(TaskRowViewWireSchema.parse({ id: "t", firstStepStarted: false }).firstStepStarted).toBe(false);
  });
});
