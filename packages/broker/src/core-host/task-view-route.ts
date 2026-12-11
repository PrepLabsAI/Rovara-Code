// ONE-PLAN 1210 (PLAN.md 5.7, M3): `GET /v1/dev/tasks/{taskId}/view`, the task view for one reader, with a conditional read. The answer carries the ETag of the view (`taskViewEtag`); a request whose `If-None-Match` names it
// gets a bodiless 304, so a visible task page can ask every 3 seconds and a hidden one every 30 without paying for the body (D6). The ETag is of THIS reader's view: the view differs by reader, so the response is `private`.
// Who may read it is decided by the caller (dev-routes: the one read rule, `decideRead`); this file only builds the answer.
import type { TaskView } from "@agentx/contracts";
import { taskViewEtag } from "../core/task-view/view-record.js";
import type { BrokerRequest, BrokerResponse } from "../handler.js";

/** The view route's path (a GET only). */
export const TASK_VIEW_PATH = /^\/v1\/dev\/tasks\/([0-9a-f-]{36})\/view$/u;

/** The headers a view answer (200 or 304) carries: the tag, never cached for another reader. */
const viewHeaders = (etag: string): Record<string, string> => ({ etag, "cache-control": "private, no-cache", vary: "authorization" });

/** The `If-None-Match` of a request, whatever its header's case. */
export function ifNoneMatchOf(request: Pick<BrokerRequest, "headers">): string | undefined {
  for (const [name, value] of Object.entries(request.headers)) if (name.toLowerCase() === "if-none-match" && value !== undefined) return value;
  return undefined;
}

const opaque = (tag: string): string => tag.trim().replace(/^W\//u, "");
/** Whether the header names this tag (weak comparison, a list, or `*`), as RFC 9110 says for If-None-Match. */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const trimmed = header.trim();
  return trimmed === "*" || trimmed.split(",").some((tag) => opaque(tag) === etag);
}

/** The answer to a view read: 304 with no body when the reader already holds this version, else the view with its tag. */
export function taskViewAnswer(request: Pick<BrokerRequest, "headers">, view: TaskView): BrokerResponse {
  const etag = taskViewEtag(view);
  if (etagMatches(ifNoneMatchOf(request), etag)) return { statusCode: 304, headers: viewHeaders(etag), body: "" };
  return { statusCode: 200, headers: { "content-type": "application/json", ...viewHeaders(etag) }, body: JSON.stringify({ view }) };
}
