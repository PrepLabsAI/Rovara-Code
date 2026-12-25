import { isPublicCompany } from "../core/public-compute.js";
import { workspaceKey } from "../core/task-flow/keys.js";
// The company's per-task budget lives in the model gateway's company settings and is read with a service token signed by the task key, which only the BROKER's role may use (PRICING PR 12, F2). The dispatcher holds
// no such right, so it ASKS the helper function (BrokerModelAccess, which runs as the broker's role) with one small event naming the company and the task. The helper requires the task to exist and to be the named
// company's (and the named project's), then reads the gateway for that task's project and answers with the figures.
//
// FAIL CLOSED: the dispatcher's readers THROW (fixed words) when the helper cannot be asked, does not answer in 15 seconds, answers anything but the exact shape, or says unknown. The cap logic already refuses a run
// whose project limit cannot be read (spend unknown); an unknown company budget is refused the same way, never read as "no company cap". A company that sets no cap is a clear answer (`null`) and is not a failure.
// (Before this, with no task key in the dispatcher, no company reader was built and the company's budget never lowered the dispatcher's cap.)
import { OrgIdSchema, type DocumentStore, type OrgId } from "@agentx/contracts";
import { z } from "zod";
import { askModelAccessHelper, logUnknown, type ModelAccessClient } from "./model-access-ask.js";
import { COMPANY_TASK_CAP_SOURCE } from "./model-check-refresh.js";
import { COMPANY_TASK_CAP_READ_FAILED, LAST_GOOD_FOR_MS, type CompanyTaskCapReader, type CompanyTaskFigures } from "../core-host/company-task-cap-read.js";
import { GatewayReadFailedError, isUnusableAnswer, lastGoodMemo } from "../core-host/gateway-read-retry.js";
import { readGatewayUrl } from "../core-host/gateway-model-access.js";
import { readTask } from "../core/task-flow/reads.js";

export { COMPANY_TASK_CAP_SOURCE };
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const Event = z.object({ source: z.literal(COMPANY_TASK_CAP_SOURCE), companyId: OrgIdSchema, taskId: z.string().regex(TASK_ID), project: z.string().min(1).max(200).optional() }).strict();
const KNOWN_FOR_MS = 30_000;
/** How long a last good answer that stood in for a failed refresh is kept as the task's answer: asked for again soon, not for another 30 seconds. */
const STALE_FOR_MS = 10_000;

/**
 * Why the company's budget is unknown (fixed words, never a message, a name or a figure of a company). `read_failed`: the gateway could not be asked or did not answer (a timeout, a dropped connection, a 5xx) or the store could not
 * be read: worth asking again. `unreadable`: the gateway answered and the answer is not usable: not asked again.
 */
export const COMPANY_TASK_CAP_UNKNOWN_REASONS = ["bad_event", "task_not_found", "company_mismatch", "project_mismatch", "no_reader", "read_failed", "unreadable"] as const;
export type CompanyTaskCapUnknownReason = (typeof COMPANY_TASK_CAP_UNKNOWN_REASONS)[number];
const micros = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** What the helper answers: the company's per-task cap and default task limit in micros (`null`: the company sets none), or that they cannot be had (and why). */
export type CompanyTaskCapAnswer = { state: "known"; publicFunding?: true; capMicros: number | null; defaultMicros: number | null } | { state: "unknown"; reason: CompanyTaskCapUnknownReason };
const Answer = z.union([
  z.object({ state: z.literal("known"), publicFunding: z.literal(true).optional(), capMicros: micros.nullable(), defaultMicros: micros.nullable() }).strict(),
  z.object({ state: z.literal("unknown"), reason: z.enum(COMPANY_TASK_CAP_UNKNOWN_REASONS) }).strict(),
]);

/** The company, task and (when the event says one) project an event names, or undefined when the event is anything else (including a malformed one). */
export function companyTaskCapEventOf(event: unknown): { companyId: OrgId; taskId: string; project?: string } | undefined {
  const parsed = Event.safeParse(event);
  if (!parsed.success) return undefined;
  const { companyId, taskId, project } = parsed.data;
  return { companyId, taskId, ...(project === undefined ? {} : { project }) };
}

