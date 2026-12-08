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
import { COMPANY_TASK_CAP_READ_FAILED, type CompanyTaskCapReader, type CompanyTaskFigures } from "../core-host/company-task-cap-read.js";
import { readGatewayUrl } from "../core-host/gateway-model-access.js";
import { readTask } from "../core/task-flow/reads.js";

export { COMPANY_TASK_CAP_SOURCE };
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const Event = z.object({ source: z.literal(COMPANY_TASK_CAP_SOURCE), companyId: OrgIdSchema, taskId: z.string().regex(TASK_ID), project: z.string().min(1).max(200).optional() }).strict();
const KNOWN_FOR_MS = 30_000;

/** Why the company's budget is unknown (fixed words, never a message, a name or a figure of a company). */
export const COMPANY_TASK_CAP_UNKNOWN_REASONS = ["bad_event", "task_not_found", "company_mismatch", "project_mismatch", "no_reader", "read_failed"] as const;
export type CompanyTaskCapUnknownReason = (typeof COMPANY_TASK_CAP_UNKNOWN_REASONS)[number];
const micros = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** What the helper answers: the company's per-task cap and default task limit in micros (`null`: the company sets none), or that they cannot be had (and why). */
export type CompanyTaskCapAnswer = { state: "known"; capMicros: number | null; defaultMicros: number | null } | { state: "unknown"; reason: CompanyTaskCapUnknownReason };
const Answer = z.union([
  z.object({ state: z.literal("known"), capMicros: micros.nullable(), defaultMicros: micros.nullable() }).strict(),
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

/**
 * The helper's side. The task must exist in the company's own store, belong to the company the event names, and (when the event names a project) run in that project; anything else is refused as unknown without reading
 * the gateway. The figures are then the gateway's for the TASK's own project. Never throws: a read that fails is unknown.
 */
export async function answerCompanyTaskCap(event: unknown, deps: CompanyTaskCapDeps): Promise<CompanyTaskCapAnswer> {
  const asked = companyTaskCapEventOf(event);
  if (asked === undefined) return unknown("bad_event");
  try {
    const store = await deps.store(asked.companyId);
    const task = await readTask({ store: store as DocumentStore }, asked.taskId);
    if (task === undefined || task.taskId !== asked.taskId) return unknown("task_not_found");
    if (task.companyId !== asked.companyId) return unknown("company_mismatch");
    if (typeof task.project !== "string" || task.project === "" || (asked.project !== undefined && asked.project !== task.project)) return unknown("project_mismatch");
    const read = deps.figures();
    if (read === undefined) return unknown("no_reader");
    const figures = await read(asked.companyId, task.project);
    return { state: "known", capMicros: figures.capMicros ?? null, defaultMicros: figures.defaultMicros ?? null };
  } catch {
    return unknown("read_failed");
  }
}

/**
 * The dispatcher's side: the company's budget readers (cap, default) over the helper, or undefined where the install has no model gateway at all (there is no company budget to read, as before). Both readers share one ask,
 * remembered for 30 seconds when known (an unknown answer is never remembered). They THROW (fixed words) on anything but a clear answer, and each failure writes one fixed-words line
 * (`dispatch.company_task_cap_unknown`: the company, the stage and the reason; nothing else). A call with no task id is unknown: the helper checks the task, so it must be named.
 */
export function companyTaskReadersFromBroker(env: NodeJS.ProcessEnv, clientConfiguration: { region?: string }, log: (entry: Record<string, unknown>) => void, options: { client?: ModelAccessClient; now?: () => number } = {}): { cap: CompanyTaskCapReader; default: CompanyTaskCapReader } | undefined {
  if (readGatewayUrl(env) === undefined) return undefined;
  const holder = { current: options.client };
  const now = options.now ?? Date.now;
  const remembered = new Map<string, { value: { capMicros: number | null; defaultMicros: number | null }; until: number }>();
  const figures = async (companyId: string, project: string, taskId: string | undefined): Promise<{ capMicros: number | null; defaultMicros: number | null }> => {
    const fail = (stage: string, reason: string): never => {
      logUnknown(log, { event: "dispatch.company_task_cap_unknown", companyId, stage, reason });
      throw new Error(COMPANY_TASK_CAP_READ_FAILED);
    };
    if (taskId === undefined) return fail("invoke", "no_task");
    const key = `${companyId}/${taskId}/${project}`;
    const known = remembered.get(key);
    if (known !== undefined && known.until > now()) return known.value;
    const asked = await askModelAccessHelper({ env, clientConfiguration, client: holder, payload: { source: COMPANY_TASK_CAP_SOURCE, companyId, taskId, project }, answerShape: Answer });
    if (!asked.ok) return fail(asked.stage, asked.reason);
    if (asked.answer.state === "unknown") return fail("broker", asked.answer.reason);
    const value = { capMicros: asked.answer.capMicros, defaultMicros: asked.answer.defaultMicros };
    remembered.set(key, { value, until: now() + KNOWN_FOR_MS });
    if (remembered.size > 500) for (const [stale, entry] of remembered) if (entry.until <= now()) remembered.delete(stale);
    return value;
  };
  return { cap: async (companyId, project, taskId) => (await figures(companyId, project, taskId)).capMicros ?? undefined, default: async (companyId, project, taskId) => (await figures(companyId, project, taskId)).defaultMicros ?? undefined };
}
