import { TASK_CEILING_BOOTSTRAP_USD, VISION_REVIEW_STAGE, agentModelName, visionModelFor, type MutationCheckSetting, type TaskModelChange } from "@agentx/contracts";
import { mutationQuoteExtra } from "../core/cost/mutation-quote.js";
import { RATE_READ_FAILED, quoteOfRead, readStateOf, type PreviewRateQuote, type PreviewRateReader } from "./start-estimates-rate-read.js";
import type { StageIdentity } from "../core/cost/estimate-service.js";
import { createHash } from "node:crypto";
import { type DocumentStore, type OrgId, type InvocationModelRoute } from "@agentx/contracts";
import type { PreviewContext } from "../core/cost/start-estimates.js";
import { readDayLoad } from "../core/cost/holds.js";
import { companyDayKey } from "../core/cost/ledger.js";
import { modelSelectionPolicyKey } from "../core/model-selection/policy-store.js";
import { dispatcherStoredAgentModelChoice } from "./stored-agent-model-choice.js";
import type { HostedAdmissionSettings, ProjectTaskCap } from "./hosted-modules.js";
const av = <T>(value: T) => ({ state: "available" as const, value });
const un = { state: "unavailable", reason: "not_measured" } as const;
const unreadable = { state: "unavailable", reason: "unreadable" } as const;
/** A stage's identity from the gateway's rate quote of its model: the one place a quote becomes what an estimate prices (the start estimate and the price a pattern is shown at read it the same way). */
export const identityOfQuote = (quote: PreviewRateQuote): StageIdentity => ({ model: av(quote.model), source: av(quote.source), price: av(quote.ref), rates: quote.rates });
/** PCV: the picture check's own slot (`visionModelFor` of the code review's model), unpriced until the rate loop quotes it; the code review's model unread: unread too. */
function visionStageOf(review: StageIdentity | undefined): StageIdentity {
 const model = review?.model;
 const vision = model?.state === "available" ? visionModelFor(model.value).model as typeof model.value : undefined;
 return { model: vision === undefined ? unreadable : av(vision), source: un, price: { state: "unavailable", reason: "missing_price" } };
}
export async function hostedPreviewContext(input: { store: DocumentStore; companyId: OrgId; project: string; now: () => Date; rateQuote?: PreviewRateReader | undefined; /** Told, for each step whose model was read at the gateway, how the read came out (a failed read is not an unpriced model: the next-call bound fails closed on it); a step whose model choice threw is told "read_failed" too. */ onRateRead?: ((stage: string, state: "quoted" | "not_priced" | "read_failed") => void) | undefined; workflowVersion?: string; settings?: HostedAdmissionSettings | undefined; projectTaskCap?: ProjectTaskCap | undefined; defaultRoute: () => Promise<InvocationModelRoute | undefined>; /** A person's change of the models for the task this reads for (the next call is priced on the model the change names). */ modelChange?: TaskModelChange | undefined; /** The project's "test the tests" setting (the code settings' record): Auto or Always puts its extra builder turn into the quotes' "up to". A setting that cannot be read counts as Auto, the default. */ mutationCheck?: ((project: string) => Promise<MutationCheckSetting | undefined>) | undefined }): Promise<PreviewContext> {
 const { store, companyId, project, settings } = input;
 const stages: PreviewContext["stages"] = {};
 let policy: unknown = "unreadable";
 try { policy = await store.get(modelSelectionPolicyKey(companyId)) ?? null; } catch { /* Keep unavailable. */ }
 const chooser = dispatcherStoredAgentModelChoice({ store, companyId, now: () => input.now().getTime(), defaultRoute: input.defaultRoute, log: () => undefined });
 for (const stage of ["understand", "plan", "plan_check", "build", "code_review", "security_review", "pull_request"] as const) {
  let model: PreviewContext["stages"][string]["model"] = unreadable;
  try {
   const selected = await chooser.choose({ stage, ...(input.modelChange === undefined ? {} : { change: input.modelChange }) });
   if (selected.ok) model = av(selected.step.model);
  } catch { input.onRateRead?.(stage, "read_failed"); /* No model is invented after a failed read; a bound that depends on it is unknown. */ }
  stages[stage] = { model, source: un, price: { state: "unavailable", reason: "missing_price" } };
 }
 // PCV: the picture check's own slot, quoted with the steps so its calls are priced at its own model's rate.
 stages[VISION_REVIEW_STAGE] = visionStageOf(stages["code_review"]);
 let expiresAt: string | undefined;
 if (input.rateQuote !== undefined) {
  const reads = new Map<string, ReturnType<PreviewRateReader>>();
  await Promise.all(Object.entries(stages).map(async ([stage, choice]) => {
   const alias = choice.model.state === "available" ? agentModelName(choice.model.value) : undefined;
   if (alias === undefined) return;
   let pending = reads.get(alias);
   if (pending === undefined) { pending = input.rateQuote!(companyId, alias).catch(() => RATE_READ_FAILED);reads.set(alias, pending); }
   const read = await pending;
   input.onRateRead?.(stage, readStateOf(read));
   const quote = quoteOfRead(read);
   if (quote === undefined) return;
   stages[stage] = identityOfQuote(quote);
   if (expiresAt === undefined || Date.parse(quote.expiresAt) < Date.parse(expiresAt)) expiresAt = quote.expiresAt;
  }));
 }
 stages.designReview = { model: un, source: un, price: un }; stages.secondReview = { model: un, source: un, price: un }; stages.eval = { model: un, source: un, price: un };
 let ceiling: number | undefined, taskCeilingMicros: number | undefined;
 const limits: PreviewContext["limits"] = [];
 if (settings !== undefined) {
  let projectCap: number | undefined, projectReadable = true;
  try { projectCap = await input.projectTaskCap?.(companyId, project); if (projectCap !== undefined && (!Number.isSafeInteger(projectCap) || projectCap < 0)) projectReadable = false; } catch { projectReadable = false; }
  if (projectReadable) ({ ceiling, taskCeilingMicros } = ceilingsOf(settings, projectCap));
  // The staff emergency stop is the only daily limit: a quote lists it (and reads the day) only while an operator has it on; with it off there is no daily limit to show.
  if (settings.companyDayCapMicros > 0) limits.push(await engineDayLimit(store, companyId, settings.companyDayCapMicros, input.now()));
  limits.push({ scope: "engine_task", maximumMicros: av(settings.taskCapMicros), availableMicros: av(settings.taskCapMicros), heldMicros: av(0), resetAt: { state: "unavailable", reason: "not_applicable" } });
  if (!projectReadable || projectCap !== undefined) limits.push({ scope: "project_task", maximumMicros: !projectReadable ? unreadable : av(projectCap!), availableMicros: !projectReadable ? unreadable : av(projectCap!), heldMicros: av(0), resetAt: { state: "unavailable", reason: "not_applicable" } });
 }
 const mutation = await mutationQuoteExtra(input.mutationCheck, project);
 return { ...mutation, ...(input.workflowVersion === undefined ? {} : { workflowVersion: input.workflowVersion }), ...(expiresAt === undefined ? {} : { expiresAt }), policyRevision: createHash("sha256").update(JSON.stringify({ policy, settings: settings ?? null, stages, ...mutation })).digest("hex"), stages, limits, ...definedOnly({ taskCeilingMicros, initialHoldCeilingMicros: ceiling }) };
}

