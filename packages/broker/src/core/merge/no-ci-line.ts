// Owner 2026-12-27 (rule A): where a whole wait passed after the push and nothing reported on a pull request (`ciNoneReason: "nothing_ran"`), its description says so in one line under the "Proven" line. The merge pass that reads the CI writes
// it once and takes it out when that is no longer true (a check reported, or a new head is being waited for). What the description says is remembered on the pull request's record, so a pass with nothing to change asks the host nothing.
import { change, when, type ChangeRequestRef, type CodeHost, type DocumentStore, type HostScope, type OrgId, type ReadBudget } from "@agentx/contracts";
import { pullRequestRecordKey, pullRequestRecordOf } from "../build-step/records.js";
import { isPassLimit } from "../ci-evidence/tracking.js";
import { withNoCiRanLine } from "../proof/pull-request-body.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";

/** The most times a host that refuses the write is asked for one change of the line. */
export const NO_CI_LINE_TRIES_MAX = 5;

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

/**
 * Brings the description in step with `said` (nothing ran on this pull request). Only that one line is touched, also in a description a person edited: their words stay. Best effort: a host that refuses is logged by error name and asked
 * again on a later pass, at most `NO_CI_LINE_TRIES_MAX` times; a pass limit is thrown, and the next pass does it.
 */
export async function syncNoCiLine(sink: NoCiLineSink, said: boolean): Promise<"settled" | "written" | "failed"> {
  const deps = { store: sink.store, companyId: sink.companyId };
  const record = await pullRequestRecordOf(deps, sink.workspaceId, sink.repositoryId, sink.number);
  const tries = record?.noCiLineTries ?? 0;
  if (record === undefined || (record.noCiLine === true) === said || tries >= NO_CI_LINE_TRIES_MAX) return "settled";
  const key = pullRequestRecordKey((await workspaceKeys(deps, sink.workspaceId)).workspaceKey, sink.repositoryId, sink.number);
  try {
    sink.budget?.beforeRequest();
    const now = await sink.host.getChangeRequest(sink.ref, sink.scope);
    if (now.state !== "open") return "settled";
    const next = withNoCiRanLine(now.body, said);
    if (next.kind === "changed") {
      sink.budget?.beforeRequest();
      await sink.host.updateChangeRequest(sink.ref, { body: next.body }, sink.scope);
      // A description nobody edited is kept in step in the record too, so the next rewrite does not take the line for a person's edit.
      if (now.body === record.body) await sink.store.update({ key, ops: [change.set("body", next.body), change.set("updatedAt", new Date(sink.now()).toISOString())], condition: when.eq("body", record.body) });
    }
    await sink.store.update({ key, ops: [change.set("noCiLine", said), change.remove("noCiLineTries")], condition: when.present() });
    return next.kind === "changed" ? "written" : "settled";
  } catch (error) {
    if (isPassLimit(error)) throw error;
    sink.log?.("merge_tracking.no_ci_line_not_written", { number: sink.number, error: error instanceof Error ? error.name : "unknown" });
    await sink.store.update({ key, ops: [change.set("noCiLineTries", tries + 1)], condition: when.present() }).catch(() => undefined);
    return "failed";
  }
}
