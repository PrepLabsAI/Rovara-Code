// OP-ALLREPOS 1226: a change that is in SEVERAL repositories is judged only once every one of them is in hand. A leaf module: the writers of the verified list (`changed-files.ts`), the asker (`test-review-run.ts`) and the readers of the
// hold all ask the same question of the same two facts (the repositories the candidate changed, and the pull requests registered), and none may import another for it.
//
// THE FAULT  The merge job's verify and the reviews pass asked "does every REGISTERED pull request hold the checked code?" and never "is there a pull request for EVERY repository the change is in?". A publication registers the pull
//            requests one after the other (the second a while after the first, or never when it stops), so the verify read the first repository's files alone, kept them as THE list, and the reviews were asked of that half and kept as final.
// THE RULE   A change in more than one repository has no verified list, no review asked, no answer read, until every repository it changed has its pull request. Until then its tests read "being reviewed", bounded by the existing end
//            (`TEST_REVIEW_HOLD_MS`, then "Couldn't check"); a task that ends settles by its own end rules (`taskHasEnded`). A change in ONE repository is read exactly as before: every function here answers "covered" for it.
import { repositoriesNeedingPullRequest, type WorkflowSnapshot } from "@agentx/contracts";
import type { VerifiedRead } from "./verified-files.js";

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
 * Whether a verified list covers every repository the change is in. A change in one repository is always covered (nothing about it is read). A list kept from the first repository's pull request alone (an earlier release verified it
 * while the second was still to be registered) is not: it is read again, and the answers judged on it are not read as final.
 */
export function verifiedReadCovers(read: Pick<VerifiedRead, "read" | "repositories">, workflow: Changed): boolean {
  const needed = changedRepositoryIdsOf(workflow);
  if (needed.length < 2) return true;
  const covered = coveredBy(read);
  return needed.every((id) => covered.has(id));
}

/**
 * The repositories a change in SEVERAL repositories changed, that have a pull request, and whose files the host has given none of (a list can be empty for a moment after a pull request opens): the other repositories' files must never stand for them.
 * Never inferred from the host's empty answer: a repository is "not changed" only when the candidate says so (it is then not in `changedRepositoryIdsOf`). Always none for a change in one repository.
 */
export function changedRepositoriesWithoutFiles(workflow: Changed, files: ReadonlyArray<{ repository?: string | undefined }>): string[] {
  const needed = changedRepositoryIdsOf(workflow);
  if (needed.length < 2) return [];
  // Only a repository that has its pull request can have a list to wait for (one with none is held by `everyChangedRepositoryHasPullRequest`; a pass that reads only the registered ones still reads those).
  const registered = new Set((workflow.pullRequests ?? []).map((pullRequest) => pullRequest.repositoryId));
  const listed = new Set(files.map((file) => file.repository));
  return needed.filter((id) => registered.has(id) && !listed.has(id));
}