/** What the helper needs to answer: the company's own store, and the STRICT gateway reader (undefined where the install has no gateway or no task key: unknown). */
export interface CompanyTaskCapDeps {
  store: (companyId: OrgId) => Promise<Pick<DocumentStore, "get">>;
  figures: () => ((companyId: string, project: string) => Promise<CompanyTaskFigures>) | undefined;
}

const unknown = (reason: CompanyTaskCapUnknownReason): CompanyTaskCapAnswer => ({ state: "unknown", reason });

// Public machine starts can name the workspace, including a setup with no task.
// The marker and workspace are committed with the daily counter by the broker.
async function fundingSubject(store: Pick<DocumentStore, "get">, asked: NonNullable<ReturnType<typeof companyTaskCapEventOf>>) {
  if (!isPublicCompany(asked.companyId) || !asked.taskId.startsWith("workspace:")) {
    return readTask({ store: store as DocumentStore }, asked.taskId);
  }
  const id = asked.taskId.slice("workspace:".length);
  if (!id) return undefined;
  const workspace = await store.get(workspaceKey(asked.companyId, id));
  if (workspace?.["id"] !== id || workspace["orgId"] !== asked.companyId) return undefined;
  if (workspace["publicStart"] !== "task" && workspace["publicStart"] !== "setup") return undefined;
  if (typeof workspace["activeOperationId"] !== "string" || !workspace["activeOperationId"]) return undefined;
  return { taskId: asked.taskId, companyId: workspace["companyId"], project: workspace["projectName"] };
}

async function fundingAnswer(deps: CompanyTaskCapDeps, companyId: string, project: string): Promise<CompanyTaskCapAnswer> {
  const read = deps.figures();
  if (read === undefined) return unknown("no_reader");
  let figures: CompanyTaskFigures;
  try { figures = await read(companyId, project); } catch (error) { return unknown(isUnusableAnswer(error) ? "unreadable" : "read_failed"); }
  if (isPublicCompany(companyId) !== (figures.publicFunding === true)) return unknown("unreadable");
  return { state: "known", ...(figures.publicFunding ? { publicFunding: true } : {}), capMicros: figures.capMicros ?? null, defaultMicros: figures.defaultMicros ?? null };
}

/**
 * The helper's side. The task must exist in the company's own store, belong to the company the event names, and (when the event names a project) run in that project; anything else is refused as unknown without reading
 * the gateway. The figures are then the gateway's for the TASK's own project. Never throws: a read that fails is unknown.
 */
export async function answerCompanyTaskCap(event: unknown, deps: CompanyTaskCapDeps): Promise<CompanyTaskCapAnswer> {
  const asked = companyTaskCapEventOf(event);
  if (asked === undefined) return unknown("bad_event");
  try {
    const store = await deps.store(asked.companyId);
    const task = await fundingSubject(store, asked);
    if (task === undefined || task.taskId !== asked.taskId) return unknown("task_not_found");
    if (task.companyId !== asked.companyId) return unknown("company_mismatch");
    if (typeof task.project !== "string" || task.project === "" || (asked.project !== undefined && asked.project !== task.project)) return unknown("project_mismatch");
    return await fundingAnswer(deps, asked.companyId, task.project);
  } catch {
    return unknown("read_failed");
  }
}

/** Whether a failed ask says the helper or the gateway could not answer NOW (worth asking again, and the last good answer may stand in), rather than that the answer is unusable or the question refused. */
const transientFailure = (stage: string, reason: string): boolean => (stage === "invoke" && (reason === "timeout" || reason === "invoke_failed")) || (stage === "broker" && reason === "read_failed");

