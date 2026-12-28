// L4-EVCI (owner decision D7): the customer's OWN eval result on Rovara's pull request. One check of the customer's CI is named at setup as their eval (`CiEvidenceSettings.evalCheck`, confirmed
// by a maintainer: settings are the host's to store, as for the marked checks). When that check completes on the head, the pass keeps its result on the tracking item (`ciEval`, the marked-check entry shape, read
// with the same run facts and per-test report reader) and says it once as one line in the description, next to Rovara's own eval label: "Eval (reported by your CI): passed, <link>".
//
// ADVISORY ONLY. This is not a marked check: the pass never waits for it before a draft is taken out of draft, never starts a fix round or a question, never writes a comment, and never feeds the Rovara Check.
// Two verdicts, never one: Rovara's own eval word keeps its own rule; this line says what the customer's CI said and nothing else. No model reads anything here; the line is fixed words, numbers and a plain
// https address (the check's name, a test's name and a failure text are never printed).
import {
  MarkedCheckEntrySchema, evalCiLine,
  change, type ChangeRequestRef, type CheckRunner, type CiEvidenceSettings, type EvalCheck, type EvalCiResult, type HostScope, type MarkedCheck, type MergeTrackingItem, 
  type PipelineReportParser, type ReadBudget, type ChangeRequestStatus,
} from "@agentx/contracts";
import { bodyWithEvalLine, changeDescription, pushDescription, type DescriptionSink } from "../build-step/description-text.js";
import { withEvalCiLine } from "../proof/pull-request-body.js";
import type { PullRequestRecord } from "../build-step/records.js";
import { REPORT_TRIES_MAX, isPassLimit, observeMarked, reportsOn, withReports, type MarkedEntry } from "./tracking.js";
import { waitCapMs } from "./marked-checks.js";

/** The eval check as the marked-check machinery reads it: matched by name (and reporting app), never waited for as a long or paid run. */
const asMarked = (check: EvalCheck): MarkedCheck => ({ name: check.name, ...(check.source === undefined ? {} : { source: check.source }), calledAs: "your eval", longOrPaid: false });

/** The result a finished entry stands for; undefined while the check is still running (nothing is said until the CI answers). */
export function evalResultOf(entry: MarkedEntry | undefined): EvalCiResult | undefined {
  if (entry === undefined) return undefined;
  const url = entry.url === undefined ? {} : { url: entry.url };
  if (entry.state === "passed" || entry.state === "failed") return { outcome: entry.state, ...(entry.counts === undefined ? {} : { counts: entry.counts }), ...url };
  if (entry.state === "not_run") return { outcome: "not_run", ...(entry.reason === undefined ? {} : { reason: entry.reason }), ...(entry.afterMs === undefined ? {} : { afterMs: entry.afterMs }), ...url };
  return undefined;
}


export interface EvalDescriptionSink extends Omit<DescriptionSink, "beforeRequest"> { budget?: ReadBudget | undefined }

/**
 * Makes the pull request's description say `line` (or nothing, for undefined) under the verdict's "Proven" line. Only that one line of Rovara's own is touched (`withEvalCiLine`), also in a description a person edited: their words and the
 * rest of the block stay. It goes through the one way a description is changed (`description-text.ts`). Returns what happened; a host that refuses is the caller's to log. A pass limit is thrown.
 */
export async function writeEvalDescription(sink: EvalDescriptionSink, line: string | undefined): Promise<"written" | "same" | "no_block" | "not_open"> {
  const target: DescriptionSink = { ...sink, beforeRequest: () => sink.budget?.beforeRequest() };
  const record = await recordEvalLine(target, line);
  // OP-FIX-PROOFWORDS 1227: what the line is to be is recorded with the text, in the one conditional step (a line taken out too: "" is a line taken out on purpose), so a host that refuses stays owed, a rewrite of the description
  // keeps the line as the record says it, and a text a person edited is brought in step by whichever pass pushes (`description-text.ts` `ownLines`).
  const pushed = await pushDescription(target, { openOnly: true, ...(record === undefined ? { ownLine: (body: string) => bodyWithEvalLine(body, line) } : {}) });
  if (pushed === "written" || pushed === "not_open") return pushed;
  return record !== undefined && line !== undefined && withEvalCiLine(record.body, line).kind === "no_block" ? "no_block" : "same";
}

