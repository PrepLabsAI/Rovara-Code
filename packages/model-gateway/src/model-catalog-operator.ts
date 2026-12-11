// The operator's controls over the live model catalog. No server route calls these: a terminal and the operator's own AWS credentials do (scripts/model-gateway-catalog.ts), so a workload
// role can neither hide a model nor ask for a probe, and every action is audited with the caller's own AWS identity (STS), never a typed name, in the same transaction as the change.
//
// Runbook
//   list                         what each provider's catalog holds and each model's state (discovered, priced, tool_verified, offered, hidden, failed).
//   hide <source> <model> ...    takes the model off every company's list at once (within the serving tasks' 30 s refresh): the offered-models answer drops it and the agent route refuses new calls on it.
//                                A company that chose it keeps its saved choice and sees the usual "no longer offered" fallback note. `source` is rovara, openai, anthropic or openrouter.
//   unhide <source> <model> ...  shows it again (and, for a model the deploy's disabled list holds back, overrides that list: the deploy default is only the first word).
//   discover <source> ...        asks for a discovery now. It is free. The next run of the price job answers it; to answer it at once, start the same task by hand
//                                (`aws ecs run-task` with the stack's CatalogRunNow* outputs).
//   probe <source> <model> ...   asks for the model's tool-calling probe again (a few cents at most; counted in the day's probe spend). Answered by the same run.
//   retire <source> <model> --on YYYY-MM-DD [--replacement <model>] --page <https address>
//                                enters ONE dated retirement from the vendor's own page, for a provider whose list gives no date (OpenAI's and Anthropic's lists give none; Bedrock's and OpenRouter's do, and
//                                theirs wins). The date, the vendor's named replacement and the page are kept with the audit row. From 30 days before the date the companies that use the model are told
//                                (in the app and by the usual notices); from the date it is no longer offered and a call names the replacement. `retire-clear <source> <model>` takes an entry back.
//   rating remove <model> <job> ...  takes the model's rating for the job away (band none, source operator-removed): the model may no longer block in that job, and the offered list says so. `model` is its rating name (the canonical name,
//                                as the offered list's rating carries it), `job` is plan_check, code_review, security_review, build or quick. An operator can only REMOVE a rating: no command writes a band, and none writes "full" (only the gating test and real-task evidence do).
//   rating list                  every stored rating with its band, source and date.
// Every command needs a reason. hide, unhide, discover, probe, retire, retire-clear and rating remove each write one CATALOG#AUDIT row.
import { isCatalogSource, isHideSource, modelState, retirementDay, retirementOf, type CatalogModel, type CatalogSnapshot, type CatalogSource, type HideSource } from "./gateway-model-catalog.js";
import { overlayKey, validReason, OPERATOR_ARN, type CatalogOverlay, type DynamoCatalogOperatorStore } from "./model-catalog-store.js";
import { OFFERED_MODEL_NAME } from "./offered-models.js";
import { isRatingJob, validRatingName, type OperatorRatingRemover, type RatingJob } from "./model-rating-store.js";

export interface OperatorPorts {
  /** Resolved by STS with the SAME credentials as the table client. Never a command-line string. */
  identity(): Promise<string>;
  interactive: boolean;
  preview(value: unknown): void;
  confirm(exactPhrase: string): Promise<boolean>;
}
type Store = Pick<DynamoCatalogOperatorStore, "setHidden" | "request" | "overlay" | "setRetirement">;

async function acting(ports: OperatorPorts, what: string): Promise<string> {
  if (!ports.interactive) throw new Error(`operator ${what} requires a terminal`);
  const actor = await ports.identity();
  if (!OPERATOR_ARN.test(actor)) throw new Error(`operator ${what} refused`);
  return actor;
}

/** Hide (`hide` true) or show one model. True when applied; false when the operator did not confirm or the overlay moved (read it again). */
export async function runOperatorHide(input: { source: HideSource; name: string; hide: boolean; reason: string }, ports: OperatorPorts & { store: Store }): Promise<boolean> {
  const actor = await acting(ports, input.hide ? "hide" : "unhide");
  if (!isHideSource(input.source) || !OFFERED_MODEL_NAME.test(input.name) || !validReason(input.reason)) throw new Error("operator hide refused");
  const before = (await ports.store.overlay()).entries[overlayKey(input.source, input.name)];
  ports.preview({ ...input, actor, previous: before === undefined ? "no decision" : before.hidden ? "hidden" : "shown", changes: input.hide ? "Take this model off every company's list and refuse new calls on it." : "Offer this model again (it is offered only if it is otherwise offered)." });
  if (!await ports.confirm(`${input.hide ? "HIDE" : "UNHIDE"} ${input.source} ${input.name}`)) return false;
  return ports.store.setHidden({ source: input.source, name: input.name, hidden: input.hide, reason: input.reason, actor });
}

/** Ask for a discovery (no `name`) or one model's probe (`name`) at the next catalog run. Returns the request's id, or undefined when not confirmed. */
export async function runOperatorRequest(input: { kind: "discover" | "probe"; source: CatalogSource; name?: string; reason: string }, ports: OperatorPorts & { store: Store }): Promise<string | undefined> {
  const actor = await acting(ports, input.kind);
  if (!isCatalogSource(input.source) || !validReason(input.reason) || (input.kind === "probe") !== (input.name !== undefined)) throw new Error("operator request refused");
  ports.preview({ ...input, actor, changes: input.kind === "probe" ? "Probe this model again at the next catalog run (a few cents at most, counted in the day's probe spend)." : "Read this provider's model list at the next catalog run (free)." });
  if (!await ports.confirm(`${input.kind.toUpperCase()} ${input.source}${input.name === undefined ? "" : ` ${input.name}`}`)) return undefined;
  return ports.store.request({ kind: input.kind, source: input.source, ...(input.name === undefined ? {} : { name: input.name }), reason: input.reason, actor });
}

