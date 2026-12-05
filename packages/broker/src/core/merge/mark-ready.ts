// G1204-168: a person marks a draft pull request ready for review ("Mark ready for review" on the task page). It is ONE write that Rovara can already make (`CodeHost.markReady`, the one Rovara itself uses when its conditions
// hold): it takes the pull request out of draft and nothing more. It never merges, never approves and never changes the branch; merging stays the person's own press, with every merge rule still applied (a draft is only one of
// them). The hosted route (`hosted-merge-routes.ts`) decides WHO may and audits the press first; this reads the pull request fresh and does the write.
//
// What it refuses, in fixed words (nothing from GitHub is echoed except the short detail `refusalDetailOf` makes): a pull request that is not the task's own linked one, one that is no longer open, a head that moved since
// the person looked (they saw one head and the press names it), and a host that cannot take a pull request out of draft. A pull request that is already ready is not an error: it is the answer the person wanted.
import { agentXError, AgentXError, MERGE_NOT_READY_MESSAGES as M, type OrgId, type WorkflowSnapshot } from "@agentx/contracts";
import { providerOf } from "../../plugins/routing.js";
import { changeRequestRef } from "./host-port.js";
import { refusalDetailOf } from "./merge-tracking.js";
import type { MergeDependencies } from "./merge.js";
import type { MergeTask } from "./seams.js";
import { readMergeTracking } from "./store.js";

export const MARK_READY_WORDS = {
  moved: "This pull request changed since you looked. Reload the page and try again.",
  notOpen: "This pull request isn't open, so there is nothing to mark ready.",
  noWrite: "Rovara can't mark a pull request ready on this repository's code host. Mark it ready there.",
  notLinked: "Rovara couldn't match this pull request to the task, so it left it as it is.",
  unavailable: "Rovara couldn't reach GitHub just now, so nothing was changed. Try again in a minute.",
} as const;

export interface MarkReadyHead { repositoryId: string; number: number; headSha: string }
export interface MarkReadyResult { repositoryId: string; number: number; /** False when the pull request was already ready (nothing was written). */ wrote: boolean }

type CodeHostOf = NonNullable<Awaited<ReturnType<MergeDependencies["host"]["repository"]>>>["codeHost"];
type MarkReadyStep = MarkReadyHead & { codeHost: CodeHostOf; url: string; draft: boolean };
type ReadyTask = MergeTask & { orgId: OrgId; workflow: WorkflowSnapshot };

/** One named pull request, checked before anything is written: the task's own linked one, open, on the head the person saw, on a host that can take it out of draft. */
async function stepOf(deps: MergeDependencies, task: ReadyTask, head: MarkReadyHead, tracked: ReadonlyMap<string, unknown>, scope: ReturnType<MergeDependencies["host"]["scope"]>): Promise<MarkReadyStep> {
  const entry = (task.workflow.pullRequests ?? []).find((candidate) => candidate.repositoryId === head.repositoryId && candidate.number === head.number);
  if (entry === undefined || !tracked.has(`${head.repositoryId}#${String(head.number)}`)) throw agentXError("MERGE_NOT_READY", MARK_READY_WORDS.moved);
  const home = await deps.host.repository(task.project, task.startingRevision, head.repositoryId, task.orgId);
  if (home === undefined) throw agentXError("MERGE_NOT_READY", MARK_READY_WORDS.moved);
  // The pull request must be the one Rovara linked to this task: nothing a stored field says moves it to another.
  const linked = await deps.links.find({ hostKind: providerOf(home.codeHost), connectionKind: home.codeHost.kind, repositoryAddress: home.url, id: String(head.number) });
  if (linked === undefined || linked.taskId !== task.taskId || linked.repositoryId !== head.repositoryId || linked.url !== entry.url) throw agentXError("MERGE_NOT_READY", MARK_READY_WORDS.notLinked);
  const status = await home.codeHost.changeRequestStatus(changeRequestRef(home.url, head.number), scope);
  if (status.id !== String(head.number)) throw agentXError("RUNTIME_UNAVAILABLE", MARK_READY_WORDS.unavailable);
  if (status.state !== "open") throw agentXError("MERGE_NOT_READY", MARK_READY_WORDS.notOpen);
  if (status.headRevision !== head.headSha) throw agentXError("MERGE_NOT_READY", MARK_READY_WORDS.moved);
  if (status.draft && home.codeHost.markReady === undefined) throw agentXError("MERGE_NOT_READY", MARK_READY_WORDS.noWrite);
  return { ...head, codeHost: home.codeHost, url: home.url, draft: status.draft };
}

/** The one write for a step that is still a draft; GitHub's refusal is said in Rovara's own words. */
async function writeStep(step: MarkReadyStep, scope: ReturnType<MergeDependencies["host"]["scope"]>): Promise<MarkReadyResult> {
  if (!step.draft) return { repositoryId: step.repositoryId, number: step.number, wrote: false };
  try {
    await step.codeHost.markReady!(changeRequestRef(step.url, step.number), scope);
  } catch (error) {
    if (!(error instanceof AgentXError) || error.code === "RUNTIME_UNAVAILABLE") throw agentXError("RUNTIME_UNAVAILABLE", MARK_READY_WORDS.unavailable);
    throw agentXError("MERGE_NOT_READY", M.readyHeld({ reason: "mark_ready_refused", detail: refusalDetailOf(error) }));
  }
  return { repositoryId: step.repositoryId, number: step.number, wrote: true };
}

/** Takes each named pull request of the task out of draft, on the head the person saw. All are checked before any is written, so a head that moved or a host that cannot refuses the press as a whole. */
export async function markReadyAsPerson(deps: MergeDependencies, task: ReadyTask, heads: readonly MarkReadyHead[]): Promise<MarkReadyResult[]> {
  const scope = deps.host.scope(task.orgId);
  const tracked = new Map((await readMergeTracking(deps.store, task.taskId, task.orgId)).map((item) => [`${item.repositoryId}#${String(item.number)}`, item]));
  const steps: MarkReadyStep[] = [];
  for (const head of heads) steps.push(await stepOf(deps, task, head, tracked, scope));
  const done: MarkReadyResult[] = [];
  for (const step of steps) done.push(await writeStep(step, scope));
  return done;
}