/** The line was not recorded (the store failed before anything was written): nothing is owed yet, so the caller must not take it as told. A failure after the record (the host refusing) is not this. */
export class EvalLineNotRecorded extends Error {
  constructor(options: { cause: unknown }) {
    super("the eval line could not be recorded", options);
    this.name = "EvalLineNotRecorded";
  }
}

/** The one conditional step that records what the line is to be (a line taken out too: "" is a line taken out on purpose). */
async function recordEvalLine(target: DescriptionSink, line: string | undefined): Promise<PullRequestRecord | undefined> {
  const said = line ?? "";
  try {
    return await changeDescription(target, (now) => {
      const body = bodyWithEvalLine(now.body, line);
      return body === now.body && now.evalCiLine === said ? undefined : { body, ops: [change.set("evalCiLine", said)] };
    });
  } catch (error) {
    throw isPassLimit(error) ? error : new EvalLineNotRecorded({ cause: error });
  }
}

export interface EvalCiPass {
  /** The fields the tracking item takes for the eval check. */
  fields: { ciEval: MarkedEntry; ciEvalSince?: string };
  recheckAt?: number;
  /** What the check said, once it has said it. */
  result: EvalCiResult | undefined;
}

/**
 * The eval check for one pass over one pull request. Reads the check's run once (facts and per-test report, as the marked checks do), keeps the entry on the item, and brings the description in step: the line is
 * written once, when the result has landed (and its per-test report has been read or given up on), and taken out again when the head or the run it spoke for is no longer the current one. A description that
 * cannot be written (the host says no) leaves the entry as told, so the pass does not ask again every time.
 */
