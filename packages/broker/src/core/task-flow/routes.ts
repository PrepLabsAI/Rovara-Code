// Lane L6a, task flow core: the task routes, as a pure function over the flow. The HTTP server that carries them (lane L4's `rovara up`)
// authenticates the request through the identity adapter first and passes the principal in; nothing here reads a header or a cookie, so a request
// body can never name who is acting.
import { routeNotServed, errorBody, AgentXError, TaskCloseActionSchema, agentXError } from "@agentx/contracts";
import type { TaskCaller } from "./deps.js";
import type { TaskFlow } from "./flow.js";
import { parseBody } from "./owner-round.js";
import { wantsPullRequestsListed } from "./close-pull-requests.js";
import { involvedListOptions, listInvolvedTasks, wantsInvolved } from "./involved.js";

export interface TaskRouteRequest {
  method: string;
  path: string;
  body?: string | undefined;
  caller: TaskCaller;
}

export interface TaskRouteResponse {
  status: number;
  body: unknown;
}

const TASKS = "/v1/dev/tasks";

function jsonBody(body: string | undefined): unknown {
  if (body === undefined || body === "") return {};
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw agentXError("CONFIG_INVALID", "the request body is not JSON");
  }
}

/**
 * `POST /v1/dev/tasks` starts a task (201, or 200 for a repeat of an earlier request id), `GET /v1/dev/tasks` lists the caller's tasks,
 * `GET /v1/dev/tasks/<id>` reads one and `POST /v1/dev/tasks/<id>/close` closes one. Undefined for any other path, so a server can try its next router.
 * An error becomes `errorBody(error)` (its code, message and, when it has them, reason and writes) with the error's own status; a fault that is not ours is not described.
 */
/** The start's answer for a task that waits in the queue: `queued: true`, its place in line, and the titles of the tasks ahead of it. Nothing for a task that started. */
export const queuedAnswer = (queued: { position: number; words?: string; why?: { reason: string }; aheadOf: string[]; holding?: unknown } | undefined): Record<string, unknown> => (queued === undefined ? {} : { queued: true, position: queued.position, ...(queued.words === undefined ? {} : { words: queued.words }), ...(queued.why === undefined ? {} : { reason: queued.why.reason }), aheadOf: queued.aheadOf, ...(queued.holding === undefined ? {} : { holding: queued.holding }) });

export async function handleTaskRoute(flow: TaskFlow, request: TaskRouteRequest): Promise<TaskRouteResponse | undefined> {
  const path = request.path.split("?")[0] ?? request.path;
  if (path !== TASKS && !path.startsWith(`${TASKS}/`)) return undefined;
  try {
    if (path === TASKS && request.method === "POST") {
      const started = await flow.start({ ...request.caller, origin: "app" }, jsonBody(request.body));
      return { status: started.duplicate ? 200 : 201, body: { task: started.task, ...queuedAnswer(started.queued) } };
    }
    // `?involved=1` (exactly): the tasks the caller was added to, every one re-checked against the live task access. Any other query is the ordinary list, unchanged.
    if (path === TASKS && request.method === "GET") {
      const query = new URLSearchParams(request.path.split("?")[1] ?? "");
      if (wantsInvolved(query)) return { status: 200, body: await listInvolvedTasks(flow.deps, request.caller, involvedListOptions(query)) };
      return { status: 200, body: await flow.list(request.caller) };
    }
    return await taskRoute(flow, request, path);
  } catch (error) {
    if (error instanceof AgentXError) return { status: error.statusCode, body: errorBody(error) };
    throw error;
  }
}

async function taskRoute(flow: TaskFlow, request: TaskRouteRequest, path: string): Promise<TaskRouteResponse> {
    const match = /^\/v1\/dev\/tasks\/([0-9a-f-]{36})(\/close)?$/.exec(path);
    if (match !== null && request.method === "GET" && match[2] === "/close") {
      const query = new URLSearchParams(request.path.split("?")[1] ?? "");
      const action = parseBody(TaskCloseActionSchema, query.get("action"));
      return { status: 200, body: await flow.previewClose(request.caller, match[1]!, action, { pullRequests: wantsPullRequestsListed(query) }) };
    }
    if (match !== null && request.method === "GET" && match[2] === undefined) return { status: 200, body: { task: await flow.get(request.caller, match[1]!) } };
    if (match !== null && request.method === "POST" && match[2] === "/close") return { status: 200, body: { task: await flow.close(request.caller, match[1]!, jsonBody(request.body)) } };
    throw routeNotServed();
}
