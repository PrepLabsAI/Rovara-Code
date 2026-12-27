// Owner 2026-12-27 (rule A): where a whole wait passed after the push and nothing reported on a pull request (`ciNoneReason: "nothing_ran"`), its description says so in one line under the "Proven" line. The merge pass that reads the CI writes
// it and takes it out when that is no longer true (a check reported, or a new head is being waited for). What the description is to say is recorded on the pull request's record BEFORE the host is asked, and stays owed until the host is
// known to say it, so an untrue line is never left behind by a refused or half-recorded write; a pass with nothing owed asks the host nothing.
import { change, when, type ChangeRequestRef, type CodeHost, type DocumentStore, type HostScope, type OrgId, type ReadBudget } from "@agentx/contracts";
import { pullRequestRecordKey, pullRequestRecordOf, type PullRequestRecord } from "../build-step/records.js";
import { isPassLimit } from "../ci-evidence/tracking.js";
import { withNoCiRanLine } from "../proof/pull-request-body.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";

/** The wait after a failed try: one minute, doubled for each failure in a row, at most an hour. It never stops trying: an untrue line must not stay. */
export const NO_CI_LINE_RETRY_MS = 60_000;
export const NO_CI_LINE_RETRY_MAX_MS = 60 * 60_000;

export interface NoCiLineSink {
  host: Pick<CodeHost, "getChangeRequest" | "updateChangeRequest">;
  store: DocumentStore;
  companyId: OrgId;
  workspaceId: string;
  repositoryId: string;
  number: number;
  ref: ChangeRequestRef;
  scope: HostScope;
  budget?: ReadBudget | undefined;
  now: () => number;
  log?: ((event: string, fields: Record<string, unknown>) => void) | undefined;
}

const bodyWith = (body: string, said: boolean): string => {
  const next = withNoCiRanLine(body, said);
  return next.kind === "changed" ? next.body : body;
};

/** Whether the record already says the host's text follows `said`. A rewrite of the description that started before the line changed shows in the record's own text, so that is read too (not where a person edited the host's). */
const inStep = (record: PullRequestRecord, said: boolean): boolean =>
  (record.noCiLine === true) === said && record.noCiLineOwed !== true && (record.noCiLineApart === true || record.noCiLine === undefined || bodyWith(record.body, said) === record.body);

/**
 * Brings the description in step with `said` (nothing ran on this pull request). Only that one line is touched, also in a description a person edited: their words stay. Best effort: a host that refuses is logged by error name and asked
 * again after a growing wait; a pass limit or a host's rate limit is thrown, and the next pass does it.
 */
export async function syncNoCiLine(sink: NoCiLineSink, said: boolean): Promise<"settled" | "waiting" | "written" | "failed"> {
  const deps = { store: sink.store, companyId: sink.companyId };
  const read = () => pullRequestRecordOf(deps, sink.workspaceId, sink.repositoryId, sink.number);
  const record = await read();
  if (record === undefined || inStep(record, said)) return "settled";
  const turned = (record.noCiLine === true) !== said;
  if (!turned && record.noCiLineRetryAt !== undefined && Date.parse(record.noCiLineRetryAt) > sink.now()) return "waiting";
  const key = pullRequestRecordKey((await workspaceKeys(deps, sink.workspaceId)).workspaceKey, sink.repositoryId, sink.number);
  const tries = turned ? 0 : record.noCiLineTries ?? 0;
  try {
    if (turned || record.noCiLineOwed !== true) await sink.store.update({ key, ops: [change.set("noCiLine", said), change.set("noCiLineOwed", true), change.remove("noCiLineTries"), change.remove("noCiLineRetryAt")], condition: when.present() });
    return await bringInStep(sink, { key, said, record, read });
  } catch (error) {
    if (isPassLimit(error)) throw error;
    sink.log?.("merge_tracking.no_ci_line_not_written", { number: sink.number, tries: tries + 1, error: error instanceof Error ? error.name : "unknown" });
    const retryAt = sink.now() + Math.min(NO_CI_LINE_RETRY_MAX_MS, NO_CI_LINE_RETRY_MS * 2 ** Math.min(tries, 10));
    await sink.store.update({ key, ops: [change.set("noCiLineTries", tries + 1), change.set("noCiLineRetryAt", new Date(retryAt).toISOString())], condition: when.present() }).catch(() => undefined);
    return "failed";
  }
}

interface LineStep { key: ReturnType<typeof pullRequestRecordKey>; said: boolean; record: PullRequestRecord; read: () => Promise<PullRequestRecord | undefined> }

async function bringInStep(sink: NoCiLineSink, step: LineStep): Promise<"settled" | "written" | "failed"> {
  const { said, record } = step;
  const hostBody = async (): Promise<string | undefined> => {
    sink.budget?.beforeRequest();
    const now = await sink.host.getChangeRequest(sink.ref, sink.scope);
    return now.state === "open" ? now.body ?? "" : undefined;
  };
  const before = await hostBody();
  // Ended: its text is left as it was.
  if (before === undefined) return "settled";
  const next = bodyWith(before, said);
  // The host has the text Rovara last wrote, with or without this line (a write whose outcome was not recorded): the record follows it, so the next rewrite does not take Rovara's own line for a person's edit.
  const ours = bodyWith(before, false) === bodyWith(record.body, false);
  if (next !== before) {
    // Read again right before the write, as every rewrite of the description does: another writer's newer text is never put back to an older one.
    if (await hostBody() !== before) return "failed";
    sink.budget?.beforeRequest();
    await sink.host.updateChangeRequest(sink.ref, { body: next }, sink.scope);
  }
  if (await recordInStep(sink, step, ours ? { from: record.body, to: next } : undefined)) return next === before ? "settled" : "written";
  if (ours) await restoreNewer(sink, step);
  return "failed";
}

/** Records that the host follows the line, only while the record's own text is still the one this step read. */
async function recordInStep(sink: NoCiLineSink, { key, record }: LineStep, body: { from: string; to: string } | undefined): Promise<boolean> {
  const ops = [change.remove("noCiLineOwed"), change.remove("noCiLineTries"), change.remove("noCiLineRetryAt"), change.set("noCiLineApart", body === undefined)];
  const text = body === undefined || body.to === body.from ? [] : [change.set("body", body.to), change.set("updatedAt", new Date(sink.now()).toISOString())];
  return (await sink.store.update({ key, ops: [...ops, ...text], condition: when.eq("body", record.body) })).applied;
}

/** Another writer recorded a newer text while this step wrote: the host may hold the older one now, so the newer is put back (with the line as it is to be). The line stays owed, and the next pass confirms it. */
async function restoreNewer(sink: NoCiLineSink, { key, said, record, read }: LineStep): Promise<void> {
  const newer = await read();
  if (newer === undefined || newer.body === record.body) return;
  const body = bodyWith(newer.body, said);
  sink.budget?.beforeRequest();
  await sink.host.updateChangeRequest(sink.ref, { body }, sink.scope);
  await sink.store.update({ key, ops: [change.set("body", body), change.set("updatedAt", new Date(sink.now()).toISOString())], condition: when.eq("body", newer.body) });
}