export async function evalCiPass(input: {
  eval: EvalCheck;
  settings: CiEvidenceSettings;
  status: ChangeRequestStatus;
  prior: MergeTrackingItem | undefined;
  fields: Pick<MergeTrackingItem, "headByRovara" | "lastRovaraPushAt">;
  now: number;
  runner?: CheckRunner | undefined;
  ref: ChangeRequestRef;
  repository: { url: string };
  scope: HostScope;
  budget?: ReadBudget | undefined;
  reportParser?: PipelineReportParser | undefined;
  /** Writes the line (or takes it out). Absent: the entry is kept and the description is not touched. */
  describe?: ((line: string | undefined) => Promise<unknown>) | undefined;
  log?: ((event: string, fields: Record<string, unknown>) => void) | undefined;
}): Promise<EvalCiPass> {
  const head = input.status.headRevision;
  const marked = asMarked(input.eval);
  // The marked-check readers take the marked checks from the settings: this pass hands them the eval check alone, and no history (the wait is the settings' cap).
  const settings: CiEvidenceSettings = { ...input.settings, markedChecks: [marked] };
  const rovaraStart = input.fields.headByRovara && input.fields.lastRovaraPushAt !== undefined ? Date.parse(input.fields.lastRovaraPushAt) : undefined;
  const priorSince = input.prior?.headSha === head && input.prior.ciEvalSince !== undefined ? Date.parse(input.prior.ciEvalSince) : undefined;
  const ownSince = priorSince !== undefined && Number.isFinite(priorSince) && priorSince <= input.now ? priorSince : input.now;
  const waitStart = rovaraStart !== undefined && Number.isFinite(rovaraStart) ? rovaraStart : ownSince;
  const priorEntry = input.prior?.ciEval;
  const sameHead = input.prior?.headSha === head && priorEntry !== undefined;
  const shim = sameHead ? { headSha: head, ciMarked: [priorEntry] } : undefined;
  const observed = await observeMarked({
    settings, status: input.status, prior: shim, waitStart, now: input.now, history: () => [], runner: input.runner,
    target: { kind: "change-request", ref: input.ref }, scope: input.scope, budget: input.budget, log: input.log,
  });
  // No base commit: the eval line is the customer's own word, so no change proof is worked out from it.
  const withReported = await withReports({ settings, status: input.status, prior: shim, now: input.now, runner: input.runner, repository: input.repository, scope: input.scope, budget: input.budget, log: input.log, reportParser: input.reportParser }, observed.entries);
  const read = withReported.entries[0];
  const valid = read !== undefined && MarkedCheckEntrySchema.safeParse(read).success ? read
    : read === undefined ? undefined : ((): MarkedEntry | undefined => {
      const { attempt: _attempt, startedAt: _started, completedAt: _completed, url: _url, ...rest } = read;
      void _attempt; void _started; void _completed; void _url;
      return MarkedCheckEntrySchema.safeParse(rest).success ? rest : undefined;
    })();
  // `observeMarked` always answers one entry for the one check it is given; one that does not read leaves the check as waiting, never as an invented result.
  const waiting: MarkedEntry = { name: marked.name, ...(marked.source === undefined ? {} : { source: marked.source }), state: "waiting", until: new Date(input.now + waitCapMs(input.settings.waitCapMinutes)).toISOString(), expectedMs: waitCapMs(input.settings.waitCapMinutes) };
  const entry: MarkedEntry = valid ?? waiting;
  const recheck = [observed.recheckAt, withReported.recheckAt].filter((value): value is number => value !== undefined).sort((left, right) => left - right)[0];
  // A per-test report still to be read (or read again) holds the line a little: it is written once, with the counts when there are some.
  const reportPending = reportsOn({ settings, reportParser: input.reportParser, runner: input.runner }) && (entry.state === "passed" || entry.state === "failed") && entry.workflowRunId !== undefined
    && (entry.report === undefined || ((entry.report === "none" || entry.report === "unreadable") && (entry.reportTries ?? 0) < REPORT_TRIES_MAX));
  const result = evalResultOf(entry);
  // Only counts are kept: failed tests' names and texts are not needed for one line (and are not shown on the task view).
  const { failedTests: _failedTests, flaky: _flaky, proven: _proven, added: _added, ...counted } = entry;
  void _failedTests; void _flaky; void _proven; void _added;
  // Said once for the head, run, state and reason it speaks for. `observeMarked` keeps `announced` only for a passed or failed run, so a "not run" is remembered here (else it would be written on every pass).
  const already = sameHead && priorEntry !== undefined && priorEntry.announced === true && priorEntry.state === entry.state && priorEntry.runId === entry.runId && priorEntry.reason === entry.reason;
  const settled = result !== undefined && !reportPending;
  const stored = await tellEval(input, { settled, result, entry, already, prior: priorEntry, sameHead, waiting, counted });
  return {
    fields: { ciEval: stored, ...(rovaraStart === undefined || !Number.isFinite(rovaraStart) ? { ciEvalSince: new Date(ownSince).toISOString() } : {}) },
    ...(recheck === undefined ? {} : { recheckAt: recheck }),
    result: reportPending ? undefined : result,
  };
}

/**
 * Brings the description in step with the entry, and answers the entry to keep. In step means: nothing is owed to it, or the line is recorded (a host that refuses, once it is recorded, stays owed and is finished by the next pass that
 * brings the description in step). The line could not be recorded (a failure of the store): the entry is not marked told (`unrecordedEntry`).
 */