/**
 * The dispatcher's side: the company's budget readers (cap, default) over the helper, or undefined where the install has no model gateway at all (there is no company budget to read, as before). Both readers share one ask,
 * remembered for 30 seconds when known (an unknown answer is never remembered). They THROW (fixed words) on anything but a clear answer, and each failure writes one fixed-words line
 * (`dispatch.company_task_cap_unknown`: the company, the task, the stage and the reason; nothing else). A call with no task id is unknown: the helper checks the task, so it must be named.
 *
 * A read that FAILED (the helper or the gateway could not answer in time: `transientFailure`) throws a `GatewayReadFailedError`, which the run-start gate asks again for when the run is redelivered; any other failure (the
 * task or company is not as named, the answer is not usable) throws a plain error and stops at once. When a refresh FAILS that way, the last answer that was really read for the same company and project (kept for
 * `LAST_GOOD_FOR_MS`) stands in for it; an answer that says the figure changed always wins. That is safe because the gateway enforces its own per-task cap on every model call whatever this reader says: a figure that moved
 * in the last minutes can only leave a SHOWN limit stale for a moment, never let a task spend past the gateway's cap.
 */
export function companyTaskReadersFromBroker(env: NodeJS.ProcessEnv, clientConfiguration: { region?: string }, log: (entry: Record<string, unknown>) => void, options: { client?: ModelAccessClient; now?: () => number } = {}): { cap: CompanyTaskCapReader; default: CompanyTaskCapReader } | undefined {
  if (readGatewayUrl(env) === undefined) return undefined;
  const holder = { current: options.client };
  const now = options.now ?? Date.now;
  type Figures = { capMicros: number | null; defaultMicros: number | null };
  const remembered = new Map<string, { value: Figures; until: number }>();
  const lastGood = lastGoodMemo<Figures>(now, LAST_GOOD_FOR_MS);
  const figures = async (companyId: string, project: string, taskId: string | undefined): Promise<Figures> => {
    const fail = (stage: string, reason: string): never => {
      logUnknown(log, { event: "dispatch.company_task_cap_unknown", companyId, ...(taskId === undefined ? {} : { taskId }), stage, reason });
      throw transientFailure(stage, reason) ? new GatewayReadFailedError(COMPANY_TASK_CAP_READ_FAILED) : new Error(COMPANY_TASK_CAP_READ_FAILED);
    };
    // A refresh that failed: the last answer really read for this company and project stands in when the failure is one of not getting an answer; anything else (or no such answer) is the failure.
    const refreshFailed = (stage: string, reason: string): Figures => {
      const held = !isPublicCompany(companyId) && transientFailure(stage, reason) ? lastGood.get(`${companyId}/${project}`) : undefined;
      if (held === undefined) return fail(stage, reason);
      logUnknown(log, { event: "dispatch.company_task_cap_last_good_used", companyId, taskId, stage, reason });
      // Kept for a few seconds as this task's answer, so the other readers of the same check (the hard cap, the cap, the default) do not each wait on the helper again: one check asks it once.
      remembered.set(key, { value: held, until: now() + STALE_FOR_MS });
      return held;
    };
    if (taskId === undefined) return fail("invoke", "no_task");
    const key = `${companyId}/${taskId}/${project}`;
    const known = isPublicCompany(companyId) ? undefined : remembered.get(key);
    if (known !== undefined && known.until > now()) return known.value;
    const asked = await askModelAccessHelper({ env, clientConfiguration, client: holder, payload: { source: COMPANY_TASK_CAP_SOURCE, companyId, taskId, project }, answerShape: Answer });
    if (!asked.ok) return refreshFailed(asked.stage, asked.reason);
    if (asked.answer.state === "unknown") return refreshFailed("broker", asked.answer.reason);
    const value = { capMicros: asked.answer.capMicros, defaultMicros: asked.answer.defaultMicros };
    if (isPublicCompany(companyId)) return asked.answer.publicFunding === true ? value : fail("broker", "unreadable");
    remembered.set(key, { value, until: now() + KNOWN_FOR_MS });
    lastGood.keep(`${companyId}/${project}`, value);
    if (remembered.size > 500) for (const [old, entry] of remembered) if (entry.until <= now()) remembered.delete(old);
    return value;
  };
  return { cap: async (companyId, project, taskId) => (await figures(companyId, project, taskId)).capMicros ?? undefined, default: async (companyId, project, taskId) => (await figures(companyId, project, taskId)).defaultMicros ?? undefined };
}
