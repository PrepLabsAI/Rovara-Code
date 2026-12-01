// PR-SYNC-1: the facts the branch-sync rules (sync-rules.ts) need from a tracking pass, handed to the deciders as lazy readers in `MergeActionContext`: nothing here reads until a decider says a merge is about to start.
import type { BaseBranchState, CodeHost, DocumentStore, HostScope, MergeTrackingItem, OrgId, ReadBudget, RepositoryRef } from "@agentx/contracts";
import { codeMilestoneKey } from "@agentx/contracts";
import { readHumanActivity, type PersonReviews } from "./human-activity.js";
import type { MergeActionContext } from "./merge-action.js";
import { countRunningSyncs } from "./sync-rules.js";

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
}): Promise<Pick<MergeActionContext, "repositoryKey" | "humanActivityAt" | "syncAskedAt" | "readBase" | "countRunningSyncs" | "holdSaidAt">> {
  if (input.branch !== "behind" && input.branch !== "conflicted") return {};
  const activity = await readHumanActivity(input.store, input.taskId, input.reviews, input.now);
  let base: Promise<BaseBranchState | undefined> | undefined;
  // A host that has no such read leaves the base unknown: nothing is merged into a branch on a guess.
  const readBase = (): Promise<BaseBranchState | undefined> => {
    base ??= input.codeHost.baseBranchState === undefined ? Promise.resolve(undefined) : input.codeHost.baseBranchState(input.repository, input.baseBranch, input.scope, input.budget);
    return base;
  };
  return {
    repositoryKey: input.repositoryKey,
    ...(activity.at === undefined ? {} : { humanActivityAt: activity.at }),
    ...(activity.askedAt === undefined ? {} : { syncAskedAt: activity.askedAt }),
    holdSaidAt: async (kind, n) => {
      const said = (await input.store.get(codeMilestoneKey(input.taskId, kind, n)))?.["at"];
      const at = typeof said === "string" ? Date.parse(said) : Number.NaN;
      return Number.isFinite(at) ? at : undefined;
    },
    readBase,
    countRunningSyncs: () => countRunningSyncs(input.store, { orgId: input.orgId, repositoryKey: input.repositoryKey, exceptTaskId: input.taskId, now: input.now }),
  };
}