const VENDOR_PAGE = /^https:\/\/[A-Za-z0-9.-]{1,200}\/[\u0021-\u007e]{0,300}$/u;
const DAY_TEXT = /^(\d{4})-(\d{2})-(\d{2})$/u;
/** The first moment of a `YYYY-MM-DD` day (UTC), or undefined for anything that is not a real day between 2020 and 2100. */
export function retirementDayMs(text: string): number | undefined {
  const m = DAY_TEXT.exec(text);
  if (m === null) return undefined;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(ms).toISOString().slice(0, 10) === text && ms >= Date.UTC(2020, 0, 1) && ms < Date.UTC(2100, 0, 1) ? ms : undefined;
}

/** Enter (or, with `clear`, take back) one model's dated retirement from the vendor's page. True when applied; false when the operator did not confirm. Throws on a refused input. */
export async function runOperatorRetire(input: { source: CatalogSource; name: string; on?: string; replacement?: string; page?: string; clear?: boolean; reason: string }, ports: OperatorPorts & { store: Store }): Promise<boolean> {
  const actor = await acting(ports, input.clear === true ? "retire-clear" : "retire");
  const on = input.on === undefined ? undefined : retirementDayMs(input.on);
  const bad = !isCatalogSource(input.source) || !OFFERED_MODEL_NAME.test(input.name) || !validReason(input.reason)
    || (input.replacement !== undefined && !OFFERED_MODEL_NAME.test(input.replacement))
    || (input.clear !== true && (on === undefined || input.page === undefined || !VENDOR_PAGE.test(input.page)));
  if (bad) throw new Error("operator retire refused");
  ports.preview({ ...input, actor, changes: input.clear === true ? "Take back the dated retirement entered for this model." : `Record that the vendor ends this model on ${input.on!}. From 30 days before, the companies that use it are told; from that day it is no longer offered.` });
  if (!await ports.confirm(`${input.clear === true ? "RETIRE-CLEAR" : "RETIRE"} ${input.source} ${input.name}`)) return false;
  await ports.store.setRetirement({ source: input.source, name: input.name, ...(on === undefined ? {} : { on }), ...(input.replacement === undefined ? {} : { replacement: input.replacement }), ...(input.page === undefined ? {} : { page: input.page }), ...(input.clear === true ? { clear: true } : {}), reason: input.reason, actor });
  return true;
}

export interface CatalogRow { source: CatalogSource; name: string; id: string; state: string; origin: string; retiring?: true; retiresOn?: string; retirementFrom?: string; priceInputUsdPerMillion?: number; priceOutputUsdPerMillion?: number; probe?: string; reasoning?: string; /** Bedrock says this account cannot call the model: `no_access` or `no_quota`. */ access?: string }
const priceColumns = (m: CatalogModel): Pick<CatalogRow, "priceInputUsdPerMillion" | "priceOutputUsdPerMillion"> =>
  (m.price === undefined ? {} : { priceInputUsdPerMillion: m.price.inputMicrosPerMTok / 1_000_000, priceOutputUsdPerMillion: m.price.outputMicrosPerMTok / 1_000_000 });
const probeColumns = (m: CatalogModel): Pick<CatalogRow, "probe" | "reasoning"> =>
  (m.probe === undefined ? {} : { probe: m.probe.passed ? "passed" : `failed: ${m.probe.reason ?? "unknown"}`, reasoning: m.probe.reasoning });

const retiringColumns = (m: CatalogModel): Pick<CatalogRow, "retiring" | "retiresOn" | "retirementFrom"> => {
  const r = retirementOf(m);
  return r === undefined ? {} : { retiring: true as const, ...(r.on === undefined ? {} : { retiresOn: retirementDay(r.on) }), retirementFrom: r.source };
};
/** The operator's list: every model of every catalog with its state, hidden decisions applied. */
export function describeCatalog(snapshots: readonly CatalogSnapshot[], overlay: CatalogOverlay, now?: number): CatalogRow[] {
  return snapshots.flatMap((snapshot) => snapshot.models.map((m): CatalogRow => ({
    source: snapshot.source, name: m.name, id: m.id, state: modelState(m, overlay.entries[overlayKey(snapshot.source, m.name)]?.hidden, now, snapshot.source), origin: m.origin,
    ...retiringColumns(m), ...priceColumns(m), ...probeColumns(m), ...(m.access === undefined ? {} : { access: m.access.state }),
  })));
}

/** Take one model's rating for one job away. True when applied; false when the operator did not confirm or the rating moved (read it again). There is no way to give a rating a band here. */
export async function runOperatorRatingRemove(input: { model: string; job: RatingJob; reason: string }, ports: OperatorPorts & { ratings: Pick<OperatorRatingRemover, "removeRating" | "get"> }): Promise<boolean> {
  const actor = await acting(ports, "rating remove");
  if (!validRatingName(input.model) || !isRatingJob(input.job) || !validReason(input.reason)) throw new Error("operator rating remove refused");
  const before = (await ports.ratings.get(input.model))?.jobs[input.job];
  ports.preview({ ...input, actor, previous: before === undefined ? "no stored rating (the stop-gap seed, if it has a row, stands until this is written)" : `${before.band} (${before.source}, ${before.at})`, changes: "Rate this model none for this job: it may no longer block in it. Only the gating test or real-task evidence can raise it again." });
  if (!await ports.confirm(`REMOVE RATING ${input.model} ${input.job}`)) return false;
  return ports.ratings.removeRating({ model: input.model, job: input.job, reason: input.reason, actor });
}