async function tellEval(input: Parameters<typeof tell>[0], now: {
  settled: boolean; result: EvalCiResult | undefined; entry: MarkedEntry; already: boolean; prior: MarkedEntry | undefined; sameHead: boolean; waiting: MarkedEntry; counted: MarkedEntry;
}): Promise<MarkedEntry> {
  let recorded = true;
  if (now.settled) {
    if (now.entry.announced !== true && !now.already && now.result !== undefined) recorded = await tell(input, evalCiLine(now.result));
  } else if (now.prior?.announced === true) {
    // What the description says was said for a head or a run that is no longer the current one (a push, a re-run in progress): it is taken out until the check answers again.
    recorded = await tell(input, undefined);
  }
  if (!recorded) return unrecordedEntry({ prior: now.prior, sameHead: now.sameHead, waiting: now.waiting, counted: now.counted });
  return now.settled ? { ...now.counted, announced: true as const } : now.counted;
}

/**
 * The entry kept when the line could not be recorded. A line the description still says (the prior entry was told) stays owed: the prior entry is kept as it is for the same head, so the next pass sees the same change and tries again; for another
 * head it is a waiting entry that holds `announced` (the next pass is not "settled" for it, so it takes the line out, or says the new one). Nothing told before: the new entry, not told, so the next pass tells it.
 */
function unrecordedEntry(input: { prior: MarkedEntry | undefined; sameHead: boolean; waiting: MarkedEntry; counted: MarkedEntry }): MarkedEntry {
  if (input.prior?.announced !== true) return input.counted;
  return input.sameHead ? input.prior : { ...input.waiting, announced: true };
}

/**
 * OP-FIX-PROOFWORDS 1227: the settings no longer name an eval check, but the item still holds the entry of one: the line the description said for it is taken out, once (the entry is not kept again, so the next pass has nothing to withdraw; a
 * host that refuses leaves the withdrawal recorded and owed, and the next pass that brings the description in step finishes it). Best effort, as every write of the line.
 */
export const withdrawEvalLine = (input: { describe?: ((line: string | undefined) => Promise<unknown>) | undefined; log?: ((event: string, fields: Record<string, unknown>) => void) | undefined }): Promise<boolean> => tell(input, undefined);

/**
 * The settings name no eval check (`named` false) but the item holds the entry of one: what the description said is taken out. The fields to keep on the item when that could not be done: the entry stays, so the next pass tries again.
 * Settings that did not parse (`unparsed`) are no word that the check was dropped: nothing is taken out and the entry stays.
 */
export async function droppedEvalOf(input: { prior: MergeTrackingItem | undefined; named: boolean; unparsed: boolean; describe?: ((line: string | undefined) => Promise<unknown>) | undefined; log?: ((event: string, fields: Record<string, unknown>) => void) | undefined }): Promise<Pick<MergeTrackingItem, "ciEval" | "ciEvalSince">> {
  const held = input.prior?.ciEval;
  if (input.named || held === undefined) return {};
  if (!input.unparsed && await withdrawEvalLine(input)) return {};
  return { ciEval: held, ...(input.prior?.ciEvalSince === undefined ? {} : { ciEvalSince: input.prior.ciEvalSince }) };
}

/**
 * One write of the description, best effort: a host that refuses is logged by error name and not asked again for this result; a pass limit goes on up. `false`: the line could not be recorded, so it is not told and the caller keeps what it
 * had, and asks again on the next pass.
 */
async function tell(input: { describe?: ((line: string | undefined) => Promise<unknown>) | undefined; log?: ((event: string, fields: Record<string, unknown>) => void) | undefined }, line: string | undefined): Promise<boolean> {
  if (input.describe === undefined) return true;
  try {
    await input.describe(line);
    return true;
  } catch (error) {
    if (isPassLimit(error)) throw error;
    const unrecorded = error instanceof EvalLineNotRecorded;
    const named = unrecorded ? error.cause : error;
    input.log?.(unrecorded ? "eval_ci.description_not_recorded" : "eval_ci.description_not_written", { error: named instanceof Error ? named.name : "unknown" });
    return !unrecorded;
  }
}
