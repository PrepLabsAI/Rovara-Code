// OP-ALLREPOS 1226: a change that is in SEVERAL repositories is judged only once every one of them is in hand. A leaf module: the writers of the verified list (`changed-files.ts`), the asker (`test-review-run.ts`) and the readers of the
// hold all ask the same question of the same two facts (the repositories the candidate changed, and the pull requests registered), and none may import another for it.
//
// THE FAULT  The merge job's verify and the reviews pass asked "does every REGISTERED pull request hold the checked code?" and never "is there a pull request for EVERY repository the change is in?". A publication registers the pull
//            requests one after the other (the second a while after the first, or never when it stops), so the verify read the first repository's files alone, kept them as THE list, and the reviews were asked of that half and kept as final.
// THE RULE   A change in more than one repository has no verified list, no review asked, no answer read, until every repository it changed has its pull request. Until then its tests read "being reviewed", bounded by the existing end
//            (`TEST_REVIEW_HOLD_MS`, then "Couldn't check"); a task that ends settles by its own end rules (`taskHasEnded`). A change in ONE repository is read exactly as before: every function here answers "covered" for it.
import { hostRateLimitRetryAt, repositoriesNeedingPullRequest, type CodeHost, type HostScope, type WorkflowSnapshot } from "@agentx/contracts";
import { changeRequestRef } from "../merge/host-port.js";
import type { VerifiedRead } from "./verified-files.js";

/** The most files a verified row keeps (`changed-files.ts`): a list this long may have been cut, so its file names say nothing of which repositories it was read from. */
export const VERIFIED_FILES_KEPT_MAX = 200;

type Changed = Partial<Pick<WorkflowSnapshot, "candidate" | "pullRequests">>;

/** The repositories the change is in: those the candidate changed (the ones that get a pull request). */
export const changedRepositoryIdsOf = (workflow: Changed): string[] => repositoriesNeedingPullRequest(workflow.candidate?.repositories ?? []).map((repository) => repository.repositoryId);

/** Whether the change is in more than one repository. */
export const isSeveralRepositories = (workflow: Changed): boolean => changedRepositoryIdsOf(workflow).length > 1;

/** Whether every repository the change is in has a registered pull request (the publication completed). */
export function everyChangedRepositoryHasPullRequest(workflow: Changed): boolean {
  const registered = new Set((workflow.pullRequests ?? []).map((pullRequest) => pullRequest.repositoryId));
  return changedRepositoryIdsOf(workflow).every((id) => registered.has(id));
}

/** The repositories a verified list was read from: those the row names, else those its files name (a row kept before this field). */
const coveredBy = (read: Pick<VerifiedRead, "read" | "repositories">): Set<string> => new Set(read.repositories ?? read.read.files.map((file) => file.repository));

/**
 * A row kept before the field, whose list was cut at `VERIFIED_FILES_KEPT_MAX`, names nothing of the repositories it was read from: its files are the first 200 of the change, all of the first repository when that one has that many.
 * It is read as whole. It could be a half row only if an earlier release read the first repository alone AND that repository alone had that many files; nothing in the row tells that from the whole read (the same size, `complete` is
 * the host's own, no time of when each pull request was registered), and re-asking every large change of the first release would lose its list and its reviews. Every row this release keeps names its repositories.
 */
const cutBeforeTheField = (read: Pick<VerifiedRead, "read" | "repositories">): boolean => read.repositories === undefined && read.read.files.length >= VERIFIED_FILES_KEPT_MAX;

/**
 * Whether a verified list covers every repository the change is in. A change in one repository is always covered (nothing about it is read). A list kept from the first repository's pull request alone (an earlier release verified it
 * while the second was still to be registered) is not: it is read again, and the answers judged on it are not read as final.
 */
export function verifiedReadCovers(read: Pick<VerifiedRead, "read" | "repositories">, workflow: Changed): boolean {
  const needed = changedRepositoryIdsOf(workflow);
  if (needed.length < 2) return true;
  const covered = coveredBy(read);
  return cutBeforeTheField(read) || needed.every((id) => covered.has(id));
}

/**
 * The repositories a change in SEVERAL repositories changed, that have a pull request (and are among `within` when given: the ones a merge still reads), and whose files the host has given none of. Never judged here: see `fileListsOf`.
 * Always none for a change in one repository (its empty list is read as it always was).
 */
