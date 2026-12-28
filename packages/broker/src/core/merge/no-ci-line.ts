// Owner 2026-12-27 (rule A): where a whole wait passed after the push and nothing reported on a pull request (`ciNoneReason: "nothing_ran"`), its description says so in one line under the "Proven" line. The merge pass that reads the CI writes
// it and takes it out when that is no longer true (a check reported, or a new head is being waited for). It goes through the one way a description is changed (`description-text.ts`): the record says first what the text is to be, and the
// text stays owed until the host is seen to hold it. So this pass is also the one that finishes any text of Rovara's another writer left owed; a pass with nothing owed asks the host nothing.
import { change, when, type ReadBudget } from "@agentx/contracts";
import { bodyWithNoCiLine, changeDescription, descriptionKeyOf, descriptionRecordOf, pushDescription, recentlyPushed, type DescriptionSink } from "../build-step/description-text.js";
import type { PullRequestRecord } from "../build-step/records.js";
import { isPassLimit } from "../ci-evidence/tracking.js";

/** The wait after a failed try: one minute, doubled for each failure in a row, at most an hour. It never stops trying: an untrue line must not stay. */
export const NO_CI_LINE_RETRY_MS = 60_000;
export const NO_CI_LINE_RETRY_MAX_MS = 60 * 60_000;

export interface NoCiLineSink extends Omit<DescriptionSink, "beforeRequest"> {
  budget?: ReadBudget | undefined;
  log?: ((event: string, fields: Record<string, unknown>) => void) | undefined;
}

/** Whether the record says what it is to say of the line (a rewrite made from an older reading of it is found here). */
const recordSays = (record: PullRequestRecord, said: boolean): boolean => (record.noCiLine === true) === said && (record.noCiLine === undefined || bodyWithNoCiLine(record.body, said) === record.body);

/** Whether the owed text is left for a later pass: the host refused and its wait is not over, or a write just made may not be the last to land. */
const waits = (record: PullRequestRecord, now: number): boolean => (record.textRetryAt === undefined ? recentlyPushed(record, now) : Date.parse(record.textRetryAt) > now);

/**
 * Brings the description in step with `said` (nothing ran on this pull request), and with any text still owed. In a description a person edited only this one line is touched: their words stay. Best effort: a host that refuses is logged by
 * error name and asked again after a growing wait; a pass limit or a host's rate limit is thrown, and the next pass does it.
 */
export async function syncNoCiLine(sink: NoCiLineSink, said: boolean): Promise<"settled" | "waiting" | "written" | "failed"> {
  const target: DescriptionSink = { ...sink, beforeRequest: () => sink.budget?.beforeRequest() };
  const before = await descriptionRecordOf(sink);
  if (before === undefined) return "settled";
  const inStep = recordSays(before, said);
  if (inStep && before.textOwedAt === undefined) return "settled";
  if (inStep && waits(before, sink.now())) return "waiting";
  const tries = inStep ? before.textTries ?? 0 : 0;
  try {
    if (!inStep) await changeDescription(target, (record) => ({ body: bodyWithNoCiLine(record.body, said), ops: [change.set("noCiLine", said)] }));
    return await pushDescription(target, { openOnly: true }) === "written" ? "written" : "settled";
  } catch (error) {
    if (isPassLimit(error)) throw error;
    sink.log?.("merge_tracking.no_ci_line_not_written", { number: sink.number, tries: tries + 1, error: error instanceof Error ? error.name : "unknown" });
    const retryAt = new Date(sink.now() + Math.min(NO_CI_LINE_RETRY_MAX_MS, NO_CI_LINE_RETRY_MS * 2 ** Math.min(tries, 10))).toISOString();
    await sink.store.update({ key: await descriptionKeyOf(sink), ops: [change.set("textTries", tries + 1), change.set("textRetryAt", retryAt)], condition: when.present() }).catch(() => undefined);
    return "failed";
  }
}
