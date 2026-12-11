// A task that has waited on a person for days (core/stale-wait): the reminder, the notice that it closes tomorrow, or the last reminder of a task that was not closed. It goes through the one notifier's web sink, as a company telling
// (`tellPeople`), in the state the session stands in now, so it is drained, held for quiet hours, tried again and told through the same chats and email. The row names the note (`staleWait`), and the drain puts its words on the status
// line. Only a session that stands in a state somebody is asked to act on gets one: any other answers 0. The owner and co-owners are told (the followers too for a failure).
import type { AgentSessionRecord } from "@agentx/contracts";
import { attentionKindOf } from "../notifier/web-drain.js";
import { sessionPeople, type PeopleOf } from "../notifier/web-people.js";
import { webTeller } from "../notifier/web-sink.js";
import type { StaleWaitNote } from "../notify/stale-wait-words.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { log } from "../task-flow/support.js";

/**
 * Tells the session's people one stale-wait notice. Answers how many people were told; 0 when the session stands in no state to tell, when nobody is to be told, or when any send failed (the caller then gives its own row back, so
 * the next pass tries again; the rows are keyed by person, so a person told twice has one row). Never throws.
 */
export async function tellStaleWait(flow: Pick<TaskFlowDeps, "store" | "companyId" | "now" | "log">, peopleOf: PeopleOf | undefined, input: { session: AgentSessionRecord; note: StaleWaitNote; revision: number }): Promise<number> {
  const { session } = input;
  try {
    if (session.subject.kind !== "task" || session.endedAt !== undefined) return 0;
    const kind = attentionKindOf(session.summary);
    if (kind === undefined || kind === "done") return 0;
    const people = (await sessionPeople(flow.store, session, peopleOf)).filter((person) => person.role === "owner" || kind === "failed").map((person) => person.id);
    const tell = webTeller({ store: flow.store, orgId: flow.companyId, now: () => (flow.now?.() ?? new Date()).getTime(), canNotify: () => true, log: (entry) => log(flow, entry) });
    const { told, failed } = await tell({ kind, subjectId: session.sessionId, staleWait: { note: input.note, revision: input.revision } }, people);
    return failed > 0 ? 0 : told;
  } catch (error) {
    log(flow, { event: "attention.stale_wait_queue_failed", sessionId: session.sessionId, error: error instanceof Error ? error.name : "unknown" });
    return 0;
  }
}
