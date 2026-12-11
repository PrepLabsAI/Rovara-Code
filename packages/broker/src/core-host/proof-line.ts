// UX lane I (1211): the proof of a task in ONE line, for the messages that end a task in Slack and on a ticket: the proof level and how it was proven, from the same proof record the task page and the pull request read
// (`proofSummaryOfTask`), in the one set of words (`proofLineForChannels`: Proven / Partly proven / Not proven / Couldn't check, and the "Proven: test" words, with NO evidence label, check name or file name: a channel and a ticket are read by everyone). Never "Rovara's checks passed": that sentence is the pull request heading's.
// A record that cannot be read gives nothing, and the message then says nothing about proof (it sends the person to the task page), never a guess.
import { proofLineForChannels, type OrgId } from "@agentx/contracts";
import { proofSummaryOfTask } from "../core/build-step/requirement-proof.js";
import { readTask } from "../core/task-flow/reads.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";

/** The proof line of this company's task, or undefined. Another company's task id reads nothing. */
export function hostedProofLineOf(flow: TaskFlowDeps): (orgId: OrgId, taskId: string) => Promise<string | undefined> {
  return async (orgId, taskId) => {
    if (orgId !== flow.companyId) return undefined;
    const task = await readTask(flow, taskId).catch(() => undefined);
    if (task === undefined || task.companyId !== flow.companyId) return undefined;
    const summary = await proofSummaryOfTask(flow, task, task.workflow);
    return summary === undefined ? undefined : proofLineForChannels(summary);
  };
}
