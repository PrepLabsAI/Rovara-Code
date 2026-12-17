import { randomUUID } from "node:crypto";
import { answerMcp } from "../context-sources/mcp-endpoint.js";
// Team-record-only context on the core. Verify before routing reads; the workspace owns the company.
// Configured MCP sources have no connection/secret ports here and are deliberately not opened.
import { z } from "zod";
import { AgentXError, ContextToolCallRequestSchema, WorkspaceStatusSchema, WorkflowStageSchema, OrgIdSchema, SEARCH_TEAM_KNOWLEDGE_TOOL, isContextSourceStage, type ContextSource, type ContextToolCatalog, type ContextToolCallRequest, type ContextToolCallResponse, type OrgId } from "@agentx/contracts";
import type { CallbackCapabilities } from "../callbacks.js";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import { CONTEXT_TOOLS_PATH, CONTEXT_TOOLS_CALL_PATH, GATEWAY_MCP_PATH } from "../services/context-tools.js";
import { frameResult, inertSentence } from "../context-sources/present.js";
import { TEAM_SEARCH_LIMIT_MAX, type TeamRecordSearch } from "../context-sources/team-record.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { locateWorkspace } from "../core/task-flow/workspace-location.js";
import { readTask } from "../core/task-flow/reads.js";
import { fromDocument, type OperationRecord, type TaskPointerRecord, type WorkspaceRecord } from "../core/task-flow/records.js";
import { withinTaskTokenDeadline } from "../core/model-gateway/deadline.js";
import { stopRefOf } from "../core/task-view/stop-ref.js";

const REFUSED = "this operation cannot use context tools";
const NOT_YET = "not on the core yet";
const MAX_REQUEST_BYTES = 2_048;
const MAX_RESPONSE_BYTES = 16 * 1_024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const UNAVAILABLE = "context sources could not be read right now";
/** A real refusal: the capability, the run or the person's access says no. Only this (and the capability's own refusals) is a 403. */
class ContextToolsRefusal extends Error { constructor() { super(REFUSED); this.name = "ContextToolsRefusal"; } }
/** The store or the search gave an answer that cannot be used. It is a fault on our side of the read, never a refusal: 503. */
class ContextToolsAnswerInvalid extends Error { constructor() { super(UNAVAILABLE); this.name = "ContextToolsAnswerInvalid"; } }
const fail = (): never => { throw new ContextToolsRefusal(); };
/** The capability's operation id when it reads as one (kept for the incident line of a read that failed). */
const operationIdOf = (claims: { operationId?: unknown }): string | undefined => (typeof claims.operationId === "string" && UUID.test(claims.operationId) ? claims.operationId : undefined);
const invalidAnswer = (): never => { throw new ContextToolsAnswerInvalid(); };
/**
 * The refusals an authorization step raises by its own code: the capability's (`CALLBACK_FORBIDDEN`, `STALE_FENCE`) and the access rule's (any 403 or 404 code: a person who may not, a task that is not theirs). Anything else that throws, an
 * AWS error or the 30-second budget (`AUTH_REQUIRED`, 401) included, is a read that failed.
 */
const REFUSAL_CODES: ReadonlySet<string> = new Set(["CALLBACK_FORBIDDEN", "STALE_FENCE"]);
const isRefusal = (error: unknown): boolean => error instanceof ContextToolsRefusal || (error instanceof AgentXError && (REFUSAL_CODES.has(error.code) || error.statusCode === 403 || error.statusCode === 404));
const answer = (value: unknown, statusCode = 200): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const refuse = (text = REFUSED) => answer({ status: "REFUSED", text }, 403);
// The worker reads any non-OK answer other than 401/403 as "run this stage without sources"; a 403 fails the stage. A read that failed must therefore never be a 403.
const unavailable = () => answer({ status: "UNAVAILABLE", text: UNAVAILABLE }, 503);
const SearchArguments = z.object({ query: z.string().trim().min(1).max(300), sources: z.array(z.literal("team-record")).max(1).optional() }).strict();
const Hit = z.object({ title: z.string().max(200), system: z.literal("team-record"), itemRef: z.string().max(200), snippet: z.string().max(280).optional() });

