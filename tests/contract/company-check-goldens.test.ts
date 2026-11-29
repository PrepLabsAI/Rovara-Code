import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID, NOT_IN_A_COMPANY_MESSAGE } from "@agentx/contracts";
import { companyRouteHarness, TASK, PERSON, TIME } from "../support/company-route-harness.js";

export const GOLDEN_CASES = ["task-found", "task-missing", "empty-list", "paged-list", "project-grant", "project-channel", "project-none"] as const;

type Filter = "project" | "status" | "stale-updatedAt";

function filteredWorld(filter: Filter) {
  const h = companyRouteHarness();
  // A real member of the project holds a grant on it; the person's own list shows a task only while they do (project-grant re-check).
  h.project();
  const task = h.task();
  const newest = h.task("22222222-2222-4222-8222-222222222222");
  const key = { pk: `DEVELOPER#${PERSON}`, sk: `TASK#${TIME}#${newest.taskId}` };
  if (filter === "project") {
    h.db.set({ ...newest, project: "other-project" });
    h.db.set({ ...h.db.get(key.pk, key.sk)!, project: "other-project" });
  } else if (filter === "status") {
    h.db.set({ ...newest, closedAt: TIME });
    h.db.set({ ...h.db.get(key.pk, key.sk)!, status: "CLOSED" });
  } else {
    h.db.set({ ...task, updatedAt: "2026-11-14T13:00:00.000Z" });
    h.db.set({ ...newest, updatedAt: "2026-11-14T13:00:00.000Z" });
    // Keep the status already current so only the index timestamp is stale.
    for (const id of [TASK, newest.taskId]) {
      const sk = `TASK#${TIME}#${id}`;
      h.db.set({ ...h.db.get(key.pk, sk)!, status: "STARTING" });
    }
  }
  const query = filter === "status" ? "status=STARTING" : "project=shared-project";
  return { h, path: `/v1/dev/tasks?limit=1&${query}` };
}

// The goldens of the developer task list with no company reader wired.
it.each(["project", "status", "stale-updatedAt"] as const)("filtered legacy golden: %s", async (filter) => {
  const { h, path } = filteredWorld(filter);
  const actual = JSON.stringify(await h.read(path));
  expect(actual).toBe(readFileSync(`tests/fixtures/company-check-goldens/filtered-${filter}-legacy.json`, "utf8").trimEnd());
});

// #1650: the built-in placeholder company is no company: a caller whose membership names it is refused as one in no company, and listed no task, whatever the filter.
it.each(["project", "status", "stale-updatedAt"] as const)("refuses the built-in company's caller: %s", async (filter) => {
  const { h, path } = filteredWorld(filter);
  h.deps.companies = { companyOf: async () => IMPLICIT_COMPANY_ID };
  const body = JSON.parse((await h.read(path)).body) as { tasks?: unknown; error?: unknown };
  expect(body.tasks).toBeUndefined();
  expect(body.error).toEqual({ code: "FORBIDDEN", message: NOT_IN_A_COMPANY_MESSAGE });
});
