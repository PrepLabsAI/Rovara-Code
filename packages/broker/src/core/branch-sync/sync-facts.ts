// PR-SYNC-1: the facts the branch-sync rules (sync-rules.ts) need from a tracking pass, handed to the deciders as lazy readers in `MergeActionContext`: nothing here reads until a decider says a merge is about to start.
import type { BaseBranchState, CodeHost, DocumentStore, HostScope, KeepUpToDate, MergeTrackingItem, OrgId, ReadBudget, RepositoryRef } from "@agentx/contracts";
import { codeMilestoneKey } from "@agentx/contracts";
import { updateBranchNote } from "./branch-note.js";
import { readHumanActivity, type PersonReviews } from "./human-activity.js";
import type { MergeActionContext } from "./merge-action.js";
import { conflictRoundsBegunBy } from "./conflict-progress.js";
import { countRunningSyncs, type SyncHold } from "./sync-rules.js";

export async function branchSyncFacts(input: {
  store: Pick<DocumentStore, "get" | "update" | "query">;
  orgId: OrgId;
  taskId: string;
  repositoryKey: string;
  repository: RepositoryRef;
  /** The branch against its base: only a branch that is behind or conflicted can need a sync. */
  branch: MergeTrackingItem["branch"];
  baseBranch: string;
  codeHost: Pick<CodeHost, "baseBranchState">;
  scope: HostScope;
  budget: ReadBudget | undefined;
  reviews: PersonReviews;
  now: number;
  /** PR-SYNC-2: what the pass read of the branch, kept for the card's line (`settle`). */
  head: string;
  repositoryId: string;
  number: number;
  behindBy: number | undefined;
  behindRequired: boolean;
  /** PR-SYNC-3 step 4: the project's "Keep pull requests up to date" (absent: when needed): handed to the deciders, and kept in the note for the card's line when it is `never`. */
  keepUpToDate?: KeepUpToDate | undefined;
}): Promise<{ context: Pick<MergeActionContext, "keepUpToDate" | "conflictRoundsBegun" | "repositoryKey" | "humanActivityAt" | "syncAskedAt" | "readBase" | "countRunningSyncs" | "holdSaidAt" | "noteHold">; settle: () => Promise<void> }> {
  if (input.branch !== "behind" && input.branch !== "conflicted") return { context: {}, settle: async () => undefined };
  const activity = await readHumanActivity(input.store, input.taskId, input.reviews, input.now);
  let base: Promise<BaseBranchState | undefined> | undefined;
  // A host that has no such read leaves the base unknown: nothing is merged into a branch on a guess.
  const readBase = (): Promise<BaseBranchState | undefined> => {
    base ??= input.codeHost.baseBranchState === undefined ? Promise.resolve(undefined) : input.codeHost.baseBranchState(input.repository, input.baseBranch, input.scope, input.budget);
    return base;
  };
  // PR-SYNC-2: whether the base dismisses an approval on new commits is a fact of the base read, which only runs when an update is about to start; a pass that did not read it keeps what the note had.
  const dismissesStale = async (): Promise<boolean | undefined> => (base === undefined ? undefined : (await base.catch(() => undefined))?.dismissesStaleApprovals);
  // PR-SYNC-2: the deciders say why an update was held (or that nothing holds it); the pass keeps that, and what it read of the branch, beside the tracking row for the card's line. A pass whose deciders did not say keeps the hold it had.
  let said = false;
  let hold: SyncHold | undefined;
  const settle = async (): Promise<void> => {
    const dismisses = await dismissesStale();
    await updateBranchNote(input.store, input.taskId, { repositoryId: input.repositoryId, number: input.number, head: input.head }, (prior) => {
    const kept = said ? hold : prior?.hold;
    const staleKept = dismisses ?? prior?.dismissesStale;
    return {
      repositoryId: input.repositoryId, number: input.number, head: input.head,
      ...(input.behindBy === undefined ? {} : { behindBy: input.behindBy }), required: input.behindRequired,
      ...(input.keepUpToDate === "never" ? { keepUpToDate: "never" as const } : {}),
      ...(staleKept === undefined ? {} : { dismissesStale: staleKept }),
      ...(kept === undefined ? {} : { hold: kept }),
      ...(prior?.files === undefined ? {} : { files: prior.files }), ...(prior?.fileCount === undefined ? {} : { fileCount: prior.fileCount }),
    };
    });
  };
  const context: Awaited<ReturnType<typeof branchSyncFacts>>["context"] = {
    noteHold: (value) => { said = true; hold = value; },
    repositoryKey: input.repositoryKey, ...(input.keepUpToDate === undefined ? {} : { keepUpToDate: input.keepUpToDate }),
    ...(activity.at === undefined ? {} : { humanActivityAt: activity.at }),
    ...(activity.askedAt === undefined ? {} : { syncAskedAt: activity.askedAt }),
    holdSaidAt: async (kind, n) => {
      const said = (await input.store.get(codeMilestoneKey(input.taskId, kind, n)))?.["at"];
      const at = typeof said === "string" ? Date.parse(said) : Number.NaN;
      return Number.isFinite(at) ? at : undefined;
    },
    readBase,
    conflictRoundsBegun: () => conflictRoundsBegunBy(input.store, input.taskId),
    countRunningSyncs: () => countRunningSyncs(input.store, { orgId: input.orgId, repositoryKey: input.repositoryKey, exceptTaskId: input.taskId, now: input.now }),
  };
  return { context, settle };
}