export interface CoreContextToolsPorts {
  capabilities: Pick<CallbackCapabilities, "verify">;
  isCoreWorkspace(workspaceId: string): Promise<boolean>;
  companyOfWorkspace(workspaceId: string): Promise<OrgId | undefined>;
  runtimeFor(companyId: OrgId): Promise<{ flow: TaskFlowDeps; teamSearch: TeamRecordSearch | undefined }>;
  /** Where a read that failed is written, with the incident ref a person would quote. */
  log?: (entry: Record<string, unknown>) => void;
}

/** All reads and search share the existing 30-second callback deadline. A late read cannot begin the next step. */
export async function handleCoreContextTools(request: BrokerRequest, ports: CoreContextToolsPorts): Promise<BrokerResponse | undefined> {
  const path = request.path.split("?")[0];
  if (path !== CONTEXT_TOOLS_PATH && path !== CONTEXT_TOOLS_CALL_PATH && path !== GATEWAY_MCP_PATH) return undefined;
  let operationId: string | undefined;
  try {
    return await withinTaskTokenDeadline(async (deadline) => {
      const token = path === GATEWAY_MCP_PATH ? /^Bearer ([A-Za-z0-9._~+/=-]{1,4096})$/u.exec(request.headers.authorization ?? "")?.[1] : request.headers["x-agentx-callback-capability"];
      if (typeof token !== "string" || token.length === 0 || token.length > 4096) return refuse();
      // Whatever a capability's check throws (a bad signature, a body that is not JSON) is its refusal, never a read that failed.
      const claims = (() => { try { return ports.capabilities.verify(token, "context-tools"); } catch { return fail(); } })();
      operationId = operationIdOf(claims);
      // Validate signed fields too: signing is not a substitute for a readable capability.
      if (!UUID.test(claims.workspaceId) || !UUID.test(claims.operationId) || !Number.isSafeInteger(claims.fence) || claims.fence < 1
        || !Number.isFinite(claims.expiresAt) || claims.expiresAt <= Math.floor(Date.now() / 1000)) return refuse();
      deadline.check();
      if ((path === CONTEXT_TOOLS_PATH ? request.method !== "GET" : request.method !== "POST") || (request.body?.length ?? 0) > MAX_REQUEST_BYTES
        || Buffer.byteLength(request.body ?? "") > MAX_REQUEST_BYTES) return refuse();
      if (!await ports.isCoreWorkspace(claims.workspaceId)) return undefined;
      deadline.check();
      const companyId = await ports.companyOfWorkspace(claims.workspaceId);
      deadline.check();
      if (!OrgIdSchema.safeParse(companyId).success) return refuse();
      const { flow, teamSearch } = await ports.runtimeFor(companyId!);
      deadline.check();
      if (flow.companyId !== companyId) return refuse();
      const location = await locateWorkspace({ store: flow.store, companyId }, claims.workspaceId);
      const workspace = fromDocument<WorkspaceRecord>(location?.workspace);
      deadline.check();
      if (location === undefined || workspace === undefined || workspace.id !== claims.workspaceId || workspace.companyId !== companyId
        || (workspace.orgId !== undefined && workspace.orgId !== companyId) || workspace.activeOperationId !== claims.operationId || workspace.fence !== claims.fence
        || !WorkspaceStatusSchema.safeParse(workspace.status).success || workspace.closedAt !== undefined || ["CLOSING", "CLOSED", "STOPPED"].includes(workspace.status)) return refuse();
      const operation = fromDocument<OperationRecord>(await flow.store.get(location.operationKey(claims.operationId)));
      deadline.check();
      if (operation === undefined || operation.id !== claims.operationId || operation.workspaceId !== claims.workspaceId || operation.companyId !== companyId
        || operation.fence !== claims.fence || !["ACCEPTED", "DISPATCHING", "RUNNING"].includes(operation.status) || !isContextSourceStage(operation.workflowMode)) return refuse();
      const pointer = fromDocument<TaskPointerRecord>(await flow.store.get(location.taskPointerKey()));
      deadline.check();
      if (pointer === undefined || typeof pointer.taskId !== "string" || !UUID.test(pointer.taskId)) return refuse();
      const task = await readTask(flow, pointer.taskId);
      deadline.check();
      if (task === undefined || task.taskId !== pointer.taskId || task.companyId !== companyId || task.workspaceId !== claims.workspaceId
        || typeof task.developerId !== "string" || task.developerId === "" || typeof task.project !== "string" || task.project !== workspace.projectName
        || task.stopRequest !== undefined || task.releasedAt !== undefined || task.closedAt !== undefined || task.workflow?.stage === "CLOSED" || task.workflow?.stage === "MERGED"
        || (task.workflow !== undefined && !WorkflowStageSchema.safeParse(task.workflow.stage).success)) return refuse();
      // The flow's deployed access rule re-reads the owner's live membership AND project grant on every request.
      const requireAuthority = async () => { if (!(await flow.access.checkStep(task)).allowed) fail(); deadline.check(); };
      await requireAuthority();
      const list = async (): Promise<ContextToolCatalog> => ({ sources: [], tools: [], searchTeamKnowledge: teamSearch !== undefined, unavailable: [], disabled: [] });
      const call = async (input: ContextToolCallRequest): Promise<ContextToolCallResponse> => {
        await requireAuthority();
        if (input.tool !== SEARCH_TEAM_KNOWLEDGE_TOOL) return { status: "REFUSED", text: NOT_YET };
        const args = SearchArguments.safeParse(input.arguments);
        if (!args.success || teamSearch === undefined) return fail();
        await requireAuthority();
        // None of the worker's fields choose a company, task or project. The per-company root supplied this search.
        const hits = await teamSearch.search({ orgId: companyId, projectId: task.project, asAgentForTask: task.taskId, query: args.data.query,
          ...(args.data.sources === undefined ? {} : { sources: args.data.sources }), limit: TEAM_SEARCH_LIMIT_MAX });
        deadline.check();
        if (!Array.isArray(hits) || hits.length > TEAM_SEARCH_LIMIT_MAX) return invalidAnswer();
        const checked = z.array(Hit).safeParse(hits);
        if (!checked.success) return invalidAnswer();
        if (checked.data.length === 0) return { status: "OK", text: "No results." };
        const text = checked.data.map((hit) => `- ${inertSentence(hit.title, 200)} (${hit.system}, ${inertSentence(hit.itemRef, 200)}): ${inertSentence(hit.snippet ?? "", 280)}`).join("\n");
        const framed = frameResult({ source: { label: "Team record" } as ContextSource, itemRef: "search", fetchedAt: (flow.now?.() ?? new Date()).toISOString(), text, maxBytes: 8 * 1024, standing: "outsider" });
        const response: ContextToolCallResponse = { status: "OK", text: framed.text, ...(framed.truncated ? { truncated: true } : {}) };
        deadline.check();
        return Buffer.byteLength(JSON.stringify(response)) <= MAX_RESPONSE_BYTES ? response : invalidAnswer();
      };
      if (path === GATEWAY_MCP_PATH) {
        const result = await answerMcp({ list, call }, request.body, randomUUID);
        return { statusCode: result.statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: result.body === undefined ? "" : JSON.stringify(result.body) };
      }
      if (path === CONTEXT_TOOLS_PATH) return answer(await list());
      // A request body that is not JSON is the caller's fault: refused, not a failed read.
      const parsed = ContextToolCallRequestSchema.safeParse((() => { try { return JSON.parse(request.body ?? "") as unknown; } catch { return undefined; } })());
      if (!parsed.success) return refuse();
      const result = await call(parsed.data);
      return answer(result, result.status === "REFUSED" ? 403 : 200);
    });
  } catch (error) {
    if (isRefusal(error)) return refuse();
    // A read that failed (the store, the search, the 30-second budget) is not a refusal: 503, logged with the ref that stage's stop shows (`stopRefOf(operationId)`, as for every planning or reading step), so INC-xxxx finds this line.
    logReadFailed(ports, { operationId, path, error });
    return unavailable();
  }
}

/** Names the failure by its class and, for an AWS SDK error, its HTTP status. Never its words: they may carry a record's text. */
function logReadFailed(ports: Pick<CoreContextToolsPorts, "log">, input: { operationId: string | undefined; path: string; error: unknown }): void {
  try {
    const failure = input.error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } } | null;
    const status = failure?.$metadata?.httpStatusCode;
    ports.log?.({ component: "broker", event: "context_tools.read_failed", route: input.path, ...(input.operationId === undefined ? {} : { operationId: input.operationId, incidentRef: stopRefOf(input.operationId) }),
      errorName: typeof failure?.name === "string" ? failure.name.slice(0, 80) : "unknown", ...(typeof status === "number" ? { upstreamStatus: status } : {}) });
  } catch { /* the log never decides the answer */ }
}
