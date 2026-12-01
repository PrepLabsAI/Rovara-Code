// The end of a Get ready run, said once in the session itself (SESSION-2): ONE status line with the headline ("3 of 4 repositories are ready."), so the session screen, Slack and Home read it without the run's own read. The
// sentence comes only from the fixed headline table in the Code API, from counts of the rows the run holds; no model, worker or repository text can reach it.
import { sessionEventId, type DocumentStore } from "@agentx/contracts";
import { repoReadiness, summaryOf } from "@preplabsai/rovara-code-api";
import { SessionStore, sessionEventItem } from "../sessions/store.js";
import type { TaskRecord } from "../task-flow/records.js";
import { earlierRowsOf } from "./session-carry.js";

const stringOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** The headline of a run as its rows stand now (kept repositories count: their rows are copies in this run). */
export async function headlineOf(store: Pick<DocumentStore, "query">, task: Pick<TaskRecord, "companyId" | "project" | "taskId" | "environmentRun">): Promise<string> {
  const rows = await earlierRowsOf(store, { orgId: task.companyId, project: task.project, taskId: task.taskId });
  const names = [...(task.environmentRun?.carried ?? []).map((entry) => entry.repo), ...(task.environmentRun?.repos ?? []).map((entry) => entry.repo)];
  return summaryOf(names.map((repo) => ({ readiness: repoReadiness({ row: rows.get(repo), running: false }), reason: stringOf(rows.get(repo)?.reason) }))).headline;
}

/** Writes the run's one line in its session (a repeat of the end writes nothing more). Never throws. */
export async function writeEndLine(deps: { store: DocumentStore; now: () => Date }, task: Pick<TaskRecord, "companyId" | "project" | "taskId" | "sessionId" | "environmentRun">): Promise<void> {
  try {
    if (typeof task.sessionId !== "string") return;
    const session = await new SessionStore(deps.store).get(task.companyId, task.sessionId);
    if (session === undefined) return;
    const text = await headlineOf(deps.store, task);
    await deps.store.transact([sessionEventItem(session, { eventId: sessionEventId("run_report", task.sessionId), at: deps.now().toISOString(), type: "status", actor: { kind: "agent" }, source: "app", text })]);
  } catch { /* the run's own read still has the report */ }
}