/**
 * The two figures a quote reads from the install's settings and a project's own per-task setting: the most a start may hold (the lowest of the task cap, the day's cap and the project's setting), and the task ceiling a task of this project
 * starts with (owner decision 2026-12-06): the project's setting (which folds in the company's default), else the bootstrap, never above the install's task cap.
 */
function ceilingsOf(settings: { taskCapMicros: number; companyDayCapMicros: number }, projectCap: number | undefined): { ceiling: number; taskCeilingMicros: number } {
  const day = settings.companyDayCapMicros > 0 ? settings.companyDayCapMicros : Number.MAX_SAFE_INTEGER;
  return { ceiling: Math.min(settings.taskCapMicros, day, projectCap ?? settings.taskCapMicros), taskCeilingMicros: Math.min(settings.taskCapMicros, projectCap ?? TASK_CEILING_BOOTSTRAP_USD * 1_000_000) };
}

const definedOnly = <T extends object>(fields: T): { [K in keyof T]?: Exclude<T[K], undefined> } => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };

/** The emergency stop's day, as a quote lists it: what is left of its amount, what open holds keep, and when the UTC day ends. A day that cannot be read is listed as unreadable, never as room. */
async function engineDayLimit(store: DocumentStore, companyId: OrgId, capMicros: number, at: Date): Promise<PreviewContext["limits"][number]> {
  const day = at.toISOString().slice(0, 10);
  let room: number | undefined, held: number | undefined;
  try {
    const load = await readDayLoad(store, companyId, day);
    const row = await store.get(companyDayKey(companyId, day));
    if (load !== "unknown") room = Math.max(0, capMicros - load);
    const raw = row?.["reservedMicros"];
    if (row === undefined) held = 0;
    else if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 && load !== "unknown" && raw <= load) held = raw;
  } catch { /* Keep unavailable. */ }
  return { scope: "engine_day", maximumMicros: av(capMicros), availableMicros: room === undefined ? unreadable : av(room), heldMicros: held === undefined ? unreadable : av(held), resetAt: av(new Date(Date.parse(day + "T00:00:00.000Z") + 86_400_000).toISOString()) };
}