export function changedRepositoriesWithoutFiles(workflow: Changed, files: ReadonlyArray<{ repository?: string | undefined }>, within?: ReadonlyArray<string>): string[] {
  const needed = changedRepositoryIdsOf(workflow);
  if (needed.length < 2) return [];
  // Only a repository that has its pull request can have a list to wait for (one with none is held by `everyChangedRepositoryHasPullRequest`; a pass that reads only the registered ones still reads those).
  const registered = new Set((workflow.pullRequests ?? []).map((pullRequest) => pullRequest.repositoryId));
  const listed = new Set(files.map((file) => file.repository));
  return needed.filter((id) => registered.has(id) && !listed.has(id) && (within === undefined || within.includes(id)));
}

// ---- the list of a changed repository: in hand, truly empty, or not known yet

/** A pull request whose file list is asked about: the host that serves it, where it is, and the head Rovara recorded. */
export interface ListTarget { host: Pick<CodeHost, "getChangeRequest" | "baseBranchHead" | "tree">; repositoryId: string; repositoryUrl: string; number: number; headSha: string }

/**
 * THE QUESTION  For each repository a change is in, is its file list (a) in hand, (b) CONFIRMED truly empty, or (c) not known yet? The host's empty answer alone is (c): a list is empty for a moment after a pull request opens, or
 * when the host could not give it, and the other repositories' files must never stand for it.
 * (b) is only ever positive evidence about the CONTENT, never the empty list alone: the pull request's head holds exactly the tree its base branch holds NOW. Merging such a head adds nothing to the base whatever its history (a three-way
 * merge of a head whose tree is the base's own tree is the base's tree), so no change can hide behind it: a send-back that took the change out, or the same change already on the base. The base is read at this moment from the pull
 * request's own target branch (never the recorded base, which a base branch merged into the emptied branch leaves behind). Three reads, made only for a repository whose list is empty. Anything unreadable, a head that moved, a pull request that
 * is not open: (c). A host's rate limit is thrown, as every read of the host does.
 */
async function headHoldsBaseTree(target: ListTarget, scope: HostScope, beforeRequest: (() => void) | undefined): Promise<boolean> {
  try {
    const ref = changeRequestRef(target.repositoryUrl, target.number);
    beforeRequest?.();
    const remote = await target.host.getChangeRequest(ref, scope);
    if (remote.state !== "open" || remote.headRevision !== target.headSha) return false;
    const repository = { url: target.repositoryUrl };
    beforeRequest?.();
    const base = await target.host.baseBranchHead(repository, remote.targetBranch, scope);
    beforeRequest?.();
    const baseTree = await target.host.tree(repository, base, scope);
    beforeRequest?.();
    return baseTree === await target.host.tree(repository, target.headSha, scope);
  } catch (error) {
    if (hostRateLimitRetryAt(error) !== undefined) throw error;
    return false;
  }
}

/** Whether the EMPTY file list of this pull request is the truth (b): the candidate itself says its repository is unchanged, or (a change in several repositories) the head holds its base's tree. Never for the only changed repository of a change in one (read again, as before). */
export async function emptyListIsTrue(workflow: Changed, target: ListTarget, scope: HostScope, beforeRequest?: () => void): Promise<boolean> {
  if (!changedRepositoryIdsOf(workflow).includes(target.repositoryId)) return true;
  return isSeveralRepositories(workflow) && await headHoldsBaseTree(target, scope, beforeRequest);
}

/**
 * Of the changed repositories of a change in several whose pull requests are in `targets`: those with no file in `files` that are `empty` (b: nothing to read, the others are judged as they are) and those `unknown` (c: read again,
 * bounded by the caller's own limit; nothing is judged, kept, merged or ended on it). Reads the host only for a repository whose list is empty.
 */
export async function fileListsOf(workflow: Changed, files: ReadonlyArray<{ repository?: string | undefined }>, targets: ReadonlyArray<ListTarget>, scope: HostScope, beforeRequest?: () => void): Promise<{ empty: string[]; unknown: string[] }> {
  const lists: { empty: string[]; unknown: string[] } = { empty: [], unknown: [] };
  for (const id of changedRepositoriesWithoutFiles(workflow, files, targets.map((target) => target.repositoryId))) {
    const target = targets.find((entry) => entry.repositoryId === id)!;
    (await emptyListIsTrue(workflow, target, scope, beforeRequest) ? lists.empty : lists.unknown).push(id);
  }
  return lists;
}
