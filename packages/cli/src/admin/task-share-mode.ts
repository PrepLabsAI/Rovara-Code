// Spec 025 C25: `rovara admin task share-mode`, a person typing an admin command (D12: no confirmation beyond the sign-in, like the other admin commands).
// #1673: as the person signed in with `rovara login`, through POST /v1/dev/tasks/{taskId}/share-mode. The server checks the rights (a live owner or admin of the task's
// company, or the project's administrator there); a task this person may not change reads as one that does not exist.
import { randomUUID } from "node:crypto";
import type { DeveloperSessionDeps } from "../developer/session.js";
import { appRequest, result, seg, type AppResult } from "../session/app-request.js";

export async function setTaskShareMode(
  deps: DeveloperSessionDeps, env: string | undefined, input: { taskId: string; mode: "view" | "continue"; requestId?: string },
): Promise<AppResult> {
  const answer = await appRequest(deps, env, `/v1/dev/tasks/${seg(input.taskId)}/share-mode`, {
    method: "POST", body: { requestId: input.requestId ?? randomUUID(), shareMode: input.mode },
  });
  const share = (answer.body.task as { share?: { mode?: unknown } } | undefined)?.share;
  const text = share?.mode === "continue" ? "is open to the channel (continue)"
    : input.mode === "continue" ? "stays view only: its project does not allow continue" : "is view only";
  return result(answer, { task: answer.body.task }, `Task ${input.taskId} ${text}.\n`);
}
